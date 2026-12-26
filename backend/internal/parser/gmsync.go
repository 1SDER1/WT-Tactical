package parser

import (
	"bytes"
	"encoding/binary"
	"io"
	"math"

	"github.com/klauspost/compress/zstd"
	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/danet"
	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/idfieldserializer"
	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/packet"
)

// --- RLE0KI & net::DeltaComp(5, 13) for War Thunder GMSync (0xF074 / 0xF073) ---

const (
	rleParityNo  = 111
	rleParityYes = 222
	rleZR0       = 0
	rleKI6       = 1
	rleKI2       = 2
	rleZR1       = 3
	rleKI8       = 4
)

func rle0kiDecompress(src []byte) ([]byte, bool) {
	if len(src) == 0 {
		return nil, true
	}
	limit := len(src) - 1
	parity := src[limit]
	if parity != rleParityNo && parity != rleParityYes {
		return nil, true
	}

	maxOut := len(src)*10 + 64
	if maxOut > 65536 {
		maxOut = 65536
	}
	out := make([]byte, maxOut)
	dstIdx := 0
	offset := 0
	code := -1
	super := -1
	var val [2]int

	for i := 0; i < limit; i++ {
		b := int(src[i])
		klim := 2
		if i == limit-1 && parity != rleParityYes {
			klim = 1
		}
		for k := 0; k < klim; k++ {
			val[0] = (b >> (k * 4)) & 3
			val[1] = (b >> (2 + k*4)) & 3
			num := 0

			if code != rleKI8 {
				code = val[0]
			}

			switch code {
			case rleZR0:
				num = val[1] + 3
				val[0], val[1] = 0, 0
			case rleZR1:
				num = val[1] + 7
				val[0], val[1] = 0, 0
			case rleKI6:
				code = rleKI8
				super = val[1]
				num = 1
				val[0] = val[1]
			case rleKI2:
				num = 1
				val[0] = val[1]
			case rleKI8:
				code = -1
				num = 2
				if super == 0 && val[0] == 0 && val[1] == 0 {
					num = 39
				}
			}

			for n := 0; n < num; n++ {
				if dstIdx >= len(out) {
					return nil, false
				}
				out[dstIdx] |= byte(val[n&1] << (offset * 2))
				offset++
				if offset == 4 {
					offset = 0
					dstIdx++
				}
			}
		}
	}
	if offset > 0 {
		dstIdx++
	}
	if dstIdx > len(out) {
		return nil, false
	}
	return out[:dstIdx], true
}

func xorPatch(base, delta []byte) []byte {
	n0, n1 := len(base), len(delta)
	upper := n0
	if n1 > upper {
		upper = n1
	}
	lower := n0
	if n1 < lower {
		lower = n1
	}
	out := make([]byte, upper)
	if n1 >= n0 {
		copy(out, delta)
		for i := 0; i < lower; i++ {
			out[i] ^= base[i]
		}
	} else {
		copy(out, base)
		for i := 0; i < lower; i++ {
			out[i] ^= delta[i]
		}
	}
	return out
}

const (
	gmHistoryBits = 5
	gmHistorySize = 1 << gmHistoryBits // 32
	gmIndexBits   = 13
	gmIndexMask   = (1 << gmIndexBits) - 1
)

type deltaHistory struct {
	curPacketNo uint32
	hasCur      bool
	baseHist    [gmHistorySize][]byte
}

func isIdxLessThan(idx1, idx2 uint32) bool {
	d := (idx2 - idx1) & gmIndexMask
	return d > 0 && d < (1<<(gmIndexBits-1))
}

func readBitsU32(bs *danet.BitReader, bits int) (uint32, error) {
	b, err := bs.ReadBits(bits)
	if err != nil {
		return 0, err
	}
	var v uint32
	for i := 0; i < len(b) && i < 4; i++ {
		v |= uint32(b[i]) << (8 * i)
	}
	return v, nil
}

