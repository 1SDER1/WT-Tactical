package parser

import (
	"os"
	"path/filepath"
	"testing"

	"wt-replay-analyzer/internal/model"
)

func TestVehicleBRCatalogAndComputeBattleBR(t *testing.T) {
	// Missing file must be non-fatal.
	n, err := LoadVehicleBRCatalog(filepath.Join(t.TempDir(), "missing_vehicles_br.json"))
	if err != nil || n != 0 {
		t.Fatalf("missing catalog expected (0, nil), got (%d, %v)", n, err)
	}

	tmpPath := filepath.Join(t.TempDir(), "vehicles_br.json")
	content := `{
		"ussr_t_80bvm": {"ab": 12.0, "rb": 12.0, "sb": 12.0},
		"su_25sm3": {"ab": 12.3, "rb": 12.7, "sb": 12.7, "tank_rb": 13.3, "tank_sb": 13.0},
		"germ_leopard_2a7v": {"ab": 12.0, "rb": 12.3, "sb": 12.3}
	}`
	if err := os.WriteFile(tmpPath, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	count, err := LoadVehicleBRCatalog(tmpPath)
	if err != nil || count != 3 {
		t.Fatalf("LoadVehicleBRCatalog got (%d, %v), want (3, nil)", count, err)
	}

	// Verify mode selection and ground override.
	if got := VehicleBR("SU_25SM3.blk", "realistic", true); got != 13.3 {
		t.Fatalf("ground RB BR got %v, want 13.3", got)
	}
	if got := VehicleBR("su_25sm3", "realistic", false); got != 12.7 {
		t.Fatalf("air RB BR got %v, want 12.7", got)
	}
	if got := VehicleBR("su_25sm3", "arcade", true); got != 12.3 {
		t.Fatalf("arcade BR got %v, want 12.3", got)
	}
	if got := VehicleBR("su_25sm3", "simulator", true); got != 13.0 {
		t.Fatalf("ground SB BR got %v, want 13.0", got)
	}
	if got := VehicleBR("su_25sm3", "simulator", false); got != 12.7 {
		t.Fatalf("air SB BR got %v, want 12.7", got)
	}
	if got := VehicleBR("unknown_tank", "realistic", true); got != 0 {
		t.Fatalf("unknown BR got %v, want 0", got)
	}

	rec := &model.BattleRecord{
		LevelID:     "avg_poland",
		MissionFile: "gamedata/missions/cta/tanks/poland/poland_dom.blk",
		BattleType:  "realistic",
		AuthorUID:   "u_author",
		Players: []model.PlayerSummary{
			{UID: "u_author", Name: "Author", Vehicles: []string{"ussr_t_80bvm"}},
			{UID: "u_other", Name: "CAS", Vehicles: []string{"su_25sm3"}},
			{UID: "u_enemy", Name: "Enemy", Vehicles: []string{"germ_leopard_2a7v"}},
		},
	}
	battleBR, authorBR := ComputeBattleBR(rec)
	if battleBR != 13.3 || authorBR != 12.0 {
		t.Fatalf("ComputeBattleBR got (%.1f, %.1f), want (13.3, 12.0)", battleBR, authorBR)
	}
	PopulateBattleBR(rec)
	if rec.BattleRating != 13.3 || rec.AuthorBR != 12.0 {
		t.Fatalf("PopulateBattleBR got (%.1f, %.1f), want (13.3, 12.0)", rec.BattleRating, rec.AuthorBR)
	}

	// Verify m_set fallback helper.
	mset := map[string]any{
		"mission": []any{
			map[string]any{"battleRating": 6.7, "useAlternativeMapCoord": true},
		},
	}
	if got := extractBRFromMSet(mset); got != 6.7 {
		t.Fatalf("extractBRFromMSet got %v, want 6.7", got)
	}
	if !extractUseAltMapFromMSet(mset) {
		t.Fatalf("extractUseAltMapFromMSet expected true")
	}
}

func TestNormalizeMissionVariantAndLabel(t *testing.T) {
	cases := []struct {
		mission string
		level   string
		want    string
	}{
		{"gamedata/missions/cta/tanks/arctic/arctic_dom.blk", "avg_arctic", "arctic_dom"},
		{"gamedata/missions/cta/tanks/arctic/night_arctic_dom.blk", "avg_arctic", "arctic_dom"},
		{"gamedata/missions/cta/tanks/arctic/evening_arctic_02_dom.blkx", "avg_arctic", "arctic_02_dom"},
		{"gamedata/missions/cta/tanks/arctic/morning_arctic_conq1.blk", "avg_arctic", "arctic_conq1"},
		{"gamedata/missions/cta/tanks/arctic/dusk_arctic_conq2.blk", "avg_arctic", "arctic_conq2"},
		{"gamedata/missions/cta/tanks/arctic/arctic_conq3.blk", "avg_arctic", "arctic_conq3"},
		{"gamedata/missions/cta/tanks/arctic/arctic_bttl.blk", "avg_arctic", "arctic_bttl"},
		{"", "avg_arctic", "avg_arctic_other"},
	}
	for _, tc := range cases {
		if got := NormalizeMissionVariant(tc.mission, tc.level); got != tc.want {
			t.Fatalf("NormalizeMissionVariant(%q, %q) = %q, want %q", tc.mission, tc.level, got, tc.want)
		}
	}

	labelCases := []struct {
		variant string
		mode    string
		caps    int
		alt     bool
		want    string
	}{
		{"arctic_dom", "dom", 3, false, "Превосходство (3 точки)"},
		{"arctic_02_dom", "dom", 3, false, "Превосходство #2 (3 точки)"},
		{"arctic_conq1", "conq", 1, false, "Захват #1 (1 точка)"},
		{"arctic_conq2", "conq", 1, false, "Захват #2 (1 точка)"},
		{"arctic_conq3", "conq", 1, false, "Захват #3 (1 точка)"},
		{"arctic_bttl", "bttl", 2, false, "Сражение (2 точки)"},
		{"european_province_dom", "dom", 3, true, "Превосходство (3 точки) · Большая"},
	}
	for _, tc := range labelCases {
		if got := FormatMissionVariantLabel(tc.variant, tc.mode, tc.caps, tc.alt); got != tc.want {
			t.Fatalf("FormatMissionVariantLabel(%q, %q, %d, %v) = %q, want %q", tc.variant, tc.mode, tc.caps, tc.alt, got, tc.want)
		}
	}
}
