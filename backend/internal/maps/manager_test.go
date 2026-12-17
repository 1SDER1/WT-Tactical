package maps

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"

	"wt-replay-analyzer/internal/model"
)

// Minimal valid 1x1 PNG header bytes for content-type detection in tests.
var samplePNG = []byte{
	0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
	0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
	0xDE,
}

// Minimal JPEG SOI/APP0 header bytes for content-type detection in tests.
var sampleJPG = []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01}

func TestManagerFallbackAndUpload(t *testing.T) {
	mgr, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	// Uncached fallback uses DefaultMapBounds
	meta := mgr.GetMeta("avg_berlin")
	if meta.HasImage || meta.Source != "default" {
		t.Fatalf("unexpected fallback meta: %+v", meta)
	}
	if meta.Bounds.MapMin[0] != -1024 || meta.Bounds.MapMax[0] != 1024 {
		t.Fatalf("expected berlin default bounds [-1024,1024], got %+v", meta.Bounds)
	}
	if _, _, err := mgr.GetImage("avg_berlin"); !errors.Is(err, ErrImageNotFound) {
		t.Fatalf("expected ErrImageNotFound, got %v", err)
	}

	// Upload PNG with custom bounds
	custom := &model.MapBounds{
		MapMin: [2]float64{-1500, -1500},
		MapMax: [2]float64{1500, 1500},
	}
	saved, err := mgr.SaveUpload("avg_berlin", samplePNG, ".png", custom)
	if err != nil {
		t.Fatalf("SaveUpload png: %v", err)
	}
	if !saved.HasImage || saved.ImageExt != ".png" || saved.Bounds.MapMax[0] != 1500 {
		t.Fatalf("unexpected saved meta: %+v", saved)
	}

	img, ct, err := mgr.GetImage("avg_berlin")
	if err != nil {
		t.Fatalf("GetImage: %v", err)
	}
	if ct != "image/png" || len(img) != len(samplePNG) {
		t.Fatalf("unexpected image response: ct=%s len=%d", ct, len(img))
	}

	// Overwrite with JPG without custom bounds -> preserves bounds and replaces ext
	saved2, err := mgr.SaveUpload("avg_berlin", sampleJPG, ".jpg", nil)
	if err != nil {
		t.Fatalf("SaveUpload jpg: %v", err)
	}
	if saved2.ImageExt != ".jpg" || saved2.Bounds.MapMax[0] != 1500 {
		t.Fatalf("expected preserved bounds and .jpg ext, got %+v", saved2)
	}
	_, ct2, err := mgr.GetImage("avg_berlin")
	if err != nil || ct2 != "image/jpeg" {
		t.Fatalf("expected image/jpeg, got ct=%s err=%v", ct2, err)
	}

	if list := mgr.List(); len(list) != 1 || list[0].LevelID != "avg_berlin" {
		t.Fatalf("unexpected list: %+v", list)
	}
}

func TestManagerHarvestFromLocalWT(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/map_info.json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"valid":          true,
				"map_generation": 2,
				"map_min":        []float64{-2048, -2048},
				"map_max":        []float64{2048, 2048},
				"grid_steps":     []float64{225, 225},
			})
		case "/map.img":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(samplePNG)
		case "/map_obj.json":
			_ = json.NewEncoder(w).Encode([]map[string]any{
				// Center of map -> (0, 0) world meters
				{"type": "capture_zone", "x": 0.5, "y": 0.5, "color": "#FFFFFF"},
				// Top-left quadrant: x=0.25 -> -1024, y=0.25 -> +1024 (North!)
				{"type": "respawn_base_tank", "x": 0.25, "y": 0.25, "color": "#174DFF"},
				// Bottom-right quadrant: x=0.75 -> +1024, y=0.75 -> -1024 (South!)
				{"type": "respawn_base_tank", "x": 0.75, "y": 0.75, "color": "#fa0C00"},
				// Non-static unit should be ignored
				{"type": "ground_model", "x": 0.6, "y": 0.6, "color": "#fa0C00"},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	mgr, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	meta, err := mgr.HarvestFromLocalWT(context.Background(), "avg_poland", ts.URL)
	if err != nil {
		t.Fatalf("HarvestFromLocalWT: %v", err)
	}
	if !meta.HasImage || meta.Source != "wt_localhost_8111" {
		t.Fatalf("unexpected harvested meta: %+v", meta)
	}
	if len(meta.Zones) != 3 {
		t.Fatalf("expected 3 static zones, got %d: %+v", len(meta.Zones), meta.Zones)
	}

	// Verify exact world-meter inverse projection:
	// X = map_min[0] + x*(map_max[0]-map_min[0])
	// Z = map_max[1] - y*(map_max[1]-map_min[1])
	capA := meta.Zones[0]
	if capA.Kind != "capture" || capA.ID != "A" || math.Abs(capA.X) > 1e-6 || math.Abs(capA.Z) > 1e-6 {
		t.Fatalf("unexpected capture zone A: %+v", capA)
	}
	t1 := meta.Zones[1]
	if t1.Kind != "spawn_t1" || t1.Team != 1 || math.Abs(t1.X-(-1024)) > 1e-6 || math.Abs(t1.Z-1024) > 1e-6 {
		t.Fatalf("unexpected spawn_t1: %+v", t1)
	}
	t2 := meta.Zones[2]
	if t2.Kind != "spawn_t2" || t2.Team != 2 || math.Abs(t2.X-1024) > 1e-6 || math.Abs(t2.Z-(-1024)) > 1e-6 {
		t.Fatalf("unexpected spawn_t2: %+v", t2)
	}
}

func TestManagerHarvestRejectsInvalidMapInfo(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/map_info.json" {
			_ = json.NewEncoder(w).Encode(map[string]any{"valid": false})
			return
		}
		http.NotFound(w, r)
	}))
	defer ts.Close()

	mgr, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if _, err := mgr.HarvestFromLocalWT(context.Background(), "avg_poland", ts.URL); err == nil {
		t.Fatalf("expected error when map_info.json valid=false")
	}
}