func (h *deltaHistory) readDelta(bs *danet.BitReader) ([]byte, bool, error) {
	fullDiff, err := bs.ReadBit()
	if err != nil {
		return nil, false, err
	}
	packetNoDelta, err := readBitsU32(bs, gmHistoryBits)
	if err != nil {
		return nil, false, err
	}
	nextPacketNo, err := readBitsU32(bs, gmIndexBits)
	if err != nil {
		return nil, false, err
	}
	compSize64, err := bs.ReadCompressed()
	if err != nil {
		return nil, false, err
	}
	compSize := int(compSize64)
	bs.AlignToByteBoundary()
	compBytes, err := bs.ReadBytes(compSize)
	if err != nil {
		return nil, false, err
	}

	basePacketNo := (nextPacketNo - packetNoDelta) & gmIndexMask
	baseIdx := basePacketNo & (gmHistorySize - 1)
	nextIdx := nextPacketNo & (gmHistorySize - 1)

	var result []byte
	if fullDiff {
		result = append([]byte(nil), compBytes...)
	} else {
		base := h.baseHist[baseIdx]
		if len(base) == 0 {
			return nil, false, nil
		}
		decompressed, ok := rle0kiDecompress(compBytes)
		if !ok {
			return nil, false, nil
		}
		result = xorPatch(base, decompressed)
	}

	inOrder := !h.hasCur || isIdxLessThan(h.curPacketNo, nextPacketNo)
	if !inOrder {
		if isIdxLessThan((nextPacketNo+gmHistorySize-1)&gmIndexMask, h.curPacketNo) {
			if fullDiff {
				inOrder = true
			} else {
				return nil, false, nil
			}
		}
	}

	if inOrder {
		if h.hasCur {
			iter := 0
			for h.curPacketNo != nextPacketNo && iter < gmHistorySize {
				h.curPacketNo = (h.curPacketNo + 1) & gmIndexMask
				h.baseHist[h.curPacketNo&(gmHistorySize-1)] = nil
				iter++
			}
		}
		h.curPacketNo = nextPacketNo
		h.hasCur = true
	}

	h.baseHist[nextIdx] = append([]byte(nil), result...)
	return result, true, nil
}

// --- GMSync Parser (Ground vehicles & ships: 0xF074 server / 0xF073 client) ---

type UnitSample struct {
	TimeMs      uint32
	UID         uint16
	X, Y, Z     float32
	HullYaw     float32
	HullPitch   float32 // Radians [-pi/2..+pi/2], + = nose up
	HullRoll    float32 // Radians [-pi..+pi], + = right side down, +-pi = upside down
	HasHull     bool
	HasAttitude bool
	IsAir       bool
}

func roundAngle3(v float32) float32 {
	return float32(math.Round(float64(v)*1000.0) / 1000.0)
}

func absF32(v float32) float32 {
	if v < 0 {
		return -v
	}
	return v
}

func shortestAngleDeltaF32(a, b float32) float32 {
	d := float64(b - a)
	for d > math.Pi {
		d -= 2 * math.Pi
	}
	for d < -math.Pi {
		d += 2 * math.Pi
	}
	return float32(math.Abs(d))
}

type GMSyncParser struct {
	histories map[uint16]*deltaHistory
	Samples   map[uint16][]UnitSample
	PacketOK  int
	PacketErr int
	TotalPts  int
}

func NewGMSyncParser() *GMSyncParser {
	return &GMSyncParser{
		histories: make(map[uint16]*deltaHistory, 64),
		Samples:   make(map[uint16][]UnitSample, 64),
	}
}

