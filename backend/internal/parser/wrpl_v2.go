package parser

import (
	"bytes"
	"compress/zlib"
	_ "embed"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/klauspost/compress/zstd"
	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl"
	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/packet"
	packetecs2 "github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/packet/parser/ecs2"
	packetkill "github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/packet/parser/kill"
	packetmovement "github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/packet/parser/movement"
	packetslot "github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/packet/parser/slot"

	"wt-replay-analyzer/internal/model"
)

//go:embed ecshashes.json
var embeddedECSHashesJSON []byte

var (
	ecsHashesOnce sync.Once
	ecsHashesMap  *packetecs2.ComponentHashMaps
	ecsHashesErr  error
)

func getECSHashMaps() (*packetecs2.ComponentHashMaps, error) {
	ecsHashesOnce.Do(func() {
		ecsHashesMap, ecsHashesErr = packetecs2.ReadComponentHashMaps(bytes.NewReader(embeddedECSHashesJSON))
	})
	return ecsHashesMap, ecsHashesErr
}

// CurrentParserEngine identifies the active full-fidelity WRPL decoder version.
const CurrentParserEngine = "wrpl_v3_fm9_localcam"

const wrplV2HeaderSize = 1234 // 0x4D2 exact size of wrpl.WRPLHeader

var zstdMagic = []byte{0x28, 0xb5, 0x2f, 0xfd}

type decodedV2Chunk struct {
	Header     wrpl.WRPLHeader
	SourceName string
	Settings   []byte
	Results    []byte
	Stream     []byte
	CompType   string
	Note       string
}

