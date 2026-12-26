package store

import (
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"

	"wt-replay-analyzer/internal/model"
	"wt-replay-analyzer/internal/parser"
)

var (
	ErrNotFound         = errors.New("battle not found")
	ErrInvalidSessionID = errors.New("invalid session id")
	validSessionIDRegex = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
)

// ListFilter filters BattleMeta entries returned by Store.List.
type ListFilter struct {
	Player     string // case-insensitive substring match against PlayerNames
	LevelID    string // exact match (case-insensitive)
	BattleType string // exact match (case-insensitive)
}

// Store provides thread-safe local persistence for BattleRecord JSON.GZ files
// and a fast BattleMeta index in dataDir/index.json.
type Store struct {
	mu         sync.RWMutex
	dataDir    string
	battlesDir string
	indexPath  string
	index      []model.BattleMeta
}

// New initializes a Store rooted at dataDir, creating required directories
// and loading an existing index.json if present.
func New(dataDir string) (*Store, error) {
	if strings.TrimSpace(dataDir) == "" {
		return nil, errors.New("dataDir must not be empty")
	}
	battlesDir := filepath.Join(dataDir, "battles")
	if err := os.MkdirAll(battlesDir, 0o755); err != nil {
		return nil, fmt.Errorf("create battles dir: %w", err)
	}

	s := &Store{
		dataDir:    dataDir,
		battlesDir: battlesDir,
		indexPath:  filepath.Join(dataDir, "index.json"),
		index:      make([]model.BattleMeta, 0),
	}

	if err := s.loadIndexLocked(); err != nil {
		return nil, err
	}
	return s, nil
}

// DataDir returns the root directory of this store.
func (s *Store) DataDir() string {
	return s.dataDir
}

// Save persists a BattleRecord as gzip-compressed JSON and updates index.json.
func (s *Store) Save(rec *model.BattleRecord) error {
	if rec == nil {
		return errors.New("battle record is nil")
	}
	if err := validateSessionID(rec.SessionID); err != nil {
		return err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	dstPath := s.battleFilePath(rec.SessionID)
	if err := writeGzipJSONAtomic(dstPath, rec); err != nil {
		return fmt.Errorf("write battle %s: %w", rec.SessionID, err)
	}

	meta := rec.ToMeta()
	replaced := false
	for i := range s.index {
		if s.index[i].SessionID == meta.SessionID {
			s.index[i] = meta
			replaced = true
			break
		}
	}
	if !replaced {
		s.index = append(s.index, meta)
	}
	sortIndex(s.index)

	if err := writeJSONAtomic(s.indexPath, s.index); err != nil {
		return fmt.Errorf("write index: %w", err)
	}
	return nil
}

// Get loads and decompresses a full BattleRecord by session ID.
func (s *Store) Get(sessionID string) (*model.BattleRecord, error) {
	if err := validateSessionID(sessionID); err != nil {
		return nil, err
	}

	s.mu.RLock()
	defer s.mu.RUnlock()

	f, err := os.Open(s.battleFilePath(sessionID))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("open battle %s: %w", sessionID, err)
	}
	defer f.Close()

	gz, err := gzip.NewReader(f)
	if err != nil {
		return nil, fmt.Errorf("gzip reader %s: %w", sessionID, err)
	}
	defer gz.Close()

	var rec model.BattleRecord
	if err := json.NewDecoder(gz).Decode(&rec); err != nil {
		return nil, fmt.Errorf("decode battle %s: %w", sessionID, err)
	}
	return &rec, nil
}

// List returns BattleMeta entries matching filter, sorted newest StartTime first.
func (s *Store) List(filter ListFilter) []model.BattleMeta {
	s.mu.RLock()
	defer s.mu.RUnlock()

	playerQ := strings.ToLower(strings.TrimSpace(filter.Player))
	levelQ := strings.TrimSpace(filter.LevelID)
	typeQ := strings.TrimSpace(filter.BattleType)

	out := make([]model.BattleMeta, 0, len(s.index))
	for _, m := range s.index {
		if levelQ != "" && !strings.EqualFold(m.LevelID, levelQ) {
			continue
		}
		if typeQ != "" && !strings.EqualFold(m.BattleType, typeQ) {
			continue
		}
		if playerQ != "" {
			matched := false
			for _, name := range m.PlayerNames {
				if strings.Contains(strings.ToLower(name), playerQ) {
					matched = true
					break
				}
			}
			if !matched && m.AuthorName != "" && strings.Contains(strings.ToLower(m.AuthorName), playerQ) {
				matched = true
			}
			if !matched && m.AuthorUID != "" && strings.EqualFold(m.AuthorUID, playerQ) {
				matched = true
			}
			if !matched {
				for _, uid := range m.PlayerUIDs {
					if strings.EqualFold(uid, playerQ) {
						matched = true
						break
					}
				}
			}
			if !matched {
				continue
			}
		}
		out = append(out, m)
	}
	return out
}

