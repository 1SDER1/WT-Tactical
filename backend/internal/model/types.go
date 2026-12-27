package model

// BattleRecord is the canonical data contract shared by the Go backend,
// parser engine, local store, and React/Canvas2D frontend.
//
// All spatial coordinates are stored strictly in Dagor world meters:
//   +X = East, +Z = North (inverted on screen), +Y = Altitude.
// All yaw angles are in radians: 0 = North (+Z), +pi/2 = East (+X).
type BattleRecord struct {
	SessionID        string                  `json:"session_id"`
	Source           string                  `json:"source"` // "server_cdn" | "server_local" | "client_local" | "demo"
	SourcePath       string                  `json:"source_path,omitempty"`
	IsServerReplay   bool                    `json:"is_server_replay"`
	LevelID            string                  `json:"level_id"`     // e.g. "avg_poland", "avg_syria"
	LevelNameRU        string                  `json:"level_name_ru,omitempty"`
	MissionFile        string                  `json:"mission_file"` // e.g. "gamedata/missions/cta/tanks/middle_east/middle_east_dom.blk"
	MissionMode        string                  `json:"mission_mode,omitempty"` // "dom" | "conq" | "bttl" | "bto" | "other"
	MissionVariant     string                  `json:"mission_variant,omitempty"`
	MissionLabel       string                  `json:"mission_label,omitempty"`
	CapturePointsCount int                     `json:"capture_points_count,omitempty"`
	BattleRating       float64                 `json:"battle_rating,omitempty"`
	AuthorBR           float64                 `json:"author_br,omitempty"`
	BattleType         string                  `json:"battle_type"` // "arcade" | "realistic" | "simulator"
	Environment      string                  `json:"environment,omitempty"`
	Visibility       string                  `json:"visibility,omitempty"`
	Result           string                  `json:"result,omitempty"` // "win" | "loss" | ""
	AuthorUID        string                  `json:"author_uid,omitempty"`
	AuthorName       string                  `json:"author_name,omitempty"`
	StartTime        int64                   `json:"start_time"` // Unix seconds
	DurationSec      float64                 `json:"duration_sec"`
	Bounds           MapBounds               `json:"bounds"`
	AirBounds        *MapBounds              `json:"air_bounds,omitempty"`
	Zones            []MapZone               `json:"zones,omitempty"`
	BattleAreas      [][][2]float64          `json:"battle_areas,omitempty"`  // Playable area polygons in world meters (outside = death barrier)
	ExcludeAreas     [][][2]float64          `json:"exclude_areas,omitempty"` // Excluded forbidden barrier polygons inside the map
	Airfields        []Airfield              `json:"airfields,omitempty"`
	Helipads         []Helipad               `json:"helipads,omitempty"`
	ZoneStates       []ZoneStateChange       `json:"zone_states,omitempty"` // Dynamic capture ownership timeline (0=neutral white, 1=blue, 2=red)
	Players          []PlayerSummary          `json:"players"`
	Tracks           map[string][]TrackPoint  `json:"tracks"`            // keyed by player uid
	Cameras          map[string][]CameraPoint `json:"cameras,omitempty"` // real player look/gun/sight telemetry from 0xF0CC
	Shots            []ShotEvent              `json:"shots,omitempty"`   // real MPI shot/burst/hit events (0xF0B1/0xD046/0xF01B/0xF01C/0xF144)
	Events           []BattleEvent            `json:"events"`
	Projectiles      []ProjectileTrack       `json:"projectiles,omitempty"`
	TelemetryQuality TelemetryQuality        `json:"telemetry_quality"`
}

// BattleMeta is the lightweight index entry stored in data/index.json
// for instant filtering by player, map, mode, and multi-battle grouping.
type BattleMeta struct {
	SessionID        string           `json:"session_id"`
	Source           string           `json:"source"`
	SourcePath       string           `json:"source_path,omitempty"`
	IsServerReplay   bool             `json:"is_server_replay"`
	LevelID            string           `json:"level_id"`
	LevelNameRU        string           `json:"level_name_ru,omitempty"`
	MissionFile        string           `json:"mission_file"`
	MissionMode        string           `json:"mission_mode,omitempty"`
	MissionVariant     string           `json:"mission_variant,omitempty"`
	MissionLabel       string           `json:"mission_label,omitempty"`
	CapturePointsCount int              `json:"capture_points_count,omitempty"`
	BattleRating       float64          `json:"battle_rating,omitempty"`
	AuthorBR           float64          `json:"author_br,omitempty"`
	BattleType         string           `json:"battle_type"`
	Result             string           `json:"result,omitempty"`
	AuthorUID          string           `json:"author_uid,omitempty"`
	AuthorName         string           `json:"author_name,omitempty"`
	StartTime          int64            `json:"start_time"`
	DurationSec        float64          `json:"duration_sec"`
	PlayerCount        int              `json:"player_count"`
	PlayerNames        []string         `json:"player_names"`
	PlayerUIDs         []string         `json:"player_uids,omitempty"`
	PlayerVehicles     []string         `json:"player_vehicles,omitempty"`
	HasAir             bool             `json:"has_air,omitempty"`
	TelemetryQuality   TelemetryQuality `json:"telemetry_quality"`
}

