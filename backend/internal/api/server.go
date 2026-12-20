package api

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/maxsupermanhd/wrpl-inspector/v3/wrpl"

	"wt-replay-analyzer/internal/collector"
	"wt-replay-analyzer/internal/maps"
	"wt-replay-analyzer/internal/model"
	"wt-replay-analyzer/internal/parser"
	"wt-replay-analyzer/internal/store"
)

const (
	APIVersion            = "0.1.0"
	maxLocalReplaysListed = 200
	wrplV2HeaderBytes     = 1234
)

// detectDefaultLocalReplaysDir probes common War Thunder Replays folders across
// Windows, Linux, and macOS, returning the first existing directory or "".
func detectDefaultLocalReplaysDir() string {
	candidates := []string{
		`C:\Program Files (x86)\Steam\steamapps\common\War Thunder\Replays`,
		`D:\SteamLibrary\steamapps\common\War Thunder\Replays`,
		`E:\WarThunder\Replays`,
		`C:\WarThunder\Replays`,
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		candidates = append(candidates,
			filepath.Join(home, "WarThunder", "Replays"),
			filepath.Join(home, ".local", "share", "Steam", "steamapps", "common", "War Thunder", "Replays"),
			filepath.Join(home, "Library", "Application Support", "Steam", "steamapps", "common", "War Thunder", "Replays"),
		)
	}
	for _, cand := range candidates {
		if info, err := os.Stat(cand); err == nil && info.IsDir() {
			return cand
		}
	}
	return ""
}

// Server exposes the WT Tactical REST API and optional SPA static assets.
type Server struct {
	Store     *store.Store
	Maps      *maps.Manager
	CDNClient *collector.CDNClient
	DataDir   string
	StaticDir string
	handler   http.Handler
}

// NewServer constructs a configured HTTP API Server.
func NewServer(st *store.Store, mapMgr *maps.Manager, dataDir, staticDir string) *Server {
	s := &Server{
		Store:     st,
		Maps:      mapMgr,
		CDNClient: collector.NewCDNClient(),
		DataDir:   dataDir,
		StaticDir: staticDir,
	}
	s.handler = s.buildHandler()
	return s
}

// Handler returns the root http.Handler (with CORS middleware and SPA fallback).
func (s *Server) Handler() http.Handler {
	return s.handler
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.handler.ServeHTTP(w, r)
}

func (s *Server) buildHandler() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /api/health", s.handleHealth)
	mux.HandleFunc("GET /api/battles", s.handleListBattles)
	mux.HandleFunc("GET /api/battles/{session_id}", s.handleGetBattle)
	mux.HandleFunc("DELETE /api/battles/{session_id}", s.handleDeleteBattle)

	mux.HandleFunc("POST /api/import/url", s.handleImportURL)
	mux.HandleFunc("POST /api/import/files", s.handleImportFiles)
	mux.HandleFunc("POST /api/import/demo", s.handleImportDemo)
	mux.HandleFunc("GET /api/local-replays", s.handleListLocalReplays)
	mux.HandleFunc("POST /api/import/local", s.handleImportLocal)
	mux.HandleFunc("POST /api/import/local-batch", s.handleImportLocalBatch)

	mux.HandleFunc("POST /api/overlay", s.handleOverlay)

	mux.HandleFunc("GET /api/maps", s.handleListMaps)
	mux.HandleFunc("POST /api/maps/harvest", s.handleHarvestMap)
	mux.HandleFunc("GET /api/maps/{level_id}/meta", s.handleGetMapMeta)
	mux.HandleFunc("GET /api/maps/{level_id}/image", s.handleGetMapImage)
	mux.HandleFunc("POST /api/maps/{level_id}/upload", s.handleUploadMap)

	// Catch-all for unknown /api/ routes vs static SPA frontend
	mux.HandleFunc("/", s.handleRootOrStatic)

	return corsMiddleware(mux)
}

func corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" && (strings.HasPrefix(origin, "http://localhost") || strings.HasPrefix(origin, "http://127.0.0.1")) {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
		} else {
			w.Header().Set("Access-Control-Allow-Origin", "*")
		}
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, Accept")

		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{
		"status":  "ok",
		"version": APIVersion,
	})
}

func (s *Server) handleListBattles(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	list := s.Store.List(store.ListFilter{
		Player:     q.Get("player"),
		LevelID:    q.Get("level_id"),
		BattleType: q.Get("battle_type"),
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"battles": list,
	})
}

func (s *Server) handleGetBattle(w http.ResponseWriter, r *http.Request) {
	sessionID := r.PathValue("session_id")
	rec, err := s.Store.Get(sessionID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "battle not found")
			return
		}
		if errors.Is(err, store.ErrInvalidSessionID) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if s.Maps != nil {
		s.Maps.EnrichBattle(rec)
	}
	backfillEventActorPositions(rec)
	writeJSON(w, http.StatusOK, rec)
}

func (s *Server) handleDeleteBattle(w http.ResponseWriter, r *http.Request) {
	sessionID := r.PathValue("session_id")
	if err := s.Store.Delete(sessionID); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "battle not found")
			return
		}
		if errors.Is(err, store.ErrInvalidSessionID) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{
		"deleted": sessionID,
	})
}

type importURLRequest struct {
	Input string `json:"input"`
}

func (s *Server) handleImportURL(w http.ResponseWriter, r *http.Request) {
	var req importURLRequest
	if err := decodeJSONBody(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, fmt.Sprintf("invalid JSON body: %v", err))
		return
	}
	if strings.TrimSpace(req.Input) == "" {
		writeError(w, http.StatusBadRequest, "input URL or session ID is required")
		return
	}

	rawDir := filepath.Join(s.DataDir, "raw")
	dlResult, err := s.CDNClient.DownloadReplay(r.Context(), req.Input, rawDir)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}

	rec, err := parser.ParsePath(dlResult.Dir)
	if err != nil {
		writeError(w, http.StatusUnprocessableEntity, fmt.Sprintf("parse replay: %v", err))
		return
	}
	rec.Source = "server_cdn"
	rec.IsServerReplay = true
	if s.Maps != nil {
		s.Maps.EnrichBattle(rec)
	}

	if err := s.Store.Save(rec); err != nil {
		writeError(w, http.StatusInternalServerError, fmt.Sprintf("save battle: %v", err))
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"battle":   rec.ToMeta(),
		"download": dlResult,
	})
}