// tryParseWithWrplV2 decodes real War Thunder replays (both multi-part server replays
// and single-file local client replays) using wrpl-inspector/v3 + pure-Go GMSync/FMSync/CaptureZone.
// Returns (nil, nil) if the input does not match the 1234-byte real WT header layout
// (allowing legacy/synthetic unit-test fixtures to fall back to native_v1).
func tryParseWithWrplV2(inputs []NamedChunk, source string) (*model.BattleRecord, error) {
	rawChunks := make([]*decodedV2Chunk, 0, len(inputs))
	for _, in := range inputs {
		if len(in.Data) < wrplV2HeaderSize {
			return nil, nil
		}
		var hdr wrpl.WRPLHeader
		if err := binary.Read(bytes.NewReader(in.Data[:wrplV2HeaderSize]), binary.LittleEndian, &hdr); err != nil {
			return nil, nil
		}
		if !bytes.Equal(hdr.Magic[:], []byte{0xe5, 0xac, 0x00, 0x10}) {
			return nil, fmt.Errorf("%s: %w", in.Name, ErrBadMagic)
		}

		payloadStart := wrplV2HeaderSize + int(hdr.SettingsBLKSize)
		if payloadStart > len(in.Data) {
			return nil, nil
		}
		payloadEnd := len(in.Data)
		var rez []byte
		if hdr.ResultsBlkOffset > 0 && int(hdr.ResultsBlkOffset) >= payloadStart && int(hdr.ResultsBlkOffset) < len(in.Data) {
			payloadEnd = int(hdr.ResultsBlkOffset)
			rez = in.Data[payloadEnd:]
		}

		var settings []byte
		if hdr.SettingsBLKSize > 0 {
			settings = in.Data[wrplV2HeaderSize:payloadStart]
		}

		compPayload := in.Data[payloadStart:payloadEnd]
		stream, compType, note := decompressPayload(compPayload)
		if compType == "" && len(settings) == 0 && len(rez) == 0 {
			return nil, nil
		}

		rawChunks = append(rawChunks, &decodedV2Chunk{
			Header:     hdr,
			SourceName: in.Name,
			Settings:   settings,
			Results:    rez,
			Stream:     stream,
			CompType:   compType,
			Note:       note,
		})
	}

	if len(rawChunks) == 0 {
		return nil, nil
	}

	sort.Slice(rawChunks, func(i, j int) bool {
		if rawChunks[i].Header.ReplayPartNumber != rawChunks[j].Header.ReplayPartNumber {
			return rawChunks[i].Header.ReplayPartNumber < rawChunks[j].Header.ReplayPartNumber
		}
		return rawChunks[i].SourceName < rawChunks[j].SourceName
	})

	first := rawChunks[0]
	expectedSession := first.Header.SessionID
	isServer := first.Header.IsServer() || len(rawChunks) > 1 || source == "server_cdn" || source == "server_local"

	var notes []string
	var settingsBlob, rezBlob []byte
	var minStartTime, maxStartTime uint32
	var missing []int

	// Validate SessionID across all chunks and build ordered packet-stream chunk list.
	// CRITICAL for WT server replays: part 0 + ODD parts (1, 3, 5, ...) carry the continuous
	// packet stream; even parts >= 2 (2, 4, 6, ...) are seek snapshots and MUST be skipped
	// when stitching packets (otherwise DeltaComp & ECS state duplicate/corrupt!).
	seenAll := make(map[int]bool, len(rawChunks))
	maxPart := 0
	streamChunks := make([]*decodedV2Chunk, 0, len(rawChunks))
	skippedSnapshots := 0

	for _, c := range rawChunks {
		if len(rawChunks) > 1 {
			if expectedSession == 0 || c.Header.SessionID == 0 || c.Header.SessionID != expectedSession {
				return nil, fmt.Errorf("session ID mismatch or missing in %s: got %016x, expected non-zero %016x",
					c.SourceName, c.Header.SessionID, expectedSession)
			}
		}
		p := int(c.Header.ReplayPartNumber)
		if seenAll[p] {
			notes = append(notes, fmt.Sprintf("%s: duplicate ReplayPartNumber %d skipped", c.SourceName, p))
			continue
		}
		seenAll[p] = true
		if p > maxPart {
			maxPart = p
		}
		if c.Header.StartTime > 0 {
			if minStartTime == 0 || c.Header.StartTime < minStartTime {
				minStartTime = c.Header.StartTime
			}
			if c.Header.StartTime > maxStartTime {
				maxStartTime = c.Header.StartTime
			}
		}
		if len(c.Settings) > 0 && len(settingsBlob) == 0 {
			settingsBlob = c.Settings
		}
		if c.Note != "" {
			notes = append(notes, fmt.Sprintf("%s: %s", c.SourceName, c.Note))
		}

		// Server multi-part stream filtering: keep 0 and odd parts; skip even seek snapshots >= 2.
		if isServer && len(rawChunks) > 1 && p >= 2 && p%2 == 0 {
			skippedSnapshots++
			continue
		}
		if len(c.Results) > 0 {
			rezBlob = c.Results
		}
		streamChunks = append(streamChunks, c)
	}

	if isServer && len(rawChunks) > 1 {
		if !seenAll[0] {
			missing = append(missing, 0)
		}
		for idx := 1; idx <= maxPart; idx += 2 {
			if !seenAll[idx] {
				missing = append(missing, idx)
			}
		}
	}

	levelStr := readCString(first.Header.Raw_Level[:])
	missionStr := readCString(first.Header.Raw_LevelSettings[:])
	battleTypeStr := readCString(first.Header.Raw_BattleType[:])
	envStr := readCString(first.Header.Raw_Environment[:])
	visStr := readCString(first.Header.Raw_Visibility[:])
	levelID := normalizeLevelID(levelStr)
	missionMode := inferMissionMode(missionStr, battleTypeStr)

	// 1. Parse m_set & rez BLKs using wrpl.ParseBlk
	var msetFallbackBR float64
	var msetUseAltMap bool
	if len(settingsBlob) > 0 {
		if settingsMap, err := wrpl.ParseBlk(settingsBlob); err == nil {
			msetFallbackBR = extractBRFromMSet(settingsMap)
			msetUseAltMap = extractUseAltMapFromMSet(settingsMap)
		} else {
			notes = append(notes, fmt.Sprintf("m_set BLK parse warning: %v", err))
		}
	}

	playersByUID := map[string]*model.PlayerSummary{}
	var authorUID, authorName, battleResult string
	hasRez := false
	if len(rezBlob) > 0 {
		if rezMap, err := wrpl.ParseBlk(rezBlob); err == nil {
			hasRez = true
			extractPlayersFromRez(rezMap, playersByUID)
			authorUID = firstIDString(rezMap, "authorUserId")
			authorName = stripClanTag(firstString(rezMap, "author"))
			switch strings.ToLower(firstString(rezMap, "status")) {
			case "success", "win":
				battleResult = "win"
			case "fail", "loss", "defeat":
				battleResult = "loss"
			}
		} else {
			notes = append(notes, fmt.Sprintf("rez BLK parse warning: %v", err))
		}
	}

	// 2. Initialize wrpl-inspector/v3 + custom pure-Go telemetry parsers
	ecsMaps, err := getECSHashMaps()
	var ecsp *packetecs2.PacketECSParser
	if err == nil && ecsMaps != nil {
		ecsp = packetecs2.NewPacketECSParser(*CloneECSHashMapsWithRocket(ecsMaps))
		ecsp.ConstructionFlagsByte = first.Header.Version >= 101404
	} else if err != nil {
		notes = append(notes, fmt.Sprintf("ECS hash map init warning: %v", err))
	}

	sltp := &packetslot.PacketSlotParser{}
	camParser := NewCameraAnglesVarintParser()
	airRelParser := NewAirReleaseParser()
	shotParser := NewShotMPIParser()
	prp := packetmovement.NewPositionRetainerParser()
	var killParser *packetkill.PacketKillParser
	if ecsp != nil {
		killParser = &packetkill.PacketKillParser{KeepKills: true, ECS: &ecsp.Mgr, PathsGround: prp}
	}
	gmParser := NewGMSyncParser()
	fmParser := NewFMSyncParser()
	reflZoneParser := NewReflectionZoneParser()
	projParser := NewProjectileParser()
	liveUnitPIDByEID := map[uint64]int{}
	type ecsUnitRecord struct {
		eid         uint64
		entityIndex uint32
		firstMs     uint32
		unitUID     uint16
		hasUID      bool
		vehicleName string
		pid         int
	}
	ecsUnitsByEID := map[uint64]*ecsUnitRecord{}

	matcherList := []packet.PacketParser{sltp, prp}
	if ecsp != nil {
		matcherList = append(matcherList, ecsp)
	}
	if killParser != nil {
		matcherList = append(matcherList, killParser)
	}
	pm := packet.NewParserMatcher(matcherList)

	packetCount := 0
	var maxPktTimeMs uint32
	for _, sc := range streamChunks {
		if len(sc.Stream) == 0 {
			continue
		}
		psr := packet.NewPacketStreamReader(bytes.NewReader(sc.Stream))
		var pk packet.Packet
		for {
			isEOF, perr := psr.ReadPacket(&pk)
			if isEOF {
				break
			}
			if perr != nil {
				notes = append(notes, fmt.Sprintf("%s packet stream ended at pkt %d: %v", sc.SourceName, packetCount, perr))
				break
			}
			packetCount++
			if pk.CurrentTime > maxPktTimeMs && pk.CurrentTime < 4*3600*1000 {
				maxPktTimeMs = pk.CurrentTime
			}
			prevECSLen := 0
			if ecsp != nil {
				prevECSLen = len(ecsp.Messages)
			}
			_ = pm.MatchIgnoreData(&pk)
			if ecsp != nil && len(ecsp.Messages) > prevECSLen {
				newMsgs := ecsp.Messages[prevECSLen:]
				projParser.HandleECSPackets(pk.CurrentTime, newMsgs)
				for i := range newMsgs {
					for _, m := range newMsgs[i].Messages {
						if m == nil {
							continue
						}
						for _, obj := range m.Parsed {
							ent, ok := obj.(*packetecs2.Entity)
							if !ok || ent == nil {
								continue
							}
							if pidVal, hasPID := packetecs2.GetObjectData[int32](&ent.Data, "unit__playerId"); hasPID && pidVal >= 0 {
								liveUnitPIDByEID[m.EID] = int(pidVal)
							}
							uVal, hasUID := packetecs2.GetObjectData[int32](&ent.Data, "uid")
							clsVal, hasCls := packetecs2.GetObjectData[string](&ent.Data, "unit__className")
							pidVal, hasPID := packetecs2.GetObjectData[int32](&ent.Data, "unit__playerId")
							if hasUID || hasCls || hasPID {
								rec := ecsUnitsByEID[m.EID]
								if rec == nil {
									rec = &ecsUnitRecord{
										eid:         m.EID,
										entityIndex: uint32(m.EID) & 0x3fffff,
										firstMs:     pk.CurrentTime,
										pid:         -1,
									}
									ecsUnitsByEID[m.EID] = rec
								}
								if hasUID && uVal >= 0 && uVal < 2048 {
									rec.unitUID = uint16(uVal)
									rec.hasUID = true
								}
								if hasCls {
									rec.vehicleName = cleanVehicleID(clsVal)
								}
								if hasPID && pidVal >= 0 {
									rec.pid = int(pidVal)
								}
								if pk.PacketType == 6 && shotParser.AmmoByEID[m.EID] == "" {
									if st := ClassifyShellTypeFromPayload(pk.PacketPayload); st != "" {
										shotParser.AmmoByEID[m.EID] = st
									}
								}
							}
						}
					}
				}
			}
			projParser.ParsePacket(&pk)
			camParser.ParsePacket(&pk)
			airRelParser.ParsePacket(&pk)
			shotParser.ParsePacket(&pk)
			gmParser.ParsePacket(&pk)
			fmParser.ParsePacket(&pk)
			reflZoneParser.ParsePacket(&pk)
			pk.Seq++
		}
	}

	// 3. Merge MPlayer slot roster (pid -> account_id / name / team) with rez BLK players
	pidToPlayerUID := map[int]string{}
	for pid, sp := range sltp.Players {
		if sp == nil {
			continue
		}
		name := strings.TrimSpace(sp.RealNick)
		if name == "" {
			name = strings.TrimSpace(sp.Uid.Name)
		}
		if name == "" && sp.Uid.Player_id == 0 {
			continue
		}
		uidStr := strconv.FormatUint(sp.Uid.Player_id, 10)
		if sp.Uid.Player_id == 0 {
			uidStr = fmt.Sprintf("slot_%d", pid)
		}
		pidToPlayerUID[pid] = uidStr

		existing := playersByUID[uidStr]
		if existing == nil {
			// Try matching by name if rez used name key
			for _, p := range playersByUID {
				if strings.EqualFold(p.Name, name) {
					existing = p
					pidToPlayerUID[pid] = p.UID
					break
				}
			}
		}
		if existing == nil {
			existing = &model.PlayerSummary{
				UID:  uidStr,
				Name: name,
				Team: int(sp.Team),
			}
			playersByUID[uidStr] = existing
		} else {
			if name != "" && existing.Name == "" {
				existing.Name = name
			}
			if sp.Team == 1 || sp.Team == 2 {
				existing.Team = int(sp.Team)
			}
		}
	}

	// Attach unmasked RealName to the local replay author (handles WT nickname anonymization!)
	if authorUID != "" && authorName != "" {
		if p := playersByUID[authorUID]; p != nil {
			p.RealName = authorName
			if p.Name == "" {
				p.Name = authorName
			}
		}
	}

	// Build unit death timestamps (ms) from TextKillReport so destroyed corpses stop
	// emitting live trajectory samples after death (eliminating corpse<->respawn zigzags!).
	// Keep all kill timestamps per UID so a later respawn reusing the same 11-bit UID is never clipped.
	unitKillsByUID := map[uint16][]uint32{}
	if killParser != nil {
		for _, ke := range killParser.Kills {
			if ke.VictimUid == 0x7FF {
				continue
			}
			unitKillsByUID[ke.VictimUid] = append(unitKillsByUID[ke.VictimUid], ke.CurrentTime)
		}
		for u16, ks := range unitKillsByUID {
			sort.Slice(ks, func(i, j int) bool { return ks[i] < ks[j] })
			dedup := ks[:0]
			for _, t := range ks {
				if len(dedup) == 0 || t-dedup[len(dedup)-1] > 1500 {
					dedup = append(dedup, t)
				}
			}
			unitKillsByUID[u16] = dedup
		}
	}

	// 4. Build Unit UID (11-bit) & ECS EntityIndex -> Player UID + Vehicle ClassName mappings!
	//    Track chronological spawn records per UID because War Thunder recycles 11-bit unit UIDs
	//    across respawns (e.g. f_16a_block_10 -> f_15a or yak_130_early -> ussr_t_80u).
	unitUIDToOwner := map[uint16]*unitOwnership{}
	eidIdxToOwner := map[uint32]*unitOwnership{}
	unitSpawnsByUID := map[uint16][]*unitOwnership{}

	if ecsp != nil {
		// Also invert PlayerOwnedRef (pid -> []eid) as secondary link
		eidIdxToPID := map[uint32]int{}
		for pid, refs := range reflZoneParser.PlayerOwnedRef {
			for _, rawEID := range refs {
				eidIdxToPID[rawEID&0x3fffff] = int(pid)
			}
		}

		// First ingest chronological ECS message records so reused UIDs & deleted entities are preserved.
		ecsRecs := make([]*ecsUnitRecord, 0, len(ecsUnitsByEID))
		for _, rec := range ecsUnitsByEID {
			if rec.hasUID && rec.vehicleName != "dummy_plane" {
				ecsRecs = append(ecsRecs, rec)
			}
		}
		sort.Slice(ecsRecs, func(i, j int) bool {
			if ecsRecs[i].firstMs != ecsRecs[j].firstMs {
				return ecsRecs[i].firstMs < ecsRecs[j].firstMs
			}
			if ecsRecs[i].entityIndex != ecsRecs[j].entityIndex {
				return ecsRecs[i].entityIndex < ecsRecs[j].entityIndex
			}
			return ecsRecs[i].eid < ecsRecs[j].eid
		})

		addSpawn := func(own *unitOwnership) {
			if prev := unitUIDToOwner[own.unitUID]; prev == nil || prev.vehicleName == "" || own.vehicleName != "" {
				unitUIDToOwner[own.unitUID] = own
			}
			eidIdxToOwner[own.entityIndex] = own

			list := unitSpawnsByUID[own.unitUID]
			if len(list) > 0 {
				prev := list[len(list)-1]
				if prev.playerUID == own.playerUID {
					hasKillBetween := false
					for _, km := range unitKillsByUID[own.unitUID] {
						if km >= prev.spawnMs && km <= own.spawnMs {
							hasKillBetween = true
							break
						}
					}
					if !hasKillBetween {
						if own.vehicleName == "" || prev.vehicleName == own.vehicleName {
							return
						}
						if prev.vehicleName == "" {
							prev.vehicleName = own.vehicleName
							return
						}
					}
				}
			}
			unitSpawnsByUID[own.unitUID] = append(list, own)
		}

		for _, rec := range ecsRecs {
			var pUID string
			if rec.pid >= 0 {
				if mapped, ok := pidToPlayerUID[rec.pid]; ok {
					pUID = mapped
				}
			}
			if pUID == "" {
				if pid, ok := eidIdxToPID[rec.entityIndex]; ok {
					if mapped, ok2 := pidToPlayerUID[pid]; ok2 {
						pUID = mapped
					}
				}
			}
			if pUID == "" {
				continue
			}
			addSpawn(&unitOwnership{
				playerUID:   pUID,
				vehicleName: rec.vehicleName,
				entityIndex: rec.entityIndex,
				unitUID:     rec.unitUID,
				spawnMs:     rec.firstMs,
				eid:         rec.eid,
			})
		}

		// Sort entity indices deterministically as fallback for any entity not captured in m.Parsed.
		eidKeys := make([]uint32, 0, len(ecsp.Mgr.Entities))
		for eidIdx := range ecsp.Mgr.Entities {
			eidKeys = append(eidKeys, eidIdx)
		}
		sort.Slice(eidKeys, func(i, j int) bool { return eidKeys[i] < eidKeys[j] })

		for _, eidIdx := range eidKeys {
			if eidIdxToOwner[eidIdx] != nil {
				continue
			}
			ent := ecsp.Mgr.Entities[eidIdx]
			if ent == nil {
				continue
			}
			uVal, hasUID := packetecs2.GetObjectData[int32](&ent.Data, "uid")
			if !hasUID || uVal < 0 || uVal >= 2048 {
				continue
			}
			u16 := uint16(uVal)
			clsName, _ := packetecs2.GetObjectData[string](&ent.Data, "unit__className")
			clsName = cleanVehicleID(clsName)
			// Skip War Thunder's invisible placeholder entity ("dummy_plane") completely!
			if clsName == "dummy_plane" {
				continue
			}

			var pUID string
			if pidVal, hasPID := packetecs2.GetObjectData[int32](&ent.Data, "unit__playerId"); hasPID && pidVal >= 0 {
				if mapped, ok := pidToPlayerUID[int(pidVal)]; ok {
					pUID = mapped
				}
			}
			if pUID == "" {
				if pid, ok := eidIdxToPID[eidIdx]; ok {
					if mapped, ok2 := pidToPlayerUID[pid]; ok2 {
						pUID = mapped
					}
				}
			}
			if pUID == "" {
				continue // skip AI units with no player owner
			}

			own := &unitOwnership{
				playerUID:   pUID,
				vehicleName: clsName,
				entityIndex: eidIdx,
				unitUID:     u16,
			}
			if prev := unitUIDToOwner[u16]; prev == nil || prev.vehicleName == "" || clsName != "" {
				unitUIDToOwner[u16] = own
			}
			eidIdxToOwner[eidIdx] = own
			if len(unitSpawnsByUID[u16]) == 0 {
				unitSpawnsByUID[u16] = []*unitOwnership{own}
			}
		}
	}

	resolveUnitOwnerAt := func(u16 uint16, timeMs uint32) *unitOwnership {
		spawns := unitSpawnsByUID[u16]
		if len(spawns) == 0 {
			return unitUIDToOwner[u16]
		}
		var best *unitOwnership
		for _, sp := range spawns {
			if sp.spawnMs <= timeMs+1000 {
				best = sp
			}
		}
		if best != nil {
			return best
		}
		return spawns[0]
	}

	// 5. Index camera look angles & aircraft ordnance releases by playerUID!
	resolveExtUIDOwner := func(rawExtUID uint64) *unitOwnership {
		// War Thunder MPI ext_uid packs ECS EntityId with 10-bit low generation/flags,
		// so the ECS entity index is (rawExtUID >> 10) & 0x3fffff!
		own := eidIdxToOwner[uint32(rawExtUID>>10)&0x3fffff]
		if own == nil {
			own = eidIdxToOwner[uint32(rawExtUID)&0x3fffff]
		}
		if own == nil {
			alt := uint32(((rawExtUID & 0xff) << 22) | (rawExtUID >> 8))
			own = eidIdxToOwner[alt&0x3fffff]
		}
		return own
	}

	type lookSample struct {
		tSec float32
		yaw  float32
	}
	playerLooks := map[string][]lookSample{}
	playerCameras := map[string][]model.CameraPoint{}
	round2 := func(v float32) float32 {
		return float32(math.Round(float64(v)*100.0) / 100.0)
	}
	for rawExtUID, camList := range camParser.ByExtUID {
		own := resolveExtUIDOwner(rawExtUID)
		if own == nil {
			continue
		}
		for _, c := range camList {
			tSec := float32(c.TimeMs) / 1000.0
			turretYaw := c.LookYaw
			if c.HasGun {
				turretYaw = c.GunYaw
			}
			playerLooks[own.playerUID] = append(playerLooks[own.playerUID], lookSample{tSec: tSec, yaw: turretYaw})
			playerCameras[own.playerUID] = append(playerCameras[own.playerUID], model.CameraPoint{
				T:         tSec,
				LookYaw:   roundAngle3(c.LookYaw),
				LookPitch: roundAngle3(c.LookPitch),
				GunYaw:    roundAngle3(c.GunYaw),
				GunPitch:  roundAngle3(c.GunPitch),
				HasGun:    c.HasGun,
				Mode:      c.Mode,
				Zoom:      round2(c.Zoom),
				OffX:      round2(c.OffX),
				OffY:      round2(c.OffY),
				OffZ:      round2(c.OffZ),
			})
		}
	}
	// Attach local client replay author camera (0x035843D0) when present!
	if len(camParser.LocalSamples) > 0 && authorUID != "" && len(playerCameras[authorUID]) == 0 {
		for _, c := range camParser.LocalSamples {
			tSec := float32(c.TimeMs) / 1000.0
			turretYaw := c.LookYaw
			if c.HasGun {
				turretYaw = c.GunYaw
			}
			playerLooks[authorUID] = append(playerLooks[authorUID], lookSample{tSec: tSec, yaw: turretYaw})
			playerCameras[authorUID] = append(playerCameras[authorUID], model.CameraPoint{
				T:         tSec,
				LookYaw:   roundAngle3(c.LookYaw),
				LookPitch: roundAngle3(c.LookPitch),
				GunYaw:    roundAngle3(c.GunYaw),
				GunPitch:  roundAngle3(c.GunPitch),
				HasGun:    c.HasGun,
				Mode:      c.Mode,
				Zoom:      round2(c.Zoom),
				OffX:      round2(c.OffX),
				OffY:      round2(c.OffY),
				OffZ:      round2(c.OffZ),
			})
		}
	}
	for uid := range playerLooks {
		sort.Slice(playerLooks[uid], func(i, j int) bool {
			return playerLooks[uid][i].tSec < playerLooks[uid][j].tSec
		})
	}
	for uid, cams := range playerCameras {
		sort.Slice(cams, func(i, j int) bool {
			return cams[i].T < cams[j].T
		})
		dedup := cams[:0]
		for _, cp := range cams {
			if len(dedup) > 0 {
				prev := dedup[len(dedup)-1]
				if cp.T-prev.T < 0.04 && cp.Mode == prev.Mode && abs32(cp.Zoom-prev.Zoom) < 0.2 {
					continue
				}
			}
			dedup = append(dedup, cp)
		}
		if len(dedup) > 0 {
			playerCameras[uid] = dedup
		} else {
			delete(playerCameras, uid)
		}
	}

	playerAirReleases := map[string][]float32{}
	for rawExtUID, relList := range airRelParser.ByExtUID {
		own := resolveExtUIDOwner(rawExtUID)
		if own == nil {
			continue
		}
		for _, ms := range relList {
			playerAirReleases[own.playerUID] = append(playerAirReleases[own.playerUID], float32(ms)/1000.0)
		}
	}
	for uid := range playerAirReleases {
		sort.Slice(playerAirReleases[uid], func(i, j int) bool {
			return playerAirReleases[uid][i] < playerAirReleases[uid][j]
		})
	}

	// 6. Assemble per-player trajectories cleanly per spawned unit (no corpse<->respawn overlap,
	//    handling 11-bit UID reuse across spawns, and strict GMSync=ground vs FMSync=air consistency!).
	playerLives := map[string][]*unitLife{}
	collectLives := func(sampleMap map[uint16][]UnitSample, isAir bool) {
		for u16, list := range sampleMap {
			if len(list) == 0 {
				continue
			}
			spawns := unitSpawnsByUID[u16]
			if len(spawns) == 0 {
				continue
			}
			for _, lf := range splitUnitSamplesBySpawns(u16, list, isAir, spawns, unitKillsByUID[u16]) {
				playerLives[lf.playerUID] = append(playerLives[lf.playerUID], lf)
			}
		}
	}
	collectLives(gmParser.Samples, false)
	collectLives(fmParser.Samples, true)

	isAirClass := isAirVehicleClass

	resolveLifeClass := func(vehName string, isAir bool, ps *model.PlayerSummary) string {
		if vehName != "" && vehName != "dummy_plane" {
			vc := ClassifyVehicle(vehName)
			if isAir == isAirClass(vc) {
				return vc
			}
		}
		if ps != nil {
			for _, v := range ps.Vehicles {
				vc := ClassifyVehicle(v)
				if isAir == isAirClass(vc) {
					return vc
				}
			}
		}
		if isAir {
			return "fighter"
		}
		return "medium_tank"
	}

	tracks := map[string][]model.TrackPoint{}
	for pUID, lives := range playerLives {
		sort.Slice(lives, func(i, j int) bool {
			if lives[i].firstMs != lives[j].firstMs {
				return lives[i].firstMs < lives[j].firstMs
			}
			return lives[i].unitUID < lives[j].unitUID
		})

		ps := playersByUID[pUID]
		// Reorder ps.Vehicles so actually-spawned vehicles come FIRST in spawn order
		// (never letting an unspawned hangar plane from rez `crafts` steal index 0!).
		if ps != nil {
			ordered := make([]string, 0, len(ps.Vehicles)+len(lives))
			for _, lf := range lives {
				if lf.vehicleName != "" && lf.vehicleName != "dummy_plane" && !containsStr(ordered, lf.vehicleName) {
					ordered = append(ordered, lf.vehicleName)
				}
			}
			for _, v := range ps.Vehicles {
				if v != "" && v != "dummy_plane" && !containsStr(ordered, v) {
					ordered = append(ordered, v)
				}
			}
			ps.Vehicles = ordered
		}

		var pts []model.TrackPoint
		for li, lf := range lives {
			// Also clip earlier life right before the next respawn starts (handles J-out/crash)
			var nextStartMs uint32
			hasNext := li+1 < len(lives)
			if hasNext {
				nextStartMs = lives[li+1].firstMs
			}

			vc := resolveLifeClass(lf.vehicleName, lf.isAir, ps)
			// Distinct vehicle index per spawned life so frontend ALWAYS breaks trail lines on respawn!
			vIdx := uint8(li)
			if ps != nil && lf.vehicleName != "" {
				for i, v := range ps.Vehicles {
					if v == lf.vehicleName {
						vIdx = uint8(i)
						break
					}
				}
			}
			// If same vehicle type respawned (backup), still encode distinct life index via high bit or sequential slot
			if li > 0 && len(pts) > 0 && pts[len(pts)-1].VehicleIdx == vIdx {
				vIdx = uint8((li) % 250)
			}

			lifeStart := len(pts)
			for _, s := range lf.samples {
				if hasNext && nextStartMs > 200 && s.TimeMs >= nextStartMs-100 {
					break
				}
				tSec := float32(s.TimeMs) / 1000.0
				var hullPtr, pitchPtr, rollPtr *float32
				if s.HasHull && !math.IsNaN(float64(s.HullYaw)) {
					hy := roundAngle3(s.HullYaw)
					hullPtr = &hy
				}
				if s.HasAttitude && !math.IsNaN(float64(s.HullPitch)) && !math.IsNaN(float64(s.HullRoll)) {
					hp := roundAngle3(s.HullPitch)
					hr := roundAngle3(s.HullRoll)
					pitchPtr = &hp
					rollPtr = &hr
				}
				pts = append(pts, model.TrackPoint{
					T:            tSec,
					X:            s.X,
					Y:            s.Y,
					Z:            s.Z,
					HullYaw:      hullPtr,
					HullPitch:    pitchPtr,
					HullRoll:     rollPtr,
					Alive:        true,
					VehicleIdx:   vIdx,
					VehicleClass: vc,
				})
			}
			if len(pts) > lifeStart && (lf.wasKilled || hasNext) {
				pts[len(pts)-1].Alive = false
			}
		}
		if len(pts) >= 2 {
			tracks[pUID] = pts
		}
	}

	// Attach nearest look_yaw & derive fallback hull_yaw (preserving per-life chronological order!)
	hasLookAngles := false
	for pUID, pts := range tracks {
		// Deduplicate near-identical timestamps ONLY within the same life (same VehicleIdx)
		dedup := pts[:0]
		for _, pt := range pts {
			if len(dedup) > 0 && dedup[len(dedup)-1].VehicleIdx == pt.VehicleIdx && pt.T-dedup[len(dedup)-1].T < 0.09 {
				continue
			}
			dedup = append(dedup, pt)
		}
		looks := playerLooks[pUID]
		lIdx := 0
		for i := range dedup {
			if dedup[i].HullYaw == nil && i > 0 && dedup[i].VehicleIdx == dedup[i-1].VehicleIdx {
				dx := float64(dedup[i].X - dedup[i-1].X)
				dz := float64(dedup[i].Z - dedup[i-1].Z)
				if dx*dx+dz*dz > 2.0 {
					y := float32(math.Atan2(dx, dz))
					dedup[i].HullYaw = &y
				}
			}
			if len(looks) > 0 {
				for lIdx+1 < len(looks) && abs32(looks[lIdx+1].tSec-dedup[i].T) <= abs32(looks[lIdx].tSec-dedup[i].T) {
					lIdx++
				}
				if abs32(looks[lIdx].tSec-dedup[i].T) <= 3.0 {
					ly := looks[lIdx].yaw
					dedup[i].LookYaw = &ly
					hasLookAngles = true
				}
			}
		}
		if len(dedup) >= 2 {
			tracks[pUID] = dedup
		} else {
			delete(tracks, pUID)
		}
	}

	// Build real non-kill shot, autocannon/MG burst, and armor-hit events (MPI 0xF0B1/0xD046/0xF01B/0xF01C/0xF144)
	var shots []model.ShotEvent
	if len(shotParser.Events) > 0 {
		openBurstByUID := map[string]float32{}
		lastShotTByUID := map[string]float32{}
		lastHitTByUID := map[string]float32{}
		sampleCam := func(pUID string, tSec float32) (yaw, pitch float32, ok bool) {
			cams := playerCameras[pUID]
			if len(cams) == 0 {
				return 0, 0, false
			}
			// Binary search nearest camera sample
			lo, hi := 0, len(cams)-1
			for lo < hi {
				mid := (lo + hi) >> 1
				if cams[mid].T < tSec {
					lo = mid + 1
				} else {
					hi = mid
				}
			}
			best := cams[lo]
			if lo > 0 && abs32(cams[lo-1].T-tSec) < abs32(best.T-tSec) {
				best = cams[lo-1]
			}
			if abs32(best.T-tSec) > 3.5 {
				return 0, 0, false
			}
			if best.HasGun {
				return best.GunYaw, best.GunPitch, true
			}
			return best.LookYaw, best.LookPitch, true
		}

		for _, ev := range shotParser.Events {
			own := resolveExtUIDOwner(ev.ExtUID)
			if own == nil {
				continue
			}
			pUID := own.playerUID
			shellType := shotParser.AmmoByEID[ev.ExtUID]
			if shellType == "" && own.eid != 0 {
				shellType = shotParser.AmmoByEID[own.eid]
			}
			if shellType == "" {
				// Honest fallback when spawn packet didn't include a readable ammo token
				if ps := playersByUID[pUID]; ps != nil {
					vc := strings.ToLower(ps.VehicleClass)
					switch {
					case vc == "spaa":
						shellType = "mg"
					case vc == "spg":
						shellType = "he"
					case vc == "light_tank" || vc == "medium_tank" || vc == "heavy_tank":
						if br := VehicleBR(own.vehicleName, normalizeBattleType(first.Header.Difficulty, battleTypeStr), true); br >= 7.7 {
							shellType = "apfsds"
						} else {
							shellType = "ap"
						}
					default:
						shellType = "ap"
					}
				}
			}
			tSec := float32(ev.TimeMs) / 1000.0
			switch ev.Kind {
			case "fire_start":
				if _, exists := openBurstByUID[pUID]; !exists {
					openBurstByUID[pUID] = tSec
				}
			case "fire_stop":
				startT, exists := openBurstByUID[pUID]
				if !exists {
					continue
				}
				delete(openBurstByUID, pUID)
				endT := tSec
				if endT <= startT {
					endT = startT + 0.35
				}
				if endT-startT > 4.0 {
					endT = startT + 4.0
				}
				tx, ty, tz, _, ok := SampleTrackState(tracks[pUID], startT)
				if !ok {
					continue
				}
				gy, gp, hasAim := sampleCam(pUID, startT)
				if !hasAim {
					// Fallback for client_local replays (no 0xF0CC): use track look_yaw / hull_yaw
					if _, _, _, _, hy, ly, okYaw := sampleTrackAngles(tracks[pUID], startT); okYaw {
						gy = ly
						gp = 0
						_ = hy
						hasAim = true
					}
				}
				if !hasAim {
					continue
				}
				shots = append(shots, model.ShotEvent{
					T:         startT,
					EndT:      endT,
					UID:       pUID,
					Kind:      "burst",
					ShellType: "mg",
					X:         tx,
					Y:         ty,
					Z:         tz,
					Yaw:       roundAngle3(gy),
					Pitch:     roundAngle3(gp),
				})
			case "shot", "reload":
				if prev, ok := lastShotTByUID[pUID]; ok && tSec-prev < 0.45 {
					continue
				}
				lastShotTByUID[pUID] = tSec
				tx, ty, tz, _, ok := SampleTrackState(tracks[pUID], tSec)
				if !ok {
					continue
				}
				gy, gp, hasAim := sampleCam(pUID, tSec)
				if !hasAim {
					if _, _, _, _, _, ly, okYaw := sampleTrackAngles(tracks[pUID], tSec); okYaw {
						gy = ly
						gp = 0
						hasAim = true
					}
				}
				if !hasAim {
					continue
				}
				shots = append(shots, model.ShotEvent{
					T:         tSec,
					UID:       pUID,
					Kind:      "shot",
					ShellType: shellType,
					X:         tx,
					Y:         ty,
					Z:         tz,
					Yaw:       roundAngle3(gy),
					Pitch:     roundAngle3(gp),
				})
			case "hit":
				if prev, ok := lastHitTByUID[pUID]; ok && tSec-prev < 0.25 {
					continue
				}
				lastHitTByUID[pUID] = tSec
				tx, ty, tz, _, ok := SampleTrackState(tracks[pUID], tSec)
				if !ok {
					continue
				}
				shots = append(shots, model.ShotEvent{
					T:    tSec,
					UID:  pUID,
					Kind: "hit",
					X:    tx,
					Y:    ty,
					Z:    tz,
				})
			}
		}
		// Cap extreme battles to keep JSON snappy
		if len(shots) > 4000 {
			shots = shots[:4000]
		}
	}

	// 7. Build 3D in-flight projectile tracks & link to kill events!
	projectiles := projParser.BuildTracks(func(launcherEID uint64) (string, string, int) {
		var pUID string
		if pid, ok := liveUnitPIDByEID[launcherEID]; ok {
			pUID = pidToPlayerUID[pid]
		}
		if pUID == "" {
			if own := eidIdxToOwner[uint32(launcherEID)&0x3fffff]; own != nil {
				pUID = own.playerUID
			}
		}
		if pUID == "" {
			return "", "", 0
		}
		if ps := playersByUID[pUID]; ps != nil {
			return pUID, ps.Name, ps.Team
		}
		return pUID, "", 0
	})

	// Assemble REAL kill & death events with exact world coordinates from tracks & projectiles!
	var events []model.BattleEvent
	eventKillsByUID := map[string]int{}
	eventDeathsByUID := map[string]int{}
	if killParser != nil {
		type killDedupKey struct {
			killer string
			victim string
		}
		type airKillSplash struct {
			t        float32
			x, z     float32
			dropT    float32
			hasCoord bool
		}
		lastKillTime := map[killDedupKey]float32{}
		usedReleaseIdx := map[string]map[int]bool{}
		lastAirKill := map[string]airKillSplash{}
		usedProjectileIDs := map[string]bool{}

		for _, ke := range killParser.Kills {
			tSec := float32(ke.CurrentTime) / 1000.0
			var killerUID, killerName, victimUID, victimName string

			if own := resolveUnitOwnerAt(ke.KillerUid, ke.CurrentTime); own != nil {
				killerUID = own.playerUID
			} else if mapped, ok := pidToPlayerUID[int(ke.KillerPid)]; ok {
				killerUID = mapped
			}
			if own := resolveUnitOwnerAt(ke.VictimUid, ke.CurrentTime); own != nil {
				victimUID = own.playerUID
			}
			if ps := playersByUID[killerUID]; ps != nil {
				killerName = ps.Name
			}
			if ps := playersByUID[victimUID]; ps != nil {
				victimName = ps.Name
			}
			if killerName == "" && victimName == "" {
				continue
			}

			// Deduplicate duplicate TextKillReport packets emitted within 1.5s for the exact same kill
			if killerUID != "" && victimUID != "" {
				dk := killDedupKey{killer: killerUID, victim: victimUID}
				if prevT, ok := lastKillTime[dk]; ok && abs32(tSec-prevT) <= 1.5 {
					continue
				}
				lastKillTime[dk] = tSec
				if killerUID != victimUID {
					eventKillsByUID[killerUID]++
				}
				eventDeathsByUID[victimUID]++
			}

			// Look up victim position at kill time (fallback killer position)
			var ex, ey, ez float32
			hasVictimCoord := false
			if victimUID != "" {
				if x, y, z, _, ok := SampleTrackState(tracks[victimUID], tSec); ok {
					ex, ey, ez, hasVictimCoord = x, y, z, true
				}
			}
			if !hasVictimCoord && killerUID != "" {
				if x, y, z, _, ok := SampleTrackState(tracks[killerUID], tSec); ok {
					ex, ey, ez = x, y, z
				}
			}

			weapon := strings.TrimSpace(ke.PlayerWeapon)
			if weapon == "" {
				weapon = cleanVehicleID(ke.PlayerVehicle)
			}

			var actorX, actorY, actorZ, launchT float32
			var hasActorPos, isAirWeapon bool
			var projectileID string

			if killerUID != "" && killerUID != victimUID && len(projectiles) > 0 && !isAirGunOrCannon(weapon) {
				if matchedProj := matchKillProjectile(projectiles, usedProjectileIDs, killerUID, tSec, ex, ez, hasVictimCoord); matchedProj != nil {
					usedProjectileIDs[matchedProj.ID] = true
					projectileID = matchedProj.ID
					if matchedProj.Weapon == "" {
						matchedProj.Weapon = weapon
					}
					p0 := matchedProj.Points[0]
					pEnd := matchedProj.Points[len(matchedProj.Points)-1]
					actorX, actorY, actorZ = p0.X, p0.Y, p0.Z
					launchT = p0.T
					hasActorPos = true
					if !hasVictimCoord {
						ex, ey, ez = pEnd.X, pEnd.Y, pEnd.Z
					}
					if matchedProj.Kind == "bomb" || isAirOrdnanceWeapon(weapon) {
						isAirWeapon = true
					} else if _, _, _, actorVCAtLaunch, ok := SampleTrackState(tracks[killerUID], p0.T); ok {
						isAirWeapon = IsAirClass(actorVCAtLaunch)
					}
				}
			}

			if projectileID == "" && hasVictimCoord && killerUID != "" && killerUID != victimUID {
				axKill, ayKill, azKill, actorVCAtKill, actorAtKillOK := SampleTrackState(tracks[killerUID], tSec)
				killerIsAirborne := actorAtKillOK && IsAirClass(actorVCAtKill)
				isAirOrdnance := isAirOrdnanceWeapon(weapon)

				matchedAirDrop := false
				if isAirOrdnance || (killerIsAirborne && !isAirGunOrCannon(weapon)) {
					var tDrop float32
					var hasDrop bool
					if prev, ok := lastAirKill[killerUID]; ok && prev.hasCoord && abs32(tSec-prev.t) <= 1.5 {
						dx := float64(ex - prev.x)
						dz := float64(ez - prev.z)
						if dx*dx+dz*dz <= 150.0*150.0 {
							tDrop = prev.dropT
							hasDrop = true
						}
					}
					if !hasDrop {
						if rels := playerAirReleases[killerUID]; len(rels) > 0 {
							if usedReleaseIdx[killerUID] == nil {
								usedReleaseIdx[killerUID] = make(map[int]bool)
							}
							if dropT, idx, ok := matchAirRelease(rels, usedReleaseIdx[killerUID], tSec); ok {
								usedReleaseIdx[killerUID][idx] = true
								tDrop = dropT
								hasDrop = true
								lastAirKill[killerUID] = airKillSplash{
									t:        tSec,
									x:        ex,
									z:        ez,
									dropT:    dropT,
									hasCoord: true,
								}
							}
						}
					}
					if hasDrop {
						if ax, ay, az, _, ok := SampleTrackState(tracks[killerUID], tDrop); ok {
							actorX, actorY, actorZ = ax, ay, az
							hasActorPos = true
							launchT = tDrop
							isAirWeapon = true
							matchedAirDrop = true
						}
					}
				}

				if !matchedAirDrop && actorAtKillOK {
					actorX, actorY, actorZ = axKill, ayKill, azKill
					hasActorPos = true
					launchT = tSec
					isAirWeapon = IsAirClass(actorVCAtKill)
				}
			}

			events = append(events, model.BattleEvent{
				T:            tSec,
				Type:         "kill",
				ActorUID:     killerUID,
				ActorName:    killerName,
				TargetUID:    victimUID,
				Target:       victimName,
				X:            ex,
				Y:            ey,
				Z:            ez,
				ActorX:       actorX,
				ActorY:       actorY,
				ActorZ:       actorZ,
				HasActorPos:  hasActorPos,
				LaunchT:      launchT,
				IsAirWeapon:  isAirWeapon,
				Weapon:       weapon,
				ProjectileID: projectileID,
			})
		}
	}

	// If rez BLK was missing (e.g. truncated replay), fall back to deduplicated kill-stream counts
	if !hasRez {
		for uid, p := range playersByUID {
			if k := eventKillsByUID[uid]; k > p.Kills {
				p.Kills = k
			}
			if d := eventDeathsByUID[uid]; d > p.Deaths {
				p.Deaths = d
			}
		}
	}

	// 8. Build dynamic capture zone ownership timeline from ReflectionZoneParser!
	var zoneStates []model.ZoneStateChange
	for _, zt := range reflZoneParser.StateTimeline {
		zoneStates = append(zoneStates, model.ZoneStateChange{
			T:        float32(zt.TimeMs) / 1000.0,
			ZoneID:   zt.ZoneID,
			Team:     zt.Team,
			Progress: zt.Progress,
		})
	}

	// Finalize players slice + vehicle classes
	players := make([]model.PlayerSummary, 0, len(playersByUID))
	for _, p := range playersByUID {
		if len(p.Vehicles) > 0 {
			p.VehicleClasses = make([]string, len(p.Vehicles))
			for i, v := range p.Vehicles {
				p.VehicleClasses[i] = ClassifyVehicle(v)
			}
			p.VehicleClass = p.VehicleClasses[0]
		}
		players = append(players, *p)
	}
	sort.Slice(players, func(i, j int) bool {
		if players[i].Team != players[j].Team {
			return players[i].Team < players[j].Team
		}
		return players[i].Kills > players[j].Kills
	})

	duration := float64(maxPktTimeMs) / 1000.0
	if duration <= 0 && maxStartTime > minStartTime {
		duration = float64(maxStartTime - minStartTime)
	}
	if duration <= 0 && first.Header.TimeLimit > 0 {
		duration = float64(first.Header.TimeLimit)
	}

	notes = append(notes, fmt.Sprintf(
		"Decoded %d stream parts (%d seek snapshots skipped, %s), %d packets, %d players, %d tracked players (%d GM + %d FM pts), %d kills, %d projectiles, %d zone updates.",
		len(streamChunks), skippedSnapshots, streamChunks[0].CompType, packetCount, len(players), len(tracks), gmParser.TotalPts, fmParser.TotalPts, len(events), len(projectiles), len(zoneStates),
	))
	if !isServer {
		notes = append(notes, "Локальный клиентский повтор: враги вне зоны засвета не передаются сервером (античит-фильтрация).")
	}

	missionVariant := NormalizeMissionVariantWithMode(missionStr, levelID, missionMode)
	missionLabel := FormatMissionVariantLabel(missionVariant, missionMode, 0, msetUseAltMap)

	rec := &model.BattleRecord{
		SessionID:      first.Header.SessionHEX(),
		Source:         source,
		IsServerReplay: isServer,
		LevelID:        levelID,
		MissionFile:    missionStr,
		MissionMode:    missionMode,
		MissionVariant: missionVariant,
		MissionLabel:   missionLabel,
		BattleType:     normalizeBattleType(first.Header.Difficulty, battleTypeStr),
		Environment:    envStr,
		Visibility:     visStr,
		Result:         battleResult,
		AuthorUID:      authorUID,
		AuthorName:     authorName,
		StartTime:      int64(minStartTime),
		DurationSec:    duration,
		Bounds:         DefaultMapBounds(levelID),
		ZoneStates:     zoneStates,
		Players:        players,
		Tracks:         tracks,
		Cameras:        playerCameras,
		Shots:          shots,
		Events:         events,
		Projectiles:    projectiles,
		TelemetryQuality: model.TelemetryQuality{
			HasPositions:   len(tracks) > 0,
			HasLookAngles:  hasLookAngles,
			HasEvents:      len(events) > 0,
			HasProjectiles: len(projectiles) > 0,
			ChunksCount:    len(rawChunks),
			MissingChunks:  missing,
			ParserEngine:   CurrentParserEngine,
			ParserNotes:    notes,
			ReplayVersion:  uint32(first.Header.Version),
			PacketCount:    packetCount,
		},
	}
	PopulateBattleBR(rec)
	if rec.BattleRating == 0 && msetFallbackBR > 0 {
		rec.BattleRating = msetFallbackBR
	}
	return rec, nil
}

