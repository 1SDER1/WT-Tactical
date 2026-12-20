package parser

import (
	"encoding/binary"
	"fmt"
	"math"
	"sort"
	"strings"

	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/danet"
	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/packet"
	packetecs2 "github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/packet/parser/ecs2"

	"wt-replay-analyzer/internal/model"
)

const (
	projectileMinDistMeters   = 15.0
	projectileDownsampleMinDt = float32(0.20)
	projectileMaxLifetimeSec  = float32(90.0)
	projectileDestroyGraceSec = float32(0.25)
	projectileMinEntryStepBit = 350
)

// RocketRaw holds the parsed binary fields of ECS Rocket/Bomb/Payload/Torpedo/Jettisoned components.
type RocketRaw struct {
	UnkComp  uint64
	Eid1     uint64
	Eid2     uint64
	Byte1    byte
	Fixed792 []byte
	Blob1    []byte
	Blob2    []byte
	Blob3    []byte
}

// CloneECSHashMapsWithRocket returns a copy of base with custom RocketRaw parsers
// registered for ordnance components, leaving base untouched for concurrent callers.
func CloneECSHashMapsWithRocket(base *packetecs2.ComponentHashMaps) *packetecs2.ComponentHashMaps {
	if base == nil {
		return nil
	}
	cloned := *base
	cloned.ComponentParsers = make(map[packetecs2.ComponentHash]packetecs2.ComponentParser, len(base.ComponentParsers)+5)
	for k, v := range base.ComponentParsers {
		cloned.ComponentParsers[k] = v
	}
	cloned.DataComponentParsers = make(map[packetecs2.DataComponentHash]packetecs2.ComponentParser, len(base.DataComponentParsers)+5)
	for k, v := range base.DataComponentParsers {
		cloned.DataComponentParsers[k] = v
	}

	rocketParser := packetecs2.ComponentParserFunc(func(r *danet.BitReader, _ *packetecs2.PacketECSParser) (any, error) {
		return decodeRocketRaw(r)
	})
	for h, name := range cloned.ComponentNames {
		switch name {
		case "Rocket", "Bomb", "Payload", "Torpedo", "Jettisoned":
			cloned.ComponentParsers[packetecs2.ComponentHash(h)] = rocketParser
		}
	}
	for h, dc := range cloned.DataComponents {
		if dc.CustomLoader {
			continue
		}
		if cp, ok := cloned.ComponentParsers[packetecs2.ComponentHash(dc.ComponentHash)]; ok {
			cloned.DataComponentParsers[packetecs2.DataComponentHash(h)] = cp
		}
	}
	return &cloned
}

func decodeRocketRaw(r *danet.BitReader) (RocketRaw, error) {
	var out RocketRaw
	var err error
	out.UnkComp, err = r.ReadCompressed()
	if err != nil {
		return out, err
	}
	out.Eid1, err = packet.ReadEID(r)
	if err != nil {
		return out, err
	}
	out.Eid2, err = packet.ReadEID(r)
	if err != nil {
		return out, err
	}
	out.Byte1, err = r.ReadByte()
	if err != nil {
		return out, err
	}
	out.Fixed792, err = r.ReadBits(792)
	if err != nil {
		return out, err
	}
	readBlob := func() ([]byte, error) {
		tb, err := r.ReadBytes(2)
		if err != nil {
			return nil, err
		}
		n := binary.LittleEndian.Uint16(tb)
		x := (int(n) + 7) &^ 7
		if x < 0 || x > (1<<20) {
			return nil, fmt.Errorf("ordnance blob too large: %d bits", n)
		}
		return r.ReadBits(x)
	}
	if out.Blob1, err = readBlob(); err != nil {
		return out, err
	}
	if out.Blob2, err = readBlob(); err != nil {
		return out, err
	}
	if out.Blob3, err = readBlob(); err != nil {
		return out, err
	}
	r.IgnoreBits(112)
	return out, nil
}

type activeProjectile struct {
	id          string
	eid         uint64
	eidIdx      uint32
	kind        string
	launcherEID uint64
	launchT     float32
	launchX     float32
	launchY     float32
	launchZ     float32
	launchVx    float32
	launchVy    float32
	launchVz    float32
	destroyedT  float32
	destroyed   bool
	lastT       float32
	lastX       float32
	lastY       float32
	lastZ       float32
	samples     []model.ProjectilePoint
}

// ProjectileParser decodes ECS ordnance creation/destruction (0x24/0x25/0x26) and
// in-flight 3D telemetry (0xF0DB ShellsData / 0xF11A ShellsDataServerReplay).
type ProjectileParser struct {
	all    []*activeProjectile
	active map[uint32]*activeProjectile
	byEID  map[uint64]*activeProjectile
	seq    int
}