func (s *Server) handleImportFiles(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseMultipartForm(128 << 20); err != nil {
		writeError(w, http.StatusBadRequest, fmt.Sprintf("parse multipart form: %v", err))
		return
	}
	if r.MultipartForm != nil {
		defer r.MultipartForm.RemoveAll()
	}

	headers := r.MultipartForm.File["files"]
	if len(headers) == 0 {
		headers = r.MultipartForm.File["file"]
	}
	if len(headers) == 0 {
		writeError(w, http.StatusBadRequest, "no files provided in multipart field 'files'")
		return
	}

	// Single .zip archive path
	if len(headers) == 1 && strings.EqualFold(filepath.Ext(headers[0].Filename), ".zip") {
		f, err := headers[0].Open()
		if err != nil {
			writeError(w, http.StatusBadRequest, fmt.Sprintf("open uploaded zip: %v", err))
			return
		}
		defer f.Close()

		tmp, err := os.CreateTemp("", "wt-replay-*.zip")
		if err != nil {
			writeError(w, http.StatusInternalServerError, fmt.Sprintf("create temp zip: %v", err))
			return
		}
		tmpPath := tmp.Name()
		defer os.Remove(tmpPath)

		if _, err := io.Copy(tmp, io.LimitReader(f, int64(parser.MaxChunkPayload)*4)); err != nil {
			_ = tmp.Close()
			writeError(w, http.StatusBadRequest, fmt.Sprintf("read uploaded zip: %v", err))
			return
		}
		if err := tmp.Close(); err != nil {
			writeError(w, http.StatusInternalServerError, fmt.Sprintf("close temp zip: %v", err))
			return
		}

		rec, err := parser.ParsePath(tmpPath)
		if err != nil {
			writeError(w, http.StatusUnprocessableEntity, fmt.Sprintf("parse zip archive: %v", err))
			return
		}
		if s.Maps != nil {
			s.Maps.EnrichBattle(rec)
		}
		if err := s.Store.Save(rec); err != nil {
			writeError(w, http.StatusInternalServerError, fmt.Sprintf("save battle: %v", err))
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"battle": rec.ToMeta(),
		})
		return
	}

	// One or more .wrpl chunks
	chunks := make([]parser.NamedChunk, 0, len(headers))
	for _, fh := range headers {
		if !strings.EqualFold(filepath.Ext(fh.Filename), ".wrpl") {
			continue
		}
		f, err := fh.Open()
		if err != nil {
			writeError(w, http.StatusBadRequest, fmt.Sprintf("open %s: %v", fh.Filename, err))
			return
		}
		data, rerr := io.ReadAll(io.LimitReader(f, int64(parser.MaxChunkPayload)))
		_ = f.Close()
		if rerr != nil {
			writeError(w, http.StatusBadRequest, fmt.Sprintf("read %s: %v", fh.Filename, rerr))
			return
		}
		chunks = append(chunks, parser.NamedChunk{
			Name: filepath.Base(fh.Filename),
			Data: data,
		})
	}
	if len(chunks) == 0 {
		writeError(w, http.StatusBadRequest, "no .wrpl or .zip files found in upload")
		return
	}

	src := "client_local"
	if len(chunks) > 1 {
		src = "server_local"
	}
	rec, err := parser.ParseMultiPart(chunks, src)
	if err != nil {
		writeError(w, http.StatusUnprocessableEntity, fmt.Sprintf("parse wrpl: %v", err))
		return
	}
	if s.Maps != nil {
		s.Maps.EnrichBattle(rec)
	}
	if err := s.Store.Save(rec); err != nil {
		writeError(w, http.StatusInternalServerError, fmt.Sprintf("save battle: %v", err))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"battle": rec.ToMeta(),
	})
}

type importDemoRequest struct {
	PlayerName string `json:"player_name"`
}

func (s *Server) handleImportDemo(w http.ResponseWriter, r *http.Request) {
	var req importDemoRequest
	if r.Body != nil {
		if err := decodeJSONBodyOptional(r, &req); err != nil {
			writeError(w, http.StatusBadRequest, fmt.Sprintf("invalid JSON body: %v", err))
			return
		}
	}
	playerName := strings.TrimSpace(req.PlayerName)
	if playerName == "" {
		playerName = "PlayerOne"
	}

	demos := parser.GenerateDemoBattles(playerName)
	metas := make([]model.BattleMeta, 0, len(demos))
	for _, rec := range demos {
		if s.Maps != nil {
			s.Maps.EnrichBattle(rec)
		}
		if err := s.Store.Save(rec); err != nil {
			writeError(w, http.StatusInternalServerError, fmt.Sprintf("save demo battle: %v", err))
			return
		}
		metas = append(metas, rec.ToMeta())
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"battles": metas,
	})
}

// LocalReplayItem summarizes a local War Thunder .wrpl file discovered on disk.
type LocalReplayItem struct {
	FileName        string `json:"filename"`
	Path            string `json:"path"`
	SessionID       string `json:"session_id"`
	LevelID         string `json:"level_id"`
	MissionFile     string `json:"mission_file"`
	MissionMode     string `json:"mission_mode"`
	BattleType      string `json:"battle_type"`
	IsServer        bool   `json:"is_server"`
	IsTank          bool   `json:"is_tank"`
	AlreadyImported bool   `json:"already_imported"`
	StartTime       int64  `json:"start_time,omitempty"`
	SizeBytes       int64  `json:"size_bytes"`
	ModifiedAt      int64  `json:"modified_at"`
}

func (s *Server) handleListLocalReplays(w http.ResponseWriter, r *http.Request) {
	dir := strings.TrimSpace(r.URL.Query().Get("dir"))
	if dir == "" {
		dir = detectDefaultLocalReplaysDir()
	}
	if dir == "" {
		writeJSON(w, http.StatusOK, map[string]any{
			"dir":     "",
			"replays": []LocalReplayItem{},
			"error":   `Укажите путь к папке War Thunder\Replays`,
		})
		return
	}

	entries, err := os.ReadDir(dir)
	if err != nil {
		errMsg := "Папка не найдена"
		if !errors.Is(err, os.ErrNotExist) {
			errMsg = fmt.Sprintf("Не удалось прочитать папку: %v", err)
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"dir":     dir,
			"replays": []LocalReplayItem{},
			"error":   errMsg,
		})
		return
	}

	type fileCandidate struct {
		name    string
		full    string
		modTime int64
		size    int64
	}
	candidates := make([]fileCandidate, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() || !strings.EqualFold(filepath.Ext(e.Name()), ".wrpl") {
			continue
		}
		info, ierr := e.Info()
		if ierr != nil || info.IsDir() {
			continue
		}
		candidates = append(candidates, fileCandidate{
			name:    e.Name(),
			full:    filepath.Join(dir, e.Name()),
			modTime: info.ModTime().Unix(),
			size:    info.Size(),
		})
	}

	sort.Slice(candidates, func(i, j int) bool {
		if candidates[i].modTime != candidates[j].modTime {
			return candidates[i].modTime > candidates[j].modTime
		}
		return candidates[i].name > candidates[j].name
	})
	if len(candidates) > maxLocalReplaysListed {
		candidates = candidates[:maxLocalReplaysListed]
	}

	existingSessions := make(map[string]bool)
	for _, b := range s.Store.List(store.ListFilter{}) {
		base := strings.TrimSuffix(b.SessionID, "_local")
		existingSessions[b.SessionID] = true
		existingSessions[base] = true
	}

	replays := make([]LocalReplayItem, 0, len(candidates))
	for _, c := range candidates {
		item := LocalReplayItem{
			FileName:   c.name,
			Path:       c.full,
			SizeBytes:  c.size,
			ModifiedAt: c.modTime,
		}
		if hdrInfo, ok := quickReadWRPLHeader(c.full); ok {
			item.SessionID = hdrInfo.SessionID
			item.LevelID = hdrInfo.LevelID
			item.MissionFile = hdrInfo.MissionFile
			item.MissionMode = hdrInfo.MissionMode
			item.BattleType = hdrInfo.BattleType
			item.IsServer = hdrInfo.IsServer
			item.IsTank = isGroundMission(hdrInfo.MissionFile, hdrInfo.LevelID)
			item.AlreadyImported = hdrInfo.SessionID != "" && existingSessions[hdrInfo.SessionID]
			item.StartTime = hdrInfo.StartTime
		}
		replays = append(replays, item)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"dir":     dir,
		"replays": replays,
	})
}

