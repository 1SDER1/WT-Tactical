package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"wt-replay-analyzer/internal/model"
	"wt-replay-analyzer/internal/parser"
)

func TestScanAndImportLocalReplaysOnce(t *testing.T) {
	srv := newTestServer(t, "")
	replaysDir := t.TempDir()
	srv.LocalReplaysDir = replaysDir

	// 1. Fresh file (mtime = now) must be skipped to avoid reading an in-progress battle.
	freshData := makeSyntheticWRPLV2(t, 0xaaaa0001, "levels/avg_poland.bin")
	freshPath := filepath.Join(replaysDir, "in_progress.wrpl")
	if err := os.WriteFile(freshPath, freshData, 0o644); err != nil {
		t.Fatal(err)
	}

	// 2. Finished file (mtime = now - 1 min) must be archived and imported while leaving original untouched.
	doneData := makeSyntheticWRPLV2(t, 0xbbbb0002, "levels/avg_poland.bin")
	donePath := filepath.Join(replaysDir, "finished.wrpl")
	if err := os.WriteFile(donePath, doneData, 0o644); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-1 * time.Minute)
	if err := os.Chtimes(donePath, past, past); err != nil {
		t.Fatal(err)
	}

	// 3. Too-small file (old mtime) must be skipped.
	tinyPath := filepath.Join(replaysDir, "tiny.wrpl")
	if err := os.WriteFile(tinyPath, []byte("short"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(tinyPath, past, past); err != nil {
		t.Fatal(err)
	}

	// 4. Corrupt file (>= WRPLHeaderSize, bad magic, old mtime) must be skipped and cached as failed.
	corruptPath := filepath.Join(replaysDir, "corrupt.wrpl")
	corruptData := make([]byte, parser.WRPLHeaderSize+64)
	if err := os.WriteFile(corruptPath, corruptData, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(corruptPath, past, past); err != nil {
		t.Fatal(err)
	}

	imported, skipped, err := srv.ScanAndImportLocalReplaysOnce()
	if err != nil {
		t.Fatalf("ScanAndImportLocalReplaysOnce: %v", err)
	}
	if imported != 1 || skipped != 3 {
		t.Fatalf("expected imported=1 skipped=3, got imported=%d skipped=%d", imported, skipped)
	}

	// Verify fresh file was not imported or archived.
	if _, err := srv.Store.Get("00000000aaaa0001"); err == nil {
		t.Fatal("expected fresh replay not to be imported")
	}
	if _, err := os.Stat(filepath.Join(srv.DataDir, "replays_archive", "00000000aaaa0001.wrpl")); err == nil {
		t.Fatal("expected fresh replay not to be archived")
	}

	// Verify finished file was archived atomically and matches original bytes.
	archivedPath := filepath.Join(srv.DataDir, "replays_archive", "00000000bbbb0002.wrpl")
	archivedBytes, err := os.ReadFile(archivedPath)
	if err != nil {
		t.Fatalf("read archived replay: %v", err)
	}
	if !bytes.Equal(archivedBytes, doneData) {
		t.Fatal("archived replay content does not match original")
	}

	// Verify original file in game folder remains untouched.
	origBytes, err := os.ReadFile(donePath)
	if err != nil {
		t.Fatalf("read original replay: %v", err)
	}
	if !bytes.Equal(origBytes, doneData) {
		t.Fatal("original replay file was modified")
	}

	// Verify battle was imported into Store with archived SourcePath.
	rec, err := srv.Store.Get("00000000bbbb0002")
	if err != nil {
		t.Fatalf("get imported battle: %v", err)
	}
	if rec.Source != "client_local" || rec.IsServerReplay || rec.SourcePath != archivedPath {
		t.Fatalf("unexpected imported battle metadata: source=%q is_server=%v source_path=%q", rec.Source, rec.IsServerReplay, rec.SourcePath)
	}

	// Second scan must skip already imported battle (and failed/fresh/tiny files).
	imported2, skipped2, err := srv.ScanAndImportLocalReplaysOnce()
	if err != nil {
		t.Fatalf("second ScanAndImportLocalReplaysOnce: %v", err)
	}
	if imported2 != 0 || skipped2 != 4 {
		t.Fatalf("expected second scan imported=0 skipped=4, got imported=%d skipped=%d", imported2, skipped2)
	}
	cinfo, serr := os.Stat(corruptPath)
	if serr != nil {
		t.Fatal(serr)
	}
	if !srv.isCachedFailedReplay(corruptPath, cinfo.Size(), cinfo.ModTime()) {
		t.Fatal("expected corrupt replay to be cached in failedReplays")
	}
}

func TestScanSkipsExistingLocalSuffixAndUpgradeUsesArchive(t *testing.T) {
	srv := newTestServer(t, "")
	replaysDir := t.TempDir()
	srv.LocalReplaysDir = replaysDir

	// Seed a match stored under "<sid>_local" and ensure watcher skips the corresponding file.
	if err := srv.Store.Save(&model.BattleRecord{
		SessionID:        "00000000cccc0003_local",
		Source:           "client_local",
		IsServerReplay:   false,
		LevelID:          "avg_poland",
		BattleType:       "realistic",
		TelemetryQuality: model.TelemetryQuality{ParserEngine: "old_engine"},
	}); err != nil {
		t.Fatal(err)
	}

	data := makeSyntheticWRPLV2(t, 0xcccc0003, "levels/avg_poland.bin")
	filePath := filepath.Join(replaysDir, "match_local.wrpl")
	if err := os.WriteFile(filePath, data, 0o644); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-1 * time.Minute)
	if err := os.Chtimes(filePath, past, past); err != nil {
		t.Fatal(err)
	}

	imported, skipped, err := srv.ScanAndImportLocalReplaysOnce()
	if err != nil {
		t.Fatalf("ScanAndImportLocalReplaysOnce: %v", err)
	}
	if imported != 0 || skipped != 1 {
		t.Fatalf("expected existing _local battle to be skipped, got imported=%d skipped=%d", imported, skipped)
	}

	// Archive the replay, delete the original from replaysDir, and verify upgrade falls back to replays_archive.
	archivedPath, err := archiveLocalReplay(srv.DataDir, filePath, "00000000cccc0003_local")
	if err != nil {
		t.Fatalf("archiveLocalReplay: %v", err)
	}
	if err := os.Remove(filePath); err != nil {
		t.Fatal(err)
	}

	reqBody, _ := json.Marshal(map[string]string{"dir": replaysDir})
	rr := httptest.NewRecorder()
	srv.ServeHTTP(rr, httptest.NewRequest(http.MethodPost, "/api/local-replays/upgrade", bytes.NewReader(reqBody)))
	if rr.Code != http.StatusOK {
		t.Fatalf("upgrade status=%d body=%s", rr.Code, rr.Body.String())
	}
	var resp struct {
		Upgraded     []model.BattleMeta `json:"upgraded"`
		MissingFiles int                `json:"missing_files"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.Upgraded) != 1 || resp.MissingFiles != 0 {
		t.Fatalf("expected upgrade from archive, got %+v", resp)
	}
	got, err := srv.Store.Get("00000000cccc0003_local")
	if err != nil {
		t.Fatal(err)
	}
	if got.SourcePath != archivedPath || got.TelemetryQuality.ParserEngine != parser.CurrentParserEngine {
		t.Fatalf("unexpected upgraded record: source_path=%q engine=%q", got.SourcePath, got.TelemetryQuality.ParserEngine)
	}
}

func TestArchiveLocalReplayOverwritesShorterAndKeepsLonger(t *testing.T) {
	dataDir := t.TempDir()
	srcDir := t.TempDir()
	srcPath := filepath.Join(srcDir, "replay.wrpl")
	fullContent := []byte("0123456789abcdef-full-replay-bytes")
	if err := os.WriteFile(srcPath, fullContent, 0o644); err != nil {
		t.Fatal(err)
	}

	// Pre-populate shorter archive file -> must be overwritten.
	archiveDir := filepath.Join(dataDir, "replays_archive")
	if err := os.MkdirAll(archiveDir, 0o755); err != nil {
		t.Fatal(err)
	}
	dstPath := filepath.Join(archiveDir, "00000000dddd0004.wrpl")
	if err := os.WriteFile(dstPath, []byte("short"), 0o644); err != nil {
		t.Fatal(err)
	}

	gotPath, err := archiveLocalReplay(dataDir, srcPath, "00000000dddd0004")
	if err != nil {
		t.Fatalf("archiveLocalReplay overwrite: %v", err)
	}
	if gotPath != dstPath {
		t.Fatalf("got path %q, want %q", gotPath, dstPath)
	}
	gotBytes, err := os.ReadFile(dstPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotBytes, fullContent) {
		t.Fatalf("expected overwritten content %q, got %q", fullContent, gotBytes)
	}

	// Shrink source file -> existing longer archive copy must be preserved.
	if err := os.WriteFile(srcPath, []byte("tiny"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := archiveLocalReplay(dataDir, srcPath, "00000000dddd0004"); err != nil {
		t.Fatalf("archiveLocalReplay keep longer: %v", err)
	}
	gotBytes2, err := os.ReadFile(dstPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotBytes2, fullContent) {
		t.Fatalf("expected longer archive preserved %q, got %q", fullContent, gotBytes2)
	}
}

func TestResolveLocalReplaysDirPriority(t *testing.T) {
	srv := newTestServer(t, "")
	gameDir := t.TempDir()
	gameReplays := filepath.Join(gameDir, "Replays")
	if err := os.MkdirAll(gameReplays, 0o755); err != nil {
		t.Fatal(err)
	}

	explicitDir := t.TempDir()
	srv.LocalReplaysDir = explicitDir
	srv.GameDir = gameDir
	if got := srv.ResolveLocalReplaysDir(); got != explicitDir {
		t.Fatalf("expected explicit LocalReplaysDir %q, got %q", explicitDir, got)
	}

	srv.LocalReplaysDir = ""
	if got := srv.ResolveLocalReplaysDir(); got != gameReplays {
		t.Fatalf("expected GameDir/Replays %q, got %q", gameReplays, got)
	}
}
