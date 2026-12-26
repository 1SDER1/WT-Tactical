package gamemaps

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"wt-replay-analyzer/internal/model"
)

var (
	ErrExporterNotFound = errors.New("wt-scene-exporter binary not found")
	ErrSceneNotBuilt    = errors.New("3d game scene not built yet")
	ErrVehicleNotFound  = errors.New("vehicle 3d model not found in game assets")

	keyLocks     sync.Map
	vehicleSem   = make(chan struct{}, 2) // at most 2 concurrent vehicle exports
	levelSem     = make(chan struct{}, 1) // at most 1 level export at a time (RAM friendly)
)

func lockForKey(key string) *sync.Mutex {
	mu, _ := keyLocks.LoadOrStore(key, &sync.Mutex{})
	return mu.(*sync.Mutex)
}

type ExporterStatus struct {
	Available   bool   `json:"available"`
	GameDir     string `json:"game_dir"`
	ExporterBin string `json:"exporter_bin"`
	LevelsCount int    `json:"levels_count"`
}

// FindExporterBinary locates wt-scene-exporter(.exe) in standard repo/data paths.
func FindExporterBinary(dataDir string) string {
	if env := strings.TrimSpace(os.Getenv("WT_SCENE_EXPORTER")); env != "" {
		if info, err := os.Stat(env); err == nil && !info.IsDir() {
			return env
		}
	}
	root := filepath.Dir(dataDir)
	candidates := []string{
		filepath.Join(root, "tools", "wt-scene-exporter", "target", "release", "wt-scene-exporter.exe"),
		filepath.Join(root, "tools", "wt-scene-exporter", "target", "release", "wt-scene-exporter"),
		filepath.Join(dataDir, "tools", "wt-scene-exporter.exe"),
		filepath.Join(dataDir, "tools", "wt-scene-exporter"),
		filepath.Join("tools", "wt-scene-exporter", "target", "release", "wt-scene-exporter.exe"),
		filepath.Join("..", "tools", "wt-scene-exporter", "target", "release", "wt-scene-exporter.exe"),
	}
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && !info.IsDir() {
			return c
		}
	}
	if p, err := exec.LookPath("wt-scene-exporter"); err == nil {
		return p
	}
	return ""
}

func GetExporterStatus(explicitGameDir, dataDir string) ExporterStatus {
	gameDir := DetectGameDir(explicitGameDir)
	bin := FindExporterBinary(dataDir)
	count := CountLevels(gameDir)
	return ExporterStatus{
		Available:   gameDir != "" && bin != "" && count > 0,
		GameDir:     gameDir,
		ExporterBin: bin,
		LevelsCount: count,
	}
}

func LevelSceneDir(dataDir, levelID string) (string, error) {
	lvl := strings.ToLower(strings.TrimSpace(levelID))
	if !validLevelRe.MatchString(lvl) {
		return "", ErrInvalidLevel
	}
	return filepath.Join(dataDir, "scenes3d", lvl), nil
}

func ReadLevelSceneMeta(dataDir, levelID string) ([]byte, error) {
	dir, err := LevelSceneDir(dataDir, levelID)
	if err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(filepath.Join(dir, "meta.json"))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrSceneNotBuilt
		}
		return nil, err
	}
	return raw, nil
}

func ReadLevelSceneWTSC(dataDir, levelID string) ([]byte, error) {
	dir, err := LevelSceneDir(dataDir, levelID)
	if err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(filepath.Join(dir, "scene.wtsc"))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrSceneNotBuilt
		}
		return nil, err
	}
	return raw, nil
}