type quickHeaderInfo struct {
	SessionID   string
	LevelID     string
	MissionFile string
	MissionMode string
	BattleType  string
	IsServer    bool
	StartTime   int64
}

func quickReadWRPLHeader(filePath string) (quickHeaderInfo, bool) {
	f, err := os.Open(filePath)
	if err != nil {
		return quickHeaderInfo{}, false
	}
	defer f.Close()

	buf := make([]byte, wrplV2HeaderBytes)
	n, err := io.ReadFull(f, buf)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return quickHeaderInfo{}, false
	}
	buf = buf[:n]

	// Prefer 1234-byte real WT wrpl.WRPLHeader when available
	if len(buf) >= wrplV2HeaderBytes && bytes.Equal(buf[:4], []byte{0xe5, 0xac, 0x00, 0x10}) {
		var hdr wrpl.WRPLHeader
		if rerr := binary.Read(bytes.NewReader(buf[:wrplV2HeaderBytes]), binary.LittleEndian, &hdr); rerr == nil {
			levelStr := readNullTermString(hdr.Raw_Level[:])
			missionStr := readNullTermString(hdr.Raw_LevelSettings[:])
			battleTypeRaw := readNullTermString(hdr.Raw_BattleType[:])
			return quickHeaderInfo{
				SessionID:   hdr.SessionHEX(),
				LevelID:     normalizeHeaderLevelID(levelStr),
				MissionFile: missionStr,
				MissionMode: inferHeaderMissionMode(missionStr, battleTypeRaw),
				BattleType:  normalizeHeaderBattleType(hdr.Difficulty, battleTypeRaw),
				IsServer:    hdr.IsServer(),
				StartTime:   int64(hdr.StartTime),
			}, true
		}
	}

	// Fallback to 1196-byte parser.ParseHeader (e.g. legacy/synthetic fixtures)
	if hdr, perr := parser.ParseHeader(buf); perr == nil {
		return quickHeaderInfo{
			SessionID:   hdr.SessionHex(),
			LevelID:     hdr.LevelID(),
			MissionFile: hdr.LevelSettings,
			MissionMode: inferHeaderMissionMode(hdr.LevelSettings, hdr.BattleType),
			BattleType:  hdr.DifficultyName(),
			IsServer:    hdr.IsServerFlag,
			StartTime:   int64(hdr.StartTime),
		}, true
	}

	return quickHeaderInfo{}, false
}

func readNullTermString(b []byte) string {
	if idx := bytes.IndexByte(b, 0); idx >= 0 {
		b = b[:idx]
	}
	return strings.TrimSpace(string(b))
}

func normalizeHeaderLevelID(level string) string {
	s := strings.ReplaceAll(strings.TrimSpace(level), "\\", "/")
	if s == "" {
		return "unknown"
	}
	base := path.Base(s)
	base = strings.TrimSuffix(base, ".bin")
	base = strings.TrimSuffix(base, ".blk")
	if base == "" || base == "." || base == "/" {
		return "unknown"
	}
	return strings.ToLower(base)
}

func inferHeaderMissionMode(missionFile, battleType string) string {
	s := strings.ToLower(missionFile + " " + battleType)
	switch {
	case strings.Contains(s, "_dom") || strings.Contains(s, "domination"):
		return "dom"
	case strings.Contains(s, "_conq") || strings.Contains(s, "conquest"):
		return "conq"
	case strings.Contains(s, "_bttl") || strings.Contains(s, "battle"):
		return "bttl"
	case strings.Contains(s, "_bto") || strings.Contains(s, "break"):
		return "bto"
	default:
		return "other"
	}
}

func normalizeHeaderBattleType(diff byte, raw string) string {
	switch diff & 0x03 {
	case 0:
		return "arcade"
	case 1:
		return "realistic"
	case 2:
		return "simulator"
	}
	if raw != "" {
		return strings.ToLower(raw)
	}
	return fmt.Sprintf("mode_%d", diff)
}

type importLocalRequest struct {
	Path string `json:"path"`
}

func (s *Server) handleImportLocal(w http.ResponseWriter, r *http.Request) {
	var req importLocalRequest
	if err := decodeJSONBody(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, fmt.Sprintf("invalid JSON body: %v", err))
		return
	}
	filePath := strings.TrimSpace(req.Path)
	if filePath == "" {
		writeError(w, http.StatusBadRequest, "path is required")
		return
	}
	if !strings.EqualFold(filepath.Ext(filePath), ".wrpl") {
		writeError(w, http.StatusBadRequest, "file must have a .wrpl extension")
		return
	}
	info, err := os.Stat(filePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeError(w, http.StatusNotFound, "replay file not found")
			return
		}
		writeError(w, http.StatusBadRequest, fmt.Sprintf("stat replay file: %v", err))
		return
	}
	if info.IsDir() {
		writeError(w, http.StatusBadRequest, "path must point to a .wrpl file, not a directory")
		return
	}

	rec, err := parser.ParsePath(filePath)
	if err != nil {
		writeError(w, http.StatusUnprocessableEntity, fmt.Sprintf("parse local replay: %v", err))
		return
	}
	rec.Source = "client_local"
	rec.IsServerReplay = false

	// If a server replay with the same SessionID already exists, store the client replay under "<session_id>_local"
	// so both server and local replays of the same match can be compared side-by-side.
	if existing, gerr := s.Store.Get(rec.SessionID); gerr == nil && existing != nil && existing.IsServerReplay {
		rec.SessionID = rec.SessionID + "_local"
	}

	if s.Maps != nil {
		s.Maps.EnrichBattle(rec)
	}

	if err := s.Store.Save(rec); err != nil {
		writeError(w, http.StatusInternalServerError, fmt.Sprintf("save local battle: %v", err))
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"battle": rec.ToMeta(),
	})
}

func isGroundMission(missionFile, levelID string) bool {
	m := strings.ToLower(strings.ReplaceAll(missionFile, "\\", "/"))
	if strings.Contains(m, "/tanks/") || strings.Contains(m, "tank_") {
		return true
	}
	if strings.Contains(m, "/planes/") || strings.Contains(m, "/ships/") || strings.Contains(m, "_bfd") {
		return false
	}
	return strings.HasPrefix(strings.ToLower(levelID), "avg_")
}

