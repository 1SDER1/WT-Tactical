package main

import (
	"flag"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"wt-replay-analyzer/internal/api"
	"wt-replay-analyzer/internal/maps"
	"wt-replay-analyzer/internal/store"
)

func main() {
	addr := flag.String("addr", ":8090", "HTTP listen address")
	dataDir := flag.String("data", "../data", "Local data directory for battles, raw chunks, and cached maps")
	staticDir := flag.String("static", "../frontend/dist", "Static frontend build directory for SPA serving")
	seedDemo := flag.Bool("seed-demo", true, "Seed realistic demo battles automatically when the battle store is empty")
	flag.Parse()

	absData, err := filepath.Abs(*dataDir)
	if err != nil {
		log.Fatalf("resolve data dir: %v", err)
	}

	st, err := store.New(absData)
	if err != nil {
		log.Fatalf("init battle store: %v", err)
	}

	if *seedDemo {
		if err := st.EnsureSeedDemo("PlayerOne"); err != nil {
			log.Fatalf("seed demo battles: %v", err)
		}
	}

	mapMgr, err := maps.New(absData)
	if err != nil {
		log.Fatalf("init map manager: %v", err)
	}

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
	log.Printf("War Thunder Replay Analyzer API v%s listening on %s", api.APIVersion, *addr)
	log.Printf("  data dir   : %s (%d battles, %d cached maps)", absData, battleCount, mapCount)
	log.Printf("  static dir : %s", staticStatus)
	log.Printf("  health     : %s", healthURL)

	if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("http server error: %v", err)
	}
}
