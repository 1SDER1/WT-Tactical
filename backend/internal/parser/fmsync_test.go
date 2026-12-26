package parser

import (
	"encoding/binary"
	"math"
	"testing"

	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/packet"
)

type bitWriter struct {
	data []byte
	bits int
}

func (w *bitWriter) writeBit(b bool) {
	byteIdx := w.bits >> 3
	if byteIdx >= len(w.data) {
		w.data = append(w.data, 0)
	}
	if b {
		w.data[byteIdx] |= 1 << (7 - (w.bits & 7))
	}
	w.bits++
}

func (w *bitWriter) writeBits(val uint64, n int) {
	for i := n - 1; i >= 0; i-- {
		w.writeBit(((val >> i) & 1) != 0)
	}
}

func (w *bitWriter) writeByte(b byte) {
	w.writeBits(uint64(b), 8)
}

func (w *bitWriter) writeBytes(p []byte) {
	for _, b := range p {
		w.writeByte(b)
	}
}

func (w *bitWriter) writeU16LE(v uint16) {
	var buf [2]byte
	binary.LittleEndian.PutUint16(buf[:], v)
	w.writeBytes(buf[:])
}

func (w *bitWriter) writeU32LE(v uint32) {
	var buf [4]byte
	binary.LittleEndian.PutUint32(buf[:], v)
	w.writeBytes(buf[:])
}

func (w *bitWriter) writeF32LE(v float32) {
	w.writeU32LE(math.Float32bits(v))
}

func (w *bitWriter) writeCompressed(v uint64) {
	for {
		b := byte(v & 0x7f)
		v >>= 7
		if v != 0 {
			b |= 0x80
		}
		w.writeByte(b)
		if v == 0 {
			return
		}
	}
}

func (w *bitWriter) alignToByte() {
	rem := w.bits & 7
	if rem != 0 {
		w.writeBits(0, 8-rem)
	}
}

func writeHeaderUID(w *bitWriter, hasUID bool, uid uint16) {
	w.writeBit(hasUID)
	if hasUID {
		w.writeCompressed(uint64(uid))
	}
}

func writeFMPosHeader(w *bitWriter, x, y, z float32, packedEuler uint32) {
	w.writeBit(false) // noData
	w.writeBit(false) // b0
	w.writeBit(true)  // b1
	w.writeBit(false) // fVar41LessThan0p5
	w.writeU32LE(0)   // some_uint
	w.writeBit(false) // unk4
	w.writeBit(false) // unk5
	w.writeCompressed(0)
	w.writeF32LE(x)
	w.writeF32LE(y)
	w.writeF32LE(z)
	w.writeU32LE(packedEuler)
	w.writeU32LE(0x11223344) // velocity
	w.alignToByte()
	w.writeBytes([]byte{0x08, 0x88, 0x00, 0x00, 0x00, 0x0f, 0x00}) // Unk13 (7B)
}