type importLocalBatchRequest struct {
	Paths        []string `json:"paths,omitempty"`
	Dir          string   `json:"dir,omitempty"`
	LevelID      string   `json:"level_id,omitempty"`
	BattleType   string   `json:"battle_type,omitempty"`
	TanksOnly    bool     `json:"tanks_only,omitempty"`
	SkipExisting bool     `json:"skip_existing,omitempty"`
}

func (s *Server) handleImportLocalBatch(w http.ResponseWriter, r *http.Request) {
	var req importLocalBatchRequest
	if err := decodeJSONBody(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, fmt.Sprintf("invalid JSON body: %v", err))
		return
	}

	targetPaths := make([]string, 0, len(req.Paths))
	if len(req.Paths) > 0 {
		for _, p := range req.Paths {
			p = strings.TrimSpace(p)
			if p != "" && strings.EqualFold(filepath.Ext(p), ".wrpl") {
				targetPaths = append(targetPaths, p)
			}
		}
	} else {
		dir := strings.TrimSpace(req.Dir)
		if dir == "" {
			dir = detectDefaultLocalReplaysDir()
		}
		if dir == "" {
			writeError(w, http.StatusBadRequest, `dir is required (укажите путь к папке War Thunder\Replays)`)
			return
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			writeError(w, http.StatusBadRequest, fmt.Sprintf("read local replays dir: %v", err))
			return
		}
		levelFilter := strings.ToLower(strings.TrimSpace(req.LevelID))
		btFilter := strings.ToLower(strings.TrimSpace(req.BattleType))
		for _, e := range entries {
			if e.IsDir() || !strings.EqualFold(filepath.Ext(e.Name()), ".wrpl") {
				continue
			}
			full := filepath.Join(dir, e.Name())
			hdrInfo, ok := quickReadWRPLHeader(full)
			if !ok {
				continue
			}
			if levelFilter != "" && !strings.EqualFold(hdrInfo.LevelID, levelFilter) {
				continue
			}
			if btFilter != "" && !strings.EqualFold(hdrInfo.BattleType, btFilter) {
				continue
			}
			if req.TanksOnly && !isGroundMission(hdrInfo.MissionFile, hdrInfo.LevelID) {
				continue
			}
			targetPaths = append(targetPaths, full)
		}
	}

	existingSessions := make(map[string]bool)
	if req.SkipExisting {
		for _, b := range s.Store.List(store.ListFilter{}) {
			existingSessions[b.SessionID] = true
			existingSessions[strings.TrimSuffix(b.SessionID, "_local")] = true
		}
	}

	imported := make([]model.BattleMeta, 0, len(targetPaths))
	skipped := 0
	var errs []string

	for _, filePath := range targetPaths {
		if req.SkipExisting {
			if hdrInfo, ok := quickReadWRPLHeader(filePath); ok && hdrInfo.SessionID != "" && existingSessions[hdrInfo.SessionID] {
				skipped++
				continue
			}
		}
		rec, err := parser.ParsePath(filePath)
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", filepath.Base(filePath), err))
			continue
		}
		rec.Source = "client_local"
		rec.IsServerReplay = false
		if existing, gerr := s.Store.Get(rec.SessionID); gerr == nil && existing != nil && existing.IsServerReplay {
			rec.SessionID = rec.SessionID + "_local"
		}
		if s.Maps != nil {
			s.Maps.EnrichBattle(rec)
		}
		if err := s.Store.Save(rec); err != nil {
			errs = append(errs, fmt.Sprintf("%s: save: %v", filepath.Base(filePath), err))
			continue
		}
		imported = append(imported, rec.ToMeta())
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"imported": imported,
		"skipped":  skipped,
		"errors":   errs,
	})
}

// OverlayRequest configures a multi-battle world-meter overlay & heatmap query.
type OverlayRequest struct {
	LevelID     string   `json:"level_id"`
	SessionIDs  []string `json:"session_ids"`
	PlayerName  string   `json:"player_name"`
	TeamFilter  int      `json:"team_filter"` // 0 = all, 1 = team 1, 2 = team 2
	MissionMode string   `json:"mission_mode,omitempty"` // "" | "dom" | "conq" | "bttl" | "bto" | "other"
	Vehicles    []string `json:"vehicles,omitempty"`     // match battles where target player used ANY of these vehicle IDs
	TMin        *float64 `json:"t_min"`
	TMax        *float64 `json:"t_max"`
	HeatmapGrid int      `json:"heatmap_grid"`
}

type OverlayPlayerTrack struct {
	SessionID      string             `json:"session_id"`
	StartTime      int64              `json:"start_time"`
	DurationSec    float64            `json:"duration_sec"`
	MissionFile    string             `json:"mission_file"`
	MissionMode    string             `json:"mission_mode,omitempty"`
	Source         string             `json:"source,omitempty"`
	IsServerReplay bool               `json:"is_server_replay"`
	Result         string             `json:"result,omitempty"`
	Team           int                `json:"team"`
	PlayerUID      string             `json:"player_uid,omitempty"`
	PlayerName     string             `json:"player_name"`
	RealName       string             `json:"real_name,omitempty"`
	Kills          int                `json:"kills"`
	GroundKills    int                `json:"ground_kills,omitempty"`
	AirKills       int                `json:"air_kills,omitempty"`
	NavalKills     int                `json:"naval_kills,omitempty"`
	Deaths         int                `json:"deaths"`
	Assists        int                `json:"assists"`
	Captures       int                `json:"captures"`
	Score          int                `json:"score,omitempty"`
	Vehicles       []string           `json:"vehicles,omitempty"`
	VehicleClasses []string           `json:"vehicle_classes,omitempty"`
	Points         []model.TrackPoint `json:"points"`
}

type OverlayEvent struct {
	SessionID      string  `json:"session_id"`
	T              float32 `json:"t"`
	Type           string  `json:"type"`
	ActorUID       string  `json:"actor_uid,omitempty"`
	ActorName      string  `json:"actor_name,omitempty"`
	TargetUID      string  `json:"target_uid,omitempty"`
	TargetName     string  `json:"target_name,omitempty"`
	IsTargetActor  bool    `json:"is_target_actor,omitempty"`
	IsTargetVictim bool    `json:"is_target_victim,omitempty"`
	X              float32 `json:"x"`
	Y              float32 `json:"y,omitempty"`
	Z              float32 `json:"z"`
	ActorX         float32 `json:"actor_x,omitempty"`
	ActorY         float32 `json:"actor_y,omitempty"`
	ActorZ         float32 `json:"actor_z,omitempty"`
	HasActorPos    bool    `json:"has_actor_pos,omitempty"`
	LaunchT        float32 `json:"launch_t,omitempty"`
	IsAirWeapon    bool    `json:"is_air_weapon,omitempty"`
	Weapon         string  `json:"weapon,omitempty"`
	ProjectileID   string  `json:"projectile_id,omitempty"`
	Text           string  `json:"text,omitempty"`
}

type OverlayProjectileTrack struct {
	SessionID     string                  `json:"session_id"`
	ID            string                  `json:"id"`
	Kind          string                  `json:"kind"`
	OwnerUID      string                  `json:"owner_uid,omitempty"`
	OwnerName     string                  `json:"owner_name,omitempty"`
	Team          int                     `json:"team,omitempty"`
	Weapon        string                  `json:"weapon,omitempty"`
	IsTargetOwner bool                    `json:"is_target_owner,omitempty"`
	LaunchT       float32                 `json:"launch_t"`
	EndT          float32                 `json:"end_t"`
	Points        []model.ProjectilePoint `json:"points"`
}