// NewProjectileParser constructs an initialized ProjectileParser.
func NewProjectileParser() *ProjectileParser {
	return &ProjectileParser{
		active: make(map[uint32]*activeProjectile, 32),
		byEID:  make(map[uint64]*activeProjectile, 128),
	}
}

// HandleECSPackets extracts newly created ordnance entities from parsed ECS 0x24/0x25 packets.
func (p *ProjectileParser) HandleECSPackets(timeMs uint32, parsedList []packetecs2.ParsedPacketECS) {
	tSec := float32(timeMs) / 1000.0
	for i := range parsedList {
		parsed := &parsedList[i]
		for _, m := range parsed.Messages {
			if m == nil {
				continue
			}
			for _, obj := range m.Parsed {
				ent, ok := obj.(*packetecs2.Entity)
				if !ok || ent == nil {
					continue
				}
				p.ingestEntity(tSec, m.EID, ent)
			}
		}
	}
}

func (p *ProjectileParser) ingestEntity(tSec float32, eid uint64, ent *packetecs2.Entity) {
	var rr RocketRaw
	found := false
	for _, nc := range ent.Data.Components {
		if nc.Comp == nil {
			continue
		}
		if v, ok := nc.Comp.Value.(RocketRaw); ok {
			rr = v
			found = true
			break
		}
	}
	if !found || len(rr.Fixed792) < 66 {
		return
	}

	b1, b2, b3 := len(rr.Blob1), len(rr.Blob2), len(rr.Blob3)
	if b1 == 0 && b2 == 0 && b3 == 0 {
		// Flares, chaff, and jettisoned drop tanks/stores have empty guidance blobs.
		return
	}

	kind := classifyOrdnanceBlobs(ent.Template, b1, b2, b3)

	lx := math.Float32frombits(binary.LittleEndian.Uint32(rr.Fixed792[8:12]))
	ly := math.Float32frombits(binary.LittleEndian.Uint32(rr.Fixed792[12:16]))
	lz := math.Float32frombits(binary.LittleEndian.Uint32(rr.Fixed792[16:20]))
	if !isFiniteCoord(float64(lx), float64(ly), float64(lz)) {
		return
	}

	vx := math.Float32frombits(binary.LittleEndian.Uint32(rr.Fixed792[36:40]))
	vy := math.Float32frombits(binary.LittleEndian.Uint32(rr.Fixed792[40:44]))
	vz := math.Float32frombits(binary.LittleEndian.Uint32(rr.Fixed792[44:48]))
	if math.IsNaN(float64(vx)) || math.IsNaN(float64(vy)) || math.IsNaN(float64(vz)) ||
		math.IsInf(float64(vx), 0) || math.IsInf(float64(vy), 0) || math.IsInf(float64(vz), 0) {
		vx, vy, vz = 0, 0, 0
	}

	launchT := math.Float32frombits(binary.LittleEndian.Uint32(rr.Fixed792[62:66]))
	if math.IsNaN(float64(launchT)) || math.IsInf(float64(launchT), 0) || launchT <= 0 || abs32(launchT-tSec) > 5.0 {
		launchT = tSec
	}

	p.seq++
	eidIdx := uint32(eid) & 0x3fffff
	ap := &activeProjectile{
		id:          fmt.Sprintf("p_%d_%06x", p.seq, eidIdx),
		eid:         eid,
		eidIdx:      eidIdx,
		kind:        kind,
		launcherEID: rr.Eid1,
		launchT:     launchT,
		launchX:     lx,
		launchY:     ly,
		launchZ:     lz,
		launchVx:    vx,
		launchVy:    vy,
		launchVz:    vz,
		lastT:       launchT,
		lastX:       lx,
		lastY:       ly,
		lastZ:       lz,
	}

	p.all = append(p.all, ap)
	p.active[eidIdx] = ap
	p.byEID[eid] = ap
}

func classifyOrdnanceBlobs(template string, b1, b2, b3 int) string {
	switch {
	case b1 == 0 && b2 == 0 && b3 == 3:
		return "sam_atgm"
	case b1 == 0 && b2 == 4 && b3 > 0:
		return "bomb"
	case b2 > 0 && strings.Contains(strings.ToLower(template), "bomb"):
		return "bomb"
	default:
		return "missile"
	}
}