func TestFMSyncParserMultiAircraftPacket(t *testing.T) {
	var w bitWriter

	// Entry 1: uid=235, minimal aircraft (no sensors, no CM, no targets, u14=false, u17=false)
	euler1 := uint32(256) << 19 // positive heading
	writeHeaderUID(&w, true, 235)
	writeFMPosHeader(&w, 100.5, 200.25, -300.75, euler1)
	w.writeBit(false) // someBool (v101431)
	w.writeByte(1)    // numEngines
	w.writeBit(false) // hasPwr
	w.writeByte(0x07) // e0
	w.writeBit(false) // hasP2
	w.writeByte(0)    // e3
	w.writeByte(0)    // e4
	w.writeByte(0)    // sensorsCount
	w.writeByte(0)    // cmCount
	w.writeBits(0, 4) // targetsCount
	w.writeBit(false) // u14
	w.writeBit(false) // u17

	// Entry 2: delta uid=236, noData=true (skipped)
	writeHeaderUID(&w, false, 0)
	w.writeBit(true)

	// Entry 3: uid=249, exercises someBool (+2B), 2 engines, sensors (type 1 w/ neg bp & vec + type 2 w/ firstBool=false),
	// CM (+CounterMeasuresU0), 2 targets (t4=true and t2=true/t4=false/t12/t15/t16/t18 + v101431 trailing bit), u14, u17/u18.
	euler2 := (uint32(1) << 31) | (uint32(512) << 19) // negative heading
	writeHeaderUID(&w, true, 249)
	writeFMPosHeader(&w, 5330.0, 1379.5, 17976.25, euler2)
	w.writeBit(true)          // someBool (v101431)
	w.writeU16LE(0xabcd)      // val_6
	w.writeByte(2)            // numEngines
	w.writeBit(true)          // eng[0] hasPwr
	w.writeByte(0x07)         // eng[0] e0
	w.writeU16LE(0x7fe2)      // eng[0] power
	w.writeBit(true)          // eng[0] hasP2
	w.writeByte(0x11)         // eng[0] e2
	w.writeByte(0x01)         // eng[0] e3
	w.writeByte(0x02)         // eng[0] e4
	w.writeBit(false)         // eng[1] hasPwr
	w.writeByte(0x07)         // eng[1] e0
	w.writeBit(false)         // eng[1] hasP2
	w.writeByte(0x00)         // eng[1] e3
	w.writeByte(0x00)         // eng[1] e4
	w.writeByte(2)            // sensorsCount
	w.writeBit(true)          // sen[0] firstBool
	w.writeByte(0x10)         // sen[0] type 1
	w.writeBit(true)          // sen[0] d0
	w.writeU16LE(0x8001)      // sen[0] bp (< 0 as int16 -> +1B Unk6[0])
	w.writeBytes(make([]byte, 10))
	w.writeByte(0xaa)         // sen[0] Unk6[0]
	w.writeBit(true)          // sen[0] bt
	w.writeByte(0x55)         // sen[0] Unk8
	w.writeBit(true)          // sen[0] hasVec
	w.writeBits(2, 6)         // sen[0] vecLen = 2
	w.writeU32LE(0x12345678)  // sen[0] vec[0]
	w.writeU32LE(0x9abcdef0)  // sen[0] vec[1]
	w.writeBits(0, 6)         // sen[0] vecTail
	w.writeBit(false)         // sen[1] firstBool=false
	w.writeByte(0x23)         // sen[1] type 2 (returns early without vector)
	w.writeByte(0x1f)         // SensorsUnk0
	w.writeByte(1)            // cmCount
	w.writeByte(0x01)         // cm[0].V1
	w.writeByte(0x02)         // cm[0].V2
	w.writeByte(0x09)         // CounterMeasuresU0
	w.writeBits(2, 4)         // targetsCount = 2
	// target 0: t2=false, t4=true
	w.writeByte(0x01)
	w.writeByte(0x05)
	w.writeBit(false) // t2
	w.writeBit(true)  // t4
	w.writeBytes(make([]byte, 18))
	w.writeF32LE(390.0) // t9
	w.writeBit(false)   // t10
	w.writeBit(false)   // t11
	w.writeBit(false)   // t12
	w.writeBit(false)   // t14
	w.writeBit(false)   // t15
	w.writeBit(false)   // t16
	w.writeBit(false)   // t18
	w.writeBit(false)   // v101431 trailing bit
	// target 1: t2=true, t4=false (24B), t12/t15/t16/t18=true
	w.writeByte(0x03)
	w.writeByte(0x07)
	w.writeBit(true) // t2
	w.writeBytes(make([]byte, 12))
	w.writeBit(false) // t4
	w.writeBytes(make([]byte, 24))
	w.writeF32LE(390.0)      // t9
	w.writeBit(false)        // t10
	w.writeBit(false)        // t11
	w.writeBit(true)         // t12
	w.writeByte(0x04)        // t13
	w.writeBit(false)        // t14
	w.writeBit(true)         // t15
	w.writeBit(true)         // t16
	w.writeByte(0x08)        // t17
	w.writeBit(true)         // t18
	w.writeU32LE(0xdeadbeef) // t19
	w.writeBit(false)        // v101431 trailing bit
	w.writeBit(true)         // u14
	w.writeU16LE(1)          // u15
	w.writeU16LE(2)          // u16
	w.writeBit(true)         // u17
	w.writeU32LE(10)         // u18 = 10 bits
	w.writeBits(0x2aa, 10)

	// Entry 4: uid=253 (local player's aircraft in a multi-aircraft packet!)
	euler3 := uint32(768) << 19
	writeHeaderUID(&w, true, 253)
	writeFMPosHeader(&w, 482.5, 1691.0, 4776.25, euler3)
	w.writeBit(false) // someBool
	w.writeByte(1)    // numEngines
	w.writeBit(false) // hasPwr
	w.writeByte(0x07) // e0
	w.writeBit(false) // hasP2
	w.writeByte(0)    // e3
	w.writeByte(0)    // e4
	w.writeByte(1)    // sensorsCount
	w.writeBit(false) // sen[0] firstBool
	w.writeByte(0x40) // sen[0] type 4
	w.writeBit(true)  // sen[0] hasData
	w.writeBytes(make([]byte, 12))
	w.writeBit(false) // sen[0] hasVec
	w.writeByte(0x00) // SensorsUnk0
	w.writeByte(0)    // cmCount
	w.writeBits(0, 4) // targetsCount
	w.writeBit(false) // u14
	w.writeBit(false) // u17

	// End sentinel 0x7FF
	writeHeaderUID(&w, true, 0x7FF)
	w.alignToByte()

	p := NewFMSyncParser()
	p.ParsePacket(&packet.Packet{
		CurrentTime:   390000,
		PacketType:    2,
		PacketPayload: w.data,
	})

	if p.TotalPts != 3 {
		t.Fatalf("expected 3 decoded aircraft samples, got %d (samples=%v)", p.TotalPts, p.Samples)
	}
	want := []struct {
		uid     uint16
		x, y, z float32
		yaw     float32
	}{
		{235, 100.5, 200.25, -300.75, normalizeYawRad(float32(256)*float32(math.Pi)/1023.0 + float32(math.Pi/2))},
		{249, 5330.0, 1379.5, 17976.25, normalizeYawRad(-float32(512)*float32(math.Pi)/1023.0 + float32(math.Pi/2))},
		{253, 482.5, 1691.0, 4776.25, normalizeYawRad(float32(768)*float32(math.Pi)/1023.0 + float32(math.Pi/2))},
	}
	for _, tc := range want {
		got := p.Samples[tc.uid]
		if len(got) != 1 {
			t.Fatalf("uid %d: expected 1 sample, got %d", tc.uid, len(got))
		}
		s := got[0]
		if !s.IsAir || !s.HasHull {
			t.Fatalf("uid %d: expected IsAir=true HasHull=true, got %+v", tc.uid, s)
		}
		if s.X != tc.x || s.Y != tc.y || s.Z != tc.z {
			t.Fatalf("uid %d: pos got (%v,%v,%v), want (%v,%v,%v)", tc.uid, s.X, s.Y, s.Z, tc.x, tc.y, tc.z)
		}
		if math.Abs(float64(s.HullYaw-tc.yaw)) > 1e-5 {
			t.Fatalf("uid %d: yaw got %v, want %v", tc.uid, s.HullYaw, tc.yaw)
		}
	}
	if len(p.Samples[236]) != 0 {
		t.Fatalf("uid 236 (noData=true) should have 0 samples, got %d", len(p.Samples[236]))
	}
}