type unitOwnership struct {
	playerUID   string
	vehicleName string
	entityIndex uint32
	unitUID     uint16
	spawnMs     uint32
	eid         uint64
}

type unitLife struct {
	playerUID   string
	unitUID     uint16
	isAir       bool
	vehicleName string
	firstMs     uint32
	killedAtMs  uint32
	wasKilled   bool
	samples     []UnitSample
}

func sampleTrackAngles(pts []model.TrackPoint, tSec float32) (x, y, z float32, vc string, hullYaw, lookYaw float32, ok bool) {
	if len(pts) == 0 {
		return 0, 0, 0, "", 0, 0, false
	}
	lo, hi := 0, len(pts)-1
	for lo < hi {
		mid := (lo + hi) >> 1
		if pts[mid].T < tSec {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	best := pts[lo]
	if lo > 0 && abs32(pts[lo-1].T-tSec) < abs32(best.T-tSec) {
		best = pts[lo-1]
	}
	if best.HullYaw != nil {
		hullYaw = *best.HullYaw
	}
	if best.LookYaw != nil {
		lookYaw = *best.LookYaw
	} else {
		lookYaw = hullYaw
	}
	return best.X, best.Y, best.Z, best.VehicleClass, hullYaw, lookYaw, true
}

func isAirVehicleClass(vc string) bool {
	return vc == "fighter" || vc == "attacker" || vc == "bomber" || vc == "helicopter"
}

// splitUnitSamplesBySpawns splits telemetry samples for a single 11-bit unit UID across
// chronological ECS spawns so reused UIDs keep their own vehicle class and kill clipping.
func splitUnitSamplesBySpawns(u16 uint16, list []UnitSample, isAir bool, spawns []*unitOwnership, killTimes []uint32) []*unitLife {
	if len(list) == 0 || len(spawns) == 0 {
		return nil
	}
	sorted := make([]UnitSample, len(list))
	copy(sorted, list)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].TimeMs < sorted[j].TimeMs })

	grouped := make([][]UnitSample, len(spawns))
	spIdx := 0
	for _, s := range sorted {
		for spIdx+1 < len(spawns) && s.TimeMs >= spawns[spIdx+1].spawnMs {
			spIdx++
		}
		sp := spawns[spIdx]
		if sp.vehicleName != "" && isAir != isAirVehicleClass(ClassifyVehicle(sp.vehicleName)) {
			continue
		}
		grouped[spIdx] = append(grouped[spIdx], s)
	}

	var lives []*unitLife
	for i, sp := range spawns {
		grp := grouped[i]
		if len(grp) == 0 {
			continue
		}
		var nextSpawnMs uint32 = math.MaxUint32
		if i+1 < len(spawns) {
			nextSpawnMs = spawns[i+1].spawnMs
		}
		var winStart uint32
		if i > 0 && sp.spawnMs > 500 {
			winStart = sp.spawnMs - 500
		}
		var killMs uint32
		wasKilled := false
		for _, km := range killTimes {
			if km >= winStart && km < nextSpawnMs {
				killMs = km
				wasKilled = true
				break
			}
		}
		filtered := make([]UnitSample, 0, len(grp))
		for _, s := range grp {
			if wasKilled && s.TimeMs > killMs+400 {
				break
			}
			filtered = append(filtered, s)
		}
		if len(filtered) == 0 {
			continue
		}
		lives = append(lives, &unitLife{
			playerUID:   sp.playerUID,
			unitUID:     u16,
			isAir:       isAir,
			vehicleName: sp.vehicleName,
			firstMs:     filtered[0].TimeMs,
			killedAtMs:  killMs,
			wasKilled:   wasKilled,
			samples:     filtered,
		})
	}
	return lives
}

