package api

import (
	"archive/zip"
	"bytes"
	"compress/zlib"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"wt-replay-analyzer/internal/collector"
	"wt-replay-analyzer/internal/maps"
	"wt-replay-analyzer/internal/model"
	"wt-replay-analyzer/internal/parser"
	"wt-replay-analyzer/internal/store"
)

func newTestServer(t *testing.T, staticDir string) *Server {
	t.Helper()
	dataDir := t.TempDir()
	st, err := store.New(dataDir)
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	mgr, err := maps.New(dataDir)
	if err != nil {
		t.Fatalf("maps.New: %v", err)
	}
	return NewServer(st, mgr, dataDir, staticDir)
}

func makeSyntheticWRPL(sessionID uint64, level string, part uint8, serverFlag bool) []byte {
	hdr := parser.EncodeHeader(parser.WRPLHeader{
		Version:          2400010,
		Level:            level,
		LevelSettings:    "gamedata/missions/cta/tanks/poland/poland_dom.blk",
		BattleType:       "domination",
		Difficulty:       1, // realistic
		SessionID:        sessionID,
		StartTime:        1734400000,
		TimeLimit:        900,
		ReplayPartNumber: part,
		IsServerFlag:     serverFlag,
	})
	var zb bytes.Buffer
	zw := zlib.NewWriter(&zb)
	_, _ = zw.Write([]byte("synthetic-wrplu-payload"))
	_ = zw.Close()
	return append(hdr, zb.Bytes()...)
}

func TestHealthAndCORS(t *testing.T) {
	srv := newTestServer(t, "")

	// Preflight OPTIONS from Vite dev server
	req := httptest.NewRequest(http.MethodOptions, "/api/health", nil)
	req.Header.Set("Origin", "http://localhost:5173")
	rr := httptest.NewRecorder()
	srv.ServeHTTP(rr, req)
	if rr.Code != http.StatusNoContent {
		t.Fatalf("expected 204 for OPTIONS, got %d", rr.Code)
	}
	if got := rr.Header().Get("Access-Control-Allow-Origin"); got != "http://localhost:5173" {
		t.Fatalf("expected echoed Vite CORS origin, got %q", got)
	}

	// GET /api/health
	req2 := httptest.NewRequest(http.MethodGet, "/api/health", nil)
	rr2 := httptest.NewRecorder()
	srv.ServeHTTP(rr2, req2)
	if rr2.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rr2.Code)
	}
	var resp map[string]string
	if err := json.Unmarshal(rr2.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal health: %v", err)
	}
	if resp["status"] != "ok" || resp["version"] != "0.1.0" {
		t.Fatalf("unexpected health response: %+v", resp)
	}
}