func TestFMSyncParserTruncatedPacketSafe(t *testing.T) {
	var w bitWriter
	writeHeaderUID(&w, true, 249)
	writeFMPosHeader(&w, 1000.0, 500.0, 2000.0, uint32(100)<<19)
	w.writeBit(false) // someBool
	w.writeByte(1)    // numEngines (truncated right here)

	p := NewFMSyncParser()
	p.ParsePacket(&packet.Packet{
		CurrentTime:   10000,
		PacketType:    2,
		PacketPayload: w.data,
	})
	if len(p.Samples[249]) != 1 || p.TotalPts != 1 {
		t.Fatalf("expected truncated packet to keep first decoded entry safely, got TotalPts=%d samples=%v", p.TotalPts, p.Samples)
	}
}

func TestSplitUnitSamplesBySpawnsReusedUID(t *testing.T) {
	spawns := []*unitOwnership{
		{playerUID: "63926058", vehicleName: "f_16a_block_10", unitUID: 173, spawnMs: 156510},
		{playerUID: "63926058", vehicleName: "f_15a", unitUID: 173, spawnMs: 437000},
	}
	samples := []UnitSample{
		{TimeMs: 211700, UID: 173, IsAir: true, X: 1, Y: 100, Z: 1},
		{TimeMs: 424700, UID: 173, IsAir: true, X: 2, Y: 100, Z: 2},
		{TimeMs: 427000, UID: 173, IsAir: true, X: 3, Y: 10, Z: 3},  // wreck after kill at 424900 -> clipped
		{TimeMs: 437200, UID: 173, IsAir: true, X: 4, Y: 500, Z: 4}, // respawn f_15a -> kept
		{TimeMs: 525600, UID: 173, IsAir: true, X: 5, Y: 800, Z: 5}, // respawn f_15a -> kept
	}
	kills := []uint32{424900}

	lives := splitUnitSamplesBySpawns(173, samples, true, spawns, kills)
	if len(lives) != 2 {
		t.Fatalf("expected 2 lives for reused UID 173, got %d", len(lives))
	}
	if lives[0].vehicleName != "f_16a_block_10" || !lives[0].wasKilled || len(lives[0].samples) != 2 {
		t.Fatalf("life 0 mismatch: %+v", lives[0])
	}
	if lives[1].vehicleName != "f_15a" || lives[1].wasKilled || len(lives[1].samples) != 2 {
		t.Fatalf("life 1 mismatch: %+v", lives[1])
	}

	// Verify air/ground class mismatch filtering across reused UID 179 (yak_130_early -> ussr_t_80u).
	mixedSpawns := []*unitOwnership{
		{playerUID: "p25", vehicleName: "yak_130_early", unitUID: 179, spawnMs: 265400},
		{playerUID: "p25", vehicleName: "ussr_t_80u", unitUID: 179, spawnMs: 436300},
	}
	fmSamples := []UnitSample{
		{TimeMs: 270000, UID: 179, IsAir: true},
		{TimeMs: 437000, UID: 179, IsAir: true}, // stale FM packet after tank spawn -> ignored
	}
	airLives := splitUnitSamplesBySpawns(179, fmSamples, true, mixedSpawns, nil)
	if len(airLives) != 1 || airLives[0].vehicleName != "yak_130_early" || len(airLives[0].samples) != 1 {
		t.Fatalf("expected 1 yak_130_early air life with 1 sample, got %+v", airLives)
	}
}