type MapBounds struct {
	MapMin    [2]float64 `json:"map_min"`    // [x_min, z_min] South-West in world meters
	MapMax    [2]float64 `json:"map_max"`    // [x_max, z_max] North-East in world meters
	GridSteps [2]float64 `json:"grid_steps"` // [step_x, step_z] in meters
}

type MapZone struct {
	ID     string  `json:"id"`               // e.g. "A", "B", "C", "T1-1"
	Kind   string  `json:"kind"`             // "capture" | "spawn_t1" | "spawn_t2"
	X      float64 `json:"x"`                // World meters East
	Z      float64 `json:"z"`                // World meters North
	Radius float64 `json:"radius,omitempty"` // World meters
	Team   int     `json:"team,omitempty"`   // 0 neutral (white), 1 team1 (blue), 2 team2 (red)
}

type Airfield struct {
	ID       string  `json:"id"`
	Team     int     `json:"team"` // 1 or 2
	X        float64 `json:"x"`
	Z        float64 `json:"z"`
	Yaw      float64 `json:"yaw"`    // Runway heading radians (0 = +Z North, +pi/2 = +X East)
	Length   float64 `json:"length"` // Runway length in meters
	RankTier string  `json:"rank_tier,omitempty"`
}

type Helipad struct {
	ID   string  `json:"id"`
	Team int     `json:"team"` // 1 or 2
	X    float64 `json:"x"`
	Z    float64 `json:"z"`
	Far  bool    `json:"far,omitempty"`
}

// ZoneStateChange records a timestamped ownership/capture-progress update for a capture point.
type ZoneStateChange struct {
	T        float32 `json:"t"`
	ZoneID   string  `json:"zone_id"`  // "A" | "B" | "C"
	Team     int     `json:"team"`     // 0 = neutral white, 1 = team1 blue, 2 = team2 red
	Progress int     `json:"progress"` // [-100..+100]
}

type PlayerSummary struct {
	UID            string   `json:"uid"`
	Name           string   `json:"name"`
	RealName       string   `json:"real_name,omitempty"` // Unmasked nick when streamer/anonymized mode is active
	Team           int      `json:"team"`                // 1 or 2
	SquadID        int      `json:"squad_id,omitempty"`
	Vehicles       []string `json:"vehicles"`
	VehicleClass   string   `json:"vehicle_class,omitempty"`   // primary class: light_tank|medium_tank|heavy_tank|spg|spaa|fighter|attacker|bomber|helicopter|ship
	VehicleClasses []string `json:"vehicle_classes,omitempty"` // per-vehicle classes matching Vehicles slice
	Kills          int      `json:"kills"`
	GroundKills    int      `json:"ground_kills,omitempty"`
	AirKills       int      `json:"air_kills,omitempty"`
	NavalKills     int      `json:"naval_kills,omitempty"`
	Deaths         int      `json:"deaths"`
	Assists        int      `json:"assists"`
	Captures       int      `json:"captures"`
	Score          int      `json:"score,omitempty"`
}

type TrackPoint struct {
	T            float32  `json:"t"`                      // Seconds from battle start
	X            float32  `json:"x"`                      // World meters East (+X)
	Y            float32  `json:"y"`                      // Altitude meters (+Y)
	Z            float32  `json:"z"`                      // World meters North (+Z)
	HullYaw      *float32 `json:"hull_yaw,omitempty"`     // Radians, 0 = North (+Z), clockwise
	HullPitch    *float32 `json:"hull_pitch,omitempty"`   // Radians [-pi/2..+pi/2], + = nose up
	HullRoll     *float32 `json:"hull_roll,omitempty"`    // Radians [-pi..+pi], + = right side down, +-pi = upside down
	LookYaw      *float32 `json:"look_yaw,omitempty"`     // Radians, turret/camera aim azimuth
	Alive        bool     `json:"alive"`
	VehicleIdx   uint8    `json:"v"`
	VehicleClass string   `json:"vc,omitempty"` // Optional class override (e.g. when player spawns aircraft/heli!)
}