type OverlayHeatmap struct {
	GridSize   int             `json:"grid_size"`
	Bounds     model.MapBounds `json:"bounds"`
	Target     []int           `json:"target"`
	Allies     []int           `json:"allies"`
	Enemies    []int           `json:"enemies"`
	MaxTarget  int             `json:"max_target"`
	MaxAllies  int             `json:"max_allies"`
	MaxEnemies int             `json:"max_enemies"`
}

type OverlayResponse struct {
	LevelID               string                   `json:"level_id"`
	BattleCount           int                      `json:"battle_count"`
	MaxDurationSec        float64                  `json:"max_duration_sec"`
	ResolvedPlayerUID     string                   `json:"resolved_player_uid,omitempty"`
	AvailableMissionModes []string                 `json:"available_mission_modes,omitempty"`
	AvailableVehicles     []string                 `json:"available_vehicles,omitempty"`
	Bounds                model.MapBounds          `json:"bounds"`
	AirBounds             *model.MapBounds         `json:"air_bounds,omitempty"`
	Zones                 []model.MapZone          `json:"zones"`
	BattleAreas           [][][2]float64           `json:"battle_areas,omitempty"`
	ExcludeAreas          [][][2]float64           `json:"exclude_areas,omitempty"`
	Airfields             []model.Airfield         `json:"airfields,omitempty"`
	Helipads              []model.Helipad          `json:"helipads,omitempty"`
	PlayerTracks          []OverlayPlayerTrack     `json:"player_tracks"`
	Events                []OverlayEvent           `json:"events"`
	Projectiles           []OverlayProjectileTrack `json:"projectiles,omitempty"`
	Heatmap               OverlayHeatmap           `json:"heatmap"`
}