func (p *GMSyncParser) ParsePacket(pk *packet.Packet) {
	if pk.PacketType != 4 || len(pk.PacketPayload) < 8 {
		return
	}
	pl := pk.PacketPayload
	// Match GeneralObject (02 58) + Tank2 (74 f0) or Tank1 (73 f0)
	if pl[0] != 0x02 || pl[1] != 0x58 || (pl[2] != 0x74 && pl[2] != 0x73) || pl[3] != 0xf0 {
		return
	}

	outer := danet.NewBitReader(pl[4:])
	numBits64, err := outer.ReadCompressed()
	if err != nil || numBits64 == 0 {
		p.PacketErr++
		return
	}
	outer.AlignToByteBoundary()
	numBytes := int((numBits64 + 7) >> 3)
	innerBytes, err := outer.ReadBytes(numBytes)
	if err != nil {
		p.PacketErr++
		return
	}

	bs := danet.NewBitReader(innerBytes)
	uidLower, err := bs.ReadU16LE()
	if err != nil {
		p.PacketErr++
		return
	}
	uidUpper, err := bs.ReadU16LE()
	if err != nil || uidUpper < uidLower || uidUpper > 4096 {
		p.PacketErr++
		return
	}
	bs.IgnoreBytes(6) // time_at (f32) + packet_reliability_order (u16)

	for uid := uidLower; uid < uidUpper; uid++ {
		present, err := bs.ReadBit()
		if err != nil {
			p.PacketErr++
			return
		}
		if !present {
			continue
		}
		if _, err := bs.ReadBit(); err != nil { // bool2
			p.PacketErr++
			return
		}
		hasNib, err := bs.ReadBit()
		if err != nil {
			p.PacketErr++
			return
		}
		if hasNib {
			bs.IgnoreBits(4)
		}
		val2, err := bs.ReadBit()
		if err != nil {
			p.PacketErr++
			return
		}
		val3, err := bs.ReadBit()
		if err != nil {
			p.PacketErr++
			return
		}
		if val2 && val3 {
			continue
		}

		if _, err := bs.ReadBit(); err != nil { // bool5
			p.PacketErr++
			return
		}
		val1, err := bs.ReadBit()
		if err != nil {
			p.PacketErr++
			return
		}
		turretCount, err := bs.ReadByte()
		if err != nil {
			p.PacketErr++
			return
		}
		isCompressed, err := bs.ReadBit()
		if err != nil {
			p.PacketErr++
			return
		}

		if isCompressed {
			hist := p.histories[uid]
			if hist == nil {
				hist = &deltaHistory{}
				p.histories[uid] = hist
			}
			unitBytes, ok, derr := hist.readDelta(bs)
			if derr != nil {
				p.PacketErr++
				return
			}
			if ok && len(unitBytes) > 0 {
				if sample, sok := parseGMVehiclePos(unitBytes, val1, uid, pk.CurrentTime); sok {
					p.recordSample(sample)
				}
			}
		} else {
			// Uncompressed inline vehicle info is exceedingly rare; stop this packet safely.
			return
		}

		bool7, err := bs.ReadBit()
		if err != nil {
			p.PacketErr++
			return
		}
		if bool7 {
			bs.IgnoreBytes(16) // Point4
		}
		bool8, err := bs.ReadBit()
		if err != nil {
			p.PacketErr++
			return
		}
		if bool8 && turretCount > 0 {
			for i := 0; i < int(turretCount); i++ {
				t1, err := bs.ReadBit()
				if err != nil {
					p.PacketErr++
					return
				}
				if t1 {
					bs.IgnoreBytes(9) // u8 + f32 + f32
					v4, err := bs.ReadByte()
					if err != nil {
						p.PacketErr++
						return
					}
					bs.IgnoreBytes(int(v4) * 2)
				}
			}
		}
		hasSensor, err := bs.ReadBit()
		if err != nil {
			p.PacketErr++
			return
		}
		if hasSensor {
			hasSensor2, err := bs.ReadBit()
			if err != nil {
				p.PacketErr++
				return
			}
			if hasSensor2 {
				skipBits, err := bs.ReadU32LE()
				if err != nil {
					p.PacketErr++
					return
				}
				bs.IgnoreBits(int(skipBits))
			}
		}
		bs.AlignToByteBoundary()
	}
	p.PacketOK++
}

func (p *GMSyncParser) recordSample(s UnitSample) {
	list := p.Samples[s.UID]
	// Adaptive sampling: ~2.2 Hz (450 ms) during steady driving, boosting to ~8 Hz (120 ms)
	// during jumps, steep slopes, rapid pitching/rolling, or flips so 3D physics look smooth!
	if len(list) > 0 {
		prev := list[len(list)-1]
		if s.TimeMs >= prev.TimeMs {
			dt := s.TimeMs - prev.TimeMs
			minInterval := uint32(450)
			if s.HasAttitude && (absF32(s.HullPitch) > 0.22 || absF32(s.HullRoll) > 0.28 ||
				(prev.HasAttitude && (absF32(s.HullPitch-prev.HullPitch) > 0.07 || shortestAngleDeltaF32(prev.HullRoll, s.HullRoll) > 0.08)) ||
				absF32(s.Y-prev.Y) > 0.55) {
				minInterval = 120
			}
			if dt < minInterval {
				return
			}
		}
	}
	p.Samples[s.UID] = append(list, s)
	p.TotalPts++
}

func clampUnit(v float32) float32 {
	if v < -1 {
		return -1
	}
	if v > 1 {
		return 1
	}
	return v
}

