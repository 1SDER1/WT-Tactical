package parser

import (
	"bytes"
	"encoding/binary"
	"math"

	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/danet"
	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/idfieldserializer"
	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/packet"
)

const (
	CamModeThird     uint8 = 0
	CamModeGunner    uint8 = 1
	CamModeBinocs    uint8 = 2
	CamModeCommander uint8 = 3
	CamModeOpticPod  uint8 = 4
)

type CameraLookSample struct {
	TimeMs    uint32
	ExtUID    uint64
	LookYaw   float32
	LookPitch float32
	GunYaw    float32
	GunPitch  float32
	HasGun    bool
	Mode      uint8
	Zoom      float32 // cot(hFOV/2)
	OffX      float32
	OffY      float32
	OffZ      float32
}

// CameraAnglesVarintParser decodes MPI UnitCameraAngles (mid 0xF0CC) for ANY
// variable-length ext_uid (1..5 bytes), extracting real player look direction,
// gun aim vector, camera offset, view mode (3rd/gunner sight/binocs/commander),
// and exact optical zoom factor (cot(hFOV/2)).
type CameraAnglesVarintParser struct {
	ByExtUID     map[uint64][]CameraLookSample
	LocalSamples []CameraLookSample // Author player camera from 0x035843D0 (present in client_local .wrpl!)
	Total        int
}

func NewCameraAnglesVarintParser() *CameraAnglesVarintParser {
	return &CameraAnglesVarintParser{
		ByExtUID:     make(map[uint64][]CameraLookSample, 64),
		LocalSamples: make([]CameraLookSample, 0, 512),
	}
}

func mapRawCameraMode(raw uint16) uint8 {
	switch raw {
	case 43:
		return CamModeGunner
	case 39:
		return CamModeBinocs
	case 42:
		return CamModeCommander
	case 24:
		return CamModeOpticPod
	default:
		return CamModeThird
	}
}

func (p *CameraAnglesVarintParser) parseLocal0358(pk *packet.Packet) {
	pl := pk.PacketPayload
	if len(pl) < 64 {
		return
	}
	var q [4]float32
	var posOff [3]float32
	var rawZoom float32
	var gun [3]float32
	_ = binary.Read(bytes.NewReader(pl[8:24]), binary.LittleEndian, &q)
	_ = binary.Read(bytes.NewReader(pl[24:36]), binary.LittleEndian, &posOff)
	_ = binary.Read(bytes.NewReader(pl[36:40]), binary.LittleEndian, &rawZoom)
	_ = binary.Read(bytes.NewReader(pl[52:64]), binary.LittleEndian, &gun)

	n := math.Sqrt(float64(q[0]*q[0] + q[1]*q[1] + q[2]*q[2] + q[3]*q[3]))
	if n < 0.9 || n > 1.1 || math.IsNaN(n) {
		return
	}
	inv := float32(1.0 / n)
	q0, q1, q2, q3 := q[0]*inv, q[1]*inv, q[2]*inv, q[3]*inv
	fx := 2 * (q3*q1 + q2*q0)
	fy := 2 * (q1*q2 - q3*q0)
	fz := 2*(q2*q2+q3*q3) - 1
	horiz := math.Sqrt(float64(fx*fx + fz*fz))
	if horiz < 1e-6 && math.Abs(float64(fy)) < 1e-6 {
		return
	}
	lookYaw := float32(math.Atan2(float64(fx), float64(fz)))
	lookPitch := float32(math.Atan2(float64(fy), horiz))

	var gunYaw, gunPitch float32
	validGun := false
	gn := math.Sqrt(float64(gun[0]*gun[0] + gun[1]*gun[1] + gun[2]*gun[2]))
	if gn > 0.9 && gn < 1.1 && !math.IsNaN(gn) {
		gh := math.Sqrt(float64(gun[0]*gun[0] + gun[2]*gun[2]))
		if gh > 1e-6 || math.Abs(float64(gun[1])) > 1e-6 {
			gunYaw = float32(math.Atan2(float64(gun[0]), float64(gun[2])))
			gunPitch = float32(math.Atan2(float64(gun[1]), gh))
			validGun = true
		}
	}

	zoom := float32(1.19)
	if !math.IsNaN(float64(rawZoom)) && !math.IsInf(float64(rawZoom), 0) && rawZoom >= 0.4 && rawZoom <= 100.0 {
		zoom = rawZoom
	}

	var ox, oy, oz float32
	dist2 := posOff[0]*posOff[0] + posOff[1]*posOff[1] + posOff[2]*posOff[2]
	if !math.IsNaN(float64(dist2)) && !math.IsInf(float64(dist2), 0) && dist2 <= 35.0*35.0 {
		ox, oy, oz = posOff[0], posOff[1], posOff[2]
	}

	mode := CamModeThird
	if zoom >= 2.2 && dist2 < 3.6*3.6 {
		if oy >= 2.7 {
			mode = CamModeBinocs
		} else {
			mode = CamModeGunner
		}
	}

	// Adaptive sampling: ~5 Hz normally, instant on mode/zoom switch or fast pan
	if len(p.LocalSamples) > 0 {
		prev := p.LocalSamples[len(p.LocalSamples)-1]
		if pk.CurrentTime >= prev.TimeMs {
			dt := pk.CurrentTime - prev.TimeMs
			modeChanged := mode != prev.Mode
			zoomChanged := absF32(zoom-prev.Zoom) > 0.35
			fastPan := shortestAngleDeltaF32(prev.LookYaw, lookYaw) > 0.06 || absF32(lookPitch-prev.LookPitch) > 0.04
			if !modeChanged && !zoomChanged {
				minDt := uint32(180)
				if fastPan {
					minDt = 90
				}
				if dt < minDt {
					return
				}
			}
		}
	}

	p.LocalSamples = append(p.LocalSamples, CameraLookSample{
		TimeMs:    pk.CurrentTime,
		LookYaw:   lookYaw,
		LookPitch: lookPitch,
		GunYaw:    gunYaw,
		GunPitch:  gunPitch,
		HasGun:    validGun,
		Mode:      mode,
		Zoom:      zoom,
		OffX:      ox,
		OffY:      oy,
		OffZ:      oz,
	})
	p.Total++
}

