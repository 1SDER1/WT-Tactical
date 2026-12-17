package parser

import (
	"fmt"
	"math"
	"strings"

	"wt-replay-analyzer/internal/model"
)

// GenerateDemoBattles builds 4 realistic tank+CAS BattleRecords (3 on avg_poland for
// multi-battle overlay testing + 1 on avg_normandy) strictly in real Dagor world meters.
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
	alt     float32 // optional Y altitude in meters (defaults to 12m for ground vehicles)
}

func buildPolandBattle(sessionID, targetName string, targetTeam int, missionFile string, startTime int64, variant int) *model.BattleRecord {
	// Exact avg_poland_tankmap.webp world-meter bounds [0, 0]..[4096, 4096]
	bounds := model.MapBounds{
		MapMin:    [2]float64{0, 0},
		MapMax:    [2]float64{4096, 4096},
		GridSteps: [2]float64{410, 410},
	}

	missionMode := "dom"
	if strings.Contains(strings.ToLower(missionFile), "conq") {
		missionMode = "conq"
	}

	// Exact avg_poland poland_dom capture & spawn coordinates (town around x=1800..2600, z=1500..2200)
	zones := []model.MapZone{
		{ID: "A", Kind: "capture", X: 2030, Z: 2272, Radius: 36, Team: 0},
		{ID: "B", Kind: "capture", X: 2046, Z: 1771, Radius: 36, Team: 0},
		{ID: "C", Kind: "capture", X: 2225, Z: 1373, Radius: 36, Team: 0},
		{ID: "T1-1", Kind: "spawn_t1", X: 2739, Z: 2121, Radius: 80, Team: 1},
		{ID: "T1-2", Kind: "spawn_t1", X: 3254, Z: 1587, Radius: 80, Team: 1},
		{ID: "T2-1", Kind: "spawn_t2", X: 1323, Z: 2082, Radius: 80, Team: 2},
		{ID: "T2-2", Kind: "spawn_t2", X: 1142, Z: 1462, Radius: 80, Team: 2},
	}
	if missionMode == "conq" {
		zones = []model.MapZone{
			{ID: "A", Kind: "capture", X: 2030, Z: 2272, Radius: 42, Team: 0},
			{ID: "T1-1", Kind: "spawn_t1", X: 2731, Z: 2120, Radius: 80, Team: 1},
			{ID: "T2-1", Kind: "spawn_t2", X: 1329, Z: 2082, Radius: 80, Team: 2},
		}
	}

	enemyTeam := 2
	if targetTeam == 2 {
		enemyTeam = 1
	}

	players := []model.PlayerSummary{
		{
			UID: "u_target", Name: targetName, Team: targetTeam, SquadID: 1,
			Vehicles: []string{"ussr_t_80u", "ussr_bmp_2m"}, VehicleClass: "medium_tank", VehicleClasses: []string{"medium_tank", "light_tank"},
			Kills: 3, Deaths: 1, Assists: 1, Captures: 1,
		},
		{
			UID: "u_ally_1", Name: "Sokol_RU", Team: targetTeam, SquadID: 1,
			Vehicles: []string{"ussr_bmp_2m"}, VehicleClass: "light_tank", VehicleClasses: []string{"light_tank"},
			Kills: 2, Deaths: 1, Assists: 2,
		},
		{
			UID: "u_ally_2", Name: "PanzerV", Team: targetTeam, SquadID: 2,
			Vehicles: []string{"ussr_is_4m"}, VehicleClass: "heavy_tank", VehicleClasses: []string{"heavy_tank"},
			Kills: 4, Deaths: 0, Captures: 1,
		},
		{
			UID: "u_ally_3", Name: "Kestrel99", Team: targetTeam, SquadID: 2,
			Vehicles: []string{"ussr_2s3m"}, VehicleClass: "spg", VehicleClasses: []string{"spg"},
			Kills: 1, Deaths: 2,
		},
		{
			UID: "u_ally_4", Name: "BorschtTank", Team: targetTeam, SquadID: 3,
			Vehicles: []string{"ussr_zprk_2s6"}, VehicleClass: "spaa", VehicleClasses: []string{"spaa"},
			Kills: 2, Deaths: 1,
		},
		{
			UID: "u_ally_5", Name: "GhostFlank", Team: targetTeam, SquadID: 3,
			Vehicles: []string{"ussr_ka_52"}, VehicleClass: "helicopter", VehicleClasses: []string{"helicopter"},
			Kills: 3, Deaths: 1,
		},
		{
			UID: "u_enemy_1", Name: "TigerAce88", Team: enemyTeam, SquadID: 4,
			Vehicles: []string{"germ_leopard_2a7v"}, VehicleClass: "medium_tank", VehicleClasses: []string{"medium_tank"},
			Kills: 2, Deaths: 1, Captures: 1,
		},
		{
			UID: "u_enemy_2", Name: "DesertFox", Team: enemyTeam, SquadID: 4,
			Vehicles: []string{"germ_pzkpfw_vi_ausf_b_tiger_iih"}, VehicleClass: "heavy_tank", VehicleClasses: []string{"heavy_tank"},
			Kills: 1, Deaths: 2,
		},
		{
			UID: "u_enemy_3", Name: "IronViper", Team: enemyTeam, SquadID: 5,
			Vehicles: []string{"germ_pzh_2000"}, VehicleClass: "spg", VehicleClasses: []string{"spg"},
			Kills: 2, Deaths: 1,
		},
		{
			UID: "u_enemy_4", Name: "RedBaron", Team: enemyTeam, SquadID: 5,
			Vehicles: []string{"us_f_16c_block_50"}, VehicleClass: "fighter", VehicleClasses: []string{"fighter"},
			Kills: 3, Deaths: 1,
		},
		{
			UID: "u_enemy_5", Name: "ShadowSniper", Team: enemyTeam, SquadID: 6,
			Vehicles: []string{"germ_flakpz_1a2_gepard"}, VehicleClass: "spaa", VehicleClasses: []string{"spaa"},
			Kills: 1, Deaths: 1,
		},
		{
			UID: "u_enemy_6", Name: "NordicWolf", Team: enemyTeam, SquadID: 6,
			Vehicles: []string{"sw_cv_90120"}, VehicleClass: "light_tank", VehicleClasses: []string{"light_tank"},
			Kills: 0, Deaths: 2,
		},
	}

	tracks := make(map[string][]model.TrackPoint, len(players))
	var events []model.BattleEvent
	var zoneStates []model.ZoneStateChange

	// Target player route varies across the 3 battles so multi-battle overlay shows distinct habits!
	var targetRoute []waypoint
	switch variant {
	case 1: // Team 1 East spawn -> North mill ridge -> Cap A -> pushes NW flank
		targetRoute = []waypoint{
			{0, 2739, 2121, -1.35, 12},
			{60, 2480, 2320, -1.45, 12},
			{130, 2210, 2390, -1.65, 12},
			{195, 2030, 2272, -1.80, 12},
			{270, 1840, 2340, -1.95, 12},
			{340, 1660, 2260, -2.10, 12},
			{420, 1520, 2140, -2.25, 12},
		}
		events = append(events,
			model.BattleEvent{T: 195, Type: "capture", ActorUID: "u_target", ActorName: targetName, X: 2030, Z: 2272, Text: "Captured A"},
			model.BattleEvent{T: 255, Type: "kill", ActorUID: "u_target", ActorName: targetName, TargetUID: "u_enemy_1", Target: "TigerAce88", X: 1890, Z: 2310, Weapon: "125mm_3bm46"},
			model.BattleEvent{T: 335, Type: "kill", ActorUID: "u_target", ActorName: targetName, TargetUID: "u_enemy_3", Target: "IronViper", X: 1680, Z: 2255, Weapon: "125mm_3bm46"},
			model.BattleEvent{T: 420, Type: "death", ActorUID: "u_enemy_4", ActorName: "RedBaron", TargetUID: "u_target", Target: targetName, X: 1520, Z: 2140, Weapon: "gbu_39"},
		)
		zoneStates = []model.ZoneStateChange{
			{T: 0, ZoneID: "A", Team: 0, Progress: 0},
			{T: 0, ZoneID: "B", Team: 0, Progress: 0},
			{T: 0, ZoneID: "C", Team: 0, Progress: 0},
			{T: 140, ZoneID: "B", Team: 2, Progress: -100},
			{T: 170, ZoneID: "C", Team: 1, Progress: 100},
			{T: 195, ZoneID: "A", Team: 1, Progress: 100},
			{T: 265, ZoneID: "B", Team: 0, Progress: 0},
			{T: 295, ZoneID: "B", Team: 1, Progress: 100},
			{T: 360, ZoneID: "C", Team: 2, Progress: -100},
		}
	case 2: // Team 1 South-East spawn -> Town rush through B -> ambush south road C
		targetRoute = []waypoint{
			{0, 3254, 1587, -1.60, 12},
			{65, 2820, 1690, -1.55, 12},
			{140, 2380, 1755, -1.50, 12},
			{210, 2046, 1771, -1.85, 12},
			{290, 2130, 1560, -2.55, 12},
			{370, 2225, 1373, -1.90, 12},
			{450, 1860, 1490, -1.35, 12},
		}
		events = append(events,
			model.BattleEvent{T: 210, Type: "capture", ActorUID: "u_target", ActorName: targetName, X: 2046, Z: 1771, Text: "Captured B"},
			model.BattleEvent{T: 280, Type: "kill", ActorUID: "u_target", ActorName: targetName, TargetUID: "u_enemy_2", Target: "DesertFox", X: 2115, Z: 1610, Weapon: "125mm_3bm46"},
			model.BattleEvent{T: 365, Type: "kill", ActorUID: "u_target", ActorName: targetName, TargetUID: "u_enemy_6", Target: "NordicWolf", X: 2210, Z: 1410, Weapon: "125mm_3bm46"},
			model.BattleEvent{T: 450, Type: "death", ActorUID: "u_enemy_5", ActorName: "ShadowSniper", TargetUID: "u_target", Target: targetName, X: 1860, Z: 1490, Weapon: "35mm_dm23"},
		)
		zoneStates = []model.ZoneStateChange{
			{T: 0, ZoneID: "A", Team: 0, Progress: 0},
			{T: 0, ZoneID: "B", Team: 0, Progress: 0},
			{T: 0, ZoneID: "C", Team: 0, Progress: 0},
			{T: 155, ZoneID: "A", Team: 2, Progress: -100},
			{T: 210, ZoneID: "B", Team: 1, Progress: 100},
			{T: 320, ZoneID: "A", Team: 0, Progress: 0},
			{T: 370, ZoneID: "C", Team: 1, Progress: 100},
			{T: 410, ZoneID: "B", Team: 2, Progress: -100},
		}
	default: // Team 2 West spawn -> NW flank -> Cap A -> pushes East
		targetRoute = []waypoint{
			{0, 1323, 2082, 1.35, 12},
			{65, 1540, 2290, 1.45, 12},
			{140, 1790, 2390, 1.60, 12},
			{220, 2030, 2272, 1.75, 12},
			{300, 2240, 2180, 1.80, 12},
			{390, 2440, 2020, 2.00, 12},
			{460, 2560, 1890, 2.15, 12},
		}
		events = append(events,
			model.BattleEvent{T: 225, Type: "capture", ActorUID: "u_target", ActorName: targetName, X: 2030, Z: 2272, Text: "Captured A"},
			model.BattleEvent{T: 310, Type: "kill", ActorUID: "u_target", ActorName: targetName, TargetUID: "u_enemy_2", Target: "DesertFox", X: 2250, Z: 2175, Weapon: "125mm_3bm46"},
			model.BattleEvent{T: 385, Type: "kill", ActorUID: "u_target", ActorName: targetName, TargetUID: "u_enemy_3", Target: "IronViper", X: 2435, Z: 2030, Weapon: "125mm_3bm46"},
			model.BattleEvent{T: 460, Type: "death", ActorUID: "u_enemy_1", ActorName: "TigerAce88", TargetUID: "u_target", Target: targetName, X: 2560, Z: 1890, Weapon: "120mm_dm53"},
		)
		zoneStates = []model.ZoneStateChange{
			{T: 0, ZoneID: "A", Team: 0, Progress: 0},
			{T: 150, ZoneID: "A", Team: 1, Progress: 100},
			{T: 205, ZoneID: "A", Team: 0, Progress: 0},
			{T: 225, ZoneID: "A", Team: 2, Progress: -100},
			{T: 390, ZoneID: "A", Team: 1, Progress: 100},
		}
	}
	tracks["u_target"] = interpolateRoute(targetRoute, 5.0, 0, "medium_tank")

	// Team 1 spawns East (x~2740..3250), Team 2 spawns West (x~1140..1325).
	// Mirror horizontally around center X=2048 when targetTeam == 2.
	mirrorX := func(x float32) float32 {
		if targetTeam == 2 {
			return 4096 - x
		}
		return x
	}
	mirrorYaw := func(y float32) float32 {
		if targetTeam == 2 {
			return -y
		}
		return y
	}

	allyRoutes := map[string]struct {
		vc  string
		wps []waypoint
	}{
		"u_ally_1": {
			vc: "light_tank",
			wps: []waypoint{
				{0, mirrorX(2720), 2150, mirrorYaw(-1.5), 12},
				{110, mirrorX(2320), 2340, mirrorYaw(-1.6), 12},
				{230, mirrorX(1980), 2240, mirrorYaw(-1.8), 12},
				{380, mirrorX(1740), 2060, mirrorYaw(-2.0), 12},
				{460, mirrorX(1620), 1980, mirrorYaw(-2.1), 12},
			},
		},
		"u_ally_2": {
			vc: "heavy_tank",
			wps: []waypoint{
				{0, mirrorX(2760), 2040, mirrorYaw(-1.6), 12},
				{120, mirrorX(2420), 1860, mirrorYaw(-1.6), 12},
				{250, mirrorX(2060), 1780, mirrorYaw(-1.5), 12},
				{460, mirrorX(1820), 1760, mirrorYaw(-1.5), 12},
			},
		},
		"u_ally_3": {
			vc: "spg",
			wps: []waypoint{
				{0, mirrorX(3220), 1590, mirrorYaw(-1.7), 12},
				{130, mirrorX(2790), 1470, mirrorYaw(-1.6), 12},
				{270, mirrorX(2360), 1390, mirrorYaw(-1.5), 12},
				{420, mirrorX(2180), 1430, mirrorYaw(-1.4), 12},
			},
		},
		"u_ally_4": {
			vc: "spaa",
			wps: []waypoint{
				{0, mirrorX(2820), 2090, mirrorYaw(-1.6), 12},
				{150, mirrorX(2660), 1920, mirrorYaw(-1.5), 12},
				{310, mirrorX(2590), 1860, mirrorYaw(-1.4), 12},
				{460, mirrorX(2610), 1890, mirrorYaw(-1.3), 12},
			},
		},
		"u_ally_5": {
			vc: "helicopter",
			wps: []waypoint{
				{0, mirrorX(3680), 2250, mirrorYaw(-1.55), 140},
				{140, mirrorX(3320), 2180, mirrorYaw(-1.60), 185},
				{290, mirrorX(3050), 1980, mirrorYaw(-1.70), 160},
				{460, mirrorX(3400), 1680, mirrorYaw(-1.40), 150},
			},
		},
	}

	enemyRoutes := map[string]struct {
		vc  string
		wps []waypoint
	}{
		"u_enemy_1": {
			vc: "medium_tank",
			wps: []waypoint{
				{0, mirrorX(1330), 2090, mirrorYaw(1.5), 12},
				{115, mirrorX(1680), 2210, mirrorYaw(1.6), 12},
				{240, mirrorX(1980), 2260, mirrorYaw(1.7), 12},
				{340, mirrorX(2150), 2140, mirrorYaw(1.8), 12},
			},
		},
		"u_enemy_2": {
			vc: "heavy_tank",
			wps: []waypoint{
				{0, mirrorX(1310), 1940, mirrorYaw(1.5), 12},
				{130, mirrorX(1720), 1840, mirrorYaw(1.6), 12},
				{260, mirrorX(2020), 1780, mirrorYaw(1.6), 12},
				{360, mirrorX(2180), 1710, mirrorYaw(1.7), 12},
			},
		},
		"u_enemy_3": {
			vc: "spg",
			wps: []waypoint{
				{0, mirrorX(1150), 1470, mirrorYaw(1.5), 12},
				{125, mirrorX(1580), 1450, mirrorYaw(1.5), 12},
				{270, mirrorX(1940), 1410, mirrorYaw(1.4), 12},
				{420, mirrorX(2140), 1430, mirrorYaw(1.3), 12},
			},
		},
		"u_enemy_4": {
			vc: "fighter",
			wps: []waypoint{
				{60, mirrorX(450), 2400, mirrorYaw(1.55), 850},
				{180, mirrorX(1950), 2200, mirrorYaw(1.65), 620},
				{310, mirrorX(3450), 1750, mirrorYaw(-1.80), 740},
				{440, mirrorX(1500), 2150, mirrorYaw(-1.55), 540},
			},
		},
		"u_enemy_5": {
			vc: "spaa",
			wps: []waypoint{
				{0, mirrorX(1260), 1620, mirrorYaw(1.4), 12},
				{150, mirrorX(1420), 1660, mirrorYaw(1.4), 12},
				{320, mirrorX(1510), 1630, mirrorYaw(1.3), 12},
				{460, mirrorX(1480), 1680, mirrorYaw(1.2), 12},
			},
		},
		"u_enemy_6": {
			vc: "light_tank",
			wps: []waypoint{
				{0, mirrorX(1180), 1440, mirrorYaw(1.6), 12},
				{160, mirrorX(1720), 1320, mirrorYaw(1.5), 12},
				{340, mirrorX(2210), 1380, mirrorYaw(1.4), 12},
			},
		},
	}

	for uid, route := range allyRoutes {
		tracks[uid] = interpolateRoute(route.wps, 5.0, 0, route.vc)
	}
	for uid, route := range enemyRoutes {
		tracks[uid] = interpolateRoute(route.wps, 5.0, 0, route.vc)
	}

	return &model.BattleRecord{
		SessionID:      sessionID,
		Source:         "demo",
		IsServerReplay: true,
		LevelID:        "avg_poland",
		MissionFile:    missionFile,
		MissionMode:    missionMode,
		BattleType:     "realistic",
		Environment:    "Day",
		Visibility:     "Good",
		StartTime:      startTime,
		DurationSec:    460,
		Bounds:         bounds,
		Zones:          zones,
		ZoneStates:     zoneStates,
		Players:        players,
		Tracks:         tracks,
		Events:         events,
		TelemetryQuality: model.TelemetryQuality{
			HasPositions:  true,
			HasLookAngles: true,
			HasEvents:     true,
			ChunksCount:   6,
			ParserEngine:  "demo",
			ParserNotes:   []string{fmt.Sprintf("Synthetic realistic tank+CAS battle fixture #%d on avg_poland [0..4096] for UI/overlay testing.", variant)},
		},
	}
}

