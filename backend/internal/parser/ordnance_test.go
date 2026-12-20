package parser

import (
	"testing"

	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl/packet"

	"wt-replay-analyzer/internal/model"
)

func makeORPacket(timeMs uint32, hdr1 byte, extUIDRaw []byte, mid uint16, totalLen int) *packet.Packet {
	pl := make([]byte, totalLen)
	pl[0] = 0xff
	pl[1] = hdr1
	copy(pl[2:], extUIDRaw)
	off := 2 + len(extUIDRaw)
	pl[off] = byte(mid & 0xff)
	pl[off+1] = byte(mid >> 8)
	return &packet.Packet{
		PacketType:    4,
		CurrentTime:   timeMs,
		PacketPayload: pl,
	}
}

func TestAirReleaseParser(t *testing.T) {
	p := NewAirReleaseParser()

	// extUID = 0x15 (1-byte varint: 0x15 -> danet ReadCompressed reads (0x15 >> 1) or varint? Let's test via parser consistently)
	ext1 := []byte{0x2a}       // single-byte compressed varint
	ext2 := []byte{0x81, 0x04} // multi-byte compressed varint

	// Spawn at 10_000ms for ext1
	p.ParsePacket(makeORPacket(10000, 0x07, ext1, 0xf030, 12))
	// Within 1500ms of spawn -> must be ignored
	p.ParsePacket(makeORPacket(11200, 0x07, ext1, 0xf09a, 28))
	// Normal status sync (25 bytes) -> must be ignored
	p.ParsePacket(makeORPacket(15000, 0x07, ext1, 0xf09a, 25))
	// Oversized packet (40 bytes) -> must be ignored
	p.ParsePacket(makeORPacket(15500, 0x07, ext1, 0xf09a, 40))

	// Valid pylon release at 20_000ms (28 bytes)
	p.ParsePacket(makeORPacket(20000, 0x07, ext1, 0xf09a, 28))
	// Duplicate echo at 20_350ms (< 600ms) -> ignored
	p.ParsePacket(makeORPacket(20350, 0x07, ext1, 0xf09a, 28))
	// Second rippled bomb at 20_700ms (>= 600ms) -> recorded
	p.ParsePacket(makeORPacket(20700, 0x03, ext1, 0xf09a, 28))

	// Multi-byte extUID (0x0f header)
	p.ParsePacket(makeORPacket(30000, 0x0f, ext2, 0xf09a, 28))

	if p.Total != 3 {
		t.Fatalf("expected 3 total releases, got %d (ByExtUID=%+v)", p.Total, p.ByExtUID)
	}
	if len(p.ByExtUID) != 2 {
		t.Fatalf("expected 2 distinct extUIDs, got %d", len(p.ByExtUID))
	}
}

func TestAirOrdnanceHelpersAndReleaseMatch(t *testing.T) {
	if !isAirOrdnanceWeapon("su_fab_500_m62") || !isAirOrdnanceWeapon("AIM-9L") || !isAirOrdnanceWeapon("us_500lb_anm64a1") {
		t.Fatalf("expected known air ordnance weapons to match")
	}
	if isAirOrdnanceWeapon("125mm_3bm60") || isAirOrdnanceWeapon("30mm_2a42") {
		t.Fatalf("did not expect ground/cannon ammo to match air ordnance")
	}
	if !isAirGunOrCannon("30mm_gsh_30_2") || !isAirGunOrCannon("20mm_m61a1") {
		t.Fatalf("expected air cannon to match isAirGunOrCannon")
	}

	releases := []float32{100.0, 100.8, 130.0}
	used := map[int]bool{}

	// Ripple kill 1 at 110s -> picks earliest unused in [75, 108.5] = 100.0 (idx 0)
	tDrop, idx, ok := matchAirRelease(releases, used, 110.0)
	if !ok || idx != 0 || tDrop != 100.0 {
		t.Fatalf("expected idx=0 tDrop=100.0, got ok=%v idx=%d tDrop=%v", ok, idx, tDrop)
	}
	used[idx] = true

	// Ripple kill 2 at 111.5s -> picks earliest unused in [76.5, 110.0] = 100.8 (idx 1)
	tDrop, idx, ok = matchAirRelease(releases, used, 111.5)
	if !ok || idx != 1 || tDrop != 100.8 {
		t.Fatalf("expected idx=1 tDrop=100.8, got ok=%v idx=%d tDrop=%v", ok, idx, tDrop)
	}
	used[idx] = true

	// Long-range glide kill at 172s -> outside [137, 170.5], picks closest unused in [127, 170.8] = 130.0 (idx 2)
	tDrop, idx, ok = matchAirRelease(releases, used, 172.0)
	if !ok || idx != 2 || tDrop != 130.0 {
		t.Fatalf("expected idx=2 tDrop=130.0, got ok=%v idx=%d tDrop=%v", ok, idx, tDrop)
	}
}

func TestSampleTrackStateContinuity(t *testing.T) {
	pts := []model.TrackPoint{
		{T: 10, X: 100, Y: 5, Z: 200, VehicleIdx: 0, VehicleClass: "medium_tank"},
		{T: 20, X: 200, Y: 15, Z: 400, VehicleIdx: 0, VehicleClass: "medium_tank"},
		{T: 50, X: 900, Y: 1200, Z: 900, VehicleIdx: 1, VehicleClass: "attacker"},
		{T: 60, X: 1900, Y: 1400, Z: 1900, VehicleIdx: 1, VehicleClass: "attacker"},
	}

	x, y, z, vc, ok := SampleTrackState(pts, 15)
	if !ok || x != 150 || y != 10 || z != 300 || vc != "medium_tank" {
		t.Fatalf("unexpected interpolation at t=15: ok=%v pos=(%v,%v,%v) vc=%s", ok, x, y, z, vc)
	}

	// Gap between VehicleIdx 0 (t=20) and VehicleIdx 1 (t=50): t=35 is 15s from both, must NOT interpolate to (550, 607.5, 650)
	x, y, z, vc, ok = SampleTrackState(pts, 35)
	if !ok || x == 550 {
		t.Fatalf("must not interpolate across VehicleIdx boundary: ok=%v pos=(%v,%v,%v) vc=%s", ok, x, y, z, vc)
	}

	// Far past end -> ok=false
	if _, _, _, _, ok := SampleTrackState(pts, 90); ok {
		t.Fatalf("expected ok=false at t=90 (>15s past last point)")
	}
}
