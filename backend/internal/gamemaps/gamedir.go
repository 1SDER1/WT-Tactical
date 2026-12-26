package gamemaps

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var (
	ErrGameDirMissing = errors.New("war thunder game directory not configured or missing")
	ErrLevelNotFound  = errors.New("level .bin not found in game directory")
	ErrInvalidLevel   = errors.New("invalid level_id")
	validLevelRe      = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,80}$`)
)

// DetectGameDir returns an existing War Thunder directory (with levels/) from
// explicit, WT_GAME_DIR, or common Windows/Linux/macOS install paths.
func DetectGameDir(explicit string) string {
	candidates := []string{}
	if s := strings.TrimSpace(explicit); s != "" {
		candidates = append(candidates, s)
	}
	if s := strings.TrimSpace(os.Getenv("WT_GAME_DIR")); s != "" {
		candidates = append(candidates, s)
	}
	candidates = append(candidates,
		`E:\WarThunder`,
		`E:\War Thunder`,
		`E:\Games\WarThunder`,
		`E:\Games\War Thunder`,
		`E:\SteamLibrary\steamapps\common\War Thunder`,
		`D:\WarThunder`,
		`D:\War Thunder`,
		`D:\Games\WarThunder2`,
		`D:\Games\WarThunder`,
		`D:\Games\War Thunder`,
		`D:\SteamLibrary\steamapps\common\War Thunder`,
		`C:\WarThunder`,
		`C:\War Thunder`,
		`C:\Games\WarThunder`,
		`C:\Games\War Thunder`,
		`C:\Program Files (x86)\Steam\steamapps\common\War Thunder`,
		`F:\WarThunder`,
		`F:\Games\WarThunder`,
		`F:\SteamLibrary\steamapps\common\War Thunder`,
	)
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		candidates = append(candidates,
			filepath.Join(home, "WarThunder"),
			filepath.Join(home, ".local", "share", "Steam", "steamapps", "common", "War Thunder"),
			filepath.Join(home, "Library", "Application Support", "Steam", "steamapps", "common", "War Thunder"),
		)
	}
	for _, c := range candidates {
		levels := filepath.Join(c, "levels")
		if info, err := os.Stat(levels); err == nil && info.IsDir() {
			return c
		}
	}
	return ""
}

// CountLevels counts *.bin files under <gameDir>/levels/.
func CountLevels(gameDir string) int {
	if gameDir == "" {
		return 0
	}
	entries, err := os.ReadDir(filepath.Join(gameDir, "levels"))
	if err != nil {
		return 0
	}
	n := 0
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(strings.ToLower(e.Name()), ".bin") {
			n++
		}
	}
	return n
}
