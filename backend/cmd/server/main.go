package main

import (
	"context"
	"encoding/json"
	"flag"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"wt-replay-analyzer/internal/api"
	"wt-replay-analyzer/internal/gamemaps"
	"wt-replay-analyzer/internal/maps"
	"wt-replay-analyzer/internal/model"
	"wt-replay-analyzer/internal/parser"
	"wt-replay-analyzer/internal/store"
)

var hex16Regex = regexp.MustCompile(`^[0-9a-fA-F]{16}$`)

func main() {
	addr := flag.String("addr", ":8090", "HTTP listen address")
	dataDir := flag.String("data", "../data", "Local data directory for battles, raw chunks, and cached maps")
	staticDir := flag.String("static", "../frontend/dist", "Static frontend build directory for SPA serving")
	importCached := flag.Bool("import-cached", true, "Auto-import or upgrade cached raw server replays in data/raw/<hex16>/")
	watchReplays := flag.Bool("watch-replays", true, "Automatically archive and import new local .wrpl replays from War Thunder Replays folder")
	gameDir := flag.String("game-dir", "", "Optional path to War Thunder install folder (auto-detected if empty)")
	flag.Parse()

	absData, err := filepath.Abs(*dataDir)
	if err != nil {
		log.Fatalf("resolve data dir: %v", err)
	}

	// 1. Load vehicle class catalog (non-fatal if missing)
	vehCatalogPath := filepath.Join(absData, "catalog", "vehicles_catalog.json")
	if err := parser.LoadVehicleCatalog(vehCatalogPath); err != nil {
		log.Printf("  vehicles   : catalog not loaded (%v); using heuristic classifier", err)
	} else {
		vehCount := countJSONObjectKeys(vehCatalogPath)
		log.Printf("  vehicles   : loaded %d vehicles from %s", vehCount, vehCatalogPath)
	}

	// 1b. Load vehicle BR catalog (non-fatal if missing)
	vehBRPath := filepath.Join(absData, "catalog", "vehicles_br.json")
	if brCount, err := parser.LoadVehicleBRCatalog(vehBRPath); err != nil {
		log.Printf("  vehiclesBR : catalog not loaded (%v)", err)
	} else if brCount == 0 {
		log.Printf("  vehiclesBR : catalog missing or empty at %s", vehBRPath)
	} else {
		log.Printf("  vehiclesBR : loaded %d BR entries from %s", brCount, vehBRPath)
	}

	// 2. Init battle store and map catalog manager
	st, err := store.New(absData)
	if err != nil {
		log.Fatalf("init battle store: %v", err)
	}

	mapMgr, err := maps.New(absData)
	if err != nil {
		log.Fatalf("init map manager: %v", err)
	}
	lvlCount, misCount, idxCount := mapMgr.CatalogStats()
	log.Printf("  catalogs   : %d levels, %d missions, %d map index entries", lvlCount, misCount, idxCount)

	// 3. Auto-import / upgrade cached raw server replays under data/raw/<hex16>/
	if *importCached {
		importOrUpgradeCachedReplays(absData, st, mapMgr)
	}

	// 3b. Backfill BR, MissionVariant, CapturePointsCount, PlayerVehicles, and HasAir on stored battles
	backfillMissingBattleMetadata(st, mapMgr)

	absStatic := ""
	staticStatus := "disabled"
	if *staticDir != "" {
		if resolved, err := filepath.Abs(*staticDir); err == nil {
			absStatic = resolved
			if info, serr := os.Stat(absStatic); serr == nil && info.IsDir() {
				staticStatus = absStatic
			} else {
				staticStatus = absStatic + " (not built yet)"
			}
		}
	}

	srv := api.NewServer(st, mapMgr, absData, absStatic)
	if *gameDir != "" {
		srv.GameDir = *gameDir
	} else {
		srv.GameDir = gamemaps.DetectGameDir("")
	}
	httpSrv := &http.Server{
		Addr:              *addr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       2 * time.Minute,
		WriteTimeout:      2 * time.Minute,
		IdleTimeout:       2 * time.Minute,
	}

	battleCount := len(st.List(store.ListFilter{}))
	mapCount := len(mapMgr.List())
	healthURL := "http://" + *addr + "/api/health"
	if len(*addr) > 0 && (*addr)[0] == ':' {
		healthURL = "http://localhost" + *addr + "/api/health"
	}
	log.Printf("WT Tactical API v%s listening on %s", api.APIVersion, *addr)
	log.Printf("  data dir   : %s (%d battles, %d maps)", absData, battleCount, mapCount)
	if srv.GameDir != "" {
		log.Printf("  game dir   : %s (%d level bins)", srv.GameDir, gamemaps.CountLevels(srv.GameDir))
	} else {
		log.Printf("  game dir   : not detected (set -game-dir or WT_GAME_DIR)")
	}
	log.Printf("  static dir : %s", staticStatus)
	if *watchReplays {
		srv.StartLocalReplayWatcher(context.Background(), 30*time.Second)
		if replaysDir := srv.ResolveLocalReplaysDir(); replaysDir != "" {
			log.Printf("  replays    : watching %s (interval 30s)", replaysDir)
		}
	}
	log.Printf("  health     : %s", healthURL)

	if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("http server error: %v", err)
	}
}

