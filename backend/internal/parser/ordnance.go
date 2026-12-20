package parser

import (
	"strings"

	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/danet"
	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/packet"
)

// AirReleaseParser detects aircraft/helicopter ordnance pylon releases from
// MPI DvmUnreliableHpReflectionData (mid 0xF09A) packets, filtering out unit
// spawn/rearm bursts (mid 0xF030) and deduplicating rapid sync echoes.
type AirReleaseParser struct {
	ByExtUID    map[uint64][]uint32
	lastSpawnMs map[uint64]uint32
	Total       int
}

// NewAirReleaseParser constructs an initialized AirReleaseParser.
func NewAirReleaseParser() *AirReleaseParser {
	return &AirReleaseParser{
		ByExtUID:    make(map[uint64][]uint32, 32),
		lastSpawnMs: make(map[uint64]uint32, 32),
	}
}

// ParsePacket inspects a single replay packet for spawn/rearm or pylon release signals.
func (p *AirReleaseParser) ParsePacket(pk *packet.Packet) {
	if pk.PacketType != 4 || len(pk.PacketPayload) < 6 {
		return
	}
	pl := pk.PacketPayload
	lo := pl[1] & 0x7f
	if pl[0] != 0xff || (lo != 0x0f && lo != 0x07 && lo != 0x03) {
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

	switch mid {
	case 0xf030:
		p.lastSpawnMs[extUID] = pk.CurrentTime
	case 0xf09a:
		// Normal status sync is 25 bytes; bomb/missile pylon drop emits ~28 bytes (26..36).
		if len(pl) < 26 || len(pl) > 36 {
			return
		}
		if spawnMs, ok := p.lastSpawnMs[extUID]; ok && pk.CurrentTime >= spawnMs && pk.CurrentTime-spawnMs <= 1500 {
			return
		}
		list := p.ByExtUID[extUID]
		if len(list) > 0 && pk.CurrentTime >= list[len(list)-1] && pk.CurrentTime-list[len(list)-1] < 600 {
			return
		}
		p.ByExtUID[extUID] = append(list, pk.CurrentTime)
		p.Total++
	}
}

var airOrdnanceSubstrings = []string{
	"bomb", "gbu", "kab", "fab", "ofab", "mk8", "mk_8", "lb_", "kg_",
	"agm", "kh_", "aim", "sidewinder", "sparrow", "amraam",
	"r_60", "r_73", "r_77", "r_27", "magic", "mica", "maverick",
	"vikhr", "ataka", "hellfire", "as_", "s_24", "s_25", "s_8", "s_13",
	"hydra", "ffar", "zuni", "mighty_mouse", "rocket", "missile",
	"torpedo", "pgm", "paveway", "walleye", "jdam", "grom", "glide",
	"hobos", "bullpup", "nord",
}

var airGunSubstrings = []string{
	"20mm", "23mm", "30mm", "37mm", "45mm", "50cal",
	"12_7mm", "12.7mm", "7_62mm", "7.62mm",
	"m61", "vulcan", "gsh", "shvak", "browning",
	"mg151", "mg_151", "mk108", "mk_108", "mk103", "mk_103",
	"defa", "aden", "ns_23", "ns_37", "nr_23", "nr_30", "yakb",
	"cannon", "machinegun",
}

// IsAirClass reports whether a normalized vehicle_class belongs to an aircraft or helicopter.
func IsAirClass(vc string) bool {
	return vc == "fighter" || vc == "attacker" || vc == "bomber" || vc == "helicopter"
}

// IsAirOrdnanceWeapon reports whether weapon matches known air-dropped or air-launched ordnance.
func IsAirOrdnanceWeapon(weapon string) bool {
	return containsAnyNormalized(weapon, airOrdnanceSubstrings)
}

func isAirOrdnanceWeapon(weapon string) bool {
	return IsAirOrdnanceWeapon(weapon)
}

func isAirGunOrCannon(weapon string) bool {
	w := strings.ToLower(strings.TrimSpace(weapon))
	if w == "" {
		return false
	}
	wNorm := strings.ReplaceAll(w, "-", "_")
	for _, pat := range airGunSubstrings {
		if containsTokenMatch(w, pat) || containsTokenMatch(wNorm, pat) {
			return true
		}
	}
	return false
}

func containsTokenMatch(s, pat string) bool {
	off := 0
	for {
		idx := strings.Index(s[off:], pat)
		if idx < 0 {
			return false
		}
		absIdx := off + idx
		if absIdx == 0 || s[absIdx-1] == '_' || s[absIdx-1] == ' ' || s[absIdx-1] == '-' {
			return true
		}
		off = absIdx + 1
	}
}

func containsAnyNormalized(weapon string, patterns []string) bool {
	w := strings.ToLower(strings.TrimSpace(weapon))
	if w == "" {
		return false
	}
	wNorm := strings.ReplaceAll(w, "-", "_")
	for _, pat := range patterns {
		if strings.Contains(w, pat) || strings.Contains(wNorm, pat) {
			return true
		}
	}
	return false
}
