package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"wt-replay-analyzer/internal/collector"
	"wt-replay-analyzer/internal/parser"
)

func main() {
	if len(os.Args) < 2 {
		printUsage()
		os.Exit(1)
	}

	switch os.Args[1] {
	case "parse":
		if len(os.Args) < 3 {
			fmt.Fprintln(os.Stderr, "Usage: wrpl-inspect parse <file.wrpl | folder | archive.zip>")
			os.Exit(1)
		}
		rec, err := parser.ParsePath(os.Args[2])
		if err != nil {
			fmt.Fprintf(os.Stderr, "Parse error: %v\n", err)
			os.Exit(1)
		}
		printJSON(rec)

	case "fetch":
		if len(os.Args) < 3 {
			fmt.Fprintln(os.Stderr, "Usage: wrpl-inspect fetch <replay-url-or-session-id> [cache-dir]")
			os.Exit(1)
		}
		cacheDir := filepath.Join("..", "data", "raw")
		if len(os.Args) >= 4 {
			cacheDir = os.Args[3]
		}
		client := collector.NewCDNClient()
		dl, err := client.DownloadReplay(context.Background(), os.Args[2], cacheDir)
		if err != nil {
			fmt.Fprintf(os.Stderr, "Download error: %v\n", err)
			os.Exit(1)
		}
		fmt.Fprintf(os.Stderr, "Downloaded %d chunks (cached: %d) into %s\n", dl.Downloaded, dl.FromCache, dl.Dir)
		rec, err := parser.ParsePath(dl.Dir)
		if err != nil {
			fmt.Fprintf(os.Stderr, "Parse error: %v\n", err)
			os.Exit(1)
		}
		rec.Source = "server_cdn"
		printJSON(rec)

	case "demo":
		player := "PlayerOne"
		if len(os.Args) >= 3 {
			player = os.Args[2]
		}
		battles := parser.GenerateDemoBattles(player)
		summary := make([]map[string]any, 0, len(battles))
		for _, b := range battles {
			summary = append(summary, map[string]any{
				"session_id":   b.SessionID,
				"level_id":     b.LevelID,
				"mission_file": b.MissionFile,
				"players":      len(b.Players),
				"events":       len(b.Events),
				"track_points": len(b.Tracks["u_target"]),
				"duration_sec": b.DurationSec,
			})
		}
		printJSON(summary)

	default:
		printUsage()
		os.Exit(1)
	}
}

func printUsage() {
	fmt.Println("wrpl-inspect — Phase 3 War Thunder .wrpl prototype CLI")
	fmt.Println("Commands:")
	fmt.Println("  wrpl-inspect parse <file.wrpl | folder | archive.zip>")
	fmt.Println("  wrpl-inspect fetch <replay-url-or-session-id> [cache-dir]")
	fmt.Println("  wrpl-inspect demo [player-name]")
}

func printJSON(v any) {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	_ = enc.Encode(v)
}