func TestDemoBattlesCRUDAndOverlay(t *testing.T) {
	srv := newTestServer(t, "")

	// POST /api/import/demo
	req := httptest.NewRequest(http.MethodPost, "/api/import/demo", bytes.NewBufferString(`{"player_name":"CommanderX"}`))
	rr := httptest.NewRecorder()
	srv.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("import demo status=%d body=%s", rr.Code, rr.Body.String())
	}
	var demoResp struct {
		Battles []model.BattleMeta `json:"battles"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &demoResp); err != nil {
		t.Fatalf("unmarshal demo: %v", err)
	}
	if len(demoResp.Battles) != 4 {
		t.Fatalf("expected 4 demo battles, got %d", len(demoResp.Battles))
	}

	// GET /api/battles?level_id=avg_poland&player=commanderx
	reqList := httptest.NewRequest(http.MethodGet, "/api/battles?level_id=avg_poland&player=commanderx&battle_type=realistic", nil)
	rrList := httptest.NewRecorder()
	srv.ServeHTTP(rrList, reqList)
	if rrList.Code != http.StatusOK {
		t.Fatalf("list battles status=%d", rrList.Code)
	}
	var listResp struct {
		Battles []model.BattleMeta `json:"battles"`
	}
	_ = json.Unmarshal(rrList.Body.Bytes(), &listResp)
	if len(listResp.Battles) != 3 {
		t.Fatalf("expected 3 avg_poland battles, got %d", len(listResp.Battles))
	}

	// GET /api/battles/{session_id}
	reqGet := httptest.NewRequest(http.MethodGet, "/api/battles/0000demo00000001", nil)
	rrGet := httptest.NewRecorder()
	srv.ServeHTTP(rrGet, reqGet)
	if rrGet.Code != http.StatusOK {
		t.Fatalf("get battle status=%d", rrGet.Code)
	}
	var rec model.BattleRecord
	_ = json.Unmarshal(rrGet.Body.Bytes(), &rec)
	if rec.SessionID != "0000demo00000001" || len(rec.Players) != 12 {
		t.Fatalf("unexpected battle record: id=%s players=%d", rec.SessionID, len(rec.Players))
	}
	if rec.Bounds.MapMin[0] != 0 || rec.Bounds.MapMax[0] != 4096 || len(rec.ZoneStates) == 0 {
		t.Fatalf("expected avg_poland [0..4096] bounds & zone_states, got bounds=%+v zone_states=%d", rec.Bounds, len(rec.ZoneStates))
	}
	seenClasses := map[string]bool{}
	for _, p := range rec.Players {
		if p.VehicleClass != "" {
			seenClasses[p.VehicleClass] = true
		}
	}
	for _, want := range []string{"medium_tank", "light_tank", "heavy_tank", "spg", "spaa", "fighter", "helicopter"} {
		if !seenClasses[want] {
			t.Fatalf("expected demo player with vehicle_class=%q, saw=%v", want, seenClasses)
		}
	}

	// POST /api/overlay (all teams on avg_poland)
	overlayBody := `{
		"level_id": "avg_poland",
		"player_name": "CommanderX",
		"team_filter": 0,
		"t_min": 0,
		"t_max": 500,
		"heatmap_grid": 32
	}`
	reqOv := httptest.NewRequest(http.MethodPost, "/api/overlay", bytes.NewBufferString(overlayBody))
	rrOv := httptest.NewRecorder()
	srv.ServeHTTP(rrOv, reqOv)
	if rrOv.Code != http.StatusOK {
		t.Fatalf("overlay status=%d body=%s", rrOv.Code, rrOv.Body.String())
	}
	var ov OverlayResponse
	if err := json.Unmarshal(rrOv.Body.Bytes(), &ov); err != nil {
		t.Fatalf("unmarshal overlay: %v", err)
	}
	if ov.BattleCount != 3 {
		t.Fatalf("expected 3 poland battles in overlay, got %d", ov.BattleCount)
	}
	if len(ov.PlayerTracks) != 3 {
		t.Fatalf("expected 3 target player tracks, got %d", len(ov.PlayerTracks))
	}
	if len(ov.Events) == 0 {
		t.Fatalf("expected overlay events")
	}
	if ov.Heatmap.GridSize != 32 || len(ov.Heatmap.Target) != 32*32 || len(ov.Heatmap.Allies) != 32*32 || len(ov.Heatmap.Enemies) != 32*32 {
		t.Fatalf("unexpected heatmap dimensions: grid=%d lens=(%d,%d,%d)", ov.Heatmap.GridSize, len(ov.Heatmap.Target), len(ov.Heatmap.Allies), len(ov.Heatmap.Enemies))
	}
	if ov.Heatmap.MaxTarget == 0 || ov.Heatmap.MaxAllies == 0 || ov.Heatmap.MaxEnemies == 0 {
		t.Fatalf("expected non-zero heatmap peaks: target=%d allies=%d enemies=%d", ov.Heatmap.MaxTarget, ov.Heatmap.MaxAllies, ov.Heatmap.MaxEnemies)
	}

	// Verify North/+Z orientation: battle 1/3 target routes traverse NW quadrant (X < 2048, Z > 2048 -> row < grid/2, col < grid/2)
	nwSum := 0
	for r := 0; r < 16; r++ {
		for c := 0; c < 16; c++ {
			nwSum += ov.Heatmap.Target[r*32+c]
		}
	}
	if nwSum == 0 {
		t.Fatalf("expected target heatmap counts in NW quadrant (row 0 = North/+Z, col 0 = West/-X)")
	}

	// POST /api/overlay with team_filter=1 -> should include only the 2 Team-1 battles on avg_poland
	overlayT1 := `{"level_id":"avg_poland","player_name":"CommanderX","team_filter":1,"t_min":0,"t_max":500,"heatmap_grid":16}`
	reqOv1 := httptest.NewRequest(http.MethodPost, "/api/overlay", bytes.NewBufferString(overlayT1))
	rrOv1 := httptest.NewRecorder()
	srv.ServeHTTP(rrOv1, reqOv1)
	var ov1 OverlayResponse
	_ = json.Unmarshal(rrOv1.Body.Bytes(), &ov1)
	if ov1.BattleCount != 2 {
		t.Fatalf("expected 2 Team-1 battles, got %d", ov1.BattleCount)
	}

	// DELETE /api/battles/{session_id}
	reqDel := httptest.NewRequest(http.MethodDelete, "/api/battles/0000demo00000004", nil)
	rrDel := httptest.NewRecorder()
	srv.ServeHTTP(rrDel, reqDel)
	if rrDel.Code != http.StatusOK {
		t.Fatalf("delete battle status=%d", rrDel.Code)
	}
	reqGet404 := httptest.NewRequest(http.MethodGet, "/api/battles/0000demo00000004", nil)
	rrGet404 := httptest.NewRecorder()
	srv.ServeHTTP(rrGet404, reqGet404)
	if rrGet404.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after delete, got %d", rrGet404.Code)
	}
}

func TestImportURLAndMultipartFiles(t *testing.T) {
	srv := newTestServer(t, "")

	// Mock CDN serving 2 chunks for session 0x000000000000abcd (decimal 43981)
	c0 := makeSyntheticWRPL(0xabcd, "levels/avg_poland.bin", 0, true)
	c1 := makeSyntheticWRPL(0xabcd, "levels/avg_poland.bin", 1, true)
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/000000000000abcd/0000.wrpl":
			_, _ = w.Write(c0)
		case "/000000000000abcd/0001.wrpl":
			_, _ = w.Write(c1)
		default:
			http.NotFound(w, r)
		}
	}))
	defer cdn.Close()
	srv.CDNClient = &collector.CDNClient{BaseURL: cdn.URL, HTTPClient: cdn.Client()}

	// 1. POST /api/import/url
	reqURL := httptest.NewRequest(http.MethodPost, "/api/import/url", bytes.NewBufferString(`{"input":"https://warthunder.com/ru/tournament/replay/43981"}`))
	rrURL := httptest.NewRecorder()
	srv.ServeHTTP(rrURL, reqURL)
	if rrURL.Code != http.StatusOK {
		t.Fatalf("import url failed status=%d body=%s", rrURL.Code, rrURL.Body.String())
	}
	var urlResp struct {
		Battle   model.BattleMeta         `json:"battle"`
		Download collector.DownloadResult `json:"download"`
	}
	if err := json.Unmarshal(rrURL.Body.Bytes(), &urlResp); err != nil {
		t.Fatalf("unmarshal import url: %v", err)
	}
	if urlResp.Battle.SessionID != "000000000000abcd" || urlResp.Battle.Source != "server_cdn" || urlResp.Battle.TelemetryQuality.ChunksCount != 2 {
		t.Fatalf("unexpected url import battle: %+v", urlResp.Battle)
	}

	// 2. POST /api/import/files with multiple .wrpl chunks
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	p0, _ := mw.CreateFormFile("files", "0000.wrpl")
	_, _ = p0.Write(makeSyntheticWRPL(0x1234, "levels/avg_berlin.bin", 0, true))
	p1, _ := mw.CreateFormFile("files", "0001.wrpl")
	_, _ = p1.Write(makeSyntheticWRPL(0x1234, "levels/avg_berlin.bin", 1, true))
	_ = mw.Close()

	reqFiles := httptest.NewRequest(http.MethodPost, "/api/import/files", &body)
	reqFiles.Header.Set("Content-Type", mw.FormDataContentType())
	rrFiles := httptest.NewRecorder()
	srv.ServeHTTP(rrFiles, reqFiles)
	if rrFiles.Code != http.StatusOK {
		t.Fatalf("import multi wrpl failed status=%d body=%s", rrFiles.Code, rrFiles.Body.String())
	}
	var filesResp struct {
		Battle model.BattleMeta `json:"battle"`
	}
	_ = json.Unmarshal(rrFiles.Body.Bytes(), &filesResp)
	if filesResp.Battle.SessionID != "0000000000001234" || filesResp.Battle.LevelID != "avg_berlin" || !filesResp.Battle.IsServerReplay {
		t.Fatalf("unexpected multipart wrpl battle: %+v", filesResp.Battle)
	}

	// 3. POST /api/import/files with a .zip archive
	var zipBuf bytes.Buffer
	zw := zip.NewWriter(&zipBuf)
	zf, _ := zw.Create("0000.wrpl")
	_, _ = zf.Write(makeSyntheticWRPL(0x5678, "levels/avg_normandy.bin", 0, false))
	_ = zw.Close()

	var bodyZip bytes.Buffer
	mwz := multipart.NewWriter(&bodyZip)
	pz, _ := mwz.CreateFormFile("files", "match.zip")
	_, _ = io.Copy(pz, &zipBuf)
	_ = mwz.Close()

	reqZip := httptest.NewRequest(http.MethodPost, "/api/import/files", &bodyZip)
	reqZip.Header.Set("Content-Type", mwz.FormDataContentType())
	rrZip := httptest.NewRecorder()
	srv.ServeHTTP(rrZip, reqZip)
	if rrZip.Code != http.StatusOK {
		t.Fatalf("import zip failed status=%d body=%s", rrZip.Code, rrZip.Body.String())
	}
	var zipResp struct {
		Battle model.BattleMeta `json:"battle"`
	}
	_ = json.Unmarshal(rrZip.Body.Bytes(), &zipResp)
	if zipResp.Battle.SessionID != "0000000000005678" || zipResp.Battle.LevelID != "avg_normandy" {
		t.Fatalf("unexpected zip import battle: %+v", zipResp.Battle)
	}
}

func TestMapsEndpointsAndSPAFallback(t *testing.T) {
	staticDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(staticDir, "index.html"), []byte("<html>SPA</html>"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(staticDir, "app.js"), []byte("console.log('ok')"), 0o644); err != nil {
		t.Fatal(err)
	}

	srv := newTestServer(t, staticDir)

	// Image 404 before upload
	rr404 := httptest.NewRecorder()
	srv.ServeHTTP(rr404, httptest.NewRequest(http.MethodGet, "/api/maps/avg_poland/image", nil))
	if rr404.Code != http.StatusNotFound {
		t.Fatalf("expected 404 before upload, got %d", rr404.Code)
	}

	// Upload PNG + custom bounds
	pngBytes := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D}
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, _ := mw.CreateFormFile("image", "poland.png")
	_, _ = part.Write(pngBytes)
	_ = mw.WriteField("map_min_x", "-2048")
	_ = mw.WriteField("map_min_z", "-2048")
	_ = mw.WriteField("map_max_x", "2048")
	_ = mw.WriteField("map_max_z", "2048")
	_ = mw.Close()

	reqUp := httptest.NewRequest(http.MethodPost, "/api/maps/avg_poland/upload", &body)
	reqUp.Header.Set("Content-Type", mw.FormDataContentType())
	rrUp := httptest.NewRecorder()
	srv.ServeHTTP(rrUp, reqUp)
	if rrUp.Code != http.StatusOK {
		t.Fatalf("upload map status=%d body=%s", rrUp.Code, rrUp.Body.String())
	}

	// GET /api/maps/{level_id}/image -> 200 image/png
	rrImg := httptest.NewRecorder()
	srv.ServeHTTP(rrImg, httptest.NewRequest(http.MethodGet, "/api/maps/avg_poland/image", nil))
	if rrImg.Code != http.StatusOK || rrImg.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("expected 200 image/png, got %d %s", rrImg.Code, rrImg.Header().Get("Content-Type"))
	}

	// GET /api/maps -> lists avg_poland
	rrMaps := httptest.NewRecorder()
	srv.ServeHTTP(rrMaps, httptest.NewRequest(http.MethodGet, "/api/maps", nil))
	var mapsResp struct {
		Maps []maps.MapAssetMeta `json:"maps"`
	}
	_ = json.Unmarshal(rrMaps.Body.Bytes(), &mapsResp)
	if len(mapsResp.Maps) != 1 || mapsResp.Maps[0].LevelID != "avg_poland" {
		t.Fatalf("unexpected maps list: %+v", mapsResp.Maps)
	}

	// POST /api/maps/harvest against mock local WT server
	wtMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/map_info.json":
			_, _ = w.Write([]byte(`{"valid":true,"map_min":[-1024,-1024],"map_max":[1024,1024],"grid_steps":[175,175]}`))
		case "/map.img":
			_, _ = w.Write(pngBytes)
		case "/map_obj.json":
			_, _ = w.Write([]byte(`[{"type":"capture_zone","x":0.5,"y":0.5}]`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer wtMock.Close()

	reqHarv := httptest.NewRequest(http.MethodPost, "/api/maps/harvest", bytes.NewBufferString(`{"level_id":"avg_berlin","base_url":"`+wtMock.URL+`"}`))
	rrHarv := httptest.NewRecorder()
	srv.ServeHTTP(rrHarv, reqHarv)
	if rrHarv.Code != http.StatusOK {
		t.Fatalf("harvest status=%d body=%s", rrHarv.Code, rrHarv.Body.String())
	}

	// Static file serving + SPA fallback + /api/404 isolation
	rrJS := httptest.NewRecorder()
	srv.ServeHTTP(rrJS, httptest.NewRequest(http.MethodGet, "/app.js", nil))
	if rrJS.Code != http.StatusOK || rrJS.Body.String() != "console.log('ok')" {
		t.Fatalf("expected static app.js, got %d %q", rrJS.Code, rrJS.Body.String())
	}

	rrSPA := httptest.NewRecorder()
	srv.ServeHTTP(rrSPA, httptest.NewRequest(http.MethodGet, "/battles/123", nil))
	if rrSPA.Code != http.StatusOK || rrSPA.Body.String() != "<html>SPA</html>" {
		t.Fatalf("expected SPA index.html fallback, got %d %q", rrSPA.Code, rrSPA.Body.String())
	}

	rrAPI404 := httptest.NewRecorder()
	srv.ServeHTTP(rrAPI404, httptest.NewRequest(http.MethodGet, "/api/unknown", nil))
	if rrAPI404.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown /api route, got %d", rrAPI404.Code)
	}
}

func TestLocalReplaysAndCatalogEndpoints(t *testing.T) {
	dataDir := t.TempDir()
	catDir := filepath.Join(dataDir, "catalog")
	webpDir := filepath.Join(dataDir, "maps_webp")
	if err := os.MkdirAll(catDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(webpDir, 0o755); err != nil {
		t.Fatal(err)
	}

	levelsJSON := `{
	  "avg_poland": {
	    "level_id": "avg_poland",
	    "tank_bounds": {"map_min": [0, 0], "map_max": [4096, 4096], "grid_steps": [410, 410]},
	    "air_bounds": {"map_min": [-32768, -32768], "map_max": [32768, 32768], "grid_steps": [2048, 2048]},
	    "tankmap_image": "avg_poland_tankmap.webp",
	    "map_image": "avg_poland_map.webp"
	  }
	}`
	missionsJSON := `{
	  "gamedata/missions/cta/tanks/poland/poland_dom": {
	    "level_id": "avg_poland",
	    "mission_file": "gamedata/missions/cta/tanks/poland/poland_dom",
	    "mode_kind": "dom",
	    "use_alt_map_coord": false,
	    "capture_zones": [{"id": "A", "kind": "capture", "x": 2030, "z": 2272, "radius": 30, "team": 0}],
	    "spawns": [{"id": "T1-1", "kind": "spawn_t1", "x": 2739, "z": 2121, "radius": 80, "team": 1}],
	    "battle_area": [[[1000, 1000], [3400, 1000], [3400, 3000], [1000, 3000]]],
	    "exclude_areas": [[[1200, 1200], [1300, 1200], [1300, 1300], [1200, 1300]]],
	    "airfields": [{"id": "t1_af", "team": 1, "x": 9831, "z": 2274, "yaw": -1.6, "length": 1670, "rank_tier": "low"}],
	    "helipads": [{"id": "t1_hp", "team": 1, "x": 6263, "z": 2171, "far": false}]
	  }
	}`
	webpBytes := []byte{'R', 'I', 'F', 'F', 0x1A, 0x00, 0x00, 0x00, 'W', 'E', 'B', 'P', 'V', 'P', '8', ' ', 0x0E, 0, 0, 0, 0, 0, 0, 0}
	if err := os.WriteFile(filepath.Join(catDir, "levels_catalog.json"), []byte(levelsJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(catDir, "missions_catalog.json"), []byte(missionsJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webpDir, "avg_poland_tankmap.webp"), webpBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webpDir, "avg_poland_map.webp"), webpBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	st, err := store.New(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	mgr, err := maps.New(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	srv := NewServer(st, mgr, dataDir, "")

	// 1. GET /api/maps/avg_poland/meta?mission_file=...
	rrMeta := httptest.NewRecorder()
	srv.ServeHTTP(rrMeta, httptest.NewRequest(http.MethodGet, "/api/maps/avg_poland/meta?mission_file=gamedata/missions/cta/tanks/poland/poland_dom.blk", nil))
	if rrMeta.Code != http.StatusOK {
		t.Fatalf("map meta status=%d body=%s", rrMeta.Code, rrMeta.Body.String())
	}
	var meta maps.MapAssetMeta
	if err := json.Unmarshal(rrMeta.Body.Bytes(), &meta); err != nil {
		t.Fatal(err)
	}
	if !meta.HasImage || !meta.HasAirImage || meta.Bounds.MapMax[0] != 4096 || len(meta.Airfields) != 1 || len(meta.Helipads) != 1 || len(meta.BattleAreas) != 1 {
		t.Fatalf("unexpected catalog map meta: %+v", meta)
	}

	// 2. GET /api/maps/avg_poland/image?kind=map and kind=tankmap
	for _, kind := range []string{"tankmap", "map"} {
		rrImg := httptest.NewRecorder()
		srv.ServeHTTP(rrImg, httptest.NewRequest(http.MethodGet, "/api/maps/avg_poland/image?kind="+kind, nil))
		if rrImg.Code != http.StatusOK || rrImg.Header().Get("Content-Type") != "image/webp" {
			t.Fatalf("kind=%s expected 200 image/webp, got %d %q", kind, rrImg.Code, rrImg.Header().Get("Content-Type"))
		}
	}

	// 3. GET /api/local-replays on missing folder -> HTTP 200 with friendly error
	missingDir := filepath.Join(t.TempDir(), "does_not_exist")
	rrMiss := httptest.NewRecorder()
	srv.ServeHTTP(rrMiss, httptest.NewRequest(http.MethodGet, "/api/local-replays?dir="+missingDir, nil))
	if rrMiss.Code != http.StatusOK {
		t.Fatalf("expected 200 on missing local replays dir, got %d", rrMiss.Code)
	}
	var missResp struct {
		Dir     string            `json:"dir"`
		Replays []LocalReplayItem `json:"replays"`
		Error   string            `json:"error"`
	}
	if err := json.Unmarshal(rrMiss.Body.Bytes(), &missResp); err != nil {
		t.Fatal(err)
	}
	if len(missResp.Replays) != 0 || missResp.Error == "" {
		t.Fatalf("expected empty replays + friendly error, got %+v", missResp)
	}

	// 4. GET /api/local-replays on populated folder
	replaysDir := t.TempDir()
	oldFile := filepath.Join(replaysDir, "#2026.12.15 10.00.00.wrpl")
	newFile := filepath.Join(replaysDir, "#2026.12.16 21.04.23.wrpl")
	if err := os.WriteFile(oldFile, makeSyntheticWRPL(0xaaaa, "levels/avg_poland.bin", 0, false), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(newFile, makeSyntheticWRPL(0xbbbb, "levels/avg_poland.bin", 0, false), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(replaysDir, "notes.txt"), []byte("ignore"), 0o644); err != nil {
		t.Fatal(err)
	}
	olderTime := time.Now().Add(-2 * time.Hour)
	_ = os.Chtimes(oldFile, olderTime, olderTime)

	rrList := httptest.NewRecorder()
	srv.ServeHTTP(rrList, httptest.NewRequest(http.MethodGet, "/api/local-replays?dir="+replaysDir, nil))
	if rrList.Code != http.StatusOK {
		t.Fatalf("local-replays status=%d body=%s", rrList.Code, rrList.Body.String())
	}
	var listResp struct {
		Dir     string            `json:"dir"`
		Replays []LocalReplayItem `json:"replays"`
	}
	if err := json.Unmarshal(rrList.Body.Bytes(), &listResp); err != nil {
		t.Fatal(err)
	}
	if len(listResp.Replays) != 2 {
		t.Fatalf("expected 2 wrpl files, got %d", len(listResp.Replays))
	}
	if listResp.Replays[0].SessionID != "000000000000bbbb" || listResp.Replays[0].LevelID != "avg_poland" || listResp.Replays[0].MissionMode != "dom" {
		t.Fatalf("expected newest replay first with parsed header, got %+v", listResp.Replays[0])
	}

	// 5. Save a server replay with SessionID 000000000000bbbb, then import local replay of the SAME match -> should save as _local!
	serverRec := &model.BattleRecord{
		SessionID:      "000000000000bbbb",
		Source:         "server_cdn",
		IsServerReplay: true,
		LevelID:        "avg_poland",
		MissionFile:    "gamedata/missions/cta/tanks/poland/poland_dom.blk",
		BattleType:     "realistic",
	}
	if err := st.Save(serverRec); err != nil {
		t.Fatal(err)
	}

	bodyBytes, _ := json.Marshal(map[string]string{"path": newFile})
	rrImp := httptest.NewRecorder()
	srv.ServeHTTP(rrImp, httptest.NewRequest(http.MethodPost, "/api/import/local", bytes.NewReader(bodyBytes)))
	if rrImp.Code != http.StatusOK {
		t.Fatalf("import local status=%d body=%s", rrImp.Code, rrImp.Body.String())
	}
	var impResp struct {
		Battle model.BattleMeta `json:"battle"`
	}
	if err := json.Unmarshal(rrImp.Body.Bytes(), &impResp); err != nil {
		t.Fatal(err)
	}
	if impResp.Battle.SessionID != "000000000000bbbb_local" || impResp.Battle.Source != "client_local" || impResp.Battle.IsServerReplay {
		t.Fatalf("expected side-by-side _local battle, got %+v", impResp.Battle)
	}

	// Verify GET /api/battles/{id} returns enriched geometry
	rrGet := httptest.NewRecorder()
	srv.ServeHTTP(rrGet, httptest.NewRequest(http.MethodGet, "/api/battles/000000000000bbbb_local", nil))
	if rrGet.Code != http.StatusOK {
		t.Fatalf("get local battle status=%d", rrGet.Code)
	}
	var loaded model.BattleRecord
	if err := json.Unmarshal(rrGet.Body.Bytes(), &loaded); err != nil {
		t.Fatal(err)
	}
	if loaded.Bounds.MapMax[0] != 4096 || loaded.AirBounds == nil || len(loaded.BattleAreas) != 1 || len(loaded.Airfields) != 1 || len(loaded.Helipads) != 1 {
		t.Fatalf("expected enriched local battle, got bounds=%+v air=%v ba=%d af=%d hp=%d", loaded.Bounds, loaded.AirBounds, len(loaded.BattleAreas), len(loaded.Airfields), len(loaded.Helipads))
	}

	// 6. POST /api/overlay returns catalog air_bounds, battle_areas, exclude_areas, airfields, helipads
	rrOv := httptest.NewRecorder()
	srv.ServeHTTP(rrOv, httptest.NewRequest(http.MethodPost, "/api/overlay", bytes.NewBufferString(`{"level_id":"avg_poland","heatmap_grid":16}`)))
	if rrOv.Code != http.StatusOK {
		t.Fatalf("overlay status=%d body=%s", rrOv.Code, rrOv.Body.String())
	}
	var ov OverlayResponse
	if err := json.Unmarshal(rrOv.Body.Bytes(), &ov); err != nil {
		t.Fatal(err)
	}
	if ov.Bounds.MapMax[0] != 4096 || ov.AirBounds == nil || len(ov.BattleAreas) != 1 || len(ov.ExcludeAreas) != 1 || len(ov.Airfields) != 1 || len(ov.Helipads) != 1 {
		t.Fatalf("expected catalog geometry in overlay response, got %+v", ov)
	}
}

func TestOverlayAnonymizedUIDResolutionAndStats(t *testing.T) {
	srv := newTestServer(t, "")

	b1 := &model.BattleRecord{
		SessionID:   "0000000000000001",
		Source:      "client_local",
		LevelID:     "avg_netherlands",
		BattleType:  "realistic",
		Result:      "win",
		AuthorUID:   "10000001",
		AuthorName:  "PlayerOne",
		StartTime:   1734400100,
		DurationSec: 600,
		Players: []model.PlayerSummary{
			{UID: "10000001", Name: "PlayerOne", RealName: "PlayerOne", Team: 1, Kills: 9, GroundKills: 8, AirKills: 1, Deaths: 1, Assists: 2, Captures: 1, Vehicles: []string{"ussr_t_80u"}},
			{UID: "99999", Name: "EnemyA", Team: 2, Kills: 1, Deaths: 1},
		},
		Tracks: map[string][]model.TrackPoint{
			"10000001": {
				{T: 10, X: 1000, Z: 1000, Alive: true},
				{T: 120, X: 1500, Z: 1500, Alive: true},
			},
		},
		Events: []model.BattleEvent{
			{T: 110, Type: "kill", ActorUID: "10000001", ActorName: "PlayerOne", TargetUID: "99999", Target: "EnemyA", X: 1500, Z: 1500, Weapon: "125mm_3bm60"},
		},
	}
	b2 := &model.BattleRecord{
		SessionID:   "0000000000000002",
		Source:      "server_cdn",
		LevelID:     "avg_netherlands",
		BattleType:  "realistic",
		StartTime:   1734400200,
		DurationSec: 450,
		Players: []model.PlayerSummary{
			// Anonymized nickname, no RealName/AuthorName on this server replay!
			{UID: "10000001", Name: "Witold3848", Team: 2, Kills: 5, GroundKills: 5, Deaths: 2, Captures: 2, Vehicles: []string{"us_hstv_l"}},
			{UID: "88888", Name: "EnemyB", Team: 1, Kills: 2, Deaths: 1},
		},
		Tracks: map[string][]model.TrackPoint{
			"10000001": {
				{T: 15, X: 2000, Z: 2000, Alive: true},
				{T: 200, X: 1800, Z: 1700, Alive: true},
			},
		},
		Events: []model.BattleEvent{
			{T: 180, Type: "kill", ActorUID: "88888", ActorName: "EnemyB", TargetUID: "10000001", Target: "Witold3848", X: 1800, Z: 1700},
		},
	}
	if err := srv.Store.Save(b1); err != nil {
		t.Fatal(err)
	}
	if err := srv.Store.Save(b2); err != nil {
		t.Fatal(err)
	}

	rr := httptest.NewRecorder()
	srv.ServeHTTP(rr, httptest.NewRequest(http.MethodPost, "/api/overlay", bytes.NewBufferString(`{
		"level_id": "avg_netherlands",
		"player_name": "PlayerOne",
		"heatmap_grid": 16
	}`)))
	if rr.Code != http.StatusOK {
		t.Fatalf("overlay status=%d body=%s", rr.Code, rr.Body.String())
	}
	var ov OverlayResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &ov); err != nil {
		t.Fatal(err)
	}
	if ov.ResolvedPlayerUID != "10000001" {
		t.Fatalf("expected resolved_player_uid=10000001, got %q", ov.ResolvedPlayerUID)
	}
	if len(ov.PlayerTracks) != 2 {
		t.Fatalf("expected 2 tracks (including anonymized battle), got %d", len(ov.PlayerTracks))
	}
	if ov.MaxDurationSec != 600 {
		t.Fatalf("expected max_duration_sec=600, got %v", ov.MaxDurationSec)
	}
	totalKills := ov.PlayerTracks[0].Kills + ov.PlayerTracks[1].Kills
	if totalKills != 14 {
		t.Fatalf("expected total kills 14 (9+5), got %d", totalKills)
	}
	actorEvs, victimEvs := 0, 0
	for _, ev := range ov.Events {
		if ev.IsTargetActor {
			actorEvs++
		}
		if ev.IsTargetVictim {
			victimEvs++
		}
	}
	if actorEvs != 1 || victimEvs != 1 {
		t.Fatalf("expected 1 target actor event and 1 target victim event, got actor=%d victim=%d", actorEvs, victimEvs)
	}
}

func TestBackfillEventActorPositionsAndOverlaySerialization(t *testing.T) {
	srv := newTestServer(t, "")

	rec := &model.BattleRecord{
		SessionID:   "000000000000beef",
		Source:      "server_cdn",
		LevelID:     "avg_poland",
		BattleType:  "realistic",
		StartTime:   1734400500,
		DurationSec: 300,
		Players: []model.PlayerSummary{
			{UID: "u1", Name: "Tanker", Team: 1, VehicleClass: "medium_tank"},
			{UID: "u2", Name: "Pilot", Team: 1, VehicleClass: "attacker"},
			{UID: "u3", Name: "Enemy1", Team: 2, VehicleClass: "medium_tank"},
		},
		Tracks: map[string][]model.TrackPoint{
			"u1": {
				{T: 45, X: 100, Y: 10, Z: 100, Alive: true, VehicleIdx: 0, VehicleClass: "medium_tank"},
				{T: 55, X: 300, Y: 20, Z: 300, Alive: true, VehicleIdx: 0, VehicleClass: "medium_tank"},
			},
			"u2": {
				{T: 95, X: 1000, Y: 800, Z: 1000, Alive: true, VehicleIdx: 0, VehicleClass: "attacker"},
				{T: 105, X: 2000, Y: 600, Z: 2000, Alive: true, VehicleIdx: 0, VehicleClass: "attacker"},
			},
		},
		Events: []model.BattleEvent{
			// Legacy ground kill missing actor pos (should backfill at t=50 -> 200, 15, 200)
			{T: 50, Type: "kill", ActorUID: "u1", ActorName: "Tanker", TargetUID: "u3", Target: "Enemy1", X: 800, Z: 800, Weapon: "125mm_3bm60"},
			// Already-populated air release kill (must preserve launch_t=95 and actor_x=1250!)
			{T: 105, Type: "kill", ActorUID: "u2", ActorName: "Pilot", TargetUID: "u3", Target: "Enemy1", X: 2100, Y: 12, Z: 2100, ActorX: 1250, ActorY: 750, ActorZ: 1250, HasActorPos: true, LaunchT: 95, IsAirWeapon: true, Weapon: "kab_500kr"},
			// Legacy air kill missing actor pos (should backfill at t=100 -> 1500, 700, 1500, is_air_weapon=true)
			{T: 100, Type: "kill", ActorUID: "u2", ActorName: "Pilot", TargetUID: "u3", Target: "Enemy1", X: 2200, Z: 2200, Weapon: "fab_500"},
			// Zero-length fallback kill (<=5m from victim) -> must stay has_actor_pos=false
			{T: 50, Type: "kill", ActorUID: "u1", ActorName: "Tanker", TargetUID: "", Target: "Unknown", X: 201, Z: 201, Weapon: "125mm_3bm60"},
			// Suicide -> must stay has_actor_pos=false
			{T: 50, Type: "kill", ActorUID: "u1", ActorName: "Tanker", TargetUID: "u1", Target: "Tanker", X: 800, Z: 800},
		},
	}
	if err := srv.Store.Save(rec); err != nil {
		t.Fatal(err)
	}

	// Verify GET /api/battles/{session_id} backfills legacy events
	rrGet := httptest.NewRecorder()
	srv.ServeHTTP(rrGet, httptest.NewRequest(http.MethodGet, "/api/battles/000000000000beef", nil))
	if rrGet.Code != http.StatusOK {
		t.Fatalf("get battle status=%d body=%s", rrGet.Code, rrGet.Body.String())
	}
	var got model.BattleRecord
	if err := json.Unmarshal(rrGet.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Events) != 5 {
		t.Fatalf("expected 5 events, got %d", len(got.Events))
	}
	if !got.Events[0].HasActorPos || got.Events[0].ActorX != 200 || got.Events[0].ActorY != 15 || got.Events[0].ActorZ != 200 || got.Events[0].LaunchT != 50 || got.Events[0].IsAirWeapon {
		t.Fatalf("unexpected backfilled ground event: %+v", got.Events[0])
	}
	if !got.Events[1].HasActorPos || got.Events[1].ActorX != 1250 || got.Events[1].LaunchT != 95 || !got.Events[1].IsAirWeapon {
		t.Fatalf("existing air release event was altered: %+v", got.Events[1])
	}
	if !got.Events[2].HasActorPos || got.Events[2].ActorX != 1500 || got.Events[2].ActorY != 700 || got.Events[2].ActorZ != 1500 || !got.Events[2].IsAirWeapon {
		t.Fatalf("unexpected backfilled air event: %+v", got.Events[2])
	}
	if got.Events[3].HasActorPos || got.Events[4].HasActorPos {
		t.Fatalf("expected fallback/suicide events to keep has_actor_pos=false: ev3=%+v ev4=%+v", got.Events[3], got.Events[4])
	}

	// Verify POST /api/overlay propagates all shot/launch fields
	rrOv := httptest.NewRecorder()
	srv.ServeHTTP(rrOv, httptest.NewRequest(http.MethodPost, "/api/overlay", bytes.NewBufferString(`{"level_id":"avg_poland","heatmap_grid":16}`)))
	if rrOv.Code != http.StatusOK {
		t.Fatalf("overlay status=%d body=%s", rrOv.Code, rrOv.Body.String())
	}
	var ov OverlayResponse
	if err := json.Unmarshal(rrOv.Body.Bytes(), &ov); err != nil {
		t.Fatal(err)
	}
	if len(ov.Events) != 5 {
		t.Fatalf("expected 5 overlay events, got %d", len(ov.Events))
	}
	var foundPrecomputed bool
	for _, ev := range ov.Events {
		if ev.LaunchT == 95 && ev.HasActorPos && ev.ActorX == 1250 && ev.ActorY == 750 && ev.Y == 12 && ev.IsAirWeapon {
			foundPrecomputed = true
		}
	}
	if !foundPrecomputed {
		t.Fatalf("expected precomputed air launch fields in OverlayEvent, got %+v", ov.Events)
	}
}

func TestOverlayMissionModeVehicleFiltersAndProjectiles(t *testing.T) {
	srv := newTestServer(t, "")

	b1 := &model.BattleRecord{
		SessionID:   "0000filter000001",
		LevelID:     "avg_poland",
		MissionFile: "gamedata/missions/cta/tanks/poland/poland_dom.blk",
		MissionMode: "dom",
		BattleType:  "realistic",
		StartTime:   1734400100,
		DurationSec: 300,
		Players: []model.PlayerSummary{
			{UID: "u_t", Name: "MaskedPilot", RealName: "RealPilot", Team: 1, Vehicles: []string{"ussr_t_80bvm", "ussr_su_25sm3"}},
			{UID: "u_e", Name: "EnemyTank", Team: 2, Vehicles: []string{"germ_leopard_2a7v"}},
		},
		Tracks: map[string][]model.TrackPoint{
			"u_t": {{T: 10, X: 1000, Y: 10, Z: 1000, Alive: true}},
		},
		Events: []model.BattleEvent{
			{T: 228.5, Type: "kill", ActorUID: "u_t", ActorName: "MaskedPilot", TargetUID: "u_e", Target: "EnemyTank", X: 2050, Y: 12, Z: 2050, ProjectileID: "p_1_0005f1", Weapon: "kh_38mt"},
		},
		Projectiles: []model.ProjectileTrack{
			{
				ID:        "p_1_0005f1",
				Kind:      "missile",
				OwnerUID:  "u_t",
				OwnerName: "MaskedPilot",
				Team:      1,
				Weapon:    "kh_38mt",
				LaunchT:   220.0,
				EndT:      228.5,
				Points: []model.ProjectilePoint{
					{T: 220.0, X: 500, Y: 1200, Z: 500},
					{T: 228.5, X: 2050, Y: 12, Z: 2050},
				},
			},
			{
				ID:        "p_2_000111",
				Kind:      "sam_atgm",
				OwnerUID:  "u_e",
				OwnerName: "EnemyTank",
				Team:      2,
				LaunchT:   10.0,
				EndT:      12.0,
				Points: []model.ProjectilePoint{
					{T: 10.0, X: 2100, Y: 12, Z: 2100},
					{T: 12.0, X: 1800, Y: 50, Z: 1800},
				},
			},
		},
	}
	// Legacy record with empty MissionMode -> inferred from MissionFile ("conq")
	b2 := &model.BattleRecord{
		SessionID:   "0000filter000002",
		LevelID:     "avg_poland",
		MissionFile: "gamedata/missions/cta/tanks/poland/poland_conq1.blk",
		BattleType:  "realistic",
		StartTime:   1734400200,
		DurationSec: 300,
		Players: []model.PlayerSummary{
			{UID: "u_t", Name: "RealPilot", Team: 1, Vehicles: []string{"ussr_t_80bvm"}},
		},
		Tracks: map[string][]model.TrackPoint{
			"u_t": {{T: 10, X: 1200, Y: 10, Z: 1200, Alive: true}},
		},
	}
	b3 := &model.BattleRecord{
		SessionID:   "0000filter000003",
		LevelID:     "avg_poland",
		MissionFile: "gamedata/missions/cta/tanks/poland/poland_bttl.blk",
		MissionMode: "bttl",
		BattleType:  "realistic",
		StartTime:   1734400300,
		DurationSec: 300,
		Players: []model.PlayerSummary{
			{UID: "u_t", Name: "RealPilot", Team: 2, Vehicles: []string{"ussr_pantsir_s1"}},
		},
		Tracks: map[string][]model.TrackPoint{
			"u_t": {{T: 10, X: 1400, Y: 10, Z: 1400, Alive: true}},
		},
	}
	for _, r := range []*model.BattleRecord{b1, b2, b3} {
		if err := srv.Store.Save(r); err != nil {
			t.Fatal(err)
		}
	}

	// 1. Filter by mission_mode=conq & vehicles=["ussr_t_80bvm"] with t_min=200 -> still returns all available modes & vehicles
	reqBody := `{
		"level_id": "avg_poland",
		"player_name": "RealPilot",
		"mission_mode": "conq",
		"vehicles": ["USSR_T_80BVM"],
		"t_min": 0,
		"t_max": 300
	}`
	rr := httptest.NewRecorder()
	srv.ServeHTTP(rr, httptest.NewRequest(http.MethodPost, "/api/overlay", bytes.NewBufferString(reqBody)))
	if rr.Code != http.StatusOK {
		t.Fatalf("overlay filter status=%d body=%s", rr.Code, rr.Body.String())
	}
	var ov OverlayResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &ov); err != nil {
		t.Fatal(err)
	}
	if ov.BattleCount != 1 || len(ov.PlayerTracks) != 1 || ov.PlayerTracks[0].SessionID != "0000filter000002" {
		t.Fatalf("expected only conq battle 0000filter000002, got count=%d tracks=%+v", ov.BattleCount, ov.PlayerTracks)
	}
	// AvailableMissionModes collected before MissionMode/Vehicles filters
	if len(ov.AvailableMissionModes) != 3 || ov.AvailableMissionModes[0] != "dom" || ov.AvailableMissionModes[1] != "conq" || ov.AvailableMissionModes[2] != "bttl" {
		t.Fatalf("unexpected AvailableMissionModes: %+v", ov.AvailableMissionModes)
	}
	// AvailableVehicles sorted by frequency descending: ussr_t_80bvm (2), then pantsir/su25 (1 each, alpha)
	if len(ov.AvailableVehicles) != 3 || ov.AvailableVehicles[0] != "ussr_t_80bvm" || ov.AvailableVehicles[1] != "ussr_pantsir_s1" || ov.AvailableVehicles[2] != "ussr_su_25sm3" {
		t.Fatalf("unexpected AvailableVehicles: %+v", ov.AvailableVehicles)
	}

	// 2. Filter by vehicles=["ussr_su_25sm3"] and t_min=200 -> matches b1, returns only overlapping projectile p_1_0005f1 with IsTargetOwner=true and RealName
	reqBody2 := `{
		"level_id": "avg_poland",
		"player_name": "RealPilot",
		"vehicles": ["ussr_su_25sm3"],
		"t_min": 200,
		"t_max": 250
	}`
	rr2 := httptest.NewRecorder()
	srv.ServeHTTP(rr2, httptest.NewRequest(http.MethodPost, "/api/overlay", bytes.NewBufferString(reqBody2)))
	if rr2.Code != http.StatusOK {
		t.Fatalf("overlay vehicle/projectile status=%d body=%s", rr2.Code, rr2.Body.String())
	}
	var ov2 OverlayResponse
	if err := json.Unmarshal(rr2.Body.Bytes(), &ov2); err != nil {
		t.Fatal(err)
	}
	if ov2.BattleCount != 1 || len(ov2.Events) != 1 || ov2.Events[0].ProjectileID != "p_1_0005f1" {
		t.Fatalf("unexpected filtered overlay response: count=%d events=%+v", ov2.BattleCount, ov2.Events)
	}
	if len(ov2.Projectiles) != 1 {
		t.Fatalf("expected 1 overlapping projectile in [200, 250], got %d: %+v", len(ov2.Projectiles), ov2.Projectiles)
	}
	proj := ov2.Projectiles[0]
	if proj.ID != "p_1_0005f1" || !proj.IsTargetOwner || proj.OwnerName != "RealPilot" || len(proj.Points) != 2 {
		t.Fatalf("unexpected OverlayProjectileTrack: %+v", proj)
	}
}