func matchKillProjectile(projectiles []model.ProjectileTrack, used map[string]bool, killerUID string, evT, ex, ez float32, hasVictimCoord bool) *model.ProjectileTrack {
	var best *model.ProjectileTrack
	bestScore := math.Inf(1)

	for i := range projectiles {
		p := &projectiles[i]
		if p.OwnerUID != killerUID || len(p.Points) == 0 {
			continue
		}
		if p.LaunchT > evT {
			continue
		}
		pEnd := p.Points[len(p.Points)-1]

		var score float64
		if hasVictimCoord {
			if evT < p.EndT-2.0 || evT > p.EndT+3.0 {
				continue
			}
			dx := float64(pEnd.X - ex)
			dz := float64(pEnd.Z - ez)
			dist := math.Sqrt(dx*dx + dz*dz)
			if dist > 250.0 {
				continue
			}
			score = dist + float64(abs32(evT-p.EndT))*10.0
			if used[p.ID] {
				score += 30.0
			}
		} else {
			dt := float64(abs32(p.EndT - evT))
			if dt > 2.0 {
				continue
			}
			score = dt
			if used[p.ID] {
				score += 0.5
			}
		}

		if score < bestScore {
			bestScore = score
			best = p
		}
	}
	return best
}

func matchAirRelease(releases []float32, used map[int]bool, tSec float32) (float32, int, bool) {
	// Prefer the earliest unused release in [tSec - 35.0, tSec - 1.5] for rippled bombs/missiles.
	for i, r := range releases {
		if used[i] {
			continue
		}
		if r >= tSec-35.0 && r <= tSec-1.5 {
			return r, i, true
		}
	}
	// Otherwise pick the closest unused release in [tSec - 45.0, tSec - 1.2].
	for i := len(releases) - 1; i >= 0; i-- {
		if used[i] {
			continue
		}
		r := releases[i]
		if r >= tSec-45.0 && r <= tSec-1.2 {
			return r, i, true
		}
	}
	// If all candidates in window were already paired, fall back to the closest release in window.
	for i := len(releases) - 1; i >= 0; i-- {
		r := releases[i]
		if r >= tSec-45.0 && r <= tSec-1.2 {
			return r, i, true
		}
	}
	return 0, -1, false
}