// ParsePacket processes ECS entity destruction (0x26) and ShellsData (0xF0DB / 0xF11A).
func (p *ProjectileParser) ParsePacket(pk *packet.Packet) {
	if pk == nil || len(pk.PacketPayload) == 0 {
		return
	}
	tSec := float32(pk.CurrentTime) / 1000.0

	if pk.PacketType == 6 {
		if pk.PacketPayload[0] == 0x26 && len(pk.PacketPayload) >= 3 {
			br := danet.NewBitReader(pk.PacketPayload[1:])
			cnt, err := br.ReadByte()
			if err != nil {
				return
			}
			for i := 0; i < int(cnt)+1; i++ {
				eid, err := packet.ReadEID(br)
				if err != nil {
					break
				}
				if ap, ok := p.byEID[eid]; ok && !ap.destroyed {
					ap.destroyed = true
					ap.destroyedT = tSec
				}
			}
		}
		return
	}

	if pk.PacketType != 4 || len(pk.PacketPayload) < 12 {
		return
	}
	pl := pk.PacketPayload
	if pl[0] != 0x02 || pl[1] != 0x58 {
		return
	}
	mid := binary.LittleEndian.Uint16(pl[2:4])
	if mid != 0xF0DB && mid != 0xF11A {
		return
	}

	p.parseShellsData(tSec, pl[4:])
}

func (p *ProjectileParser) parseShellsData(tSec float32, body []byte) {
	if len(body) < 12 || len(p.active) == 0 {
		return
	}
	p.pruneActive(tSec)
	if len(p.active) == 0 {
		return
	}

	br := danet.NewBitReader(body)
	if _, err := br.ReadCompressed(); err != nil {
		return
	}
	bOff := br.BitOffset / 8
	if bOff+5 >= len(body) {
		return
	}

	rc := body[bOff]
	bc := body[bOff+1]
	if rc == 0 && bc == 0 {
		return
	}

	var eidBit1 int
	if rc >= 1 {
		eidBit1 = (bOff + 2) * 8
	} else {
		eidBit1 = (bOff + 3) * 8
	}
	totalBits := len(body) * 8
	if eidBit1+91 > totalBits {
		return
	}

	var matched map[uint32]bool
	eidIdx1 := readEIDFromBitsFast(body, eidBit1)
	if ap := p.active[eidIdx1]; ap != nil {
		if x, y, z, ok := unpackShellsPos(body, eidBit1+27); ok && isPlausibleProjectileStep(ap, tSec, x, y, z) {
			appendProjectileSample(ap, tSec, x, y, z)
			matched = map[uint32]bool{eidIdx1: true}
		}
	}

	// Multi-entry packets (either rc+bc > 1 or combined rocket+bomb payloads > ~65B)
	if totalBits >= eidBit1+projectileMinEntryStepBit+91 && len(p.active) > len(matched) {
		for bit := eidBit1 + projectileMinEntryStepBit; bit+91 <= totalBits; bit++ {
			eidIdx := readEIDFromBitsFast(body, bit)
			if matched != nil && matched[eidIdx] {
				continue
			}
			ap := p.active[eidIdx]
			if ap == nil {
				continue
			}
			x, y, z, ok := unpackShellsPos(body, bit+27)
			if !ok || !isPlausibleProjectileStep(ap, tSec, x, y, z) {
				continue
			}
			appendProjectileSample(ap, tSec, x, y, z)
			if matched == nil {
				matched = make(map[uint32]bool, 4)
			}
			matched[eidIdx] = true
			bit += projectileMinEntryStepBit - 1
		}
	}
}

func (p *ProjectileParser) pruneActive(tSec float32) {
	for eidIdx, ap := range p.active {
		if (ap.destroyed && tSec > ap.destroyedT+projectileDestroyGraceSec) || tSec > ap.launchT+projectileMaxLifetimeSec {
			delete(p.active, eidIdx)
		}
	}
}

func isPlausibleProjectileStep(ap *activeProjectile, tSec float32, x, y, z float64) bool {
	if !isFiniteCoord(x, y, z) {
		return false
	}
	dt := float64(tSec - ap.lastT)
	if dt < -0.05 {
		return false
	}
	dx := x - float64(ap.lastX)
	dy := y - float64(ap.lastY)
	dz := z - float64(ap.lastZ)
	dist := math.Sqrt(dx*dx + dy*dy + dz*dz)
	maxDist := 400.0
	if dt > 0.25 {
		maxDist = math.Max(400.0, 1800.0*dt)
	}
	return dist <= maxDist
}

func appendProjectileSample(ap *activeProjectile, tSec float32, x, y, z float64) {
	fx, fy, fz := float32(x), float32(y), float32(z)
	ap.samples = append(ap.samples, model.ProjectilePoint{T: tSec, X: fx, Y: fy, Z: fz})
	ap.lastT = tSec
	ap.lastX = fx
	ap.lastY = fy
	ap.lastZ = fz
}