func parseGMVehiclePos(unitBytes []byte, val1 bool, uid uint16, timeMs uint32) (UnitSample, bool) {
	bs := danet.NewBitReader(unitBytes)
	if _, err := bs.ReadByte(); err != nil { // v1
		return UnitSample{}, false
	}
	b1, err := bs.ReadBit()
	if err != nil || !b1 {
		return UnitSample{}, false
	}

	var hullYaw, hullPitch, hullRoll float32
	hasHull := false
	hasAttitude := false
	if val1 {
		bs.IgnoreBytes(16) // 4 floats
		hasExtra, err := bs.ReadBit()
		if err != nil {
			return UnitSample{}, false
		}
		if hasExtra {
			bs.IgnoreBytes(84) // 21 floats
		}
	} else {
		var vals [3]int16
		if err := binary.Read(bs, binary.LittleEndian, &vals); err != nil {
			return UnitSample{}, false
		}
		// Dagor euler_16:
		//   vals[0]: heading [-pi..+pi], 0 = +X (East), clockwise -> world 0 = +Z (North), +pi/2 = +X (East)
		//   vals[1]: attitude (pitch) [-pi/2..+pi/2], + = nose up
		//   vals[2]: bank (roll) [-pi..+pi], + = left side down -> negate so + = right side down, +-pi = upside down
		hullYaw = normalizeYawRad(float32(vals[0])/32767.0*float32(math.Pi) + float32(math.Pi/2))
		hullPitch = float32(vals[1]) / 32767.0 * float32(math.Pi/2)
		hullRoll = normalizeYawRad(-float32(vals[2]) / 32767.0 * float32(math.Pi))
		hasHull = true
		hasAttitude = true
	}

	if _, err := bs.ReadBit(); err != nil { // bool2
		return UnitSample{}, false
	}
	bool3, err := bs.ReadBit()
	if err != nil {
		return UnitSample{}, false
	}

	var x, y, z float32
	if bool3 {
		var pos [3]float32
		if err := binary.Read(bs, binary.LittleEndian, &pos); err != nil {
			return UnitSample{}, false
		}
		x, y, z = pos[0], pos[1], pos[2]
	} else {
		tv1, err := bs.ReadU32LE()
		if err != nil {
			return UnitSample{}, false
		}
		tv2, err := bs.ReadU32LE()
		if err != nil {
			return UnitSample{}, false
		}
		x = clampUnit(float32(tv1>>10)*4.7683727e-7-1.0) * 36000.0
		y = float32(((tv1&0x3ff)<<10)|(tv2>>22))*0.007629402 - 100.0
		z = clampUnit(float32(tv2&0x3fffff)*4.7683727e-7-1.0) * 36000.0
	}

	if !isFiniteCoord(float64(x), float64(y), float64(z)) {
		return UnitSample{}, false
	}
	// Reject obvious uninitialized origin zeros when packed bounds fail
	if x == 0 && z == 0 && y == -100 {
		return UnitSample{}, false
	}
	return UnitSample{
		TimeMs:      timeMs,
		UID:         uid,
		X:           x,
		Y:           y,
		Z:           z,
		HullYaw:     hullYaw,
		HullPitch:   hullPitch,
		HullRoll:    hullRoll,
		HasHull:     hasHull,
		HasAttitude: hasAttitude,
		IsAir:       false,
	}, true
}

// --- FMSync Parser (Aircraft/Helicopter: PacketType == 2, patched for Dec-2026 v101431) ---

type FMSyncParser struct {
	Samples  map[uint16][]UnitSample
	TotalPts int
}

func NewFMSyncParser() *FMSyncParser {
	return &FMSyncParser{
		Samples: make(map[uint16][]UnitSample, 16),
	}
}

func readBitChecked(bs *danet.BitReader, maxBits int) (bool, bool) {
	if bs.BitOffset < 0 || bs.BitOffset >= maxBits {
		return false, false
	}
	b, err := bs.ReadBit()
	if err != nil {
		return false, false
	}
	return b, true
}

func readBitsChecked(bs *danet.BitReader, n int, maxBits int) ([]byte, bool) {
	if n < 0 || bs.BitOffset < 0 || bs.BitOffset+n > maxBits {
		return nil, false
	}
	b, err := bs.ReadBits(n)
	if err != nil || (n > 0 && len(b) == 0) {
		return nil, false
	}
	return b, true
}

func skipBitsChecked(bs *danet.BitReader, n int, maxBits int) bool {
	if n < 0 || bs.BitOffset < 0 || bs.BitOffset+n > maxBits {
		return false
	}
	bs.IgnoreBits(n)
	return true
}

func skipBytesChecked(bs *danet.BitReader, n int, maxBits int) bool {
	if n < 0 || n > (maxBits-bs.BitOffset)/8 || bs.BitOffset < 0 {
		return false
	}
	bs.IgnoreBytes(n)
	return true
}