func importOrUpgradeCachedReplays(absData string, st *store.Store, mapMgr *maps.Manager) {
	rawRoot := filepath.Join(absData, "raw")
	entries, err := os.ReadDir(rawRoot)
	if err != nil {
		return
	}

	existingByID := make(map[string]model.BattleMeta)
	for _, meta := range st.List(store.ListFilter{}) {
		existingByID[strings.ToLower(meta.SessionID)] = meta
	}

	for _, e := range entries {
		if !e.IsDir() || !hex16Regex.MatchString(e.Name()) {
			continue
		}
		sid := strings.ToLower(e.Name())
		existing, exists := existingByID[sid]
		if exists && existing.TelemetryQuality.ParserEngine == parser.CurrentParserEngine {
			continue
		}

		replayDir := filepath.Join(rawRoot, e.Name())
		rec, perr := parser.ParsePath(replayDir)
		if perr != nil {
			log.Printf("  cached raw : skip %s (%v)", sid, perr)
			continue
		}
		rec.Source = "server_cdn"
		rec.IsServerReplay = true
		mapMgr.EnrichBattle(rec)

		if serr := st.Save(rec); serr != nil {
			log.Printf("  cached raw : save %s failed (%v)", sid, serr)
			continue
		}
		action := "imported"
		if exists {
			action = "upgraded (" + existing.TelemetryQuality.ParserEngine + " -> " + rec.TelemetryQuality.ParserEngine + ")"
		}
		log.Printf("  cached raw : %s %s (%s, %d players, %d tracks)", action, rec.SessionID, rec.LevelID, len(rec.Players), len(rec.Tracks))
	}
}

func backfillMissingBattleMetadata(st *store.Store, mapMgr *maps.Manager) {
	started := time.Now()
	metas := st.List(store.ListFilter{})
	updated := 0
	for _, meta := range metas {
		if meta.BattleRating != 0 && meta.MissionVariant != "" && meta.LevelNameRU != "" {
			continue
		}
		rec, err := st.Get(meta.SessionID)
		if err != nil {
			log.Printf("  backfill   : skip %s (%v)", meta.SessionID, err)
			continue
		}
		mapMgr.EnrichBattle(rec)
		parser.PopulateBattleBR(rec)
		if err := st.Save(rec); err != nil {
			log.Printf("  backfill   : save %s failed (%v)", meta.SessionID, err)
			continue
		}
		updated++
	}
	if updated > 0 {
		log.Printf("  backfill   : updated metadata for %d/%d battles in %s", updated, len(metas), time.Since(started).Round(time.Millisecond))
	}
}

func countJSONObjectKeys(path string) int {
	b, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(b, &m); err != nil {
		return 0
	}
	return len(m)
}
