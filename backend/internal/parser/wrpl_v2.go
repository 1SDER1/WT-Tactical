package parser

import (
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"path"
	"sort"
	"strconv"
	"strings"

	"github.com/klauspost/compress/zstd"
	"github.com/maxsupermanhd/wrpl-inspector/v2/wrpl"
	"github.com/maxsupermanhd/wrpl-inspector/v2/wrpl/packet"
	packetkill "github.com/maxsupermanhd/wrpl-inspector/v2/wrpl/packet/parser/kill"
	packetmovement "github.com/maxsupermanhd/wrpl-inspector/v2/wrpl/packet/parser/movement"
	packetslot "github.com/maxsupermanhd/wrpl-inspector/v2/wrpl/packet/parser/slot"

	"wt-replay-analyzer/internal/model"
)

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

// tryParseWithWrplV2 attempts full Layer-2 decoding using wrpl-inspector/v2/wrpl
// + Zstandard/zlib auto-detection. Returns (nil, nil) if the input does not match
// the 1234-byte real War Thunder header layout (e.g. legacy/synthetic fixtures).
func tryParseWithWrplV2(inputs []NamedChunk, source string) (*model.BattleRecord, error) {
	chunks := make([]*decodedV2Chunk, 0, len(inputs))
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

		// Verify whether payload after 1234+SettingsBLKSize starts with zstd or zlib
		// (or has a valid FAT/FAT_ZSTD BLK at offset 1234). If not, let native_v1 handle it.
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

		chunks = append(chunks, &decodedV2Chunk{
			Header:     hdr,
			SourceName: in.Name,
			Settings:   settings,
			Results:    rez,
			Stream:     stream,
			CompType:   compType,
			Note:       note,
		})
	}

	if len(chunks) == 0 {
		return nil, nil
	}

	// Sort by ReplayPartNumber, then filename.
	sort.Slice(chunks, func(i, j int) bool {
		if chunks[i].Header.ReplayPartNumber != chunks[j].Header.ReplayPartNumber {
			return chunks[i].Header.ReplayPartNumber < chunks[j].Header.ReplayPartNumber
		}
		return chunks[i].SourceName < chunks[j].SourceName
	})

	first := chunks[0]
	expectedSession := first.Header.SessionID
	seenParts := make(map[int]bool, len(chunks))
	maxPart := 0
	var combinedStream bytes.Buffer
	var settingsBlob, rezBlob []byte
	var notes []string
	var minStartTime, maxStartTime uint32

	var missing []int
	seenSet := make(map[int]bool, len(chunks))
	for _, c := range chunks {
		if len(chunks) > 1 {
			if expectedSession == 0 || c.Header.SessionID == 0 || c.Header.SessionID != expectedSession {
				return nil, fmt.Errorf("session ID mismatch or missing in %s: got %016x, expected non-zero %016x",
					c.SourceName, c.Header.SessionID, expectedSession)
			}
		}
		p := int(c.Header.ReplayPartNumber)
		if seenSet[p] {
			notes = append(notes, fmt.Sprintf("%s: duplicate ReplayPartNumber %d skipped", c.SourceName, p))
			continue
		}
		seenSet[p] = true
		seenParts[p] = true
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
		if len(c.Results) > 0 {
			rezBlob = c.Results
		}
		if len(c.Stream) > 0 {
			combinedStream.Write(c.Stream)
		}
		if c.Note != "" {
			notes = append(notes, fmt.Sprintf("%s: %s", c.SourceName, c.Note))
		}
	}
	if len(chunks) > 1 || maxPart > 0 {
		for idx := 0; idx <= maxPart; idx++ {
			if !seenParts[idx] {
				missing = append(missing, idx)
			}
		}
	}

	isServer := first.Header.IsServer() || len(chunks) > 1 || source == "server_cdn" || source == "server_local"
	levelStr := readCString(first.Header.Raw_Level[:])
	missionStr := readCString(first.Header.Raw_LevelSettings[:])
	battleTypeStr := readCString(first.Header.Raw_BattleType[:])
	envStr := readCString(first.Header.Raw_Environment[:])
	visStr := readCString(first.Header.Raw_Visibility[:])
	levelID := normalizeLevelID(levelStr)

	// Parse m_set and rez BLKs using wrpl.ParseBlk!
	playersMap := map[string]*model.PlayerSummary{}
	if len(rezBlob) > 0 {
		if rezMap, err := wrpl.ParseBlk(rezBlob); err == nil {
			extractPlayersFromRez(rezMap, playersMap)
		} else {
			notes = append(notes, fmt.Sprintf("rez BLK parse warning: %v", err))
		}
	}
	if len(settingsBlob) > 0 {
		if msetMap, err := wrpl.ParseBlk(settingsBlob); err == nil {
			if dt := findDifficultyString(msetMap); dt != "" {
				battleTypeStr = dt
			}
		}
	}

	// Decode decompressed packet stream via wrpl-inspector packet parsers!
	slotParser := &packetslot.PacketSlotParser{}
	moveParser := &packetmovement.PacketMovementParser{}
	killParser := &packetkill.PacketKillParser{}

	packetCount := 0
	moveCount := 0
	killCount := 0
	driftedKillCount := 0
	var maxPktTimeMs uint32
	eidTracks := map[uint64][]model.TrackPoint{}
	var events []model.BattleEvent

	if combinedStream.Len() > 0 {
		psr := packet.NewPacketStreamReader(bytes.NewReader(combinedStream.Bytes()))
		var pk packet.Packet
		for {
			isEOF, err := psr.ReadPacket(&pk)
			if isEOF || err != nil {
				if err != nil {
					notes = append(notes, fmt.Sprintf("packet stream ended after %d packets: %v", packetCount, err))
				}
				break
			}
			packetCount++
			if pk.CurrentTime > maxPktTimeMs && pk.CurrentTime < 4*3600*1000 {
				maxPktTimeMs = pk.CurrentTime
			}
			if pk.PacketType == 4 && len(pk.PacketPayload) >= 4 {
				// Slot / player metadata packets
				if matchesConditions(pk.PacketPayload, slotParser.ParsesMatching()[4]) {
					_, _ = slotParser.Parse(&pk)
				}
				// Full-precision movement packets
				if matchesConditions(pk.PacketPayload, moveParser.ParsesMatching()[4]) {
					if res, perr := moveParser.Parse(&pk); perr == nil && res != nil {
						if mv, ok := res.(*packetmovement.EntityMovement); ok && isFiniteCoord(mv.X, mv.Y, mv.Z) {
							moveCount++
							tSec := float32(mv.Time) / 1000.0
							pts := eidTracks[mv.EID]
							// Downsample per EID to ~1 Hz to keep JSON compact and canvas silky smooth
							if len(pts) == 0 || tSec-pts[len(pts)-1].T >= 0.9 {
								var hullPtr *float32
								if len(pts) > 0 {
									prev := pts[len(pts)-1]
									dx := float64(float32(mv.X) - prev.X)
									dz := float64(float32(mv.Z) - prev.Z)
									if dx*dx+dz*dz > 1.0 {
										yaw := float32(math.Atan2(dx, dz))
										hullPtr = &yaw
									}
								}
								eidTracks[mv.EID] = append(pts, model.TrackPoint{
									T:       tSec,
									X:       float32(mv.X),
									Y:       float32(mv.Y),
									Z:       float32(mv.Z),
									HullYaw: hullPtr,
									Alive:   true,
								})
							}
						}
					}
				}
				// Kill packets (validate fixed marker bytes & non-empty vehicle to avoid patch-drift fabrication)
				if matchesConditions(pk.PacketPayload, killParser.ParsesMatching()[4]) {
					if hasValidKillSignature(pk.PacketPayload) {
						if res, perr := killParser.Parse(&pk); perr == nil && res != nil {
							if ke, ok := res.(*packetkill.KillEntry); ok && isPrintableASCII(ke.KillerVehicle) {
								killCount++
								actorName := fmt.Sprintf("slot_%d", ke.KillerID)
								actorUID := strconv.Itoa(int(ke.KillerID))
								if p := slotParser.Players[ke.KillerID]; p != nil && p.Name != "" {
									actorName = p.Name
									if p.UserID != 0 {
										actorUID = strconv.FormatUint(uint64(p.UserID), 10)
									}
								}
								events = append(events, model.BattleEvent{
									T:         float32(pk.CurrentTime) / 1000.0,
									Type:      "kill",
									ActorUID:  actorUID,
									ActorName: actorName,
									Weapon:    ke.KillerVehicle,
								})
							} else {
								driftedKillCount++
							}
						}
					} else {
						driftedKillCount++
					}
				}
			}
		}
	}

	// Merge slot-discovered players with rez players.
	for slotIdx, sp := range slotParser.Players {
		if sp == nil || sp.Name == "" {
			continue
		}
		uid := strconv.FormatUint(uint64(sp.UserID), 10)
		if sp.UserID == 0 {
			uid = fmt.Sprintf("slot_%d", slotIdx)
		}
		if existing, ok := playersMap[uid]; ok {
			if existing.Name == "" {
				existing.Name = sp.Name
			}
		} else {
			playersMap[uid] = &model.PlayerSummary{
				UID:  uid,
				Name: sp.Name,
				Team: 1 + (slotIdx % 2),
			}
		}
	}

	players := make([]model.PlayerSummary, 0, len(playersMap))
	for _, p := range playersMap {
		players = append(players, *p)
	}
	sort.Slice(players, func(i, j int) bool {
		if players[i].Team != players[j].Team {
			return players[i].Team < players[j].Team
		}
		return players[i].Kills > players[j].Kills
	})

	// Convert EID tracks into string-keyed tracks map (and create synthetic entity entries if unmapped to player UID).
	tracks := make(map[string][]model.TrackPoint, len(eidTracks))
	for eid, pts := range eidTracks {
		if len(pts) < 2 {
			continue
		}
		key := fmt.Sprintf("eid_%d", eid)
		tracks[key] = pts
	}

	duration := float64(maxPktTimeMs) / 1000.0
	if duration <= 0 && maxStartTime > minStartTime {
		duration = float64(maxStartTime - minStartTime)
	}
	if duration <= 0 && first.Header.TimeLimit > 0 {
		duration = float64(first.Header.TimeLimit)
	}

	notes = append(notes, fmt.Sprintf("Decoded %d chunks (%s, %d KB inflated), %d packets, %d players, %d movement samples (%d entities), %d kill packets.",
		len(chunks), chunks[0].CompType, combinedStream.Len()/1024, packetCount, len(players), moveCount, len(tracks), killCount))
	if !isServer {
		notes = append(notes, "Client replay detected: unspotted enemy positions are culled by the game server.")
	}
	if driftedKillCount > 0 && killCount == 0 {
		notes = append(notes, fmt.Sprintf("Suppressed %d unverified kill packet candidates (patch %d kill packet layout drifted; scoreboard K/D extracted from rez BLK).", driftedKillCount, first.Header.Version))
	}
	if len(tracks) == 0 {
		notes = append(notes, "No legacy movement packet signatures matched this War Thunder patch version (packet layout drifted; player roster & match metadata extracted from BLK/stream).")
	}

	return &model.BattleRecord{
		SessionID:      first.Header.SessionHEX(),
		Source:         source,
		IsServerReplay: isServer,
		LevelID:        levelID,
		MissionFile:    missionStr,
		BattleType:     normalizeBattleType(first.Header.Difficulty, battleTypeStr),
		Environment:    envStr,
		Visibility:     visStr,
		StartTime:      int64(minStartTime),
		DurationSec:    duration,
		Bounds:         DefaultMapBounds(levelID),
		Players:        players,
		Tracks:         tracks,
		Events:         events,
		TelemetryQuality: model.TelemetryQuality{
			HasPositions:  len(tracks) > 0,
			HasLookAngles: false,
			HasEvents:     len(events) > 0,
			ChunksCount:   len(chunks),
			MissingChunks: missing,
			ParserEngine:  "wrpl_inspector_v2",
			ParserNotes:   notes,
			ReplayVersion: uint32(first.Header.Version),
			PacketCount:   packetCount,
		},
	}, nil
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

