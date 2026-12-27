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

type testShellEntry struct {
	flagByte byte
	eidIdx   uint32
	isFloat  bool
	x, y, z  float64
	tick1    byte
	tick2    byte
	varBits  uint16
}

func encodeShellsFloatPos(buf []byte, posBit int, x, y, z float64) {
	writeDanet32(buf, posBit, math.Float32bits(float32(x)))
	writeDanet32(buf, posBit+32, math.Float32bits(float32(y)))
	writeDanet32(buf, posBit+64, math.Float32bits(float32(z)))
}

func writeCompressedSmall(buf []byte, bitOff *int, val byte) {
	// danet ReadCompressed encodes values < 128 in 1 byte.
	writeBitsMSB(buf, *bitOff, uint32(val), 8)
	*bitOff += 8
}

func writeCompressed2B(buf []byte, bitOff *int, val uint16) {
	// danet ReadCompressed encodes 7-bit LEB128-style varints: LSB-first 7-bit chunks with bit 7 continuation flag.
	b0 := byte(val&0x7f) | 0x80
	b1 := byte((val >> 7) & 0x7f)
	writeBitsMSB(buf, *bitOff, uint32(b0), 8)
	*bitOff += 8
	writeBitsMSB(buf, *bitOff, uint32(b1), 8)
	*bitOff += 8
}

