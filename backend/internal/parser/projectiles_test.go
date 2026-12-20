package parser

import (
	"encoding/binary"
	"math"
	"testing"

	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/danet"
	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/packet"
	packetecs2 "github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/packet/parser/ecs2"

	"wt-replay-analyzer/internal/model"
)

func writeBitsMSB(buf []byte, bitOff int, val uint32, nbits int) {
	for i := 0; i < nbits; i++ {
		bit := (val >> uint(nbits-1-i)) & 1
		pos := bitOff + i
		if bit == 1 {
			buf[pos>>3] |= 1 << uint(7-(pos&7))
		}
	}
}

func writeDanet32(buf []byte, bitOff int, val uint32) {
	var b [4]byte
	binary.LittleEndian.PutUint32(b[:], val)
	for byteIdx := 0; byteIdx < 4; byteIdx++ {
		writeBitsMSB(buf, bitOff+byteIdx*8, uint32(b[byteIdx]), 8)
	}
}

func encodeEIDBits(buf []byte, bitOff int, eidIdx uint32) {
	b0 := byte(eidIdx & 0x3f)
	b1 := byte((eidIdx >> 8) & 0xff)
	b2 := byte(((eidIdx >> 6) & 0x03) << 6)
	writeBitsMSB(buf, bitOff, uint32(b0), 8)
	writeBitsMSB(buf, bitOff+8, uint32(b1), 8)
	writeBitsMSB(buf, bitOff+16, uint32(b2), 8)
}

func encodeShellsPos(buf []byte, tv1Bit int, x, y, z float64) {
	x22 := uint32(math.Round((x/15000.0 + 1.0) * 2097152.0))
	y20 := uint32(math.Round((y/15000.0 + 1.0) * 524288.0))
	z22 := uint32(math.Round((z/15000.0 + 1.0) * 2097152.0))
	tv1 := (x22 << 10) | ((y20 >> 10) & 0x3ff)
	tv2 := ((y20 & 0x3ff) << 22) | (z22 & 0x3fffff)
	writeDanet32(buf, tv1Bit, tv1)
	writeDanet32(buf, tv1Bit+32, tv2)
}

func makeShellsPacket(timeMs uint32, mid uint16, rc, bc byte, bodyBytes int, fill func(body []byte, bOff int)) *packet.Packet {
	body := make([]byte, bodyBytes)
	// Compressed nbits header: 2 bytes (`0x80 0x04` -> bOff = 2)
	body[0] = 0x80
	body[1] = 0x04
	body[2] = rc
	body[3] = bc
	fill(body, 2)

	pl := make([]byte, 4+len(body))
	pl[0] = 0x02
	pl[1] = 0x58
	binary.LittleEndian.PutUint16(pl[2:4], mid)
	copy(pl[4:], body)

	return &packet.Packet{
		PacketType:    4,
		CurrentTime:   timeMs,
		PacketPayload: pl,
	}
}

func makeRocketEntity(eid, launcherEID uint64, tmpl string, lx, ly, lz, launchT float32, b1, b2, b3 int) packetecs2.ParsedPacketECS {
	fixed := make([]byte, 99)
	binary.LittleEndian.PutUint32(fixed[8:12], math.Float32bits(lx))
	binary.LittleEndian.PutUint32(fixed[12:16], math.Float32bits(ly))
	binary.LittleEndian.PutUint32(fixed[16:20], math.Float32bits(lz))
	binary.LittleEndian.PutUint32(fixed[36:40], math.Float32bits(100))
	binary.LittleEndian.PutUint32(fixed[62:66], math.Float32bits(launchT))

	ent := &packetecs2.Entity{
		Template: tmpl,
	}
	ent.Data.AddComponent(&packetecs2.Component{
		Value: RocketRaw{
			Eid1:     launcherEID,
			Fixed792: fixed,
			Blob1:    make([]byte, b1),
			Blob2:    make([]byte, b2),
			Blob3:    make([]byte, b3),
		},
	}, "rocket")

	return packetecs2.ParsedPacketECS{
		Messages: []*packetecs2.Message{
			{
				EID:    eid,
				Parsed: []any{ent},
			},
		},
	}
}

func makeDestructionPacket(timeMs uint32, eids ...uint64) *packet.Packet {
	// Write 32-bit EIDs (first16 & 3 == 0: raw = ((eid & 0x3fffff) << 2) | ((eid >> 22) << 24))
	pl := make([]byte, 2+4*len(eids))
	pl[0] = 0x26
	pl[1] = byte(len(eids) - 1)
	off := 2
	for _, eid := range eids {
		raw := uint32(((eid & 0x3fffff) << 2) | ((eid >> 22) << 24))
		binary.LittleEndian.PutUint32(pl[off:off+4], raw)
		off += 4
	}
	return &packet.Packet{
		PacketType:    6,
		CurrentTime:   timeMs,
		PacketPayload: pl,
	}
}