func (p *CameraAnglesVarintParser) ParsePacket(pk *packet.Packet) {
	if pk.PacketType != 4 || len(pk.PacketPayload) < 12 {
		return
	}
	pl := pk.PacketPayload
	// Local client replay author camera (03 58 43 d0, 70B, ~25 Hz)
	if pl[0] == 0x03 && pl[1] == 0x58 && pl[2] == 0x43 && pl[3] == 0xd0 {
		p.parseLocal0358(pk)
		return
	}
	// Match GM (0x0FFF -> ff 0f) or FMW aircraft (0x07FF -> ff 07)
	if pl[0] != 0xff || (pl[1] != 0x0f && pl[1] != 0x07) {
		return
	}

	r := danet.NewBitReader(pl)
	r.IgnoreBytes(2)
	extUID, err := r.ReadCompressed()
	if err != nil {
		return
	}
	mid, err := r.ReadU16LE()
	if err != nil || mid != 0xf0cc {
		return
	}

	var q [4]float32
	var posOff [3]float32
	var gun [3]float32
	var rawMode uint16
	var rawZoom float32
	var ignoreOffset bool
	hasQ := false
	hasPos := false
	hasGun := false
	hasMode := false
	hasZoom := false

	err = idfieldserializer.DeserializeIdFieldSerializer32(r, func(fieldNum uint8, _ uint32) error {
		switch fieldNum {
		case 1:
			if err := binary.Read(r, binary.LittleEndian, &q); err != nil {
				return err
			}
			hasQ = true
			return nil
		case 2:
			if err := binary.Read(r, binary.LittleEndian, &posOff); err != nil {
				return err
			}
			hasPos = true
			return nil
		case 3:
			if err := binary.Read(r, binary.LittleEndian, &gun); err != nil {
				return err
			}
			hasGun = true
			return nil
		case 4:
			if err := binary.Read(r, binary.LittleEndian, &rawMode); err != nil {
				return err
			}
			hasMode = true
			return nil
		case 5:
			if err := binary.Read(r, binary.LittleEndian, &rawZoom); err != nil {
				return err
			}
			hasZoom = true
			return nil
		case 6:
			return r.ReadBoolInto(&ignoreOffset)
		default:
			return idfieldserializer.ErrSkipField
		}
	})
	if err != nil || (!hasQ && !hasGun) {
		return
	}

	var lookYaw, lookPitch, gunYaw, gunPitch float32
	validLook := false
	if hasQ {
		n := math.Sqrt(float64(q[0]*q[0] + q[1]*q[1] + q[2]*q[2] + q[3]*q[3]))
		if n > 1e-6 {
			inv := float32(1.0 / n)
			q0, q1, q2, q3 := q[0]*inv, q[1]*inv, q[2]*inv, q[3]*inv
			fx := 2 * (q3*q1 + q2*q0)
			fy := 2 * (q1*q2 - q3*q0)
			fz := 2*(q2*q2+q3*q3) - 1
			horiz := math.Sqrt(float64(fx*fx + fz*fz))
			if horiz > 1e-6 || math.Abs(float64(fy)) > 1e-6 {
				lookYaw = float32(math.Atan2(float64(fx), float64(fz)))
				// +pitch = looking UP, -pitch = looking DOWN
				lookPitch = float32(math.Atan2(float64(fy), horiz))
				validLook = true
			}
		}
	}

	validGun := false
	if hasGun {
		horiz := math.Sqrt(float64(gun[0]*gun[0] + gun[2]*gun[2]))
		if horiz > 1e-6 || math.Abs(float64(gun[1])) > 1e-6 {
			gunYaw = float32(math.Atan2(float64(gun[0]), float64(gun[2])))
			gunPitch = float32(math.Atan2(float64(gun[1]), horiz))
			validGun = true
		}
	}
	if !validLook && validGun {
		lookYaw = gunYaw
		lookPitch = gunPitch
		validLook = true
	}
	if !validLook || math.IsNaN(float64(lookYaw)) || math.IsInf(float64(lookYaw), 0) ||
		math.IsNaN(float64(lookPitch)) || math.IsInf(float64(lookPitch), 0) {
		return
	}

	mode := CamModeThird
	if hasMode {
		mode = mapRawCameraMode(rawMode)
	}
	zoom := float32(1.19)
	if hasZoom && !math.IsNaN(float64(rawZoom)) && !math.IsInf(float64(rawZoom), 0) && rawZoom >= 0.4 && rawZoom <= 100.0 {
		zoom = rawZoom
	}

	var ox, oy, oz float32
	if hasPos && !ignoreOffset {
		dist2 := posOff[0]*posOff[0] + posOff[1]*posOff[1] + posOff[2]*posOff[2]
		// Ignore detached killcam / artillery / spectator offsets (> 35m from vehicle)
		if !math.IsNaN(float64(dist2)) && !math.IsInf(float64(dist2), 0) && dist2 <= 35.0*35.0 {
			ox, oy, oz = posOff[0], posOff[1], posOff[2]
		}
	}

	// Adaptive sampling: ~5 Hz (180ms) normally, instant on mode/zoom switch or fast pan (90ms)
	list := p.ByExtUID[extUID]
	if len(list) > 0 {
		prev := list[len(list)-1]
		if pk.CurrentTime >= prev.TimeMs {
			dt := pk.CurrentTime - prev.TimeMs
			modeChanged := mode != prev.Mode
			zoomChanged := absF32(zoom-prev.Zoom) > 0.35
			fastPan := shortestAngleDeltaF32(prev.LookYaw, lookYaw) > 0.06 || absF32(lookPitch-prev.LookPitch) > 0.04
			if !modeChanged && !zoomChanged {
				minDt := uint32(180)
				if fastPan {
					minDt = 90
				}
				if dt < minDt {
					return
				}
			}
		}
	}

	p.ByExtUID[extUID] = append(list, CameraLookSample{
		TimeMs:    pk.CurrentTime,
		ExtUID:    extUID,
		LookYaw:   lookYaw,
		LookPitch: lookPitch,
		GunYaw:    gunYaw,
		GunPitch:  gunPitch,
		HasGun:    validGun,
		Mode:      mode,
		Zoom:      zoom,
		OffX:      ox,
		OffY:      oy,
		OffZ:      oz,
	})
	p.Total++
}
