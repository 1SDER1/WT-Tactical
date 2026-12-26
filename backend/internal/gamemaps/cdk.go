package gamemaps

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const CDKDownloadURL = "https://wiki.warthunder.com/war_thunder_cdk"

// CDKStatus reports local War Thunder installation and Oodle/CDK DLL availability.
type CDKStatus struct {
	GameDir     string `json:"game_dir"`
	LevelsCount int    `json:"levels_count"`
	CDKDir      string `json:"cdk_dir"`
	OodleDLL    string `json:"oodle_dll"`
	Ready       bool   `json:"ready"`
	DownloadURL string `json:"download_url"`
	Note        string `json:"note,omitempty"`
}

// DetectOodleDLL looks for daKernel-dev.dll or oo2core_*_win64.dll under the
// configured env var, CDK folder, or game directory.
func DetectOodleDLL(gameDir string) (cdkDir string, dllPath string) {
	if explicit := strings.TrimSpace(os.Getenv("WT_OODLE_DLL")); explicit != "" {
		if info, err := os.Stat(explicit); err == nil && !info.IsDir() {
			return filepath.Dir(explicit), explicit
		}
	}

	searchRoots := []string{}
	if envCDK := strings.TrimSpace(os.Getenv("WT_CDK_DIR")); envCDK != "" {
		searchRoots = append(searchRoots, envCDK)
	}
	if gameDir != "" {
		searchRoots = append(searchRoots,
			filepath.Join(gameDir, "WarThunderCDK"),
			filepath.Join(gameDir, "WarThunderCDK", "develop"),
			filepath.Join(gameDir, "WarThunderCDK", "develop", "tools"),
			gameDir,
		)
	}
	searchRoots = append(searchRoots,
		`C:\WarThunderCDK`,
		`D:\WarThunderCDK`,
	)

	seen := map[string]bool{}
	for _, root := range searchRoots {
		if root == "" || seen[root] {
			continue
		}
		seen[root] = true
		info, err := os.Stat(root)
		if err != nil || !info.IsDir() {
			continue
		}
		if cdkDir == "" && strings.Contains(strings.ToLower(root), "cdk") {
			cdkDir = root
		}
		// Bounded depth walk (max depth 3) so checking status stays instant
		if found := findDLLBounded(root, 0, 3); found != "" {
			if cdkDir == "" {
				cdkDir = filepath.Dir(found)
			}
			return cdkDir, found
		}
	}
	return cdkDir, ""
}

func findDLLBounded(dir string, depth, maxDepth int) string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return ""
	}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		low := strings.ToLower(e.Name())
		if low == "dakernel-dev.dll" || (strings.HasPrefix(low, "oo2core_") && strings.HasSuffix(low, ".dll")) {
			return filepath.Join(dir, e.Name())
		}
	}
	if depth >= maxDepth {
		return ""
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		if found := findDLLBounded(filepath.Join(dir, e.Name()), depth+1, maxDepth); found != "" {
			return found
		}
	}
	return ""
}

// GetCDKStatus inspects the host machine for War Thunder + CDK/Oodle DLL.
func GetCDKStatus(explicitGameDir string) CDKStatus {
	gameDir := DetectGameDir(explicitGameDir)
	levelsCount := CountLevels(gameDir)
	cdkDir, dllPath := DetectOodleDLL(gameDir)

	st := CDKStatus{
		GameDir:     gameDir,
		LevelsCount: levelsCount,
		CDKDir:      cdkDir,
		OodleDLL:    dllPath,
		Ready:       gameDir != "" && levelsCount > 0 && dllPath != "",
		DownloadURL: CDKDownloadURL,
	}
	if gameDir == "" {
		st.Note = "Папка War Thunder не найдена (укажите -game-dir или WT_GAME_DIR)."
	} else if dllPath == "" {
		st.Note = "Установите War Thunder CDK в папку игры, чтобы распаковывать полные карты высот HM2 (требуется daKernel-dev.dll)."
	}
	return st
}

// ExtractHM2WithCDK runs scripts/extract_hm2_cdk.py to decompress the real HM2
// heightmap block from <gameDir>/levels/<levelID>.bin using daKernel-dev.dll.
func ExtractHM2WithCDK(ctx context.Context, gameDir, dllPath, dataDir, levelID string) (string, error) {
	lvl := strings.ToLower(strings.TrimSpace(levelID))
	if !validLevelRe.MatchString(lvl) {
		return "", ErrInvalidLevel
	}
	if gameDir == "" {
		return "", ErrGameDirMissing
	}
	if dllPath == "" {
		return "", errors.New("daKernel-dev.dll / oo2core DLL not found; install War Thunder CDK first")
	}

	scriptPath := findExtractScript(dataDir)
	if scriptPath == "" {
		return "", errors.New("scripts/extract_hm2_cdk.py not found")
	}
	py := findPythonBinary()
	if py == "" {
		return "", errors.New("python interpreter not found in PATH")
	}

	outPath := filepath.Join(dataDir, "heightmaps", lvl+".json")
	runCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()

	cmd := exec.CommandContext(runCtx, py, scriptPath,
		"--game-dir", gameDir,
		"--dll", dllPath,
		"--level", lvl,
		"--out", outPath,
		"--grid", "160",
	)
	var stderr bytes.Buffer
	var stdout bytes.Buffer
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
		return "", fmt.Errorf("HM2 extract failed: %s", msg)
	}
	return outPath, nil
}

func findExtractScript(dataDir string) string {
	candidates := []string{
		filepath.Join(filepath.Dir(dataDir), "scripts", "extract_hm2_cdk.py"),
		filepath.Join("scripts", "extract_hm2_cdk.py"),
		filepath.Join("..", "scripts", "extract_hm2_cdk.py"),
	}
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && !info.IsDir() {
			return c
		}
	}
	return ""
}

func findPythonBinary() string {
	for _, name := range []string{"python", "python3", "py"} {
		if p, err := exec.LookPath(name); err == nil {
			return p
		}
	}
	return ""
}