func (p *FMSyncParser) ParsePacket(pk *packet.Packet) {
	if pk.PacketType != 2 || len(pk.PacketPayload) < 16 {
		return
	}
	bs := danet.NewBitReader(pk.PacketPayload)
	maxBits := len(pk.PacketPayload) * 8
	var uid uint16
	for iter := 0; iter < 256; iter++ {
		uidSer, ok := readBitChecked(bs, maxBits)
		if !ok {
			return
		}
		if uidSer {
			u, err := bs.ReadCompressed()
			if err != nil {
				return
			}
			uid = uint16(u & 0x7FF)
		} else {
			uid++
		}
		if uid == 0x7FF {
			return
		}
		noData, ok := readBitChecked(bs, maxBits)
		if !ok {
			return
		}
		if noData {
			continue
		}
		b0, ok := readBitChecked(bs, maxBits)
		if !ok {
			return
		}
		b1, ok := readBitChecked(bs, maxBits)
		if !ok {
			return
		}
		if b0 && b1 {
			continue
		}
		if _, ok := readBitChecked(bs, maxBits); !ok { // fVar41LessThan0p5
			return
		}
		if !skipBytesChecked(bs, 4, maxBits) { // some_uint
			return
		}
		if _, ok := readBitChecked(bs, maxBits); !ok { // unk4
			return
		}
		v1, ok := readBitChecked(bs, maxBits) // unk5
		if !ok {
			return
		}
		if v1 {
			if !skipBitsChecked(bs, 3, maxBits) {
				return
			}
			cntBytes, ok := readBitsChecked(bs, 4, maxBits)
			if !ok {
				return
			}
			if !skipBitsChecked(bs, int(cntBytes[0]), maxBits) {
				return
			}
		}
		zigVal64, err := bs.ReadCompressed()
		if err != nil {
			return
		}
		zigVal := zigzagDecode(zigVal64)
		if zigVal < 0 || zigVal > 64 {
			return
		}
		for i := 0; i < zigVal; i++ {
			if _, err := bs.ReadCompressed(); err != nil {
				return
			}
			extra64, err := bs.ReadCompressed()
			if err != nil {
				return
			}
			extra := zigzagDecode(extra64)
			if extra < 0 || extra > 64 {
				return
			}
			for j := 0; j < extra; j++ {
				if _, err := bs.ReadCompressed(); err != nil {
					return
				}
			}
		}

		if bs.BitOffset+20*8 > maxBits {
			return
		}
		var pos [3]float32
		if err := binary.Read(bs, binary.LittleEndian, &pos); err != nil {
			return
		}
		packedEuler, err := bs.ReadU32LE()
		if err != nil {
			return
		}
		if _, err := bs.ReadU32LE(); err != nil { // velocity
			return
		}

		// Unpack full 3-axis Dagor euler from packed_euler:
		//   heading:  bits [28:19] + sign bit 31 -> [-pi..+pi]
		//   attitude: bits [18:10] + sign bit 30 -> [-pi/2..+pi/2] (+ = nose up)
		//   bank:     bits [9:0]   + sign bit 29 -> [-pi..+pi] (negated so + = right wing down)
		rawHeading := float32((packedEuler>>19)&0x3FF) * float32(math.Pi) / 1023.0
		if (packedEuler & (1 << 31)) != 0 {
			rawHeading = -rawHeading
		}
		headingMag := normalizeYawRad(rawHeading + float32(math.Pi/2))

		rawAttitude := float32((packedEuler>>10)&0x1FF) * float32(math.Pi/2) / 511.0
		if (packedEuler & (1 << 30)) != 0 {
			rawAttitude = -rawAttitude
		}
		rawBank := float32(packedEuler&0x3FF) * float32(math.Pi) / 1023.0
		if (packedEuler & (1 << 29)) != 0 {
			rawBank = -rawBank
		}
		rollRad := normalizeYawRad(-rawBank)

		if isFiniteCoord(float64(pos[0]), float64(pos[1]), float64(pos[2])) {
			list := p.Samples[uid]
			shouldRecord := len(list) == 0 || pk.CurrentTime < list[len(list)-1].TimeMs
			if !shouldRecord {
				prev := list[len(list)-1]
				dt := pk.CurrentTime - prev.TimeMs
				minInterval := uint32(450)
				if absF32(rawAttitude-prev.HullPitch) > 0.1 || shortestAngleDeltaF32(prev.HullRoll, rollRad) > 0.14 {
					minInterval = 150
				}
				shouldRecord = dt >= minInterval
			}
			if shouldRecord {
				p.Samples[uid] = append(list, UnitSample{
					TimeMs:      pk.CurrentTime,
					UID:         uid,
					X:           pos[0],
					Y:           pos[1],
					Z:           pos[2],
					HullYaw:     headingMag,
					HullPitch:   rawAttitude,
					HullRoll:    rollRad,
					HasHull:     true,
					HasAttitude: true,
					IsAir:       true,
				})
				p.TotalPts++
			}
		}

		// Advance past remaining aircraft fields (matching wrpl-inspector packetfm + v101431 deltas)
		// so all aircraft entries in multi-aircraft PacketType == 2 packets decode cleanly.
		bs.AlignToByteBoundary()
		if !skipBytesChecked(bs, 7, maxBits) { // Unk13 (0x38 bits)
			return
		}
		// v101431 (Dec-2026) delta: 1 flag bit + optional 2 bytes before EnginesData.
		someBool, ok := readBitChecked(bs, maxBits)
		if !ok {
			return
		}
		if someBool {
			if !skipBytesChecked(bs, 2, maxBits) {
				return
			}
		}
		numEngines, err := bs.ReadByte()
		if err != nil || numEngines > 0x0f {
			return
		}
		for i := 0; i < int(numEngines); i++ {
			hasPwr, ok := readBitChecked(bs, maxBits)
			if !ok {
				return
			}
			if !skipBytesChecked(bs, 1, maxBits) {
				return
			}
			if hasPwr {
				if !skipBytesChecked(bs, 2, maxBits) {
					return
				}
			}
			hasP2, ok := readBitChecked(bs, maxBits)
			if !ok {
				return
			}
			if hasP2 {
				if !skipBytesChecked(bs, 1, maxBits) {
					return
				}
			}
			if !skipBytesChecked(bs, 2, maxBits) {
				return
			}
		}
		sensorsCount, err := bs.ReadByte()
		if err != nil || sensorsCount > 8 {
			return
		}
		for i := 0; i < int(sensorsCount); i++ {
			if !skipSensorControlState(bs, maxBits) {
				return
			}
		}
		if sensorsCount != 0 {
			if !skipBytesChecked(bs, 1, maxBits) { // SensorsUnk0
				return
			}
		}
		cmCount, err := bs.ReadByte()
		if err != nil || cmCount > 16 {
			return
		}
		if cmCount != 0 {
			if !skipBytesChecked(bs, int(cmCount)*2+1, maxBits) { // CounterMeasuresData (2B each) + CounterMeasuresU0 (1B)
				return
			}
		}
		if !skipFMTargets(bs, maxBits) {
			return
		}
		u14, ok := readBitChecked(bs, maxBits)
		if !ok {
			return
		}
		if u14 {
			if !skipBytesChecked(bs, 4, maxBits) { // Unk15 (u16) + Unk16 (u16)
				return
			}
		}
		u17, ok := readBitChecked(bs, maxBits)
		if !ok {
			return
		}
		if u17 {
			if bs.BitOffset+32 > maxBits {
				return
			}
			u18, err := bs.ReadU32LE()
			if err != nil {
				return
			}
			if uint64(u18) > uint64(maxBits-bs.BitOffset) {
				return
			}
			bs.IgnoreBits(int(u18))
		}
	}
}