// SampleTrackState interpolates (x, y, z) and returns VehicleClass along pts at time t,
// preserving VehicleIdx continuity and enforcing max dt <= 15s.
func SampleTrackState(pts []model.TrackPoint, t float32) (x, y, z float32, vc string, ok bool) {
	if len(pts) == 0 {
		return 0, 0, 0, "", false
	}
	idx := sort.Search(len(pts), func(i int) bool { return pts[i].T >= t })
	if idx == 0 {
		if pts[0].T-t > 15 {
			return 0, 0, 0, "", false
		}
		return pts[0].X, pts[0].Y, pts[0].Z, pts[0].VehicleClass, true
	}
	if idx >= len(pts) {
		last := pts[len(pts)-1]
		if t-last.T > 15 {
			return 0, 0, 0, "", false
		}
		return last.X, last.Y, last.Z, last.VehicleClass, true
	}
	a, b := pts[idx-1], pts[idx]
	if a.VehicleIdx != b.VehicleIdx {
		dtA := t - a.T
		dtB := b.T - t
		if dtA <= dtB && dtA <= 15 {
			return a.X, a.Y, a.Z, a.VehicleClass, true
		}
		if dtB <= 15 {
			return b.X, b.Y, b.Z, b.VehicleClass, true
		}
		return 0, 0, 0, "", false
	}
	dt := b.T - a.T
	if dt <= 0 {
		return a.X, a.Y, a.Z, a.VehicleClass, true
	}
	if dt > 15 {
		if t-a.T <= 15 {
			return a.X, a.Y, a.Z, a.VehicleClass, true
		}
		if b.T-t <= 15 {
			return b.X, b.Y, b.Z, b.VehicleClass, true
		}
		return 0, 0, 0, "", false
	}
	frac := (t - a.T) / dt
	return a.X + (b.X-a.X)*frac, a.Y + (b.Y-a.Y)*frac, a.Z + (b.Z-a.Z)*frac, a.VehicleClass, true
}