// CameraPoint records a player's real in-game camera orientation, gun aim vector,
// view mode (3rd-person, gunner sight, binoculars, commander optic), zoom factor,
// and 3D offset from the vehicle (decoded from MPI 0xF0CC).
type CameraPoint struct {
	T         float32 `json:"t"`            // Seconds from battle start
	LookYaw   float32 `json:"ly"`           // Radians (0 = +Z North, +pi/2 = +X East)
	LookPitch float32 `json:"lp"`           // Radians (+ = looking UP, - = looking DOWN)
	GunYaw    float32 `json:"gy,omitempty"` // Radians, actual gun barrel azimuth
	GunPitch  float32 `json:"gp,omitempty"` // Radians (+ = aiming UP, - = aiming DOWN)
	HasGun    bool    `json:"hg,omitempty"`
	Mode      uint8   `json:"m,omitempty"`  // 0=3rd person, 1=gunner sight, 2=binoculars, 3=commander sight, 4=optic pod
	Zoom      float32 `json:"z,omitempty"`  // cot(hFOV/2): ~1.19 (3rd), ~6-31 (gunner sight), ~9.28 (binocs)
	OffX      float32 `json:"ox,omitempty"` // Dagor world-meter offset from vehicle (+X East)
	OffY      float32 `json:"oy,omitempty"` // Dagor world-meter offset (+Y Up)
	OffZ      float32 `json:"oz,omitempty"` // Dagor world-meter offset (+Z North)
}

// ShotEvent records a real gunfire, cannon shot, autocannon/MG burst, or non-fatal hit
// decoded from War Thunder MPI packets (0xF0B1, 0xD046, 0xF01B, 0xF01C, 0xF144).
// Used in 3D mode to draw honest muzzle flashes, fast tracers along gun_yaw/gun_pitch,
// and armor hit sparks.
type ShotEvent struct {
	T         float32 `json:"t"`
	EndT      float32 `json:"et,omitempty"` // > 0 for MG/autocannon bursts
	UID       string  `json:"u"`
	Kind      string  `json:"k"`            // "shot" | "burst" | "hit"
	ShellType string  `json:"st,omitempty"` // "apfsds" | "apds" | "heat" | "hesh" | "he" | "ap" | "smoke" | "mg"
	X         float32 `json:"x"`
	Y         float32 `json:"y"`
	Z         float32 `json:"z"`
	Yaw       float32 `json:"yaw,omitempty"` // gun aim yaw (rad)
	Pitch     float32 `json:"pit,omitempty"` // gun aim pitch (rad, + = up)
}

// BattleEvent records a timestamped tactical event such as kill, death, capture, spawn, or chat.
type BattleEvent struct {
	T           float32 `json:"t"`
	Type        string  `json:"type"` // "kill" | "death" | "capture" | "spawn" | "chat"
	ActorUID    string  `json:"actor_uid,omitempty"`
	ActorName   string  `json:"actor_name,omitempty"`
	TargetUID   string  `json:"target_uid,omitempty"`
	Target      string  `json:"target_name,omitempty"`
	X           float32 `json:"x"`
	Y           float32 `json:"y,omitempty"`
	Z           float32 `json:"z"`
	ActorX      float32 `json:"actor_x,omitempty"`
	ActorY      float32 `json:"actor_y,omitempty"`
	ActorZ      float32 `json:"actor_z,omitempty"`
	HasActorPos bool    `json:"has_actor_pos,omitempty"`
	LaunchT      float32 `json:"launch_t,omitempty"`
	IsAirWeapon  bool    `json:"is_air_weapon,omitempty"`
	Weapon       string  `json:"weapon,omitempty"`
	ProjectileID string  `json:"projectile_id,omitempty"`
	Text         string  `json:"text,omitempty"`
}

type ProjectilePoint struct {
	T float32 `json:"t"`
	X float32 `json:"x"`
	Y float32 `json:"y"`
	Z float32 `json:"z"`
}

type ProjectileTrack struct {
	ID        string            `json:"id"`
	Kind      string            `json:"kind"` // "bomb" | "sam_atgm" | "missile"
	OwnerUID  string            `json:"owner_uid,omitempty"`
	OwnerName string            `json:"owner_name,omitempty"`
	Team      int               `json:"team,omitempty"`
	Weapon    string            `json:"weapon,omitempty"`
	LaunchT   float32           `json:"launch_t"`
	EndT      float32           `json:"end_t"`
	Points    []ProjectilePoint `json:"points"`
}

