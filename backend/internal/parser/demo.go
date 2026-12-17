package parser

import (
	"fmt"
	"math"

	"wt-replay-analyzer/internal/model"
)

// GenerateDemoBattles builds 4 realistic tank BattleRecords (3 on avg_poland for
// multi-battle overlay testing + 1 on avg_normandy) strictly in Dagor world meters.
func GenerateDemoBattles(targetPlayer string) []*model.BattleRecord {
	if targetPlayer == "" {
		targetPlayer = "PlayerOne"
	}
	return []*model.BattleRecord{
		buildPolandBattle("0000demo00000001", targetPlayer, 1, "gamedata/missions/cta/tanks/poland/poland_dom.blk", 1734300000, 1),
		buildPolandBattle("0000demo00000002", targetPlayer, 1, "gamedata/missions/cta/tanks/poland/poland_dom.blk", 1734310800, 2),
		buildPolandBattle("0000demo00000003", targetPlayer, 2, "gamedata/missions/cta/tanks/poland/poland_conq1.blk", 1734321600, 3),
		buildNormandyBattle("0000demo00000004", targetPlayer, 1, 1734332400),
	}
}

type waypoint struct {
	t       float32
	x, z    float32
	lookYaw float32
}

func buildPolandBattle(sessionID, targetName string, targetTeam int, missionFile string, startTime int64, variant int) *model.BattleRecord {
	bounds := DefaultMapBounds("avg_poland")
	zones := []model.MapZone{
		{ID: "A", Kind: "capture", X: -260, Z: 480, Radius: 110},
		{ID: "B", Kind: "capture", X: -40, Z: 40, Radius: 110},
		{ID: "C", Kind: "capture", X: 180, Z: -420, Radius: 110},
		{ID: "T1-N", Kind: "spawn_t1", X: -1380, Z: 520, Radius: 140, Team: 1},
		{ID: "T1-S", Kind: "spawn_t1", X: -1320, Z: -480, Radius: 140, Team: 1},
		{ID: "T2-N", Kind: "spawn_t2", X: 1380, Z: 560, Radius: 140, Team: 2},
		{ID: "T2-S", Kind: "spawn_t2", X: 1340, Z: -520, Radius: 140, Team: 2},
	}

	enemyTeam := 2
	if targetTeam == 2 {
		enemyTeam = 1
	}

	players := []model.PlayerSummary{
		{UID: "u_target", Name: targetName, Team: targetTeam, SquadID: 1, Vehicles: []string{"ussr_t_80u", "ussr_bmp_2m"}, Kills: 3, Deaths: 1, Assists: 1, Captures: 1},
		{UID: "u_ally_1", Name: "Sokol_RU", Team: targetTeam, SquadID: 1, Vehicles: []string{"ussr_t_72b3"}, Kills: 2, Deaths: 1, Assists: 2},
		{UID: "u_ally_2", Name: "PanzerV", Team: targetTeam, SquadID: 2, Vehicles: []string{"germ_leopard_2a6"}, Kills: 4, Deaths: 0, Captures: 1},
		{UID: "u_ally_3", Name: "Kestrel99", Team: targetTeam, SquadID: 2, Vehicles: []string{"us_m1a2_abrams"}, Kills: 1, Deaths: 2},
		{UID: "u_ally_4", Name: "BorschtTank", Team: targetTeam, SquadID: 3, Vehicles: []string{"ussr_t_90m"}, Kills: 2, Deaths: 1},
		{UID: "u_ally_5", Name: "GhostFlank", Team: targetTeam, SquadID: 3, Vehicles: []string{"sw_strv_122b"}, Kills: 3, Deaths: 1},
		{UID: "u_enemy_1", Name: "TigerAce88", Team: enemyTeam, SquadID: 4, Vehicles: []string{"germ_leopard_2a7v"}, Kills: 2, Deaths: 1, Captures: 1},
		{UID: "u_enemy_2", Name: "DesertFox", Team: enemyTeam, SquadID: 4, Vehicles: []string{"us_m1a2_sep"}, Kills: 1, Deaths: 2},
		{UID: "u_enemy_3", Name: "IronViper", Team: enemyTeam, SquadID: 5, Vehicles: []string{"uk_challenger_2"}, Kills: 2, Deaths: 1},
		{UID: "u_enemy_4", Name: "RedBaron", Team: enemyTeam, SquadID: 5, Vehicles: []string{"ussr_t_80bvm"}, Kills: 3, Deaths: 1},
		{UID: "u_enemy_5", Name: "ShadowSniper", Team: enemyTeam, SquadID: 6, Vehicles: []string{"fr_leclerc_s2"}, Kills: 1, Deaths: 1},
		{UID: "u_enemy_6", Name: "NordicWolf", Team: enemyTeam, SquadID: 6, Vehicles: []string{"sw_cv_90120"}, Kills: 0, Deaths: 2},
	}

	tracks := make(map[string][]model.TrackPoint, len(players))
	var events []model.BattleEvent

	// Target player route varies across the 3 battles so multi-battle overlay shows distinct habits!
	var targetRoute []waypoint
	switch variant {
	case 1: // North mill flank -> A -> overlooks B
		targetRoute = []waypoint{
			{0, -1380, 520, 1.45},
			{60, -980, 680, 1.55},
			{130, -540, 740, 1.85},
			{195, -260, 510, 2.05},
			{270, -180, 420, 2.35},
			{340, 90, 320, 2.65},
			{420, 260, 190, 2.95},
		}
		events = append(events,
			model.BattleEvent{T: 195, Type: "capture", ActorUID: "u_target", ActorName: targetName, X: -260, Z: 480, Text: "Captured A"},
			model.BattleEvent{T: 255, Type: "kill", ActorUID: "u_target", ActorName: targetName, TargetUID: "u_enemy_1", Target: "TigerAce88", X: -185, Z: 430, Weapon: "125mm_3bm46"},
			model.BattleEvent{T: 335, Type: "kill", ActorUID: "u_target", ActorName: targetName, TargetUID: "u_enemy_3", Target: "IronViper", X: 80, Z: 325, Weapon: "125mm_3bm46"},
			model.BattleEvent{T: 420, Type: "death", ActorUID: "u_enemy_4", ActorName: "RedBaron", TargetUID: "u_target", Target: targetName, X: 260, Z: 190, Weapon: "125mm_3bm60"},
		)
	case 2: // Town rush through B -> ambush south road
		targetRoute = []waypoint{
			{0, -1320, -480, 1.25},
			{65, -860, -240, 1.15},
			{140, -420, -40, 1.40},
			{210, -60, 30, 1.75},
			{290, 110, -120, 2.10},
			{370, 240, -350, 1.50},
			{450, 480, -390, 1.10},
		}
		events = append(events,
			model.BattleEvent{T: 210, Type: "capture", ActorUID: "u_target", ActorName: targetName, X: -40, Z: 40, Text: "Captured B"},
			model.BattleEvent{T: 280, Type: "kill", ActorUID: "u_target", ActorName: targetName, TargetUID: "u_enemy_2", Target: "DesertFox", X: 95, Z: -105, Weapon: "125mm_3bm46"},
			model.BattleEvent{T: 365, Type: "kill", ActorUID: "u_target", ActorName: targetName, TargetUID: "u_enemy_6", Target: "NordicWolf", X: 230, Z: -340, Weapon: "125mm_3bm46"},
			model.BattleEvent{T: 450, Type: "death", ActorUID: "u_enemy_5", ActorName: "ShadowSniper", TargetUID: "u_target", Target: targetName, X: 480, Z: -390, Weapon: "120mm_ofl_120_f1"},
		)
	default: // Team 2 spawn (East -> North ridge flank)
		targetRoute = []waypoint{
			{0, 1380, 560, -1.55},
			{65, 920, 720, -1.60},
			{140, 460, 780, -1.80},
			{220, 80, 620, -2.10},
			{300, -220, 490, -2.35},
			{390, -480, 320, -2.50},
			{460, -640, 140, -2.70},
		}
		events = append(events,
			model.BattleEvent{T: 295, Type: "capture", ActorUID: "u_target", ActorName: targetName, X: -260, Z: 480, Text: "Captured A"},
			model.BattleEvent{T: 310, Type: "kill", ActorUID: "u_target", ActorName: targetName, TargetUID: "u_enemy_2", Target: "DesertFox", X: -230, Z: 485, Weapon: "125mm_3bm46"},
			model.BattleEvent{T: 385, Type: "kill", ActorUID: "u_target", ActorName: targetName, TargetUID: "u_enemy_3", Target: "IronViper", X: -475, Z: 325, Weapon: "125mm_3bm46"},
			model.BattleEvent{T: 460, Type: "death", ActorUID: "u_enemy_1", ActorName: "TigerAce88", TargetUID: "u_target", Target: targetName, X: -640, Z: 140, Weapon: "120mm_dm53"},
		)
	}
	tracks["u_target"] = interpolateRoute(targetRoute, 5.0, 0)

	// Generate ally and enemy tracks across north/center/south lanes.
	allySign := float32(1)
	if targetTeam == 2 {
		allySign = -1
	}

	allyRoutes := map[string][]waypoint{
		"u_ally_1": {{0, -1350 * allySign, 470, 1.5 * allySign}, {110, -720 * allySign, 520, 1.6 * allySign}, {230, -240 * allySign, 450, 1.8 * allySign}, {380, 140 * allySign, 240, 2.0 * allySign}, {460, 220 * allySign, 180, 2.2 * allySign}},
		"u_ally_2": {{0, -1340 * allySign, 80, 1.5 * allySign}, {120, -680 * allySign, 90, 1.5 * allySign}, {250, -60 * allySign, 60, 1.6 * allySign}, {460, 320 * allySign, 10, 1.4 * allySign}},
		"u_ally_3": {{0, -1310 * allySign, -460, 1.4 * allySign}, {130, -620 * allySign, -490, 1.5 * allySign}, {270, 120 * allySign, -440, 1.4 * allySign}, {420, 380 * allySign, -320, 1.2 * allySign}},
		"u_ally_4": {{0, -1360 * allySign, -120, 1.5 * allySign}, {150, -520 * allySign, -160, 1.6 * allySign}, {310, 40 * allySign, -110, 1.7 * allySign}, {460, 190 * allySign, -90, 1.6 * allySign}},
		"u_ally_5": {{0, -1300 * allySign, -540, 1.7 * allySign}, {140, -500 * allySign, -790, 1.5 * allySign}, {290, 210 * allySign, -820, 1.1 * allySign}, {460, 560 * allySign, -520, 0.8 * allySign}},
	}
	enemyRoutes := map[string][]waypoint{
		"u_enemy_1": {{0, 1360 * allySign, 540, -1.5 * allySign}, {115, 760 * allySign, 560, -1.6 * allySign}, {240, 160 * allySign, 470, -1.8 * allySign}, {340, -80 * allySign, 410, -1.9 * allySign}},
		"u_enemy_2": {{0, 1340 * allySign, 120, -1.5 * allySign}, {130, 620 * allySign, 80, -1.6 * allySign}, {260, 80 * allySign, 10, -1.7 * allySign}, {360, -120 * allySign, -40, -1.9 * allySign}},
		"u_enemy_3": {{0, 1320 * allySign, -480, -1.5 * allySign}, {125, 690 * allySign, -450, -1.5 * allySign}, {270, 220 * allySign, -410, -1.4 * allySign}, {420, -90 * allySign, -360, -1.3 * allySign}},
		"u_enemy_4": {{0, 1380 * allySign, 610, -1.4 * allySign}, {140, 640 * allySign, 790, -1.7 * allySign}, {290, 280 * allySign, 490, -2.1 * allySign}, {460, 340 * allySign, 240, -2.3 * allySign}},
		"u_enemy_5": {{0, 1350 * allySign, -560, -1.6 * allySign}, {150, 740 * allySign, -690, -1.4 * allySign}, {320, 490 * allySign, -520, -1.2 * allySign}, {460, 540 * allySign, -430, -1.1 * allySign}},
		"u_enemy_6": {{0, 1310 * allySign, -260, -1.5 * allySign}, {160, 540 * allySign, -310, -1.6 * allySign}, {340, 240 * allySign, -360, -1.7 * allySign}},
	}

	for uid, route := range allyRoutes {
		tracks[uid] = interpolateRoute(route, 5.0, 0)
	}
	for uid, route := range enemyRoutes {
		tracks[uid] = interpolateRoute(route, 5.0, 0)
	}

	return &model.BattleRecord{
		SessionID:      sessionID,
		Source:         "demo",
		IsServerReplay: true,
		LevelID:        "avg_poland",
		MissionFile:    missionFile,
		BattleType:     "realistic",
		Environment:    "Day",
		Visibility:     "Good",
		StartTime:      startTime,
		DurationSec:    460,
		Bounds:         bounds,
		Zones:          zones,
		Players:        players,
		Tracks:         tracks,
		Events:         events,
		TelemetryQuality: model.TelemetryQuality{
			HasPositions:  true,
			HasLookAngles: true,
			HasEvents:     true,
			ChunksCount:   6,
			ParserEngine:  "demo",
			ParserNotes:   []string{fmt.Sprintf("Synthetic realistic tank battle fixture #%d on avg_poland for UI/overlay testing.", variant)},
		},
	}
}

