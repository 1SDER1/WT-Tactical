package store

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"wt-replay-analyzer/internal/model"
)

func makeTestBattles(targetPlayer string) []*model.BattleRecord {
	makePoland := func(sid string, startTime int64, variant string) *model.BattleRecord {
		return &model.BattleRecord{
			SessionID:      sid,
			Source:         "server_cdn",
			IsServerReplay: true,
			LevelID:        "avg_poland",
			MissionFile:    "gamedata/missions/cta/tanks/poland/" + variant + ".blk",
			BattleType:     "realistic",
			StartTime:      startTime,
			DurationSec:    460,
			Players: []model.PlayerSummary{
				{
					UID: "u_target", Name: targetPlayer, Team: 1,
					Vehicles: []string{"ussr_t_80u", "ussr_bmp_2m"}, VehicleClass: "medium_tank", VehicleClasses: []string{"medium_tank", "light_tank"},
				},
				{
					UID: "u_ally_air", Name: "GhostFlank", Team: 1,
					Vehicles: []string{"ussr_ka_52"}, VehicleClass: "helicopter", VehicleClasses: []string{"helicopter"},
				},
				{
					UID: "u_enemy_1", Name: "TigerAce88", Team: 2,
					Vehicles: []string{"germ_leopard_2a7v"}, VehicleClass: "medium_tank", VehicleClasses: []string{"medium_tank"},
				},
			},
			Tracks: map[string][]model.TrackPoint{
				"u_target": {
					{T: 0, X: 2739, Y: 12, Z: 2121, Alive: true, VehicleClass: "medium_tank"},
					{T: 120, X: 2030, Y: 12, Z: 2272, Alive: true, VehicleClass: "medium_tank"},
				},
			},
		}
	}

	return []*model.BattleRecord{
		makePoland("0000test00000001", 1734300000, "poland_dom"),
		makePoland("0000test00000002", 1734310800, "poland_dom"),
		makePoland("0000test00000003", 1734321600, "poland_conq1"),
		{
			SessionID:      "0000test00000004",
			Source:         "server_cdn",
			IsServerReplay: true,
			LevelID:        "avg_normandy",
			MissionFile:    "gamedata/missions/cta/tanks/normandy/normandy_dom.blk",
			BattleType:     "realistic",
			StartTime:      1734332400,
			DurationSec:    420,
			Players: []model.PlayerSummary{
				{
					UID: "u_target", Name: targetPlayer, Team: 1,
					Vehicles: []string{"ussr_t_80u"}, VehicleClass: "medium_tank", VehicleClasses: []string{"medium_tank"},
				},
			},
			Tracks: map[string][]model.TrackPoint{
				"u_target": {
					{T: 0, X: 2902, Y: 12, Z: 3401, Alive: true, VehicleClass: "medium_tank"},
				},
			},
		},
	}
}

func TestStoreSaveGetListDelete(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	if got := st.List(ListFilter{}); len(got) != 0 {
		t.Fatalf("expected empty list, got %d", len(got))
	}

	battles := makeTestBattles("AceCommander")
	for _, b := range battles {
		if err := st.Save(b); err != nil {
			t.Fatalf("Save %s: %v", b.SessionID, err)
		}
	}

	// Verify gzip file exists on disk
	gzPath := filepath.Join(dir, "battles", battles[0].SessionID+".json.gz")
	if info, err := os.Stat(gzPath); err != nil || info.Size() == 0 {
		t.Fatalf("expected non-empty gzip file at %s, err=%v", gzPath, err)
	}

	// Verify List is sorted newest StartTime first
	all := st.List(ListFilter{})
	if len(all) != len(battles) {
		t.Fatalf("expected %d battles, got %d", len(battles), len(all))
	}
	for i := 1; i < len(all); i++ {
		if all[i-1].StartTime < all[i].StartTime {
			t.Fatalf("index not sorted newest first: [%d]=%d < [%d]=%d", i-1, all[i-1].StartTime, i, all[i].StartTime)
		}
	}

	// Filter by player substring (case-insensitive)
	byPlayer := st.List(ListFilter{Player: "acecomm"})
	if len(byPlayer) != 4 {
		t.Fatalf("expected 4 battles for player substring, got %d", len(byPlayer))
	}
	byEnemy := st.List(ListFilter{Player: "tigerace"})
	if len(byEnemy) != 3 {
		t.Fatalf("expected 3 poland battles containing TigerAce88, got %d", len(byEnemy))
	}

	// Filter by exact LevelID and BattleType
	byLevel := st.List(ListFilter{LevelID: "avg_poland", BattleType: "realistic"})
	if len(byLevel) != 3 {
		t.Fatalf("expected 3 avg_poland realistic battles, got %d", len(byLevel))
	}
	if len(st.List(ListFilter{LevelID: "poland"})) != 0 {
		t.Fatalf("expected exact LevelID filter not to match substring")
	}
	if len(st.List(ListFilter{BattleType: "arcade"})) != 0 {
		t.Fatalf("expected 0 arcade battles")
	}

	// Reload store from disk to verify persistence
	st2, err := New(dir)
	if err != nil {
		t.Fatalf("reload New: %v", err)
	}
	if len(st2.List(ListFilter{})) != 4 {
		t.Fatalf("expected 4 persisted battles on reload, got %d", len(st2.List(ListFilter{})))
	}

	got, err := st2.Get("0000test00000001")
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if got.LevelID != "avg_poland" || len(got.Tracks["u_target"]) == 0 {
		t.Fatalf("unexpected decoded record: level=%s trackLen=%d", got.LevelID, len(got.Tracks["u_target"]))
	}

	// Delete and verify removal
	if err := st2.Delete("0000test00000001"); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, err := st2.Get("0000test00000001"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound after delete, got %v", err)
	}
	if err := st2.Delete("0000test00000001"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on second delete, got %v", err)
	}
	if len(st2.List(ListFilter{})) != 3 {
		t.Fatalf("expected 3 battles after delete, got %d", len(st2.List(ListFilter{})))
	}
}

