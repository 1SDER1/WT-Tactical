package parser

import (
	"encoding/json"
	"errors"
	"os"
	"strconv"
	"strings"
	"sync"

	"wt-replay-analyzer/internal/model"
)

// VehicleBREntry stores Battle Rating values for a War Thunder vehicle across game modes.
type VehicleBREntry struct {
	AB     float64 `json:"ab"`
	RB     float64 `json:"rb"`
	SB     float64 `json:"sb"`
	TankRB float64 `json:"tank_rb"`
	TankSB float64 `json:"tank_sb"`
}

var (
	vehicleBRMu  sync.RWMutex
	vehicleBRMap = map[string]VehicleBREntry{}
)

// LoadVehicleBRCatalog loads data/catalog/vehicles_br.json into the thread-safe BR catalog.
// Missing files are non-fatal and return (0, nil).
func LoadVehicleBRCatalog(path string) (int, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, nil
		}
		return 0, err
	}
	var raw map[string]VehicleBREntry
	if err := json.Unmarshal(b, &raw); err != nil {
		return 0, err
	}
	loaded := make(map[string]VehicleBREntry, len(raw))
	for k, v := range raw {
		id := cleanVehicleID(k)
		if id == "" {
			continue
		}
		loaded[id] = v
	}
	vehicleBRMu.Lock()
	vehicleBRMap = loaded
	vehicleBRMu.Unlock()
	return len(loaded), nil
}

// VehicleBR returns the Battle Rating for vehID in the given battleType ("arcade"|"realistic"|"simulator").
// For ground battles, tank_rb/tank_sb override air rb/sb when positive.
func VehicleBR(vehID, battleType string, isGroundBattle bool) float64 {
	id := cleanVehicleID(vehID)
	if id == "" {
		return 0
	}
	vehicleBRMu.RLock()
	entry, ok := vehicleBRMap[id]
	vehicleBRMu.RUnlock()
	if !ok {
		return 0
	}
	bt := strings.ToLower(strings.TrimSpace(battleType))
	switch {
	case strings.Contains(bt, "arcad"):
		return entry.AB
	case strings.Contains(bt, "sim"):
		if isGroundBattle && entry.TankSB > 0 {
			return entry.TankSB
		}
		return entry.SB
	default:
		if isGroundBattle && entry.TankRB > 0 {
			return entry.TankRB
		}
		return entry.RB
	}
}

// ComputeBattleBR computes the maximum Battle Rating across all players in rec
// and separately for the replay author (AuthorUID).
func ComputeBattleBR(rec *model.BattleRecord) (battleBR float64, authorBR float64) {
	if rec == nil {
		return 0, 0
	}
	missionNorm := strings.ToLower(strings.ReplaceAll(rec.MissionFile, "\\", "/"))
	isGround := strings.HasPrefix(strings.ToLower(rec.LevelID), "avg_") || strings.Contains(missionNorm, "/tanks/")
	for _, p := range rec.Players {
		isAuthor := rec.AuthorUID != "" && p.UID == rec.AuthorUID
		for _, veh := range p.Vehicles {
			br := VehicleBR(veh, rec.BattleType, isGround)
			if br > battleBR {
				battleBR = br
			}
			if isAuthor && br > authorBR {
				authorBR = br
			}
		}
	}
	return battleBR, authorBR
}

// PopulateBattleBR computes and assigns BattleRating and AuthorBR on rec when catalog data is available.
// Existing fallback values (for example from m_set BLK) are preserved when catalog lookup yields 0.
func PopulateBattleBR(rec *model.BattleRecord) {
	if rec == nil {
		return
	}
	battleBR, authorBR := ComputeBattleBR(rec)
	if battleBR > 0 {
		rec.BattleRating = battleBR
	}
	if authorBR > 0 {
		rec.AuthorBR = authorBR
	}
}

// extractBRFromMSet inspects an m_set BLK map for explicit BR or rank keys as a fallback.
func extractBRFromMSet(m map[string]any) float64 {
	if len(m) == 0 {
		return 0
	}
	brKeys := []string{"battleRating", "battle_rating", "br", "maxBR", "maxBr", "minBR", "minBr"}
	if v := findPositiveNumericKey(m, brKeys); v > 0 && v <= 20.0 {
		return v
	}
	rankKeys := []string{"maxRank", "rank", "minRank"}
	if v := findPositiveNumericKey(m, rankKeys); v > 0 && v <= 20.0 {
		return v
	}
	return 0
}

func findPositiveNumericKey(m map[string]any, keys []string) float64 {
	for _, key := range keys {
		if raw, ok := m[key]; ok {
			if f := toPositiveFloat(raw); f > 0 {
				return f
			}
		}
	}
	// Also inspect case-insensitively across nested mission blocks.
	lowerSet := make(map[string]bool, len(keys))
	for _, key := range keys {
		lowerSet[strings.ToLower(key)] = true
	}
	for k, raw := range m {
		if lowerSet[strings.ToLower(k)] {
			if f := toPositiveFloat(raw); f > 0 {
				return f
			}
		}
	}
	if sub, ok := m["mission"]; ok {
		switch t := sub.(type) {
		case map[string]any:
			if f := findPositiveNumericKey(t, keys); f > 0 {
				return f
			}
		case []any:
			for _, elem := range t {
				if em, ok := elem.(map[string]any); ok {
					if f := findPositiveNumericKey(em, keys); f > 0 {
						return f
					}
				}
			}
		}
	}
	return 0
}

func toPositiveFloat(v any) float64 {
	switch t := v.(type) {
	case float64:
		if t > 0 {
			return t
		}
	case float32:
		if t > 0 {
			return float64(t)
		}
	case int:
		if t > 0 {
			return float64(t)
		}
	case int32:
		if t > 0 {
			return float64(t)
		}
	case int64:
		if t > 0 {
			return float64(t)
		}
	case uint32:
		if t > 0 {
			return float64(t)
		}
	case uint64:
		if t > 0 {
			return float64(t)
		}
	case string:
		if f, err := strconv.ParseFloat(strings.TrimSpace(t), 64); err == nil && f > 0 {
			return f
		}
	}
	return 0
}

func extractUseAltMapFromMSet(m map[string]any) bool {
	if len(m) == 0 {
		return false
	}
	if b, ok := m["useAlternativeMapCoord"].(bool); ok && b {
		return true
	}
	if sub, ok := m["mission"]; ok {
		switch t := sub.(type) {
		case map[string]any:
			if b, ok := t["useAlternativeMapCoord"].(bool); ok && b {
				return true
			}
		case []any:
			for _, elem := range t {
				if em, ok := elem.(map[string]any); ok {
					if b, ok := em["useAlternativeMapCoord"].(bool); ok && b {
						return true
					}
				}
			}
		}
	}
	return false
}