func TestUnpackShellsPosAndBitReaders(t *testing.T) {
	wantX, wantY, wantZ := 527.5, 687.5, -268.0
	for bitOff := 0; bitOff < 8; bitOff++ {
		buf := make([]byte, 24)
		eid := uint32(0x05f1)
		encodeEIDBits(buf, 32+bitOff, eid)
		encodeShellsPos(buf, 32+bitOff+27, wantX, wantY, wantZ)

		// Compare readEIDFromBitsFast against danet.BitReader
		br := &danet.BitReader{Data: buf, BitOffset: 32 + bitOff}
		b0, _ := br.ReadByte()
		b1, _ := br.ReadByte()
		b2, _ := br.ReadByte()
		refEID := uint32(b0&0x3f) | (uint32(b2>>6) << 6) | (uint32(b1) << 8)
		gotEID := readEIDFromBitsFast(buf, 32+bitOff)
		if gotEID != eid || gotEID != refEID {
			t.Fatalf("bitOff=%d eid mismatch: got=0x%04x ref=0x%04x want=0x%04x", bitOff, gotEID, refEID, eid)
		}

		// Compare readDanetBits32 against danet.BitReader
		br2 := &danet.BitReader{Data: buf, BitOffset: 32 + bitOff + 27}
		var b4 [4]byte
		_, _ = br2.ReadBitsInto(32, b4[:])
		refU32 := binary.LittleEndian.Uint32(b4[:])
		gotU32 := readDanetBits32(buf, 32+bitOff+27)
		if gotU32 != refU32 {
			t.Fatalf("bitOff=%d u32 mismatch: got=0x%08x ref=0x%08x", bitOff, gotU32, refU32)
		}

		gx, gy, gz, ok := unpackShellsPos(buf, 32+bitOff+27)
		if !ok {
			t.Fatalf("bitOff=%d expected ok=true", bitOff)
		}
		if math.Abs(gx-wantX) > 0.05 || math.Abs(gy-wantY) > 0.05 || math.Abs(gz-wantZ) > 0.05 {
			t.Fatalf("bitOff=%d pos=(%.3f,%.3f,%.3f) want=(%.3f,%.3f,%.3f)", bitOff, gx, gy, gz, wantX, wantY, wantZ)
		}
	}

	if _, _, _, ok := unpackShellsPos(make([]byte, 8), 8); ok {
		t.Fatalf("expected out-of-bounds unpackShellsPos to return ok=false")
	}
}