func buildNormandyBattle(sessionID, targetName string, targetTeam int, startTime int64) *model.BattleRecord {
	// Exact avg_normandy_tankmap.webp world-meter bounds [0, 0]..[4096, 4096]
	bounds := model.MapBounds{
		MapMin:    [2]float64{0, 0},
		MapMax:    [2]float64{4096, 4096},
		GridSteps: [2]float64{410, 410},
	}
	// Exact avg_normandy normandy_dom capture & spawn coordinates
	zones := []model.MapZone{
		{ID: "A", Kind: "capture", X: 2293, Z: 3737, Radius: 36, Team: 0},
		{ID: "B", Kind: "capture", X: 2290, Z: 3393, Radius: 36, Team: 0},
		{ID: "C", Kind: "capture", X: 2292, Z: 2942, Radius: 36, Team: 0},
		{ID: "T1-1", Kind: "spawn_t1", X: 2902, Z: 3401, Radius: 80, Team: 1},
		{ID: "T1-2", Kind: "spawn_t1", X: 2902, Z: 3109, Radius: 80, Team: 1},
		{ID: "T2-1", Kind: "spawn_t2", X: 1668, Z: 3399, Radius: 80, Team: 2},
		{ID: "T2-2", Kind: "spawn_t2", X: 1679, Z: 3106, Radius: 80, Team: 2},
	}
	players := []model.PlayerSummary{
		{
			UID: "u_target", Name: targetName, Team: targetTeam,
			Vehicles: []string{"ussr_t_80u"}, VehicleClass: "medium_tank", VehicleClasses: []string{"medium_tank"},
			Kills: 2, Deaths: 0, Captures: 1,
		},
		{
			UID: "u_ally_1", Name: "PanzerV", Team: targetTeam,
			Vehicles: []string{"germ_leopard_2a6"}, VehicleClass: "medium_tank", VehicleClasses: []string{"medium_tank"},
			Kills: 1, Deaths: 1,
		},
		{
			UID: "u_enemy_1", Name: "NormandyAce", Team: 2,
			Vehicles: []string{"us_m1a2_abrams"}, VehicleClass: "medium_tank", VehicleClasses: []string{"medium_tank"},
			Kills: 1, Deaths: 1,
		},
		{
			UID: "u_enemy_2", Name: "BeachGuard", Team: 2,
			Vehicles: []string{"uk_challenger_2"}, VehicleClass: "medium_tank", VehicleClasses: []string{"medium_tank"},
			Kills: 0, Deaths: 1,
		},
	}
	tracks := map[string][]model.TrackPoint{
		"u_target": interpolateRoute([]waypoint{
			{0, 2902, 3401, -1.2, 12},
			{80, 2620, 3620, -1.4, 12},
			{180, 2293, 3737, -1.6, 12},
			{320, 1980, 3680, -1.8, 12},
			{420, 1840, 3520, -2.0, 12},
		}, 5.0, 0, "medium_tank"),
		"u_ally_1": interpolateRoute([]waypoint{
			{0, 2902, 3109, -1.5, 12},
			{120, 2560, 3320, -1.5, 12},
			{260, 2290, 3393, -1.6, 12},
			{420, 2060, 3340, -1.6, 12},
		}, 5.0, 0, "medium_tank"),
		"u_enemy_1": interpolateRoute([]waypoint{
			{0, 1668, 3399, 1.3, 12},
			{120, 1940, 3610, 1.5, 12},
			{260, 2180, 3700, 1.6, 12},
			{320, 2010, 3670, 1.7, 12},
		}, 5.0, 0, "medium_tank"),
		"u_enemy_2": interpolateRoute([]waypoint{
			{0, 1679, 3106, 1.5, 12},
			{150, 2020, 3260, 1.5, 12},
			{300, 2250, 3380, 1.6, 12},
		}, 5.0, 0, "medium_tank"),
	}
	events := []model.BattleEvent{
		{T: 185, Type: "capture", ActorUID: "u_target", ActorName: targetName, X: 2293, Z: 3737, Text: "Captured A"},
		{T: 320, Type: "kill", ActorUID: "u_target", ActorName: targetName, TargetUID: "u_enemy_1", Target: "NormandyAce", X: 1995, Z: 3675, Weapon: "125mm_3bm46"},
	}
	zoneStates := []model.ZoneStateChange{
		{T: 0, ZoneID: "A", Team: 0, Progress: 0},
		{T: 0, ZoneID: "B", Team: 0, Progress: 0},
		{T: 0, ZoneID: "C", Team: 0, Progress: 0},
		{T: 160, ZoneID: "C", Team: 2, Progress: -100},
		{T: 185, ZoneID: "A", Team: 1, Progress: 100},
		{T: 260, ZoneID: "B", Team: 1, Progress: 100},
		{T: 350, ZoneID: "B", Team: 2, Progress: -100},
	}
	return &model.BattleRecord{
		SessionID:      sessionID,
		Source:         "demo",
		IsServerReplay: true,
		LevelID:        "avg_normandy",
		MissionFile:    "gamedata/missions/cta/tanks/normandy/normandy_dom.blk",
		MissionMode:    "dom",
		BattleType:     "realistic",
		StartTime:      startTime,
		DurationSec:    420,
		Bounds:         bounds,
		Zones:          zones,
		ZoneStates:     zoneStates,
		Players:        players,
		Tracks:         tracks,
		Events:         events,
		TelemetryQuality: model.TelemetryQuality{
			HasPositions:  true,
			HasLookAngles: true,
			HasEvents:     true,
			ChunksCount:   5,
			ParserEngine:  "demo",
			ParserNotes:   []string{"Synthetic realistic tank battle fixture on avg_normandy [0..4096]."},
		},
	}
}

