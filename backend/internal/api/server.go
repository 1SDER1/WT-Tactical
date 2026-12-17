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
	APIVersion             = "0.1.0"
	DefaultLocalReplaysDir = `E:\WarThunder\Replays`
	maxLocalReplaysListed  = 60
	wrplV2HeaderBytes      = 1234
)

// Server exposes the War Thunder Replay Analyzer REST API and optional SPA static assets.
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
	FileName    string `json:"filename"`
	Path        string `json:"path"`
	SessionID   string `json:"session_id"`
	LevelID     string `json:"level_id"`
	MissionFile string `json:"mission_file"`
	MissionMode string `json:"mission_mode"`
	BattleType  string `json:"battle_type"`
	IsServer    bool   `json:"is_server"`
	StartTime   int64  `json:"start_time,omitempty"`
	SizeBytes   int64  `json:"size_bytes"`
	ModifiedAt  int64  `json:"modified_at"`
}

func (s *Server) handleListLocalReplays(w http.ResponseWriter, r *http.Request) {
	dir := strings.TrimSpace(r.URL.Query().Get("dir"))
	if dir == "" {
		dir = DefaultLocalReplaysDir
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

// OverlayRequest configures a multi-battle world-meter overlay & heatmap query.
type OverlayRequest struct {
	LevelID     string   `json:"level_id"`
	SessionIDs  []string `json:"session_ids"`
	PlayerName  string   `json:"player_name"`
	TeamFilter  int      `json:"team_filter"` // 0 = all, 1 = team 1, 2 = team 2
	TMin        *float64 `json:"t_min"`
	TMax        *float64 `json:"t_max"`
	HeatmapGrid int      `json:"heatmap_grid"`
}

type OverlayPlayerTrack struct {
	SessionID   string             `json:"session_id"`
	StartTime   int64              `json:"start_time"`
	MissionFile string             `json:"mission_file"`
	Team        int                `json:"team"`
	PlayerName  string             `json:"player_name"`
	Points      []model.TrackPoint `json:"points"`
}

type OverlayEvent struct {
	SessionID  string  `json:"session_id"`
	T          float32 `json:"t"`
	Type       string  `json:"type"`
	ActorName  string  `json:"actor_name,omitempty"`
	TargetName string  `json:"target_name,omitempty"`
	X          float32 `json:"x"`
	Z          float32 `json:"z"`
	Weapon     string  `json:"weapon,omitempty"`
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
	LevelID      string               `json:"level_id"`
	BattleCount  int                  `json:"battle_count"`
	Bounds       model.MapBounds      `json:"bounds"`
	AirBounds    *model.MapBounds     `json:"air_bounds,omitempty"`
	Zones        []model.MapZone      `json:"zones"`
	BattleAreas  [][][2]float64       `json:"battle_areas,omitempty"`
	ExcludeAreas [][][2]float64       `json:"exclude_areas,omitempty"`
	Airfields    []model.Airfield     `json:"airfields,omitempty"`
	Helipads     []model.Helipad      `json:"helipads,omitempty"`
	PlayerTracks []OverlayPlayerTrack `json:"player_tracks"`
	Events       []OverlayEvent       `json:"events"`
	Heatmap      OverlayHeatmap       `json:"heatmap"`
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

	matched := make([]matchedBattle, 0, len(sessionIDs))
	playerQuery := strings.TrimSpace(req.PlayerName)

	for _, sid := range sessionIDs {
		rec, err := s.Store.Get(sid)
		if err != nil {
			continue
		}
		if !strings.EqualFold(rec.LevelID, levelID) {
			continue
		}

		var targetPlayer *model.PlayerSummary
		if playerQuery != "" {
			targetPlayer = findTargetPlayer(rec.Players, playerQuery)
		}

		if req.TeamFilter == 1 || req.TeamFilter == 2 {
			if targetPlayer == nil || targetPlayer.Team != req.TeamFilter {
				continue
			}
		}

		matched = append(matched, matchedBattle{rec: rec, target: targetPlayer})
	}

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

	for _, mb := range matched {
		rec := mb.rec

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
			if rawPts, ok := rec.Tracks[targetUID]; ok {
				pts := make([]model.TrackPoint, 0, len(rawPts))
				for _, pt := range rawPts {
					ft := float64(pt.T)
					if ft >= tMin && ft <= tMax {
						pts = append(pts, pt)
					}
				}
				playerTracks = append(playerTracks, OverlayPlayerTrack{
					SessionID:   rec.SessionID,
					StartTime:   rec.StartTime,
					MissionFile: rec.MissionFile,
					Team:        mb.target.Team,
					PlayerName:  mb.target.Name,
					Points:      pts,
				})
			}
		}

		// Battle events within [tMin, tMax]
		for _, ev := range rec.Events {
			ft := float64(ev.T)
			if ft < tMin || ft > tMax {
				continue
			}
			events = append(events, OverlayEvent{
				SessionID:  rec.SessionID,
				T:          ev.T,
				Type:       ev.Type,
				ActorName:  ev.ActorName,
				TargetName: ev.Target,
				X:          ev.X,
				Z:          ev.Z,
				Weapon:     ev.Weapon,
			})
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

	resp := OverlayResponse{
		LevelID:      levelID,
		BattleCount:  len(matched),
		Bounds:       bounds,
		AirBounds:    mapMeta.AirBounds,
		Zones:        zones,
		BattleAreas:  mapMeta.BattleAreas,
		ExcludeAreas: mapMeta.ExcludeAreas,
		Airfields:    mapMeta.Airfields,
		Helipads:     mapMeta.Helipads,
		PlayerTracks: playerTracks,
		Events:       events,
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

func findTargetPlayer(players []model.PlayerSummary, query string) *model.PlayerSummary {
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		return nil
	}
	for i := range players {
		if strings.EqualFold(players[i].Name, q) {
			p := players[i]
			return &p
		}
	}
	for i := range players {
		if strings.Contains(strings.ToLower(players[i].Name), q) {
			p := players[i]
			return &p
		}
	}
	return nil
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
