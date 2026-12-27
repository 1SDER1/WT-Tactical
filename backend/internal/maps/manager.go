package maps

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"wt-replay-analyzer/internal/model"
	"wt-replay-analyzer/internal/parser"
)

const (
	DefaultRemoteMapBaseURL = "https://raw.githubusercontent.com/Sgambe33/WT-Plotter/main/assets/map_images"
	maxImageBytes           = 32 << 20 // 32 MiB safety limit
)

var (
	ErrImageNotFound     = errors.New("map image not found")
	ErrHeightmapNotFound = errors.New("map heightmap not found")
	ErrInvalidLevel      = errors.New("invalid level_id")
	validLevelRegex      = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,80}$`)
)

// MapAssetMeta describes minimap imagery, world-meter bounds, static zones, barriers, and airfields.
type MapAssetMeta struct {
	LevelID           string           `json:"level_id"`
	NameRU            string           `json:"name_ru,omitempty"`
	MissionFile       string           `json:"mission_file,omitempty"`
	MissionMode       string           `json:"mission_mode,omitempty"`
	SubmapLabel       string           `json:"submap_label,omitempty"`
	BattleAreaSpan    float64          `json:"battle_area_span,omitempty"`
	IsLargeLayout     bool             `json:"is_large_layout,omitempty"`
	UseAltMapCoord    bool             `json:"use_alt_map_coord,omitempty"`
	Bounds            model.MapBounds  `json:"bounds"`
	AirBounds         *model.MapBounds `json:"air_bounds,omitempty"`
	Zones             []model.MapZone  `json:"zones,omitempty"`
	BattleAreas       [][][2]float64   `json:"battle_areas,omitempty"`
	ExcludeAreas      [][][2]float64   `json:"exclude_areas,omitempty"`
	Airfields         []model.Airfield `json:"airfields,omitempty"`
	Helipads          []model.Helipad  `json:"helipads,omitempty"`
	HasImage          bool             `json:"has_image"`
	HasAirImage       bool             `json:"has_air_image"`
	ImageExt          string           `json:"image_ext,omitempty"`
	Source            string           `json:"source"`
	UpdatedAt         int64            `json:"updated_at,omitempty"`
	AvailableMissions []MissionBrief   `json:"available_missions,omitempty"`
}

// MissionBrief summarizes an available mission layout for a level.
type MissionBrief struct {
	MissionFile string `json:"mission_file"`
	ModeKind    string `json:"mode_kind"`
	CapCount    int    `json:"cap_count"`
}

type levelCatalogEntry struct {
	LevelID      string           `json:"level_id"`
	NameRU       string           `json:"name_ru,omitempty"`
	TankBounds   *model.MapBounds `json:"tank_bounds,omitempty"`
	AltBounds    *model.MapBounds `json:"alt_bounds,omitempty"`
	AirBounds    *model.MapBounds `json:"air_bounds,omitempty"`
	TankmapImage string           `json:"tankmap_image,omitempty"`
	MapImage     string           `json:"map_image,omitempty"`
}

type missionCatalogEntry struct {
	LevelID        string           `json:"level_id"`
	MissionFile    string           `json:"mission_file"`
	ModeKind       string           `json:"mode_kind"`
	SubmapLabel    string           `json:"submap_label,omitempty"`
	BattleAreaSpan float64          `json:"battle_area_span,omitempty"`
	IsLargeLayout  bool             `json:"is_large_layout,omitempty"`
	UseAltMapCoord bool             `json:"use_alt_map_coord"`
	CaptureZones   []model.MapZone  `json:"capture_zones"`
	Spawns         []model.MapZone  `json:"spawns"`
	BattleArea     [][][2]float64   `json:"battle_area"`
	ExcludeAreas   [][][2]float64   `json:"exclude_areas"`
	KillAreas      [][][2]float64   `json:"kill_areas"`
	Airfields      []model.Airfield `json:"airfields"`
	Helipads       []model.Helipad  `json:"helipads"`
}

type mapIndexFile struct {
	Maps []mapIndexEntry `json:"maps"`
}

type mapIndexEntry struct {
	Bounds []float64 `json:"bounds"`
	Image  string    `json:"image"`
	Kind   string    `json:"kind"`
	Level  string    `json:"level"`
}

// Manager manages minimap images, pre-built WT level/mission catalogs, and cached world-meter metadata.
type Manager struct {
	mu               sync.RWMutex
	dataDir          string
	mapsDir          string
	webpDir          string
	heightmapsDir    string
	catalogDir       string
	levels           map[string]*levelCatalogEntry
	missions         map[string]*missionCatalogEntry
	missionsByLevel  map[string][]*missionCatalogEntry
	mapIndex         map[string]mapIndexEntry
	HTTPClient       *http.Client
	RemoteMapBaseURL string
}

// New creates a Manager rooted at dataDir, loading any available catalogs under dataDir/catalog/.
func New(dataDir string) (*Manager, error) {
	if strings.TrimSpace(dataDir) == "" {
		return nil, errors.New("dataDir must not be empty")
	}
	mapsDir := filepath.Join(dataDir, "maps")
	if err := os.MkdirAll(mapsDir, 0o755); err != nil {
		return nil, fmt.Errorf("create maps dir: %w", err)
	}
	m := &Manager{
		dataDir:         dataDir,
		mapsDir:         mapsDir,
		webpDir:         filepath.Join(dataDir, "maps_webp"),
		heightmapsDir:   filepath.Join(dataDir, "heightmaps"),
		catalogDir:      filepath.Join(dataDir, "catalog"),
		levels:          make(map[string]*levelCatalogEntry),
		missions:        make(map[string]*missionCatalogEntry),
		missionsByLevel: make(map[string][]*missionCatalogEntry),
		mapIndex:        make(map[string]mapIndexEntry),
		HTTPClient: &http.Client{
			Timeout: 10 * time.Second,
		},
		RemoteMapBaseURL: DefaultRemoteMapBaseURL,
	}
	m.loadCatalogs()
	return m, nil
}

// CatalogStats returns loaded catalog counts (levels, missions, map index entries).
func (m *Manager) CatalogStats() (levelsCount, missionsCount, indexCount int) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return len(m.levels), len(m.missions), len(m.mapIndex)
}

func (m *Manager) loadCatalogs() {
	// 1. levels_catalog.json
	if data, err := os.ReadFile(filepath.Join(m.catalogDir, "levels_catalog.json")); err == nil {
		var raw map[string]levelCatalogEntry
		if json.Unmarshal(data, &raw) == nil {
			for k, v := range raw {
				lvl := sanitizeLevelID(v.LevelID)
				if lvl == "" {
					lvl = sanitizeLevelID(k)
				}
				if lvl == "" {
					continue
				}
				entry := v
				entry.LevelID = lvl
				if entry.TankmapImage != "" {
					entry.TankmapImage = ensureWebpExt(entry.TankmapImage)
				}
				if entry.MapImage != "" {
					entry.MapImage = ensureWebpExt(entry.MapImage)
				}
				m.levels[lvl] = &entry
			}
		}
	}

	// 2. map_index.json (233 entries mapping image -> bounds, kind, level)
	if data, err := os.ReadFile(filepath.Join(m.catalogDir, "map_index.json")); err == nil {
		var idx mapIndexFile
		if json.Unmarshal(data, &idx) == nil {
			for _, e := range idx.Maps {
				imgKey := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(e.Image)), ".webp")
				if imgKey != "" {
					m.mapIndex[imgKey] = e
				}
				lvl := sanitizeLevelID(e.Level)
				if lvl == "" || !validLevelRegex.MatchString(lvl) {
					continue
				}
				le, ok := m.levels[lvl]
				if !ok {
					le = &levelCatalogEntry{LevelID: lvl}
					m.levels[lvl] = le
				}
				var b *model.MapBounds
				if len(e.Bounds) == 4 && e.Bounds[2] > e.Bounds[0] && e.Bounds[3] > e.Bounds[1] {
					spanX := e.Bounds[2] - e.Bounds[0]
					spanZ := e.Bounds[3] - e.Bounds[1]
					b = &model.MapBounds{
						MapMin:    [2]float64{e.Bounds[0], e.Bounds[1]},
						MapMax:    [2]float64{e.Bounds[2], e.Bounds[3]},
						GridSteps: [2]float64{spanX / 10.0, spanZ / 10.0},
					}
				}
				switch strings.ToLower(strings.TrimSpace(e.Kind)) {
				case "tankmap":
					if le.TankBounds == nil && b != nil {
						le.TankBounds = b
					}
					if le.TankmapImage == "" && imgKey != "" {
						le.TankmapImage = ensureWebpExt(imgKey)
					}
				case "map":
					if le.AirBounds == nil && b != nil {
						le.AirBounds = b
					}
					if le.MapImage == "" && imgKey != "" {
						le.MapImage = ensureWebpExt(imgKey)
					}
				}
			}
		}
	}

	// 3. missions_catalog.json (469 ground missions)
	if data, err := os.ReadFile(filepath.Join(m.catalogDir, "missions_catalog.json")); err == nil {
		var raw map[string]missionCatalogEntry
		if json.Unmarshal(data, &raw) == nil {
			for k, v := range raw {
				entry := v
				normKey := normalizeMissionKey(entry.MissionFile)
				if normKey == "" {
					normKey = normalizeMissionKey(k)
				}
				if normKey == "" {
					continue
				}
				entry.MissionFile = normKey
				entry.LevelID = sanitizeLevelID(entry.LevelID)
				entry.ModeKind = strings.ToLower(strings.TrimSpace(entry.ModeKind))
				if entry.SubmapLabel == "" {
					entry.SubmapLabel = parser.InferSubmapLabel(entry.MissionFile, entry.LevelID)
				}
				ptr := &entry
				m.missions[normKey] = ptr
				if entry.LevelID != "" {
					m.missionsByLevel[entry.LevelID] = append(m.missionsByLevel[entry.LevelID], ptr)
				}
			}
			for lvl, list := range m.missionsByLevel {
				sort.Slice(list, func(i, j int) bool {
					return list[i].MissionFile < list[j].MissionFile
				})
				computeFallbackMissionLayoutStats(list)
				m.missionsByLevel[lvl] = list
			}
		}
	}
}

// List returns metadata for all cached custom maps and catalog levels, sorted by LevelID.
func (m *Manager) List() []MapAssetMeta {
	m.mu.RLock()
	defer m.mu.RUnlock()

	seen := make(map[string]bool)
	var levels []string

	if entries, err := os.ReadDir(m.mapsDir); err == nil {
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			lvl := strings.ToLower(e.Name())
			if !validLevelRegex.MatchString(lvl) || seen[lvl] {
				continue
			}
			seen[lvl] = true
			levels = append(levels, lvl)
		}
	}

	for lvl := range m.levels {
		if !validLevelRegex.MatchString(lvl) || seen[lvl] {
			continue
		}
		seen[lvl] = true
		levels = append(levels, lvl)
	}

	sort.Strings(levels)
	out := make([]MapAssetMeta, 0, len(levels))
	for _, lvl := range levels {
		out = append(out, m.getMetaForMissionLocked(lvl, ""))
	}
	return out
}

// GetMeta loads map metadata for levelID (using default mission if available), falling back to parser.DefaultMapBounds.
func (m *Manager) GetMeta(levelID string) MapAssetMeta {
	return m.GetMetaForMission(levelID, "")
}

// GetMetaForMission returns full metadata for (levelID, missionFile) including bounds, air bounds,
// capture/spawn zones, playable/excluded barriers, airfields, helipads, and image availability.
func (m *Manager) GetMetaForMission(levelID, missionFile string) MapAssetMeta {
	lvl := sanitizeLevelID(levelID)
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.getMetaForMissionLocked(lvl, missionFile)
}

func (m *Manager) getMetaForMissionLocked(lvl, missionFile string) MapAssetMeta {
	meta := MapAssetMeta{
		LevelID: lvl,
		Bounds:  parser.DefaultMapBounds(lvl),
		Source:  "default",
	}
	if !validLevelRegex.MatchString(lvl) {
		return meta
	}

	// Layer 1: Catalog metadata & pre-downloaded WebP imagery
	if le, ok := m.levels[lvl]; ok && le != nil {
		meta.NameRU = le.NameRU
		if le.AirBounds != nil && isValidBounds(*le.AirBounds) {
			ab := normalizeGridSteps(*le.AirBounds, lvl)
			meta.AirBounds = &ab
		}
		// Keep TankBounds rather than AltBounds because the tankmap WebP image is georeferenced to tank_bounds.
		if le.TankBounds != nil && isValidBounds(*le.TankBounds) {
			meta.Bounds = normalizeGridSteps(*le.TankBounds, lvl)
			meta.Source = "catalog"
		} else if le.AirBounds != nil && isValidBounds(*le.AirBounds) {
			meta.Bounds = normalizeGridSteps(*le.AirBounds, lvl)
			meta.Source = "catalog"
		}
		if m.findWebpImageLocked(lvl, "tankmap") != "" {
			meta.HasImage = true
			meta.ImageExt = ".webp"
			if meta.Source == "default" {
				meta.Source = "catalog"
			}
		}
		if m.findWebpImageLocked(lvl, "map") != "" {
			meta.HasAirImage = true
		}
	} else {
		// Even if level isn't in levels_catalog.json, check if a matching WebP exists on disk
		if m.findWebpImageLocked(lvl, "tankmap") != "" {
			meta.HasImage = true
			meta.ImageExt = ".webp"
			meta.Source = "catalog"
		}
		if m.findWebpImageLocked(lvl, "map") != "" {
			meta.HasAirImage = true
		}
	}

	// Layer 2: Higher-priority custom uploaded / localhost:8111 harvested overrides under dataDir/maps/<lvl>/
	levelDir := filepath.Join(m.mapsDir, lvl)
	metaPath := filepath.Join(levelDir, "meta.json")
	hasCustomZones := false
	if data, err := os.ReadFile(metaPath); err == nil {
		var custom MapAssetMeta
		if json.Unmarshal(data, &custom) == nil {
			if isValidBounds(custom.Bounds) {
				meta.Bounds = normalizeGridSteps(custom.Bounds, lvl)
			}
			if len(custom.Zones) > 0 {
				meta.Zones = cloneZones(custom.Zones)
				hasCustomZones = true
			}
			if custom.Source != "" {
				meta.Source = custom.Source
			} else {
				meta.Source = "local_file"
			}
			meta.UpdatedAt = custom.UpdatedAt
			if ext := findImageExt(levelDir, custom.ImageExt); ext != "" {
				meta.HasImage = true
				meta.ImageExt = ext
			}
		}
	} else if ext := findImageExt(levelDir, ""); ext != "" {
		meta.HasImage = true
		meta.ImageExt = ext
		meta.Source = "local_file"
	}

	// Layer 3: Mission geometry from missions_catalog.json
	if list := m.missionsByLevel[lvl]; len(list) > 0 {
		briefs := make([]MissionBrief, 0, len(list))
		for _, me := range list {
			briefs = append(briefs, MissionBrief{
				MissionFile: me.MissionFile,
				ModeKind:    me.ModeKind,
				CapCount:    len(me.CaptureZones),
			})
		}
		meta.AvailableMissions = briefs
	}

	if me := m.findMissionLocked(lvl, missionFile); me != nil {
		meta.MissionFile = me.MissionFile
		meta.MissionMode = me.ModeKind
		meta.SubmapLabel = me.SubmapLabel
		meta.BattleAreaSpan = me.BattleAreaSpan
		meta.IsLargeLayout = me.IsLargeLayout
		meta.UseAltMapCoord = me.UseAltMapCoord
		// Use catalog mission zones unless user explicitly harvested custom zones and no specific mission was requested
		if !hasCustomZones || strings.TrimSpace(missionFile) != "" {
			combined := make([]model.MapZone, 0, len(me.CaptureZones)+len(me.Spawns))
			combined = append(combined, me.CaptureZones...)
			combined = append(combined, me.Spawns...)
			if len(combined) > 0 {
				meta.Zones = combined
			}
		}
		if len(me.BattleArea) > 0 {
			meta.BattleAreas = clonePolygons(me.BattleArea)
		}
		if len(me.ExcludeAreas) > 0 {
			meta.ExcludeAreas = clonePolygons(me.ExcludeAreas)
		}
		if len(me.Airfields) > 0 {
			meta.Airfields = append([]model.Airfield(nil), me.Airfields...)
		}
		if len(me.Helipads) > 0 {
			meta.Helipads = append([]model.Helipad(nil), me.Helipads...)
		}
	}

	return meta
}

func (m *Manager) findMissionLocked(lvl, missionFile string) *missionCatalogEntry {
	if norm := normalizeMissionKey(missionFile); norm != "" {
		if me, ok := m.missions[norm]; ok {
			return me
		}
		// Fallback: match by mission basename within the same level
		wantBase := path.Base(norm)
		for _, me := range m.missionsByLevel[lvl] {
			if path.Base(me.MissionFile) == wantBase {
				return me
			}
		}
		// Fallback: match by normalized mission variant (handles night_/evening_/morning_/dusk_ prefixes)
		wantVariant := parser.NormalizeMissionVariant(missionFile, lvl)
		for _, me := range m.missionsByLevel[lvl] {
			if parser.NormalizeMissionVariant(me.MissionFile, lvl) == wantVariant {
				return me
			}
		}
	}

	list := m.missionsByLevel[lvl]
	if len(list) == 0 {
		return nil
	}
	// Prefer standard Domination mission with capture zones (avoiding aaa_/ctf_ variants when standard dom exists)
	for _, me := range list {
		base := path.Base(me.MissionFile)
		if me.ModeKind == "dom" && len(me.CaptureZones) > 0 && !strings.HasPrefix(base, "aaa_") && !strings.HasPrefix(base, "ctf_") {
			return me
		}
	}
	for _, me := range list {
		if me.ModeKind == "dom" {
			return me
		}
	}
	return list[0]
}

// GetImage reads the minimap image bytes and MIME content type for levelID (default kind="tankmap").
func (m *Manager) GetImage(levelID string) ([]byte, string, error) {
	return m.GetImageByKind(levelID, "tankmap")
}

// GetImageByKind returns map imagery for levelID where kind is "tankmap" (ground scale, default)
// or "map" (full aviation scale). For "map", if missing locally and known in catalog, attempts
// on-demand download from RemoteMapBaseURL and caches it in dataDir/maps_webp/.
func (m *Manager) GetImageByKind(levelID, kind string) ([]byte, string, error) {
	lvl, err := validateLevelID(levelID)
	if err != nil {
		return nil, "", err
	}
	normKind := strings.ToLower(strings.TrimSpace(kind))
	if normKind == "" {
		normKind = "tankmap"
	}

	if normKind == "map" {
		m.mu.RLock()
		localPath := m.findWebpImageLocked(lvl, "map")
		var remoteName string
		if le, ok := m.levels[lvl]; ok && le != nil && le.MapImage != "" {
			remoteName = ensureWebpExt(le.MapImage)
		}
		baseURL := strings.TrimRight(strings.TrimSpace(m.RemoteMapBaseURL), "/")
		m.mu.RUnlock()

		if localPath != "" {
			data, rerr := os.ReadFile(localPath)
			if rerr == nil && len(data) > 0 {
				return data, detectContentType(data, ".webp"), nil
			}
		}

		// On-demand fetch from WT-Plotter GitHub CDN when catalog knows the air map filename
		if remoteName != "" && baseURL != "" {
			ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
			defer cancel()
			data, ferr := m.httpGetBytes(ctx, baseURL+"/"+remoteName)
			if ferr == nil && len(data) > 0 {
				m.cacheWebpImage(remoteName, data)
				return data, detectContentType(data, ".webp"), nil
			}
		}
		return nil, "", ErrImageNotFound
	}

	// Default kind == "tankmap":
	// 1. User-uploaded / localhost:8111 harvested custom image in dataDir/maps/<lvl>/
	m.mu.RLock()
	levelDir := filepath.Join(m.mapsDir, lvl)
	preferredExt := ""
	if rawMeta, merr := os.ReadFile(filepath.Join(levelDir, "meta.json")); merr == nil {
		var custom MapAssetMeta
		if json.Unmarshal(rawMeta, &custom) == nil {
			preferredExt = custom.ImageExt
		}
	}
	if ext := findImageExt(levelDir, preferredExt); ext != "" {
		imgPath := filepath.Join(levelDir, "minimap"+ext)
		m.mu.RUnlock()
		data, rerr := os.ReadFile(imgPath)
		if rerr != nil {
			if errors.Is(rerr, os.ErrNotExist) {
				return nil, "", ErrImageNotFound
			}
			return nil, "", rerr
		}
		return data, detectContentType(data, ext), nil
	}

	// 2. Pre-downloaded WebP in dataDir/maps_webp/ (<tankmap_image>, <lvl>_tankmap.webp, fallback <lvl>_map.webp)
	webpPath := m.findWebpImageLocked(lvl, "tankmap")
	m.mu.RUnlock()

	if webpPath == "" {
		return nil, "", ErrImageNotFound
	}
	data, rerr := os.ReadFile(webpPath)
	if rerr != nil {
		if errors.Is(rerr, os.ErrNotExist) {
			return nil, "", ErrImageNotFound
		}
		return nil, "", rerr
	}
	return data, detectContentType(data, ".webp"), nil
}

func (m *Manager) findWebpImageLocked(lvl, kind string) string {
	var candidates []string
	le := m.levels[lvl]
	if kind == "map" {
		if le != nil && le.MapImage != "" {
			candidates = append(candidates, ensureWebpExt(le.MapImage))
		}
		candidates = append(candidates, lvl+"_map.webp")
	} else {
		if le != nil && le.TankmapImage != "" {
			candidates = append(candidates, ensureWebpExt(le.TankmapImage))
		}
		candidates = append(candidates, lvl+"_tankmap.webp")
		if le != nil && le.MapImage != "" {
			candidates = append(candidates, ensureWebpExt(le.MapImage))
		}
		candidates = append(candidates, lvl+"_map.webp")
	}

	seen := make(map[string]bool, len(candidates))
	for _, name := range candidates {
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		full := filepath.Join(m.webpDir, name)
		if st, err := os.Stat(full); err == nil && !st.IsDir() && st.Size() > 0 {
			return full
		}
	}
	return ""
}

func (m *Manager) cacheWebpImage(fileName string, data []byte) {
	if fileName == "" || len(data) == 0 {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := os.MkdirAll(m.webpDir, 0o755); err != nil {
		return
	}
	dst := filepath.Join(m.webpDir, filepath.Base(fileName))
	tmp := dst + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
	}
}

// EnrichBattle populates a BattleRecord with authoritative catalog bounds, air bounds,
// zones, battle/exclude barriers, airfields, helipads, mission mode, and full vehicle classes.
func (m *Manager) EnrichBattle(rec *model.BattleRecord) {
	if rec == nil {
		return
	}

	meta := m.GetMetaForMission(rec.LevelID, rec.MissionFile)

	if meta.NameRU != "" {
		rec.LevelNameRU = meta.NameRU
	}
	if meta.AirBounds != nil {
		ab := *meta.AirBounds
		rec.AirBounds = &ab
	}
	if len(meta.BattleAreas) > 0 {
		rec.BattleAreas = clonePolygons(meta.BattleAreas)
	}
	if len(meta.ExcludeAreas) > 0 {
		rec.ExcludeAreas = clonePolygons(meta.ExcludeAreas)
	}
	if len(meta.Airfields) > 0 {
		rec.Airfields = append([]model.Airfield(nil), meta.Airfields...)
	}
	if len(meta.Helipads) > 0 {
		rec.Helipads = append([]model.Helipad(nil), meta.Helipads...)
	}

	// For non-demo battles (or when bounds/zones are missing), apply catalog tank_bounds & zones.
	if meta.Source != "default" && isValidBounds(meta.Bounds) {
		if rec.Source != "demo" || !isValidBounds(rec.Bounds) {
			rec.Bounds = meta.Bounds
		}
	}
	if len(meta.Zones) > 0 {
		if rec.Source != "demo" || len(rec.Zones) == 0 {
			rec.Zones = cloneZones(meta.Zones)
		}
	}

	// Ensure MissionMode is populated (dom / conq / bttl / bto / air / naval).
	if rec.MissionMode == "" || rec.MissionMode == "other" {
		if meta.MissionMode != "" && meta.MissionMode != "other" {
			rec.MissionMode = meta.MissionMode
		} else if inferred := parser.InferMissionMode(rec.MissionFile, rec.BattleType); inferred != "" && inferred != "other" {
			rec.MissionMode = inferred
		} else if rec.MissionMode == "" && meta.MissionMode != "" {
			rec.MissionMode = meta.MissionMode
		}
	}

	// Populate canonical mission variant, capture count, and human-readable Russian label.
	rec.MissionVariant = parser.NormalizeMissionVariantWithMode(rec.MissionFile, rec.LevelID, rec.MissionMode)
	rec.CapturePointsCount = parser.CountCaptureZones(rec.Zones)
	submapLabel := ""
	isLarge := false
	if meta.MissionFile != "" && parser.NormalizeMissionVariant(meta.MissionFile, rec.LevelID) == rec.MissionVariant {
		submapLabel = meta.SubmapLabel
		isLarge = meta.IsLargeLayout
	}
	if submapLabel == "" {
		submapLabel = parser.InferSubmapLabel(rec.MissionFile, rec.LevelID)
	}
	rec.MissionLabel = parser.FormatMissionVariantLabelFull(rec.MissionVariant, rec.MissionMode, submapLabel, rec.CapturePointsCount, isLarge)

	// Re-classify all player vehicles using the loaded 3,560-vehicle catalog.
	for i := range rec.Players {
		p := &rec.Players[i]
		if len(p.Vehicles) == 0 {
			continue
		}
		classes := make([]string, len(p.Vehicles))
		for j, veh := range p.Vehicles {
			classes[j] = parser.ClassifyVehicle(veh)
		}
		p.VehicleClasses = classes
		p.VehicleClass = classes[0]
	}

	// Populate Battle Rating from vehicles_br.json (preserving any existing fallback BR when lookup returns 0).
	parser.PopulateBattleBR(rec)
}

func (m *Manager) httpGetBytes(ctx context.Context, url string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	client := m.HTTPClient
	if client == nil {
		client = http.DefaultClient
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d from %s", resp.StatusCode, url)
	}
	return io.ReadAll(io.LimitReader(resp.Body, maxImageBytes))
}

func findImageExt(levelDir, preferredExt string) string {
	candidates := []string{".png", ".jpg", ".jpeg", ".webp"}
	if preferredExt != "" {
		candidates = append([]string{preferredExt}, candidates...)
	}
	seen := make(map[string]bool, len(candidates))
	for _, ext := range candidates {
		if seen[ext] {
			continue
		}
		seen[ext] = true
		if st, err := os.Stat(filepath.Join(levelDir, "minimap"+ext)); err == nil && !st.IsDir() && st.Size() > 0 {
			return ext
		}
	}
	return ""
}

func detectContentType(data []byte, ext string) string {
	ct := http.DetectContentType(data)
	if strings.HasPrefix(ct, "image/") {
		return ct
	}
	switch strings.ToLower(ext) {
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	default:
		return "image/png"
	}
}

func sanitizeLevelID(levelID string) string {
	return strings.ToLower(strings.TrimSpace(levelID))
}

func validateLevelID(levelID string) (string, error) {
	lvl := sanitizeLevelID(levelID)
	if !validLevelRegex.MatchString(lvl) {
		return "", fmt.Errorf("%w: %q", ErrInvalidLevel, levelID)
	}
	return lvl, nil
}

func normalizeMissionKey(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.ReplaceAll(s, "\\", "/")
	s = strings.TrimPrefix(s, "/")
	s = strings.TrimSuffix(s, ".blkx")
	s = strings.TrimSuffix(s, ".blk")
	return s
}

func ensureWebpExt(name string) string {
	s := strings.TrimSpace(name)
	if s == "" {
		return ""
	}
	if !strings.HasSuffix(strings.ToLower(s), ".webp") {
		s += ".webp"
	}
	return s
}

func isValidBounds(b model.MapBounds) bool {
	return b.MapMax[0] > b.MapMin[0] && b.MapMax[1] > b.MapMin[1]
}

func normalizeGridSteps(b model.MapBounds, lvl string) model.MapBounds {
	if b.GridSteps[0] <= 0 || b.GridSteps[1] <= 0 {
		spanX := b.MapMax[0] - b.MapMin[0]
		spanZ := b.MapMax[1] - b.MapMin[1]
		if spanX > 0 && spanZ > 0 {
			b.GridSteps = [2]float64{spanX / 10.0, spanZ / 10.0}
		} else {
			b.GridSteps = parser.DefaultMapBounds(lvl).GridSteps
		}
	}
	return b
}

func computeFallbackMissionLayoutStats(list []*missionCatalogEntry) {
	if len(list) == 0 {
		return
	}
	needsFallback := make([]bool, len(list))
	hasAnyFallback := false
	for i, me := range list {
		if me.BattleAreaSpan <= 0 && len(me.BattleArea) > 0 {
			me.BattleAreaSpan = battleAreaDiagonal(me.BattleArea)
			needsFallback[i] = true
			hasAnyFallback = true
		}
	}
	if !hasAnyFallback {
		return
	}

	isSpecial := func(missionFile string) bool {
		base := path.Base(missionFile)
		return strings.HasPrefix(base, "aaa_") ||
			strings.HasPrefix(base, "ctf_") ||
			strings.Contains(base, "_dbttl") ||
			strings.Contains(base, "_tdm") ||
			strings.Contains(base, "_deathmatch") ||
			strings.Contains(base, "_aslt") ||
			strings.Contains(base, "_cnv") ||
			strings.Contains(base, "_aadef") ||
			strings.Contains(base, "_deepdef")
	}

	baseSpan := 0.0
	for _, me := range list {
		if me.BattleAreaSpan <= 0 || isSpecial(me.MissionFile) {
			continue
		}
		if baseSpan == 0 || me.BattleAreaSpan < baseSpan {
			baseSpan = me.BattleAreaSpan
		}
	}
	if baseSpan == 0 {
		for _, me := range list {
			if me.BattleAreaSpan <= 0 {
				continue
			}
			if baseSpan == 0 || me.BattleAreaSpan < baseSpan {
				baseSpan = me.BattleAreaSpan
			}
		}
	}

	for i, me := range list {
		if !needsFallback[i] || me.IsLargeLayout {
			continue
		}
		if me.BattleAreaSpan >= 2800 && baseSpan > 0 && me.BattleAreaSpan >= baseSpan*1.25 {
			me.IsLargeLayout = true
		}
	}
}

func battleAreaDiagonal(polys [][][2]float64) float64 {
	minX := math.Inf(1)
	maxX := math.Inf(-1)
	minZ := math.Inf(1)
	maxZ := math.Inf(-1)
	found := false
	for _, poly := range polys {
		for _, pt := range poly {
			found = true
			if pt[0] < minX {
				minX = pt[0]
			}
			if pt[0] > maxX {
				maxX = pt[0]
			}
			if pt[1] < minZ {
				minZ = pt[1]
			}
			if pt[1] > maxZ {
				maxZ = pt[1]
			}
		}
	}
	if !found || (maxX <= minX && maxZ <= minZ) {
		return 0
	}
	return math.Hypot(maxX-minX, maxZ-minZ)
}

func cloneZones(in []model.MapZone) []model.MapZone {
	if len(in) == 0 {
		return nil
	}
	out := make([]model.MapZone, len(in))
	copy(out, in)
	return out
}

func clonePolygons(in [][][2]float64) [][][2]float64 {
	if len(in) == 0 {
		return nil
	}
	out := make([][][2]float64, len(in))
	for i, poly := range in {
		cp := make([][2]float64, len(poly))
		copy(cp, poly)
		out[i] = cp
	}
	return out
}

// GetHeightmapJSON returns the JSON terrain heightmap for levelID.
// Priority 1: high-res HM2 heightmap exported directly from War Thunder level .bin
//             under data/scenes3d/<level_id>/heightmap.json (exact game vertical datum).
// Priority 2: pre-baked WT-MAP-ANALYZE contour heightmap under data/heightmaps/<level_id>.json.
func (m *Manager) GetHeightmapJSON(levelID string) ([]byte, error) {
	lvl := sanitizeLevelID(levelID)
	if !validLevelRegex.MatchString(lvl) {
		return nil, ErrInvalidLevel
	}
	hm2Path := filepath.Join(m.dataDir, "scenes3d", lvl, "heightmap.json")
	if raw, err := os.ReadFile(hm2Path); err == nil && len(raw) > 32 {
		return raw, nil
	}
	path := filepath.Join(m.heightmapsDir, lvl+".json")
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrHeightmapNotFound
		}
		return nil, fmt.Errorf("read heightmap %s: %w", lvl, err)
	}
	return raw, nil
}