type TelemetryQuality struct {
	HasPositions   bool     `json:"has_positions"`
	HasLookAngles  bool     `json:"has_look_angles"`
	HasEvents      bool     `json:"has_events"`
	HasProjectiles bool     `json:"has_projectiles,omitempty"`
	ChunksCount   int      `json:"chunks_count"`
	MissingChunks []int    `json:"missing_chunks,omitempty"`
	ParserEngine  string   `json:"parser_engine"` // "native_v1" | "wrpl_v3_full" | "demo"
	ParserNotes   []string `json:"parser_notes,omitempty"`
	ReplayVersion uint32   `json:"replay_version,omitempty"`
	PacketCount   int      `json:"packet_count,omitempty"`
}

// ToMeta creates a lightweight catalog entry from a full BattleRecord.
func (b *BattleRecord) ToMeta() BattleMeta {
	names := make([]string, 0, len(b.Players)+1)
	uids := make([]string, 0, len(b.Players))
	seenName := make(map[string]bool, len(b.Players)+1)
	addName := func(n string) {
		if n == "" || seenName[n] {
			return
		}
		seenName[n] = true
		names = append(names, n)
	}

	const maxPlayerVehicles = 64
	vehicles := make([]string, 0, 16)
	seenVeh := make(map[string]bool, 32)
	addVeh := func(v string) {
		if len(vehicles) >= maxPlayerVehicles {
			return
		}
		nv := normalizeVehicleKey(v)
		if nv == "" || seenVeh[nv] {
			return
		}
		seenVeh[nv] = true
		vehicles = append(vehicles, nv)
	}

	hasAir := false
	// Prioritize author's vehicles first.
	if b.AuthorUID != "" {
		for _, p := range b.Players {
			if p.UID == b.AuthorUID {
				for _, v := range p.Vehicles {
					addVeh(v)
				}
			}
		}
	}

	for _, p := range b.Players {
		addName(p.Name)
		if p.RealName != "" {
			addName(p.RealName)
		}
		if p.UID != "" {
			uids = append(uids, p.UID)
		}
		for _, v := range p.Vehicles {
			addVeh(v)
		}
		if !hasAir {
			if isAirClassName(p.VehicleClass) {
				hasAir = true
			} else {
				for _, vc := range p.VehicleClasses {
					if isAirClassName(vc) {
						hasAir = true
						break
					}
				}
			}
		}
	}
	if !hasAir {
		for _, pts := range b.Tracks {
			for _, pt := range pts {
				if isAirClassName(pt.VehicleClass) {
					hasAir = true
					break
				}
			}
			if hasAir {
				break
			}
		}
	}
	if b.AuthorName != "" {
		addName(b.AuthorName)
	}
	return BattleMeta{
		SessionID:          b.SessionID,
		Source:             b.Source,
		SourcePath:         b.SourcePath,
		IsServerReplay:     b.IsServerReplay,
		LevelID:            b.LevelID,
		LevelNameRU:        b.LevelNameRU,
		MissionFile:        b.MissionFile,
		MissionMode:        b.MissionMode,
		MissionVariant:     b.MissionVariant,
		MissionLabel:       b.MissionLabel,
		CapturePointsCount: b.CapturePointsCount,
		BattleRating:       b.BattleRating,
		AuthorBR:           b.AuthorBR,
		BattleType:         b.BattleType,
		Result:             b.Result,
		AuthorUID:          b.AuthorUID,
		AuthorName:         b.AuthorName,
		StartTime:          b.StartTime,
		DurationSec:        b.DurationSec,
		PlayerCount:        len(b.Players),
		PlayerNames:        names,
		PlayerUIDs:         uids,
		PlayerVehicles:     vehicles,
		HasAir:             hasAir,
		TelemetryQuality:   b.TelemetryQuality,
	}
}

func isAirClassName(vc string) bool {
	return vc == "fighter" || vc == "attacker" || vc == "bomber" || vc == "helicopter"
}

func normalizeVehicleKey(raw string) string {
	s := raw
	for len(s) > 0 && (s[0] == ' ' || s[0] == '\t' || s[0] == '\r' || s[0] == '\n') {
		s = s[1:]
	}
	for len(s) > 0 && (s[len(s)-1] == ' ' || s[len(s)-1] == '\t' || s[len(s)-1] == '\r' || s[len(s)-1] == '\n') {
		s = s[:len(s)-1]
	}
	if s == "" {
		return ""
	}
	b := make([]byte, len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		b[i] = c
	}
	return string(b)
}