func buildNormandyBattle(sessionID, targetName string, targetTeam int, startTime int64) *model.BattleRecord {
	bounds := DefaultMapBounds("avg_normandy")
	zones := []model.MapZone{
		{ID: "A", Kind: "capture", X: -180, Z: 620, Radius: 110},
		{ID: "B", Kind: "capture", X: 40, Z: 120, Radius: 110},
		{ID: "C", Kind: "capture", X: 140, Z: -440, Radius: 110},
		{ID: "T1", Kind: "spawn_t1", X: -1280, Z: 180, Radius: 140, Team: 1},
		{ID: "T2", Kind: "spawn_t2", X: 1260, Z: 140, Radius: 140, Team: 2},
	}
	players := []model.PlayerSummary{
		{UID: "u_target", Name: targetName, Team: targetTeam, Vehicles: []string{"ussr_t_80u"}, Kills: 2, Deaths: 0, Captures: 1},
		{UID: "u_ally_1", Name: "PanzerV", Team: targetTeam, Vehicles: []string{"germ_leopard_2a6"}, Kills: 1, Deaths: 1},
		{UID: "u_enemy_1", Name: "NormandyAce", Team: 2, Vehicles: []string{"us_m1a2_abrams"}, Kills: 1, Deaths: 1},
		{UID: "u_enemy_2", Name: "BeachGuard", Team: 2, Vehicles: []string{"uk_challenger_2"}, Kills: 0, Deaths: 1},
	}
	tracks := map[string][]model.TrackPoint{
		"u_target": interpolateRoute([]waypoint{
			{0, -1280, 180, 1.3}, {80, -760, 480, 1.4}, {180, -210, 620, 1.7}, {320, 260, 540, 2.0}, {420, 520, 320, 2.2},
		}, 5.0, 0),
		"u_ally_1": interpolateRoute([]waypoint{
			{0, -1260, 140, 1.5}, {120, -540, 110, 1.5}, {260, 40, 120, 1.6}, {420, 310, 40, 1.5},
		}, 5.0, 0),
		"u_enemy_1": interpolateRoute([]waypoint{
			{0, 1260, 140, -1.4}, {120, 640, 460, -1.6}, {260, 180, 540, -1.7}, {320, 220, 510, -1.8},
		}, 5.0, 0),
		"u_enemy_2": interpolateRoute([]waypoint{
			{0, 1240, 100, -1.5}, {150, 560, 140, -1.5}, {300, 160, 120, -1.6},
		}, 5.0, 0),
	}
	events := []model.BattleEvent{
		{T: 185, Type: "capture", ActorUID: "u_target", ActorName: targetName, X: -180, Z: 620, Text: "Captured A"},
		{T: 320, Type: "kill", ActorUID: "u_target", ActorName: targetName, TargetUID: "u_enemy_1", Target: "NormandyAce", X: 255, Z: 535, Weapon: "125mm_3bm46"},
	}
	return &model.BattleRecord{
		SessionID:      sessionID,
		Source:         "demo",
		IsServerReplay: true,
		LevelID:        "avg_normandy",
		MissionFile:    "gamedata/missions/cta/tanks/normandy/normandy_dom.blk",
		BattleType:     "realistic",
		StartTime:      startTime,
		DurationSec:    420,
		Bounds:         bounds,
		Zones:          zones,
		Players:        players,
		Tracks:         tracks,
		Events:         events,
		TelemetryQuality: model.TelemetryQuality{
			HasPositions:  true,
			HasLookAngles: true,
			HasEvents:     true,
			ChunksCount:   5,
			ParserEngine:  "demo",
			ParserNotes:   []string{"Synthetic realistic tank battle fixture on avg_normandy."},
		},
	}
}