func TestProjectileParserMultiEntryDownsampleAndFilter(t *testing.T) {
	pp := NewProjectileParser()

	// 1. Flare [0,0,0] -> must be ignored
	pp.HandleECSPackets(10000, []packetecs2.ParsedPacketECS{
		makeRocketEntity(0x00400100, 0x01, "rocket", 0, 100, 0, 10.0, 0, 0, 0),
	})
	// 2. SAM [0,0,3] -> sam_atgm (eidIdx=0x027f)
	pp.HandleECSPackets(20000, []packetecs2.ParsedPacketECS{
		makeRocketEntity(0x0040027f, 0x10, "rocket", -350, 11, -848, 20.0, 0, 0, 3),
	})
	// 3. Two simultaneous GBU-8 bombs [0,4,57] -> bomb (eidIdx=0x05f1, 0x00bc)
	pp.HandleECSPackets(20050, []packetecs2.ParsedPacketECS{
		makeRocketEntity(0x000005f1, 0x20, "bomb", -246, 687, 2011, 20.05, 0, 4, 57),
		makeRocketEntity(0x004000bc, 0x20, "bomb", -76, 549, 1481, 20.05, 0, 4, 57),
	})
	// 4. Bogus short-travel missile (<15m) -> filtered out
	pp.HandleECSPackets(20100, []packetecs2.ParsedPacketECS{
		makeRocketEntity(0x00000701, 0x30, "rocket", 500, 20, 500, 20.1, 0, 0, 56),
	})

	// Feed 0xF11A (server replay) updates for SAM across 0.6s at 10 Hz (downsampled to ~5 Hz, preserving last point)
	for step := 1; step <= 6; step++ {
		tMs := uint32(20000 + step*100)
		pk := makeShellsPacket(tMs, 0xF11A, 1, 0, 40, func(body []byte, bOff int) {
			encodeEIDBits(body, (bOff+2)*8, 0x027f)
			encodeShellsPos(body, (bOff+2)*8+27, -350, 11+float64(step)*20, -848+float64(step)*60)
		})
		pp.ParsePacket(pk)
	}

	// Feed multi-entry 0xF0DB packet containing BOTH bombs (rc=0, bc=2) at t=20.30s and t=20.60s
	for _, tMs := range []uint32{20300, 20600} {
		dt := float64(tMs-20050) / 1000.0
		pk := makeShellsPacket(tMs, 0xF0DB, 0, 2, 190, func(body []byte, bOff int) {
			// Bomb 1 at standard Entry 1 bit offset (bOff+3)*8 = 40
			encodeEIDBits(body, (bOff+3)*8, 0x05f1)
			encodeShellsPos(body, (bOff+3)*8+27, -246+dt*90, 687-dt*70, 2011-dt*250)
			// Bomb 2 at bit-shifted Entry 2 offset 826 (matching real WT multi-bomb layout)
			encodeEIDBits(body, 826, 0x00bc)
			encodeShellsPos(body, 826+27, -76+dt*80, 549-dt*65, 1481-dt*230)
		})
		pp.ParsePacket(pk)
	}

	// Short missile moves only 3m -> must be filtered out
	pp.ParsePacket(makeShellsPacket(20200, 0xF0DB, 1, 0, 40, func(body []byte, bOff int) {
		encodeEIDBits(body, (bOff+2)*8, 0x0701)
		encodeShellsPos(body, (bOff+2)*8+27, 502, 20, 502)
	}))

	// Destroy SAM at t=20.60s
	pp.ParsePacket(makeDestructionPacket(20600, 0x0040027f))

	tracks := pp.BuildTracks(func(launcherEID uint64) (string, string, int) {
		switch launcherEID {
		case 0x10:
			return "u_sam", "PantsirPlayer", 1
		case 0x20:
			return "u_cas", "PilotPlayer", 2
		default:
			return "", "", 0
		}
	})

	if len(tracks) != 3 {
		t.Fatalf("expected 3 valid projectiles (flare + short missile filtered), got %d: %+v", len(tracks), tracks)
	}

	byKind := map[string]int{}
	for _, tr := range tracks {
		byKind[tr.Kind]++
		if len(tr.Points) < 2 {
			t.Fatalf("projectile %s has <2 points", tr.ID)
		}
	}
	if byKind["sam_atgm"] != 1 || byKind["bomb"] != 2 {
		t.Fatalf("unexpected projectile kinds: %+v", byKind)
	}

	// Verify SAM launch point and final point were preserved after 5 Hz downsampling
	sam := tracks[0]
	if sam.OwnerUID != "u_sam" || sam.Team != 1 || sam.Points[0].T != 20.0 || sam.Points[len(sam.Points)-1].T != 20.6 {
		t.Fatalf("unexpected SAM track endpoints: %+v", sam)
	}
	if len(sam.Points) != 4 { // t=20.0 (launch), 20.2, 20.4, 20.6 (last)
		t.Fatalf("expected 4 downsampled 5Hz points for 0.6s SAM flight, got %d: %+v", len(sam.Points), sam.Points)
	}
}

func TestMatchKillProjectileAndAirGunBoundary(t *testing.T) {
	if isAirGunOrCannon("130mm_9m120_1") {
		t.Fatalf("130mm ATGM must not match 30mm air cannon substring")
	}
	if !isAirGunOrCannon("30mm_gsh_30_2") || !isAirGunOrCannon("20mm_m61a1") {
		t.Fatalf("expected real air cannons to still match isAirGunOrCannon")
	}

	projs := []model.ProjectileTrack{
		{
			ID:       "p_1",
			Kind:     "missile",
			OwnerUID: "u_killer",
			LaunchT:  100.0,
			EndT:     104.8,
			Points: []model.ProjectilePoint{
				{T: 100.0, X: 1550, Y: 50, Z: -5160},
				{T: 104.8, X: 1827, Y: 165, Z: -7175},
			},
		},
		{
			ID:       "p_2",
			Kind:     "bomb",
			OwnerUID: "u_killer",
			LaunchT:  220.0,
			EndT:     228.2,
			Points: []model.ProjectilePoint{
				{T: 220.0, X: -246, Y: 687, Z: 2011},
				{T: 228.2, X: 526, Y: 5, Z: -267},
			},
		},
	}
	used := map[string]bool{}

	// Spotted bomb kill within 250m
	m1 := matchKillProjectile(projs, used, "u_killer", 228.7, 527.5, -268.0, true)
	if m1 == nil || m1.ID != "p_2" {
		t.Fatalf("expected bomb p_2 to match spotted kill, got %+v", m1)
	}

	// Unspotted AIM-9M kill (hasVictimCoord == false) matched by time window
	m2 := matchKillProjectile(projs, used, "u_killer", 104.9, 1550, -5160, false)
	if m2 == nil || m2.ID != "p_1" {
		t.Fatalf("expected missile p_1 to match unspotted kill, got %+v", m2)
	}
}
