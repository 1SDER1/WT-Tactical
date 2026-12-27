package api

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"wt-replay-analyzer/internal/parser"
	"wt-replay-analyzer/internal/store"
)

const (
	replaysArchiveDirName    = "replays_archive"
	localReplayMinAge        = 15 * time.Second
	defaultWatcherInterval   = 30 * time.Second
	watcherInitialScanDelay  = 3 * time.Second
)

var safeArchiveSessionIDRegex = regexp.MustCompile(`^[a-z0-9_-]{1,64}$`)

type failedReplayEntry struct {
	size    int64
	modTime time.Time
}

func normalizeArchiveSessionID(sessionID string) (string, error) {
	sid := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(sessionID), "_local"))
	if !safeArchiveSessionIDRegex.MatchString(sid) {
		return "", fmt.Errorf("invalid session id for archive: %q", sessionID)
	}
	return sid, nil
}

func archivedLocalReplayPath(dataDir, sessionID string) string {
	if strings.TrimSpace(dataDir) == "" {
		return ""
	}
	sid, err := normalizeArchiveSessionID(sessionID)
	if err != nil {
		return ""
	}
	return filepath.Join(dataDir, replaysArchiveDirName, sid+".wrpl")
}

// archiveLocalReplay copies a local .wrpl replay into <dataDir>/replays_archive/<session_id>.wrpl
// atomically via a temp file + rename if the archive copy does not exist yet or is shorter than srcPath.
// srcPath is opened strictly read-only and is never modified or renamed.
func archiveLocalReplay(dataDir, srcPath, sessionID string) (string, error) {
	if strings.TrimSpace(dataDir) == "" {
		return "", errors.New("dataDir must not be empty")
	}
	sid, err := normalizeArchiveSessionID(sessionID)
	if err != nil {
		return "", err
	}

	srcInfo, err := os.Stat(srcPath)
	if err != nil {
		return "", fmt.Errorf("stat source replay: %w", err)
	}
	if srcInfo.IsDir() {
		return "", fmt.Errorf("source replay is a directory: %s", srcPath)
	}

	archiveDir := filepath.Join(dataDir, replaysArchiveDirName)
	if err := os.MkdirAll(archiveDir, 0o755); err != nil {
		return "", fmt.Errorf("create replays archive dir: %w", err)
	}

	dstPath := filepath.Join(archiveDir, sid+".wrpl")
	if dstInfo, derr := os.Stat(dstPath); derr == nil {
		if dstInfo.IsDir() {
			return "", fmt.Errorf("archive target is a directory: %s", dstPath)
		}
		if os.SameFile(srcInfo, dstInfo) || dstInfo.Size() >= srcInfo.Size() {
			return dstPath, nil
		}
	} else if !errors.Is(derr, os.ErrNotExist) {
		return "", fmt.Errorf("stat archive replay: %w", derr)
	}

	srcFile, err := os.Open(srcPath)
	if err != nil {
		return "", fmt.Errorf("open source replay: %w", err)
	}
	defer srcFile.Close()

	tmpFile, err := os.CreateTemp(archiveDir, sid+".*.tmp")
	if err != nil {
		return "", fmt.Errorf("create archive temp file: %w", err)
	}
	tmpPath := tmpFile.Name()
	cleanup := func() {
		_ = os.Remove(tmpPath)
	}

	if _, err := io.Copy(tmpFile, srcFile); err != nil {
		_ = tmpFile.Close()
		cleanup()
		return "", fmt.Errorf("copy replay to archive: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		cleanup()
		return "", fmt.Errorf("close archive temp file: %w", err)
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		cleanup()
		return "", fmt.Errorf("rename archive temp file: %w", err)
	}
	return dstPath, nil
}

// ResolveLocalReplaysDir locates the War Thunder Replays directory in priority order:
// LocalReplaysDir -> <GameDir>/Replays (if it exists) -> detectDefaultLocalReplaysDir().
func (s *Server) ResolveLocalReplaysDir() string {
	if dir := strings.TrimSpace(s.LocalReplaysDir); dir != "" {
		return dir
	}
	if gameDir := strings.TrimSpace(s.GameDir); gameDir != "" {
		cand := filepath.Join(gameDir, "Replays")
		if info, err := os.Stat(cand); err == nil && info.IsDir() {
			return cand
		}
	}
	return detectDefaultLocalReplaysDir()
}

func (s *Server) isCachedFailedReplay(path string, size int64, modTime time.Time) bool {
	s.failedMu.Lock()
	defer s.failedMu.Unlock()
	if s.failedReplays == nil {
		return false
	}
	entry, ok := s.failedReplays[path]
	return ok && entry.size == size && entry.modTime.Equal(modTime)
}

func (s *Server) markFailedReplay(path string, size int64, modTime time.Time) {
	s.failedMu.Lock()
	defer s.failedMu.Unlock()
	if s.failedReplays == nil {
		s.failedReplays = make(map[string]failedReplayEntry)
	}
	s.failedReplays[path] = failedReplayEntry{
		size:    size,
		modTime: modTime,
	}
}

func (s *Server) clearFailedReplay(path string) {
	s.failedMu.Lock()
	defer s.failedMu.Unlock()
	if s.failedReplays == nil {
		return
	}
	delete(s.failedReplays, path)
}

// StartLocalReplayWatcher starts a background goroutine that periodically scans the
// War Thunder Replays folder, archives new finished .wrpl files into data/replays_archive/,
// and imports them into Store without making any Gaijin CDN requests.
func (s *Server) StartLocalReplayWatcher(ctx context.Context, interval time.Duration) {
	if interval <= 0 {
		interval = defaultWatcherInterval
	}
	go func() {
		delay := time.NewTimer(watcherInitialScanDelay)
		defer delay.Stop()
		select {
		case <-ctx.Done():
			return
		case <-delay.C:
			_, _, _ = s.ScanAndImportLocalReplaysOnce()
		}

		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				_, _, _ = s.ScanAndImportLocalReplaysOnce()
			}
		}
	}()
}