func interpolateRoute(wps []waypoint, stepSec float32, vehicleIdx uint8) []model.TrackPoint {
	if len(wps) == 0 {
		return nil
	}
	var out []model.TrackPoint
	for i := 0; i < len(wps)-1; i++ {
		a, b := wps[i], wps[i+1]
		dt := b.t - a.t
		if dt <= 0 {
			continue
		}
		steps := int(math.Ceil(float64(dt / stepSec)))
		if steps < 1 {
			steps = 1
		}
		dx := float64(b.x - a.x)
		dz := float64(b.z - a.z)
		hull := float32(math.Atan2(dx, dz)) // 0 = North (+Z), +pi/2 = East (+X)

		for s := 0; s < steps; s++ {
			frac := float32(s) / float32(steps)
			t := a.t + dt*frac
			x := a.x + (b.x-a.x)*frac
			z := a.z + (b.z-a.z)*frac
			// Smoothly interpolate look yaw + subtle realistic turret scan oscillation
			look := a.lookYaw + (b.lookYaw-a.lookYaw)*frac + float32(0.18*math.Sin(float64(t)*0.09))
			hCopy := hull
			lCopy := look
			out = append(out, model.TrackPoint{
				T:          t,
				X:          x,
				Y:          12.0,
				Z:          z,
				HullYaw:    &hCopy,
				LookYaw:    &lCopy,
				Alive:      true,
				VehicleIdx: vehicleIdx,
			})
		}
	}
	last := wps[len(wps)-1]
	lCopy := last.lookYaw
	out = append(out, model.TrackPoint{
		T:          last.t,
		X:          last.x,
		Y:          12.0,
		Z:          last.z,
		HullYaw:    &lCopy,
		LookYaw:    &lCopy,
		Alive:      true,
		VehicleIdx: vehicleIdx,
	})
	return out
}