// BuildLevelScene exports real placed 3D objects + HM2 heightmap from <gameDir>/levels/<levelID>.bin
// into data/scenes3d/<levelID>/.
func BuildLevelScene(
	ctx context.Context,
	explicitGameDir, dataDir, levelID string,
	bounds *model.MapBounds,
	force bool,
) ([]byte, error) {
	lvl := strings.ToLower(strings.TrimSpace(levelID))
	if !validLevelRe.MatchString(lvl) {
		return nil, ErrInvalidLevel
	}
	gameDir := DetectGameDir(explicitGameDir)
	if gameDir == "" {
		return nil, ErrGameDirMissing
	}
	bin := FindExporterBinary(dataDir)
	if bin == "" {
		return nil, ErrExporterNotFound
	}

	mu := lockForKey("scene:" + lvl)
	mu.Lock()
	defer mu.Unlock()

	outDir := filepath.Join(dataDir, "scenes3d", lvl)
	metaPath := filepath.Join(outDir, "meta.json")
	wtscPath := filepath.Join(outDir, "scene.wtsc")
	if !force {
		if _, err := os.Stat(wtscPath); err == nil {
			if raw, rerr := os.ReadFile(metaPath); rerr == nil {
				return raw, nil
			}
		}
	}

	select {
	case levelSem <- struct{}{}:
		defer func() { <-levelSem }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	args := []string{"level", gameDir, lvl, outDir}
	if bounds != nil && bounds.MapMax[0] > bounds.MapMin[0] && bounds.MapMax[1] > bounds.MapMin[1] {
		args = append(args,
			"--min-x", strconv.FormatFloat(bounds.MapMin[0], 'f', 1, 64),
			"--min-z", strconv.FormatFloat(bounds.MapMin[1], 'f', 1, 64),
			"--max-x", strconv.FormatFloat(bounds.MapMax[0], 'f', 1, 64),
			"--max-z", strconv.FormatFloat(bounds.MapMax[1], 'f', 1, 64),
		)
	}

	runCtx, cancel := context.WithTimeout(ctx, 180*time.Second)
	defer cancel()
	cmd := exec.CommandContext(runCtx, bin, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = strings.TrimSpace(stdout.String())
		}
		if msg == "" {
			msg = err.Error()
		}
		return nil, fmt.Errorf("export level %s: %s", lvl, msg)
	}
	return os.ReadFile(metaPath)
}

// GetOrExportVehicleGLB returns a cached real War Thunder vehicle GLB (with separate hull & turret nodes),
// exporting it on demand from <gameDir> via wt-scene-exporter on the first request.
func GetOrExportVehicleGLB(
	ctx context.Context,
	explicitGameDir, dataDir, vehicleID string,
) ([]byte, error) {
	vid := strings.ToLower(strings.TrimSpace(vehicleID))
	if !validLevelRe.MatchString(vid) {
		return nil, ErrInvalidLevel
	}
	outDir := filepath.Join(dataDir, "models3d", vid)
	glbPath := filepath.Join(outDir, "model.glb")
	missPath := filepath.Join(outDir, ".notfound")

	if raw, err := os.ReadFile(glbPath); err == nil && len(raw) > 32 {
		return raw, nil
	}
	if info, err := os.Stat(missPath); err == nil && time.Since(info.ModTime()) < 24*time.Hour {
		return nil, ErrVehicleNotFound
	}

	gameDir := DetectGameDir(explicitGameDir)
	if gameDir == "" {
		return nil, ErrGameDirMissing
	}
	bin := FindExporterBinary(dataDir)
	if bin == "" {
		return nil, ErrExporterNotFound
	}

	mu := lockForKey("veh:" + vid)
	mu.Lock()
	defer mu.Unlock()

	if raw, err := os.ReadFile(glbPath); err == nil && len(raw) > 32 {
		return raw, nil
	}
	if info, err := os.Stat(missPath); err == nil && time.Since(info.ModTime()) < 24*time.Hour {
		return nil, ErrVehicleNotFound
	}

	select {
	case vehicleSem <- struct{}{}:
		defer func() { <-vehicleSem }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	runCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	cmd := exec.CommandContext(runCtx, bin, "vehicle", gameDir, vid, outDir)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = strings.TrimSpace(stdout.String())
		}
		if strings.Contains(strings.ToLower(msg), "not found") {
			_ = os.MkdirAll(outDir, 0o755)
			_ = os.WriteFile(missPath, []byte(msg), 0o644)
			return nil, ErrVehicleNotFound
		}
		return nil, fmt.Errorf("export vehicle %s: %s", vid, msg)
	}
	return os.ReadFile(glbPath)
}