func abs32(v float32) float32 {
	if v < 0 {
		return -v
	}
	return v
}

func cleanVehicleID(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, "\\", "/")
	if idx := strings.LastIndex(s, "/"); idx >= 0 {
		s = s[idx+1:]
	}
	s = strings.TrimSuffix(s, ".blk")
	return strings.ToLower(strings.TrimSpace(s))
}

func inferMissionMode(missionFile, battleType string) string {
	s := strings.ToLower(missionFile + " " + battleType)
	switch {
	case strings.Contains(s, "_dom") || strings.Contains(s, "domination"):
		return "dom"
	case strings.Contains(s, "_conq") || strings.Contains(s, "conquest"):
		return "conq"
	case strings.Contains(s, "_bttl") || strings.Contains(s, "battle"):
		return "bttl"
	case strings.Contains(s, "_bto") || strings.Contains(s, "break"):
		return "bto"
	default:
		return "other"
	}
}

func decompressPayload(payload []byte) ([]byte, string, string) {
	if len(payload) < 4 {
		return nil, "", ""
	}
	if bytes.HasPrefix(payload, zstdMagic) {
		dec, err := zstd.NewReader(bytes.NewReader(payload))
		if err != nil {
			return nil, "zstd", fmt.Sprintf("zstd init error: %v", err)
		}
		defer dec.Close()
		out, err := io.ReadAll(io.LimitReader(dec, int64(MaxChunkPayload)+1))
		if len(out) > MaxChunkPayload {
			return out[:MaxChunkPayload], "zstd", fmt.Sprintf("zstd stream exceeded %d-byte limit and was truncated", MaxChunkPayload)
		}
		if err != nil && !errors.Is(err, io.EOF) {
			return out, "zstd", fmt.Sprintf("zstd read warning: %v", err)
		}
		return out, "zstd", ""
	}
	if payload[0] == 0x78 && (int(payload[0])*256+int(payload[1]))%31 == 0 {
		zr, err := zlib.NewReader(bytes.NewReader(payload))
		if err != nil {
			return nil, "zlib", fmt.Sprintf("zlib init error: %v", err)
		}
		defer zr.Close()
		out, err := io.ReadAll(io.LimitReader(zr, int64(MaxChunkPayload)+1))
		if len(out) > MaxChunkPayload {
			return out[:MaxChunkPayload], "zlib", fmt.Sprintf("zlib stream exceeded %d-byte limit and was truncated", MaxChunkPayload)
		}
		if err != nil && !errors.Is(err, io.EOF) {
			return out, "zlib", fmt.Sprintf("zlib read warning: %v", err)
		}
		return out, "zlib", ""
	}
	return nil, "", ""
}

