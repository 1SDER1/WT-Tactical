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
	IsServerReplay   bool                    `json:"is_server_replay"`
	LevelID          string                  `json:"level_id"`     // e.g. "avg_poland"
	MissionFile      string                  `json:"mission_file"` // e.g. "gamedata/missions/cta/tanks/poland/poland_dom.blk"
	BattleType       string                  `json:"battle_type"`  // "arcade" | "realistic" | "simulator" | raw
	Environment      string                  `json:"environment,omitempty"`
	Visibility       string                  `json:"visibility,omitempty"`
	StartTime        int64                   `json:"start_time"` // Unix seconds
	DurationSec      float64                 `json:"duration_sec"`
	Bounds           MapBounds               `json:"bounds"`
	Zones            []MapZone               `json:"zones,omitempty"`
	Players          []PlayerSummary         `json:"players"`
	Tracks           map[string][]TrackPoint `json:"tracks"` // keyed by player uid
	Events           []BattleEvent           `json:"events"`
	TelemetryQuality TelemetryQuality        `json:"telemetry_quality"`
}

// BattleMeta is the lightweight index entry stored in data/index.json
// for instant filtering by player, map, mode, and multi-battle grouping.
type BattleMeta struct {
	SessionID        string           `json:"session_id"`
	Source           string           `json:"source"`
	IsServerReplay   bool             `json:"is_server_replay"`
	LevelID          string           `json:"level_id"`
	MissionFile      string           `json:"mission_file"`
	BattleType       string           `json:"battle_type"`
	StartTime        int64            `json:"start_time"`
	DurationSec      float64          `json:"duration_sec"`
	PlayerCount      int              `json:"player_count"`
	PlayerNames      []string         `json:"player_names"`
	TelemetryQuality TelemetryQuality `json:"telemetry_quality"`
}

type MapBounds struct {
	MapMin    [2]float64 `json:"map_min"`    // [x_min, z_min] South-West in world meters
	MapMax    [2]float64 `json:"map_max"`    // [x_max, z_max] North-East in world meters
	GridSteps [2]float64 `json:"grid_steps"` // [step_x, step_z] in meters
}

type MapZone struct {
	ID     string  `json:"id"`               // e.g. "A", "B", "C", "t1_spawn_1"
	Kind   string  `json:"kind"`             // "capture" | "spawn_t1" | "spawn_t2"
	X      float64 `json:"x"`                // World meters East
	Z      float64 `json:"z"`                // World meters North
	Radius float64 `json:"radius,omitempty"` // World meters
	Team   int     `json:"team,omitempty"`   // 0 neutral, 1 team1, 2 team2
}

type PlayerSummary struct {
	UID      string   `json:"uid"`
	Name     string   `json:"name"`
	Team     int      `json:"team"` // 1 or 2
	SquadID  int      `json:"squad_id,omitempty"`
	Vehicles []string `json:"vehicles"`
	Kills    int      `json:"kills"`
	Deaths   int      `json:"deaths"`
	Assists  int      `json:"assists"`
	Captures int      `json:"captures"`
}

type TrackPoint struct {
	T          float32  `json:"t"`                  // Seconds from battle start
	X          float32  `json:"x"`                  // World meters East (+X)
	Y          float32  `json:"y"`                  // Altitude meters (+Y)
	Z          float32  `json:"z"`                  // World meters North (+Z)
	HullYaw    *float32 `json:"hull_yaw,omitempty"` // Radians, 0 = North (+Z), clockwise
	LookYaw    *float32 `json:"look_yaw,omitempty"` // Radians, turret/camera aim azimuth
	Alive      bool     `json:"alive"`
	VehicleIdx uint8    `json:"v"`
}

type BattleEvent struct {
	T         float32 `json:"t"`
	Type      string  `json:"type"` // "kill" | "death" | "capture" | "spawn" | "chat"
	ActorUID  string  `json:"actor_uid,omitempty"`
	ActorName string  `json:"actor_name,omitempty"`
	TargetUID string  `json:"target_uid,omitempty"`
	Target    string  `json:"target_name,omitempty"`
	X         float32 `json:"x"`
	Z         float32 `json:"z"`
	Weapon    string  `json:"weapon,omitempty"`
	Text      string  `json:"text,omitempty"`
}

type TelemetryQuality struct {
	HasPositions   bool     `json:"has_positions"`
	HasLookAngles  bool     `json:"has_look_angles"`
	HasEvents      bool     `json:"has_events"`
	ChunksCount    int      `json:"chunks_count"`
	MissingChunks  []int    `json:"missing_chunks,omitempty"`
	ParserEngine   string   `json:"parser_engine"` // "native_v1" | "wrpl_inspector" | "demo"
	ParserNotes    []string `json:"parser_notes,omitempty"`
	ReplayVersion  uint32   `json:"replay_version,omitempty"`
	PacketCount    int      `json:"packet_count,omitempty"`
}

// ToMeta creates a lightweight catalog entry from a full BattleRecord.
func (b *BattleRecord) ToMeta() BattleMeta {
	names := make([]string, 0, len(b.Players))
	for _, p := range b.Players {
		names = append(names, p.Name)
	}
	return BattleMeta{
		SessionID:        b.SessionID,
		Source:           b.Source,
		IsServerReplay:   b.IsServerReplay,
		LevelID:          b.LevelID,
		MissionFile:      b.MissionFile,
		BattleType:       b.BattleType,
		StartTime:        b.StartTime,
		DurationSec:      b.DurationSec,
		PlayerCount:      len(b.Players),
		PlayerNames:      names,
		TelemetryQuality: b.TelemetryQuality,
	}
}