// Delete removes a battle from the index and deletes its .json.gz file.
func (s *Store) Delete(sessionID string) error {
	if err := validateSessionID(sessionID); err != nil {
		return err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	idxPos := -1
	for i := range s.index {
		if s.index[i].SessionID == sessionID {
			idxPos = i
			break
		}
	}

	filePath := s.battleFilePath(sessionID)
	fileErr := os.Remove(filePath)
	if fileErr != nil && !errors.Is(fileErr, os.ErrNotExist) {
		return fmt.Errorf("remove battle file %s: %w", sessionID, fileErr)
	}

	if idxPos == -1 && errors.Is(fileErr, os.ErrNotExist) {
		return ErrNotFound
	}

	if idxPos >= 0 {
		s.index = append(s.index[:idxPos], s.index[idxPos+1:]...)
		if err := writeJSONAtomic(s.indexPath, s.index); err != nil {
			return fmt.Errorf("update index after delete: %w", err)
		}
	}
	return nil
}

// DeleteMany removes the given session IDs (.json.gz / .json files) and rewrites index.json once under lock.
func (s *Store) DeleteMany(sessionIDs []string) (int, error) {
	targets := make(map[string]bool, len(sessionIDs))
	for _, raw := range sessionIDs {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		if err := validateSessionID(id); err != nil {
			return 0, err
		}
		targets[id] = true
	}
	if len(targets) == 0 {
		return 0, nil
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	deletedSet := make(map[string]bool, len(targets))
	remaining := make([]model.BattleMeta, 0, len(s.index))
	indexChanged := false
	for _, m := range s.index {
		if targets[m.SessionID] {
			deletedSet[m.SessionID] = true
			indexChanged = true
			continue
		}
		remaining = append(remaining, m)
	}

	for id := range targets {
		if err := s.removeBattleFilesLocked(id, deletedSet); err != nil {
			return len(deletedSet), err
		}
	}

	if indexChanged {
		s.index = remaining
		if err := writeJSONAtomic(s.indexPath, s.index); err != nil {
			return len(deletedSet), fmt.Errorf("update index after bulk delete: %w", err)
		}
	}
	return len(deletedSet), nil
}

// DeleteAll removes every stored battle (.json.gz / .json files) and rewrites index.json once under lock.
func (s *Store) DeleteAll() (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	allIDs := make(map[string]bool, len(s.index))
	for _, m := range s.index {
		allIDs[m.SessionID] = true
	}
	if entries, err := os.ReadDir(s.battlesDir); err == nil {
		for _, e := range entries {
			if e.IsDir() {
				continue
			}
			name := e.Name()
			switch {
			case strings.HasSuffix(name, ".json.gz"):
				allIDs[strings.TrimSuffix(name, ".json.gz")] = true
			case strings.HasSuffix(name, ".json"):
				allIDs[strings.TrimSuffix(name, ".json")] = true
			}
		}
	}

	deletedSet := make(map[string]bool, len(allIDs))
	for id := range allIDs {
		if err := s.removeBattleFilesLocked(id, deletedSet); err != nil {
			return len(deletedSet), err
		}
	}

	s.index = make([]model.BattleMeta, 0)
	if err := writeJSONAtomic(s.indexPath, s.index); err != nil {
		return len(deletedSet), fmt.Errorf("update index after delete all: %w", err)
	}
	return len(deletedSet), nil
}

func (s *Store) removeBattleFilesLocked(sessionID string, deletedSet map[string]bool) error {
	for _, p := range []string{
		s.battleFilePath(sessionID),
		filepath.Join(s.battlesDir, sessionID+".json"),
	} {
		err := os.Remove(p)
		if err == nil {
			deletedSet[sessionID] = true
		} else if !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("remove battle file %s: %w", p, err)
		}
	}
	return nil
}

// EnsureSeedDemo populates demo battles ONLY when the store index is completely empty.
func (s *Store) EnsureSeedDemo(defaultPlayer string) error {
	s.mu.RLock()
	empty := len(s.index) == 0
	s.mu.RUnlock()
	if !empty {
		return nil
	}

	demos := parser.GenerateDemoBattles(defaultPlayer)
	for _, rec := range demos {
		if err := s.Save(rec); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) battleFilePath(sessionID string) string {
	return filepath.Join(s.battlesDir, sessionID+".json.gz")
}

func (s *Store) loadIndexLocked() error {
	data, err := os.ReadFile(s.indexPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			s.index = make([]model.BattleMeta, 0)
			return nil
		}
		return fmt.Errorf("read index: %w", err)
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		s.index = make([]model.BattleMeta, 0)
		return nil
	}
	var entries []model.BattleMeta
	if err := json.Unmarshal(data, &entries); err != nil {
		return fmt.Errorf("decode index.json: %w", err)
	}
	if entries == nil {
		entries = make([]model.BattleMeta, 0)
	}
	sortIndex(entries)
	s.index = entries
	return nil
}

func sortIndex(entries []model.BattleMeta) {
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].StartTime != entries[j].StartTime {
			return entries[i].StartTime > entries[j].StartTime
		}
		return entries[i].SessionID > entries[j].SessionID
	})
}

func validateSessionID(id string) error {
	if !validSessionIDRegex.MatchString(id) {
		return fmt.Errorf("%w: %q", ErrInvalidSessionID, id)
	}
	return nil
}

func writeJSONAtomic(dst string, v any) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp := dst + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, dst)
}

func writeGzipJSONAtomic(dst string, v any) error {
	tmp := dst + ".tmp"
	f, err := os.Create(tmp)
	if err != nil {
		return err
	}
	gz := gzip.NewWriter(f)
	enc := json.NewEncoder(gz)
	if err := enc.Encode(v); err != nil {
		_ = gz.Close()
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := gz.Close(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