func TestStoreInvalidSessionIDAndConcurrency(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	if err := st.Save(&model.BattleRecord{SessionID: "../escape"}); !errors.Is(err, ErrInvalidSessionID) {
		t.Fatalf("expected ErrInvalidSessionID, got %v", err)
	}

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			rec := &model.BattleRecord{
				SessionID:  "concurrent_" + string(rune('a'+idx)),
				LevelID:    "avg_poland",
				BattleType: "realistic",
				StartTime:  int64(1700000000 + idx),
				Players:    []model.PlayerSummary{{UID: "u1", Name: "Tester", Team: 1}},
			}
			if err := st.Save(rec); err != nil {
				t.Errorf("concurrent Save %d: %v", idx, err)
			}
			_ = st.List(ListFilter{LevelID: "avg_poland"})
		}(i)
	}
	wg.Wait()

	if got := len(st.List(ListFilter{})); got != 8 {
		t.Fatalf("expected 8 battles after concurrent saves, got %d", got)
	}
}

func TestStoreDeleteManyDeleteAllAndMetaFields(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	battles := makeTestBattles("MetaAuthor")
	battles[0].AuthorUID = "u_target"
	battles[0].MissionVariant = "poland_dom"
	battles[0].MissionLabel = "Превосходство (3 точки)"
	battles[0].CapturePointsCount = 3
	battles[0].BattleRating = 12.7
	battles[0].AuthorBR = 12.0
	for _, rec := range battles {
		if err := st.Save(rec); err != nil {
			t.Fatal(err)
		}
	}

	list := st.List(ListFilter{})
	var meta0 model.BattleMeta
	for _, m := range list {
		if m.SessionID == battles[0].SessionID {
			meta0 = m
		}
	}
	if meta0.MissionVariant != "poland_dom" || meta0.CapturePointsCount != 3 || meta0.BattleRating != 12.7 || meta0.AuthorBR != 12.0 || !meta0.HasAir {
		t.Fatalf("unexpected enriched meta fields: %+v", meta0)
	}
	if len(meta0.PlayerVehicles) < 2 || meta0.PlayerVehicles[0] != "ussr_t_80u" || meta0.PlayerVehicles[1] != "ussr_bmp_2m" {
		t.Fatalf("expected author vehicles prioritized first, got %+v", meta0.PlayerVehicles)
	}

	// DeleteMany removes matching entries and skips unknown ones cleanly.
	delN, err := st.DeleteMany([]string{battles[0].SessionID, battles[2].SessionID, "missing_id"})
	if err != nil || delN != 2 || len(st.List(ListFilter{})) != 2 {
		t.Fatalf("DeleteMany got (%d, %v), remaining=%d", delN, err, len(st.List(ListFilter{})))
	}

	// DeleteAll clears remaining .json.gz and also any stray .json file.
	stray := filepath.Join(dir, "battles", "stray_battle.json")
	if err := os.WriteFile(stray, []byte(`{}`), 0o644); err != nil {
		t.Fatal(err)
	}
	delAll, err := st.DeleteAll()
	if err != nil || delAll != 3 || len(st.List(ListFilter{})) != 0 {
		t.Fatalf("DeleteAll got (%d, %v), remaining=%d", delAll, err, len(st.List(ListFilter{})))
	}
}
