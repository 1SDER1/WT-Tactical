package api

import (
	"archive/zip"
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl"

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
	srv := NewServer(st, mgr, dataDir, staticDir)
	srv.LocalReplaysDir = filepath.Join(dataDir, "raw")
	return srv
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
	if resp["status"] != "ok" || resp["version"] != "0.1.0" || resp["parser_engine"] != parser.CurrentParserEngine {
		t.Fatalf("unexpected health response: %+v", resp)
	}
}

func makeAPITestBattles(targetPlayer string) []*model.BattleRecord {
	polandBounds := model.MapBounds{
		MapMin:    [2]float64{0, 0},
		MapMax:    [2]float64{4096, 4096},
		GridSteps: [2]float64{410, 410},
	}
	domZones := []model.MapZone{
		{ID: "A", Kind: "capture", X: 2030, Z: 2272, Radius: 36, Team: 0},
		{ID: "B", Kind: "capture", X: 2046, Z: 1771, Radius: 36, Team: 0},
		{ID: "C", Kind: "capture", X: 2225, Z: 1373, Radius: 36, Team: 0},
		{ID: "T1-1", Kind: "spawn_t1", X: 2739, Z: 2121, Radius: 80, Team: 1},
		{ID: "T1-2", Kind: "spawn_t1", X: 3254, Z: 1587, Radius: 80, Team: 1},
		{ID: "T2-1", Kind: "spawn_t2", X: 1323, Z: 2082, Radius: 80, Team: 2},
		{ID: "T2-2", Kind: "spawn_t2", X: 1142, Z: 1462, Radius: 80, Team: 2},
	}
	conqZones := []model.MapZone{
		{ID: "A", Kind: "capture", X: 2030, Z: 2272, Radius: 42, Team: 0},
		{ID: "T1-1", Kind: "spawn_t1", X: 2731, Z: 2120, Radius: 80, Team: 1},
		{ID: "T2-1", Kind: "spawn_t2", X: 1329, Z: 2082, Radius: 80, Team: 2},
	}

	makePoland := func(sid string, targetTeam int, missionFile, missionMode string, startTime int64, zones []model.MapZone, targetPts []model.TrackPoint, allyPts []model.TrackPoint, enemyPts []model.TrackPoint) *model.BattleRecord {
		enemyTeam := 2
		if targetTeam == 2 {
			enemyTeam = 1
		}
		return &model.BattleRecord{
			SessionID:      sid,
			Source:         "server_cdn",
			IsServerReplay: true,
			LevelID:        "avg_poland",
			MissionFile:    missionFile,
			MissionMode:    missionMode,
			BattleType:     "realistic",
			StartTime:      startTime,
			DurationSec:    460,
			Bounds:         polandBounds,
			Zones:          zones,
			ZoneStates: []model.ZoneStateChange{
				{T: 0, ZoneID: "A", Team: 0, Progress: 0},
				{T: 195, ZoneID: "A", Team: targetTeam, Progress: 100},
			},
			Players: []model.PlayerSummary{
				{UID: "u_target", Name: targetPlayer, Team: targetTeam, VehicleClass: "medium_tank", Vehicles: []string{"ussr_t_80u"}},
				{UID: "u_ally_1", Name: "Sokol_RU", Team: targetTeam, VehicleClass: "light_tank", Vehicles: []string{"ussr_bmp_2m"}},
				{UID: "u_ally_2", Name: "PanzerV", Team: targetTeam, VehicleClass: "heavy_tank", Vehicles: []string{"ussr_is_4m"}},
				{UID: "u_ally_3", Name: "Kestrel99", Team: targetTeam, VehicleClass: "spg", Vehicles: []string{"ussr_2s3m"}},
				{UID: "u_ally_4", Name: "BorschtTank", Team: targetTeam, VehicleClass: "spaa", Vehicles: []string{"ussr_zprk_2s6"}},
				{UID: "u_ally_5", Name: "GhostFlank", Team: targetTeam, VehicleClass: "helicopter", Vehicles: []string{"ussr_ka_52"}},
				{UID: "u_enemy_1", Name: "TigerAce88", Team: enemyTeam, VehicleClass: "medium_tank", Vehicles: []string{"germ_leopard_2a7v"}},
				{UID: "u_enemy_2", Name: "DesertFox", Team: enemyTeam, VehicleClass: "heavy_tank", Vehicles: []string{"germ_pzkpfw_vi_ausf_b_tiger_iih"}},
				{UID: "u_enemy_3", Name: "IronViper", Team: enemyTeam, VehicleClass: "spg", Vehicles: []string{"germ_pzh_2000"}},
				{UID: "u_enemy_4", Name: "RedBaron", Team: enemyTeam, VehicleClass: "fighter", Vehicles: []string{"us_f_16c_block_50"}},
				{UID: "u_enemy_5", Name: "ShadowSniper", Team: enemyTeam, VehicleClass: "spaa", Vehicles: []string{"germ_flakpz_1a2_gepard"}},
				{UID: "u_enemy_6", Name: "NordicWolf", Team: enemyTeam, VehicleClass: "light_tank", Vehicles: []string{"sw_cv_90120"}},
			},
			Tracks: map[string][]model.TrackPoint{
				"u_target":  targetPts,
				"u_ally_1":  allyPts,
				"u_enemy_1": enemyPts,
			},
			Events: []model.BattleEvent{
				{T: 195, Type: "capture", ActorUID: "u_target", ActorName: targetPlayer, X: 2030, Z: 2272, Text: "Captured A"},
				{T: 255, Type: "kill", ActorUID: "u_target", ActorName: targetPlayer, TargetUID: "u_enemy_1", Target: "TigerAce88", X: 1890, Z: 2310, Weapon: "125mm_3bm46"},
			},
		}
	}

	b1 := makePoland(
		"0000test00000001",
		1,
		"gamedata/missions/cta/tanks/poland/poland_dom.blk",
		"dom",
		1734300000,
		domZones,
		[]model.TrackPoint{
			{T: 0, X: 2739, Y: 12, Z: 2121, Alive: true, VehicleClass: "medium_tank"},
			{T: 195, X: 2030, Y: 12, Z: 2272, Alive: true, VehicleClass: "medium_tank"},
			{T: 340, X: 1660, Y: 12, Z: 2260, Alive: true, VehicleClass: "medium_tank"},
		},
		[]model.TrackPoint{
			{T: 0, X: 2720, Y: 12, Z: 2150, Alive: true, VehicleClass: "light_tank"},
			{T: 230, X: 1980, Y: 12, Z: 2240, Alive: true, VehicleClass: "light_tank"},
		},
		[]model.TrackPoint{
			{T: 0, X: 1330, Y: 12, Z: 2090, Alive: true, VehicleClass: "medium_tank"},
			{T: 240, X: 1980, Y: 12, Z: 2260, Alive: true, VehicleClass: "medium_tank"},
		},
	)
	b2 := makePoland(
		"0000test00000002",
		1,
		"gamedata/missions/cta/tanks/poland/poland_dom.blk",
		"dom",
		1734310800,
		domZones,
		[]model.TrackPoint{
			{T: 0, X: 3254, Y: 12, Z: 1587, Alive: true, VehicleClass: "medium_tank"},
			{T: 210, X: 2046, Y: 12, Z: 1771, Alive: true, VehicleClass: "medium_tank"},
		},
		[]model.TrackPoint{
			{T: 0, X: 2720, Y: 12, Z: 2150, Alive: true, VehicleClass: "light_tank"},
		},
		[]model.TrackPoint{
			{T: 0, X: 1330, Y: 12, Z: 2090, Alive: true, VehicleClass: "medium_tank"},
		},
	)
	b3 := makePoland(
		"0000test00000003",
		2,
		"gamedata/missions/cta/tanks/poland/poland_conq1.blk",
		"conq",
		1734321600,
		conqZones,
		[]model.TrackPoint{
			{T: 0, X: 1323, Y: 12, Z: 2082, Alive: true, VehicleClass: "medium_tank"},
			{T: 220, X: 2030, Y: 12, Z: 2272, Alive: true, VehicleClass: "medium_tank"},
		},
		[]model.TrackPoint{
			{T: 0, X: 1376, Y: 12, Z: 2150, Alive: true, VehicleClass: "light_tank"},
		},
		[]model.TrackPoint{
			{T: 0, X: 2766, Y: 12, Z: 2090, Alive: true, VehicleClass: "medium_tank"},
		},
	)
	b4 := &model.BattleRecord{
		SessionID:      "0000test00000004",
		Source:         "server_cdn",
		IsServerReplay: true,
		LevelID:        "avg_normandy",
		MissionFile:    "gamedata/missions/cta/tanks/normandy/normandy_dom.blk",
		MissionMode:    "dom",
		BattleType:     "realistic",
		StartTime:      1734332400,
		DurationSec:    420,
		Bounds:         polandBounds,
		Players: []model.PlayerSummary{
			{UID: "u_target", Name: targetPlayer, Team: 1, VehicleClass: "medium_tank", Vehicles: []string{"ussr_t_80u"}},
		},
		Tracks: map[string][]model.TrackPoint{
			"u_target": {
				{T: 0, X: 2902, Y: 12, Z: 3401, Alive: true, VehicleClass: "medium_tank"},
			},
		},
	}
	return []*model.BattleRecord{b1, b2, b3, b4}
}