// hasValidKillSignature verifies the legacy wrpl-inspector kill packet marker bytes
// (payload[5:8] == 00 FE 3F and payload[9:12] == 00 00 00) so patch-drifted packets
// are never misattributed as bogus kill events.
func hasValidKillSignature(payload []byte) bool {
	if len(payload) < 14 {
		return false
	}
	return payload[5] == 0x00 && payload[6] == 0xfe && payload[7] == 0x3f &&
		payload[9] == 0x00 && payload[10] == 0x00 && payload[11] == 0x00
}

func isPrintableASCII(s string) bool {
	if len(s) < 2 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] > 0x7e {
			return false
		}
	}
	return true
}

func matchesConditions(payload []byte, groups [][]packet.ParsingCondition) bool {
	for _, conds := range groups {
		ok := true
		for _, c := range conds {
			if c.Pos >= len(payload) || payload[c.Pos] != c.Val {
				ok = false
				break
			}
		}
		if ok {
			return true
		}
	}
	return false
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

func normalizeBattleType(diff byte, raw string) string {
	switch diff & 0x0F {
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

func findDifficultyString(m map[string]any) string {
	if v, ok := m["difficulty"].(string); ok && v != "" {
		return strings.ToLower(v)
	}
	return ""
}

// extractPlayersFromRez walks the decoded War Thunder `rez` BLK map to pull
// authoritative player rosters, teams, kills, deaths, assists, captures, and vehicles.
func extractPlayersFromRez(rez map[string]any, out map[string]*model.PlayerSummary) {
	// War Thunder rez BLK stores players under "player" (list or map) and stats under "uiScriptsData"/"playersInfo".
	var walk func(v any)
	walk = func(v any) {
		switch node := v.(type) {
		case map[string]any:
			// Check if this map looks like a player entry (has name + userId/id/team/kills)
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
				if k := firstInt(node, "kills", "groundKills", "airKills"); k > p.Kills {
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
				if crafts, ok := node["crafts"].(map[string]any); ok {
					for _, cv := range crafts {
						if s, ok := cv.(string); ok && s != "" && !containsStr(p.Vehicles, s) {
							p.Vehicles = append(p.Vehicles, s)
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