func (s *Server) handleOverlay(w http.ResponseWriter, r *http.Request) {
	var req OverlayRequest
	if err := decodeJSONBody(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, fmt.Sprintf("invalid JSON body: %v", err))
		return
	}
	levelID := strings.ToLower(strings.TrimSpace(req.LevelID))
	if levelID == "" {
		writeError(w, http.StatusBadRequest, "level_id is required")
		return
	}

	gridSize := req.HeatmapGrid
	if gridSize <= 0 {
		gridSize = 48
	}
	if gridSize < 8 {
		gridSize = 8
	} else if gridSize > 256 {
		gridSize = 256
	}

	tMin := 0.0
	if req.TMin != nil {
		tMin = *req.TMin
	}
	tMax := math.Inf(1)
	if req.TMax != nil {
		tMax = *req.TMax
	}

	// Collect candidate session IDs
	var sessionIDs []string
	if len(req.SessionIDs) > 0 {
		seen := make(map[string]bool, len(req.SessionIDs))
		for _, id := range req.SessionIDs {
			id = strings.TrimSpace(id)
			if id == "" || seen[id] {
				continue
			}
			seen[id] = true
			sessionIDs = append(sessionIDs, id)
		}
	} else {
		metas := s.Store.List(store.ListFilter{LevelID: levelID})
		sessionIDs = make([]string, 0, len(metas))
		for _, m := range metas {
			sessionIDs = append(sessionIDs, m.SessionID)
		}
	}

	type matchedBattle struct {
		rec    *model.BattleRecord
		target *model.PlayerSummary
	}

	playerQuery := strings.TrimSpace(req.PlayerName)

	// Load candidate battles first so we can resolve a canonical UID across anonymized matches.
	loaded := make([]*model.BattleRecord, 0, len(sessionIDs))
	for _, sid := range sessionIDs {
		rec, err := s.Store.Get(sid)
		if err != nil {
			continue
		}
		if !strings.EqualFold(rec.LevelID, levelID) {
			continue
		}
		loaded = append(loaded, rec)
	}

	resolvedUID := s.resolveTargetPlayerUID(playerQuery, loaded)
	matched := make([]matchedBattle, 0, len(loaded))

	reqMissionMode := strings.ToLower(strings.TrimSpace(req.MissionMode))
	vehicleFilter := make(map[string]bool, len(req.Vehicles))
	for _, v := range req.Vehicles {
		nv := strings.ToLower(strings.TrimSpace(v))
		if nv != "" {
			vehicleFilter[nv] = true
		}
	}

	availableModeSet := make(map[string]bool, 8)
	vehicleFreq := make(map[string]int, 16)

	for _, rec := range loaded {
		backfillEventActorPositions(rec)
		var targetPlayer *model.PlayerSummary
		if playerQuery != "" || resolvedUID != "" {
			targetPlayer = findTargetPlayer(rec.Players, playerQuery, resolvedUID)
		}

		if req.TeamFilter == 1 || req.TeamFilter == 2 {
			if targetPlayer == nil || targetPlayer.Team != req.TeamFilter {
				continue
			}
		}

		mode := effectiveMissionMode(rec)
		if mode != "" {
			availableModeSet[mode] = true
		}
		if targetPlayer != nil {
			seenVeh := make(map[string]bool, len(targetPlayer.Vehicles))
			for _, v := range targetPlayer.Vehicles {
				nv := strings.ToLower(strings.TrimSpace(v))
				if nv != "" && !seenVeh[nv] {
					seenVeh[nv] = true
					vehicleFreq[nv]++
				}
			}
		}

		if reqMissionMode != "" && !strings.EqualFold(mode, reqMissionMode) {
			continue
		}
		if len(vehicleFilter) > 0 {
			if targetPlayer == nil || !playerHasAnyVehicle(targetPlayer, vehicleFilter) {
				continue
			}
		}

		matched = append(matched, matchedBattle{rec: rec, target: targetPlayer})
	}

	availableMissionModes := sortMissionModes(availableModeSet)
	availableVehicles := sortVehiclesByFrequency(vehicleFreq)

	// Sort matched battles newest StartTime first for predictable track ordering
	sort.Slice(matched, func(i, j int) bool {
		if matched[i].rec.StartTime != matched[j].rec.StartTime {
			return matched[i].rec.StartTime > matched[j].rec.StartTime
		}
		return matched[i].rec.SessionID > matched[j].rec.SessionID
	})

	// Resolve world-meter bounds & static zones (catalog/cached map metadata preferred, else first battle, else defaults)
	mapMeta := s.Maps.GetMetaForMission(levelID, "")
	bounds := mapMeta.Bounds
	if mapMeta.Source == "default" {
		for _, mb := range matched {
			b := mb.rec.Bounds
			if b.MapMax[0] > b.MapMin[0] && b.MapMax[1] > b.MapMin[1] {
				bounds = b
				break
			}
		}
	}
	if bounds.MapMax[0] <= bounds.MapMin[0] || bounds.MapMax[1] <= bounds.MapMin[1] {
		bounds = parser.DefaultMapBounds(levelID)
	}

	zones := make([]model.MapZone, 0)
	if len(mapMeta.Zones) > 0 {
		zones = append(zones, mapMeta.Zones...)
	} else {
		for _, mb := range matched {
			if len(mb.rec.Zones) > 0 {
				zones = append(zones, mb.rec.Zones...)
				break
			}
		}
	}

	spanX := bounds.MapMax[0] - bounds.MapMin[0]
	spanZ := bounds.MapMax[1] - bounds.MapMin[1]

	totalCells := gridSize * gridSize
	hmTarget := make([]int, totalCells)
	hmAllies := make([]int, totalCells)
	hmEnemies := make([]int, totalCells)
	maxTarget, maxAllies, maxEnemies := 0, 0, 0

	playerTracks := make([]OverlayPlayerTrack, 0, len(matched))
	events := make([]OverlayEvent, 0)
	projectiles := make([]OverlayProjectileTrack, 0)
	maxDurationSec := 0.0

	for _, mb := range matched {
		rec := mb.rec
		if rec.DurationSec > maxDurationSec {
			maxDurationSec = rec.DurationSec
		}

		// Index players by UID
		playersByUID := make(map[string]model.PlayerSummary, len(rec.Players))
		for _, p := range rec.Players {
			playersByUID[p.UID] = p
		}

		targetUID := ""
		targetTeam := 0
		if mb.target != nil {
			targetUID = mb.target.UID
			targetTeam = mb.target.Team
		}

		// Target player track within [tMin, tMax]
		if mb.target != nil {
			rawPts := rec.Tracks[targetUID]
			pts := make([]model.TrackPoint, 0, len(rawPts))
			for _, pt := range rawPts {
				ft := float64(pt.T)
				if ft >= tMin && ft <= tMax {
					pts = append(pts, pt)
				}
			}
			if len(pts) > 0 {
				if lastT := float64(pts[len(pts)-1].T); lastT > maxDurationSec {
					maxDurationSec = lastT
				}
			}
			// Always include the battle track entry (even if 0 track points in window) so stats stay visible
			displayName := mb.target.Name
			if mb.target.RealName != "" {
				displayName = mb.target.RealName
			}
			playerTracks = append(playerTracks, OverlayPlayerTrack{
				SessionID:      rec.SessionID,
				StartTime:      rec.StartTime,
				DurationSec:    rec.DurationSec,
				MissionFile:    rec.MissionFile,
				MissionMode:    effectiveMissionMode(rec),
				Source:         rec.Source,
				IsServerReplay: rec.IsServerReplay,
				Result:         rec.Result,
				Team:           mb.target.Team,
				PlayerUID:      mb.target.UID,
				PlayerName:     displayName,
				RealName:       mb.target.RealName,
				Kills:          mb.target.Kills,
				GroundKills:    mb.target.GroundKills,
				AirKills:       mb.target.AirKills,
				NavalKills:     mb.target.NavalKills,
				Deaths:         mb.target.Deaths,
				Assists:        mb.target.Assists,
				Captures:       mb.target.Captures,
				Score:          mb.target.Score,
				Vehicles:       mb.target.Vehicles,
				VehicleClasses: mb.target.VehicleClasses,
				Points:         pts,
			})
		}

		// Battle events within [tMin, tMax] + deduplicated kill count fallback for legacy stored battles
		type evKillKey struct {
			actor  string
			target string
		}
		lastKillT := make(map[evKillKey]float32)
		targetEventKills := 0

		for _, ev := range rec.Events {
			isActor := targetUID != "" && (ev.ActorUID == targetUID ||
				(ev.ActorUID == "" && mb.target != nil && strings.EqualFold(ev.ActorName, mb.target.Name)))
			isVictim := targetUID != "" && (ev.TargetUID == targetUID ||
				(ev.TargetUID == "" && mb.target != nil && strings.EqualFold(ev.Target, mb.target.Name)))
			if ev.Type == "kill" && isActor && !isVictim {
				dk := evKillKey{actor: ev.ActorUID, target: ev.TargetUID}
				if prevT, ok := lastKillT[dk]; !ok || math.Abs(float64(ev.T-prevT)) > 1.5 {
					lastKillT[dk] = ev.T
					targetEventKills++
				}
			}

			ft := float64(ev.T)
			if ft < tMin || ft > tMax {
				continue
			}
			actorName := ev.ActorName
			if isActor && mb.target != nil && mb.target.RealName != "" {
				actorName = mb.target.RealName
			}
			targetName := ev.Target
			if isVictim && mb.target != nil && mb.target.RealName != "" {
				targetName = mb.target.RealName
			}
			events = append(events, OverlayEvent{
				SessionID:      rec.SessionID,
				T:              ev.T,
				Type:           ev.Type,
				ActorUID:       ev.ActorUID,
				ActorName:      actorName,
				TargetUID:      ev.TargetUID,
				TargetName:     targetName,
				IsTargetActor:  isActor,
				IsTargetVictim: isVictim,
				X:              ev.X,
				Y:              ev.Y,
				Z:              ev.Z,
				ActorX:         ev.ActorX,
				ActorY:         ev.ActorY,
				ActorZ:         ev.ActorZ,
				HasActorPos:    ev.HasActorPos,
				LaunchT:        ev.LaunchT,
				IsAirWeapon:    ev.IsAirWeapon,
				Weapon:         ev.Weapon,
				ProjectileID:   ev.ProjectileID,
				Text:           ev.Text,
			})
		}

		for _, p := range rec.Projectiles {
			if float64(p.EndT) < tMin || float64(p.LaunchT) > tMax || len(p.Points) == 0 {
				continue
			}
			isTargetOwner := targetUID != "" && p.OwnerUID == targetUID
			ownerName := p.OwnerName
			if isTargetOwner && mb.target != nil && mb.target.RealName != "" {
				ownerName = mb.target.RealName
			}
			pts := append([]model.ProjectilePoint(nil), p.Points...)
			projectiles = append(projectiles, OverlayProjectileTrack{
				SessionID:     rec.SessionID,
				ID:            p.ID,
				Kind:          p.Kind,
				OwnerUID:      p.OwnerUID,
				OwnerName:     ownerName,
				Team:          p.Team,
				Weapon:        p.Weapon,
				IsTargetOwner: isTargetOwner,
				LaunchT:       p.LaunchT,
				EndT:          p.EndT,
				Points:        pts,
			})
		}

		// Legacy battles stored before the groundKills+airKills parser fix had groundKills=0 and airKills=0;
		// backfill their kill total from deduplicated kill-stream events so multi-battle stats stay accurate.
		if mb.target != nil && len(playerTracks) > 0 && playerTracks[len(playerTracks)-1].SessionID == rec.SessionID {
			last := &playerTracks[len(playerTracks)-1]
			if last.GroundKills == 0 && last.AirKills == 0 && targetEventKills > last.Kills {
				last.Kills = targetEventKills
			}
		}

		// Accumulate heatmap strictly in world meters -> row-major grid
		// row 0 = North (+Z top), col 0 = West (-X left), matching screen projection.
		for uid, pts := range rec.Tracks {
			bucket := 0 // 1=target, 2=allies, 3=enemies
			if targetUID != "" && uid == targetUID {
				bucket = 1
			} else if p, ok := playersByUID[uid]; ok {
				if targetTeam != 0 {
					if p.Team == targetTeam {
						bucket = 2
					} else {
						bucket = 3
					}
				} else {
					if p.Team == 1 {
						bucket = 2
					} else if p.Team == 2 {
						bucket = 3
					}
				}
			} else {
				continue
			}

			for _, pt := range pts {
				if !pt.Alive {
					continue
				}
				ft := float64(pt.T)
				if ft < tMin || ft > tMax {
					continue
				}
				u := (float64(pt.X) - bounds.MapMin[0]) / spanX
				v := (bounds.MapMax[1] - float64(pt.Z)) / spanZ
				if u < 0 || u > 1 || v < 0 || v > 1 {
					continue
				}
				col := int(math.Floor(u * float64(gridSize)))
				if col >= gridSize {
					col = gridSize - 1
				}
				row := int(math.Floor(v * float64(gridSize)))
				if row >= gridSize {
					row = gridSize - 1
				}
				idx := row*gridSize + col

				switch bucket {
				case 1:
					hmTarget[idx]++
					if hmTarget[idx] > maxTarget {
						maxTarget = hmTarget[idx]
					}
				case 2:
					hmAllies[idx]++
					if hmAllies[idx] > maxAllies {
						maxAllies = hmAllies[idx]
					}
				case 3:
					hmEnemies[idx]++
					if hmEnemies[idx] > maxEnemies {
						maxEnemies = hmEnemies[idx]
					}
				}
			}
		}
	}

	sort.Slice(events, func(i, j int) bool {
		if events[i].T != events[j].T {
			return events[i].T < events[j].T
		}
		return events[i].SessionID < events[j].SessionID
	})

	sort.Slice(projectiles, func(i, j int) bool {
		if projectiles[i].LaunchT != projectiles[j].LaunchT {
			return projectiles[i].LaunchT < projectiles[j].LaunchT
		}
		if projectiles[i].SessionID != projectiles[j].SessionID {
			return projectiles[i].SessionID < projectiles[j].SessionID
		}
		return projectiles[i].ID < projectiles[j].ID
	})

	resp := OverlayResponse{
		LevelID:               levelID,
		BattleCount:           len(matched),
		MaxDurationSec:        maxDurationSec,
		ResolvedPlayerUID:     resolvedUID,
		AvailableMissionModes: availableMissionModes,
		AvailableVehicles:     availableVehicles,
		Bounds:                bounds,
		AirBounds:             mapMeta.AirBounds,
		Zones:                 zones,
		BattleAreas:           mapMeta.BattleAreas,
		ExcludeAreas:          mapMeta.ExcludeAreas,
		Airfields:             mapMeta.Airfields,
		Helipads:              mapMeta.Helipads,
		PlayerTracks:          playerTracks,
		Events:                events,
		Projectiles:           projectiles,
		Heatmap: OverlayHeatmap{
			GridSize:   gridSize,
			Bounds:     bounds,
			Target:     hmTarget,
			Allies:     hmAllies,
			Enemies:    hmEnemies,
			MaxTarget:  maxTarget,
			MaxAllies:  maxAllies,
			MaxEnemies: maxEnemies,
		},
	}
	writeJSON(w, http.StatusOK, resp)
}

