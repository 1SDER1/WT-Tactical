package parser

import (
	"fmt"
	"path"
	"regexp"
	"strconv"
	"strings"

	"wt-replay-analyzer/internal/model"
)

var (
	conqNumRegex    = regexp.MustCompile(`(?:^|_)conq(\d+)(?:$|_)`)
	variantNumRegex = regexp.MustCompile(`_0?([2-9]\d*)(?:_|$)`)
)

// NormalizeMissionVariant extracts a canonical mission layout key from missionFile so day/night
// versions of the same map geometry share one variant while distinct layouts (_dom vs _02_dom vs
// _conq1 vs _conq2 vs _conq3 vs _bttl) remain strictly separate.
func NormalizeMissionVariant(missionFile, levelID string) string {
	return NormalizeMissionVariantWithMode(missionFile, levelID, "")
}

// NormalizeMissionVariantWithMode matches NormalizeMissionVariant and uses missionMode in the
// fallback key when missionFile is empty.
func NormalizeMissionVariantWithMode(missionFile, levelID, missionMode string) string {
	raw := strings.TrimSpace(missionFile)
	if raw == "" {
		lvl := strings.ToLower(strings.TrimSpace(levelID))
		if lvl == "" {
			lvl = "unknown"
		}
		mode := strings.ToLower(strings.TrimSpace(missionMode))
		if mode == "" {
			mode = "other"
		}
		return lvl + "_" + mode
	}
	norm := strings.ReplaceAll(raw, "\\", "/")
	base := strings.ToLower(strings.TrimSpace(path.Base(norm)))
	base = strings.TrimSuffix(base, ".blkx")
	base = strings.TrimSuffix(base, ".blk")
	if base == "" || base == "." || base == "/" {
		return NormalizeMissionVariantWithMode("", levelID, missionMode)
	}
	for {
		trimmed := base
		for _, prefix := range []string{"night_", "evening_", "morning_", "dusk_"} {
			if strings.HasPrefix(trimmed, prefix) {
				trimmed = strings.TrimPrefix(trimmed, prefix)
			}
		}
		if trimmed == base || trimmed == "" {
			break
		}
		base = trimmed
	}
	return base
}

// FormatMissionVariantLabel builds a concise Russian display label for a mission variant.
func FormatMissionVariantLabel(variant, missionMode string, captureCount int, useAltMap bool) string {
	v := strings.ToLower(strings.TrimSpace(variant))
	mode := strings.ToLower(strings.TrimSpace(missionMode))
	if mode == "" || mode == "other" {
		mode = inferMissionMode(v, "")
	}

	var base string
	var num int
	switch mode {
	case "dom":
		base = "Превосходство"
		if m := variantNumRegex.FindStringSubmatch(v); len(m) == 2 {
			num, _ = strconv.Atoi(m[1])
		}
	case "conq":
		base = "Захват"
		if m := conqNumRegex.FindStringSubmatch(v); len(m) == 2 {
			num, _ = strconv.Atoi(m[1])
		} else if m := variantNumRegex.FindStringSubmatch(v); len(m) == 2 {
			num, _ = strconv.Atoi(m[1])
		}
	case "bttl":
		base = "Сражение"
		if m := variantNumRegex.FindStringSubmatch(v); len(m) == 2 {
			num, _ = strconv.Atoi(m[1])
		}
	case "bto":
		base = "Прорыв"
		if m := variantNumRegex.FindStringSubmatch(v); len(m) == 2 {
			num, _ = strconv.Atoi(m[1])
		}
	default:
		base = "Миссия"
	}

	label := base
	if num > 0 {
		label = fmt.Sprintf("%s #%d", label, num)
	}
	if captureCount > 0 {
		label = fmt.Sprintf("%s (%s)", label, formatCapturePointsRU(captureCount))
	}
	if useAltMap {
		label += " · Большая"
	}
	return label
}

func formatCapturePointsRU(n int) string {
	mod100 := n % 100
	mod10 := n % 10
	switch {
	case mod100 >= 11 && mod100 <= 14:
		return fmt.Sprintf("%d точек", n)
	case mod10 == 1:
		return fmt.Sprintf("%d точка", n)
	case mod10 >= 2 && mod10 <= 4:
		return fmt.Sprintf("%d точки", n)
	default:
		return fmt.Sprintf("%d точек", n)
	}
}

// CountCaptureZones returns the number of capture zones in zones.
func CountCaptureZones(zones []model.MapZone) int {
	count := 0
	for _, z := range zones {
		if z.Kind == "capture" {
			count++
		}
	}
	return count
}