func TestGMSyncEulerPitchRollDecoding(t *testing.T) {
	// Encode v1=0, b1=1, vals=[0, +16384 (+45 deg nose up), -16384 (+90 deg right side down)], bool2=0, bool3=1, pos=(10, 5.5, 20)
	var w bitWriter
	w.writeByte(0)
	w.writeBit(true)
	w.writeU16LE(0)
	w.writeU16LE(uint16(16384))
	neg := int16(-16384)
	w.writeU16LE(uint16(neg))
	w.writeBit(false) // bool2
	w.writeBit(true)  // bool3 (float32 pos)
	w.writeF32LE(10.0)
	w.writeF32LE(5.5)
	w.writeF32LE(20.0)
	w.alignToByte()

	s, ok := parseGMVehiclePos(w.data, false, 42, 1200)
	if !ok || !s.HasAttitude {
		t.Fatalf("expected valid sample with attitude, got ok=%v %+v", ok, s)
	}
	wantPitch := float32(16384) / 32767.0 * float32(math.Pi/2)
	wantRoll := float32(16384) / 32767.0 * float32(math.Pi)
	if math.Abs(float64(s.HullPitch-wantPitch)) > 1e-4 {
		t.Fatalf("pitch got %v, want %v", s.HullPitch, wantPitch)
	}
	if math.Abs(float64(s.HullRoll-wantRoll)) > 1e-4 {
		t.Fatalf("roll got %v, want %v", s.HullRoll, wantRoll)
	}
}

func TestFMSyncEulerPitchRollDecoding(t *testing.T) {
	// heading=+256, attitude=+255 (+45 deg climb), bank=-512 (sign bit 29 set -> roll = +pi/2 right bank)
	packed := (uint32(256) << 19) | (uint32(255) << 10) | (uint32(1) << 29) | uint32(512)
	var w bitWriter
	writeHeaderUID(&w, true, 100)
	writeFMPosHeader(&w, 10.0, 500.0, 20.0, packed)
	w.writeBit(false)
	w.writeByte(0)
	w.writeByte(0)
	w.writeByte(0)
	w.writeBits(0, 4)
	w.writeBit(false)
	w.writeBit(false)
	writeHeaderUID(&w, true, 0x7FF)
	w.alignToByte()

	p := NewFMSyncParser()
	p.ParsePacket(&packet.Packet{CurrentTime: 5000, PacketType: 2, PacketPayload: w.data})
	got := p.Samples[100]
	if len(got) != 1 || !got[0].HasAttitude {
		t.Fatalf("expected 1 FM sample with attitude, got %+v", got)
	}
	wantPitch := float32(255) * float32(math.Pi/2) / 511.0
	wantRoll := float32(512) * float32(math.Pi) / 1023.0
	if math.Abs(float64(got[0].HullPitch-wantPitch)) > 1e-4 {
		t.Fatalf("FM pitch got %v, want %v", got[0].HullPitch, wantPitch)
	}
	if math.Abs(float64(got[0].HullRoll-wantRoll)) > 1e-4 {
		t.Fatalf("FM roll got %v, want %v", got[0].HullRoll, wantRoll)
	}
}