// resolveTargetPlayerUID resolves a player query (nick or UID) to a canonical account UID
// so battles where War Thunder nickname anonymization was active still match the same player.
func (s *Server) resolveTargetPlayerUID(query string, loaded []*model.BattleRecord) string {
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		return ""
	}
	// 1. Direct match in loaded battles (exact UID / RealName / Name, then AuthorName)
	for _, rec := range loaded {
		if rec.AuthorUID != "" && strings.EqualFold(rec.AuthorName, q) {
			return rec.AuthorUID
		}
		for _, p := range rec.Players {
			if strings.EqualFold(p.UID, q) || strings.EqualFold(p.RealName, q) || strings.EqualFold(p.Name, q) {
				if p.UID != "" {
					return p.UID
				}
			}
		}
	}
	// 2. Fast index scan across all stored battles for AuthorName -> AuthorUID
	for _, meta := range s.Store.List(store.ListFilter{}) {
		if meta.AuthorUID != "" && (strings.EqualFold(meta.AuthorName, q) || strings.EqualFold(meta.AuthorUID, q)) {
			return meta.AuthorUID
		}
	}
	// 3. Fallback: scan stored battles matching PlayerName for exact match -> UID
	for _, meta := range s.Store.List(store.ListFilter{Player: query}) {
		if meta.AuthorUID != "" && strings.Contains(strings.ToLower(meta.AuthorName), q) {
			return meta.AuthorUID
		}
		rec, err := s.Store.Get(meta.SessionID)
		if err != nil {
			continue
		}
		for _, p := range rec.Players {
			if strings.EqualFold(p.RealName, q) || strings.EqualFold(p.Name, q) {
				if p.UID != "" {
					return p.UID
				}
			}
		}
	}
	return ""
}

func findTargetPlayer(players []model.PlayerSummary, query string, resolvedUID string) *model.PlayerSummary {
	if resolvedUID != "" {
		for i := range players {
			if players[i].UID == resolvedUID {
				p := players[i]
				return &p
			}
		}
	}
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		return nil
	}
	for i := range players {
		if strings.EqualFold(players[i].RealName, q) || strings.EqualFold(players[i].Name, q) || strings.EqualFold(players[i].UID, q) {
			p := players[i]
			return &p
		}
	}
	for i := range players {
		if (players[i].RealName != "" && strings.Contains(strings.ToLower(players[i].RealName), q)) ||
			strings.Contains(strings.ToLower(players[i].Name), q) {
			p := players[i]
			return &p
		}
	}
	return nil
}

func effectiveMissionMode(rec *model.BattleRecord) string {
	if rec == nil {
		return ""
	}
	if m := strings.ToLower(strings.TrimSpace(rec.MissionMode)); m != "" {
		return m
	}
	return inferHeaderMissionMode(rec.MissionFile, rec.BattleType)
}

func playerHasAnyVehicle(p *model.PlayerSummary, filter map[string]bool) bool {
	if p == nil || len(filter) == 0 {
		return false
	}
	for _, v := range p.Vehicles {
		if filter[strings.ToLower(strings.TrimSpace(v))] {
			return true
		}
	}
	return false
}

func sortMissionModes(modeSet map[string]bool) []string {
	if len(modeSet) == 0 {
		return nil
	}
	order := []string{"dom", "conq", "bttl", "bto", "other"}
	out := make([]string, 0, len(modeSet))
	seen := make(map[string]bool, len(modeSet))
	for _, m := range order {
		if modeSet[m] {
			out = append(out, m)
			seen[m] = true
		}
	}
	var extras []string
	for m := range modeSet {
		if !seen[m] {
			extras = append(extras, m)
		}
	}
	sort.Strings(extras)
	return append(out, extras...)
}