func zigzagDecode(u uint64) int {
	return int((u >> 1) ^ -(u & 1))
}

func skipFMTargets(bs *danet.BitReader, maxBits int) bool {
	cntBytes, ok := readBitsChecked(bs, 4, maxBits)
	if !ok || cntBytes[0] > 8 {
		return false
	}
	for i := 0; i < int(cntBytes[0]); i++ {
		if !skipBytesChecked(bs, 2, maxBits) { // Unk0 + Unk1
			return false
		}
		hasPos, ok := readBitChecked(bs, maxBits) // Unk2
		if !ok {
			return false
		}
		if hasPos && !skipBytesChecked(bs, 12, maxBits) { // Unk3 [3]float32
			return false
		}
		hasAlt, ok := readBitChecked(bs, maxBits) // Unk4
		if !ok {
			return false
		}
		if hasAlt {
			if !skipBytesChecked(bs, 18, maxBits) { // Unk5 [3]float32 + Unk6 [3]uint16
				return false
			}
		} else {
			if !skipBytesChecked(bs, 24, maxBits) { // Unk7 [3]float32 + Unk8 [3]float32
				return false
			}
		}
		if !skipBytesChecked(bs, 4, maxBits) { // Unk9 float32
			return false
		}
		if _, ok := readBitChecked(bs, maxBits); !ok { // Unk10
			return false
		}
		if _, ok := readBitChecked(bs, maxBits); !ok { // Unk11
			return false
		}
		u12, ok := readBitChecked(bs, maxBits) // Unk12
		if !ok {
			return false
		}
		if u12 && !skipBytesChecked(bs, 1, maxBits) { // Unk13
			return false
		}
		if _, ok := readBitChecked(bs, maxBits); !ok { // Unk14
			return false
		}
		u15, ok := readBitChecked(bs, maxBits) // Unk15
		if !ok {
			return false
		}
		if _, ok := readBitChecked(bs, maxBits); !ok { // Unk16
			return false
		}
		if u15 && !skipBytesChecked(bs, 1, maxBits) { // Unk17
			return false
		}
		u18, ok := readBitChecked(bs, maxBits) // Unk18
		if !ok {
			return false
		}
		if u18 && !skipBytesChecked(bs, 4, maxBits) { // Unk19
			return false
		}
		// v101431 (Dec-2026) delta: 1 trailing bit per target entry (0 across all 221,719 verified targets).
		if _, ok := readBitChecked(bs, maxBits); !ok {
			return false
		}
	}
	return true
}

