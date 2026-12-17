package maps

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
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
	DefaultWTLocalURL = "http://localhost:8111"
	maxImageBytes     = 32 << 20 // 32 MiB safety limit
)

var (
	ErrImageNotFound = errors.New("map image not found")
	ErrInvalidLevel  = errors.New("invalid level_id")
	validLevelRegex  = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,80}$`)
)

// MapAssetMeta describes cached minimap imagery, world-meter bounds, and static zones.
type MapAssetMeta struct {
	LevelID   string          `json:"level_id"`
	Bounds    model.MapBounds `json:"bounds"`
	Zones     []model.MapZone `json:"zones,omitempty"`
	HasImage  bool            `json:"has_image"`
	ImageExt  string          `json:"image_ext,omitempty"`
	Source    string          `json:"source"`
	UpdatedAt int64           `json:"updated_at"`
}

// Manager manages cached minimap images and world-meter metadata under dataDir/maps/<level_id>/.
type Manager struct {
	mu         sync.RWMutex
	mapsDir    string
	HTTPClient *http.Client
}

// New creates a Manager rooted at dataDir/maps.
func New(dataDir string) (*Manager, error) {
	if strings.TrimSpace(dataDir) == "" {
		return nil, errors.New("dataDir must not be empty")
	}
	mapsDir := filepath.Join(dataDir, "maps")
	if err := os.MkdirAll(mapsDir, 0o755); err != nil {
		return nil, fmt.Errorf("create maps dir: %w", err)
	}
	return &Manager{
		mapsDir: mapsDir,
		HTTPClient: &http.Client{
			Timeout: 5 * time.Second,
		},
	}, nil
}

// List returns metadata for all cached maps under dataDir/maps sorted by LevelID.
func (m *Manager) List() []MapAssetMeta {
	m.mu.RLock()
	defer m.mu.RUnlock()

	entries, err := os.ReadDir(m.mapsDir)
	if err != nil {
		return make([]MapAssetMeta, 0)
	}

	out := make([]MapAssetMeta, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		lvl := strings.ToLower(e.Name())
		if !validLevelRegex.MatchString(lvl) {
			continue
		}
		meta := m.getMetaLocked(lvl)
		out = append(out, meta)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].LevelID < out[j].LevelID
	})
	return out
}

// GetMeta loads cached map metadata for levelID, falling back to parser.DefaultMapBounds if uncached.
func (m *Manager) GetMeta(levelID string) MapAssetMeta {
	lvl := sanitizeLevelID(levelID)
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.getMetaLocked(lvl)
}

func (m *Manager) getMetaLocked(lvl string) MapAssetMeta {
	fallback := MapAssetMeta{
		LevelID:  lvl,
		Bounds:   parser.DefaultMapBounds(lvl),
		HasImage: false,
		Source:   "default",
	}
	if !validLevelRegex.MatchString(lvl) {
		return fallback
	}

	levelDir := filepath.Join(m.mapsDir, lvl)
	metaPath := filepath.Join(levelDir, "meta.json")
	data, err := os.ReadFile(metaPath)
	if err != nil {
		// Check if a raw minimap image exists even without meta.json
		if ext := findImageExt(levelDir, ""); ext != "" {
			fallback.HasImage = true
			fallback.ImageExt = ext
			fallback.Source = "local_file"
		}
		return fallback
	}

	var meta MapAssetMeta
	if err := json.Unmarshal(data, &meta); err != nil {
		return fallback
	}
	if meta.LevelID == "" {
		meta.LevelID = lvl
	}
	if meta.Bounds.MapMax[0] <= meta.Bounds.MapMin[0] || meta.Bounds.MapMax[1] <= meta.Bounds.MapMin[1] {
		meta.Bounds = parser.DefaultMapBounds(lvl)
	}
	ext := findImageExt(levelDir, meta.ImageExt)
	meta.HasImage = ext != ""
	meta.ImageExt = ext
	return meta
}

// GetImage reads the cached minimap image bytes and MIME content type for levelID.
func (m *Manager) GetImage(levelID string) ([]byte, string, error) {
	lvl, err := validateLevelID(levelID)
	if err != nil {
		return nil, "", err
	}

	m.mu.RLock()
	defer m.mu.RUnlock()

	levelDir := filepath.Join(m.mapsDir, lvl)
	meta := m.getMetaLocked(lvl)
	ext := findImageExt(levelDir, meta.ImageExt)
	if ext == "" {
		return nil, "", ErrImageNotFound
	}

	imgPath := filepath.Join(levelDir, "minimap"+ext)
	data, err := os.ReadFile(imgPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, "", ErrImageNotFound
		}
		return nil, "", err
	}
	return data, detectContentType(data, ext), nil
}

// SaveUpload saves an uploaded minimap image and optional custom world-meter bounds.
func (m *Manager) SaveUpload(levelID string, imgBytes []byte, ext string, bounds *model.MapBounds) (MapAssetMeta, error) {
	lvl, err := validateLevelID(levelID)
	if err != nil {
		return MapAssetMeta{}, err
	}
	if len(imgBytes) == 0 {
		return MapAssetMeta{}, errors.New("empty image payload")
	}
	if len(imgBytes) > maxImageBytes {
		return MapAssetMeta{}, errors.New("image exceeds maximum size limit")
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	existing := m.getMetaLocked(lvl)
	finalBounds := existing.Bounds
	if bounds != nil {
		if bounds.MapMax[0] <= bounds.MapMin[0] || bounds.MapMax[1] <= bounds.MapMin[1] {
			return MapAssetMeta{}, errors.New("invalid map bounds: map_max must be greater than map_min")
		}
		finalBounds = *bounds
		if finalBounds.GridSteps[0] <= 0 || finalBounds.GridSteps[1] <= 0 {
			def := parser.DefaultMapBounds(lvl)
			finalBounds.GridSteps = def.GridSteps
		}
	}

	resolvedExt := detectImageExt(imgBytes, ext)
	meta := MapAssetMeta{
		LevelID:   lvl,
		Bounds:    finalBounds,
		Zones:     existing.Zones,
		HasImage:  true,
		ImageExt:  resolvedExt,
		Source:    "upload",
		UpdatedAt: time.Now().Unix(),
	}

	if err := m.persistLocked(lvl, imgBytes, resolvedExt, meta); err != nil {
		return MapAssetMeta{}, err
	}
	return meta, nil
}

type wtMapInfo struct {
	Valid         bool       `json:"valid"`
	MapGeneration int        `json:"map_generation"`
	MapMin        [2]float64 `json:"map_min"`
	MapMax        [2]float64 `json:"map_max"`
	GridSteps     [2]float64 `json:"grid_steps"`
	GridZero      [2]float64 `json:"grid_zero"`
	GridSize      [2]float64 `json:"grid_size"`
}

type wtMapObj struct {
	Type     string  `json:"type"`
	Icon     string  `json:"icon"`
	Color    string  `json:"color"`
	ColorRGB []int   `json:"color[]"`
	X        float64 `json:"x"`
	Y        float64 `json:"y"`
}

// HarvestFromLocalWT queries the running War Thunder local web interface (default http://localhost:8111)
// for /map_info.json, /map.img, and /map_obj.json, converts static capture/spawn objects from
// normalized [0,1] coordinates back into Dagor world meters (X, Z), and caches the result.
func (m *Manager) HarvestFromLocalWT(ctx context.Context, levelID string, baseURL string) (MapAssetMeta, error) {
	lvl, err := validateLevelID(levelID)
	if err != nil {
		return MapAssetMeta{}, err
	}
	if strings.TrimSpace(baseURL) == "" {
		baseURL = DefaultWTLocalURL
	}
	baseURL = strings.TrimRight(baseURL, "/")

	// 1. Fetch /map_info.json and validate valid == true
	infoBytes, err := m.httpGetBytes(ctx, baseURL+"/map_info.json")
	if err != nil {
		return MapAssetMeta{}, fmt.Errorf("fetch map_info.json: %w", err)
	}
	var info wtMapInfo
	if err := json.Unmarshal(infoBytes, &info); err != nil {
		return MapAssetMeta{}, fmt.Errorf("decode map_info.json: %w", err)
	}
	if !info.Valid {
		return MapAssetMeta{}, errors.New("War Thunder map_info.json reports valid=false (not currently in a match or test drive)")
	}
	if info.MapMax[0] <= info.MapMin[0] || info.MapMax[1] <= info.MapMin[1] {
		return MapAssetMeta{}, fmt.Errorf("invalid world bounds in map_info.json: min=%v max=%v", info.MapMin, info.MapMax)
	}

	bounds := model.MapBounds{
		MapMin:    info.MapMin,
		MapMax:    info.MapMax,
		GridSteps: info.GridSteps,
	}
	if bounds.GridSteps[0] <= 0 || bounds.GridSteps[1] <= 0 {
		def := parser.DefaultMapBounds(lvl)
		bounds.GridSteps = def.GridSteps
	}

	// 2. Fetch /map.img
	imgBytes, err := m.httpGetBytes(ctx, baseURL+"/map.img")
	if err != nil {
		return MapAssetMeta{}, fmt.Errorf("fetch map.img: %w", err)
	}
	if len(imgBytes) == 0 {
		return MapAssetMeta{}, errors.New("empty map.img response from local War Thunder API")
	}
	ext := detectImageExt(imgBytes, ".png")

	// 3. Fetch /map_obj.json and convert capture_zone / respawn_base_tank to world meters (X, Z)
	var zones []model.MapZone
	objBytes, objErr := m.httpGetBytes(ctx, baseURL+"/map_obj.json")
	if objErr == nil && len(objBytes) > 0 {
		var objs []wtMapObj
		if uerr := json.Unmarshal(objBytes, &objs); uerr == nil {
			zones = convertWTObjectsToWorldZones(objs, bounds)
		}
	}

	meta := MapAssetMeta{
		LevelID:   lvl,
		Bounds:    bounds,
		Zones:     zones,
		HasImage:  true,
		ImageExt:  ext,
		Source:    "wt_localhost_8111",
		UpdatedAt: time.Now().Unix(),
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.persistLocked(lvl, imgBytes, ext, meta); err != nil {
		return MapAssetMeta{}, err
	}
	return meta, nil
}

func convertWTObjectsToWorldZones(objs []wtMapObj, bounds model.MapBounds) []model.MapZone {
	spanX := bounds.MapMax[0] - bounds.MapMin[0]
	spanZ := bounds.MapMax[1] - bounds.MapMin[1]

	var zones []model.MapZone
	capIdx := 0
	t1Idx := 0
	t2Idx := 0

	for _, obj := range objs {
		kindRaw := strings.ToLower(strings.TrimSpace(obj.Type))
		if kindRaw == "" {
			kindRaw = strings.ToLower(strings.TrimSpace(obj.Icon))
		}

		// World meters projection inverse of screen (u, v):
		//   X = map_min[0] + x * (map_max[0] - map_min[0])
		//   Z = map_max[1] - y * (map_max[1] - map_min[1])
		worldX := bounds.MapMin[0] + obj.X*spanX
		worldZ := bounds.MapMax[1] - obj.Y*spanZ

		switch kindRaw {
		case "capture_zone":
			label := fmt.Sprintf("Z%d", capIdx+1)
			if capIdx < 26 {
				label = string(rune('A' + capIdx))
			}
			capIdx++
			zones = append(zones, model.MapZone{
				ID:     label,
				Kind:   "capture",
				X:      worldX,
				Z:      worldZ,
				Radius: 110,
				Team:   0,
			})
		case "respawn_base_tank":
			team := inferTeamFromWTColor(obj.Color, obj.ColorRGB)
			if team == 2 {
				t2Idx++
				zones = append(zones, model.MapZone{
					ID:     fmt.Sprintf("T2-%d", t2Idx),
					Kind:   "spawn_t2",
					X:      worldX,
					Z:      worldZ,
					Radius: 140,
					Team:   2,
				})
			} else {
				t1Idx++
				zones = append(zones, model.MapZone{
					ID:     fmt.Sprintf("T1-%d", t1Idx),
					Kind:   "spawn_t1",
					X:      worldX,
					Z:      worldZ,
					Radius: 140,
					Team:   1,
				})
			}
		}
	}
	return zones
}

func inferTeamFromWTColor(hexColor string, rgb []int) int {
	if len(rgb) >= 3 {
		if rgb[0] > rgb[2]+40 {
			return 2 // red = team 2
		}
		return 1 // blue/neutral = team 1
	}
	c := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(hexColor)), "#")
	if len(c) == 6 {
		var r, g, b int
		if _, err := fmt.Sscanf(c, "%02x%02x%02x", &r, &g, &b); err == nil {
			if r > b+40 {
				return 2
			}
			return 1
		}
	}
	return 1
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

func (m *Manager) persistLocked(lvl string, imgBytes []byte, ext string, meta MapAssetMeta) error {
	levelDir := filepath.Join(m.mapsDir, lvl)
	if err := os.MkdirAll(levelDir, 0o755); err != nil {
		return fmt.Errorf("create level dir: %w", err)
	}

	// Clean up any previous minimap files with different extensions
	for _, oldExt := range []string{".png", ".jpg", ".jpeg", ".webp"} {
		if oldExt != ext {
			_ = os.Remove(filepath.Join(levelDir, "minimap"+oldExt))
		}
	}

	imgDst := filepath.Join(levelDir, "minimap"+ext)
	imgTmp := imgDst + ".tmp"
	if err := os.WriteFile(imgTmp, imgBytes, 0o644); err != nil {
		return fmt.Errorf("write minimap image: %w", err)
	}
	if err := os.Rename(imgTmp, imgDst); err != nil {
		_ = os.Remove(imgTmp)
		return fmt.Errorf("rename minimap image: %w", err)
	}

	metaBytes, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		return err
	}
	metaDst := filepath.Join(levelDir, "meta.json")
	metaTmp := metaDst + ".tmp"
	if err := os.WriteFile(metaTmp, metaBytes, 0o644); err != nil {
		return fmt.Errorf("write map meta: %w", err)
	}
	if err := os.Rename(metaTmp, metaDst); err != nil {
		_ = os.Remove(metaTmp)
		return fmt.Errorf("rename map meta: %w", err)
	}
	return nil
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

func detectImageExt(data []byte, fallbackExt string) string {
	ct := http.DetectContentType(data)
	switch ct {
	case "image/png":
		return ".png"
	case "image/jpeg":
		return ".jpg"
	case "image/webp":
		return ".webp"
	}
	switch strings.ToLower(strings.TrimSpace(fallbackExt)) {
	case ".jpg", ".jpeg", "jpg", "jpeg":
		return ".jpg"
	case ".webp", "webp":
		return ".webp"
	case ".png", "png":
		return ".png"
	default:
		return ".png"
	}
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