func makeExactShellsPacket(timeMs uint32, mid uint16, sections [][]testShellEntry) *packet.Packet {
	// Build payload bits into a generous temporary buffer first, then prefix nbits.
	payload := make([]byte, 2048)
	bitOff := 0
	for _, entries := range sections {
		writeBitsMSB(payload, bitOff, uint32(len(entries)), 8)
		bitOff += 8
		for _, e := range entries {
			writeBitsMSB(payload, bitOff, uint32(e.flagByte), 8)
			bitOff += 8
			encodeEIDBits(payload, bitOff, e.eidIdx)
			if e.isFloat {
				pos := bitOff + 26
				payload[pos>>3] |= 1 << uint(7-(pos&7))
				encodeShellsFloatPos(payload, bitOff+27, e.x, e.y, e.z)
				bitOff += 27 + 96
			} else {
				encodeShellsPos(payload, bitOff+27, e.x, e.y, e.z)
				bitOff += 27 + 64
			}
			writeCompressedSmall(payload, &bitOff, e.tick1)
			bitOff += 201
			writeCompressedSmall(payload, &bitOff, e.tick2)
			bitOff += 57
			var lenBytes [2]byte
			binary.LittleEndian.PutUint16(lenBytes[:], e.varBits)
			writeBitsMSB(payload, bitOff, uint32(lenBytes[0]), 8)
			writeBitsMSB(payload, bitOff+8, uint32(lenBytes[1]), 8)
			bitOff += 16
			bitOff += int(e.varBits)
		}
	}

	nbits := uint16(bitOff)
	body := make([]byte, 2+(bitOff+7)/8+2)
	hdrBit := 0
	if nbits < 128 {
		writeCompressedSmall(body, &hdrBit, byte(nbits))
	} else {
		writeCompressed2B(body, &hdrBit, nbits)
	}
	for i := 0; i < bitOff; i++ {
		bit := (payload[i>>3] >> uint(7-(i&7))) & 1
		if bit == 1 {
			dst := hdrBit + i
			body[dst>>3] |= 1 << uint(7-(dst&7))
		}
	}
	body = body[:(hdrBit+bitOff+7)/8]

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

func TestDecodeShellsDataExactMultiSectionAndFloat32(t *testing.T) {
	pk := makeExactShellsPacket(10500, 0xF11A, [][]testShellEntry{
		{
			{flagByte: 0x01, eidIdx: 0x027f, isFloat: false, x: 1200.5, y: 450.25, z: -3400.75, tick1: 5, tick2: 2, varBits: 13},
			{flagByte: 0x03, eidIdx: 0x0311, isFloat: true, x: 25600.0, y: 6670.0, z: -29700.0, tick1: 9, tick2: 4, varBits: 7},
		},
		{
			{flagByte: 0x02, eidIdx: 0x05f1, isFloat: false, x: -500.0, y: 1200.0, z: 800.0, tick1: 3, tick2: 1, varBits: 0},
		},
	})

	entries, ok := decodeShellsDataExact(pk.PacketPayload[4:])
	if !ok {
		t.Fatalf("expected decodeShellsDataExact ok=true")
	}
	if len(entries) != 3 {
		t.Fatalf("expected 3 entries, got %d: %+v", len(entries), entries)
	}
	if entries[0].section != 0 || entries[0].flagByte != 0x01 || entries[0].eidIdx != 0x027f || entries[0].isFloat {
		t.Fatalf("unexpected entry[0]: %+v", entries[0])
	}
	if math.Abs(entries[0].x-1200.5) > 0.05 || math.Abs(entries[0].y-450.25) > 0.05 || math.Abs(entries[0].z+3400.75) > 0.05 {
		t.Fatalf("unexpected entry[0] coords: %+v", entries[0])
	}
	if entries[1].section != 0 || entries[1].flagByte != 0x03 || entries[1].eidIdx != 0x0311 || !entries[1].isFloat {
		t.Fatalf("unexpected entry[1]: %+v", entries[1])
	}
	if entries[1].x != 25600.0 || entries[1].y != 6670.0 || entries[1].z != -29700.0 {
		t.Fatalf("unexpected entry[1] float32 coords: %+v", entries[1])
	}
	if entries[2].section != 1 || entries[2].flagByte != 0x02 || entries[2].eidIdx != 0x05f1 || entries[2].isFloat {
		t.Fatalf("unexpected entry[2]: %+v", entries[2])
	}

	// Corrupt trailing length by truncating 1 byte -> must return ok=false.
	truncated := pk.PacketPayload[4 : len(pk.PacketPayload)-1]
	if _, ok := decodeShellsDataExact(truncated); ok {
		t.Fatalf("expected truncated packet to fail exact decode")
	}
}

func TestProjectileParserBVRFloat32AndBoundaryCrossing(t *testing.T) {
	pp := NewProjectileParser()

	// BVR missile launched far outside +-15000m (posFlag=1) and flying for 110s (< 120s max lifetime).
	pp.HandleECSPackets(10000, []packetecs2.ParsedPacketECS{
		makeRocketEntity(0x00400301, 0x10, "rocket", 25600, 6670, -29700, 10.0, 0, 0, 56),
	})
	// Missile crossing the +-15000m encoding boundary from packed (posFlag=0) to raw float32 (posFlag=1).
	pp.HandleECSPackets(20000, []packetecs2.ParsedPacketECS{
		makeRocketEntity(0x00400402, 0x20, "rocket", -14947, 5200, 1000, 20.0, 0, 0, 56),
	})

	// BVR samples at high speed outside +-15km, including long flight time within 120s lifetime.
	bvrSteps := []struct {
		tMs     uint32
		x, y, z float64
	}{
		{10250, 25750, 6690, -29500},
		{10500, 25900, 6710, -29300},
		{11000, 26300, 6750, -28700},
		{11250, 26550, 6770, -28400},
	}
	for _, s := range bvrSteps {
		pp.ParsePacket(makeExactShellsPacket(s.tMs, 0xF0DB, [][]testShellEntry{
			{{flagByte: 0x01, eidIdx: 0x0301, isFloat: true, x: s.x, y: s.y, z: s.z, tick1: 1, tick2: 1, varBits: 5}},
		}))
	}

	// Boundary crossing: -14981 (packed) -> -15015 (float32) -> -15049 (float32).
	crossSteps := []struct {
		tMs     uint32
		isFloat bool
		x, y, z float64
	}{
		{20250, false, -14981, 5200, 1000},
		{20500, true, -15015, 5200, 1000},
		{20750, true, -15049, 5200, 1000},
	}
	for _, s := range crossSteps {
		pp.ParsePacket(makeExactShellsPacket(s.tMs, 0xF11A, [][]testShellEntry{
			{{flagByte: 0x01, eidIdx: 0x0402, isFloat: s.isFloat, x: s.x, y: s.y, z: s.z, tick1: 2, tick2: 2, varBits: 11}},
		}))
	}

	tracks := pp.BuildTracks(nil)
	if len(tracks) != 2 {
		t.Fatalf("expected 2 tracks, got %d: %+v", len(tracks), tracks)
	}
	bvr := tracks[0]
	if bvr.Points[len(bvr.Points)-1].X != 26550 || bvr.Points[len(bvr.Points)-1].Z != -28400 {
		t.Fatalf("unexpected BVR endpoint: %+v", bvr.Points[len(bvr.Points)-1])
	}
	cross := tracks[1]
	if len(cross.Points) != 4 {
		t.Fatalf("expected 4 points across +-15km boundary crossing, got %d: %+v", len(cross.Points), cross.Points)
	}
	if math.Abs(float64(cross.Points[1].X)+14981) > 0.1 || cross.Points[2].X != -15015 || cross.Points[3].X != -15049 {
		t.Fatalf("unexpected boundary crossing points: %+v", cross.Points)
	}

	// Verify 120s lifetime allows samples at launchT+110s and prunes at launchT+121s.
	ppLife := NewProjectileParser()
	ppLife.HandleECSPackets(0, []packetecs2.ParsedPacketECS{
		makeRocketEntity(0x00400505, 0x30, "rocket", 0, 5000, 0, 0.0, 0, 0, 56),
	})
	ppLife.ParsePacket(makeExactShellsPacket(1000, 0xF11A, [][]testShellEntry{
		{{flagByte: 0x01, eidIdx: 0x0505, isFloat: false, x: 500, y: 5000, z: 0, varBits: 3}},
	}))
	ap := ppLife.active[0x0505]
	if ap == nil {
		t.Fatalf("expected active projectile at t=1s")
	}
	// Exact mode allows high-speed 2200 m/s (dt=1s, dist=2200m).
	if !isPlausibleProjectileStep(ap, 2.0, 2700, 5000, 0, true) {
		t.Fatalf("expected exact mode to accept 2200 m/s BVR step")
	}
	// Exact mode rejects dt>4s && dist>6000m teleport.
	if isPlausibleProjectileStep(ap, 6.0, 7500, 5000, 0, true) {
		t.Fatalf("expected exact mode to reject dt=5s dist=7000m jump")
	}
	ppLife.pruneActive(110.0)
	if ppLife.active[0x0505] == nil {
		t.Fatalf("expected projectile to stay active at t=110s (<120s lifetime)")
	}
	ppLife.pruneActive(121.0)
	if ppLife.active[0x0505] != nil {
		t.Fatalf("expected projectile to be pruned at t=121s (>120s lifetime)")
	}
}

func TestProjectileParserFallbackHardening(t *testing.T) {
	pp := NewProjectileParser()
	pp.HandleECSPackets(10000, []packetecs2.ParsedPacketECS{
		makeRocketEntity(0x00400601, 0x10, "rocket", 0, 500, 0, 10.0, 0, 0, 56),
		makeRocketEntity(0x00400602, 0x10, "rocket", 1000, 500, 1000, 10.0, 0, 0, 56),
	})

	// 1. Underground coordinate (Y=-5000) in fallback packet must be rejected.
	pp.ParsePacket(makeShellsPacket(10500, 0xF0DB, 1, 0, 40, func(body []byte, bOff int) {
		encodeEIDBits(body, (bOff+2)*8, 0x0601)
		encodeShellsPos(body, (bOff+2)*8+27, 50, -5000, 50)
	}))
	// 2. Large dt (dt=10s) in fallback packet must be rejected.
	pp.ParsePacket(makeShellsPacket(20000, 0xF0DB, 1, 0, 40, func(body []byte, bOff int) {
		encodeEIDBits(body, (bOff+2)*8, 0x0601)
		encodeShellsPos(body, (bOff+2)*8+27, 500, 500, 500)
	}))
	// 3. Non-zero EID pad bits [18..25] in fallback scan must be rejected.
	pp.ParsePacket(makeShellsPacket(10500, 0xF0DB, 1, 0, 120, func(body []byte, bOff int) {
		encodeEIDBits(body, (bOff+2)*8, 0x0601)
		writeBitsMSB(body, (bOff+2)*8+18, 0x01, 8)
		encodeShellsPos(body, (bOff+2)*8+27, 100, 500, 0)
	}))
	// 4. Valid fallback step using posFlag=1 float32 for eid 0x0602, then >110 deg reversal >250m rejected.
	pp.ParsePacket(makeShellsPacket(10200, 0xF0DB, 1, 0, 40, func(body []byte, bOff int) {
		eidBit := (bOff + 2) * 8
		encodeEIDBits(body, eidBit, 0x0602)
		pos := eidBit + 26
		body[pos>>3] |= 1 << uint(7-(pos&7))
		encodeShellsFloatPos(body, eidBit+27, 1200, 500, 1000)
	}))
	pp.ParsePacket(makeShellsPacket(10400, 0xF0DB, 1, 0, 40, func(body []byte, bOff int) {
		eidBit := (bOff + 2) * 8
		encodeEIDBits(body, eidBit, 0x0602)
		encodeShellsPos(body, eidBit+27, 1450, 500, 1000)
	}))
	// Now reverse sharply (-180 deg, dist=300m > 250m) -> must be rejected!
	pp.ParsePacket(makeShellsPacket(10600, 0xF0DB, 1, 0, 40, func(body []byte, bOff int) {
		eidBit := (bOff + 2) * 8
		encodeEIDBits(body, eidBit, 0x0602)
		encodeShellsPos(body, eidBit+27, 1150, 500, 1000)
	}))

	tracks := pp.BuildTracks(nil)
	if len(tracks) != 1 {
		t.Fatalf("expected only eid 0x0602 to survive fallback checks, got %d: %+v", len(tracks), tracks)
	}
	last := tracks[0].Points[len(tracks[0].Points)-1]
	if math.Abs(float64(last.X)-1450) > 0.1 {
		t.Fatalf("expected sharp reversal to be rejected leaving last.X=1450, got %+v", last)
	}
}
