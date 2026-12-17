package maps

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"wt-replay-analyzer/internal/model"
)

// Minimal RIFF/WEBP header bytes for WebP content-type detection in tests.
var sampleWEBP = []byte{
	'R', 'I', 'F', 'F', 0x1A, 0x00, 0x00, 0x00,
	'W', 'E', 'B', 'P', 'V', 'P', '8', ' ',
	0x0E, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
}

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

func writeTestCatalogs(t *testing.T, dataDir string) {
	t.Helper()
	catDir := filepath.Join(dataDir, "catalog")
	webpDir := filepath.Join(dataDir, "maps_webp")
	if err := os.MkdirAll(catDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(webpDir, 0o755); err != nil {
		t.Fatal(err)
	}

	levelsJSON := `{
	  "avg_syria": {
	    "level_id": "avg_syria",
	    "tank_bounds": {"map_min": [-180, -1610], "map_max": [1868, 438], "grid_steps": [205, 205]},
	    "air_bounds": {"map_min": [-16380, -16380], "map_max": [16380, 16380], "grid_steps": [1024, 1024]},
	    "tankmap_image": "avg_syria_tankmap.webp",
	    "map_image": "avg_syria_map.webp"
	  },
	  "air_afghan": {
	    "level_id": "air_afghan",
	    "air_bounds": {"map_min": [-65536, -65536], "map_max": [65536, 65536], "grid_steps": [9216, 9216]},
	    "map_image": "air_afghan_map.webp"
	  }
	}`
	if err := os.WriteFile(filepath.Join(catDir, "levels_catalog.json"), []byte(levelsJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	missionsJSON := `{
	  "gamedata/missions/cta/tanks/middle_east/middle_east_conq1": {
	    "level_id": "avg_syria",
	    "mission_file": "gamedata/missions/cta/tanks/middle_east/middle_east_conq1",
	    "mode_kind": "conq",
	    "use_alt_map_coord": false,
	    "capture_zones": [{"id": "A", "kind": "capture", "x": 830, "z": -625, "radius": 22, "team": 0}],
	    "spawns": [{"id": "T1-1", "kind": "spawn_t1", "x": 200, "z": -600, "radius": 80, "team": 1}],
	    "battle_area": [[[100, -1400], [1600, -1400], [1600, 100], [100, 100]]],
	    "exclude_areas": [[[300, -300], [400, -300], [400, -200], [300, -200]]],
	    "airfields": [{"id": "t1_af", "team": 1, "x": -5000, "z": 2000, "yaw": 1.2, "length": 1800, "rank_tier": "mid"}],
	    "helipads": [{"id": "t1_hp", "team": 1, "x": -2000, "z": 1000, "far": false}]
	  },
	  "gamedata/missions/cta/tanks/middle_east/middle_east_dom": {
	    "level_id": "avg_syria",
	    "mission_file": "gamedata/missions/cta/tanks/middle_east/middle_east_dom",
	    "mode_kind": "dom",
	    "use_alt_map_coord": false,
	    "capture_zones": [
	      {"id": "A", "kind": "capture", "x": 830.25, "z": -267.4, "radius": 21.44, "team": 0},
	      {"id": "B", "kind": "capture", "x": 830.43, "z": -625.6, "radius": 21.44, "team": 0},
	      {"id": "C", "kind": "capture", "x": 831.59, "z": -1003.7, "radius": 21.44, "team": 0}
	    ],
	    "spawns": [
	      {"id": "T1-1", "kind": "spawn_t1", "x": 250, "z": -400, "radius": 80, "team": 1},
	      {"id": "T2-1", "kind": "spawn_t2", "x": 1450, "z": -800, "radius": 80, "team": 2}
	    ],
	    "battle_area": [[[0, -1500], [1700, -1500], [1700, 200], [0, 200]]],
	    "exclude_areas": [],
	    "airfields": [{"id": "t1_af", "team": 1, "x": -5000, "z": 2000, "yaw": 1.2, "length": 1800, "rank_tier": "mid"}],
	    "helipads": [{"id": "t1_hp", "team": 1, "x": -2000, "z": 1000, "far": false}]
	  }
	}`
	if err := os.WriteFile(filepath.Join(catDir, "missions_catalog.json"), []byte(missionsJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	mapIndexJSON := `{
	  "maps": [
	    {"bounds": [-2048, -2048, 2048, 2048], "image": "avg_maginot_tankmap", "kind": "tankmap", "level": "avg_maginot"}
	  ]
	}`
	if err := os.WriteFile(filepath.Join(catDir, "map_index.json"), []byte(mapIndexJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	// Pre-downloaded tankmap for avg_syria and map for air_afghan (intentionally omit avg_syria_map.webp to test remote fetch!)
	if err := os.WriteFile(filepath.Join(webpDir, "avg_syria_tankmap.webp"), sampleWEBP, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webpDir, "air_afghan_map.webp"), sampleWEBP, 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestManagerCatalogMissionImagesAndEnrich(t *testing.T) {
	dataDir := t.TempDir()
	writeTestCatalogs(t, dataDir)

	remoteHits := 0
	remoteServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/avg_syria_map.webp" {
			remoteHits++
			w.Header().Set("Content-Type", "image/webp")
			_, _ = w.Write(sampleWEBP)
			return
		}
		http.NotFound(w, r)
	}))
	defer remoteServer.Close()

	mgr, err := New(dataDir)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	mgr.RemoteMapBaseURL = remoteServer.URL

	// 1. Default mission lookup prefers dom over conq
	metaDom := mgr.GetMetaForMission("avg_syria", "")
	if metaDom.Source != "catalog" || !metaDom.HasImage || metaDom.HasAirImage {
		t.Fatalf("unexpected avg_syria meta: %+v", metaDom)
	}
	if metaDom.MissionMode != "dom" || len(metaDom.Zones) != 5 {
		t.Fatalf("expected dom with 5 combined zones, got mode=%q zones=%d", metaDom.MissionMode, len(metaDom.Zones))
	}
	if metaDom.AirBounds == nil || metaDom.AirBounds.MapMax[0] != 16380 {
		t.Fatalf("expected air_bounds 16380, got %+v", metaDom.AirBounds)
	}
	if len(metaDom.BattleAreas) != 1 || len(metaDom.Airfields) != 1 || len(metaDom.Helipads) != 1 {
		t.Fatalf("expected barriers/airfields/helipads, got ba=%d af=%d hp=%d", len(metaDom.BattleAreas), len(metaDom.Airfields), len(metaDom.Helipads))
	}
	if len(metaDom.AvailableMissions) != 2 {
		t.Fatalf("expected 2 available missions, got %d", len(metaDom.AvailableMissions))
	}

	// 2. Normalized mission lookup with .blk + Windows backslashes
	metaConq := mgr.GetMetaForMission("avg_syria", `GameData\Missions\CTA\Tanks\Middle_East\middle_east_conq1.blk`)
	if metaConq.MissionMode != "conq" || len(metaConq.Zones) != 2 || len(metaConq.ExcludeAreas) != 1 {
		t.Fatalf("expected conq1 mission geometry, got mode=%q zones=%d excl=%d", metaConq.MissionMode, len(metaConq.Zones), len(metaConq.ExcludeAreas))
	}

	// 3. map_index fallback level (avg_maginot)
	metaMaginot := mgr.GetMeta("avg_maginot")
	if metaMaginot.Source != "catalog" || metaMaginot.Bounds.MapMax[0] != 2048 {
		t.Fatalf("expected avg_maginot from map_index, got %+v", metaMaginot)
	}

	// 4. GetImageByKind("tankmap") for air-only map falls back to <level>_map.webp
	airBytes, airCT, err := mgr.GetImageByKind("air_afghan", "tankmap")
	if err != nil || airCT != "image/webp" || len(airBytes) != len(sampleWEBP) {
		t.Fatalf("expected air_afghan tankmap fallback to webp, got ct=%q len=%d err=%v", airCT, len(airBytes), err)
	}

	// 5. GetImageByKind("map") fetches on-demand and caches locally
	img1, ct1, err := mgr.GetImageByKind("avg_syria", "map")
	if err != nil || ct1 != "image/webp" || len(img1) != len(sampleWEBP) || remoteHits != 1 {
		t.Fatalf("expected remote fetch on first call, ct=%q len=%d hits=%d err=%v", ct1, len(img1), remoteHits, err)
	}
	img2, ct2, err := mgr.GetImageByKind("avg_syria", "map")
	if err != nil || ct2 != "image/webp" || len(img2) != len(sampleWEBP) || remoteHits != 1 {
		t.Fatalf("expected cached hit on second call (hits=1), got hits=%d err=%v", remoteHits, err)
	}
	if !mgr.GetMeta("avg_syria").HasAirImage {
		t.Fatalf("expected HasAirImage=true after caching avg_syria_map.webp")
	}

	// 6. EnrichBattle updates bounds, zones, barriers, airfields, helipads, mission_mode, and vehicle classes
	rec := &model.BattleRecord{
		SessionID:   "0928cb880024205d",
		Source:      "server_cdn",
		LevelID:     "avg_syria",
		MissionFile: "gamedata/missions/cta/tanks/middle_east/middle_east_dom.blk",
		Bounds:      model.MapBounds{MapMin: [2]float64{-2048, -2048}, MapMax: [2]float64{2048, 2048}},
		Players: []model.PlayerSummary{
			{UID: "1", Name: "P1", Vehicles: []string{"ussr_bmp_2m", "ussr_ka_52"}},
		},
	}
	mgr.EnrichBattle(rec)
	if rec.Bounds.MapMin[0] != -180 || rec.Bounds.MapMax[0] != 1868 {
		t.Fatalf("expected enriched catalog tank_bounds, got %+v", rec.Bounds)
	}
	if rec.AirBounds == nil || rec.MissionMode != "dom" || len(rec.Zones) != 5 || len(rec.BattleAreas) != 1 || len(rec.Airfields) != 1 || len(rec.Helipads) != 1 {
		t.Fatalf("incomplete enrichment: mode=%q zones=%d ba=%d af=%d hp=%d air=%v", rec.MissionMode, len(rec.Zones), len(rec.BattleAreas), len(rec.Airfields), len(rec.Helipads), rec.AirBounds)
	}
	if rec.Players[0].VehicleClass != "light_tank" || len(rec.Players[0].VehicleClasses) != 2 || rec.Players[0].VehicleClasses[1] != "helicopter" {
		t.Fatalf("expected re-classified vehicles, got class=%q classes=%v", rec.Players[0].VehicleClass, rec.Players[0].VehicleClasses)
	}
}

func TestRealProjectCatalogsIfPresent(t *testing.T) {
	realData := filepath.Join("..", "..", "..", "data")
	if _, err := os.Stat(filepath.Join(realData, "catalog", "levels_catalog.json")); err != nil {
		t.Skip("project data/catalog not present")
	}
	mgr, err := New(realData)
	if err != nil {
		t.Fatalf("New realData: %v", err)
	}
	lvls, mis, idx := mgr.CatalogStats()
	if lvls < 160 || mis < 400 || idx < 200 {
		t.Fatalf("unexpected real catalog counts: levels=%d missions=%d index=%d", lvls, mis, idx)
	}
	syria := mgr.GetMetaForMission("avg_syria", "gamedata/missions/cta/tanks/middle_east/middle_east_dom.blk")
	if !syria.HasImage || !syria.HasAirImage || syria.Bounds.MapMin[0] != -180 || len(syria.Zones) < 3 || len(syria.Airfields) == 0 || len(syria.Helipads) == 0 {
		t.Fatalf("unexpected real avg_syria meta: %+v", syria)
	}
	if _, ct, err := mgr.GetImageByKind("avg_syria", "tankmap"); err != nil || ct != "image/webp" {
		t.Fatalf("expected avg_syria tankmap webp, got ct=%q err=%v", ct, err)
	}
	if _, ct, err := mgr.GetImageByKind("avg_syria", "map"); err != nil || ct != "image/webp" {
		t.Fatalf("expected avg_syria air map webp, got ct=%q err=%v", ct, err)
	}
}