func interpolateRoute(wps []waypoint, stepSec float32, vehicleIdx uint8, vehicleClass string) []model.TrackPoint {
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

		altA := a.alt
		if altA == 0 {
			altA = 12.0
		}
		altB := b.alt
		if altB == 0 {
			altB = 12.0
		}

		for s := 0; s < steps; s++ {
			frac := float32(s) / float32(steps)
			t := a.t + dt*frac
			x := a.x + (b.x-a.x)*frac
			z := a.z + (b.z-a.z)*frac
			y := altA + (altB-altA)*frac
			// Smoothly interpolate look yaw + subtle realistic turret scan oscillation
			look := a.lookYaw + (b.lookYaw-a.lookYaw)*frac + float32(0.18*math.Sin(float64(t)*0.09))
			hCopy := hull
			lCopy := look
			out = append(out, model.TrackPoint{
				T:            t,
				X:            x,
				Y:            y,
				Z:            z,
				HullYaw:      &hCopy,
				LookYaw:      &lCopy,
				Alive:        true,
				VehicleIdx:   vehicleIdx,
				VehicleClass: vehicleClass,
			})
		}
	}
	last := wps[len(wps)-1]
	lCopy := last.lookYaw
	lastAlt := last.alt
	if lastAlt == 0 {
		lastAlt = 12.0
	}
	out = append(out, model.TrackPoint{
		T:            last.t,
		X:            last.x,
		Y:            lastAlt,
		Z:            last.z,
		HullYaw:      &lCopy,
		LookYaw:      &lCopy,
		Alive:        true,
		VehicleIdx:   vehicleIdx,
		VehicleClass: vehicleClass,
	})
	return out
}
