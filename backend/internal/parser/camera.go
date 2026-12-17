package parser

import (
	"encoding/binary"
	"math"

	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/danet"
	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/idfieldserializer"
	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/packet"
)

type CameraLookSample struct {
	TimeMs  uint32
	ExtUID  uint64
	LookYaw float32
	GunYaw  float32
	HasGun  bool
}

// CameraAnglesVarintParser decodes MPI UnitCameraAngles (mid 0xF0CC) for ANY
// variable-length ext_uid (1..5 bytes), fixing the 3-byte varint assumption
// in wrpl-inspector/v3 so all 32 players get real look_yaw & gun_yaw!
type CameraAnglesVarintParser struct {
	ByExtUID map[uint64][]CameraLookSample
	Total    int
}

func NewCameraAnglesVarintParser() *CameraAnglesVarintParser {
	return &CameraAnglesVarintParser{
		ByExtUID: make(map[uint64][]CameraLookSample, 64),
	}
}

func (p *CameraAnglesVarintParser) ParsePacket(pk *packet.Packet) {
	if pk.PacketType != 4 || len(pk.PacketPayload) < 12 {
		return
	}
	pl := pk.PacketPayload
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
	var gun [3]float32
	hasQ := false
	hasGun := false

	err = idfieldserializer.DeserializeIdFieldSerializer32(r, func(fieldNum uint8, _ uint32) error {
		switch fieldNum {
		case 1:
			if err := binary.Read(r, binary.LittleEndian, &q); err != nil {
				return err
			}
			hasQ = true
			return nil
		case 3:
			if err := binary.Read(r, binary.LittleEndian, &gun); err != nil {
				return err
			}
			hasGun = true
			return nil
		default:
			return idfieldserializer.ErrSkipField
		}
	})
	if err != nil || (!hasQ && !hasGun) {
		return
	}

	var lookYaw, gunYaw float32
	validLook := false
	if hasQ {
		n := math.Sqrt(float64(q[0]*q[0] + q[1]*q[1] + q[2]*q[2] + q[3]*q[3]))
		if n > 1e-6 {
			inv := float32(1.0 / n)
			q0, q1, q2, q3 := q[0]*inv, q[1]*inv, q[2]*inv, q[3]*inv
			fx := 2 * (q3*q1 + q2*q0)
			fz := 2*(q2*q2+q3*q3) - 1
			if fx*fx+fz*fz > 1e-6 {
				lookYaw = float32(math.Atan2(float64(fx), float64(fz)))
				validLook = true
			}
		}
	}
	validGun := false
	if hasGun {
		if gun[0]*gun[0]+gun[2]*gun[2] > 1e-6 {
			gunYaw = float32(math.Atan2(float64(gun[0]), float64(gun[2])))
			validGun = true
		}
	}
	if !validLook && validGun {
		lookYaw = gunYaw
		validLook = true
	}
	if !validLook || math.IsNaN(float64(lookYaw)) || math.IsInf(float64(lookYaw), 0) {
		return
	}

	list := p.ByExtUID[extUID]
	if len(list) > 0 && pk.CurrentTime >= list[len(list)-1].TimeMs && pk.CurrentTime-list[len(list)-1].TimeMs < 450 {
		return
	}
	p.ByExtUID[extUID] = append(list, CameraLookSample{
		TimeMs:  pk.CurrentTime,
		ExtUID:  extUID,
		LookYaw: lookYaw,
		GunYaw:  gunYaw,
		HasGun:  validGun,
	})
	p.Total++
}