// ScanAndImportLocalReplaysOnce performs a single non-recursive scan of the resolved
// War Thunder Replays directory, archiving and importing finished local .wrpl replays.
func (s *Server) ScanAndImportLocalReplaysOnce() (imported int, skipped int, err error) {
	s.scanMu.Lock()
	defer s.scanMu.Unlock()

	dir := s.ResolveLocalReplaysDir()
	if dir == "" {
		return 0, 0, nil
	}

	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, 0, nil
		}
		return 0, 0, fmt.Errorf("read local replays dir: %w", err)
	}

	existingSessions := make(map[string]bool)
	for _, b := range s.Store.List(store.ListFilter{}) {
		sid := strings.ToLower(b.SessionID)
		existingSessions[sid] = true
		existingSessions[strings.TrimSuffix(sid, "_local")] = true
	}

	now := time.Now()
	for _, e := range entries {
		if e.IsDir() || !strings.EqualFold(filepath.Ext(e.Name()), ".wrpl") {
			continue
		}

		info, ierr := e.Info()
		if ierr != nil || info.IsDir() {
			skipped++
			continue
		}
		size := info.Size()
		modTime := info.ModTime()
		if now.Sub(modTime) < localReplayMinAge || size < int64(parser.WRPLHeaderSize) {
			skipped++
			continue
		}

		fullPath := filepath.Join(dir, e.Name())
		if s.isCachedFailedReplay(fullPath, size, modTime) {
			skipped++
			continue
		}

		hdrInfo, ok := quickReadWRPLHeader(fullPath)
		if !ok || hdrInfo.SessionID == "" {
			s.markFailedReplay(fullPath, size, modTime)
			skipped++
			continue
		}

		hdrSID := strings.ToLower(strings.TrimSpace(hdrInfo.SessionID))
		if existingSessions[hdrSID] || existingSessions[hdrSID+"_local"] {
			skipped++
			continue
		}

		archivedPath, aerr := archiveLocalReplay(s.DataDir, fullPath, hdrSID)
		if aerr != nil {
			s.markFailedReplay(fullPath, size, modTime)
			skipped++
			continue
		}

		rec, perr := parser.ParsePath(archivedPath)
		if perr != nil {
			s.markFailedReplay(fullPath, size, modTime)
			skipped++
			continue
		}

		recSID := strings.ToLower(strings.TrimSpace(rec.SessionID))
		if existingSessions[recSID] || existingSessions[recSID+"_local"] {
			s.clearFailedReplay(fullPath)
			skipped++
			continue
		}

		rec.Source = "client_local"
		rec.IsServerReplay = false
		rec.SourcePath = archivedPath
		if s.Maps != nil {
			s.Maps.EnrichBattle(rec)
		}

		if serr := s.Store.Save(rec); serr != nil {
			s.markFailedReplay(fullPath, size, modTime)
			skipped++
			continue
		}

		s.clearFailedReplay(fullPath)
		existingSessions[hdrSID] = true
		existingSessions[recSID] = true
		imported++
		log.Printf("  watcher    : archived & imported %s (%s, %s)", rec.SessionID, rec.LevelID, e.Name())
	}

	return imported, skipped, nil
}