func isFiniteCoord(x, y, z float64) bool {
	if math.IsNaN(x) || math.IsNaN(y) || math.IsNaN(z) || math.IsInf(x, 0) || math.IsInf(y, 0) || math.IsInf(z, 0) {
		return false
	}
	return math.Abs(x) < 100000 && math.Abs(z) < 100000 && math.Abs(y) < 30000
}

func normalizeLevelID(level string) string {
	s := strings.ReplaceAll(strings.TrimSpace(level), "\\", "/")
	if s == "" {
		return "unknown"
	}
	base := path.Base(s)
	base = strings.TrimSuffix(base, ".bin")
	base = strings.TrimSuffix(base, ".blk")
	if base == "" || base == "." || base == "/" {
		return "unknown"
	}
	return strings.ToLower(base)
}

// normalizeBattleType decodes War Thunder's difficulty byte:
// low 2 bits encode Arcade (0), Realistic (1), Simulator (2) (e.g. 0x75 & 0x03 == 1 -> realistic).
func normalizeBattleType(diff byte, raw string) string {
	switch diff & 0x03 {
	case 0:
		return "arcade"
	case 1:
		return "realistic"
	case 2:
		return "simulator"
	}
	if raw != "" {
		return strings.ToLower(raw)
	}
	return "realistic"
}

