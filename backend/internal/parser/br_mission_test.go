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

func TestInferMissionMode(t *testing.T) {
	cases := []struct {
		mission    string
		battleType string
		want       string
	}{
		// Naval modes (must win before ground)
		{"gamedata/missions/cta/ships/coral_islands/coral_islands_ndom.blk", "", "ndom"},
		{"gamedata/missions/cta/ships/coral_islands/coral_islands_dom.blk", "naval_dom", "ndom"},
		{"gamedata/missions/cta/ships/ice_port/ice_port_nconq1.blk", "", "nconq"},
		{"gamedata/missions/cta/ships/ice_port/ice_port_conq.blk", "naval_conq", "nconq"},
		{"gamedata/missions/cta/ships/norway/norway_nbttl.blk", "", "nbttl"},
		{"gamedata/missions/cta/ships/norway/norway_battle.blk", "naval_bttl", "nbttl"},
		{"gamedata/missions/cta/ships/black_sea/black_sea_nenc.blk", "", "nenc"},
		{"gamedata/missions/cta/ships/black_sea/black_sea_encounter.blk", "", "nenc"},
		{"", "naval_enc", "nenc"},

		// Air modes
		{"gamedata/missions/cta/planes/enduring_confrontation/ec_afghanistan.blk", "", "ec"},
		{"gamedata/missions/cta/planes/krymsk_ec_01.blk", "", "ec"},
		{"gamedata/missions/cta/planes/krymsk_ec.blk", "", "ec"},
		{"gamedata/missions/cta/planes/arcade/ruhr_ad_01.blk", "", "air_dom"},
		{"gamedata/missions/cta/planes/arcade/air_dom_berlin.blk", "", "air_dom"},
		{"gamedata/missions/cta/planes/arcade/air_domin_02.blk", "", "air_dom"},
		{"gamedata/missions/cta/planes/arcade/gs_sicily.blk", "", "air_gs"},
		{"gamedata/missions/cta/planes/arcade/sicily_ground_strike.blk", "", "air_gs"},
		{"gamedata/missions/cta/planes/historical/ruhr_af_01.blk", "", "air_gs"},
		{"gamedata/missions/cta/planes/historical/af_dom_ruhr.blk", "", "air_gs"},
		{"", "air_battle", "air_gs"},
		{"gamedata/missions/cta/planes/arcade/frontline_berlin.blk", "", "air_gs"},
		{"gamedata/missions/cta/planes/arcade/berlin_fl_01.blk", "", "air_gs"},

		// Ground modes & edge cases
		{"gamedata/missions/cta/tanks/africa_desert/africa_desert_dom.blk", "", "dom"},
		{"gamedata/missions/cta/tanks/africa_desert/africa_desert_bttl.blk", "battle", "bttl"},
		{"gamedata/missions/cta/tanks/abandoned_factory/abandoned_factory_bttl.blk", "realistic", "bttl"},
		{"gamedata/missions/cta/tanks/poland/poland_conq1.blk", "", "conq"},
		{"gamedata/missions/cta/tanks/poland/poland_bto.blk", "", "bto"},
		{"", "domination", "dom"},
		{"", "conquest", "conq"},
		{"", "break", "bto"},
		{"gamedata/missions/cta/tanks/poland/poland_tdm.blk", "realistic", "other"},
		{"", "", "other"},
	}
	for _, tc := range cases {
		if got := InferMissionMode(tc.mission, tc.battleType); got != tc.want {
			t.Fatalf("InferMissionMode(%q, %q) = %q, want %q", tc.mission, tc.battleType, got, tc.want)
		}
	}
}

func TestInferSubmapAndFullLabel(t *testing.T) {
	submapCases := []struct {
		mission string
		level   string
		want    string
	}{
		{"gamedata/missions/cta/tanks/eastern_europe_province/european_province_dom.blk", "avg_eastern_europe", "Европейская провинция"},
		{`gamedata\missions\cta\tanks\eastern_europe_province\european_province_conq2.blk`, "avg_eastern_europe", "Европейская провинция"},
		{"european_province_dom", "avg_eastern_europe", "Европейская провинция"},
		{"gamedata/missions/cta/tanks/poland_fields/poland_02_dom.blk", "avg_poland", "Поля Польши"},
		{"gamedata/missions/cta/tanks/poland_snow_fields/poland_snow_02_dom.blk", "avg_poland_snow", "Поля Польши"},
		{"gamedata/missions/cta/tanks/sinai_sands/sinai_02_dom.blk", "avg_sinai", "Пески Синая"},
		{"gamedata/missions/cta/tanks/volokolamsk_surroundings/volokolamsk_02_dom.blk", "avg_volokolamsk", "Окрестности Волоколамска"},
		{"gamedata/missions/cta/tanks/poland/poland_dom.blk", "avg_poland", ""},
	}
	for _, tc := range submapCases {
		if got := InferSubmapLabel(tc.mission, tc.level); got != tc.want {
			t.Fatalf("InferSubmapLabel(%q, %q) = %q, want %q", tc.mission, tc.level, got, tc.want)
		}
	}

	labelCases := []struct {
		variant string
		mode    string
		submap  string
		caps    int
		large   bool
		want    string
	}{
		{"european_province_dom", "dom", "Европейская провинция", 3, true, "Европейская провинция · Превосходство (3 точки) · Большая"},
		{"poland_02_dom", "dom", "Поля Польши", 3, true, "Поля Польши · Превосходство #2 (3 точки) · Большая"},
		{"volokolamsk_dom", "dom", "", 3, false, "Превосходство (3 точки)"},
		{"ec_afghanistan", "ec", "", 0, false, "Противостояние"},
		{"air_dom_berlin", "air_dom", "", 0, false, "Превосходство в воздухе"},
		{"ruhr_gs_01", "air_gs", "", 0, false, "Авиабой"},
		{"coral_ndom", "ndom", "", 3, false, "Морское превосходство (3 точки)"},
		{"ice_nconq2", "nconq", "", 1, false, "Морской захват #2 (1 точка)"},
		{"norway_nbttl", "nbttl", "", 2, false, "Морское сражение (2 точки)"},
		{"black_sea_nenc", "nenc", "", 0, false, "Морское столкновение"},
		{"custom_other", "other", "", 0, false, "Миссия"},
	}
	for _, tc := range labelCases {
		if got := FormatMissionVariantLabelFull(tc.variant, tc.mode, tc.submap, tc.caps, tc.large); got != tc.want {
			t.Fatalf("FormatMissionVariantLabelFull(%q, %q, %q, %d, %v) = %q, want %q", tc.variant, tc.mode, tc.submap, tc.caps, tc.large, got, tc.want)
		}
	}
}
