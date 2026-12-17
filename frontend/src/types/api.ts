export type VehicleClass =
  | 'light_tank'
  | 'medium_tank'
  | 'heavy_tank'
  | 'spg'
  | 'spaa'
  | 'fighter'
  | 'attacker'
  | 'bomber'
  | 'helicopter'
  | 'ship';

export type MapScale = 'tank' | 'air';

export interface MapBounds {
  map_min: [number, number]; // [x_min, z_min] SW in Dagor world meters
  map_max: [number, number]; // [x_max, z_max] NE in Dagor world meters
  grid_steps: [number, number]; // [step_x, step_z] in meters
}

export interface MapZone {
  id: string;
  kind: 'capture' | 'spawn_t1' | 'spawn_t2' | string;
  x: number;
  z: number;
  radius?: number;
  team?: number; // 0 = neutral white, 1 = team1 blue, 2 = team2 red
}

export interface Airfield {
  id: string;
  team: number; // 1 or 2
  x: number;
  z: number;
  yaw: number; // Radians, 0 = North (+Z), +pi/2 = East (+X)
  length: number; // World meters
  rank_tier?: string;
}

export interface Helipad {
  id: string;
  team: number; // 1 or 2
  x: number;
  z: number;
  far?: boolean;
}

export interface ZoneStateChange {
  t: number;
  zone_id: string;
  team: number; // 0 = white neutral, 1 = team1 blue, 2 = team2 red
  progress: number;
}

export interface PlayerSummary {
  uid: string;
  name: string;
  team: number; // 1 or 2
  squad_id?: number;
  vehicles: string[];
  vehicle_class?: VehicleClass | string;
  vehicle_classes?: (VehicleClass | string)[];
  kills: number;
  deaths: number;
  assists: number;
  captures: number;
}

export interface TrackPoint {
  t: number;
  x: number;
  y: number;
  z: number;
  hull_yaw?: number | null;
  look_yaw?: number | null;
  alive: boolean;
  v: number;
  vc?: VehicleClass | string;
}

export interface BattleEvent {
  t: number;
  type: 'kill' | 'death' | 'capture' | 'spawn' | 'chat' | string;
  actor_uid?: string;
  actor_name?: string;
  target_uid?: string;
  target_name?: string;
  x: number;
  z: number;
  weapon?: string;
  text?: string;
}

export interface TelemetryQuality {
  has_positions: boolean;
  has_look_angles: boolean;
  has_events: boolean;
  chunks_count: number;
  missing_chunks?: number[];
  parser_engine: string;
  parser_notes?: string[];
  replay_version?: number;
  packet_count?: number;
}

export interface BattleRecord {
  session_id: string;
  source: string;
  is_server_replay: boolean;
  level_id: string;
  mission_file: string;
  mission_mode?: string; // "dom" | "conq" | "bttl" | "bto" | "other"
  battle_type: string;
  environment?: string;
  visibility?: string;
  start_time: number;
  duration_sec: number;
  bounds: MapBounds;
  air_bounds?: MapBounds;
  zones?: MapZone[];
  battle_areas?: number[][][];
  exclude_areas?: number[][][];
  airfields?: Airfield[];
  helipads?: Helipad[];
  zone_states?: ZoneStateChange[];
  players: PlayerSummary[];
  tracks: Record<string, TrackPoint[]>;
  events: BattleEvent[];
  telemetry_quality: TelemetryQuality;
}

export interface BattleMeta {
  session_id: string;
  source: string;
  is_server_replay: boolean;
  level_id: string;
  mission_file: string;
  mission_mode?: string;
  battle_type: string;
  start_time: number;
  duration_sec: number;
  player_count: number;
  player_names: string[];
  telemetry_quality: TelemetryQuality;
}

export interface ListBattlesResponse {
  battles: BattleMeta[];
}

export interface ImportUrlResponse {
  battle: BattleMeta;
  download?: {
    session_hex: string;
    chunk_paths: string[];
    downloaded: number;
    from_cache: boolean;
  };
}

export interface ImportFilesResponse {
  battle: BattleMeta;
}

export interface ImportDemoResponse {
  battles: BattleMeta[];
}

export interface LocalReplayInfo {
  filename: string;
  path: string;
  size_bytes: number;
  modified_at: number | string;
  session_id: string;
  level_id: string;
  mission_file: string;
  mission_mode?: string;
  battle_type: string;
  is_server: boolean;
}

export interface LocalReplaysResponse {
  dir: string;
  replays: LocalReplayInfo[];
  error?: string;
}

export interface ImportLocalResponse {
  battle: BattleMeta;
}

export interface OverlayRequest {
  level_id: string;
  session_ids: string[];
  player_name: string;
  team_filter: 0 | 1 | 2;
  t_min: number;
  t_max: number;
  heatmap_grid: number;
}

export interface OverlayPlayerTrack {
  session_id: string;
  start_time: number;
  mission_file: string;
  team: number;
  player_name: string;
  points: TrackPoint[];
}

export interface OverlayEvent {
  session_id: string;
  t: number;
  type: string;
  actor_name?: string;
  target_name?: string;
  x: number;
  z: number;
  weapon?: string;
  text?: string;
}

export interface OverlayHeatmap {
  grid_size: number;
  bounds: MapBounds;
  target: number[];
  allies: number[];
  enemies: number[];
  max_target: number;
  max_allies: number;
  max_enemies: number;
}

export interface OverlayResponse {
  level_id: string;
  battle_count: number;
  bounds: MapBounds;
  air_bounds?: MapBounds;
  zones?: MapZone[];
  battle_areas?: number[][][];
  exclude_areas?: number[][][];
  airfields?: Airfield[];
  helipads?: Helipad[];
  player_tracks: OverlayPlayerTrack[];
  events: OverlayEvent[];
  heatmap: OverlayHeatmap;
}

export interface MapMetaResponse {
  level_id: string;
  bounds: MapBounds;
  air_bounds?: MapBounds;
  zones?: MapZone[];
  battle_areas?: number[][][];
  exclude_areas?: number[][][];
  airfields?: Airfield[];
  helipads?: Helipad[];
  mission_mode?: string;
  available_missions?: string[];
  has_image: boolean;
  has_air_image?: boolean;
  source: string;
}

export type AppMode = 'single' | 'overlay';
export type TrailMode = 'full' | 'tail90';
export type HeatmapLayer = 'enemies' | 'allies' | 'target' | 'off';

export interface SingleBattleFilters {
  targetPlayerUid: string;
  onlyTarget: boolean;
  showAllies: boolean;
  showEnemies: boolean;
  showLookCones: boolean;
  showEvents: boolean;
  showWrecks: boolean;
  showZones: boolean;
  showBarriers: boolean;
  showAirBases: boolean;
  trailMode: TrailMode;
  hiddenPlayerUids: Record<string, boolean>;
}

export interface OverlayFilters {
  playerName: string;
  heatmapLayer: HeatmapLayer;
  heatmapOpacity: number; // 0..1
  teamFilter: 0 | 1 | 2;
  tMinMin: number; // minutes
  tMaxMin: number; // minutes
  showEvents: boolean;
  showZones: boolean;
  showBarriers: boolean;
  showAirBases: boolean;
  hiddenSessionIds: Record<string, boolean>;
}