func extractPlayersFromRez(rez map[string]any, out map[string]*model.PlayerSummary) {
	var walk func(v any)
	walk = func(v any) {
		switch node := v.(type) {
		case map[string]any:
			name := firstString(node, "name", "nick", "playerName")
			uid := firstIDString(node, "userId", "uid", "id")
			if name != "" && (uid != "" || hasAnyKey(node, "team", "kills", "groundKills", "deaths", "crafts")) {
				if uid == "" {
					uid = "name_" + strings.ToLower(name)
				}
				p, exists := out[uid]
				if !exists {
					p = &model.PlayerSummary{UID: uid, Name: name}
					out[uid] = p
				}
				if p.Name == "" {
					p.Name = name
				}
				if t := firstInt(node, "team"); t == 1 || t == 2 {
					p.Team = t
				}
				if sq := firstInt(node, "squad", "squadId", "auto_squad"); sq > 0 {
					p.SquadID = sq
				}
				if hasAnyKey(node, "groundKills", "navalKills") {
					// War Thunder rez player[] splits player kills across kills (air), groundKills, and navalKills.
					airK := firstInt(node, "kills", "airKills")
					groundK := firstInt(node, "groundKills")
					navalK := firstInt(node, "navalKills")
					if airK > p.AirKills {
						p.AirKills = airK
					}
					if groundK > p.GroundKills {
						p.GroundKills = groundK
					}
					if navalK > p.NavalKills {
						p.NavalKills = navalK
					}
					if totalK := p.AirKills + p.GroundKills + p.NavalKills; totalK > p.Kills {
						p.Kills = totalK
					}
				} else if k := firstInt(node, "kills", "airKills"); k > p.Kills {
					p.Kills = k
				}
				if d := firstInt(node, "deaths"); d > p.Deaths {
					p.Deaths = d
				}
				if a := firstInt(node, "assists"); a > p.Assists {
					p.Assists = a
				}
				if c := firstInt(node, "captureZone", "captures"); c > p.Captures {
					p.Captures = c
				}
				if sc := firstInt(node, "score"); sc > p.Score {
					p.Score = sc
				}
				if crafts, ok := node["crafts"].(map[string]any); ok {
					for _, cv := range crafts {
						if s, ok := cv.(string); ok {
							cs := cleanVehicleID(s)
							if cs != "" && cs != "dummy_plane" && !containsStr(p.Vehicles, cs) {
								p.Vehicles = append(p.Vehicles, cs)
							}
						}
					}
				}
			}
			for _, child := range node {
				walk(child)
			}
		case []any:
			for _, elem := range node {
				walk(elem)
			}
		}
	}
	walk(rez)
}

func firstString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return ""
}

func firstIDString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			switch x := v.(type) {
			case string:
				if strings.TrimSpace(x) != "" {
					return strings.TrimSpace(x)
				}
			case int:
				if x > 0 {
					return strconv.Itoa(x)
				}
			case int32:
				if x > 0 {
					return strconv.FormatInt(int64(x), 10)
				}
			case int64:
				if x > 0 {
					return strconv.FormatInt(x, 10)
				}
			case uint32:
				if x > 0 {
					return strconv.FormatUint(uint64(x), 10)
				}
			case uint64:
				if x > 0 {
					return strconv.FormatUint(x, 10)
				}
			}
		}
	}
	return ""
}

func firstInt(m map[string]any, keys ...string) int {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			switch x := v.(type) {
			case int:
				return x
			case int32:
				return int(x)
			case int64:
				return int(x)
			case uint32:
				return int(x)
			case uint64:
				return int(x)
			case float64:
				return int(x)
			}
		}
	}
	return 0
}

func hasAnyKey(m map[string]any, keys ...string) bool {
	for _, k := range keys {
		if _, ok := m[k]; ok {
			return true
		}
	}
	return false
}

func containsStr(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}

// stripClanTag strips leading War Thunder squadron tags like "=CLAN= PlayerOne" -> "PlayerOne".
func stripClanTag(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	// Squadron tags are formatted as "<delim><TAG><delim> <nick>" (e.g. "=CLAN= ", "[ABC] ", "-XYZ- ", "^TAG^ ", "*TAG* ")
	if idx := strings.IndexByte(s, ' '); idx > 1 && idx < len(s)-1 {
		prefix := s[:idx]
		first := prefix[0]
		last := prefix[len(prefix)-1]
		isTag := (first == '=' && last == '=') ||
			(first == '[' && last == ']') ||
			(first == '-' && last == '-') ||
			(first == '^' && last == '^') ||
			(first == '*' && last == '*') ||
			(first == '_' && last == '_')
		if isTag {
			return strings.TrimSpace(s[idx+1:])
		}
	}
	return s
}
