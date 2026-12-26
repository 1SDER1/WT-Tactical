package store

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"wt-replay-analyzer/internal/model"
	"wt-replay-analyzer/internal/parser"
)

func TestStoreSaveGetListDelete(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	if got := st.List(ListFilter{}); len(got) != 0 {
		t.Fatalf("expected empty list, got %d", len(got))
	}

	demos := parser.GenerateDemoBattles("AceCommander")
	for _, b := range demos {
		if err := st.Save(b); err != nil {
			t.Fatalf("Save %s: %v", b.SessionID, err)
		}
	}

	// Verify gzip file exists on disk
	gzPath := filepath.Join(dir, "battles", demos[0].SessionID+".json.gz")
	if info, err := os.Stat(gzPath); err != nil || info.Size() == 0 {
		t.Fatalf("expected non-empty gzip file at %s, err=%v", gzPath, err)
	}

	// Verify List is sorted newest StartTime first
	all := st.List(ListFilter{})
	if len(all) != len(demos) {
		t.Fatalf("expected %d battles, got %d", len(demos), len(all))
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

	got, err := st2.Get("0000demo00000001")
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if got.LevelID != "avg_poland" || len(got.Tracks["u_target"]) == 0 {
		t.Fatalf("unexpected decoded record: level=%s trackLen=%d", got.LevelID, len(got.Tracks["u_target"]))
	}

	// Delete and verify removal
	if err := st2.Delete("0000demo00000001"); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, err := st2.Get("0000demo00000001"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound after delete, got %v", err)
	}
	if err := st2.Delete("0000demo00000001"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on second delete, got %v", err)
	}
	if len(st2.List(ListFilter{})) != 3 {
		t.Fatalf("expected 3 battles after delete, got %d", len(st2.List(ListFilter{})))
	}
}

func TestStoreEnsureSeedDemoOnlyWhenEmpty(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	if err := st.EnsureSeedDemo("FirstSeed"); err != nil {
		t.Fatalf("EnsureSeedDemo: %v", err)
	}
	if len(st.List(ListFilter{})) != 4 {
		t.Fatalf("expected 4 seeded battles, got %d", len(st.List(ListFilter{})))
	}

	// Second call with a different player name must NOT overwrite or add
	if err := st.EnsureSeedDemo("SecondSeed"); err != nil {
		t.Fatalf("second EnsureSeedDemo: %v", err)
	}
	if len(st.List(ListFilter{Player: "SecondSeed"})) != 0 {
		t.Fatalf("EnsureSeedDemo should not re-seed when store is non-empty")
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
	demos := parser.GenerateDemoBattles("MetaAuthor")
	demos[0].AuthorUID = "u_target"
	demos[0].MissionVariant = "poland_dom"
	demos[0].MissionLabel = "Превосходство (3 точки)"
	demos[0].CapturePointsCount = 3
	demos[0].BattleRating = 12.7
	demos[0].AuthorBR = 12.0
	for _, rec := range demos {
		if err := st.Save(rec); err != nil {
			t.Fatal(err)
		}
	}

	list := st.List(ListFilter{})
	var meta0 model.BattleMeta
	for _, m := range list {
		if m.SessionID == demos[0].SessionID {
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
	delN, err := st.DeleteMany([]string{demos[0].SessionID, demos[2].SessionID, "missing_id"})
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
