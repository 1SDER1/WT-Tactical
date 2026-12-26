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
  real_name?: string;
  team: number; // 1 or 2
  squad_id?: number;
  vehicles: string[];
  vehicle_class?: VehicleClass | string;
  vehicle_classes?: (VehicleClass | string)[];
  kills: number;
  ground_kills?: number;
  air_kills?: number;
  naval_kills?: number;
  deaths: number;
  assists: number;
  captures: number;
  score?: number;
}

export interface TrackPoint {
  t: number;
  x: number;
  y: number;
  z: number;
  hull_yaw?: number | null;
  hull_pitch?: number | null;
  hull_roll?: number | null;
  look_yaw?: number | null;
  alive: boolean;
  v: number;
  vc?: VehicleClass | string;
}

export interface CameraPoint {
  t: number;
  ly: number;  // look yaw rad
  lp: number;  // look pitch rad (+ = up)
  gy?: number; // gun yaw rad
  gp?: number; // gun pitch rad (+ = up)
  hg?: boolean;
  m?: number;  // 0=3rd, 1=gunner sight, 2=binoculars, 3=commander sight, 4=optic pod
  z?: number;  // cot(hFOV/2)
  ox?: number; // Dagor world offset X (+East)
  oy?: number; // Dagor world offset Y (+Up)
  oz?: number; // Dagor world offset Z (+North)
}

export interface ShotEvent {
  t: number;
  et?: number;   // > 0 for MG / autocannon bursts
  u: string;     // player uid
  k: 'shot' | 'burst' | 'hit' | string;
  st?: 'apfsds' | 'apds' | 'heat' | 'hesh' | 'he' | 'ap' | 'smoke' | 'mg' | string;
  x: number;
  y: number;
  z: number;
  yaw?: number;  // gun aim yaw (rad)
  pit?: number;  // gun aim pitch (rad, + = up)
}

export interface BattleEvent {
  t: number;
  type: 'kill' | 'death' | 'capture' | 'spawn' | 'chat' | string;
  actor_uid?: string;
  actor_name?: string;
  target_uid?: string;
  target_name?: string;
  x: number;
  y?: number;
  z: number;
  actor_x?: number;
  actor_y?: number;
  actor_z?: number;
  has_actor_pos?: boolean;
  launch_t?: number;
  is_air_weapon?: boolean;
  projectile_id?: string;
  weapon?: string;
  text?: string;
}

export interface ProjectilePoint {
  t: number;
  x: number;
  y: number;
  z: number;
}

export interface ProjectileTrack {
  id: string;
  kind: 'bomb' | 'sam_atgm' | 'missile' | string;
  owner_uid?: string;
  owner_name?: string;
  team?: number;
  weapon?: string;
  launch_t: number;
  end_t: number;
  points: ProjectilePoint[];
}

export interface OverlayProjectileTrack extends ProjectileTrack {
  session_id: string;
  is_target_owner?: boolean;
}

export interface TelemetryQuality {
  has_positions: boolean;
  has_look_angles: boolean;
  has_events: boolean;
  has_projectiles?: boolean;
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
  source_path?: string;
  is_server_replay: boolean;
  level_id: string;
  mission_file: string;
  mission_mode?: string; // "dom" | "conq" | "bttl" | "bto" | "other"
  mission_variant?: string;
  mission_label?: string;
  capture_points_count?: number;
  battle_type: string;
  battle_rating?: number;
  author_br?: number;
  environment?: string;
  visibility?: string;
  result?: string;
  author_uid?: string;
  author_name?: string;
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
  cameras?: Record<string, CameraPoint[]>;
  shots?: ShotEvent[];
  events: BattleEvent[];
  projectiles?: ProjectileTrack[];
  telemetry_quality: TelemetryQuality;
}