func skipSensorControlState(bs *danet.BitReader, maxBits int) bool {
	firstBool, ok := readBitChecked(bs, maxBits)
	if !ok {
		return false
	}
	if bs.BitOffset+8 > maxBits {
		return false
	}
	st, err := bs.ReadByte()
	if err != nil {
		return false
	}
	switch st >> 4 {
	case 1:
		b2, ok := readBitChecked(bs, maxBits)
		if !ok {
			return false
		}
		if !b2 {
			return true
		}
		if bs.BitOffset+16 > maxBits {
			return false
		}
		bp, err := bs.ReadU16LE()
		if err != nil {
			return false
		}
		if !skipBytesChecked(bs, 10, maxBits) { // Unk2 (f32) + Unk3 (u16) + Unk4 (u16) + Unk5 (u16)
			return false
		}
		if int16(bp) < 0 {
			if !skipBytesChecked(bs, 1, maxBits) { // Unk6[0]
				return false
			}
		}
		bt, ok := readBitChecked(bs, maxBits)
		if !ok {
			return false
		}
		if bt && !skipBytesChecked(bs, 1, maxBits) { // Unk8
			return false
		}
	case 2:
		if !firstBool {
			return true
		}
		if _, ok := readBitChecked(bs, maxBits); !ok {
			return false
		}
		if !skipBytesChecked(bs, 2+12+12+4, maxBits) {
			return false
		}
	case 4:
		has, ok := readBitChecked(bs, maxBits)
		if !ok {
			return false
		}
		if has && !skipBytesChecked(bs, 12, maxBits) {
			return false
		}
	default:
		return false
	}
	hasVec, ok := readBitChecked(bs, maxBits)
	if !ok {
		return false
	}
	if hasVec {
		cntB, ok := readBitsChecked(bs, 6, maxBits)
		if !ok {
			return false
		}
		if !skipBytesChecked(bs, int(cntB[0])*4, maxBits) {
			return false
		}
		if !skipBitsChecked(bs, 6, maxBits) {
			return false
		}
	}
	return true
}

// --- CaptureZone Dynamic Ownership & ReflectionData Parser (0xF02D / 0xF0AA / 0xD136) ---

type ZoneReflectionState struct {
	ZoneIdx  uint16
	IconIdx  int // -1 unknown, 0='A', 1='B', 2='C'
	Team     int // 0 neutral, 1 team1, 2 team2
	Progress int // -100..+100
}

type ReflectionZoneParser struct {
	Zones          map[uint16]*ZoneReflectionState
	StateTimeline  []ZoneTimelineEntry
	PlayerOwnedRef map[uint16][]uint32 // pid -> observed ECS EntityIDs (ownedUnitRef/controlledUnitRef)
}

type ZoneTimelineEntry struct {
	TimeMs   uint32
	ZoneIdx  uint16
	ZoneID   string
	Team     int
	Progress int
}

func NewReflectionZoneParser() *ReflectionZoneParser {
	return &ReflectionZoneParser{
		Zones:          make(map[uint16]*ZoneReflectionState, 8),
		PlayerOwnedRef: make(map[uint16][]uint32, 32),
	}
}

