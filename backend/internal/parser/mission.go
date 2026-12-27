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
	conqNumRegex    = regexp.MustCompile(`(?:^|_)n?conq(\d+)(?:$|_)`)
	variantNumRegex = regexp.MustCompile(`_0?([2-9]\d*)(?:_|$)`)

	modeNDomRegex   = regexp.MustCompile(`(?:^|[/_\-\s])(?:ndom\d*|naval_dom(?:ination)?)(?:$|[/_\-\.\s])`)
	modeNConqRegex  = regexp.MustCompile(`(?:^|[/_\-\s])(?:nconq\d*|naval_conq(?:uest)?)(?:$|[/_\-\.\s])`)
	modeNBttlRegex  = regexp.MustCompile(`(?:^|[/_\-\s])(?:nbttl\d*|naval_bttl|naval_battle)(?:$|[/_\-\.\s])`)
	modeNEncRegex   = regexp.MustCompile(`(?:^|[/_\-\s])(?:nenc\d*|naval_enc(?:ounter)?|encounter)(?:$|[/_\-\.\s])`)
	modeECRegex     = regexp.MustCompile(`(?:^|[/_\-\s])(?:ec\d*|enduring_confrontation)(?:$|[/_\-\.\s])`)
	modeAirDomRegex = regexp.MustCompile(`(?:^|[/_\-\s])(?:air_dom(?:in(?:ation)?)?\d*|ad)(?:$|[/_\-\.\s])`)
	modeAirGSRegex  = regexp.MustCompile(`(?:^|[/_\-\s])(?:gs\d*|ground_strike|af|air_battle|frontline|fl)(?:$|[/_\-\.\s])`)
	modeDomRegex    = regexp.MustCompile(`(?:^|[/_\-\s])(?:dom\d*|domination)(?:$|[/_\-\.\s])`)
	modeConqRegex   = regexp.MustCompile(`(?:^|[/_\-\s])(?:conq\d*|conquest)(?:$|[/_\-\.\s])`)
	modeBttlRegex   = regexp.MustCompile(`(?:^|[/_\-\s])(?:bttl\d*|battle)(?:$|[/_\-\.\s])`)
	modeBtoRegex    = regexp.MustCompile(`(?:^|[/_\-\s])(?:bto\d*|break)(?:$|[/_\-\.\s])`)
)

// InferMissionMode detects the War Thunder mission mode from missionFile and battleType
// using token boundaries so map names (e.g. africa_desert) never trigger unrelated rules.
// Naval modes are checked before ground modes, and air modes before ground modes.
func InferMissionMode(missionFile, battleType string) string {
	mf := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(missionFile), "\\", "/"))
	bt := strings.ToLower(strings.TrimSpace(battleType))
	s := strings.TrimSpace(mf + " " + bt)
	if s == "" {
		return "other"
	}

	switch {
	case modeNDomRegex.MatchString(s):
		return "ndom"
	case modeNConqRegex.MatchString(s):
		return "nconq"
	case modeNBttlRegex.MatchString(s):
		return "nbttl"
	case modeNEncRegex.MatchString(s):
		return "nenc"
	case modeECRegex.MatchString(s):
		return "ec"
	case modeAirDomRegex.MatchString(s):
		return "air_dom"
	case modeAirGSRegex.MatchString(s):
		return "air_gs"
	case modeDomRegex.MatchString(s):
		return "dom"
	case modeConqRegex.MatchString(s):
		return "conq"
	case modeBttlRegex.MatchString(s):
		return "bttl"
	case modeBtoRegex.MatchString(s):
		return "bto"
	default:
		return "other"
	}
}

// InferSubmapLabel returns a Russian submap name when a level_id hosts distinct submap layouts
// (inspecting both parent folders and the mission filename).
func InferSubmapLabel(missionFile, levelID string) string {
	_ = levelID
	norm := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(missionFile), "\\", "/"))
	if norm == "" {
		return ""
	}
	switch {
	case strings.Contains(norm, "eastern_europe_province") || strings.Contains(norm, "european_province"):
		return "Европейская провинция"
	case strings.Contains(norm, "poland_snow_fields") || strings.Contains(norm, "poland_fields"):
		return "Поля Польши"
	case strings.Contains(norm, "sinai_sands"):
		return "Пески Синая"
	case strings.Contains(norm, "volokolamsk_surroundings"):
		return "Окрестности Волоколамска"
	default:
		return ""
	}
}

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
func FormatMissionVariantLabel(variant, missionMode string, captureCount int, isLarge bool) string {
	return FormatMissionVariantLabelFull(variant, missionMode, "", captureCount, isLarge)
}

// FormatMissionVariantLabelFull builds a Russian display label for a mission variant including
// an optional submap prefix and large-layout suffix.
func FormatMissionVariantLabelFull(variant, missionMode, submapLabel string, captureCount int, isLarge bool) string {
	v := strings.ToLower(strings.TrimSpace(variant))
	mode := strings.ToLower(strings.TrimSpace(missionMode))
	if mode == "" || mode == "other" {
		mode = InferMissionMode(v, "")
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
	case "ec":
		base = "Противостояние"
	case "air_dom":
		base = "Превосходство в воздухе"
	case "air_gs":
		base = "Авиабой"
	case "ndom":
		base = "Морское превосходство"
	case "nconq":
		base = "Морской захват"
		if m := conqNumRegex.FindStringSubmatch(v); len(m) == 2 {
			num, _ = strconv.Atoi(m[1])
		}
	case "nbttl":
		base = "Морское сражение"
	case "nenc":
		base = "Морское столкновение"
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
	if sm := strings.TrimSpace(submapLabel); sm != "" {
		label = fmt.Sprintf("%s · %s", sm, label)
	}
	if isLarge {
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