func sortVehiclesByFrequency(freq map[string]int) []string {
	if len(freq) == 0 {
		return nil
	}
	out := make([]string, 0, len(freq))
	for v := range freq {
		out = append(out, v)
	}
	sort.Slice(out, func(i, j int) bool {
		if freq[out[i]] != freq[out[j]] {
			return freq[out[i]] > freq[out[j]]
		}
		return out[i] < out[j]
	})
	return out
}

// backfillEventActorPositions populates missing actor shot/launch coordinates on
// legacy BattleRecord files saved before actor coordinate extraction existed.
func backfillEventActorPositions(rec *model.BattleRecord) {
	if rec == nil || len(rec.Events) == 0 || len(rec.Tracks) == 0 {
		return
	}
	playersByUID := make(map[string]model.PlayerSummary, len(rec.Players))
	for _, p := range rec.Players {
		playersByUID[p.UID] = p
	}
	for i := range rec.Events {
		ev := &rec.Events[i]
		if ev.Type != "kill" || ev.HasActorPos || ev.ActorUID == "" || ev.ActorUID == ev.TargetUID {
			continue
		}
		ax, ay, az, vc, ok := parser.SampleTrackState(rec.Tracks[ev.ActorUID], ev.T)
		if !ok {
			continue
		}
		dx := float64(ax - ev.X)
		dz := float64(az - ev.Z)
		if dx*dx+dz*dz <= 25.0 { // <= 5m: likely zero-length or fallback position
			continue
		}
		if vc == "" {
			if ps, exists := playersByUID[ev.ActorUID]; exists {
				vc = ps.VehicleClass
			}
		}
		ev.ActorX = ax
		ev.ActorY = ay
		ev.ActorZ = az
		ev.HasActorPos = true
		ev.LaunchT = ev.T
		ev.IsAirWeapon = parser.IsAirClass(vc) || parser.IsAirOrdnanceWeapon(ev.Weapon)
	}
}

func (s *Server) handleListMaps(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"maps": s.Maps.List(),
	})
}

func (s *Server) handleGetMapMeta(w http.ResponseWriter, r *http.Request) {
	levelID := r.PathValue("level_id")
	missionFile := r.URL.Query().Get("mission_file")
	meta := s.Maps.GetMetaForMission(levelID, missionFile)
	writeJSON(w, http.StatusOK, meta)
}

func (s *Server) handleGetMapImage(w http.ResponseWriter, r *http.Request) {
	levelID := r.PathValue("level_id")
	kind := r.URL.Query().Get("kind")
	img, contentType, err := s.Maps.GetImageByKind(levelID, kind)
	if err != nil {
		if errors.Is(err, maps.ErrImageNotFound) {
			writeError(w, http.StatusNotFound, "map image not found")
			return
		}
		if errors.Is(err, maps.ErrInvalidLevel) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "public, max-age=300")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(img)
}

type harvestMapRequest struct {
	LevelID string `json:"level_id"`
	BaseURL string `json:"base_url,omitempty"`
}

func (s *Server) handleHarvestMap(w http.ResponseWriter, r *http.Request) {
	var req harvestMapRequest
	if err := decodeJSONBody(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, fmt.Sprintf("invalid JSON body: %v", err))
		return
	}
	if strings.TrimSpace(req.LevelID) == "" {
		writeError(w, http.StatusBadRequest, "level_id is required")
		return
	}

	meta, err := s.Maps.HarvestFromLocalWT(r.Context(), req.LevelID, req.BaseURL)
	if err != nil {
		if errors.Is(err, maps.ErrInvalidLevel) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, meta)
}

func (s *Server) handleUploadMap(w http.ResponseWriter, r *http.Request) {
	levelID := r.PathValue("level_id")
	if err := r.ParseMultipartForm(32 << 20); err != nil {
		writeError(w, http.StatusBadRequest, fmt.Sprintf("parse multipart form: %v", err))
		return
	}
	if r.MultipartForm != nil {
		defer r.MultipartForm.RemoveAll()
	}

	file, hdr, err := r.FormFile("image")
	if err != nil {
		writeError(w, http.StatusBadRequest, fmt.Sprintf("missing multipart field 'image': %v", err))
		return
	}
	defer file.Close()

	imgBytes, err := io.ReadAll(io.LimitReader(file, 32<<20))
	if err != nil {
		writeError(w, http.StatusBadRequest, fmt.Sprintf("read image: %v", err))
		return
	}

	var boundsPtr *model.MapBounds
	minXStr := strings.TrimSpace(r.FormValue("map_min_x"))
	minZStr := strings.TrimSpace(r.FormValue("map_min_z"))
	maxXStr := strings.TrimSpace(r.FormValue("map_max_x"))
	maxZStr := strings.TrimSpace(r.FormValue("map_max_z"))

	if minXStr != "" || minZStr != "" || maxXStr != "" || maxZStr != "" {
		minX, err1 := strconv.ParseFloat(minXStr, 64)
		minZ, err2 := strconv.ParseFloat(minZStr, 64)
		maxX, err3 := strconv.ParseFloat(maxXStr, 64)
		maxZ, err4 := strconv.ParseFloat(maxZStr, 64)
		if err1 != nil || err2 != nil || err3 != nil || err4 != nil {
			writeError(w, http.StatusBadRequest, "map_min_x, map_min_z, map_max_x, map_max_z must all be valid numbers")
			return
		}
		boundsPtr = &model.MapBounds{
			MapMin: [2]float64{minX, minZ},
			MapMax: [2]float64{maxX, maxZ},
		}
	}

	meta, err := s.Maps.SaveUpload(levelID, imgBytes, filepath.Ext(hdr.Filename), boundsPtr)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, meta)
}

func (s *Server) handleRootOrStatic(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") || r.URL.Path == "/api" {
		writeError(w, http.StatusNotFound, "API endpoint not found")
		return
	}

	if s.StaticDir == "" {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	info, err := os.Stat(s.StaticDir)
	if err != nil || !info.IsDir() {
		writeError(w, http.StatusNotFound, "frontend static directory not built")
		return
	}

	cleaned := path.Clean("/" + r.URL.Path)
	rel := strings.TrimPrefix(cleaned, "/")
	if rel != "" {
		candidate := filepath.Join(s.StaticDir, filepath.FromSlash(rel))
		if st, serr := os.Stat(candidate); serr == nil && !st.IsDir() {
			http.ServeFile(w, r, candidate)
			return
		}
	}

	indexPath := filepath.Join(s.StaticDir, "index.html")
	if _, err := os.Stat(indexPath); err != nil {
		writeError(w, http.StatusNotFound, "index.html not found")
		return
	}
	http.ServeFile(w, r, indexPath)
}

func decodeJSONBody(r *http.Request, dst any) error {
	defer r.Body.Close()
	dec := json.NewDecoder(io.LimitReader(r.Body, 4<<20))
	return dec.Decode(dst)
}

func decodeJSONBodyOptional(r *http.Request, dst any) error {
	defer r.Body.Close()
	data, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
	if err != nil {
		return err
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		return nil
	}
	return json.Unmarshal(data, dst)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{
		"error": msg,
	})
}