export interface BattleMeta {
  session_id: string;
  source: string;
  source_path?: string;
  is_server_replay: boolean;
  level_id: string;
  mission_file: string;
  mission_mode?: string;
  mission_variant?: string;
  mission_label?: string;
  capture_points_count?: number;
  battle_type: string;
  battle_rating?: number;
  author_br?: number;
  result?: string;
  author_uid?: string;
  author_name?: string;
  start_time: number;
  duration_sec: number;
  player_count: number;
  player_names: string[];
  player_uids?: string[];
  player_vehicles?: string[];
  has_air?: boolean;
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
    dir?: string;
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
  is_tank?: boolean;
  already_imported?: boolean;
}

export interface LocalReplaysResponse {
  dir: string;
  replays: LocalReplayInfo[];
  error?: string;
}

export interface ImportLocalResponse {
  battle: BattleMeta;
}

export interface ImportLocalBatchRequest {
  paths?: string[];
  dir?: string;
  level_id?: string;
  battle_type?: string;
  tanks_only?: boolean;
  skip_existing?: boolean;
}

export interface ImportLocalBatchResponse {
  imported: BattleMeta[];
  skipped: number;
  errors?: string[];
}

export interface UpgradeLocalReplaysResponse {
  upgraded: BattleMeta[];
  checked: number;
  already_current: number;
  missing_files: number;
  dir?: string;
  errors?: string[];
}

export interface HealthResponse {
  status: string;
  version: string;
  parser_engine?: string;
}

export interface OverlayRequest {
  level_id: string;
  session_ids: string[];
  player_name: string;
  team_filter: 0 | 1 | 2;
  mission_mode?: string;
  mission_variant?: string;
  vehicles?: string[];
  t_min: number;
  t_max: number;
  heatmap_grid: number;
}

export interface OverlayMissionVariant {
  key: string;
  label: string;
  mode?: string;
  capture_points?: number;
  count: number;
}

export interface OverlayPlayerTrack {
  session_id: string;
  start_time: number;
  duration_sec: number;
  mission_file: string;
  mission_mode?: string;
  mission_variant?: string;
  mission_label?: string;
  source?: string;
  is_server_replay?: boolean;
  result?: string;
  team: number;
  spawn_side?: number; // 1 or 2 geographic spawn side
  spawn_side_label?: string;
  player_uid?: string;
  player_name: string;
  real_name?: string;
  kills: number;
  ground_kills?: number;
  air_kills?: number;
  naval_kills?: number;
  deaths: number;
  assists: number;
  captures: number;
  score?: number;
  vehicles?: string[];
  vehicle_classes?: (VehicleClass | string)[];
  points: TrackPoint[];
}

export interface OverlayEvent {
  session_id: string;
  t: number;
  type: string;
  actor_uid?: string;
  actor_name?: string;
  target_uid?: string;
  target_name?: string;
  is_target_actor?: boolean;
  is_target_victim?: boolean;
  x: number;
  y?: number;
  z: number;
  actor_x?: number;
  actor_y?: number;
  actor_z?: number;
  has_actor_pos?: boolean;
  launch_t?: number;
  is_air_weapon?: boolean;
  projectile_id?: string;
  weapon?: string;
  text?: string;
}

export interface OverlayHeatmap {
  grid_size: number;
  bounds: MapBounds;
  target: number[];
  allies: number[];
  enemies: number[];
  kills?: number[];
  deaths?: number[];
  killers?: number[];
  max_target: number;
  max_allies: number;
  max_enemies: number;
  max_kills?: number;
  max_deaths?: number;
  max_killers?: number;
}

export interface OverlayResponse {
  level_id: string;
  battle_count: number;
  max_duration_sec: number;
  resolved_player_uid?: string;
  active_mission_variant?: string;
  active_mission_label?: string;
  available_mission_modes?: string[];
  available_mission_variants?: OverlayMissionVariant[];
  available_vehicles?: string[];
  spawn_side_1_label?: string;
  spawn_side_2_label?: string;
  bounds: MapBounds;
  air_bounds?: MapBounds;
  zones?: MapZone[];
  battle_areas?: number[][][];
  exclude_areas?: number[][][];
  airfields?: Airfield[];
  helipads?: Helipad[];
  player_tracks: OverlayPlayerTrack[];
  events: OverlayEvent[];
  projectiles?: OverlayProjectileTrack[];
  heatmap: OverlayHeatmap;
}