func TestBattlesCRUDAndOverlay(t *testing.T) {
	srv := newTestServer(t, "")

	for _, rec := range makeAPITestBattles("CommanderX") {
		if err := srv.Store.Save(rec); err != nil {
			t.Fatalf("save test battle %s: %v", rec.SessionID, err)
		}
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
	reqGet := httptest.NewRequest(http.MethodGet, "/api/battles/0000test00000001", nil)
	rrGet := httptest.NewRecorder()
	srv.ServeHTTP(rrGet, reqGet)
	if rrGet.Code != http.StatusOK {
		t.Fatalf("get battle status=%d", rrGet.Code)
	}
	var rec model.BattleRecord
	_ = json.Unmarshal(rrGet.Body.Bytes(), &rec)
	if rec.SessionID != "0000test00000001" || len(rec.Players) != 12 {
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
			t.Fatalf("expected test player with vehicle_class=%q, saw=%v", want, seenClasses)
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
	if ov.BattleCount != 2 {
		t.Fatalf("expected 2 poland_dom battles in overlay (strict variant separation), got %d", ov.BattleCount)
	}
	if ov.ActiveMissionVariant != "poland_dom" || len(ov.AvailableMissionVariants) != 2 {
		t.Fatalf("unexpected variant selection: active=%q avail=%+v", ov.ActiveMissionVariant, ov.AvailableMissionVariants)
	}
	if len(ov.PlayerTracks) != 2 {
		t.Fatalf("expected 2 target player tracks, got %d", len(ov.PlayerTracks))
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

	// Verify North/+Z orientation: battle 1 target route traverses NW quadrant (X < 2048, Z > 2048 -> row < grid/2, col < grid/2)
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

	// Battle 3 is poland_conq1, so requesting it explicitly returns 1 battle.
	reqOvConq := httptest.NewRequest(http.MethodPost, "/api/overlay", bytes.NewBufferString(`{"level_id":"avg_poland","player_name":"CommanderX","mission_variant":"poland_conq1","t_min":0,"t_max":500,"heatmap_grid":16}`))
	rrOvConq := httptest.NewRecorder()
	srv.ServeHTTP(rrOvConq, reqOvConq)
	var ovConq OverlayResponse
	_ = json.Unmarshal(rrOvConq.Body.Bytes(), &ovConq)
	if ovConq.BattleCount != 1 || ovConq.ActiveMissionVariant != "poland_conq1" {
		t.Fatalf("expected 1 poland_conq1 battle, got count=%d active=%q", ovConq.BattleCount, ovConq.ActiveMissionVariant)
	}

	// DELETE /api/battles/{session_id}
	reqDel := httptest.NewRequest(http.MethodDelete, "/api/battles/0000test00000004", nil)
	rrDel := httptest.NewRecorder()
	srv.ServeHTTP(rrDel, reqDel)
	if rrDel.Code != http.StatusOK {
		t.Fatalf("delete battle status=%d", rrDel.Code)
	}
	reqGet404 := httptest.NewRequest(http.MethodGet, "/api/battles/0000test00000004", nil)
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

	// Image 404 when no map exists
	rr404 := httptest.NewRecorder()
	srv.ServeHTTP(rr404, httptest.NewRequest(http.MethodGet, "/api/maps/avg_poland/image", nil))
	if rr404.Code != http.StatusNotFound {
		t.Fatalf("expected 404 when map image missing, got %d", rr404.Code)
	}

	// GET /api/maps -> 200 empty list before catalogs exist
	rrMaps := httptest.NewRecorder()
	srv.ServeHTTP(rrMaps, httptest.NewRequest(http.MethodGet, "/api/maps", nil))
	if rrMaps.Code != http.StatusOK {
		t.Fatalf("expected 200 for /api/maps, got %d", rrMaps.Code)
	}
	var mapsResp struct {
		Maps []maps.MapAssetMeta `json:"maps"`
	}
	if err := json.Unmarshal(rrMaps.Body.Bytes(), &mapsResp); err != nil {
		t.Fatal(err)
	}
	if len(mapsResp.Maps) != 0 {
		t.Fatalf("expected empty maps list, got %+v", mapsResp.Maps)
	}

	// Removed endpoints must return 404
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodPost, "/api/import/demo"},
		{http.MethodGet, "/api/maps/game-status"},
		{http.MethodGet, "/api/maps/cdk-status"},
		{http.MethodPost, "/api/maps/harvest"},
		{http.MethodPost, "/api/maps/avg_poland/upload"},
		{http.MethodPost, "/api/maps/avg_poland/extract-hm2"},
		{http.MethodGet, "/api/maps/avg_poland/game-mesh"},
	} {
		rr := httptest.NewRecorder()
		srv.ServeHTTP(rr, httptest.NewRequest(tc.method, tc.path, nil))
		if rr.Code != http.StatusNotFound {
			t.Fatalf("expected 404 for removed route %s %s, got %d", tc.method, tc.path, rr.Code)
		}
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

func makeSyntheticWRPLV2(t *testing.T, sessionID uint64, level string) []byte {
	t.Helper()
	var hdr wrpl.WRPLHeader
	copy(hdr.Magic[:], []byte{0xe5, 0xac, 0x00, 0x10})
	hdr.Version = 2400010
	copy(hdr.Raw_Level[:], level)
	copy(hdr.Raw_LevelSettings[:], "gamedata/missions/cta/tanks/poland/poland_dom.blk")
	copy(hdr.Raw_BattleType[:], "domination")
	hdr.Difficulty = 1
	hdr.SessionID = sessionID
	hdr.StartTime = 1734400000
	hdr.TimeLimit = 900

	var hdrBuf bytes.Buffer
	if err := binary.Write(&hdrBuf, binary.LittleEndian, &hdr); err != nil {
		t.Fatalf("encode WRPL v2 header: %v", err)
	}
	// Real WT .wrpl headers pad WRPLHeader (1226 bytes) to 1234 bytes (0x4D2) before m_set/payload.
	if pad := 1234 - hdrBuf.Len(); pad > 0 {
		hdrBuf.Write(make([]byte, pad))
	}
	var zb bytes.Buffer
	zw := zlib.NewWriter(&zb)
	_, _ = zw.Write([]byte{})
	_ = zw.Close()
	return append(hdrBuf.Bytes(), zb.Bytes()...)
}

func sumInts(vals []int) int {
	total := 0
	for _, v := range vals {
		total += v
	}
	return total
}

func TestOverlayCombatHeatmaps(t *testing.T) {
	srv := newTestServer(t, "")

	rec := &model.BattleRecord{
		SessionID:   "0000heat00000001",
		Source:      "server_cdn",
		LevelID:     "avg_poland",
		BattleType:  "realistic",
		StartTime:   1734400000,
		DurationSec: 500,
		Bounds: model.MapBounds{
			MapMin: [2]float64{0, 0},
			MapMax: [2]float64{4096, 4096},
		},
		Players: []model.PlayerSummary{
			{UID: "u1", Name: "Hero", Team: 1},
			{UID: "u2", Name: "EnemyA", Team: 2},
			{UID: "u3", Name: "AllyB", Team: 1},
		},
		Tracks: map[string][]model.TrackPoint{
			"u1": {{T: 10, X: 500, Z: 3500, Alive: true}},
		},
		Events: []model.BattleEvent{
			// Target kill 1 at (500, 3500) -> u=500/4096 (col 1), v=596/4096 (row 2)
			{T: 50, Type: "kill", ActorUID: "u1", ActorName: "Hero", TargetUID: "u2", Target: "EnemyA", X: 500, Z: 3500, ActorX: 1000, ActorZ: 2000, HasActorPos: true},
			// Target kill 2 in same cell (510, 3490) -> col 1, row 2
			{T: 60, Type: "kill", ActorUID: "u1", ActorName: "Hero", TargetUID: "u2", Target: "EnemyA", X: 510, Z: 3490},
			// Target death at (1200, 2500) -> col 4, row 6; killer at (3000, 1000) -> col 11, row 12
			{T: 70, Type: "kill", ActorUID: "u2", ActorName: "EnemyA", TargetUID: "u1", Target: "Hero", X: 1200, Z: 2500, ActorX: 3000, ActorZ: 1000, HasActorPos: true},
			// Target death event in same cell (1205, 2505) -> col 4, row 6
			{T: 80, Type: "death", TargetUID: "u1", Target: "Hero", X: 1205, Z: 2505},
			// Unrelated ally kill at (2200, 2200) -> col 8, row 7; actor at (2100, 2100) -> col 8, row 7
			{T: 90, Type: "kill", ActorUID: "u3", ActorName: "AllyB", TargetUID: "u2", Target: "EnemyA", X: 2200, Z: 2200, ActorX: 2100, ActorZ: 2100, HasActorPos: true},
			// Zero coordinates -> must be ignored
			{T: 100, Type: "kill", ActorUID: "u2", ActorName: "EnemyA", TargetUID: "u1", Target: "Hero", X: 0, Z: 0, ActorX: 0, ActorZ: 0, HasActorPos: true},
			// Out-of-bounds and edge (u >= 1) -> must be ignored
			{T: 110, Type: "kill", ActorUID: "u2", ActorName: "EnemyA", TargetUID: "u1", Target: "Hero", X: 4096, Z: 2000, ActorX: -100, ActorZ: 2000, HasActorPos: true},
			// Outside [t_min, t_max] window -> must be ignored
			{T: 400, Type: "kill", ActorUID: "u1", ActorName: "Hero", TargetUID: "u2", Target: "EnemyA", X: 2000, Z: 2000},
		},
	}
	if err := srv.Store.Save(rec); err != nil {
		t.Fatal(err)
	}

	// 1. Target-filtered combat heatmaps
	rr1 := httptest.NewRecorder()
	srv.ServeHTTP(rr1, httptest.NewRequest(http.MethodPost, "/api/overlay", bytes.NewBufferString(`{
		"level_id": "avg_poland",
		"player_name": "Hero",
		"t_min": 0,
		"t_max": 200,
		"heatmap_grid": 16
	}`)))
	if rr1.Code != http.StatusOK {
		t.Fatalf("overlay status=%d body=%s", rr1.Code, rr1.Body.String())
	}
	var ov1 OverlayResponse
	if err := json.Unmarshal(rr1.Body.Bytes(), &ov1); err != nil {
		t.Fatal(err)
	}
	hm1 := ov1.Heatmap
	if len(hm1.Kills) != 256 || len(hm1.Deaths) != 256 || len(hm1.Killers) != 256 {
		t.Fatalf("unexpected combat heatmap sizes: kills=%d deaths=%d killers=%d", len(hm1.Kills), len(hm1.Deaths), len(hm1.Killers))
	}
	if hm1.MaxKills != 2 || hm1.Kills[2*16+1] != 2 || sumInts(hm1.Kills) != 2 {
		t.Fatalf("unexpected kills heatmap: max=%d cell=%d sum=%d", hm1.MaxKills, hm1.Kills[2*16+1], sumInts(hm1.Kills))
	}
	if hm1.MaxDeaths != 2 || hm1.Deaths[6*16+4] != 2 || sumInts(hm1.Deaths) != 2 {
		t.Fatalf("unexpected deaths heatmap: max=%d cell=%d sum=%d", hm1.MaxDeaths, hm1.Deaths[6*16+4], sumInts(hm1.Deaths))
	}
	if hm1.MaxKillers != 1 || hm1.Killers[12*16+11] != 1 || sumInts(hm1.Killers) != 1 {
		t.Fatalf("unexpected killers heatmap: max=%d cell=%d sum=%d", hm1.MaxKillers, hm1.Killers[12*16+11], sumInts(hm1.Killers))
	}

	// 2. Unfiltered (no target player) aggregates all in-bounds, in-window combat events
	rr2 := httptest.NewRecorder()
	srv.ServeHTTP(rr2, httptest.NewRequest(http.MethodPost, "/api/overlay", bytes.NewBufferString(`{
		"level_id": "avg_poland",
		"t_min": 0,
		"t_max": 200,
		"heatmap_grid": 16
	}`)))
	if rr2.Code != http.StatusOK {
		t.Fatalf("overlay unfiltered status=%d body=%s", rr2.Code, rr2.Body.String())
	}
	var ov2 OverlayResponse
	if err := json.Unmarshal(rr2.Body.Bytes(), &ov2); err != nil {
		t.Fatal(err)
	}
	hm2 := ov2.Heatmap
	if sumInts(hm2.Kills) != 4 || hm2.Kills[7*16+8] != 1 {
		t.Fatalf("unexpected unfiltered kills heatmap: sum=%d ally_cell=%d", sumInts(hm2.Kills), hm2.Kills[7*16+8])
	}
	if sumInts(hm2.Deaths) != 5 || hm2.Deaths[6*16+4] != 2 {
		t.Fatalf("unexpected unfiltered deaths heatmap: sum=%d target_death_cell=%d", sumInts(hm2.Deaths), hm2.Deaths[6*16+4])
	}
	if sumInts(hm2.Killers) != 3 || hm2.Killers[12*16+11] != 1 || hm2.Killers[7*16+8] != 1 {
		t.Fatalf("unexpected unfiltered killers heatmap: sum=%d enemy_cell=%d ally_cell=%d", sumInts(hm2.Killers), hm2.Killers[12*16+11], hm2.Killers[7*16+8])
	}
}

func TestUpgradeLocalReplays(t *testing.T) {
	srv := newTestServer(t, "")
	replaysDir := t.TempDir()
	otherDir := t.TempDir()

	oldPath := filepath.Join(replaysDir, "match1_old.wrpl")
	newPath := filepath.Join(replaysDir, "match1_new.wrpl")
	localSuffixPath := filepath.Join(replaysDir, "match2.wrpl")
	directPath := filepath.Join(otherDir, "match3_direct.wrpl")

	if err := os.WriteFile(oldPath, makeSyntheticWRPLV2(t, 0x1111, "levels/avg_poland.bin"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(newPath, makeSyntheticWRPLV2(t, 0x1111, "levels/avg_poland.bin"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(localSuffixPath, makeSyntheticWRPLV2(t, 0x2222, "levels/avg_poland.bin"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(directPath, makeSyntheticWRPLV2(t, 0x3333, "levels/avg_poland.bin"), 0o644); err != nil {
		t.Fatal(err)
	}
	oldTime := time.Now().Add(-2 * time.Hour)
	_ = os.Chtimes(oldPath, oldTime, oldTime)

	// Verify POST /api/import/local persists source_path
	impBody, _ := json.Marshal(map[string]string{"path": directPath})
	rrImp := httptest.NewRecorder()
	srv.ServeHTTP(rrImp, httptest.NewRequest(http.MethodPost, "/api/import/local", bytes.NewReader(impBody)))
	if rrImp.Code != http.StatusOK {
		t.Fatalf("import local status=%d body=%s", rrImp.Code, rrImp.Body.String())
	}
	var impResp struct {
		Battle model.BattleMeta `json:"battle"`
	}
	if err := json.Unmarshal(rrImp.Body.Bytes(), &impResp); err != nil {
		t.Fatal(err)
	}
	expectedArchivedDirect := filepath.Join(srv.DataDir, "replays_archive", "0000000000003333.wrpl")
	if impResp.Battle.SourcePath != expectedArchivedDirect {
		t.Fatalf("expected archived source_path=%q after import/local, got %q", expectedArchivedDirect, impResp.Battle.SourcePath)
	}
	if _, err := os.Stat(expectedArchivedDirect); err != nil {
		t.Fatalf("expected archived replay file at %q: %v", expectedArchivedDirect, err)
	}

	// Seed battles covering every upgrade path and skip rule
	seed := []*model.BattleRecord{
		{
			SessionID:        "0000000000001111",
			Source:           "client_local",
			IsServerReplay:   false,
			LevelID:          "avg_poland",
			BattleType:       "realistic",
			TelemetryQuality: model.TelemetryQuality{ParserEngine: "native_v1"},
		},
		{
			SessionID:        "0000000000002222_local",
			Source:           "client_local",
			IsServerReplay:   false,
			LevelID:          "avg_poland",
			BattleType:       "realistic",
			TelemetryQuality: model.TelemetryQuality{ParserEngine: "wrpl_v3_old"},
		},
		{
			SessionID:        "0000000000003333",
			Source:           "client_local",
			SourcePath:       directPath,
			IsServerReplay:   false,
			LevelID:          "avg_poland",
			BattleType:       "realistic",
			TelemetryQuality: model.TelemetryQuality{ParserEngine: "native_v1"},
		},
		{
			SessionID:        "0000000000004444",
			Source:           "client_local",
			IsServerReplay:   false,
			LevelID:          "avg_poland",
			BattleType:       "realistic",
			TelemetryQuality: model.TelemetryQuality{ParserEngine: "native_v1"},
		},
		{
			SessionID:        "0000000000005555",
			Source:           "client_local",
			IsServerReplay:   false,
			LevelID:          "avg_poland",
			BattleType:       "realistic",
			TelemetryQuality: model.TelemetryQuality{ParserEngine: parser.CurrentParserEngine},
		},
		{
			SessionID:        "0000000000006666",
			Source:           "server_cdn",
			IsServerReplay:   true,
			LevelID:          "avg_poland",
			BattleType:       "realistic",
			TelemetryQuality: model.TelemetryQuality{ParserEngine: "native_v1"},
		},
	}
	for _, rec := range seed {
		if err := srv.Store.Save(rec); err != nil {
			t.Fatal(err)
		}
	}

	reqBody, _ := json.Marshal(map[string]string{"dir": replaysDir})
	rrUp := httptest.NewRecorder()
	srv.ServeHTTP(rrUp, httptest.NewRequest(http.MethodPost, "/api/local-replays/upgrade", bytes.NewReader(reqBody)))
	if rrUp.Code != http.StatusOK {
		t.Fatalf("upgrade status=%d body=%s", rrUp.Code, rrUp.Body.String())
	}

	var upResp struct {
		Upgraded       []model.BattleMeta `json:"upgraded"`
		Checked        int                `json:"checked"`
		AlreadyCurrent int                `json:"already_current"`
		MissingFiles   int                `json:"missing_files"`
		Dir            string             `json:"dir"`
		Errors         []string           `json:"errors"`
	}
	if err := json.Unmarshal(rrUp.Body.Bytes(), &upResp); err != nil {
		t.Fatal(err)
	}
	if upResp.Checked != 5 || upResp.AlreadyCurrent != 1 || upResp.MissingFiles != 1 || len(upResp.Upgraded) != 3 || upResp.Dir != replaysDir || len(upResp.Errors) != 0 {
		t.Fatalf("unexpected upgrade summary: %+v", upResp)
	}

	wantPaths := map[string]string{
		"0000000000001111":       newPath,
		"0000000000002222_local": localSuffixPath,
		"0000000000003333":       directPath,
	}
	for sid, wantPath := range wantPaths {
		got, err := srv.Store.Get(sid)
		if err != nil {
			t.Fatalf("get upgraded battle %s: %v", sid, err)
		}
		if got.TelemetryQuality.ParserEngine != parser.CurrentParserEngine {
			t.Fatalf("battle %s parser_engine=%q, want %q", sid, got.TelemetryQuality.ParserEngine, parser.CurrentParserEngine)
		}
		if got.Source != "client_local" || got.IsServerReplay {
			t.Fatalf("battle %s lost local metadata: source=%q is_server=%v", sid, got.Source, got.IsServerReplay)
		}
		if got.SourcePath != wantPath {
			t.Fatalf("battle %s source_path=%q, want %q", sid, got.SourcePath, wantPath)
		}
	}

	// Server battle must remain untouched
	srvRec, err := srv.Store.Get("0000000000006666")
	if err != nil || srvRec.TelemetryQuality.ParserEngine != "native_v1" || !srvRec.IsServerReplay {
		t.Fatalf("server battle should not be upgraded: err=%v rec=%+v", err, srvRec)
	}
}

func TestResolveGeographicSpawnSideAndStrictVariantSeparation(t *testing.T) {
	srv := newTestServer(t, "")

	zones := []model.MapZone{
		{ID: "A", Kind: "capture", X: 1000, Z: 1000, Radius: 40},
		{ID: "B", Kind: "capture", X: 2000, Z: 2000, Radius: 40},
		{ID: "C", Kind: "capture", X: 3000, Z: 3000, Radius: 40},
		{ID: "T1-1", Kind: "spawn_t1", X: 500, Z: 500, Radius: 80, Team: 1},
		{ID: "T2-1", Kind: "spawn_t2", X: 3500, Z: 3500, Radius: 80, Team: 2},
	}

	// b1 and b2 share arctic_dom (day + night). Player spawns at the EXACT same SW spawn (520, 480)
	// with Team=1 in b1 and swapped Team=2 in b2.
	// b3 is arctic_02_dom and b4 is arctic_conq1 (must NEVER mix with arctic_dom).
	b1 := &model.BattleRecord{
		SessionID:   "0000spwn00000001",
		LevelID:     "avg_arctic",
		MissionFile: "gamedata/missions/cta/tanks/arctic/arctic_dom.blk",
		MissionMode: "dom",
		StartTime:   1734400100,
		DurationSec: 300,
		Bounds:      model.MapBounds{MapMin: [2]float64{0, 0}, MapMax: [2]float64{4000, 4000}},
		Zones:       zones,
		Players:     []model.PlayerSummary{{UID: "u_hero", Name: "Hero", Team: 1, Vehicles: []string{"ussr_t_80u"}}},
		Tracks: map[string][]model.TrackPoint{
			"u_hero": {
				{T: 5, X: 2500, Z: 2500, Alive: true, VehicleClass: "fighter"}, // air point must be skipped
				{T: 10, X: 520, Z: 480, Alive: true, VehicleClass: "medium_tank"},
			},
		},
	}
	b2 := &model.BattleRecord{
		SessionID:   "0000spwn00000002",
		LevelID:     "avg_arctic",
		MissionFile: "gamedata/missions/cta/tanks/arctic/night_arctic_dom.blk",
		MissionMode: "dom",
		StartTime:   1734400200,
		DurationSec: 300,
		Bounds:      model.MapBounds{MapMin: [2]float64{0, 0}, MapMax: [2]float64{4000, 4000}},
		Zones:       zones,
		Players:     []model.PlayerSummary{{UID: "u_hero", Name: "Hero", Team: 2, Vehicles: []string{"ussr_t_80u"}}},
		Tracks: map[string][]model.TrackPoint{
			"u_hero": {
				{T: 10, X: 515, Z: 495, Alive: true, VehicleClass: "medium_tank"},
			},
		},
	}
	b3 := &model.BattleRecord{
		SessionID:   "0000spwn00000003",
		LevelID:     "avg_arctic",
		MissionFile: "gamedata/missions/cta/tanks/arctic/arctic_02_dom.blk",
		MissionMode: "dom",
		StartTime:   1734400300,
		DurationSec: 300,
		Bounds:      model.MapBounds{MapMin: [2]float64{0, 0}, MapMax: [2]float64{4000, 4000}},
		Zones:       []model.MapZone{{ID: "A", Kind: "capture", X: 2000, Z: 2000, Radius: 40}, {ID: "T1-1", Kind: "spawn_t1", X: 500, Z: 3500}, {ID: "T2-1", Kind: "spawn_t2", X: 3500, Z: 500}},
		Players:     []model.PlayerSummary{{UID: "u_hero", Name: "Hero", Team: 1, Vehicles: []string{"ussr_t_80u"}}},
		Tracks:      map[string][]model.TrackPoint{"u_hero": {{T: 10, X: 510, Z: 3490, Alive: true, VehicleClass: "medium_tank"}}},
	}
	b4 := &model.BattleRecord{
		SessionID:   "0000spwn00000004",
		LevelID:     "avg_arctic",
		MissionFile: "gamedata/missions/cta/tanks/arctic/arctic_conq1.blk",
		MissionMode: "conq",
		StartTime:   1734400400,
		DurationSec: 300,
		Bounds:      model.MapBounds{MapMin: [2]float64{0, 0}, MapMax: [2]float64{4000, 4000}},
		Zones:       []model.MapZone{{ID: "A", Kind: "capture", X: 1200, Z: 1200, Radius: 40}},
		Players:     []model.PlayerSummary{{UID: "u_hero", Name: "Hero", Team: 1, Vehicles: []string{"ussr_t_80u"}}},
		Tracks:      map[string][]model.TrackPoint{"u_hero": {{T: 10, X: 1200, Z: 500, Alive: true, VehicleClass: "medium_tank"}}},
	}

	// Direct unit check on resolveGeographicSpawnSide with swapped Team=1/2.
	s1, l1, l2 := resolveGeographicSpawnSide(b1, &b1.Players[0], zones)
	s2, _, _ := resolveGeographicSpawnSide(b2, &b2.Players[0], zones)
	if s1 != 1 || s2 != 1 {
		t.Fatalf("expected swapped Team=1/2 at SW spawn to resolve to same side 1, got s1=%d s2=%d", s1, s2)
	}
	if l1 != "ЮЗ спаун" || l2 != "СВ спаун" {
		t.Fatalf("unexpected compass labels: l1=%q l2=%q", l1, l2)
	}

	for _, rec := range []*model.BattleRecord{b1, b2, b3, b4} {
		if err := srv.Store.Save(rec); err != nil {
			t.Fatal(err)
		}
	}

	// Overlay with team_filter=1 -> auto-picks arctic_dom (count=2, day+night merged), excludes arctic_02_dom & arctic_conq1,
	// and keeps BOTH b1 (Team=1) and b2 (Team=2) because both physically spawned on side 1 ("ЮЗ спаун").
	rr := httptest.NewRecorder()
	srv.ServeHTTP(rr, httptest.NewRequest(http.MethodPost, "/api/overlay", bytes.NewBufferString(`{
		"level_id": "avg_arctic",
		"player_name": "Hero",
		"team_filter": 1
	}`)))
	if rr.Code != http.StatusOK {
		t.Fatalf("overlay status=%d body=%s", rr.Code, rr.Body.String())
	}
	var ov OverlayResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &ov); err != nil {
		t.Fatal(err)
	}
	if ov.ActiveMissionVariant != "arctic_dom" || ov.BattleCount != 2 {
		t.Fatalf("expected active arctic_dom with 2 battles, got active=%q count=%d", ov.ActiveMissionVariant, ov.BattleCount)
	}
	if ov.SpawnSide1Label != "ЮЗ спаун" || ov.SpawnSide2Label != "СВ спаун" {
		t.Fatalf("unexpected overlay spawn labels: %q / %q", ov.SpawnSide1Label, ov.SpawnSide2Label)
	}
	if len(ov.AvailableMissionVariants) != 3 {
		t.Fatalf("expected 3 distinct variants (arctic_dom, arctic_02_dom, arctic_conq1), got %+v", ov.AvailableMissionVariants)
	}
	if ov.SpawnSideAllCount != 2 || ov.SpawnSide1Count != 2 || ov.SpawnSide2Count != 0 {
		t.Fatalf("expected spawn counts all=2 side1=2 side2=0, got all=%d side1=%d side2=%d", ov.SpawnSideAllCount, ov.SpawnSide1Count, ov.SpawnSide2Count)
	}
	for _, tr := range ov.PlayerTracks {
		if tr.SpawnSide != 1 || tr.SpawnSideLabel != "ЮЗ спаун" || tr.MissionVariant != "arctic_dom" {
			t.Fatalf("unexpected track metadata: %+v", tr)
		}
	}

	// Filtering team_filter=2 on arctic_dom must return 0 battles (since both spawned SW),
	// while still preserving total spawn side counts.
	rr2 := httptest.NewRecorder()
	srv.ServeHTTP(rr2, httptest.NewRequest(http.MethodPost, "/api/overlay", bytes.NewBufferString(`{
		"level_id": "avg_arctic",
		"player_name": "Hero",
		"mission_variant": "arctic_dom",
		"team_filter": 2
	}`)))
	var ov2 OverlayResponse
	_ = json.Unmarshal(rr2.Body.Bytes(), &ov2)
	if ov2.BattleCount != 0 {
		t.Fatalf("expected 0 battles on NE spawn for arctic_dom, got %d", ov2.BattleCount)
	}
	if ov2.SpawnSideAllCount != 2 || ov2.SpawnSide1Count != 2 || ov2.SpawnSide2Count != 0 {
		t.Fatalf("expected preserved spawn counts all=2 side1=2 side2=0 under team_filter=2, got all=%d side1=%d side2=%d", ov2.SpawnSideAllCount, ov2.SpawnSide1Count, ov2.SpawnSide2Count)
	}

	// Requesting arctic_02_dom strictly returns only b3 with NW/SE labels.
	rr3 := httptest.NewRecorder()
	srv.ServeHTTP(rr3, httptest.NewRequest(http.MethodPost, "/api/overlay", bytes.NewBufferString(`{
		"level_id": "avg_arctic",
		"player_name": "Hero",
		"mission_variant": "arctic_02_dom"
	}`)))
	var ov3 OverlayResponse
	_ = json.Unmarshal(rr3.Body.Bytes(), &ov3)
	if ov3.BattleCount != 1 || ov3.PlayerTracks[0].SessionID != "0000spwn00000003" || ov3.SpawnSide1Label != "СЗ спаун" || ov3.SpawnSide2Label != "ЮВ спаун" {
		t.Fatalf("unexpected arctic_02_dom overlay: count=%d tracks=%+v labels=%q/%q", ov3.BattleCount, ov3.PlayerTracks, ov3.SpawnSide1Label, ov3.SpawnSide2Label)
	}
}

func TestOverlaySpawnSideCountsPreservedAcrossTeamFilter(t *testing.T) {
	srv := newTestServer(t, "")
	zones := []model.MapZone{
		{ID: "A", Kind: "capture", X: 2000, Z: 2000, Radius: 40},
		{ID: "T1-1", Kind: "spawn_t1", X: 500, Z: 2000, Radius: 80, Team: 1},
		{ID: "T2-1", Kind: "spawn_t2", X: 3500, Z: 2000, Radius: 80, Team: 2},
	}
	makeBattle := func(id string, start int64, spawnX float32) *model.BattleRecord {
		return &model.BattleRecord{
			SessionID:   id,
			LevelID:     "avg_test_counts",
			MissionFile: "gamedata/missions/cta/tanks/test/test_dom.blk",
			MissionMode: "dom",
			StartTime:   start,
			DurationSec: 300,
			Bounds:      model.MapBounds{MapMin: [2]float64{0, 0}, MapMax: [2]float64{4000, 4000}},
			Zones:       zones,
			Players:     []model.PlayerSummary{{UID: "u_hero", Name: "Hero", Team: 1, Vehicles: []string{"ussr_t_80u"}}},
			Tracks: map[string][]model.TrackPoint{
				"u_hero": {{T: 10, X: spawnX, Z: 2000, Alive: true, VehicleClass: "medium_tank"}},
			},
		}
	}
	for _, rec := range []*model.BattleRecord{
		makeBattle("0000cnt000000001", 1734401100, 520),  // side 1
		makeBattle("0000cnt000000002", 1734401200, 540),  // side 1
		makeBattle("0000cnt000000003", 1734401300, 3480), // side 2
	} {
		if err := srv.Store.Save(rec); err != nil {
			t.Fatal(err)
		}
	}

	for _, tc := range []struct {
		teamFilter  int
		wantBattles int
	}{
		{teamFilter: 0, wantBattles: 3},
		{teamFilter: 1, wantBattles: 2},
		{teamFilter: 2, wantBattles: 1},
	} {
		rr := httptest.NewRecorder()
		body := fmt.Sprintf(`{"level_id":"avg_test_counts","player_name":"Hero","team_filter":%d}`, tc.teamFilter)
		srv.ServeHTTP(rr, httptest.NewRequest(http.MethodPost, "/api/overlay", bytes.NewBufferString(body)))
		if rr.Code != http.StatusOK {
			t.Fatalf("team_filter=%d status=%d body=%s", tc.teamFilter, rr.Code, rr.Body.String())
		}
		var raw map[string]any
		if err := json.Unmarshal(rr.Body.Bytes(), &raw); err != nil {
			t.Fatal(err)
		}
		if got := int(raw["battle_count"].(float64)); got != tc.wantBattles {
			t.Fatalf("team_filter=%d: expected battle_count=%d, got %d", tc.teamFilter, tc.wantBattles, got)
		}
		if gotAll, got1, got2 := int(raw["spawn_side_all_count"].(float64)), int(raw["spawn_side_1_count"].(float64)), int(raw["spawn_side_2_count"].(float64)); gotAll != 3 || got1 != 2 || got2 != 1 {
			t.Fatalf("team_filter=%d: expected spawn_side_all_count=3, spawn_side_1_count=2, spawn_side_2_count=1, got (%d, %d, %d)", tc.teamFilter, gotAll, got1, got2)
		}
	}
}

func TestDeleteBattlesBulkAndAll(t *testing.T) {
	srv := newTestServer(t, "")
	for _, rec := range makeAPITestBattles("BulkTester") {
		if err := srv.Store.Save(rec); err != nil {
			t.Fatal(err)
		}
	}

	// 1. Delete subset via session_ids
	rrSub := httptest.NewRecorder()
	srv.ServeHTTP(rrSub, httptest.NewRequest(http.MethodDelete, "/api/battles", bytes.NewBufferString(`{"session_ids":["0000test00000001","0000test00000003","0000nonexistent1"]}`)))
	if rrSub.Code != http.StatusOK {
		t.Fatalf("bulk delete status=%d body=%s", rrSub.Code, rrSub.Body.String())
	}
	var subResp struct {
		Deleted int `json:"deleted"`
	}
	if err := json.Unmarshal(rrSub.Body.Bytes(), &subResp); err != nil {
		t.Fatal(err)
	}
	if subResp.Deleted != 2 {
		t.Fatalf("expected 2 deleted, got %d", subResp.Deleted)
	}
	if got := len(srv.Store.List(store.ListFilter{})); got != 2 {
		t.Fatalf("expected 2 remaining battles, got %d", got)
	}

	// 2. Explicit empty session_ids with all=false must delete 0
	rrNoop := httptest.NewRecorder()
	srv.ServeHTTP(rrNoop, httptest.NewRequest(http.MethodDelete, "/api/battles", bytes.NewBufferString(`{"all":false,"session_ids":[]}`)))
	var noopResp struct {
		Deleted int `json:"deleted"`
	}
	_ = json.Unmarshal(rrNoop.Body.Bytes(), &noopResp)
	if noopResp.Deleted != 0 || len(srv.Store.List(store.ListFilter{})) != 2 {
		t.Fatalf("expected noop delete, got deleted=%d remaining=%d", noopResp.Deleted, len(srv.Store.List(store.ListFilter{})))
	}

	// 3. Delete all via {"all": true}
	rrAll := httptest.NewRecorder()
	srv.ServeHTTP(rrAll, httptest.NewRequest(http.MethodDelete, "/api/battles", bytes.NewBufferString(`{"all":true}`)))
	if rrAll.Code != http.StatusOK {
		t.Fatalf("delete all status=%d body=%s", rrAll.Code, rrAll.Body.String())
	}
	var allResp struct {
		Deleted int `json:"deleted"`
	}
	_ = json.Unmarshal(rrAll.Body.Bytes(), &allResp)
	if allResp.Deleted != 2 || len(srv.Store.List(store.ListFilter{})) != 0 {
		t.Fatalf("expected 2 deleted and 0 remaining, got deleted=%d remaining=%d", allResp.Deleted, len(srv.Store.List(store.ListFilter{})))
	}

	// 4. Empty body also triggers DeleteAll
	if err := srv.Store.Save(makeAPITestBattles("BulkTester")[0]); err != nil {
		t.Fatal(err)
	}
	rrEmpty := httptest.NewRecorder()
	srv.ServeHTTP(rrEmpty, httptest.NewRequest(http.MethodDelete, "/api/battles", nil))
	if rrEmpty.Code != http.StatusOK {
		t.Fatalf("delete empty body status=%d body=%s", rrEmpty.Code, rrEmpty.Body.String())
	}
	var emptyResp struct {
		Deleted int `json:"deleted"`
	}
	_ = json.Unmarshal(rrEmpty.Body.Bytes(), &emptyResp)
	if emptyResp.Deleted != 1 || len(srv.Store.List(store.ListFilter{})) != 0 {
		t.Fatalf("expected 1 deleted and 0 remaining, got deleted=%d remaining=%d", emptyResp.Deleted, len(srv.Store.List(store.ListFilter{})))
	}
}

func TestResolveGeographicSpawnSideHeliOnlyTeammateConsensus(t *testing.T) {
	zones := []model.MapZone{
		{ID: "T1-1", Kind: "spawn_t1", X: 500, Z: 500, Radius: 80, Team: 1},
		{ID: "T2-1", Kind: "spawn_t2", X: 3500, Z: 3500, Radius: 80, Team: 2},
	}
	bounds := model.MapBounds{MapMin: [2]float64{0, 0}, MapMax: [2]float64{4000, 4000}}

	// Case 1: Heli-only player spawns near spawn_t2 (3400, 3400), while teammates on Team 2
	// spawn on SW (spawn_t1). Consensus must classify target as side 1.
	recConsensus := &model.BattleRecord{
		SessionID: "0000heli00000001",
		Bounds:    bounds,
		Zones:     zones,
		Players: []model.PlayerSummary{
			{UID: "u_heli", Name: "HeliPilot", Team: 2},
			{UID: "u_mate1", Name: "Mate1", Team: 2},
			{UID: "u_mate2", Name: "Mate2", Team: 2},
			{UID: "u_enemy1", Name: "Enemy1", Team: 1},
			{UID: "u_enemy2", Name: "Enemy2", Team: 1},
		},
		Tracks: map[string][]model.TrackPoint{
			"u_heli":   {{T: 5, X: 3400, Z: 3400, Alive: true, VehicleClass: "helicopter"}},
			"u_mate1":  {{T: 3, X: 520, Z: 480, Alive: true, VehicleClass: "medium_tank"}},
			"u_mate2":  {{T: 4, X: 540, Z: 510, Alive: true, VehicleClass: "light_tank"}},
			"u_enemy1": {{T: 3, X: 3490, Z: 3510, Alive: true, VehicleClass: "medium_tank"}},
			"u_enemy2": {{T: 4, X: 3520, Z: 3480, Alive: true, VehicleClass: "heavy_tank"}},
		},
	}
	side, l1, l2 := resolveGeographicSpawnSide(recConsensus, &recConsensus.Players[0], zones)
	if side != 1 || l1 != "ЮЗ спаун" || l2 != "СВ спаун" {
		t.Fatalf("expected teammate consensus side 1 (ЮЗ спаун / СВ спаун), got side=%d l1=%q l2=%q", side, l1, l2)
	}

	// Case 2: Pure heli fallback with zero ground teammates; team 1/2 helipads are swapped vs spawn_t1/t2.
	recPureHeli := &model.BattleRecord{
		SessionID: "0000heli00000002",
		Bounds:    bounds,
		Zones:     zones,
		Helipads: []model.Helipad{
			{ID: "hp1", Team: 1, X: 4800, Z: 4900},  // closer to spawn_t2 (NE) -> side 2
			{ID: "hp2", Team: 2, X: -900, Z: -1000}, // closer to spawn_t1 (SW) -> side 1
		},
		Players: []model.PlayerSummary{
			{UID: "u_heli", Name: "HeliSolo", Team: 2},
		},
		Tracks: map[string][]model.TrackPoint{
			"u_heli": {{T: 5, X: -850, Z: -950, Alive: true, VehicleClass: "helicopter"}},
		},
	}
	sideHeli, _, _ := resolveGeographicSpawnSide(recPureHeli, &recPureHeli.Players[0], zones)
	if sideHeli != 1 {
		t.Fatalf("expected helipad centroid match to return side 1, got %d", sideHeli)
	}

	// Case 3: Pure air fallback with zero ground teammates; team 1/2 airfields are swapped vs spawn_t1/t2.
	recPureAir := &model.BattleRecord{
		SessionID: "0000air000000003",
		Bounds:    bounds,
		Zones:     zones,
		Airfields: []model.Airfield{
			{ID: "af1", Team: 1, X: 7000, Z: 6800},   // closer to spawn_t2 (NE) -> side 2
			{ID: "af2", Team: 2, X: -3000, Z: -3200}, // closer to spawn_t1 (SW) -> side 1
		},
		Players: []model.PlayerSummary{
			{UID: "u_plane", Name: "Pilot", Team: 1},
		},
		Tracks: map[string][]model.TrackPoint{
			"u_plane": {{T: 5, X: 6900, Z: 6750, Alive: true, VehicleClass: "fighter"}},
		},
	}
	sideAir, _, _ := resolveGeographicSpawnSide(recPureAir, &recPureAir.Players[0], zones)
	if sideAir != 2 {
		t.Fatalf("expected airfield centroid match to return side 2, got %d", sideAir)
	}
}

func TestServerReplayDownloadToLocalReplaysDirAndList(t *testing.T) {
	srv := newTestServer(t, "")
	replaysDir := t.TempDir()
	srv.LocalReplaysDir = replaysDir

	c0 := makeSyntheticWRPL(0xc0de, "levels/avg_poland.bin", 0, true)
	c1 := makeSyntheticWRPL(0xc0de, "levels/avg_poland.bin", 1, true)
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/000000000000c0de/0000.wrpl":
			_, _ = w.Write(c0)
		case "/000000000000c0de/0001.wrpl":
			_, _ = w.Write(c1)
		default:
			http.NotFound(w, r)
		}
	}))
	defer cdn.Close()
	srv.CDNClient = &collector.CDNClient{BaseURL: cdn.URL, HTTPClient: cdn.Client()}

	// 1. POST /api/import/url saves chunks into s.LocalReplaysDir/<hex16>/ and persists SourcePath.
	rrURL := httptest.NewRecorder()
	srv.ServeHTTP(rrURL, httptest.NewRequest(http.MethodPost, "/api/import/url", bytes.NewBufferString(`{"input":"000000000000c0de"}`)))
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
	expectedDir := filepath.Join(replaysDir, "000000000000c0de")
	if urlResp.Download.Dir != expectedDir || urlResp.Battle.SourcePath != expectedDir {
		t.Fatalf("expected download & source_path=%q, got dir=%q source_path=%q", expectedDir, urlResp.Download.Dir, urlResp.Battle.SourcePath)
	}
	if _, err := os.Stat(filepath.Join(expectedDir, "0000.wrpl")); err != nil {
		t.Fatalf("expected downloaded chunk 0000.wrpl in %q: %v", expectedDir, err)
	}

	// 2. GET /api/local-replays?dir=... lists the downloaded server replay subdir with is_server=true.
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
		t.Fatalf("unmarshal local-replays: %v", err)
	}
	if len(listResp.Replays) != 1 {
		t.Fatalf("expected 1 server replay folder, got %d (%+v)", len(listResp.Replays), listResp.Replays)
	}
	item := listResp.Replays[0]
	expectedSize := int64(len(c0) + len(c1))
	if !item.IsServer || item.Path != expectedDir || item.SessionID != "000000000000c0de" || !item.AlreadyImported || item.SizeBytes != expectedSize {
		t.Fatalf("unexpected server LocalReplayItem: %+v (want path=%q size=%d)", item, expectedDir, expectedSize)
	}

	// 3. POST /api/import/local imports a server replay folder cleanly as server_local.
	serverSubdir := filepath.Join(replaysDir, "000000000000beef")
	if err := os.MkdirAll(serverSubdir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(serverSubdir, "0000.wrpl"), makeSyntheticWRPL(0xbeef, "levels/avg_poland.bin", 0, true), 0o644); err != nil {
		t.Fatal(err)
	}
	impBody, _ := json.Marshal(map[string]string{"path": serverSubdir})
	rrImp := httptest.NewRecorder()
	srv.ServeHTTP(rrImp, httptest.NewRequest(http.MethodPost, "/api/import/local", bytes.NewReader(impBody)))
	if rrImp.Code != http.StatusOK {
		t.Fatalf("import server dir status=%d body=%s", rrImp.Code, rrImp.Body.String())
	}
	var impResp struct {
		Battle model.BattleMeta `json:"battle"`
	}
	if err := json.Unmarshal(rrImp.Body.Bytes(), &impResp); err != nil {
		t.Fatalf("unmarshal import local server dir: %v", err)
	}
	if impResp.Battle.SessionID != "000000000000beef" || impResp.Battle.Source != "server_local" || !impResp.Battle.IsServerReplay || impResp.Battle.SourcePath != serverSubdir {
		t.Fatalf("unexpected imported server_local battle: %+v", impResp.Battle)
	}

	// 4. POST /api/import/local on a directory without 0000.wrpl returns 400.
	emptyDir := filepath.Join(replaysDir, "empty_folder")
	if err := os.MkdirAll(emptyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	emptyBody, _ := json.Marshal(map[string]string{"path": emptyDir})
	rrEmpty := httptest.NewRecorder()
	srv.ServeHTTP(rrEmpty, httptest.NewRequest(http.MethodPost, "/api/import/local", bytes.NewReader(emptyBody)))
	if rrEmpty.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for dir without 0000.wrpl, got %d body=%s", rrEmpty.Code, rrEmpty.Body.String())
	}
}

func TestEffectiveGameDirAndStatusHandlers(t *testing.T) {
	srv := newTestServer(t, "")
	wtDir := filepath.Join(t.TempDir(), "WarThunder")
	levelsDir := filepath.Join(wtDir, "levels")
	replaysDir := filepath.Join(wtDir, "Replays")
	if err := os.MkdirAll(levelsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(replaysDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(levelsDir, "avg_poland.bin"), []byte("DBLD"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. When GameDir is empty and LocalReplaysDir is <wtDir>/Replays, effectiveGameDir detects <wtDir>.
	srv.GameDir = ""
	srv.LocalReplaysDir = replaysDir
	if got := srv.effectiveGameDir(); got != wtDir {
		t.Fatalf("effectiveGameDir() = %q, want %q", got, wtDir)
	}

	// 2. ExporterStatus uses effectiveGameDir().
	rrExp := httptest.NewRecorder()
	srv.ServeHTTP(rrExp, httptest.NewRequest(http.MethodGet, "/api/maps/exporter-status", nil))
	if rrExp.Code != http.StatusOK {
		t.Fatalf("exporter-status code=%d body=%s", rrExp.Code, rrExp.Body.String())
	}
	var expResp struct {
		GameDir     string `json:"game_dir"`
		LevelsCount int    `json:"levels_count"`
	}
	if err := json.Unmarshal(rrExp.Body.Bytes(), &expResp); err != nil {
		t.Fatalf("unmarshal exporter-status: %v", err)
	}
	if expResp.GameDir != wtDir || expResp.LevelsCount != 1 {
		t.Fatalf("unexpected exporter-status: %+v (want game_dir=%q)", expResp, wtDir)
	}

	// 3. Explicit GameDir takes priority over LocalReplaysDir.
	explicitWT := filepath.Join(t.TempDir(), "ExplicitWT")
	if err := os.MkdirAll(filepath.Join(explicitWT, "levels"), 0o755); err != nil {
		t.Fatal(err)
	}
	srv.GameDir = explicitWT
	if got := srv.effectiveGameDir(); got != explicitWT {
		t.Fatalf("effectiveGameDir() with explicit GameDir = %q, want %q", got, explicitWT)
	}
}
