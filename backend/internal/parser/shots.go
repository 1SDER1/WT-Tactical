package parser

import (
	"bytes"
	"strings"

	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/danet"
	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/packet"
)

// RawShotEvent captures a decoded MPI gunfire / cannon-shot / burst / hit event.
type RawShotEvent struct {
	TimeMs uint32
	ExtUID uint64
	Kind   string // "shot" | "reload" | "fire_start" | "fire_stop" | "hit"
}

// ShotMPIParser extracts real non-kill gunfire, cannon shot, burst start/stop,
// and hit events from War Thunder MPI PacketType == 4 packets, plus primary
// shell type hints from PacketType == 6 (ECS 0xF025) unit spawn packets:
//   - 0xF0B1 UnitSingleShot
//   - 0xD046 UnitReloadGun (main cannon shot trigger)
//   - 0xF01B StartFire (machine-gun / autocannon burst begin)
//   - 0xF01C GmDoStopFire (burst end)
//   - 0xF144 UnitOnHit (non-fatal hits, bounces, shrapnel)
//   - 0xF0E9 UnitHitEffects (visual armor hit effects — abundant in local replays)
type ShotMPIParser struct {
	Events      []RawShotEvent
	AmmoByEID   map[uint64]string // raw spawn pkt eid/index -> primary shell type
	LastAmmoRaw []ammoSpawnHint
}

type ammoSpawnHint struct {
	TimeMs    uint32
	ShellType string
}

func NewShotMPIParser() *ShotMPIParser {
	return &ShotMPIParser{
		Events:    make([]RawShotEvent, 0, 512),
		AmmoByEID: make(map[uint64]string, 64),
	}
}

// ClassifyShellTypeFromPayload detects the primary tank/autocannon ammo class
// inside a War Thunder unit spawn packet payload (PacketType == 6, 0xF025).
func ClassifyShellTypeFromPayload(payload []byte) string {
	low := strings.ToLower(string(payload))
	// Prefer highest-velocity/primary round first (order matters: apds_fs before apds, heatfs before heat)
	switch {
	case strings.Contains(low, "apds_fs") || strings.Contains(low, "apfsds") ||
		strings.Contains(low, "3bm") || strings.Contains(low, "m829") ||
		strings.Contains(low, "dm53") || strings.Contains(low, "dm63") ||
		strings.Contains(low, "dm33") || strings.Contains(low, "dm23") ||
		strings.Contains(low, "jm33") || strings.Contains(low, "ofle") ||
		strings.Contains(low, "l27_") || strings.Contains(low, "slpprj"):
		return "apfsds"
	case strings.Contains(low, "apds"):
		return "apds"
	case strings.Contains(low, "heatfs") || strings.Contains(low, "heat_fs") ||
		strings.Contains(low, "_heat") || strings.Contains(low, "3bk"):
		return "heat"
	case strings.Contains(low, "hesh"):
		return "hesh"
	case strings.Contains(low, "apcbc") || strings.Contains(low, "aphe") ||
		strings.Contains(low, "_ap_") || strings.Contains(low, "apbc"):
		return "ap"
	case strings.Contains(low, "he_vt") || strings.Contains(low, "he_frag") ||
		strings.Contains(low, "he_fs") || strings.Contains(low, "3of"):
		return "he"
	case strings.Contains(low, "smoke_grenade") || strings.Contains(low, "smoke_shell"):
		return "smoke"
	default:
		return ""
	}
}

func (p *ShotMPIParser) ParsePacket(pk *packet.Packet) {
	if pk.PacketType == 6 && len(pk.PacketPayload) > 32 {
		// Check 0xF025 spawn packets for exact player ammo loadouts
		pl := pk.PacketPayload
		if bytes.HasPrefix(pl, []byte{0x25, 0xf0}) {
			if st := ClassifyShellTypeFromPayload(pl); st != "" {
				p.LastAmmoRaw = append(p.LastAmmoRaw, ammoSpawnHint{
					TimeMs:    pk.CurrentTime,
					ShellType: st,
				})
			}
		}
		return
	}

	if pk.PacketType != 4 || len(pk.PacketPayload) < 6 {
		return
	}
	pl := pk.PacketPayload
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
	if err != nil {
		return
	}

	var kind string
	switch mid {
	case 0xF0B1:
		kind = "shot"
	case 0xD046:
		kind = "reload"
	case 0xF01B:
		kind = "fire_start"
	case 0xF01C:
		kind = "fire_stop"
	case 0xF144, 0xF0E9:
		kind = "hit"
	default:
		return
	}

	p.Events = append(p.Events, RawShotEvent{
		TimeMs: pk.CurrentTime,
		ExtUID: extUID,
		Kind:   kind,
	})
}