export interface MapHeightmapResponse {
  level_id: string;
  source: string;
  raw_source?: string;
  detail?: boolean;
  cols: number;
  rows: number;
  bounds: MapBounds;
  min_height: number;
  max_height: number;
  water?: number[][][];
  heights_u16_b64: string;
}

export interface GameMapsStatus {
  available: boolean;
  dir: string;
  levels_count: number;
}

export interface CDKStatus {
  game_dir: string;
  levels_count: number;
  cdk_dir: string;
  oodle_dll: string;
  ready: boolean;
  download_url: string;
  note?: string;
}

export interface ExporterStatus {
  available: boolean;
  game_dir: string;
  exporter_bin: string;
  levels_count: number;
}

export interface GameScene3DMeta {
  level_id: string;
  models_count: number;
  instances_count: number;
  unique_triangles: number;
  drawn_triangles: number;
  water_level?: number | null;
  bounds: [number, number, number, number];
}

export interface GameScene3DModel {
  name: string;
  positions: Float32Array;
  normals: Float32Array;
  colors: Uint8Array;
  indices: Uint32Array;
}

export interface GameScene3DInstance {
  modelIdx: number;
  tx: number;
  ty: number;
  tz: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  sx: number;
  sy: number;
  sz: number;
}

export interface GameScene3DData {
  level_id: string;
  waterLevel: number | null;
  models: GameScene3DModel[];
  instances: GameScene3DInstance[];
}

export interface GameMapMesh {
  level_id: string;
  bmin: [number, number, number];
  bmax: [number, number, number];
  triCount: number;
  positions: Float32Array;
  areas: Uint8Array;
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

export const CURRENT_PARSER_ENGINE = 'wrpl_v3_fm2';

export type AppMode = 'single' | 'overlay';
export type ViewMode = '2d' | '3d';
export type Quality3D = 'low' | 'medium' | 'high';
export type Camera3DMode = 'orbit' | 'free' | 'third' | 'first' | 'player';
export type TrailMode = 'full' | 'tail';
export type HeatmapLayer =
  | 'enemies'
  | 'allies'
  | 'target'
  | 'kills'
  | 'deaths'
  | 'killers'
  | 'off';

export interface RulerPoint {
  x: number;
  y: number;
  z: number;
  label?: string;
}

export interface RulerState {
  active: boolean;
  p1: RulerPoint | null;
  p2: RulerPoint | null;
  locked: boolean;
}

export interface SingleBattleFilters {
  targetPlayerUid: string;
  onlyTarget: boolean;
  onlySquad: boolean;
  showAllies: boolean;
  showEnemies: boolean;
  showGround: boolean;
  showAir: boolean;
  showLookCones: boolean;
  showEvents: boolean;
  showShotLines: boolean;
  showProjSamAtgm: boolean;
  showProjBombs: boolean;
  showProjMissiles: boolean;
  showGunShots: boolean;
  showWrecks: boolean;
  showZones: boolean;
  showBarriers: boolean;
  showAirBases: boolean;
  trailMode: TrailMode;
  trailSeconds: number;
  hiddenPlayerUids: Record<string, boolean>;
}

export type OverlayTrailMode = 'up_to_t' | 'tail' | 'full';

export interface OverlayFilters {
  playerName: string;
  heatmapLayer: HeatmapLayer;
  heatmapOpacity: number; // 0..1
  teamFilter: 0 | 1 | 2;
  missionMode: string;
  missionVariant: string;
  vehicles: string[];
  tMinMin: number; // minutes
  tMaxMin: number; // minutes
  trailMode: OverlayTrailMode;
  trailSeconds: number;
  showFullGhost: boolean;
  myActionsOnly: boolean;
  showEvents: boolean;
  showShotLines: boolean;
  showProjSamAtgm: boolean;
  showProjBombs: boolean;
  showProjMissiles: boolean;
  showGunShots: boolean;
  showZones: boolean;
  showBarriers: boolean;
  showAirBases: boolean;
  hiddenSessionIds: Record<string, boolean>;
  hoveredSessionId: string | null;
}