func (p *ReflectionZoneParser) ParsePacket(pk *packet.Packet) {
	if pk.PacketType != 4 || len(pk.PacketPayload) < 6 {
		return
	}
	pl := pk.PacketPayload
	if pl[0] != 0x02 || pl[1] != 0x58 {
		return
	}
	mid := binary.LittleEndian.Uint16(pl[2:4])
	var rawBuf []byte
	switch mid {
	case 0xf0aa: // ReflectionNoDecompress
		rawBuf = pl[4:]
	case 0xf02d, 0xd136: // Reflection1 / Reflection2
		r := danet.NewBitReader(pl[4:])
		isComp, err := r.ReadByte()
		if err != nil {
			return
		}
		if isComp == 0 {
			rawBuf = pl[5:]
		} else {
			compSize, err := r.ReadCompressed()
			if err != nil {
				return
			}
			_, err = r.ReadCompressed() // decompSize
			if err != nil {
				return
			}
			compBytes, err := r.ReadBytes(int(compSize))
			if err != nil {
				return
			}
			dec, err := zstd.NewReader(bytes.NewReader(compBytes))
			if err != nil {
				return
			}
			out, err := io.ReadAll(io.LimitReader(dec, 4*1024*1024))
			dec.Close()
			if err != nil && err != io.EOF {
				return
			}
			rawBuf = out
		}
	default:
		return
	}

	if len(rawBuf) < 2 {
		return
	}
	r := danet.NewBitReader(rawBuf)
	numMsgs, err := r.ReadU16LE()
	if err != nil {
		return
	}

	for i := 0; i < int(numMsgs); i++ {
		msgLen, err := r.ReadU16LE()
		if err != nil || msgLen < 2 {
			return
		}
		msgBytes, err := r.ReadBytes(int(msgLen))
		if err != nil {
			return
		}
		mr := danet.NewBitReader(msgBytes)
		oid, err := mr.ReadU16LE()
		if err != nil {
			continue
		}
		if (oid&0x7ff) == 0x7ff && oid != 0xffff {
			if _, err := mr.ReadCompressed(); err != nil {
				continue
			}
		}
		mr.AlignToByteBoundary()

		objType := oid >> 11
		objIdx := oid & 0x7ff

		switch objType {
		case 0x05: // CaptureZone / MissionZone
			p.parseZoneFields(pk.CurrentTime, objIdx, mr)
		case 0x0e: // MPlayer (extract ownedUnitRef / controlledUnitRef for player-to-entity linking!)
			p.parsePlayerRefs(objIdx, mr)
		}
	}
}

func (p *ReflectionZoneParser) parseZoneFields(timeMs uint32, zoneIdx uint16, r *danet.BitReader) {
	zs := p.Zones[zoneIdx]
	if zs == nil {
		zs = &ZoneReflectionState{ZoneIdx: zoneIdx, IconIdx: -1}
		p.Zones[zoneIdx] = zs
	}
	prevTeam := zs.Team
	changed := false

	_ = idfieldserializer.DeserializeIdFieldSerializer255(r, func(fieldNum uint16, _ uint32) error {
		switch fieldNum {
		case 67: // mpTimeX100 (int8 in [-100..+100]; +100 = Team 1, -100 = Team 2)
			var v int8
			if err := binary.Read(r, binary.LittleEndian, &v); err != nil {
				return err
			}
			zs.Progress = int(v)
			return nil
		case 68: // conqTeam (authoritative owning team: 0 neutral white, 1 team1 blue, 2 team2 red)
			v, err := r.ReadByte()
			if err != nil {
				return err
			}
			if int(v) <= 2 && int(v) != zs.Team {
				zs.Team = int(v)
				changed = true
			}
			return nil
		case 69: // iconIdx (uint8: 0='A', 1='B', 2='C')
			v, err := r.ReadByte()
			if err != nil {
				return err
			}
			if v < 10 {
				zs.IconIdx = int(v)
			}
			return nil
		default:
			return idfieldserializer.ErrSkipField
		}
	})

	if changed || (prevTeam != zs.Team) {
		zoneID := ""
		if zs.IconIdx >= 0 && zs.IconIdx < 10 {
			zoneID = string(rune('A' + zs.IconIdx))
		} else {
			zoneID = string(rune('A' + (zoneIdx % 3)))
		}
		p.StateTimeline = append(p.StateTimeline, ZoneTimelineEntry{
			TimeMs:   timeMs,
			ZoneIdx:  zoneIdx,
			ZoneID:   zoneID,
			Team:     zs.Team,
			Progress: zs.Progress,
		})
	}
}

func (p *ReflectionZoneParser) parsePlayerRefs(pid uint16, r *danet.BitReader) {
	_ = idfieldserializer.DeserializeIdFieldSerializer255(r, func(fieldNum uint16, _ uint32) error {
		switch fieldNum {
		case 34, 35: // ownedUnitRef / controlledUnitRef (uint32 ecs::EntityId)
			eid, err := r.ReadU32LE()
			if err != nil {
				return err
			}
			if eid != 0 && eid != 0xffffffff {
				refs := p.PlayerOwnedRef[pid]
				found := false
				for _, existing := range refs {
					if existing == eid {
						found = true
						break
					}
				}
				if !found {
					p.PlayerOwnedRef[pid] = append(refs, eid)
				}
			}
			return nil
		default:
			return idfieldserializer.ErrSkipField
		}
	})
}

func normalizeYawRad(rad float32) float32 {
	a := float64(rad)
	for a > math.Pi {
		a -= 2 * math.Pi
	}
	for a < -math.Pi {
		a += 2 * math.Pi
	}
	return float32(a)
}