// readEIDFromBitsFast decodes the 16-bit packed entity index at bitOff using
// danet.BitReader MSB-within-byte ordering.
func readEIDFromBitsFast(buf []byte, bitOff int) uint32 {
	idx := bitOff >> 3
	off := bitOff & 7
	var b0, b1, b2 byte
	if off == 0 {
		b0, b1, b2 = buf[idx], buf[idx+1], buf[idx+2]
	} else {
		shift := uint(off)
		rshift := uint(8 - off)
		b0 = (buf[idx] << shift) | (buf[idx+1] >> rshift)
		b1 = (buf[idx+1] << shift) | (buf[idx+2] >> rshift)
		b2 = (buf[idx+2] << shift) | (buf[idx+3] >> rshift)
	}
	return uint32(b0&0x3f) | (uint32(b2>>6) << 6) | (uint32(b1) << 8)
}

func readDanetBits32(buf []byte, bitOff int) uint32 {
	idx := bitOff >> 3
	off := bitOff & 7
	var b0, b1, b2, b3 byte
	if off == 0 {
		b0, b1, b2, b3 = buf[idx], buf[idx+1], buf[idx+2], buf[idx+3]
	} else {
		shift := uint(off)
		rshift := uint(8 - off)
		b0 = (buf[idx] << shift) | (buf[idx+1] >> rshift)
		b1 = (buf[idx+1] << shift) | (buf[idx+2] >> rshift)
		b2 = (buf[idx+2] << shift) | (buf[idx+3] >> rshift)
		b3 = (buf[idx+3] << shift) | (buf[idx+4] >> rshift)
	}
	return uint32(b0) | (uint32(b1) << 8) | (uint32(b2) << 16) | (uint32(b3) << 24)
}

// unpackShellsPos unpacks a 64-bit (tv1, tv2) Dagor world position starting at tv1Bit.
func unpackShellsPos(buf []byte, tv1Bit int) (x, y, z float64, ok bool) {
	if tv1Bit < 0 || tv1Bit+64 > len(buf)*8 {
		return 0, 0, 0, false
	}
	tv1 := readDanetBits32(buf, tv1Bit)
	tv2 := readDanetBits32(buf, tv1Bit+32)
	x22 := tv1 >> 10
	y20 := ((tv1 & 0x3ff) << 10) | (tv2 >> 22)
	z22 := tv2 & 0x3fffff
	x = (float64(x22)/2097152.0 - 1.0) * 15000.0
	y = (float64(y20)/524288.0 - 1.0) * 15000.0
	z = (float64(z22)/2097152.0 - 1.0) * 15000.0
	return x, y, z, true
}

// BuildTracks filters and downsamples all recorded projectiles to ~5 Hz while preserving
// exact ECS launch coordinates (index 0) and exact last observed coordinates (index len-1).
func (p *ProjectileParser) BuildTracks(resolveOwner func(launcherEID uint64) (uid, name string, team int)) []model.ProjectileTrack {
	out := make([]model.ProjectileTrack, 0, len(p.all))
	for _, ap := range p.all {
		if len(ap.samples) == 0 {
			continue
		}

		// Compute cumulative travel distance from ECS launch point across all samples
		totalDist := 0.0
		px, py, pz := float64(ap.launchX), float64(ap.launchY), float64(ap.launchZ)
		for _, s := range ap.samples {
			dx := float64(s.X) - px
			dy := float64(s.Y) - py
			dz := float64(s.Z) - pz
			totalDist += math.Sqrt(dx*dx + dy*dy + dz*dz)
			px, py, pz = float64(s.X), float64(s.Y), float64(s.Z)
		}
		if totalDist < projectileMinDistMeters {
			continue
		}

		pts := make([]model.ProjectilePoint, 0, len(ap.samples)/4+2)
		pts = append(pts, model.ProjectilePoint{
			T: ap.launchT,
			X: ap.launchX,
			Y: ap.launchY,
			Z: ap.launchZ,
		})
		lastKeptT := ap.launchT
		for i, s := range ap.samples {
			if s.T < ap.launchT-0.05 {
				continue
			}
			isLast := i == len(ap.samples)-1
			if !isLast && s.T-lastKeptT < projectileDownsampleMinDt {
				continue
			}
			if isLast && len(pts) > 1 && s.T <= pts[len(pts)-1].T {
				pts[len(pts)-1] = s
				continue
			}
			pts = append(pts, s)
			lastKeptT = s.T
		}
		if len(pts) < 2 {
			continue
		}

		var ownerUID, ownerName string
		var team int
		if resolveOwner != nil {
			ownerUID, ownerName, team = resolveOwner(ap.launcherEID)
		}

		out = append(out, model.ProjectileTrack{
			ID:        ap.id,
			Kind:      ap.kind,
			OwnerUID:  ownerUID,
			OwnerName: ownerName,
			Team:      team,
			LaunchT:   pts[0].T,
			EndT:      pts[len(pts)-1].T,
			Points:    pts,
		})
	}

	sort.Slice(out, func(i, j int) bool {
		if out[i].LaunchT != out[j].LaunchT {
			return out[i].LaunchT < out[j].LaunchT
		}
		return out[i].ID < out[j].ID
	})
	return out
}
