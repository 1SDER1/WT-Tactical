import * as THREE from 'three';
import type {
  Airfield,
  AppMode,
  BattleEvent,
  BattleRecord,
  Camera3DMode,
  GameScene3DData,
  HeatmapLayer,
  Helipad,
  MapBounds,
  MapHeightmapResponse,
  MapMetaResponse,
  MapScale,
  MapZone,
  OverlayEvent,
  OverlayFilters,
  OverlayHeatmap,
  OverlayProjectileTrack,
  OverlayResponse,
  PlayerSummary,
  ProjectilePoint,
  ProjectileTrack,
  Quality3D,
  RulerState,
  SingleBattleFilters,
  TrackPoint,
  VehicleClass,
} from '../types/api';
import {
  clamp,
  formatTime,
  formatVehicleName,
  getOverlayTrackColor,
  shortSessionId,
} from '../utils/format';
import {
  DEFAULT_BOUNDS,
  type SampledCameraState,
  resolveCanvasBounds,
  sampleCameraAtTime,
  sampleTrackAtTime,
  sanitizeBounds,
} from './projection';
import { getEffectiveProjectileEndT, sanitizeProjectilePoints } from './projectileSanitize';
import {
  type HeatmapCanvasCache,
  type HoverTarget,
  findHoverTarget,
} from './renderer';
import {
  drawVehicleIconCanvas,
  getVehicleClassLabelRu,
  getWreckColor,
  isAirVehicleClass,
  normalizeVehicleClass,
} from './vehicleIcons';
import {
  type ElevationSample,
  type SceneLightsBundle,
  TerrainHeightfield,
  buildAirfieldLandmarks,
  buildGameSceneObjectsGroup,
  buildHelipadLandmarks,
  buildTankTerrainSlab,
  buildTerrainHeightfield,
  createFlatTerrain,
  createSceneLights,
  createSkyDomeMesh,
  fitSunShadowToBounds,
  getTankTerrainSegments,
  heightfieldFromMapData,
  sampleTerrainDisplayY3,
} from './terrain3d';
import { type ModelLoadProgress, VehicleModelPool } from './vehicleModels3d';

export type { ModelLoadProgress };

export type Camera3DPreset = 'iso' | 'top' | 'low';

export interface Camera3DState {
  yaw: number;
  pitch: number;
  distance: number;
  targetX: number;
  targetZ: number;
  altScale: number;
}

export interface Render3DState {
  mode: AppMode;
  mapScale: MapScale;
  battle: BattleRecord | null;
  overlay: OverlayResponse | null;
  singleFilters: SingleBattleFilters;
  overlayFilters: OverlayFilters;
  currentTime: number;
  tankMapImage: HTMLImageElement | null;
  airMapImage: HTMLImageElement | null;
  mapMeta?: MapMetaResponse | null;
  cursorScreen: { x: number; y: number } | null;
  heatmapCache: HeatmapCanvasCache;
  ruler?: RulerState;
  mapHeightmap?: MapHeightmapResponse | null;
  gameScene3D?: GameScene3DData | null;
  useGameScene?: boolean;
  useRealModels?: boolean;
  realScale?: boolean;
  cameraMode?: Camera3DMode;
  followPlayerUid?: string | null;
  onModelReady?: () => void;
  onModelProgress?: (progress: ModelLoadProgress) => void;
  terrain3d?: boolean;
  models3d?: boolean;
  quality3d?: Quality3D;
}

export interface FreeCameraInput {
  forward: number; // -1..+1 (W/S)
  right: number;   // -1..+1 (D/A)
  up: number;      // -1..+1 (E/Q)
  boost: boolean;  // Shift
  slow: boolean;   // Alt
}

interface FollowedVehiclePose {
  uid: string;
  name: string;
  vehName: string;
  vc: VehicleClass;
  isAir: boolean;
  alive: boolean;
  x3: number;
  y3: number;
  z3: number;
  hullYaw: number;
  lookYaw: number;
  pitchRad: number;
  rollRad: number;
  hasRealAttitude: boolean;
  baseLength: number;
  baseHeight: number;
  altMeters: number;
  playerCam: SampledCameraState | null;
}

export interface TerrainInfo {
  hasRelief: boolean;
  reliefSpan: number;
  sampleCount: number;
  sourceKind: 'map' | 'telemetry' | 'flat';
  rawSource: string;
}

const COLOR_TARGET = '#f59e0b';
const COLOR_SQUAD = '#22c55e';
const COLOR_SQUAD_WRECK = '#16532e';
const COLOR_ALLY = '#38bdf8';
const COLOR_ENEMY = '#ef4444';
const COLOR_CAPTURE = '#34d399';
const COLOR_TEAM1 = '#38bdf8';
const COLOR_TEAM2 = '#ef4444';
const COLOR_NEUTRAL = '#ffffff';
const COLOR_AMBER = '#fbbf24';
const COLOR_TEAL = '#2dd4bf';
const COLOR_SLATE = '#94a3b8';

const FOV_DEG = 46;
const MIN_PITCH = 0.10; // ~6 deg low angle
const MAX_PITCH = 1.53; // ~88 deg top-down
const DEFAULT_PITCH = 0.78; // ~45 deg isometric
const Y_AIR_MAP = -1.5;
const Y_HEATMAP = 0.3;
const Y_AREA_FILL = 0.6;
const Y_BARRIER_FILL = 0.78;
const Y_INFRA = 0.9;
const Y_SHADOW = 1.2;

type RGBTuple = [number, number, number];

const _scratchColor = new THREE.Color();
const _colorCache = new Map<string, RGBTuple>();

function hexToLinearRGB(hex: string): RGBTuple {
  let cached = _colorCache.get(hex);
  if (cached) return cached;
  _scratchColor.set(hex);
  cached = [_scratchColor.r, _scratchColor.g, _scratchColor.b];
  _colorCache.set(hex, cached);
  return cached;
}

function toY3(yDagor: number | undefined, groundBaseY: number, altScale: number): number {
  if (yDagor === undefined || !Number.isFinite(yDagor)) return 0;
  const alt = clamp(yDagor - groundBaseY, -50, 25000);
  return Math.max(0, alt) * altScale;
}

function isPointFiniteAndInWorld(x: number, y: number, z: number): boolean {
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(z) &&
    Math.abs(x) < 120000 &&
    Math.abs(z) < 120000
  );
}

function isProjectileAllowed(
  kind: string,
  f: { showProjSamAtgm: boolean; showProjBombs: boolean; showProjMissiles: boolean }
): boolean {
  if (kind === 'sam_atgm') return f.showProjSamAtgm;
  if (kind === 'bomb') return f.showProjBombs;
  return f.showProjMissiles;
}

function formatMeters(meters: number): string {
  if (!Number.isFinite(meters)) return '0 м';
  if (Math.abs(meters) >= 1000) {
    return `${(meters / 1000).toFixed(2)} км`;
  }
  return `${Math.round(meters)} м`;
}

function computeMedian(values: number[]): number {
  const n = values.length;
  if (n === 0) return 0;
  values.sort((a, b) => a - b);
  const mid = n >> 1;
  return n % 2 === 1 ? values[mid] : (values[mid - 1] + values[mid]) * 0.5;
}

function computeGroundBaseYFromTracks(
  tracks: TrackPoint[][],
  classLists: ((VehicleClass | string)[] | undefined)[]
): number {
  let totalPts = 0;
  for (const pts of tracks) totalPts += pts.length;
  if (totalPts === 0) return 0;

  const stride = Math.max(1, Math.floor(totalPts / 4000));
  const samples: number[] = [];

  for (let tIdx = 0; tIdx < tracks.length; tIdx++) {
    const pts = tracks[tIdx];
    const classes = classLists[tIdx];
    for (let i = 0; i < pts.length; i += stride) {
      const pt = pts[i];
      if (!Number.isFinite(pt.y) || pt.y < -500 || pt.y > 5000) continue;
      const vcRaw = pt.vc || classes?.[pt.v];
      if (vcRaw && isAirVehicleClass(normalizeVehicleClass(vcRaw))) continue;
      samples.push(pt.y);
    }
  }

  return computeMedian(samples);
}

function createSoftDotTexture(): THREE.CanvasTexture {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const half = size * 0.5;
    const grad = ctx.createRadialGradient(half, half, 0, half, half, half);
    grad.addColorStop(0.0, 'rgba(255, 255, 255, 1.0)');
    grad.addColorStop(0.35, 'rgba(255, 255, 255, 0.85)');
    grad.addColorStop(0.7, 'rgba(255, 255, 255, 0.25)');
    grad.addColorStop(1.0, 'rgba(255, 255, 255, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function sampleHeatmapRamp(t: number, layer: HeatmapLayer): [number, number, number, number] {
  const v = Math.pow(Math.max(0, Math.min(1, t)), 0.62);
  if (v <= 0.01) return [0, 0, 0, 0];

  if (layer === 'allies') {
    if (v < 0.45) {
      const f = v / 0.45;
      return [
        Math.round(14 * (1 - f) + 56 * f),
        Math.round(116 * (1 - f) + 189 * f),
        Math.round(144 * (1 - f) + 248 * f),
        Math.round(45 + 145 * f),
      ];
    }
    const f = (v - 0.45) / 0.55;
    return [
      Math.round(56 + (224 - 56) * f),
      Math.round(189 + (242 - 189) * f),
      Math.round(248 + (254 - 248) * f),
      Math.round(190 + 55 * f),
    ];
  }

  if (layer === 'target') {
    if (v < 0.5) {
      const f = v / 0.5;
      return [
        Math.round(180 + (245 - 180) * f),
        Math.round(83 + (158 - 83) * f),
        Math.round(9 + (11 - 9) * f),
        Math.round(55 + 145 * f),
      ];
    }
    const f = (v - 0.5) / 0.5;
    return [
      Math.round(245 + (254 - 245) * f),
      Math.round(158 + (240 - 158) * f),
      Math.round(11 + (138 - 11) * f),
      Math.round(200 + 50 * f),
    ];
  }

  if (layer === 'kills') {
    // emerald (#059669) -> bright green (#34d399) -> warm gold (#fde047)
    if (v < 0.45) {
      const f = v / 0.45;
      return [
        Math.round(5 + (52 - 5) * f),
        Math.round(150 + (211 - 150) * f),
        Math.round(105 + (153 - 105) * f),
        Math.round(55 + 140 * f),
      ];
    }
    const f = (v - 0.45) / 0.55;
    return [
      Math.round(52 + (253 - 52) * f),
      Math.round(211 + (224 - 211) * f),
      Math.round(153 + (71 - 153) * f),
      Math.round(195 + 55 * f),
    ];
  }

  if (layer === 'deaths') {
    // dark rose (#9f1239) -> crimson (#f43f5e) -> bright pink-white (#fecdd3)
    if (v < 0.45) {
      const f = v / 0.45;
      return [
        Math.round(159 + (244 - 159) * f),
        Math.round(18 + (63 - 18) * f),
        Math.round(57 + (94 - 57) * f),
        Math.round(55 + 140 * f),
      ];
    }
    const f = (v - 0.45) / 0.55;
    return [
      Math.round(244 + (254 - 244) * f),
      Math.round(63 + (205 - 63) * f),
      Math.round(94 + (211 - 94) * f),
      Math.round(195 + 55 * f),
    ];
  }

  if (layer === 'killers') {
    // deep purple (#6d28d9) -> hot magenta (#d946ef) -> bright orange (#fb923c)
    if (v < 0.45) {
      const f = v / 0.45;
      return [
        Math.round(109 + (217 - 109) * f),
        Math.round(40 + (70 - 40) * f),
        Math.round(217 + (239 - 217) * f),
        Math.round(55 + 140 * f),
      ];
    }
    const f = (v - 0.45) / 0.55;
    return [
      Math.round(217 + (251 - 217) * f),
      Math.round(70 + (146 - 70) * f),
      Math.round(239 + (60 - 239) * f),
      Math.round(195 + 55 * f),
    ];
  }

  // enemies (crimson -> coral red -> hot orange -> bright yellow)
  if (v < 0.35) {
    const f = v / 0.35;
    return [
      Math.round(153 + (239 - 153) * f),
      Math.round(27 + (68 - 27) * f),
      Math.round(27 + (68 - 27) * f),
      Math.round(45 + 125 * f),
    ];
  }
  if (v < 0.72) {
    const f = (v - 0.35) / 0.37;
    return [
      Math.round(239 + (249 - 239) * f),
      Math.round(68 + (115 - 68) * f),
      Math.round(68 + (22 - 68) * f),
      Math.round(170 + 55 * f),
    ];
  }
  const f = (v - 0.72) / 0.28;
  return [
    Math.round(249 + (254 - 249) * f),
    Math.round(115 + (240 - 115) * f),
    Math.round(22 + (138 - 22) * f),
    Math.round(225 + 30 * f),
  ];
}

function getOrBuildHeatmapCanvas(
  heatmap: OverlayHeatmap,
  layer: HeatmapLayer,
  cache: HeatmapCanvasCache
): HTMLCanvasElement | null {
  if (layer === 'off' || !heatmap || heatmap.grid_size <= 0) return null;
  if (cache.heatmapRef === heatmap && cache.layer === layer) {
    return cache.canvas;
  }

  const size = heatmap.grid_size;
  let values: number[] | undefined;
  let maxVal = 0;
  switch (layer) {
    case 'enemies':
      values = heatmap.enemies;
      maxVal = heatmap.max_enemies;
      break;
    case 'allies':
      values = heatmap.allies;
      maxVal = heatmap.max_allies;
      break;
    case 'target':
      values = heatmap.target;
      maxVal = heatmap.max_target;
      break;
    case 'kills':
      values = heatmap.kills;
      maxVal = heatmap.max_kills ?? 0;
      break;
    case 'deaths':
      values = heatmap.deaths;
      maxVal = heatmap.max_deaths ?? 0;
      break;
    case 'killers':
      values = heatmap.killers;
      maxVal = heatmap.max_killers ?? 0;
      break;
  }

  if (!values || values.length < size * size || maxVal <= 0) {
    cache.heatmapRef = heatmap;
    cache.layer = layer;
    cache.canvas = null;
    return null;
  }

  // Smooth 3x3 weighted Gaussian-like blur
  const smooth = new Float32Array(size * size);
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      let sum = 0;
      let weight = 0;
      for (let dr = -1; dr <= 1; dr++) {
        const rr = row + dr;
        if (rr < 0 || rr >= size) continue;
        for (let dc = -1; dc <= 1; dc++) {
          const cc = col + dc;
          if (cc < 0 || cc >= size) continue;
          const w = dr === 0 && dc === 0 ? 4 : dr === 0 || dc === 0 ? 2 : 1;
          sum += values[rr * size + cc] * w;
          weight += w;
        }
      }
      smooth[row * size + col] = sum / weight;
    }
  }

  let smoothMax = 0;
  for (let i = 0; i < smooth.length; i++) {
    if (smooth[i] > smoothMax) smoothMax = smooth[i];
  }
  if (smoothMax <= 0) {
    cache.heatmapRef = heatmap;
    cache.layer = layer;
    cache.canvas = null;
    return null;
  }

  const off = document.createElement('canvas');
  off.width = size;
  off.height = size;
  const octx = off.getContext('2d');
  if (!octx) return null;

  const img = octx.createImageData(size, size);
  const data = img.data;
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const idx = row * size + col;
      const norm = smooth[idx] / smoothMax;
      const [r, g, b, a] = sampleHeatmapRamp(norm, layer);
      const p = idx * 4;
      data[p] = r;
      data[p + 1] = g;
      data[p + 2] = b;
      data[p + 3] = a;
    }
  }
  octx.putImageData(img, 0, 0);
  cache.heatmapRef = heatmap;
  cache.layer = layer;
  cache.canvas = off;
  return off;
}

function computeZoneOwnershipAtTime(
  battle: BattleRecord,
  zones: MapZone[] | undefined,
  t: number
): Map<string, number> {
  const ownership = new Map<string, number>();
  const captureZones: MapZone[] = [];

  if (zones) {
    for (const z of zones) {
      if (z.kind === 'capture') {
        captureZones.push(z);
        ownership.set(z.id, z.team ?? 0);
      }
    }
  }

  const updatedByZoneStates = new Set<string>();
  if (battle.zone_states && battle.zone_states.length > 0) {
    const latestTime = new Map<string, number>();
    for (const zs of battle.zone_states) {
      if (zs.t > t) continue;
      const prevT = latestTime.get(zs.zone_id);
      if (prevT === undefined || zs.t >= prevT) {
        latestTime.set(zs.zone_id, zs.t);
        ownership.set(zs.zone_id, zs.team);
        updatedByZoneStates.add(zs.zone_id);
      }
    }
  }

  if (battle.events && battle.events.length > 0 && captureZones.length > 0) {
    const playerTeamByUid = new Map<string, number>();
    const playerTeamByName = new Map<string, number>();
    for (const p of battle.players) {
      playerTeamByUid.set(p.uid, p.team);
      playerTeamByName.set(p.name.toLowerCase(), p.team);
    }

    const latestEventTime = new Map<string, number>();
    for (const ev of battle.events) {
      if (ev.t > t || ev.type !== 'capture') continue;
      let team = 0;
      if (ev.actor_uid && playerTeamByUid.has(ev.actor_uid)) {
        team = playerTeamByUid.get(ev.actor_uid) ?? 0;
      } else if (ev.actor_name && playerTeamByName.has(ev.actor_name.toLowerCase())) {
        team = playerTeamByName.get(ev.actor_name.toLowerCase()) ?? 0;
      } else if (ev.text) {
        if (/команда\s*1|team\s*1|сини/i.test(ev.text)) team = 1;
        else if (/команда\s*2|team\s*2|красн/i.test(ev.text)) team = 2;
      }
      if (team === 0) continue;

      let matchedZoneId: string | null = null;
      if (ev.text) {
        for (const z of captureZones) {
          const esc = z.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const re = new RegExp(`(?:^|[^A-Za-zА-Яа-я0-9])${esc}(?:$|[^A-Za-zА-Яа-я0-9])`);
          if (re.test(ev.text)) {
            matchedZoneId = z.id;
            break;
          }
        }
      }
      if (!matchedZoneId) {
        let bestDistSq = 280 * 280;
        for (const z of captureZones) {
          const dx = ev.x - z.x;
          const dz = ev.z - z.z;
          const d2 = dx * dx + dz * dz;
          if (d2 < bestDistSq) {
            bestDistSq = d2;
            matchedZoneId = z.id;
          }
        }
      }

      if (matchedZoneId && !updatedByZoneStates.has(matchedZoneId)) {
        const prevT = latestEventTime.get(matchedZoneId);
        if (prevT === undefined || ev.t >= prevT) {
          latestEventTime.set(matchedZoneId, ev.t);
          ownership.set(matchedZoneId, team);
        }
      }
    }
  }

  return ownership;
}

function sampleProjectileAtTime(
  points: ProjectilePoint[],
  t: number
): { x: number; y: number; z: number; vx: number; vy: number; vz: number; lastIdx: number } {
  const n = points.length;
  if (n === 1 || t <= points[0].t) {
    const p0 = points[0];
    const p1 = n > 1 ? points[1] : p0;
    return {
      x: p0.x,
      y: p0.y,
      z: p0.z,
      vx: p1.x - p0.x,
      vy: p1.y - p0.y,
      vz: p1.z - p0.z,
      lastIdx: 0,
    };
  }
  const last = points[n - 1];
  if (t >= last.t) {
    const prev = points[n - 2];
    return {
      x: last.x,
      y: last.y,
      z: last.z,
      vx: last.x - prev.x,
      vy: last.y - prev.y,
      vz: last.z - prev.z,
      lastIdx: n - 1,
    };
  }

  let lo = 0;
  let hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t <= t) lo = mid;
    else hi = mid;
  }

  const a = points[lo];
  const b = points[lo + 1];
  const dt = b.t - a.t;
  const frac = dt > 1e-6 ? Math.max(0, Math.min(1, (t - a.t) / dt)) : 0;
  let vx = b.x - a.x;
  let vy = b.y - a.y;
  let vz = b.z - a.z;
  if (vx === 0 && vy === 0 && vz === 0 && lo > 0) {
    vx = a.x - points[lo - 1].x;
    vy = a.y - points[lo - 1].y;
    vz = a.z - points[lo - 1].z;
  }
  return {
    x: a.x + (b.x - a.x) * frac,
    y: a.y + (b.y - a.y) * frac,
    z: a.z + (b.z - a.z) * frac,
    vx,
    vy,
    vz,
    lastIdx: lo,
  };
}

function findDeathTime(points: TrackPoint[]): number {
  const n = points.length;
  if (n === 0) return -Infinity;
  // Walk backwards from end to find when the player became dead
  for (let i = n - 1; i >= 0; i--) {
    if (points[i].alive) {
      return i + 1 < n ? points[i + 1].t : points[i].t;
    }
  }
  return points[0].t;
}

function disposeObjectSubtree(root: THREE.Object3D): void {
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.Points) {
      obj.geometry.dispose();
      const mat = obj.material;
      if (Array.isArray(mat)) {
        for (const m of mat) m.dispose();
      } else if (mat) {
        mat.dispose();
      }
    }
  });
}

function sanitizePolygon2D(poly: number[][] | undefined): THREE.Vector2[] {
  if (!poly || poly.length < 3) return [];
  const pts: THREE.Vector2[] = [];
  for (let i = 0; i < poly.length; i++) {
    const raw = poly[i];
    if (!raw || raw.length < 2) continue;
    const x = raw[0];
    const z = raw[1];
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    if (pts.length > 0) {
      const prev = pts[pts.length - 1];
      if (Math.abs(prev.x - x) < 0.1 && Math.abs(prev.y - z) < 0.1) continue;
    }
    pts.push(new THREE.Vector2(x, z));
  }
  if (pts.length >= 2) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (Math.abs(first.x - last.x) < 0.1 && Math.abs(first.y - last.y) < 0.1) {
      pts.pop();
    }
  }
  if (pts.length < 3) return [];
  // Signed area check
  let area2 = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    area2 += a.x * b.y - b.x * a.y;
  }
  if (Math.abs(area2) < 1) return [];
  return pts;
}

/**
 * Pooled GPU LineSegments buffer with per-vertex RGBA colors.
 * Grows capacity smoothly with zero per-frame allocations in steady state.
 */
class DynamicLineBatch {
  public readonly object: THREE.LineSegments;
  private geometry: THREE.BufferGeometry;
  private material: THREE.LineBasicMaterial;
  private posArr: Float32Array;
  private colArr: Float32Array;
  private posAttr: THREE.BufferAttribute;
  private colAttr: THREE.BufferAttribute;
  private vertexCapacity: number;
  private vertexCount = 0;

  constructor(initialVertices: number, renderOrder: number) {
    this.vertexCapacity = Math.max(256, initialVertices);
    this.posArr = new Float32Array(this.vertexCapacity * 3);
    this.colArr = new Float32Array(this.vertexCapacity * 4);

    this.geometry = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(this.posArr, 3);
    this.colAttr = new THREE.BufferAttribute(this.colArr, 4);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    this.colAttr.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('position', this.posAttr);
    this.geometry.setAttribute('color', this.colAttr);
    this.geometry.setDrawRange(0, 0);

    this.material = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      depthTest: true,
      depthWrite: false,
    });

    this.object = new THREE.LineSegments(this.geometry, this.material);
    this.object.frustumCulled = false;
    this.object.renderOrder = renderOrder;
  }

  private ensureCapacity(extraVertices: number): void {
    const needed = this.vertexCount + extraVertices;
    if (needed <= this.vertexCapacity) return;
    let nextCap = this.vertexCapacity;
    while (nextCap < needed) nextCap *= 2;
    const nextPos = new Float32Array(nextCap * 3);
    const nextCol = new Float32Array(nextCap * 4);
    nextPos.set(this.posArr.subarray(0, this.vertexCount * 3));
    nextCol.set(this.colArr.subarray(0, this.vertexCount * 4));
    this.posArr = nextPos;
    this.colArr = nextCol;
    this.vertexCapacity = nextCap;
    this.posAttr = new THREE.BufferAttribute(this.posArr, 3);
    this.colAttr = new THREE.BufferAttribute(this.colArr, 4);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    this.colAttr.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('position', this.posAttr);
    this.geometry.setAttribute('color', this.colAttr);
  }

  public reset(): void {
    this.vertexCount = 0;
  }

  public addSegment(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    r: number,
    g: number,
    b: number,
    a0: number,
    a1: number = a0
  ): void {
    this.ensureCapacity(2);
    const pi = this.vertexCount * 3;
    const ci = this.vertexCount * 4;
    this.posArr[pi] = x0;
    this.posArr[pi + 1] = y0;
    this.posArr[pi + 2] = z0;
    this.posArr[pi + 3] = x1;
    this.posArr[pi + 4] = y1;
    this.posArr[pi + 5] = z1;

    this.colArr[ci] = r;
    this.colArr[ci + 1] = g;
    this.colArr[ci + 2] = b;
    this.colArr[ci + 3] = a0;
    this.colArr[ci + 4] = r;
    this.colArr[ci + 5] = g;
    this.colArr[ci + 6] = b;
    this.colArr[ci + 7] = a1;

    this.vertexCount += 2;
  }

  public addDashedSegment(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    dashLen: number,
    gapLen: number,
    r: number,
    g: number,
    b: number,
    alpha: number
  ): void {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const dz = z1 - z0;
    const total = Math.hypot(dx, dy, dz);
    if (total < 1e-3) return;
    const step = Math.max(0.5, dashLen + gapLen);
    const inv = 1 / total;
    for (let dist = 0; dist < total; dist += step) {
      const end = Math.min(total, dist + dashLen);
      const t0 = dist * inv;
      const t1 = end * inv;
      this.addSegment(
        x0 + dx * t0,
        y0 + dy * t0,
        z0 + dz * t0,
        x0 + dx * t1,
        y0 + dy * t1,
        z0 + dz * t1,
        r,
        g,
        b,
        alpha
      );
    }
  }

  public flush(): void {
    this.geometry.setDrawRange(0, this.vertexCount);
    this.posAttr.needsUpdate = true;
    this.colAttr.needsUpdate = true;
    this.object.visible = this.vertexCount > 0;
  }

  public dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}

/**
 * Pooled GPU Triangle Mesh buffer with per-vertex RGBA colors.
 * Used for look cones, thick camera-billboarded trajectory ribbons, and arrowheads.
 */
class DynamicTriangleBatch {
  public readonly object: THREE.Mesh;
  private geometry: THREE.BufferGeometry;
  private material: THREE.MeshBasicMaterial;
  private posArr: Float32Array;
  private colArr: Float32Array;
  private posAttr: THREE.BufferAttribute;
  private colAttr: THREE.BufferAttribute;
  private vertexCapacity: number;
  private vertexCount = 0;

  constructor(initialVertices: number, renderOrder: number) {
    this.vertexCapacity = Math.max(384, initialVertices);
    this.posArr = new Float32Array(this.vertexCapacity * 3);
    this.colArr = new Float32Array(this.vertexCapacity * 4);

    this.geometry = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(this.posArr, 3);
    this.colAttr = new THREE.BufferAttribute(this.colArr, 4);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    this.colAttr.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('position', this.posAttr);
    this.geometry.setAttribute('color', this.colAttr);
    this.geometry.setDrawRange(0, 0);

    this.material = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });

    this.object = new THREE.Mesh(this.geometry, this.material);
    this.object.frustumCulled = false;
    this.object.renderOrder = renderOrder;
  }

  private ensureCapacity(extraVertices: number): void {
    const needed = this.vertexCount + extraVertices;
    if (needed <= this.vertexCapacity) return;
    let nextCap = this.vertexCapacity;
    while (nextCap < needed) nextCap *= 2;
    const nextPos = new Float32Array(nextCap * 3);
    const nextCol = new Float32Array(nextCap * 4);
    nextPos.set(this.posArr.subarray(0, this.vertexCount * 3));
    nextCol.set(this.colArr.subarray(0, this.vertexCount * 4));
    this.posArr = nextPos;
    this.colArr = nextCol;
    this.vertexCapacity = nextCap;
    this.posAttr = new THREE.BufferAttribute(this.posArr, 3);
    this.colAttr = new THREE.BufferAttribute(this.colArr, 4);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    this.colAttr.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('position', this.posAttr);
    this.geometry.setAttribute('color', this.colAttr);
  }

  public reset(): void {
    this.vertexCount = 0;
  }

  public addTri(
    x0: number,
    y0: number,
    z0: number,
    a0: number,
    x1: number,
    y1: number,
    z1: number,
    a1: number,
    x2: number,
    y2: number,
    z2: number,
    a2: number,
    r: number,
    g: number,
    b: number
  ): void {
    this.ensureCapacity(3);
    const pi = this.vertexCount * 3;
    const ci = this.vertexCount * 4;
    this.posArr[pi] = x0;
    this.posArr[pi + 1] = y0;
    this.posArr[pi + 2] = z0;
    this.posArr[pi + 3] = x1;
    this.posArr[pi + 4] = y1;
    this.posArr[pi + 5] = z1;
    this.posArr[pi + 6] = x2;
    this.posArr[pi + 7] = y2;
    this.posArr[pi + 8] = z2;

    this.colArr[ci] = r;
    this.colArr[ci + 1] = g;
    this.colArr[ci + 2] = b;
    this.colArr[ci + 3] = a0;
    this.colArr[ci + 4] = r;
    this.colArr[ci + 5] = g;
    this.colArr[ci + 6] = b;
    this.colArr[ci + 7] = a1;
    this.colArr[ci + 8] = r;
    this.colArr[ci + 9] = g;
    this.colArr[ci + 10] = b;
    this.colArr[ci + 11] = a2;

    this.vertexCount += 3;
  }

  /**
   * Adds a camera-facing constant-pixel-width ribbon segment between p0 and p1.
   */
  public addBillboardSegment(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    camX: number,
    camY: number,
    camZ: number,
    pixelToWorldFactor: number,
    halfWidthPx: number,
    r: number,
    g: number,
    b: number,
    alpha: number
  ): void {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const dz = z1 - z0;
    if (dx * dx + dy * dy + dz * dz < 1e-4) return;

    const mx = (x0 + x1) * 0.5;
    const my = (y0 + y1) * 0.5;
    const mz = (z0 + z1) * 0.5;
    const vx = camX - mx;
    const vy = camY - my;
    const vz = camZ - mz;
    const camDist = Math.hypot(vx, vy, vz);
    const halfW = halfWidthPx * camDist * pixelToWorldFactor;

    // Cross product: dir x view
    let sx = dy * vz - dz * vy;
    let sy = dz * vx - dx * vz;
    let sz = dx * vy - dy * vx;
    const sLen = Math.hypot(sx, sy, sz);
    if (sLen < 1e-6) {
      sx = 1;
      sy = 0;
      sz = 0;
    } else {
      const inv = halfW / sLen;
      sx *= inv;
      sy *= inv;
      sz *= inv;
    }

    const ax = x0 - sx;
    const ay = y0 - sy;
    const az = z0 - sz;
    const bx = x0 + sx;
    const by = y0 + sy;
    const bz = z0 + sz;
    const cx = x1 + sx;
    const cy = y1 + sy;
    const cz = z1 + sz;
    const ex = x1 - sx;
    const ey = y1 - sy;
    const ez = z1 - sz;

    this.addTri(ax, ay, az, alpha, bx, by, bz, alpha, cx, cy, cz, alpha, r, g, b);
    this.addTri(ax, ay, az, alpha, cx, cy, cz, alpha, ex, ey, ez, alpha, r, g, b);
  }

  public addLookCone(
    cx: number,
    y: number,
    cz: number,
    lookYaw: number,
    coneLen: number,
    halfFovRad: number,
    r: number,
    g: number,
    b: number,
    innerAlpha: number,
    outerAlpha: number
  ): void {
    const segs = 12;
    const startAng = lookYaw - halfFovRad;
    const step = (halfFovRad * 2) / segs;
    let px = cx + Math.sin(startAng) * coneLen;
    let pz = cz - Math.cos(startAng) * coneLen;

    for (let i = 1; i <= segs; i++) {
      const ang = startAng + i * step;
      const nx = cx + Math.sin(ang) * coneLen;
      const nz = cz - Math.cos(ang) * coneLen;
      this.addTri(cx, y, cz, innerAlpha, px, y, pz, outerAlpha, nx, y, nz, outerAlpha, r, g, b);
      px = nx;
      pz = nz;
    }
  }

  public flush(): void {
    this.geometry.setDrawRange(0, this.vertexCount);
    this.posAttr.needsUpdate = true;
    this.colAttr.needsUpdate = true;
    this.object.visible = this.vertexCount > 0;
  }

  public dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}

/**
 * Pooled GPU Points buffer with soft circular radial texture and per-vertex RGBA colors.
 */
class DynamicPointBatch {
  public readonly object: THREE.Points;
  private geometry: THREE.BufferGeometry;
  private material: THREE.PointsMaterial;
  private posArr: Float32Array;
  private colArr: Float32Array;
  private posAttr: THREE.BufferAttribute;
  private colAttr: THREE.BufferAttribute;
  private vertexCapacity: number;
  private vertexCount = 0;
  private baseSizePx: number;

  constructor(
    initialPoints: number,
    baseSizePx: number,
    texture: THREE.Texture,
    renderOrder: number,
    additive = false
  ) {
    this.baseSizePx = baseSizePx;
    this.vertexCapacity = Math.max(64, initialPoints);
    this.posArr = new Float32Array(this.vertexCapacity * 3);
    this.colArr = new Float32Array(this.vertexCapacity * 4);

    this.geometry = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(this.posArr, 3);
    this.colAttr = new THREE.BufferAttribute(this.colArr, 4);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    this.colAttr.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('position', this.posAttr);
    this.geometry.setAttribute('color', this.colAttr);
    this.geometry.setDrawRange(0, 0);

    this.material = new THREE.PointsMaterial({
      size: baseSizePx,
      sizeAttenuation: false,
      map: texture,
      vertexColors: true,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    });

    this.object = new THREE.Points(this.geometry, this.material);
    this.object.frustumCulled = false;
    this.object.renderOrder = renderOrder;
  }

  public setDpr(dpr: number): void {
    this.material.size = this.baseSizePx * dpr;
  }

  private ensureCapacity(extra: number): void {
    const needed = this.vertexCount + extra;
    if (needed <= this.vertexCapacity) return;
    let nextCap = this.vertexCapacity;
    while (nextCap < needed) nextCap *= 2;
    const nextPos = new Float32Array(nextCap * 3);
    const nextCol = new Float32Array(nextCap * 4);
    nextPos.set(this.posArr.subarray(0, this.vertexCount * 3));
    nextCol.set(this.colArr.subarray(0, this.vertexCount * 4));
    this.posArr = nextPos;
    this.colArr = nextCol;
    this.vertexCapacity = nextCap;
    this.posAttr = new THREE.BufferAttribute(this.posArr, 3);
    this.colAttr = new THREE.BufferAttribute(this.colArr, 4);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    this.colAttr.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('position', this.posAttr);
    this.geometry.setAttribute('color', this.colAttr);
  }

  public reset(): void {
    this.vertexCount = 0;
  }

  public addPoint(
    x: number,
    y: number,
    z: number,
    r: number,
    g: number,
    b: number,
    a: number
  ): void {
    this.ensureCapacity(1);
    const pi = this.vertexCount * 3;
    const ci = this.vertexCount * 4;
    this.posArr[pi] = x;
    this.posArr[pi + 1] = y;
    this.posArr[pi + 2] = z;
    this.colArr[ci] = r;
    this.colArr[ci + 1] = g;
    this.colArr[ci + 2] = b;
    this.colArr[ci + 3] = a;
    this.vertexCount += 1;
  }

  public flush(): void {
    this.geometry.setDrawRange(0, this.vertexCount);
    this.posAttr.needsUpdate = true;
    this.colAttr.needsUpdate = true;
    this.object.visible = this.vertexCount > 0;
  }

  public dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}

type OverlayDrawableKind =
  | 'zone'
  | 'airfield'
  | 'helipad'
  | 'spawn'
  | 'start_ring'
  | 'end_diamond'
  | 'event'
  | 'overlay_event'
  | 'wreck'
  | 'proj_launch'
  | 'proj_impact'
  | 'proj_head'
  | 'shot_origin'
  | 'shot_head'
  | 'player';

interface ProjectedDrawable {
  kind: OverlayDrawableKind;
  ndcZ: number;
  priority: number; // higher draws on top when depth is close
  sx: number;
  sy: number;
  color: string;
  alpha: number;
  // Optional fields per kind
  label?: string;
  subLabel?: string;
  altMeters?: number;
  isAir?: boolean;
  isTarget?: boolean;
  isHovered?: boolean;
  isHighlight?: boolean;
  alive?: boolean;
  vc?: VehicleClass;
  headingYaw?: number | null;
  screenAngle?: number | null;
  eventType?: string;
  isMyKill?: boolean;
  isMyDeath?: boolean;
  isMyCapture?: boolean;
  team?: number;
  radius?: number;
  useModel3D?: boolean;
}

type ShotEventLike = Pick<
  BattleEvent,
  | 't'
  | 'actor_name'
  | 'target_name'
  | 'x'
  | 'y'
  | 'z'
  | 'actor_x'
  | 'actor_y'
  | 'actor_z'
  | 'has_actor_pos'
  | 'launch_t'
  | 'is_air_weapon'
  | 'weapon'
>;

function drawEventIcon2D(
  ctx: CanvasRenderingContext2D,
  sx: number,
  sy: number,
  type: string,
  highlight: boolean,
  alpha: number
): void {
  ctx.save();
  ctx.globalAlpha = alpha;

  if (type === 'kill') {
    const r = highlight ? 7 : 5;
    ctx.beginPath();
    ctx.arc(sx, sy, r, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
    ctx.fill();
    ctx.lineWidth = highlight ? 1.8 : 1.3;
    ctx.strokeStyle = COLOR_AMBER;
    ctx.stroke();

    const c = r + 2.5;
    ctx.beginPath();
    ctx.moveTo(sx - c, sy);
    ctx.lineTo(sx - 2, sy);
    ctx.moveTo(sx + 2, sy);
    ctx.lineTo(sx + c, sy);
    ctx.moveTo(sx, sy - c);
    ctx.lineTo(sx, sy - 2);
    ctx.moveTo(sx, sy + 2);
    ctx.lineTo(sx, sy + c);
    ctx.stroke();
  } else if (type === 'death') {
    const r = highlight ? 7 : 5.5;
    ctx.beginPath();
    ctx.arc(sx, sy, r, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(127, 29, 29, 0.92)';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#fca5a5';
    ctx.stroke();

    const s = 3.2;
    ctx.beginPath();
    ctx.moveTo(sx - s, sy - s);
    ctx.lineTo(sx + s, sy + s);
    ctx.moveTo(sx + s, sy - s);
    ctx.lineTo(sx - s, sy + s);
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
  } else if (type === 'capture') {
    const d = highlight ? 7.5 : 5.5;
    ctx.beginPath();
    ctx.moveTo(sx, sy - d);
    ctx.lineTo(sx + d, sy);
    ctx.lineTo(sx, sy + d);
    ctx.lineTo(sx - d, sy);
    ctx.closePath();
    ctx.fillStyle = 'rgba(6, 78, 59, 0.92)';
    ctx.fill();
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = COLOR_CAPTURE;
    ctx.stroke();
  }

  ctx.restore();
}

function drawPill(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  text: string,
  textColor: string,
  bgColor = 'rgba(8, 12, 18, 0.84)',
  borderColor?: string,
  font = '600 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
): number {
  ctx.font = font;
  const w = ctx.measureText(text).width + 8;
  const h = 14;
  ctx.fillStyle = bgColor;
  ctx.beginPath();
  ctx.roundRect(x, y - h * 0.5, w, h, 3);
  ctx.fill();
  if (borderColor) {
    ctx.strokeStyle = borderColor;
    ctx.lineWidth = 1;
    ctx.stroke();
  }
  ctx.fillStyle = textColor;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + 4, y + 0.5);
  return w;
}

function drawHoverTooltip2D(
  ctx: CanvasRenderingContext2D,
  target: HoverTarget,
  width: number,
  height: number
): void {
  ctx.save();
  ctx.font = '700 12px ui-sans-serif, system-ui, sans-serif';
  let maxW = ctx.measureText(target.title).width;
  ctx.font = '400 11px ui-sans-serif, system-ui, sans-serif';
  for (const line of target.lines) {
    const w = ctx.measureText(line).width;
    if (w > maxW) maxW = w;
  }

  const padX = 10;
  const padY = 8;
  const lineH = 16;
  const boxW = Math.min(290, maxW + padX * 2 + 8);
  const boxH = padY * 2 + 18 + target.lines.length * lineH;

  let bx = target.screenX + 14;
  let by = target.screenY - boxH / 2;
  if (bx + boxW > width - 10) bx = target.screenX - boxW - 14;
  if (by < 10) by = 10;
  if (by + boxH > height - 10) by = height - boxH - 10;

  ctx.beginPath();
  ctx.arc(target.screenX, target.screenY, target.radius + 3, 0, Math.PI * 2);
  ctx.strokeStyle = target.accentColor;
  ctx.lineWidth = 1.6;
  ctx.stroke();

  ctx.fillStyle = 'rgba(11, 17, 27, 0.95)';
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(bx, by, boxW, boxH, 7);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = target.accentColor;
  ctx.fillRect(bx, by + 6, 3, boxH - 12);

  ctx.font = '700 12px ui-sans-serif, system-ui, sans-serif';
  ctx.fillStyle = '#f8fafc';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(target.title, bx + padX + 2, by + padY);

  ctx.font = '400 11px ui-sans-serif, system-ui, sans-serif';
  ctx.fillStyle = '#cbd5e1';
  for (let i = 0; i < target.lines.length; i++) {
    ctx.fillText(target.lines[i], bx + padX + 2, by + padY + 19 + i * lineH);
  }
  ctx.restore();
}

export class TacticalScene3D {
  private readonly overlayCanvas: HTMLCanvasElement;
  private readonly overlayCtx: CanvasRenderingContext2D | null;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;

  private width = 800;
  private height = 600;
  private dpr = 1;
  private disposed = false;

  private camState: Camera3DState = {
    yaw: 0,
    pitch: DEFAULT_PITCH,
    distance: 4800,
    targetX: 0,
    targetZ: 0,
    altScale: 1,
  };

  private cameraMode: Camera3DMode = 'orbit';
  private readonly freePos = new THREE.Vector3(0, 260, 0);
  private freeYaw = 0;
  private freePitch = -0.35;
  private freeSpeed = 160;
  private chaseDist = 18;
  private chaseYawOffset = 0;
  private chasePitch = 0.24;
  private fpYawOffset = 0;
  private fpPitchOffset = -0.04;
  private activeFollowedPose: FollowedVehiclePose | null = null;
  private readonly scratchCamEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly scratchCamQuat = new THREE.Quaternion();
  private readonly scratchCamQuat2 = new THREE.Quaternion();
  private readonly scratchCamVec = new THREE.Vector3();
  private readonly scratchCamVec2 = new THREE.Vector3();
  private readonly scratchCamUp = new THREE.Vector3(0, 1, 0);

  private hasAutoCentered = false;
  private lastLevelKey = '';
  private worldAirBounds: MapBounds = DEFAULT_BOUNDS;
  private worldTankBounds: MapBounds = DEFAULT_BOUNDS;
  private lastGroundBaseY = 0;

  // Static groups (rebuilt only on signature change)
  private readonly mapGroup = new THREE.Group();
  private readonly heatmapGroup = new THREE.Group();
  private readonly infraGroup = new THREE.Group();
  private readonly skyDome: THREE.Mesh;
  private readonly lights: SceneLightsBundle;
  private readonly modelPool: VehicleModelPool;
  private readonly fog: THREE.FogExp2;
  private activeTerrainMesh: THREE.Mesh | null = null;
  private activeHeightfield: TerrainHeightfield = createFlatTerrain(DEFAULT_BOUNDS);
  private activeTerrainDatumY = 0;
  private activeTerrainReplayOffsetY = 0;
  private activeTerrainReplayReliable = false;
  private activeWorldDatumY = 0;
  private reliefEnabled = true;
  private models3dEnabled = true;
  private quality3d: Quality3D = 'high';
  private shadowBoundsKey = '';
  private mapSignature = '';
  private infraSignature = '';
  private heatmapMesh: THREE.Mesh | null = null;
  private heatmapTexture: THREE.CanvasTexture | null = null;
  private heatmapCanvasRef: HTMLCanvasElement | null = null;
  private heatmapBoundsKey = '';
  private heatmapReliefSig = '';
  private barrierTexture: THREE.CanvasTexture | null = null;
  private readonly scratchNormal = new THREE.Vector3(0, 1, 0);

  // Cached textures
  private readonly imageTextureCache = new Map<HTMLImageElement, { w: number; h: number; tex: THREE.Texture }>();
  private readonly dotTexture: THREE.CanvasTexture;

  // Ground elevation cache keyed by BattleRecord / OverlayResponse
  private readonly groundBaseCache = new WeakMap<object, number>();
  private readonly terrainCache = new WeakMap<
    object,
    { key: string; hf: TerrainHeightfield; datumY: number; replayOffsetY: number; reliable: boolean }
  >();
  private readonly worldDatumCache = new WeakMap<object, { key: string; datumY: number }>();

  // Pooled dynamic batches
  private readonly areaBatch: DynamicTriangleBatch;
  private readonly envLineBatch: DynamicLineBatch;
  private readonly softLineBatch: DynamicLineBatch;
  private readonly brightLineBatch: DynamicLineBatch;
  private readonly ribbonBatch: DynamicTriangleBatch;
  private readonly shadowPointBatch: DynamicPointBatch;
  private readonly glowPointBatch: DynamicPointBatch;

  // Scratch math objects (zero GC in rAF)
  private readonly projVec = new THREE.Vector3();
  private readonly projVec2 = new THREE.Vector3();
  private readonly raycaster = new THREE.Raycaster();
  private readonly ndcCursor = new THREE.Vector2();
  private readonly groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private readonly rayHit = new THREE.Vector3();

  // Cached camera world position for ribbon billboarding
  private camWorldX = 0;
  private camWorldY = 3000;
  private camWorldZ = 3000;
  private pixelToWorldFactor = 0.001;

  constructor(webglCanvas: HTMLCanvasElement, overlayCanvas: HTMLCanvasElement) {
    this.overlayCanvas = overlayCanvas;
    this.overlayCtx = overlayCanvas.getContext('2d');

    this.renderer = new THREE.WebGLRenderer({
      canvas: webglCanvas,
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.12;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.setClearColor(0x080c12, 1);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0b1524);
    this.fog = new THREE.FogExp2(0x102033, 0.000018);
    this.scene.fog = this.fog;

    this.camera = new THREE.PerspectiveCamera(FOV_DEG, 4 / 3, 5, 350000);
    this.camera.up.set(0, 1, 0);

    this.skyDome = createSkyDomeMesh(120000);
    this.lights = createSceneLights();
    this.modelPool = new VehicleModelPool(this.quality3d);
    this.scene.add(this.skyDome);
    this.scene.add(this.lights.group);
    this.scene.add(this.mapGroup);
    this.scene.add(this.heatmapGroup);
    this.scene.add(this.infraGroup);
    this.scene.add(this.modelPool.vehicleGroup);
    this.scene.add(this.modelPool.projectileGroup);

    this.dotTexture = createSoftDotTexture();

    this.areaBatch = new DynamicTriangleBatch(2048, 4);
    this.envLineBatch = new DynamicLineBatch(1024, 5);
    this.softLineBatch = new DynamicLineBatch(16384, 7);
    this.brightLineBatch = new DynamicLineBatch(16384, 8);
    this.ribbonBatch = new DynamicTriangleBatch(16384, 8);
    this.shadowPointBatch = new DynamicPointBatch(256, 7, this.dotTexture, 9, false);
    this.glowPointBatch = new DynamicPointBatch(256, 13, this.dotTexture, 9, true);

    this.scene.add(this.areaBatch.object);
    this.scene.add(this.envLineBatch.object);
    this.scene.add(this.softLineBatch.object);
    this.scene.add(this.brightLineBatch.object);
    this.scene.add(this.ribbonBatch.object);
    this.scene.add(this.shadowPointBatch.object);
    this.scene.add(this.glowPointBatch.object);

    this.syncCameraTransform();
  }

  public resize(width: number, height: number, dpr: number): void {
    if (this.disposed) return;
    this.width = Math.max(1, Math.round(width));
    this.height = Math.max(1, Math.round(height));
    this.dpr = Math.max(1, Math.min(2, dpr || 1));

    this.renderer.setPixelRatio(this.dpr);
    this.renderer.setSize(this.width, this.height, false);

    this.overlayCanvas.width = Math.round(this.width * this.dpr);
    this.overlayCanvas.height = Math.round(this.height * this.dpr);
    this.overlayCanvas.style.width = `${this.width}px`;
    this.overlayCanvas.style.height = `${this.height}px`;

    this.camera.aspect = this.width / this.height;
    this.camera.updateProjectionMatrix();

    this.shadowPointBatch.setDpr(this.dpr);
    this.glowPointBatch.setDpr(this.dpr);
    this.pixelToWorldFactor =
      (2 * Math.tan((FOV_DEG * Math.PI) / 360)) / Math.max(1, this.height);
  }

  public focusOnBounds(targetBounds: MapBounds, preset: Camera3DPreset = 'iso'): void {
    const b = sanitizeBounds(targetBounds);
    const spanX = Math.max(100, b.map_max[0] - b.map_min[0]);
    const spanZ = Math.max(100, b.map_max[1] - b.map_min[1]);
    const span = Math.max(spanX, spanZ);
    const fovRad = (FOV_DEG * Math.PI) / 180;
    const fitDist = (span * 0.5) / Math.tan(fovRad * 0.5);

    this.camState.targetX = (b.map_min[0] + b.map_max[0]) * 0.5;
    this.camState.targetZ = (b.map_min[1] + b.map_max[1]) * 0.5;
    this.camState.yaw = 0;

    if (preset === 'top') {
      this.camState.pitch = MAX_PITCH;
      this.camState.distance = fitDist * 1.16;
    } else if (preset === 'low') {
      this.camState.pitch = 0.28;
      this.camState.distance = span * 1.05;
    } else {
      this.camState.pitch = DEFAULT_PITCH;
      this.camState.distance = span * 1.18;
    }

    this.clampDistance(b);
    this.hasAutoCentered = true;
    this.syncCameraTransform();
  }

  public setCameraMode(mode: Camera3DMode): void {
    if (this.cameraMode === mode) return;
    const prev = this.cameraMode;
    this.cameraMode = mode;

    if (mode === 'free') {
      // Seamlessly initialize free-fly camera from current exact 3D camera pose (zero jump!)
      this.freePos.copy(this.camera.position);
      this.scratchCamVec.set(0, 0, -1).applyQuaternion(this.camera.quaternion).normalize();
      this.freePitch = clamp(Math.asin(clamp(this.scratchCamVec.y, -1, 1)), -1.5, 1.5);
      this.freeYaw = Math.atan2(-this.scratchCamVec.x, -this.scratchCamVec.z);
    } else if (mode === 'orbit' && prev === 'free') {
      // Re-anchor orbit target in front of the free camera
      this.scratchCamVec.set(0, 0, -1).applyQuaternion(this.camera.quaternion).normalize();
      const t = this.scratchCamVec.y < -0.05 ? Math.min(1800, Math.max(60, -this.freePos.y / this.scratchCamVec.y)) : 320;
      const tx = this.freePos.x + this.scratchCamVec.x * t;
      const tz3 = this.freePos.z + this.scratchCamVec.z * t;
      this.camState.targetX = tx;
      this.camState.targetZ = -tz3;
      const dx = this.freePos.x - tx;
      const dy = Math.max(5, this.freePos.y);
      const dz = this.freePos.z - tz3;
      const dist = Math.hypot(dx, dy, dz);
      this.camState.distance = clamp(dist, 8, 45000);
      this.camState.yaw = Math.atan2(dx, dz);
      this.camState.pitch = clamp(Math.asin(clamp(dy / Math.max(1, dist), 0.1, 0.99)), MIN_PITCH, MAX_PITCH);
    } else if (mode === 'third') {
      this.chaseYawOffset = 0;
      this.chasePitch = 0.24;
    } else if (mode === 'first') {
      this.fpYawOffset = 0;
      this.fpPitchOffset = -0.04;
    }
    this.syncCameraTransform();
  }

  public getCameraMode(): Camera3DMode {
    return this.cameraMode;
  }

  public resetCamera(bounds: MapBounds): void {
    if (this.cameraMode === 'third') {
      this.chaseYawOffset = 0;
      this.chasePitch = 0.24;
      this.chaseDist = this.activeFollowedPose?.isAir ? 28 : 18;
      this.syncCameraTransform();
      return;
    }
    if (this.cameraMode === 'first') {
      this.fpYawOffset = 0;
      this.fpPitchOffset = -0.04;
      this.syncCameraTransform();
      return;
    }
    if (this.cameraMode === 'free') {
      const b = sanitizeBounds(bounds);
      const cx = (b.map_min[0] + b.map_max[0]) * 0.5;
      const cz = (b.map_min[1] + b.map_max[1]) * 0.5;
      const span = Math.max(200, b.map_max[0] - b.map_min[0], b.map_max[1] - b.map_min[1]);
      this.freePos.set(cx, Math.max(80, span * 0.22), -cz + span * 0.35);
      this.freeYaw = 0;
      this.freePitch = -0.45;
      this.syncCameraTransform();
      return;
    }
    this.focusOnBounds(bounds, 'iso');
  }

  public stepFreeCamera(dtSec: number, input: FreeCameraInput): boolean {
    if (this.disposed || this.cameraMode !== 'free') return false;
    if (input.forward === 0 && input.right === 0 && input.up === 0) return false;
    const dt = clamp(dtSec, 0, 0.1);
    const mult = input.boost ? 3.5 : input.slow ? 0.25 : 1.0;
    const speed = this.freeSpeed * mult;

    this.scratchCamEuler.set(this.freePitch, this.freeYaw, 0, 'YXZ');
    // Forward vector along full 3D look direction
    this.scratchCamVec.set(0, 0, -1).applyEuler(this.scratchCamEuler);
    // Horizontal right vector
    this.scratchCamVec2.set(Math.cos(this.freeYaw), 0, -Math.sin(this.freeYaw));

    this.freePos.addScaledVector(this.scratchCamVec, input.forward * speed * dt);
    this.freePos.addScaledVector(this.scratchCamVec2, input.right * speed * dt);
    this.freePos.y += input.up * speed * dt;

    // Keep camera gently above terrain surface so user doesn't clip beneath the ground
    const floorY = this.getSurfaceY3(this.freePos.x, -this.freePos.z, this.camState.altScale) + 1.0;
    if (this.freePos.y < floorY) {
      this.freePos.y = floorY;
    }
    this.syncCameraTransform();
    return true;
  }

  public setPreset(preset: Camera3DPreset, bounds: MapBounds): void {
    if (this.cameraMode !== 'orbit') {
      this.cameraMode = 'orbit';
    }
    if (!this.hasAutoCentered) {
      this.focusOnBounds(bounds, preset);
      return;
    }

    if (preset === 'top') {
      this.camState.pitch = MAX_PITCH;
    } else if (preset === 'low') {
      this.camState.pitch = 0.28;
    } else {
      this.camState.pitch = DEFAULT_PITCH;
    }

    this.clampDistance(bounds);
    this.syncCameraTransform();
  }

  public getTerrainInfo(): TerrainInfo {
    return {
      hasRelief: this.activeHeightfield.hasRelief,
      reliefSpan: this.activeHeightfield.reliefSpan,
      sampleCount: this.activeHeightfield.sampleCount,
      sourceKind: this.activeHeightfield.sourceKind,
      rawSource: this.activeHeightfield.rawSource,
    };
  }

  public raycastGroundWorld(
    screenX: number,
    screenY: number
  ): { x: number; y: number; z: number } | null {
    if (this.disposed) return null;
    this.ndcCursor.set(
      (screenX / Math.max(1, this.width)) * 2 - 1,
      -(screenY / Math.max(1, this.height)) * 2 + 1
    );
    this.raycaster.setFromCamera(this.ndcCursor, this.camera);

    if (this.activeTerrainMesh && this.reliefEnabled && this.activeHeightfield.hasRelief) {
      const hits = this.raycaster.intersectObject(this.activeTerrainMesh, false);
      if (hits.length > 0) {
        const p = hits[0].point;
        const wx = p.x;
        const wz = -p.z;
        const wy = this.lastGroundBaseY + p.y / Math.max(0.01, this.camState.altScale);
        if (
          Number.isFinite(wx) &&
          Number.isFinite(wz) &&
          Number.isFinite(wy) &&
          Math.abs(wx) < 200000 &&
          Math.abs(wz) < 200000
        ) {
          return { x: wx, y: wy, z: wz };
        }
      }
    }

    if (this.raycaster.ray.intersectPlane(this.groundPlane, this.rayHit)) {
      const wx = this.rayHit.x;
      const wz = -this.rayHit.z;
      if (
        Number.isFinite(wx) &&
        Number.isFinite(wz) &&
        Math.abs(wx) < 200000 &&
        Math.abs(wz) < 200000
      ) {
        return { x: wx, y: this.lastGroundBaseY, z: wz };
      }
    }
    return null;
  }

  public setAltScale(scale: number): void {
    if (!Number.isFinite(scale)) return;
    this.camState.altScale = clamp(scale, 0.25, 10);
  }

  public getAltScale(): number {
    return this.camState.altScale;
  }

  public getCameraState(): Camera3DState {
    return { ...this.camState };
  }

  public zoomBy(factor: number, bounds: MapBounds): void {
    if (!Number.isFinite(factor) || factor <= 0) return;
    if (this.cameraMode === 'free') {
      this.freeSpeed = clamp(this.freeSpeed * factor, 12, 1600);
      return;
    }
    if (this.cameraMode === 'third') {
      this.chaseDist = clamp(this.chaseDist / factor, 5, 160);
      this.syncCameraTransform();
      return;
    }
    if (this.cameraMode === 'first' || this.cameraMode === 'player') {
      return;
    }
    this.camState.distance /= factor;
    this.clampDistance(bounds);
    this.syncCameraTransform();
  }

  public orbitBy(deltaScreenX: number, deltaScreenY: number): void {
    if (this.cameraMode === 'player') {
      return;
    }
    if (this.cameraMode === 'free') {
      this.freeYaw -= deltaScreenX * 0.0046;
      this.freePitch = clamp(this.freePitch - deltaScreenY * 0.0046, -1.5, 1.5);
      this.syncCameraTransform();
      return;
    }
    if (this.cameraMode === 'third') {
      this.chaseYawOffset -= deltaScreenX * 0.0056;
      this.chasePitch = clamp(this.chasePitch + deltaScreenY * 0.0048, -0.18, 1.48);
      this.syncCameraTransform();
      return;
    }
    if (this.cameraMode === 'first') {
      this.fpYawOffset = clamp(this.fpYawOffset - deltaScreenX * 0.0045, -Math.PI, Math.PI);
      this.fpPitchOffset = clamp(this.fpPitchOffset - deltaScreenY * 0.0045, -0.65, 0.85);
      this.syncCameraTransform();
      return;
    }
    this.camState.yaw -= deltaScreenX * 0.0062;
    this.camState.pitch = clamp(this.camState.pitch + deltaScreenY * 0.0052, MIN_PITCH, MAX_PITCH);
    this.syncCameraTransform();
  }

  public panBy(deltaScreenX: number, deltaScreenY: number, panBounds: MapBounds): void {
    if (this.cameraMode === 'free') {
      // RMB drag in free camera strafes/elevates smoothly
      const step = Math.max(0.15, this.freeSpeed * 0.003);
      this.freePos.x -= deltaScreenX * Math.cos(this.freeYaw) * step;
      this.freePos.z += deltaScreenX * Math.sin(this.freeYaw) * step;
      this.freePos.y += deltaScreenY * step;
      const floorY = this.getSurfaceY3(this.freePos.x, -this.freePos.z, this.camState.altScale) + 1.0;
      if (this.freePos.y < floorY) this.freePos.y = floorY;
      this.syncCameraTransform();
      return;
    }
    if (this.cameraMode === 'third' || this.cameraMode === 'first' || this.cameraMode === 'player') {
      this.orbitBy(deltaScreenX, deltaScreenY);
      return;
    }
    const pb = sanitizeBounds(panBounds);
    const ab = sanitizeBounds(this.worldAirBounds);
    const minX = Math.min(pb.map_min[0], ab.map_min[0]);
    const maxX = Math.max(pb.map_max[0], ab.map_max[0]);
    const minZ = Math.min(pb.map_min[1], ab.map_min[1]);
    const maxZ = Math.max(pb.map_max[1], ab.map_max[1]);

    const panSpan = Math.max(100, pb.map_max[0] - pb.map_min[0], pb.map_max[1] - pb.map_min[1]);
    const airSpan = Math.max(100, ab.map_max[0] - ab.map_min[0], ab.map_max[1] - ab.map_min[1]);
    const pad = Math.max(panSpan, airSpan) * 0.65;
    const worldPerPx = this.camState.distance * this.pixelToWorldFactor;

    const sinY = Math.sin(this.camState.yaw);
    const cosY = Math.cos(this.camState.yaw);

    // Camera right vector mapped to Dagor XZ: (cos(yaw), +sin(yaw))
    const rightX = cosY;
    const rightZ = sinY;
    // Camera forward vector mapped to Dagor XZ: (-sin(yaw), +cos(yaw))
    const fwdX = -sinY;
    const fwdZ = cosY;

    const vScale = 1 / Math.max(0.25, Math.sin(this.camState.pitch));
    const dxWorld = (-deltaScreenX * rightX + deltaScreenY * vScale * fwdX) * worldPerPx;
    const dzWorld = (-deltaScreenX * rightZ + deltaScreenY * vScale * fwdZ) * worldPerPx;

    this.camState.targetX = clamp(this.camState.targetX + dxWorld, minX - pad, maxX + pad);
    this.camState.targetZ = clamp(this.camState.targetZ + dzWorld, minZ - pad, maxZ + pad);
    this.syncCameraTransform();
  }

  private clampDistance(focusBounds: MapBounds): void {
    const fb = sanitizeBounds(focusBounds);
    const tb = sanitizeBounds(this.worldTankBounds);
    const ab = sanitizeBounds(this.worldAirBounds);
    const focusSpan = Math.max(fb.map_max[0] - fb.map_min[0], fb.map_max[1] - fb.map_min[1]);
    const tankSpan = Math.max(tb.map_max[0] - tb.map_min[0], tb.map_max[1] - tb.map_min[1]);
    const airSpan = Math.max(ab.map_max[0] - ab.map_min[0], ab.map_max[1] - ab.map_min[1], focusSpan);

    // Allow zooming right up to 1:1 vehicles (8 m)
    const minDist = 8;
    const maxDist = Math.max(45000, airSpan * 3.5);
    this.camState.distance = clamp(this.camState.distance, minDist, maxDist);

    const near =
      this.cameraMode === 'first' || this.cameraMode === 'player'
        ? 0.25
        : this.cameraMode === 'third' || this.cameraMode === 'free'
          ? 0.35
          : clamp(this.camState.distance * 0.003, 0.35, 3.0);
    const far = Math.max(80000, airSpan * 12, this.camState.distance * 6, tankSpan * 12);

    let wantFov = FOV_DEG;
    if (this.cameraMode === 'player') {
      const z = this.activeFollowedPose?.playerCam?.zoom ?? 1.19;
      const asp = Math.max(0.5, this.camera.aspect);
      wantFov = clamp((2 * Math.atan(1 / (Math.max(0.75, z) * asp)) * 180) / Math.PI, 4.2, 74);
    }

    if (
      Math.abs(this.camera.near - near) > 0.05 ||
      Math.abs(this.camera.far - far) > 100 ||
      Math.abs(this.camera.fov - wantFov) > 0.15
    ) {
      this.camera.near = near;
      this.camera.far = far;
      this.camera.fov = wantFov;
      this.camera.updateProjectionMatrix();
    }
  }

  private resolveFollowedVehiclePose(
    state: Render3DState,
    groundBaseY: number,
    altScale: number
  ): FollowedVehiclePose | null {
    if (state.mode !== 'single' || !state.battle) return null;
    const battle = state.battle;
    const wantedUid =
      state.followPlayerUid ||
      state.singleFilters.targetPlayerUid ||
      battle.players.find((p) => (battle.tracks[p.uid]?.length ?? 0) > 0)?.uid ||
      '';
    if (!wantedUid) return null;

    const player =
      battle.players.find((p) => p.uid === wantedUid) ||
      battle.players.find((p) => (battle.tracks[p.uid]?.length ?? 0) > 0);
    if (!player) return null;

    const pts = battle.tracks[player.uid];
    if (!pts || pts.length === 0) return null;

    const sampled = sampleTrackAtTime(pts, state.currentTime) ?? {
      x: pts[0].x,
      y: pts[0].y,
      z: pts[0].z,
      hullYaw: pts[0].hull_yaw ?? 0,
      hullPitch: pts[0].hull_pitch ?? null,
      hullRoll: pts[0].hull_roll ?? null,
      lookYaw: pts[0].look_yaw ?? null,
      alive: pts[0].alive,
      vehicleIdx: pts[0].v,
      vehicleClass: pts[0].vc,
      lastIndex: 0,
    };

    if (!isPointFiniteAndInWorld(sampled.x, sampled.y, sampled.z)) return null;

    const vcRaw =
      sampled.vehicleClass ||
      player.vehicle_classes?.[sampled.vehicleIdx] ||
      player.vehicle_class;
    const vc = normalizeVehicleClass(vcRaw);
    const isAir = isAirVehicleClass(vc);
    const sy3 = this.getEntityY3(sampled.x, sampled.y, sampled.z, groundBaseY, altScale, isAir);
    const hasRealAttitude = sampled.hullPitch != null && sampled.hullRoll != null;
    let pitchRad = hasRealAttitude ? sampled.hullPitch! : 0;
    let rollRad = hasRealAttitude ? sampled.hullRoll! : 0;
    if (!hasRealAttitude && isAir && sampled.alive && pts.length >= 2) {
      const idx1 = Math.min(pts.length - 1, Math.max(0, sampled.lastIndex));
      const idx0 = Math.max(0, idx1 - 1);
      const p0 = pts[idx0];
      const p1 = pts[idx1];
      const dHoriz = Math.hypot(p1.x - p0.x, p1.z - p0.z);
      if (dHoriz > 1 && Number.isFinite(p0.y) && Number.isFinite(p1.y)) {
        pitchRad = clamp(Math.atan2((p1.y - p0.y) * Math.min(altScale, 2.2), dHoriz), -0.62, 0.62);
      }
      if (p0.hull_yaw != null && p1.hull_yaw != null && p1.t - p0.t > 0.05) {
        let dYaw = p1.hull_yaw - p0.hull_yaw;
        while (dYaw > Math.PI) dYaw -= Math.PI * 2;
        while (dYaw < -Math.PI) dYaw += Math.PI * 2;
        rollRad = clamp((dYaw / Math.max(0.15, p1.t - p0.t)) * 0.55, -0.58, 0.58);
      }
    }

    const vehId = player.vehicles?.[sampled.vehicleIdx] || player.vehicles?.[0] || '';
    const metrics = this.modelPool.getVehicleMetrics(vc, vehId);
    const hullYaw = sampled.hullYaw ?? sampled.lookYaw ?? 0;
    const lookYaw = sampled.lookYaw ?? hullYaw;
    const camTrack = battle.cameras?.[player.uid];
    const playerCam = camTrack && camTrack.length > 0 ? sampleCameraAtTime(camTrack, state.currentTime) : null;

    return {
      uid: player.uid,
      name: player.name,
      vehName: vehId ? formatVehicleName(vehId) : getVehicleClassLabelRu(vc),
      vc,
      isAir,
      alive: sampled.alive,
      x3: sampled.x,
      y3: sy3,
      z3: -sampled.z,
      hullYaw,
      lookYaw,
      pitchRad,
      rollRad,
      hasRealAttitude,
      baseLength: metrics.baseLength,
      baseHeight: metrics.baseHeight,
      altMeters: Number.isFinite(sampled.y)
        ? Math.max(0, sampled.y - (isAir ? this.activeWorldDatumY : groundBaseY))
        : 0,
      playerCam,
    };
  }

  private syncCameraTransform(): void {
    const mode = this.cameraMode;
    const pose = this.activeFollowedPose;

    if (mode === 'free') {
      this.camWorldX = this.freePos.x;
      this.camWorldY = this.freePos.y;
      this.camWorldZ = this.freePos.z;
      this.camera.position.copy(this.freePos);
      this.scratchCamEuler.set(this.freePitch, this.freeYaw, 0, 'YXZ');
      this.camera.quaternion.setFromEuler(this.scratchCamEuler);
      this.camState.yaw = this.freeYaw;
      this.camera.updateMatrixWorld();
    } else if (mode === 'third' && pose) {
      const dist = clamp(this.chaseDist, 5, 160);
      const pivotY = pose.y3 + (pose.isAir ? pose.baseHeight * 0.65 : pose.baseHeight * 0.85);
      const viewYaw = -pose.lookYaw + this.chaseYawOffset;
      const horiz = dist * Math.cos(this.chasePitch);
      const camX = pose.x3 + horiz * Math.sin(viewYaw);
      const camZ = pose.z3 + horiz * Math.cos(viewYaw);
      let camY = pivotY + dist * Math.sin(this.chasePitch);
      const floorY = this.getSurfaceY3(camX, -camZ, this.camState.altScale) + 1.1;
      if (camY < floorY) camY = floorY;

      this.camWorldX = camX;
      this.camWorldY = camY;
      this.camWorldZ = camZ;
      this.camState.yaw = viewYaw;
      this.camera.position.set(camX, camY, camZ);
      this.camera.lookAt(pose.x3, pivotY, pose.z3);
      this.camera.updateMatrixWorld();
    } else if (mode === 'first' && pose) {
      // Build exact vehicle hull orientation quaternion matching VehicleModelPool
      if (pose.hasRealAttitude || pose.isAir || pose.vc === 'ship') {
        this.scratchCamEuler.set(pose.pitchRad, -pose.hullYaw, -pose.rollRad, 'YXZ');
        this.scratchCamQuat.setFromEuler(this.scratchCamEuler);
      } else if (this.reliefEnabled && this.activeHeightfield.hasRelief) {
        const tn = this.activeHeightfield.sampleNormal(
          pose.x3,
          -pose.z3,
          this.camState.altScale,
          this.scratchNormal
        );
        this.scratchCamQuat.setFromUnitVectors(this.scratchCamUp, tn);
        this.scratchCamEuler.set(0, -pose.hullYaw, 0, 'YXZ');
        this.scratchCamQuat2.setFromEuler(this.scratchCamEuler);
        this.scratchCamQuat.multiply(this.scratchCamQuat2);
      } else {
        this.scratchCamEuler.set(0, -pose.hullYaw, 0, 'YXZ');
        this.scratchCamQuat.setFromEuler(this.scratchCamEuler);
      }

      // Commander cupola / cockpit eye offset in local vehicle space (-Z = forward, +Y = up)
      if (pose.isAir) {
        this.scratchCamVec.set(0, pose.baseHeight * 0.72, -pose.baseLength * 0.14);
      } else {
        this.scratchCamVec.set(0, pose.baseHeight + 0.62, -0.35);
      }
      this.scratchCamVec.applyQuaternion(this.scratchCamQuat);
      this.camWorldX = pose.x3 + this.scratchCamVec.x;
      this.camWorldY = pose.y3 + this.scratchCamVec.y;
      this.camWorldZ = pose.z3 + this.scratchCamVec.z;

      // Rotate view along turret lookYaw + user's commander free-look while inheriting real hull pitch & roll!
      const turretRelYaw = !pose.isAir ? -(pose.lookYaw - pose.hullYaw) : 0;
      this.scratchCamEuler.set(this.fpPitchOffset, turretRelYaw + this.fpYawOffset, 0, 'YXZ');
      this.scratchCamQuat2.setFromEuler(this.scratchCamEuler);
      this.scratchCamQuat.multiply(this.scratchCamQuat2);

      this.camera.position.set(this.camWorldX, this.camWorldY, this.camWorldZ);
      this.camera.quaternion.copy(this.scratchCamQuat);
      this.scratchCamVec2.set(0, 0, -1).applyQuaternion(this.scratchCamQuat);
      this.camState.yaw = Math.atan2(-this.scratchCamVec2.x, -this.scratchCamVec2.z);
      this.camera.updateMatrixWorld();
    } else if (mode === 'player' && pose) {
      const pc = pose.playerCam;
      const isOptic = Boolean(pc && pc.mode >= 1);
      const lookYaw = pc ? pc.lookYaw : pose.lookYaw;
      const lookPitch = pc ? clamp(pc.lookPitch, -1.48, 1.48) : -0.12;

      let camX = pose.x3;
      let camY = pose.y3 + pose.baseHeight + 0.5;
      let camZ = pose.z3;

      const hasOff = Boolean(pc && pc.offX * pc.offX + pc.offY * pc.offY + pc.offZ * pc.offZ > 0.04);
      if (pc && hasOff) {
        if (isOptic) {
          camX = pose.x3 + pc.offX;
          camY = pose.y3 + Math.max(pose.baseHeight * 0.72, pc.offY + 0.75);
          camZ = pose.z3 - pc.offZ;
        } else {
          camX = pose.x3 + pc.offX;
          camY = pose.y3 + pc.offY + 0.85;
          camZ = pose.z3 - pc.offZ;
        }
      } else if (!isOptic) {
        const d = pose.isAir ? 22 : 11;
        camX = pose.x3 - Math.sin(lookYaw) * d;
        camY = pose.y3 + (pose.isAir ? 5.5 : 3.8);
        camZ = pose.z3 + Math.cos(lookYaw) * d;
      }

      if (!isOptic) {
        const floorY = this.getSurfaceY3(camX, -camZ, this.camState.altScale) + 0.9;
        if (camY < floorY) camY = floorY;
      }

      this.camWorldX = camX;
      this.camWorldY = camY;
      this.camWorldZ = camZ;
      this.camera.position.set(camX, camY, camZ);
      this.scratchCamEuler.set(lookPitch, -lookYaw, 0, 'YXZ');
      this.camera.quaternion.setFromEuler(this.scratchCamEuler);
      this.camState.yaw = -lookYaw;
      this.camera.updateMatrixWorld();
    } else {
      const { yaw, pitch, distance, targetX, targetZ } = this.camState;
      const horiz = distance * Math.cos(pitch);
      const cy = distance * Math.sin(pitch);
      const tx3 = targetX;
      const tz3 = -targetZ;

      this.camWorldX = tx3 + horiz * Math.sin(yaw);
      this.camWorldY = cy;
      this.camWorldZ = tz3 + horiz * Math.cos(yaw);

      this.camera.position.set(this.camWorldX, this.camWorldY, this.camWorldZ);
      this.camera.lookAt(tx3, 0, tz3);
      this.camera.updateMatrixWorld();
    }

    // Keep sky dome centered on camera so horizon never clips
    this.skyDome.position.set(this.camWorldX, 0, this.camWorldZ);
    const skyScale = Math.max(1, (this.camera.far * 0.72) / 120000);
    this.skyDome.scale.setScalar(skyScale);
    // Keep subtle tactical fog scaled to map size so zoomed-out maps stay crisp
    const airSpan = Math.max(
      4000,
      this.worldAirBounds.map_max[0] - this.worldAirBounds.map_min[0],
      this.worldAirBounds.map_max[1] - this.worldAirBounds.map_min[1]
    );
    const effectiveDist =
      mode === 'first' ? 120 : mode === 'third' ? this.chaseDist * 8 : mode === 'free' ? 400 : this.camState.distance;
    this.fog.density = clamp(0.45 / Math.max(airSpan * 2.5, effectiveDist * 2.2), 0.000003, 0.000045);
  }

  private getSurfaceY3(x: number, z: number, altScale: number): number {
    if (this.reliefEnabled && this.activeHeightfield.hasRelief) {
      return this.activeHeightfield.sampleY3(x, z, altScale);
    }
    return 0;
  }

  private getEntityY3(
    x: number,
    yDagor: number | undefined,
    z: number,
    groundBaseY: number,
    altScale: number,
    isAir: boolean
  ): number {
    const surfaceY3 = this.getSurfaceY3(x, z, altScale);
    if (!isAir && this.reliefEnabled && this.activeHeightfield.hasRelief) {
      // On exact game HM2 terrain with verified vertical calibration (MAD < 2.2m), preserve
      // genuine airborne jumps, cliff falls, and bridge crossings using the calibrated replay-to-HM2 offset!
      if (
        this.activeHeightfield.rawSource === 'hm2_game' &&
        this.activeTerrainReplayReliable &&
        yDagor != null &&
        Number.isFinite(yDagor)
      ) {
        const hmAbsY = this.activeHeightfield.sampleHeight(x, z) + this.activeTerrainDatumY;
        const yInHmFrame = yDagor + this.activeTerrainReplayOffsetY;
        const airGap = yInHmFrame - hmAbsY;
        if (airGap > 1.3 && airGap < 120) {
          return surfaceY3 + airGap * altScale;
        }
      }
      return surfaceY3;
    }
    const rawY3 = isAir
      ? this.toWorldY3(yDagor, this.activeWorldDatumY, altScale)
      : toY3(yDagor, groundBaseY, altScale);
    return isAir ? Math.max(rawY3, surfaceY3 + 3.0) : Math.max(rawY3, surfaceY3);
  }

  private toWorldY3(yDagor: number | undefined, worldDatumY: number, altScale: number): number {
    if (yDagor === undefined || !Number.isFinite(yDagor)) return 0;
    const alt = clamp(yDagor - worldDatumY, -600, 25000);
    if (this.reliefEnabled && this.activeHeightfield.hasRelief) {
      return Math.max(this.activeHeightfield.minHeight - 2, alt) * altScale;
    }
    return Math.max(0, alt) * altScale;
  }

  /**
   * Resolves the vertical datum Y for true Dagor world-space telemetry (projectiles & aircraft).
   * On maps where GMSync ground vehicle tracks carry a constant vertical offset relative to the
   * world coordinate frame (e.g. avg_northern_india +921m, avg_japan -1493m, avg_africa_desert -100m,
   * avg_iberian_castle +25m, avg_greece +20m), groundBaseY is shifted while projectiles and hm2_game
   * remain in true Dagor world Y. On coarse landmesh maps where the heightmap itself is shifted
   * (e.g. avg_sweden, avg_tunisia_desert, avg_lazzaro_italy_new_city), ground projectiles match
   * owner.y directly, so groundBaseY must be kept.
   */
  private resolveWorldDatumY(state: Render3DState, groundBaseY: number): number {
    if (this.activeHeightfield.rawSource === 'hm2_game') {
      return this.activeTerrainDatumY;
    }

    const sourceObj: object | null =
      state.mode === 'single' ? state.battle : state.mode === 'overlay' ? state.overlay : null;
    if (!sourceObj) return groundBaseY;

    const cacheKey = `${this.activeHeightfield.rawSource}:${Math.round(groundBaseY * 10)}:${Math.round(this.activeTerrainDatumY * 10)}:${Math.round(this.activeTerrainReplayOffsetY * 10)}`;
    const cached = this.worldDatumCache.get(sourceObj);
    if (cached && cached.key === cacheKey) {
      return cached.datumY;
    }

    const findNearestOwnerY = (pts: TrackPoint[], t: number): TrackPoint | null => {
      const n = pts.length;
      if (n === 0) return null;
      let lo = 0;
      let hi = n - 1;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (pts[mid].t <= t) lo = mid;
        else hi = mid;
      }
      const a = pts[lo];
      const b = pts[hi];
      const best = Math.abs(a.t - t) <= Math.abs(b.t - t) ? a : b;
      return Math.abs(best.t - t) <= 2.0 ? best : null;
    };

    // Estimate (p0.y - owner.y - turretHeight) for ground-launched projectiles.
    const diffs: number[] = [];
    const expectedTurretOffset = 2.6;
    if (state.mode === 'single' && state.battle && state.battle.projectiles) {
      const playerByUid = new Map<string, PlayerSummary>();
      for (const p of state.battle.players) playerByUid.set(p.uid, p);
      for (const proj of state.battle.projectiles) {
        if (diffs.length >= 40) break;
        if (!proj.owner_uid || !proj.points || proj.points.length === 0) continue;
        const pts = state.battle.tracks[proj.owner_uid];
        if (!pts || pts.length === 0) continue;
        const p0 = proj.points[0];
        const owner = findNearestOwnerY(pts, p0.t);
        if (!owner || !Number.isFinite(owner.y) || !Number.isFinite(p0.y)) continue;
        const player = playerByUid.get(proj.owner_uid);
        const vcRaw = owner.vc || player?.vehicle_classes?.[owner.v] || player?.vehicle_class;
        if (vcRaw && isAirVehicleClass(normalizeVehicleClass(vcRaw))) continue;
        diffs.push(p0.y - owner.y - expectedTurretOffset);
      }
    } else if (state.mode === 'overlay' && state.overlay && state.overlay.projectiles) {
      const tracksByKey = new Map<string, { pts: TrackPoint[]; classes?: (VehicleClass | string)[] }>();
      for (const tr of state.overlay.player_tracks ?? []) {
        if (tr.player_uid && tr.points && tr.points.length > 0) {
          tracksByKey.set(`${tr.session_id}:${tr.player_uid}`, {
            pts: tr.points,
            classes: tr.vehicle_classes,
          });
        }
      }
      for (const proj of state.overlay.projectiles) {
        if (diffs.length >= 40) break;
        if (!proj.owner_uid || !proj.points || proj.points.length === 0) continue;
        const tr = tracksByKey.get(`${proj.session_id}:${proj.owner_uid}`);
        if (!tr) continue;
        const p0 = proj.points[0];
        const owner = findNearestOwnerY(tr.pts, p0.t);
        if (!owner || !Number.isFinite(owner.y) || !Number.isFinite(p0.y)) continue;
        const vcRaw = owner.vc || tr.classes?.[owner.v];
        if (vcRaw && isAirVehicleClass(normalizeVehicleClass(vcRaw))) continue;
        diffs.push(p0.y - owner.y - expectedTurretOffset);
      }
    }

    let datumY = groundBaseY;
    if (diffs.length > 0) {
      const medProjOffset = computeMedian(diffs);
      if (
        Math.abs(medProjOffset) > 1.5 &&
        Math.abs(medProjOffset - this.activeTerrainReplayOffsetY) < Math.abs(medProjOffset)
      ) {
        datumY = this.activeTerrainDatumY;
      }
    } else if (
      this.activeHeightfield.sourceKind === 'map' &&
      Math.abs(this.activeTerrainReplayOffsetY) > 100
    ) {
      // e.g. avg_northern_india with only air-launched ordnance present
      datumY = this.activeTerrainDatumY;
    }

    this.worldDatumCache.set(sourceObj, { key: cacheKey, datumY });
    return datumY;
  }

  private getOrBuildHeightfield(
    state: Render3DState,
    tankBounds: MapBounds,
    groundBaseY: number
  ): TerrainHeightfield {
    // Priority 1: Real pre-baked War Thunder heightmap synced from WT-MAP-ANALYZE
    if (state.mapHeightmap && state.mapHeightmap.heights_u16_b64) {
      const sourceId =
        state.mode === 'single' && state.battle
          ? `s:${state.battle.session_id}`
          : state.mode === 'overlay' && state.overlay
            ? `o:${state.overlay.level_id}:${state.overlay.battle_count}`
            : 'none';
      const cacheKey = `hm:${state.mapHeightmap.level_id}:${sourceId}:${Math.round(groundBaseY * 10)}`;
      const cached = this.terrainCache.get(state.mapHeightmap);
      if (cached && cached.key === cacheKey) {
        this.activeTerrainDatumY = cached.datumY;
        this.activeTerrainReplayOffsetY = cached.replayOffsetY;
        this.activeTerrainReplayReliable = cached.reliable;
        return cached.hf;
      }
      const hfRaw = heightfieldFromMapData(state.mapHeightmap, groundBaseY);
      if (hfRaw) {
        // Auto-align vertical datum when replay Y uses a different zero point than the map heightmap
        // (e.g., avg_northern_india: heightmap 875..1500m vs replay -1..100m).
        const deltas: number[] = [];
        const collectDeltas = (
          pts: TrackPoint[],
          classes: (VehicleClass | string)[] | undefined
        ) => {
          const stride = Math.max(1, Math.floor(pts.length / 80));
          for (let i = 0; i < pts.length && deltas.length < 600; i += stride) {
            const pt = pts[i];
            if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y) || !Number.isFinite(pt.z)) continue;
            const vcRaw = pt.vc || classes?.[pt.v];
            if (vcRaw && isAirVehicleClass(normalizeVehicleClass(vcRaw))) continue;
            if (
              pt.x < hfRaw.minX ||
              pt.x > hfRaw.maxX ||
              pt.z < hfRaw.minZ ||
              pt.z > hfRaw.maxZ
            ) {
              continue;
            }
            const hmRel = hfRaw.sampleHeight(pt.x, pt.z);
            const ptRel = pt.y - groundBaseY;
            deltas.push(hmRel - ptRel);
          }
        };
        if (state.mode === 'single' && state.battle) {
          for (const p of state.battle.players) {
            const pts = state.battle.tracks[p.uid];
            if (pts && pts.length > 0) collectDeltas(pts, p.vehicle_classes);
          }
        } else if (state.mode === 'overlay' && state.overlay) {
          for (const tr of state.overlay.player_tracks ?? []) {
            if (tr.points && tr.points.length > 0) collectDeltas(tr.points, tr.vehicle_classes);
          }
        }
        const medianDelta = computeMedian(deltas);
        const absDevs = deltas.map((d) => Math.abs(d - medianDelta));
        const mad = computeMedian(absDevs);
        const replayOffsetY = deltas.length >= 12 ? medianDelta : 0;
        const reliable = deltas.length >= 12 && mad < 2.2;
        const datumY =
          deltas.length >= 12 && Math.abs(medianDelta) > 10
            ? groundBaseY + medianDelta
            : groundBaseY;
        const alignedHf =
          datumY !== groundBaseY
            ? heightfieldFromMapData(state.mapHeightmap, datumY) ?? hfRaw
            : hfRaw;
        this.activeTerrainDatumY = datumY;
        this.activeTerrainReplayOffsetY = replayOffsetY;
        this.activeTerrainReplayReliable = reliable;
        this.terrainCache.set(state.mapHeightmap, {
          key: cacheKey,
          hf: alignedHf,
          datumY,
          replayOffsetY,
          reliable,
        });
        return alignedHf;
      }
    }

    // Priority 2: Honest terrain reconstructed strictly from recorded ground telemetry
    const sourceObj: object | null =
      state.mode === 'single' ? state.battle : state.mode === 'overlay' ? state.overlay : null;
    const tbKey = `${tankBounds.map_min.join(',')}:${tankBounds.map_max.join(',')}`;

    if (!sourceObj) {
      this.activeTerrainDatumY = groundBaseY;
      this.activeTerrainReplayOffsetY = 0;
      this.activeTerrainReplayReliable = false;
      return createFlatTerrain(tankBounds);
    }
    const cached = this.terrainCache.get(sourceObj);
    if (cached && cached.key === tbKey) {
      this.activeTerrainDatumY = cached.datumY;
      this.activeTerrainReplayOffsetY = cached.replayOffsetY;
      this.activeTerrainReplayReliable = cached.reliable;
      return cached.hf;
    }

    const samples: ElevationSample[] = [];
    const pushTrackSamples = (
      pts: TrackPoint[],
      classes: (VehicleClass | string)[] | undefined
    ) => {
      const stride = Math.max(1, Math.floor(pts.length / 260));
      for (let i = 0; i < pts.length; i += stride) {
        const pt = pts[i];
        if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y) || !Number.isFinite(pt.z)) continue;
        const vcRaw = pt.vc || classes?.[pt.v];
        if (vcRaw && isAirVehicleClass(normalizeVehicleClass(vcRaw))) continue;
        samples.push({ x: pt.x, y: pt.y, z: pt.z });
      }
    };

    if (state.mode === 'single' && state.battle) {
      for (const p of state.battle.players) {
        const pts = state.battle.tracks[p.uid];
        if (pts && pts.length > 0) pushTrackSamples(pts, p.vehicle_classes);
      }
      if (state.battle.events) {
        for (const ev of state.battle.events) {
          if (ev.y != null && Number.isFinite(ev.y) && !ev.is_air_weapon) {
            samples.push({ x: ev.x, y: ev.y, z: ev.z });
          }
        }
      }
    } else if (state.mode === 'overlay' && state.overlay) {
      for (const tr of state.overlay.player_tracks ?? []) {
        if (tr.points && tr.points.length > 0) pushTrackSamples(tr.points, tr.vehicle_classes);
      }
    }

    const hf = buildTerrainHeightfield({
      bounds: tankBounds,
      groundBaseY,
      samples,
      gridSize: 64,
    });
    this.activeTerrainDatumY = groundBaseY;
    this.activeTerrainReplayOffsetY = 0;
    this.activeTerrainReplayReliable = false;
    this.terrainCache.set(sourceObj, {
      key: tbKey,
      hf,
      datumY: groundBaseY,
      replayOffsetY: 0,
      reliable: false,
    });
    return hf;
  }

  private getGroundBaseY(state: Render3DState): number {
    if (state.mode === 'single' && state.battle) {
      const cached = this.groundBaseCache.get(state.battle);
      if (cached !== undefined) return cached;
      const tracks: TrackPoint[][] = [];
      const classLists: ((VehicleClass | string)[] | undefined)[] = [];
      for (const p of state.battle.players) {
        const pts = state.battle.tracks[p.uid];
        if (pts && pts.length > 0) {
          tracks.push(pts);
          classLists.push(p.vehicle_classes);
        }
      }
      const base = computeGroundBaseYFromTracks(tracks, classLists);
      this.groundBaseCache.set(state.battle, base);
      return base;
    }

    if (state.mode === 'overlay' && state.overlay) {
      const cached = this.groundBaseCache.get(state.overlay);
      if (cached !== undefined) return cached;
      const tracks: TrackPoint[][] = [];
      const classLists: ((VehicleClass | string)[] | undefined)[] = [];
      for (const tr of state.overlay.player_tracks ?? []) {
        if (tr.points && tr.points.length > 0) {
          tracks.push(tr.points);
          classLists.push(tr.vehicle_classes);
        }
      }
      const base = computeGroundBaseYFromTracks(tracks, classLists);
      this.groundBaseCache.set(state.overlay, base);
      return base;
    }

    return 0;
  }

  private getOrCreateImageTexture(img: HTMLImageElement): THREE.Texture | null {
    if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) return null;
    const existing = this.imageTextureCache.get(img);
    if (existing && existing.w === img.naturalWidth && existing.h === img.naturalHeight) {
      return existing.tex;
    }
    if (existing) {
      existing.tex.dispose();
    }
    const tex = new THREE.Texture(img);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = Math.min(4, this.renderer.capabilities.getMaxAnisotropy());
    tex.needsUpdate = true;
    this.imageTextureCache.set(img, {
      w: img.naturalWidth,
      h: img.naturalHeight,
      tex,
    });
    return tex;
  }

  private rebuildMapPlanes(
    activeBounds: MapBounds,
    tankBounds: MapBounds,
    airBounds: MapBounds,
    tankImg: HTMLImageElement | null,
    airImg: HTMLImageElement | null,
    mapMeta: MapMetaResponse | null | undefined,
    heightfield: TerrainHeightfield,
    altScale: number,
    reliefEnabled: boolean,
    gameScene3D: GameScene3DData | null | undefined,
    useGameScene: boolean
  ): void {
    const aBounds = mapMeta?.air_bounds ? sanitizeBounds(mapMeta.air_bounds) : airBounds;
    const tBounds = mapMeta?.bounds ? sanitizeBounds(mapMeta.bounds) : tankBounds;
    const hasAir = Boolean(airImg && airImg.complete && airImg.naturalWidth > 0);
    const hasTank = Boolean(tankImg && tankImg.complete && tankImg.naturalWidth > 0);
    const useRelief = reliefEnabled && heightfield.hasRelief;
    const withObjects = Boolean(useGameScene && gameScene3D && gameScene3D.instances.length > 0);
    // WTSC buildings share exact Dagor world Y with HM2 game terrain and replay tracks.
    // When a shifted WTMA contour heightmap is active (e.g. +23m on avg_northern_valley or +920m on
    // avg_northern_india), activeTerrainDatumY includes WTMA's shift, so buildings must use lastGroundBaseY.
    const sceneDatumY =
      heightfield.rawSource === 'hm2_game' ? this.activeTerrainDatumY : this.lastGroundBaseY;
    const waterLevel = withObjects ? gameScene3D?.waterLevel ?? null : null;

    const sig = [
      activeBounds.map_min.join(','),
      activeBounds.map_max.join(','),
      tBounds.map_min.join(','),
      tBounds.map_max.join(','),
      aBounds.map_min.join(','),
      aBounds.map_max.join(','),
      hasAir ? `${airImg?.src}:${airImg?.naturalWidth}x${airImg?.naturalHeight}` : 'noair',
      hasTank ? `${tankImg?.src}:${tankImg?.naturalWidth}x${tankImg?.naturalHeight}` : 'notank',
      useRelief
        ? `rel:${heightfield.rawSource}:${altScale.toFixed(2)}:${heightfield.reliefSpan.toFixed(1)}:${heightfield.sampleCount}:${Math.round(this.activeTerrainDatumY)}`
        : 'flat',
      withObjects
        ? `scn:${gameScene3D?.level_id}:${gameScene3D?.instances.length}:${Math.round(sceneDatumY)}:${waterLevel ?? 'nw'}:${altScale.toFixed(2)}`
        : 'noscn',
      this.quality3d,
    ].join('|');

    if (sig === this.mapSignature) return;
    this.mapSignature = sig;

    this.activeTerrainMesh = null;
    while (this.mapGroup.children.length > 0) {
      const child = this.mapGroup.children[0];
      this.mapGroup.remove(child);
      disposeObjectSubtree(child);
    }

    const tankSpan = Math.max(
      100,
      tBounds.map_max[0] - tBounds.map_min[0],
      tBounds.map_max[1] - tBounds.map_min[1]
    );
    const minTerrainY3 = useRelief ? Math.min(0, heightfield.minHeight * altScale) : 0;
    const skirtBottomY = Math.min(-Math.max(18, tankSpan * 0.014), minTerrainY3 - Math.max(16, tankSpan * 0.01));
    const airMapY = skirtBottomY - 1.2;

    let drewAny = false;
    if (hasAir && airImg) {
      const tex = this.getOrCreateImageTexture(airImg);
      if (tex) {
        const spanX = aBounds.map_max[0] - aBounds.map_min[0];
        const spanZ = aBounds.map_max[1] - aBounds.map_min[1];
        const cx = (aBounds.map_min[0] + aBounds.map_max[0]) * 0.5;
        const cz = (aBounds.map_min[1] + aBounds.map_max[1]) * 0.5;
        const geom = new THREE.PlaneGeometry(spanX, spanZ);
        const mat = new THREE.MeshStandardMaterial({
          map: tex,
          color: 0xd0dae8,
          roughness: 0.96,
          metalness: 0.02,
          side: THREE.DoubleSide,
        });
        const mesh = new THREE.Mesh(geom, mat);
        mesh.rotation.x = -Math.PI / 2;
        mesh.position.set(cx, hasTank ? airMapY : Y_AIR_MAP, -cz);
        mesh.renderOrder = 0;
        this.mapGroup.add(mesh);
        drewAny = true;
      }
    }

    if (hasTank && tankImg) {
      const tex = this.getOrCreateImageTexture(tankImg);
      if (tex) {
        const { group, terrainMesh } = buildTankTerrainSlab({
          bounds: tBounds,
          texture: tex,
          heightfield,
          altScale,
          reliefEnabled,
          skirtBottomY,
          quality: this.quality3d,
          waterLevel,
          waterDatumY: sceneDatumY,
        });
        this.mapGroup.add(group);
        this.activeTerrainMesh = terrainMesh;
        drewAny = true;
      }
    }

    if (!drewAny) {
      const { group, terrainMesh } = buildTankTerrainSlab({
        bounds: activeBounds,
        texture: null,
        heightfield,
        altScale,
        reliefEnabled,
        skirtBottomY,
        quality: this.quality3d,
        waterLevel,
        waterDatumY: sceneDatumY,
      });
      this.mapGroup.add(group);
      this.activeTerrainMesh = terrainMesh;
    }

    // Real placed 3D War Thunder buildings, houses, bridges, walls, rocks, and trees
    if (withObjects && gameScene3D) {
      const objectsGroup = buildGameSceneObjectsGroup({
        sceneData: gameScene3D,
        datumY: sceneDatumY,
        altScale,
        quality: this.quality3d,
      });
      this.mapGroup.add(objectsGroup);
    }
  }

  private updateHeatmapPlane(state: Render3DState): void {
    const show =
      state.mode === 'overlay' &&
      state.overlay != null &&
      state.overlayFilters.heatmapLayer !== 'off' &&
      state.overlayFilters.heatmapOpacity > 0.01 &&
      state.overlay.heatmap != null;

    if (!show || !state.overlay) {
      this.heatmapGroup.visible = false;
      return;
    }

    const canvas = getOrBuildHeatmapCanvas(
      state.overlay.heatmap,
      state.overlayFilters.heatmapLayer,
      state.heatmapCache
    );
    if (!canvas) {
      this.heatmapGroup.visible = false;
      return;
    }

    const hmBounds = sanitizeBounds(state.overlay.heatmap.bounds);
    const boundsKey = `${hmBounds.map_min.join(',')}|${hmBounds.map_max.join(',')}`;
    const useRelief = this.reliefEnabled && this.activeHeightfield.hasRelief;
    const reliefSig = useRelief
      ? `rel:${this.camState.altScale.toFixed(2)}:${this.activeHeightfield.reliefSpan.toFixed(1)}`
      : 'flat';

    if (canvas !== this.heatmapCanvasRef || !this.heatmapTexture) {
      if (this.heatmapTexture) this.heatmapTexture.dispose();
      this.heatmapTexture = new THREE.CanvasTexture(canvas);
      this.heatmapTexture.colorSpace = THREE.SRGBColorSpace;
      this.heatmapTexture.needsUpdate = true;
      this.heatmapCanvasRef = canvas;
      if (this.heatmapMesh) {
        (this.heatmapMesh.material as THREE.MeshBasicMaterial).map = this.heatmapTexture;
        (this.heatmapMesh.material as THREE.MeshBasicMaterial).needsUpdate = true;
      }
    }

    if (!this.heatmapMesh || this.heatmapBoundsKey !== boundsKey || this.heatmapReliefSig !== reliefSig) {
      if (this.heatmapMesh) {
        this.heatmapGroup.remove(this.heatmapMesh);
        disposeObjectSubtree(this.heatmapMesh);
        this.heatmapMesh = null;
      }
      const spanX = hmBounds.map_max[0] - hmBounds.map_min[0];
      const spanZ = hmBounds.map_max[1] - hmBounds.map_min[1];
      const cx = (hmBounds.map_min[0] + hmBounds.map_max[0]) * 0.5;
      const cz = (hmBounds.map_min[1] + hmBounds.map_max[1]) * 0.5;
      const segs = useRelief ? 48 : 1;
      const geom = new THREE.PlaneGeometry(spanX, spanZ, segs, segs);
      if (useRelief) {
        const pos = geom.attributes.position as THREE.BufferAttribute;
        for (let i = 0; i < pos.count; i++) {
          const worldX = cx + pos.getX(i);
          const worldZ = cz + pos.getY(i);
          pos.setZ(i, this.activeHeightfield.sampleY3(worldX, worldZ, this.camState.altScale) + 0.8);
        }
        pos.needsUpdate = true;
      }
      const mat = new THREE.MeshBasicMaterial({
        map: this.heatmapTexture,
        transparent: true,
        opacity: state.overlayFilters.heatmapOpacity,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      this.heatmapMesh = new THREE.Mesh(geom, mat);
      this.heatmapMesh.rotation.x = -Math.PI / 2;
      this.heatmapMesh.position.set(cx, useRelief ? 0 : Y_HEATMAP, -cz);
      this.heatmapMesh.renderOrder = 3;
      this.heatmapGroup.add(this.heatmapMesh);
      this.heatmapBoundsKey = boundsKey;
      this.heatmapReliefSig = reliefSig;
    } else {
      (this.heatmapMesh.material as THREE.MeshBasicMaterial).opacity =
        state.overlayFilters.heatmapOpacity;
    }

    this.heatmapGroup.visible = true;
  }

  private rebuildInfrastructure(params: {
    tankBounds: MapBounds;
    battleAreas: number[][][] | undefined;
    excludeAreas: number[][][] | undefined;
    zones: MapZone[] | undefined;
    zoneOwnership: Map<string, number> | null;
    airfields: Airfield[] | undefined;
    helipads: Helipad[] | undefined;
    showZones: boolean;
    showBarriers: boolean;
    showAirBases: boolean;
    altScale: number;
  }): void {
    const ownerSig = params.zoneOwnership
      ? Array.from(params.zoneOwnership.entries())
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([k, v]) => `${k}:${v}`)
          .join(',')
      : '';

    const barrierSig = (areas: number[][][] | undefined): string => {
      if (!areas || areas.length === 0) return '';
      return areas
        .map((poly) => {
          const n = poly.length;
          if (n === 0) return '0';
          const p0 = poly[0];
          const pm = poly[n >> 1];
          const p1 = poly[n - 1];
          return `${n}:${Math.round(p0?.[0] ?? 0)},${Math.round(p0?.[1] ?? 0)}:${Math.round(pm?.[0] ?? 0)},${Math.round(pm?.[1] ?? 0)}:${Math.round(p1?.[0] ?? 0)},${Math.round(p1?.[1] ?? 0)}`;
        })
        .join(';');
    };

    const useRelief = this.reliefEnabled && this.activeHeightfield.hasRelief;
    const sig = [
      params.showZones ? 'Z' : '',
      params.showBarriers ? 'B' : '',
      params.showAirBases ? 'A' : '',
      params.altScale.toFixed(2),
      useRelief
        ? `rel:${this.activeHeightfield.rawSource}:${this.activeHeightfield.sampleCount}:${this.activeHeightfield.minHeight.toFixed(1)}:${this.activeHeightfield.maxHeight.toFixed(1)}:${this.activeHeightfield.reliefSpan.toFixed(1)}`
        : 'flat',
      this.models3dEnabled ? 'm3d' : 'm2d',
      this.quality3d,
      params.tankBounds.map_min.join(','),
      params.tankBounds.map_max.join(','),
      params.zones?.map((z) => `${z.id}:${z.kind}:${Math.round(z.x)}:${Math.round(z.z)}:${Math.round(z.radius ?? 0)}:${z.team ?? 0}`).join(';') ?? '',
      ownerSig,
      barrierSig(params.battleAreas),
      barrierSig(params.excludeAreas),
      params.airfields?.map((af) => `${af.id}:${af.team}:${Math.round(af.x)}:${Math.round(af.z)}:${af.yaw.toFixed(2)}:${Math.round(af.length)}`).join(';') ?? '',
      params.helipads?.map((hp) => `${hp.id}:${hp.team}:${Math.round(hp.x)}:${Math.round(hp.z)}`).join(';') ?? '',
    ].join('|');

    if (sig === this.infraSignature) return;
    this.infraSignature = sig;

    while (this.infraGroup.children.length > 0) {
      const child = this.infraGroup.children[0];
      this.infraGroup.remove(child);
      disposeObjectSubtree(child);
    }
    if (this.barrierTexture) {
      this.barrierTexture.dispose();
      this.barrierTexture = null;
    }

    // Mission barriers (battle_areas exterior + exclude_areas interior) draped onto terrain
    if (params.showBarriers) {
      const validBattlePolys: THREE.Vector2[][] = [];
      if (params.battleAreas) {
        for (const poly of params.battleAreas) {
          const pts = sanitizePolygon2D(poly);
          if (pts.length >= 3) validBattlePolys.push(pts);
        }
      }
      const validExcludePolys: THREE.Vector2[][] = [];
      if (params.excludeAreas) {
        for (const poly of params.excludeAreas) {
          const pts = sanitizePolygon2D(poly);
          if (pts.length >= 3) validExcludePolys.push(pts);
        }
      }

      if (validBattlePolys.length > 0 || validExcludePolys.length > 0) {
        const tBounds = sanitizeBounds(params.tankBounds);
        const minX = tBounds.map_min[0];
        const maxZ = tBounds.map_max[1];
        const spanX = Math.max(10, tBounds.map_max[0] - tBounds.map_min[0]);
        const spanZ = Math.max(10, tBounds.map_max[1] - tBounds.map_min[1]);
        const cx = (tBounds.map_min[0] + tBounds.map_max[0]) * 0.5;
        const cz = (tBounds.map_min[1] + tBounds.map_max[1]) * 0.5;
        const hf = this.activeHeightfield;
        const segs = getTankTerrainSegments(hf, this.quality3d, useRelief);
        const cellSize = Math.min(spanX, spanZ) / Math.max(1, segs);
        const tankSpan = Math.max(100, spanX, spanZ);

        // 1) Terrain-draped CanvasTexture fill with diagonal hatch pattern
        const canvasSize = 1024;
        const canvas = document.createElement('canvas');
        canvas.width = canvasSize;
        canvas.height = canvasSize;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          const toPx = (wx: number) => ((wx - minX) / spanX) * canvasSize;
          const toPy = (wz: number) => ((maxZ - wz) / spanZ) * canvasSize;
          const makeHatch = (strokeStyle: string): CanvasPattern | null => {
            const pSize = 16;
            const pCanvas = document.createElement('canvas');
            pCanvas.width = pSize;
            pCanvas.height = pSize;
            const pCtx = pCanvas.getContext('2d');
            if (!pCtx) return null;
            pCtx.strokeStyle = strokeStyle;
            pCtx.lineWidth = 1.25;
            pCtx.beginPath();
            pCtx.moveTo(-pSize, pSize);
            pCtx.lineTo(pSize, -pSize);
            pCtx.moveTo(0, pSize);
            pCtx.lineTo(pSize, 0);
            pCtx.moveTo(0, pSize * 2);
            pCtx.lineTo(pSize * 2, 0);
            pCtx.stroke();
            return ctx.createPattern(pCanvas, 'repeat');
          };

          if (validBattlePolys.length > 0) {
            ctx.beginPath();
            ctx.rect(0, 0, canvasSize, canvasSize);
            for (const pts of validBattlePolys) {
              for (let i = 0; i < pts.length; i++) {
                const px = toPx(pts[i].x);
                const py = toPy(pts[i].y);
                if (i === 0) ctx.moveTo(px, py);
                else ctx.lineTo(px, py);
              }
              ctx.closePath();
            }
            ctx.fillStyle = 'rgba(239, 68, 68, 0.14)';
            ctx.fill('evenodd');
            const battleHatch = makeHatch('rgba(248, 113, 113, 0.14)');
            if (battleHatch) {
              ctx.fillStyle = battleHatch;
              ctx.fill('evenodd');
            }
          }

          if (validExcludePolys.length > 0) {
            const excludeHatch = makeHatch('rgba(248, 113, 113, 0.22)');
            for (const pts of validExcludePolys) {
              ctx.beginPath();
              for (let i = 0; i < pts.length; i++) {
                const px = toPx(pts[i].x);
                const py = toPy(pts[i].y);
                if (i === 0) ctx.moveTo(px, py);
                else ctx.lineTo(px, py);
              }
              ctx.closePath();
              ctx.fillStyle = 'rgba(239, 68, 68, 0.24)';
              ctx.fill();
              if (excludeHatch) {
                ctx.fillStyle = excludeHatch;
                ctx.fill();
              }
            }
          }

          const tex = new THREE.CanvasTexture(canvas);
          tex.colorSpace = THREE.SRGBColorSpace;
          tex.anisotropy = Math.min(4, this.renderer.capabilities.getMaxAnisotropy());
          tex.needsUpdate = true;
          this.barrierTexture = tex;

          const geom = new THREE.PlaneGeometry(spanX, spanZ, segs, segs);
          if (useRelief) {
            const pos = geom.attributes.position as THREE.BufferAttribute;
            for (let i = 0; i < pos.count; i++) {
              const worldX = cx + pos.getX(i);
              const worldZ = cz + pos.getY(i);
              pos.setZ(
                i,
                sampleTerrainDisplayY3(hf, worldX, worldZ, params.altScale, this.quality3d, true) + 0.35
              );
            }
            pos.needsUpdate = true;
          }
          const mat = new THREE.MeshBasicMaterial({
            map: tex,
            transparent: true,
            depthWrite: false,
            side: THREE.DoubleSide,
            polygonOffset: true,
            polygonOffsetFactor: -2,
            polygonOffsetUnits: -2,
          });
          const mesh = new THREE.Mesh(geom, mat);
          mesh.rotation.x = -Math.PI / 2;
          mesh.position.set(cx, useRelief ? 0 : Y_BARRIER_FILL, -cz);
          mesh.renderOrder = 4;
          this.infraGroup.add(mesh);
        }

        // 2a) Translucent vertical gradient ribbon wall hugging terrain contour
        const wallH = clamp(tankSpan * 0.006, 6, 16) * clamp(params.altScale, 0.8, 2.5);
        const wallMaxStep = Math.max(8, Math.min(20, cellSize * 0.5));
        const wallPos: number[] = [];
        const wallCol: number[] = [];

        const emitBarrierWall = (polys: THREE.Vector2[][], hex: string, bottomAlpha: number) => {
          const [r, g, b] = hexToLinearRGB(hex);
          for (const pts of polys) {
            for (let i = 0; i < pts.length; i++) {
              const a = pts[i];
              const bPt = pts[(i + 1) % pts.length];
              const dx = bPt.x - a.x;
              const dz = bPt.y - a.y;
              const edgeLen = Math.hypot(dx, dz);
              if (edgeLen < 1e-3) continue;
              const subSegs = useRelief ? Math.max(1, Math.ceil(edgeLen / wallMaxStep)) : 1;

              let x0 = a.x;
              let z0 = a.y;
              let sy0 = useRelief
                ? sampleTerrainDisplayY3(hf, x0, z0, params.altScale, this.quality3d, true)
                : Y_BARRIER_FILL;
              let y0b = useRelief ? sy0 - 0.6 : Y_BARRIER_FILL;
              let y0t = sy0 + wallH;

              for (let s = 1; s <= subSegs; s++) {
                const t = s / subSegs;
                const x1 = a.x + dx * t;
                const z1 = a.y + dz * t;
                const sy1 = useRelief
                  ? sampleTerrainDisplayY3(hf, x1, z1, params.altScale, this.quality3d, true)
                  : Y_BARRIER_FILL;
                const y1b = useRelief ? sy1 - 0.6 : Y_BARRIER_FILL;
                const y1t = sy1 + wallH;

                wallPos.push(
                  x0, y0b, -z0,
                  x1, y1b, -z1,
                  x1, y1t, -z1,
                  x0, y0b, -z0,
                  x1, y1t, -z1,
                  x0, y0t, -z0
                );
                wallCol.push(
                  r, g, b, bottomAlpha,
                  r, g, b, bottomAlpha,
                  r, g, b, 0.0,
                  r, g, b, bottomAlpha,
                  r, g, b, 0.0,
                  r, g, b, 0.0
                );

                x0 = x1;
                z0 = z1;
                sy0 = sy1;
                y0b = y1b;
                y0t = y1t;
              }
            }
          }
        };

        emitBarrierWall(validBattlePolys, '#f87171', 0.34);
        emitBarrierWall(validExcludePolys, '#ef4444', 0.42);

        if (wallPos.length > 0) {
          const wallGeom = new THREE.BufferGeometry();
          wallGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(wallPos), 3));
          wallGeom.setAttribute('color', new THREE.BufferAttribute(new Float32Array(wallCol), 4));
          const wallMat = new THREE.MeshBasicMaterial({
            vertexColors: true,
            transparent: true,
            depthWrite: false,
            side: THREE.DoubleSide,
          });
          const wallMesh = new THREE.Mesh(wallGeom, wallMat);
          wallMesh.renderOrder = 5;
          this.infraGroup.add(wallMesh);
        }

        // 2b) Crisp terrain-draped dashed red outline above ridges
        const bDash = clamp(tankSpan * 0.018, 20, 140);
        const bGap = bDash * 0.65;
        const dashStep = Math.max(0.5, bDash + bGap);
        const dashMaxStep = Math.max(6, Math.min(16, cellSize * 0.45));
        const lineOffset = Math.max(1.4, 0.9 + 0.35 * params.altScale);
        const linePos: number[] = [];
        const lineCol: number[] = [];

        const sampleLineY = (wx: number, wz: number): number => {
          if (!useRelief) return Y_BARRIER_FILL + 0.14;
          const displayY = sampleTerrainDisplayY3(
            hf,
            wx,
            wz,
            params.altScale,
            this.quality3d,
            true
          );
          const bilinearY = hf.sampleY3(wx, wz, params.altScale);
          return Math.max(displayY, bilinearY) + lineOffset;
        };

        const emitBarrierOutline = (polys: THREE.Vector2[][], hex: string, alpha: number) => {
          const [r, g, b] = hexToLinearRGB(hex);
          for (const pts of polys) {
            for (let i = 0; i < pts.length; i++) {
              const a = pts[i];
              const bPt = pts[(i + 1) % pts.length];
              const dx = bPt.x - a.x;
              const dz = bPt.y - a.y;
              const total = Math.hypot(dx, dz);
              if (total < 1e-3) continue;
              const inv = 1 / total;

              for (let dist = 0; dist < total; dist += dashStep) {
                const end = Math.min(total, dist + bDash);
                const segLen = end - dist;
                if (segLen < 1e-3) continue;
                const subSegs = useRelief ? Math.max(1, Math.ceil(segLen / dashMaxStep)) : 1;

                const tStart = dist * inv;
                let px = a.x + dx * tStart;
                let pz = a.y + dz * tStart;
                let py = sampleLineY(px, pz);

                for (let s = 1; s <= subSegs; s++) {
                  const ts = (dist + (segLen * s) / subSegs) * inv;
                  const nx = a.x + dx * ts;
                  const nz = a.y + dz * ts;
                  const ny = sampleLineY(nx, nz);

                  linePos.push(px, py, -pz, nx, ny, -nz);
                  lineCol.push(r, g, b, alpha, r, g, b, alpha);

                  px = nx;
                  pz = nz;
                  py = ny;
                }
              }
            }
          }
        };

        emitBarrierOutline(validBattlePolys, '#f87171', 0.9);
        emitBarrierOutline(validExcludePolys, '#ef4444', 0.95);

        if (linePos.length > 0) {
          const lineGeom = new THREE.BufferGeometry();
          lineGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(linePos), 3));
          lineGeom.setAttribute('color', new THREE.BufferAttribute(new Float32Array(lineCol), 4));
          const lineMat = new THREE.LineBasicMaterial({
            vertexColors: true,
            transparent: true,
            depthTest: true,
            depthWrite: false,
          });
          const lineObj = new THREE.LineSegments(lineGeom, lineMat);
          lineObj.renderOrder = 6;
          this.infraGroup.add(lineObj);
        }
      }
    }

    // Airfields & Helipads
    if (params.showAirBases) {
      if (params.airfields) {
        for (const af of params.airfields) {
          const afY = this.getSurfaceY3(af.x, af.z, params.altScale) + Y_INFRA;
          const group = new THREE.Group();
          group.position.set(af.x, afY, -af.z);
          // Rotate local -Z (North) onto Dagor (sin(yaw), 0, -cos(yaw))
          group.rotation.y = -(af.yaw || 0);

          const len = Math.max(400, af.length || 1200);
          const width = Math.max(48, Math.min(110, len * 0.09));
          const teamHex = af.team === 1 ? 0x38bdf8 : af.team === 2 ? 0xef4444 : 0xcbd5e1;
          const fillHex = af.team === 1 ? 0x0c2238 : af.team === 2 ? 0x380f14 : 0x0f172a;

          const bodyGeom = new THREE.PlaneGeometry(width, len);
          const bodyMat = new THREE.MeshBasicMaterial({
            color: fillHex,
            transparent: true,
            opacity: 0.92,
            side: THREE.DoubleSide,
          });
          const bodyMesh = new THREE.Mesh(bodyGeom, bodyMat);
          bodyMesh.rotation.x = -Math.PI / 2;
          bodyMesh.renderOrder = 6;
          group.add(bodyMesh);

          const edgeGeom = new THREE.EdgesGeometry(bodyGeom);
          const edgeMat = new THREE.LineBasicMaterial({ color: teamHex, transparent: true, opacity: 0.92 });
          const edgeLines = new THREE.LineSegments(edgeGeom, edgeMat);
          edgeLines.rotation.x = -Math.PI / 2;
          edgeLines.position.y = 0.2;
          edgeLines.renderOrder = 6;
          group.add(edgeLines);

          // Threshold stripes & centerline
          const markVerts: number[] = [];
          const hw = width * 0.34;
          const hl = len * 0.46;
          markVerts.push(-hw, 0.3, -hl, hw, 0.3, -hl);
          markVerts.push(-hw, 0.3, hl, hw, 0.3, hl);
          const dashCount = Math.max(4, Math.floor(len / 140));
          const step = (hl * 1.8) / dashCount;
          for (let d = 0; d < dashCount; d++) {
            const z0 = -hl * 0.9 + d * step;
            const z1 = z0 + step * 0.55;
            markVerts.push(0, 0.3, z0, 0, 0.3, z1);
          }
          const markGeom = new THREE.BufferGeometry();
          markGeom.setAttribute('position', new THREE.Float32BufferAttribute(markVerts, 3));
          const markMat = new THREE.LineBasicMaterial({
            color: 0xf8fafc,
            transparent: true,
            opacity: 0.78,
          });
          const markLines = new THREE.LineSegments(markGeom, markMat);
          markLines.renderOrder = 6;
          group.add(markLines);

          if (this.models3dEnabled) {
            group.add(buildAirfieldLandmarks(width, len, teamHex, this.quality3d));
          }

          this.infraGroup.add(group);
        }
      }

      if (params.helipads) {
        for (const hp of params.helipads) {
          const hpY = this.getSurfaceY3(hp.x, hp.z, params.altScale) + Y_INFRA;
          const teamHex = hp.team === 1 ? 0x38bdf8 : hp.team === 2 ? 0xef4444 : 0xcbd5e1;
          const r = 65;

          const haloGeom = new THREE.CircleGeometry(r * 1.35, 24);
          const haloMat = new THREE.MeshBasicMaterial({
            color: teamHex,
            transparent: true,
            opacity: 0.16,
            depthWrite: false,
            side: THREE.DoubleSide,
          });
          const haloMesh = new THREE.Mesh(haloGeom, haloMat);
          haloMesh.rotation.x = -Math.PI / 2;
          haloMesh.position.set(hp.x, hpY, -hp.z);
          haloMesh.renderOrder = 6;
          this.infraGroup.add(haloMesh);

          const ringGeom = new THREE.RingGeometry(r * 0.85, r, 24);
          const ringMat = new THREE.MeshBasicMaterial({
            color: teamHex,
            transparent: true,
            opacity: 0.9,
            depthWrite: false,
            side: THREE.DoubleSide,
          });
          const ringMesh = new THREE.Mesh(ringGeom, ringMat);
          ringMesh.rotation.x = -Math.PI / 2;
          ringMesh.position.set(hp.x, hpY + 0.1, -hp.z);
          ringMesh.renderOrder = 6;
          this.infraGroup.add(ringMesh);

          if (this.models3dEnabled && this.quality3d === 'high') {
            const posts = buildHelipadLandmarks(r, teamHex);
            posts.position.set(hp.x, hpY, -hp.z);
            this.infraGroup.add(posts);
          }
        }
      }
    }

    // Capture zones & Spawn zones
    if (params.showZones && params.zones) {
      for (const z of params.zones) {
        const radius = Math.max(25, z.radius ?? 110);
        const zY = this.getSurfaceY3(z.x, z.z, params.altScale) + Y_INFRA;
        if (z.kind === 'capture') {
          const owner = params.zoneOwnership?.get(z.id) ?? z.team ?? 0;
          const zoneHex = owner === 1 ? 0x38bdf8 : owner === 2 ? 0xef4444 : 0xffffff;
          const [zr, zg, zb] = hexToLinearRGB(
            owner === 1 ? COLOR_TEAM1 : owner === 2 ? COLOR_TEAM2 : COLOR_NEUTRAL
          );

          // Ground translucent disc
          const discGeom = new THREE.CircleGeometry(radius, 40);
          const discMat = new THREE.MeshBasicMaterial({
            color: zoneHex,
            transparent: true,
            opacity: owner === 0 ? 0.08 : 0.14,
            depthWrite: false,
            side: THREE.DoubleSide,
          });
          const disc = new THREE.Mesh(discGeom, discMat);
          disc.rotation.x = -Math.PI / 2;
          disc.position.set(z.x, zY - 0.05, -z.z);
          disc.renderOrder = 6;
          this.infraGroup.add(disc);

          // Ground ring
          const ringGeom = new THREE.RingGeometry(Math.max(1, radius - 4), radius + 2, 48);
          const ringMat = new THREE.MeshBasicMaterial({
            color: zoneHex,
            transparent: true,
            opacity: 0.88,
            depthWrite: false,
            side: THREE.DoubleSide,
          });
          const ring = new THREE.Mesh(ringGeom, ringMat);
          ring.rotation.x = -Math.PI / 2;
          ring.position.set(z.x, zY + 0.05, -z.z);
          ring.renderOrder = 6;
          this.infraGroup.add(ring);

          // Translucent vertical beacon cylinder fading smoothly upward
          const beaconH = Math.max(45, Math.min(220, radius * 0.6)) * Math.min(params.altScale, 3);
          const cylGeom = new THREE.CylinderGeometry(radius, radius, beaconH, 40, 1, true);
          const pos = cylGeom.attributes.position as THREE.BufferAttribute;
          const colArr = new Float32Array(pos.count * 4);
          for (let i = 0; i < pos.count; i++) {
            const localY = pos.getY(i);
            const isTop = localY > 0;
            colArr[i * 4] = zr;
            colArr[i * 4 + 1] = zg;
            colArr[i * 4 + 2] = zb;
            colArr[i * 4 + 3] = isTop ? 0.02 : 0.24;
          }
          cylGeom.setAttribute('color', new THREE.BufferAttribute(colArr, 4));
          const cylMat = new THREE.MeshBasicMaterial({
            vertexColors: true,
            transparent: true,
            depthWrite: false,
            side: THREE.DoubleSide,
          });
          const cyl = new THREE.Mesh(cylGeom, cylMat);
          cyl.position.set(z.x, zY + beaconH * 0.5, -z.z);
          cyl.renderOrder = 6;
          this.infraGroup.add(cyl);

          // Central 3D tactical flagpole marker
          if (this.models3dEnabled) {
            const poleH = Math.max(24, beaconH * 0.58);
            const pole = new THREE.Mesh(
              new THREE.CylinderGeometry(Math.max(1.2, radius * 0.025), Math.max(1.6, radius * 0.03), poleH, 6),
              new THREE.MeshStandardMaterial({
                color: 0xe2e8f0,
                emissive: zoneHex,
                emissiveIntensity: 0.35,
                roughness: 0.35,
                metalness: 0.5,
              })
            );
            pole.position.set(z.x, zY + poleH * 0.5, -z.z);
            this.infraGroup.add(pole);
          }
        } else if (z.kind === 'spawn_t1' || z.kind === 'spawn_t2') {
          const isT1 = z.kind === 'spawn_t1' || z.team === 1;
          const hex = isT1 ? 0x38bdf8 : 0xef4444;
          const r = Math.min(radius, 80);

          const discGeom = new THREE.CircleGeometry(r, 24);
          const discMat = new THREE.MeshBasicMaterial({
            color: hex,
            transparent: true,
            opacity: 0.12,
            depthWrite: false,
            side: THREE.DoubleSide,
          });
          const disc = new THREE.Mesh(discGeom, discMat);
          disc.rotation.x = -Math.PI / 2;
          disc.position.set(z.x, zY - 0.05, -z.z);
          disc.renderOrder = 6;
          this.infraGroup.add(disc);

          const ringGeom = new THREE.RingGeometry(Math.max(1, r - 3), r, 24);
          const ringMat = new THREE.MeshBasicMaterial({
            color: hex,
            transparent: true,
            opacity: 0.65,
            depthWrite: false,
            side: THREE.DoubleSide,
          });
          const ring = new THREE.Mesh(ringGeom, ringMat);
          ring.rotation.x = -Math.PI / 2;
          ring.position.set(z.x, zY, -z.z);
          ring.renderOrder = 6;
          this.infraGroup.add(ring);
        }
      }
    }
  }

  private emitEnvironmentLines(
    activeBounds: MapBounds,
    tankBounds: MapBounds
  ): void {
    const minX = activeBounds.map_min[0];
    const maxX = activeBounds.map_max[0];
    const minZ = activeBounds.map_min[1];
    const maxZ = activeBounds.map_max[1];
    const spanX = Math.max(1, maxX - minX);
    const spanZ = Math.max(1, maxZ - minZ);
    const tankSpan = Math.max(
      100,
      tankBounds.map_max[0] - tankBounds.map_min[0],
      tankBounds.map_max[1] - tankBounds.map_min[1]
    );
    const y = 0.45;

    let cols = Math.round(spanX / Math.max(1, activeBounds.grid_steps[0]));
    let rows = Math.round(spanZ / Math.max(1, activeBounds.grid_steps[1]));
    if (!Number.isFinite(cols) || cols < 4 || cols > 16) cols = 8;
    if (!Number.isFinite(rows) || rows < 4 || rows > 16) rows = 8;

    const [gr, gg, gb] = hexToLinearRGB(COLOR_SLATE);
    const useRelief = this.reliefEnabled && this.activeHeightfield.hasRelief;
    const gSegs = useRelief ? 24 : 1;
    const altScale = this.camState.altScale;
    const emitDraped = (x0: number, z0: number, x1: number, z1: number, a: number, yOff = 0.55) => {
      if (!useRelief) {
        this.envLineBatch.addSegment(x0, yOff, -z0, x1, yOff, -z1, gr, gg, gb, a);
        return;
      }
      for (let i = 0; i < gSegs; i++) {
        const t0 = i / gSegs;
        const t1 = (i + 1) / gSegs;
        const ax = x0 + (x1 - x0) * t0;
        const az = z0 + (z1 - z0) * t0;
        const bx = x0 + (x1 - x0) * t1;
        const bz = z0 + (z1 - z0) * t1;
        const ya = this.getSurfaceY3(ax, az, altScale) + yOff;
        const yb = this.getSurfaceY3(bx, bz, altScale) + yOff;
        this.envLineBatch.addSegment(ax, ya, -az, bx, yb, -bz, gr, gg, gb, a);
      }
    };
    for (let c = 1; c < cols; c++) {
      const x = minX + (c / cols) * spanX;
      emitDraped(x, minZ, x, maxZ, 0.2);
    }
    for (let r = 1; r < rows; r++) {
      const z = minZ + (r / rows) * spanZ;
      emitDraped(minX, z, maxX, z, 0.2);
    }

    // Outer frame border
    emitDraped(minX, minZ, maxX, minZ, 0.45, 0.65);
    emitDraped(maxX, minZ, maxX, maxZ, 0.45, 0.65);
    emitDraped(maxX, maxZ, minX, maxZ, 0.45, 0.65);
    emitDraped(minX, maxZ, minX, minZ, 0.45, 0.65);

    // Origin axes (X=0, Z=0)
    const dashLen = Math.max(25, spanX * 0.015);
    if (0 >= minX && 0 <= maxX) {
      this.envLineBatch.addDashedSegment(0, y + 0.08, -minZ, 0, y + 0.08, -maxZ, dashLen, dashLen * 0.7, gr, gg, gb, 0.34);
    }
    if (0 >= minZ && 0 <= maxZ) {
      this.envLineBatch.addDashedSegment(minX, y + 0.08, 0, maxX, y + 0.08, 0, dashLen, dashLen * 0.7, gr, gg, gb, 0.34);
    }

    // Glowing amber rectangle highlighting tank battlefield when zoomed out
    if (this.camState.distance > tankSpan * 2.2) {
      const tx0 = tankBounds.map_min[0];
      const tx1 = tankBounds.map_max[0];
      const tz0 = tankBounds.map_min[1];
      const tz1 = tankBounds.map_max[1];
      const [ar, ag, ab] = hexToLinearRGB(COLOR_AMBER);
      const ry = Y_AREA_FILL;

      this.areaBatch.addTri(tx0, ry, -tz0, 0.06, tx1, ry, -tz0, 0.06, tx1, ry, -tz1, 0.06, ar, ag, ab);
      this.areaBatch.addTri(tx0, ry, -tz0, 0.06, tx1, ry, -tz1, 0.06, tx0, ry, -tz1, 0.06, ar, ag, ab);

      const corners: [number, number][] = [
        [tx0, -tz0],
        [tx1, -tz0],
        [tx1, -tz1],
        [tx0, -tz1],
      ];
      for (let i = 0; i < 4; i++) {
        const [x0, z0] = corners[i];
        const [x1, z1] = corners[(i + 1) % 4];
        this.ribbonBatch.addBillboardSegment(
          x0,
          ry + 0.3,
          z0,
          x1,
          ry + 0.3,
          z1,
          this.camWorldX,
          this.camWorldY,
          this.camWorldZ,
          this.pixelToWorldFactor,
          1.4,
          ar,
          ag,
          ab,
          0.92
        );
      }
    }
  }

  private projectPoint(x3: number, y3: number, z3: number): { sx: number; sy: number; ndcZ: number } | null {
    this.projVec.set(x3, y3, z3).project(this.camera);
    if (
      !Number.isFinite(this.projVec.x) ||
      !Number.isFinite(this.projVec.y) ||
      !Number.isFinite(this.projVec.z) ||
      this.projVec.z > 1 ||
      this.projVec.z < -1
    ) {
      return null;
    }
    const sx = (this.projVec.x * 0.5 + 0.5) * this.width;
    const sy = (-this.projVec.y * 0.5 + 0.5) * this.height;
    if (sx < -120 || sx > this.width + 120 || sy < -120 || sy > this.height + 120) {
      return null;
    }
    return { sx, sy, ndcZ: this.projVec.z };
  }

  private projectHeadingYaw(
    x: number,
    y3: number,
    z: number,
    worldYaw: number | null
  ): number | null {
    if (worldYaw === null || !Number.isFinite(worldYaw)) return null;
    const dx = Math.sin(worldYaw) * 20;
    const dz = -Math.cos(worldYaw) * 20;
    this.projVec.set(x, y3, -z).project(this.camera);
    this.projVec2.set(x + dx, y3, -z + dz).project(this.camera);
    if (this.projVec2.z > 1 || this.projVec2.z < -1) {
      return worldYaw + this.camState.yaw;
    }
    const sx0 = this.projVec.x * this.width;
    const sy0 = -this.projVec.y * this.height;
    const sx1 = this.projVec2.x * this.width;
    const sy1 = -this.projVec2.y * this.height;
    const ddx = sx1 - sx0;
    const ddy = sy1 - sy0;
    if (ddx * ddx + ddy * ddy < 1e-4) {
      return worldYaw + this.camState.yaw;
    }
    // Screen unit vector (sin(a), -cos(a)) -> a = atan2(dx, -dy)
    return Math.atan2(ddx, -ddy);
  }

  private emitUnitTrail3D(params: {
    points: TrackPoint[];
    currentTime: number;
    minTime: number;
    maxTime: number;
    lastIndex: number;
    sampledX: number;
    sampledY: number;
    sampledZ: number;
    sampledVehicleIdx: number;
    sampledVc?: string;
    vehicleClasses?: (VehicleClass | string)[];
    groundBaseY: number;
    altScale: number;
    colorHex: string;
    alpha: number;
    useRibbon: boolean;
    ribbonHalfWidthPx: number;
    maxGapSec: number;
    minJumpGround: number;
    battleEnded?: boolean;
    drawDrops?: boolean;
    drawShadows?: boolean;
    isDimmed?: boolean;
  }): void {
    const {
      points,
      minTime,
      maxTime,
      groundBaseY,
      altScale,
      colorHex,
      alpha,
      useRibbon,
      ribbonHalfWidthPx,
      maxGapSec,
      minJumpGround,
    } = params;
    const n = points.length;
    if (n === 0) return;

    const [cr, cg, cb] = hexToLinearRGB(colorHex);
    const drawDrops = params.drawDrops ?? true;
    const drawShadows = params.drawShadows ?? true;
    const shadowAlpha = params.isDimmed ? 0.08 : Math.min(0.32, alpha * 0.36);
    const dropAlpha = params.isDimmed ? 0.09 : Math.min(0.38, alpha * 0.42);
    const lift = 0.55;

    let startIdx = 0;
    if (Number.isFinite(minTime)) {
      let lo = 0;
      let hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (points[mid].t < minTime) lo = mid + 1;
        else hi = mid;
      }
      startIdx = lo;
    }

    const endIdx = Math.min(n - 1, params.lastIndex);
    let penDown = false;
    let prevX = 0;
    let prevY3 = 0;
    let prevZ = 0;
    let prevT = 0;
    let prevV = -1;
    let prevAlt = 0;
    let lastDropT = -Infinity;

    const pushSeg = (
      x0: number,
      y0: number,
      z0: number,
      x1: number,
      y1: number,
      z1: number,
      alt0: number,
      alt1: number,
      isAirPt: boolean
    ) => {
      if (useRibbon) {
        this.ribbonBatch.addBillboardSegment(
          x0,
          y0,
          -z0,
          x1,
          y1,
          -z1,
          this.camWorldX,
          this.camWorldY,
          this.camWorldZ,
          this.pixelToWorldFactor,
          ribbonHalfWidthPx,
          cr,
          cg,
          cb,
          alpha
        );
      } else {
        this.brightLineBatch.addSegment(x0, y0, -z0, x1, y1, -z1, cr, cg, cb, alpha);
      }

      if (drawShadows && (isAirPt || alt0 > 25 || alt1 > 25)) {
        this.softLineBatch.addSegment(
          x0,
          Y_SHADOW,
          -z0,
          x1,
          Y_SHADOW,
          -z1,
          cr,
          cg,
          cb,
          shadowAlpha
        );
      }
    };

    for (let i = startIdx; i <= endIdx; i++) {
      const pt = points[i];
      if (pt.t > maxTime) break;
      if (!isPointFiniteAndInWorld(pt.x, pt.y, pt.z)) {
        penDown = false;
        continue;
      }

      const vcRaw = pt.vc || params.vehicleClasses?.[pt.v];
      const isAir = Boolean(vcRaw && isAirVehicleClass(normalizeVehicleClass(vcRaw)));
      const rawAlt = Number.isFinite(pt.y) ? pt.y - groundBaseY : 0;
      const y3 = this.getEntityY3(pt.x, pt.y, pt.z, groundBaseY, altScale, isAir) + lift;

      if (penDown) {
        const dt = Math.max(0.1, pt.t - prevT);
        const dx = pt.x - prevX;
        const dz = pt.z - prevZ;
        const maxDist = isAir ? Math.max(600, dt * 450) : minJumpGround;
        if (dx * dx + dz * dz > maxDist * maxDist || pt.t - prevT > maxGapSec || pt.v !== prevV) {
          penDown = false;
        }
      }

      if (!penDown) {
        penDown = true;
      } else {
        pushSeg(prevX, prevY3, prevZ, pt.x, y3, pt.z, prevAlt, rawAlt, isAir);
      }

      if (drawDrops && (isAir || rawAlt > 25) && pt.t - lastDropT >= 12) {
        this.softLineBatch.addSegment(
          pt.x,
          y3,
          -pt.z,
          pt.x,
          Y_SHADOW,
          -pt.z,
          cr,
          cg,
          cb,
          dropAlpha
        );
        lastDropT = pt.t;
      }

      prevX = pt.x;
      prevY3 = y3;
      prevZ = pt.z;
      prevT = pt.t;
      prevV = pt.v;
      prevAlt = rawAlt;
    }

    if (penDown && !params.battleEnded && params.currentTime <= maxTime && endIdx >= startIdx) {
      const lastPt = points[endIdx];
      const vcRaw = params.sampledVc || lastPt.vc || params.vehicleClasses?.[lastPt.v];
      const lastIsAir = Boolean(vcRaw && isAirVehicleClass(normalizeVehicleClass(vcRaw)));
      const maxEndDist = lastIsAir ? 600 : 110;
      const dx = params.sampledX - prevX;
      const dz = params.sampledZ - prevZ;
      if (
        params.sampledVehicleIdx === prevV &&
        dx * dx + dz * dz <= maxEndDist * maxEndDist &&
        isPointFiniteAndInWorld(params.sampledX, params.sampledY, params.sampledZ)
      ) {
        const sAlt = Number.isFinite(params.sampledY) ? params.sampledY - groundBaseY : 0;
        const sy3 =
          this.getEntityY3(params.sampledX, params.sampledY, params.sampledZ, groundBaseY, altScale, lastIsAir) +
          lift;
        pushSeg(prevX, prevY3, prevZ, params.sampledX, sy3, params.sampledZ, prevAlt, sAlt, lastIsAir);
      }
    }
  }

  private emitProjectile3D(
    proj: ProjectileTrack,
    currentTime: number,
    _groundBaseY: number,
    altScale: number,
    colorHex: string,
    drawables: ProjectedDrawable[],
    hitTargets: HoverTarget[],
    options: {
      baseAlpha: number;
      isHovered?: boolean;
      isDimmed?: boolean;
      forceFull?: boolean;
      battleLabel?: string;
      minActionTime?: number;
    }
  ): void {
    const rawPts = proj.points;
    if (!rawPts || rawPts.length < 2) return;

    const worldDatumY = this.activeWorldDatumY;
    const validPts = sanitizeProjectilePoints(rawPts, worldDatumY);
    if (validPts.length < 2) return;

    const forceFull = Boolean(options.forceFull);
    if (!forceFull && currentTime < proj.launch_t) return;

    const effectiveEndT = getEffectiveProjectileEndT(proj, validPts);
    if (options.minActionTime != null && Math.max(proj.launch_t, effectiveEndT) < options.minActionTime) {
      return;
    }
    const isHovered = Boolean(options.isHovered);
    const isDimmed = Boolean(options.isDimmed);
    const isInFlight = !forceFull && currentTime >= proj.launch_t && currentTime <= effectiveEndT;
    const isRecentImpact = !forceFull && currentTime > effectiveEndT && currentTime - effectiveEndT <= 15;
    const [cr, cg, cb] = hexToLinearRGB(colorHex);

    let pathDist = 0;
    let maxY = validPts[0].y;
    for (let i = 0; i < validPts.length; i++) {
      if (validPts[i].y > maxY) maxY = validPts[i].y;
      if (i > 0) {
        pathDist += Math.hypot(
          validPts[i].x - validPts[i - 1].x,
          validPts[i].y - validPts[i - 1].y,
          validPts[i].z - validPts[i - 1].z
        );
      }
    }
    const p0 = validPts[0];
    const pLast = validPts[validPts.length - 1];
    if (pathDist < 1 && validPts.length >= 2) {
      pathDist = Math.hypot(pLast.x - p0.x, pLast.y - p0.y, pLast.z - p0.z);
    }

    const kindLabel =
      proj.kind === 'bomb'
        ? 'УАБ / Бомба'
        : proj.kind === 'sam_atgm'
          ? 'ЗУР / ПТУР'
          : proj.kind === 'missile'
            ? 'Ракета'
            : 'Боеприпас';

    const lines: string[] = [];
    if (options.battleLabel) lines.push(`${options.battleLabel} · ${formatTime(proj.launch_t)}`);
    if (proj.owner_name) lines.push(`Пуск: ${proj.owner_name}`);
    if (proj.weapon) lines.push(`Оружие: ${formatVehicleName(proj.weapon)}`);
    lines.push(`Время полёта: ${Math.max(0, effectiveEndT - proj.launch_t).toFixed(1)} с`);
    lines.push(`Дистанция: ${Math.round(pathDist)} м`);
    lines.push(`Макс. высота: ${Math.round(maxY)} м`);

    const y0 = this.toWorldY3(p0.y, worldDatumY, altScale) + 0.8;
    const yLast = this.toWorldY3(pLast.y, worldDatumY, altScale) + 0.8;

    if (isInFlight) {
      // Faint full preview
      if (validPts.length >= 2) {
        const previewAlpha = isDimmed ? 0.08 : isHovered ? 0.42 : 0.24;
        for (let i = 1; i < validPts.length; i++) {
          const a = validPts[i - 1];
          const b = validPts[i];
          const ya = this.toWorldY3(a.y, worldDatumY, altScale) + 0.8;
          const yb = this.toWorldY3(b.y, worldDatumY, altScale) + 0.8;
          this.softLineBatch.addSegment(a.x, ya, -a.z, b.x, yb, -b.z, cr, cg, cb, previewAlpha);
        }
      }

      const head = sampleProjectileAtTime(validPts, currentTime);
      const hy = this.toWorldY3(head.y, worldDatumY, altScale) + 0.8;
      const headAlpha = isDimmed ? 0.28 : 0.98;

      for (let i = 1; i <= head.lastIdx; i++) {
        const a = validPts[i - 1];
        const b = validPts[i];
        const ya = this.toWorldY3(a.y, worldDatumY, altScale) + 0.8;
        const yb = this.toWorldY3(b.y, worldDatumY, altScale) + 0.8;
        this.ribbonBatch.addBillboardSegment(
          a.x,
          ya,
          -a.z,
          b.x,
          yb,
          -b.z,
          this.camWorldX,
          this.camWorldY,
          this.camWorldZ,
          this.pixelToWorldFactor,
          1.4,
          cr,
          cg,
          cb,
          headAlpha
        );
      }
      const prevPt = validPts[head.lastIdx];
      const py = this.toWorldY3(prevPt.y, worldDatumY, altScale) + 0.8;
      this.ribbonBatch.addBillboardSegment(
        prevPt.x,
        py,
        -prevPt.z,
        head.x,
        hy,
        -head.z,
        this.camWorldX,
        this.camWorldY,
        this.camWorldZ,
        this.pixelToWorldFactor,
        1.4,
        cr,
        cg,
        cb,
        headAlpha
      );

      // Vertical drop-line & ground shadow dot under flying ordnance (draped onto real terrain)
      const headSurfaceY3 = this.getSurfaceY3(head.x, head.z, altScale);
      const headSurfaceAlt =
        this.reliefEnabled && this.activeHeightfield.hasRelief
          ? this.activeHeightfield.sampleHeight(head.x, head.z)
          : 0;
      const headAlt = Math.max(0, head.y - worldDatumY - headSurfaceAlt);
      if (headAlt > 5) {
        const dropY3 = headSurfaceY3 + Y_SHADOW;
        this.softLineBatch.addSegment(
          head.x,
          hy,
          -head.z,
          head.x,
          dropY3,
          -head.z,
          cr,
          cg,
          cb,
          isDimmed ? 0.14 : 0.45
        );
        this.shadowPointBatch.addPoint(
          head.x,
          dropY3 + 0.2,
          -head.z,
          cr,
          cg,
          cb,
          isDimmed ? 0.2 : 0.72
        );
      }

      // Glowing 3D ordnance head point
      this.glowPointBatch.addPoint(head.x, hy, -head.z, cr, cg, cb, isDimmed ? 0.35 : 1.0);

      const projHead = this.projectPoint(head.x, hy, -head.z);
      if (projHead) {
        let velAngle: number | null = null;
        this.projVec.set(head.x, hy, -head.z).project(this.camera);
        this.projVec2
          .set(
            head.x + head.vx,
            hy + head.vy * altScale,
            -(head.z + head.vz)
          )
          .project(this.camera);
        if (this.projVec2.z >= -1 && this.projVec2.z <= 1) {
          const dvx = (this.projVec2.x - this.projVec.x) * this.width;
          const dvy = -(this.projVec2.y - this.projVec.y) * this.height;
          if (dvx * dvx + dvy * dvy > 1e-4) {
            velAngle = Math.atan2(dvy, dvx);
          }
        }

        if (this.models3dEnabled) {
          this.modelPool.upsertProjectile({
            key: `proj:${proj.id}:${options.battleLabel ?? ''}`,
            kind: proj.kind,
            weapon: proj.weapon,
            colorHex,
            x3: head.x,
            y3: hy,
            z3: -head.z,
            dirX3: head.vx,
            dirY3: head.vy * altScale,
            dirZ3: -head.vz,
            camDistance: this.camState.distance,
            pixelToWorldFactor: this.pixelToWorldFactor,
            timeSec: currentTime,
          });
        }

        drawables.push({
          kind: 'proj_head',
          ndcZ: projHead.ndcZ,
          priority: 90,
          sx: projHead.sx,
          sy: projHead.sy,
          color: colorHex,
          alpha: isDimmed ? 0.35 : 1,
          screenAngle: velAngle,
          altMeters: headAlt > 25 ? headAlt : undefined,
          useModel3D: this.models3dEnabled,
        });

        hitTargets.push({
          kind: 'event',
          screenX: projHead.sx,
          screenY: projHead.sy,
          radius: 10,
          title: `${kindLabel} (в полёте)`,
          lines,
          accentColor: colorHex,
          jumpTime: proj.launch_t,
          worldX: head.x,
          worldY: head.y,
          worldZ: head.z,
        });
      }
    } else {
      const lineAlpha = isDimmed
        ? 0.16
        : isHovered
          ? 0.94
          : isRecentImpact
            ? 0.9
            : options.baseAlpha;
      const useThick = isHovered || isRecentImpact;

      for (let i = 1; i < validPts.length; i++) {
        const a = validPts[i - 1];
        const b = validPts[i];
        const ya = this.toWorldY3(a.y, worldDatumY, altScale) + 0.8;
        const yb = this.toWorldY3(b.y, worldDatumY, altScale) + 0.8;
        if (useThick) {
          this.ribbonBatch.addBillboardSegment(
            a.x,
            ya,
            -a.z,
            b.x,
            yb,
            -b.z,
            this.camWorldX,
            this.camWorldY,
            this.camWorldZ,
            this.pixelToWorldFactor,
            isHovered ? 1.35 : 1.15,
            cr,
            cg,
            cb,
            lineAlpha
          );
        } else if (i % 2 === 1 || validPts.length <= 4) {
          this.brightLineBatch.addSegment(a.x, ya, -a.z, b.x, yb, -b.z, cr, cg, cb, lineAlpha);
        } else {
          this.softLineBatch.addSegment(a.x, ya, -a.z, b.x, yb, -b.z, cr, cg, cb, lineAlpha * 0.45);
        }
      }

      const projImpact = this.projectPoint(pLast.x, yLast, -pLast.z);
      if (projImpact) {
        drawables.push({
          kind: 'proj_impact',
          ndcZ: projImpact.ndcZ,
          priority: 55,
          sx: projImpact.sx,
          sy: projImpact.sy,
          color: colorHex,
          alpha: isDimmed ? 0.18 : isHovered || isRecentImpact ? 0.95 : Math.max(0.62, lineAlpha),
        });
      }
    }

    const projLaunch = this.projectPoint(p0.x, y0, -p0.z);
    if (projLaunch) {
      drawables.push({
        kind: 'proj_launch',
        ndcZ: projLaunch.ndcZ,
        priority: 58,
        sx: projLaunch.sx,
        sy: projLaunch.sy,
        color: colorHex,
        alpha: isDimmed
          ? 0.18
          : isInFlight || isHovered || isRecentImpact
            ? 0.96
            : Math.max(0.65, options.baseAlpha),
      });

      hitTargets.push({
        kind: 'event',
        screenX: projLaunch.sx,
        screenY: projLaunch.sy,
        radius: 8,
        title: kindLabel,
        lines,
        accentColor: colorHex,
        jumpTime: proj.launch_t,
        worldX: p0.x,
        worldY: p0.y,
        worldZ: p0.z,
      });
    }
  }

  private emitShotArc3D(
    ev: ShotEventLike,
    currentTime: number,
    groundBaseY: number,
    altScale: number,
    colorHex: string,
    drawables: ProjectedDrawable[],
    hitTargets: HoverTarget[],
    options: {
      baseAlpha: number;
      isHovered?: boolean;
      isDimmed?: boolean;
      battleLabel?: string;
    }
  ): void {
    if (!ev.has_actor_pos || ev.actor_x == null || ev.actor_z == null) return;
    if (
      !isPointFiniteAndInWorld(ev.actor_x, ev.actor_y ?? groundBaseY, ev.actor_z) ||
      !isPointFiniteAndInWorld(ev.x, ev.y ?? groundBaseY, ev.z)
    ) {
      return;
    }

    const dx = ev.x - ev.actor_x;
    const dz = ev.z - ev.actor_z;
    const dist2D = Math.hypot(dx, dz);
    if (!Number.isFinite(dist2D) || dist2D <= 15) return;

    const isAir = Boolean(ev.is_air_weapon);
    const hasFlightPhase = ev.launch_t != null && ev.launch_t < ev.t - 0.5;
    const isInFlight =
      hasFlightPhase && currentTime >= (ev.launch_t as number) && currentTime < ev.t;
    const isRecentKill = currentTime >= ev.t && currentTime - ev.t <= 12;
    const isHovered = Boolean(options.isHovered);
    const isDimmed = Boolean(options.isDimmed);
    const [cr, cg, cb] = hexToLinearRGB(colorHex);

    const startY3 = Math.max(
      toY3(ev.actor_y ?? groundBaseY, groundBaseY, altScale),
      this.getSurfaceY3(ev.actor_x, ev.actor_z, altScale)
    ) + 1.0;
    const endY3 = Math.max(
      toY3(ev.y ?? groundBaseY, groundBaseY, altScale),
      this.getSurfaceY3(ev.x, ev.z, altScale)
    ) + 1.0;

    // Keep direct-fire shots straight at close range; add only a subtle ballistic curve beyond 350 m.
    const arcH =
      isAir || dist2D < 350
        ? 0
        : clamp((dist2D - 350) * 0.006, 0, 18) * Math.min(altScale, 2);
    const segs = arcH === 0 ? 1 : 10;

    const evalPos = (f: number): [number, number, number] => {
      const px = ev.actor_x! + dx * f;
      const pz = ev.actor_z! + dz * f;
      const py = startY3 + (endY3 - startY3) * f + 4 * f * (1 - f) * arcH;
      return [px, py, pz];
    };

    const lineAlpha = isDimmed
      ? 0.14
      : isHovered
        ? 0.95
        : isRecentKill
          ? 0.95
          : options.baseAlpha;

    if (isInFlight) {
      const launchT = ev.launch_t as number;
      const headF = clamp((currentTime - launchT) / Math.max(0.01, ev.t - launchT), 0, 1);

      // Preview full arc
      for (let i = 0; i < segs; i++) {
        const [x0, y0, z0] = evalPos(i / segs);
        const [x1, y1, z1] = evalPos((i + 1) / segs);
        this.softLineBatch.addSegment(
          x0,
          y0,
          -z0,
          x1,
          y1,
          -z1,
          cr,
          cg,
          cb,
          isDimmed ? 0.08 : isHovered ? 0.42 : 0.28
        );
      }

      // Active portion up to moving head
      const activeSteps = Math.max(2, Math.ceil(segs * headF));
      for (let i = 0; i < activeSteps; i++) {
        const f0 = (i / activeSteps) * headF;
        const f1 = ((i + 1) / activeSteps) * headF;
        const [x0, y0, z0] = evalPos(f0);
        const [x1, y1, z1] = evalPos(f1);
        this.ribbonBatch.addBillboardSegment(
          x0,
          y0,
          -z0,
          x1,
          y1,
          -z1,
          this.camWorldX,
          this.camWorldY,
          this.camWorldZ,
          this.pixelToWorldFactor,
          1.35,
          cr,
          cg,
          cb,
          isDimmed ? 0.25 : 0.98
        );
      }

      const [hx, hy, hz] = evalPos(headF);
      if (hy > 6) {
        this.softLineBatch.addSegment(hx, hy, -hz, hx, Y_SHADOW, -hz, cr, cg, cb, isDimmed ? 0.12 : 0.42);
        this.shadowPointBatch.addPoint(hx, Y_SHADOW + 0.2, -hz, cr, cg, cb, isDimmed ? 0.2 : 0.65);
      }
      this.glowPointBatch.addPoint(hx, hy, -hz, cr, cg, cb, isDimmed ? 0.35 : 1.0);

      const projHead = this.projectPoint(hx, hy, -hz);
      if (projHead) {
        drawables.push({
          kind: 'shot_head',
          ndcZ: projHead.ndcZ,
          priority: 88,
          sx: projHead.sx,
          sy: projHead.sy,
          color: colorHex,
          alpha: isDimmed ? 0.35 : 1,
        });
      }
    } else {
      const useThick = isHovered || isRecentKill;
      for (let i = 0; i < segs; i++) {
        const [x0, y0, z0] = evalPos(i / segs);
        const [x1, y1, z1] = evalPos((i + 1) / segs);
        if (useThick) {
          this.ribbonBatch.addBillboardSegment(
            x0,
            y0,
            -z0,
            x1,
            y1,
            -z1,
            this.camWorldX,
            this.camWorldY,
            this.camWorldZ,
            this.pixelToWorldFactor,
            isHovered ? 1.3 : 1.1,
            cr,
            cg,
            cb,
            lineAlpha
          );
        } else {
          this.brightLineBatch.addSegment(x0, y0, -z0, x1, y1, -z1, cr, cg, cb, lineAlpha);
        }
      }
    }

    const projOrigin = this.projectPoint(ev.actor_x, startY3, -ev.actor_z);
    if (projOrigin) {
      drawables.push({
        kind: 'shot_origin',
        ndcZ: projOrigin.ndcZ,
        priority: 52,
        sx: projOrigin.sx,
        sy: projOrigin.sy,
        color: colorHex,
        alpha: isDimmed
          ? 0.18
          : isInFlight || isHovered || isRecentKill
            ? 0.96
            : Math.max(0.65, lineAlpha),
        isAir,
      });

      const lines: string[] = [];
      if (options.battleLabel) {
        lines.push(`${options.battleLabel} · ${formatTime(ev.launch_t ?? ev.t)}`);
      }
      lines.push(`${ev.actor_name || '?'} → ${ev.target_name || '?'}`);
      if (ev.weapon) lines.push(`Оружие: ${formatVehicleName(ev.weapon)}`);
      lines.push(`Дистанция: ${Math.round(dist2D)} м`);
      if (isAir) {
        if (ev.actor_y != null) lines.push(`Высота сброса: ${Math.round(ev.actor_y)} м`);
        if (ev.launch_t != null && ev.t >= ev.launch_t) {
          lines.push(`Время полёта: ${(ev.t - ev.launch_t).toFixed(1)} с`);
        }
      }

      hitTargets.push({
        kind: 'event',
        screenX: projOrigin.sx,
        screenY: projOrigin.sy,
        radius: isAir ? 8 : 7,
        title: isAir ? 'Сброс / пуск (авиация)' : 'Позиция выстрела',
        lines,
        accentColor: colorHex,
        jumpTime: ev.launch_t ?? ev.t,
        worldX: ev.actor_x,
        worldY: ev.actor_y ?? groundBaseY,
        worldZ: ev.actor_z,
      });
    }
  }

  private renderSingleBattle(
    battle: BattleRecord,
    filters: SingleBattleFilters,
    currentTime: number,
    activeBounds: MapBounds,
    mapScale: MapScale,
    mapMeta: MapMetaResponse | null | undefined,
    groundBaseY: number,
    altScale: number,
    zones: MapZone[] | undefined,
    zoneOwnership: Map<string, number>,
    airfields: Airfield[] | undefined,
    helipads: Helipad[] | undefined,
    drawables: ProjectedDrawable[],
    hitTargets: HoverTarget[]
  ): void {
    const span = Math.max(
      activeBounds.map_max[0] - activeBounds.map_min[0],
      activeBounds.map_max[1] - activeBounds.map_min[1]
    );
    const tailSec = filters.trailMode === 'tail' ? Math.max(1, filters.trailSeconds || 90) : null;
    const minTime = tailSec != null ? currentTime - tailSec : -Infinity;

    this.collectInfraOverlay(
      zones,
      zoneOwnership,
      airfields,
      helipads,
      filters.showZones,
      filters.showAirBases,
      groundBaseY,
      altScale,
      drawables,
      hitTargets
    );

    const playersByUid = new Map<string, PlayerSummary>();
    for (const p of battle.players) playersByUid.set(p.uid, p);

    const targetPlayer = playersByUid.get(filters.targetPlayerUid) ?? battle.players[0] ?? null;
    const targetUid = targetPlayer?.uid ?? '';
    const targetTeam = targetPlayer?.team ?? 1;
    const targetSquadId = targetPlayer?.squad_id ?? 0;
    const isSquadmate = (player: PlayerSummary | undefined): boolean =>
      Boolean(
        player &&
          player.uid !== targetUid &&
          targetSquadId > 0 &&
          player.team === targetTeam &&
          player.squad_id === targetSquadId
      );
    const squadFilterActive = Boolean(
      filters.onlySquad && targetSquadId > 0 && battle.players.some((p) => isSquadmate(p))
    );
    const focusActive = Boolean(filters.onlyTarget || squadFilterActive);
    const isFocusUid = (uid?: string): boolean => {
      if (!uid) return false;
      if (uid === targetUid) return true;
      if (squadFilterActive) return isSquadmate(playersByUid.get(uid));
      return false;
    };

    const orderedPlayers = [...battle.players].sort((a, b) => {
      if (a.uid === targetUid) return 1;
      if (b.uid === targetUid) return -1;
      const aSquad = isSquadmate(a);
      const bSquad = isSquadmate(b);
      if (aSquad !== bSquad) return aSquad ? 1 : -1;
      return 0;
    });

    // Trails + Look cones + Live markers
    for (const player of orderedPlayers) {
      const isTarget = player.uid === targetUid;
      const isSquad = isSquadmate(player);
      const isAlly = !isTarget && player.team === targetTeam;
      if (filters.hiddenPlayerUids[player.uid]) continue;
      if (!isTarget) {
        if (filters.onlyTarget) continue;
        if (squadFilterActive) {
          if (!isSquad) continue;
        } else {
          if (isAlly && !filters.showAllies) continue;
          if (!isAlly && !filters.showEnemies) continue;
        }
      }

      const pts = battle.tracks[player.uid];
      if (!pts || pts.length === 0) continue;

      const sampled = sampleTrackAtTime(pts, currentTime);
      if (!sampled) continue;

      const color = isTarget
        ? COLOR_TARGET
        : isSquad
          ? COLOR_SQUAD
          : isAlly
            ? COLOR_ALLY
            : COLOR_ENEMY;
      const rawClass =
        sampled.vehicleClass ||
        player.vehicle_classes?.[sampled.vehicleIdx] ||
        player.vehicle_class ||
        'medium_tank';
      const vc = normalizeVehicleClass(rawClass);
      const unitIsAir = isAirVehicleClass(vc);
      if (!isTarget && !focusActive) {
        if (unitIsAir && !filters.showAir) continue;
        if (!unitIsAir && !filters.showGround) continue;
      }
      const isAir = unitIsAir;
      const altMeters = Number.isFinite(sampled.y)
        ? Math.max(0, sampled.y - (isAir ? this.activeWorldDatumY : groundBaseY))
        : 0;

      // 3D Trail
      this.emitUnitTrail3D({
        points: pts,
        currentTime,
        minTime,
        maxTime: currentTime,
        lastIndex: sampled.lastIndex,
        sampledX: sampled.x,
        sampledY: sampled.y,
        sampledZ: sampled.z,
        sampledVehicleIdx: sampled.vehicleIdx,
        sampledVc: sampled.vehicleClass,
        vehicleClasses: player.vehicle_classes,
        groundBaseY,
        altScale,
        colorHex: color,
        alpha: isTarget ? 0.96 : isSquad ? 0.82 : 0.56,
        useRibbon: isTarget,
        ribbonHalfWidthPx: 1.5,
        maxGapSec: 16,
        minJumpGround: 110,
      });

      const sy3 = this.getEntityY3(
        sampled.x,
        sampled.y,
        sampled.z,
        groundBaseY,
        altScale,
        isAir
      ) + (this.models3dEnabled ? (isAir ? 0.8 : 0.25) : 0.8);
      const groundUnderY3 = this.getSurfaceY3(sampled.x, sampled.z, altScale) + Y_SHADOW;

      // Look cone on unit's altitude plane
      if (filters.showLookCones && sampled.alive && sampled.lookYaw != null) {
        const [cr, cg, cb] = hexToLinearRGB(color);
        const coneLen = clamp(
          Math.max(isTarget ? 260 : 190, span * 0.045),
          190,
          isTarget ? 900 : 650
        );
        const halfFov = (isTarget ? 21 : 17) * (Math.PI / 180);
        const innerA = isTarget ? 0.44 : isSquad ? 0.34 : 0.28;
        this.areaBatch.addLookCone(
          sampled.x,
          sy3 + 0.55,
          -sampled.z,
          sampled.lookYaw,
          coneLen,
          halfFov,
          cr,
          cg,
          cb,
          innerA,
          0.02
        );

        const rayX = sampled.x + Math.sin(sampled.lookYaw) * coneLen * 0.92;
        const rayZ = -sampled.z - Math.cos(sampled.lookYaw) * coneLen * 0.92;
        const [rr, rg, rb] = hexToLinearRGB(isTarget ? '#fde68a' : isSquad ? '#86efac' : '#e2e8f0');
        this.brightLineBatch.addSegment(
          sampled.x,
          sy3 + 0.65,
          -sampled.z,
          rayX,
          sy3 + 0.65,
          rayZ,
          rr,
          rg,
          rb,
          isTarget ? 0.78 : isSquad ? 0.55 : 0.38
        );
      }

      // Vertical drop-line under active airborne unit (or mid-air jumping tank!) + ground shadow dot
      if (sampled.alive && (isAir || sy3 - groundUnderY3 > 2.0 * altScale)) {
        const [cr, cg, cb] = hexToLinearRGB(color);
        this.brightLineBatch.addSegment(
          sampled.x,
          sy3,
          -sampled.z,
          sampled.x,
          groundUnderY3,
          -sampled.z,
          cr,
          cg,
          cb,
          isAir ? 0.62 : 0.42
        );
        this.shadowPointBatch.addPoint(sampled.x, groundUnderY3 + 0.2, -sampled.z, cr, cg, cb, 0.8);
      }

      // Live/wreck player marker
      if (!sampled.alive) {
        if (!filters.showWrecks) continue;
        if (tailSec != null && findDeathTime(pts) < minTime) continue;
      }

      const markerColor = !sampled.alive
        ? isSquad
          ? COLOR_SQUAD_WRECK
          : getWreckColor(isTarget, isAlly)
        : color;

      let labelY3 = sy3;
      if (this.models3dEnabled) {
        const hasRealAttitude = sampled.hullPitch != null && sampled.hullRoll != null;
        let pitchRad = hasRealAttitude ? sampled.hullPitch! : 0;
        let bankRad = hasRealAttitude ? sampled.hullRoll! : 0;
        if (!hasRealAttitude && isAir && sampled.alive && pts.length >= 2) {
          const idx1 = Math.min(pts.length - 1, Math.max(0, sampled.lastIndex));
          const idx0 = Math.max(0, idx1 - 1);
          const p0 = pts[idx0];
          const p1 = pts[idx1];
          const dHoriz = Math.hypot(p1.x - p0.x, p1.z - p0.z);
          if (dHoriz > 1 && Number.isFinite(p0.y) && Number.isFinite(p1.y)) {
            pitchRad = clamp(Math.atan2((p1.y - p0.y) * Math.min(altScale, 2.2), dHoriz), -0.62, 0.62);
          }
          if (p0.hull_yaw != null && p1.hull_yaw != null && p1.t - p0.t > 0.05) {
            let dYaw = p1.hull_yaw - p0.hull_yaw;
            while (dYaw > Math.PI) dYaw -= Math.PI * 2;
            while (dYaw < -Math.PI) dYaw += Math.PI * 2;
            bankRad = clamp((dYaw / Math.max(0.15, p1.t - p0.t)) * 0.55, -0.58, 0.58);
          }
        }
        const terrainNorm =
          !hasRealAttitude && !isAir && this.reliefEnabled && this.activeHeightfield.hasRelief
            ? this.activeHeightfield.sampleNormal(sampled.x, sampled.z, altScale, this.scratchNormal)
            : null;
        const isFollowedSelf = this.activeFollowedPose?.uid === player.uid;
        const isFollowedFP = this.cameraMode === 'first' && isFollowedSelf;
        const isFollowedPlayerOptic =
          this.cameraMode === 'player' && isFollowedSelf && (this.activeFollowedPose?.playerCam?.mode ?? 0) >= 1;
        const isFollowedPlayer3rd =
          this.cameraMode === 'player' && isFollowedSelf && !isFollowedPlayerOptic;

        if (!isFollowedPlayerOptic) {
          const vehId = player.vehicles?.[sampled.vehicleIdx] || player.vehicles?.[0] || '';
          const modelH = this.modelPool.upsertVehicle({
            key: `p:${player.uid}`,
            vc,
            vehicleId: vehId,
            colorHex: markerColor,
            alive: sampled.alive,
            isTarget,
            x3: sampled.x,
            y3: sy3,
            z3: -sampled.z,
            hullYaw: sampled.hullYaw,
            lookYaw: sampled.lookYaw,
            pitchRad,
            bankRad,
            hasRealAttitude,
            hideRing: isFollowedFP || isFollowedPlayer3rd,
            terrainNormal: terrainNorm,
            camDistance: this.camState.distance,
            pixelToWorldFactor: this.pixelToWorldFactor,
            timeSec: currentTime,
          });
          labelY3 = sy3 + modelH * 0.72;
        }
      }

      if (
        (this.cameraMode === 'first' || this.cameraMode === 'player') &&
        this.activeFollowedPose?.uid === player.uid
      ) {
        continue;
      }

      const proj = this.projectPoint(sampled.x, this.models3dEnabled ? labelY3 : sy3, -sampled.z);
      const projCenter = this.models3dEnabled
        ? this.projectPoint(sampled.x, sy3 + 1.0, -sampled.z)
        : proj;
      if (!proj || !projCenter) continue;

      const heading = this.models3dEnabled
        ? null
        : this.projectHeadingYaw(sampled.x, sy3, sampled.z, sampled.hullYaw);
      const showLabel =
        sampled.alive &&
        (isTarget || isSquad || (mapScale === 'air' && isAir) || this.camState.distance < span * 0.88);

      drawables.push({
        kind: 'player',
        ndcZ: projCenter.ndcZ,
        priority: isTarget ? 100 : isSquad ? 85 : sampled.alive ? 70 : 40,
        sx: proj.sx,
        sy: proj.sy,
        color: markerColor,
        alpha: 1,
        alive: sampled.alive,
        vc,
        isAir: isAir || altMeters > 25,
        isTarget,
        headingYaw: heading,
        label: showLabel ? player.name : undefined,
        altMeters: sampled.alive && (isAir || altMeters > 25) ? altMeters : undefined,
        useModel3D: this.models3dEnabled,
      });

      const veh = player.vehicles?.[sampled.vehicleIdx] || player.vehicles?.[0] || '';
      const roleLabel = isTarget ? 'Целевой игрок' : isSquad ? 'Отряд' : isAlly ? 'Союзник' : 'Противник';
      const lines = [
        `${roleLabel} · Команда ${player.team}`,
        `Класс: ${getVehicleClassLabelRu(vc)}`,
        veh ? `Техника: ${formatVehicleName(veh)}` : '',
        `Киллы/Смерти: ${player.kills} / ${player.deaths}`,
        isAir || altMeters > 25
          ? `X ${Math.round(sampled.x)} м, Z ${Math.round(sampled.z)} м, H ${Math.round(sampled.y)} м`
          : `X ${Math.round(sampled.x)} м, Z ${Math.round(sampled.z)} м`,
      ].filter(Boolean);

      hitTargets.push({
        kind: 'player',
        screenX: projCenter.sx,
        screenY: projCenter.sy,
        radius: isTarget ? 18 : 14,
        title: player.name,
        lines,
        accentColor: markerColor,
        playerUid: player.uid,
        worldX: sampled.x,
        worldY: sampled.y,
        worldZ: sampled.z,
      });
    }

    // Projectiles
    const renderedProjIds = new Set<string>();
    const focusLinkedProjIds = new Set<string>();
    if (focusActive && battle.events && battle.events.length > 0) {
      for (const ev of battle.events) {
        if (ev.projectile_id && (isFocusUid(ev.actor_uid) || isFocusUid(ev.target_uid))) {
          focusLinkedProjIds.add(ev.projectile_id);
        }
      }
    }
    if (filters.showShotLines && battle.projectiles && battle.projectiles.length > 0) {
      for (const proj of battle.projectiles) {
        renderedProjIds.add(proj.id);
        if (!isProjectileAllowed(proj.kind, filters)) continue;
        if (proj.launch_t > currentTime) continue;
        if (tailSec != null && Math.max(proj.launch_t, proj.end_t) < minTime) continue;
        if (!proj.points || proj.points.length < 2) continue;

        const isOwnerTarget = Boolean(proj.owner_uid && proj.owner_uid === targetUid);
        const ownerPlayer = proj.owner_uid ? playersByUid.get(proj.owner_uid) : undefined;
        const isOwnerSquad = isSquadmate(ownerPlayer);
        const ownerTeam = ownerPlayer?.team ?? proj.team ?? 0;
        const isOwnerAlly = !isOwnerTarget && ownerTeam > 0 && ownerTeam === targetTeam;

        if (focusActive) {
          if (!isFocusUid(proj.owner_uid) && !focusLinkedProjIds.has(proj.id)) continue;
          if (isFocusUid(proj.owner_uid) && proj.owner_uid && filters.hiddenPlayerUids[proj.owner_uid]) {
            continue;
          }
        } else {
          if (proj.owner_uid && filters.hiddenPlayerUids[proj.owner_uid]) continue;
          if (!isOwnerTarget && ownerTeam > 0) {
            if (isOwnerAlly && !filters.showAllies) continue;
            if (!isOwnerAlly && !filters.showEnemies) continue;
          }
        }

        const color = isOwnerTarget
          ? COLOR_TARGET
          : isOwnerSquad
            ? COLOR_SQUAD
            : isOwnerAlly
              ? proj.kind === 'sam_atgm'
                ? COLOR_TEAL
                : COLOR_ALLY
              : COLOR_ENEMY;

        this.emitProjectile3D(proj, currentTime, groundBaseY, altScale, color, drawables, hitTargets, {
          baseAlpha: 0.56,
          minActionTime: tailSec != null ? minTime : undefined,
        });
      }
    }

    // Unguided shot lines
    if (filters.showShotLines && filters.showGunShots && battle.events && battle.events.length > 0) {
      for (const ev of battle.events) {
        if (ev.type !== 'kill' || !ev.has_actor_pos) continue;
        if (ev.projectile_id && renderedProjIds.has(ev.projectile_id)) continue;
        if ((ev.launch_t ?? ev.t) > currentTime) continue;
        if (tailSec != null && ev.t < minTime) continue;

        const isActorTarget = Boolean(ev.actor_uid && ev.actor_uid === targetUid);
        const actorPlayer = ev.actor_uid ? playersByUid.get(ev.actor_uid) : undefined;
        const isActorSquad = isSquadmate(actorPlayer);
        const isActorAlly = !isActorTarget && actorPlayer ? actorPlayer.team === targetTeam : false;

        if (focusActive) {
          if (!isFocusUid(ev.actor_uid) && !isFocusUid(ev.target_uid)) continue;
        } else {
          if (ev.actor_uid && filters.hiddenPlayerUids[ev.actor_uid]) continue;
          if (!isActorTarget && actorPlayer) {
            if (isActorAlly && !filters.showAllies) continue;
            if (!isActorAlly && !filters.showEnemies) continue;
          }
        }

        const color = isActorTarget
          ? COLOR_TARGET
          : isActorSquad
            ? COLOR_SQUAD
            : isActorAlly
              ? COLOR_ALLY
              : COLOR_ENEMY;
        this.emitShotArc3D(ev, currentTime, groundBaseY, altScale, color, drawables, hitTargets, {
          baseAlpha: 0.54,
        });
      }
    }

    // Real MPI non-kill gunfire, cannon tracers, MG/autocannon bursts & armor hit sparks
    if (filters.showShotLines && filters.showGunShots && battle.shots && battle.shots.length > 0) {
      for (let i = 0; i < battle.shots.length; i++) {
        const s = battle.shots[i];
        const age = currentTime - s.t;
        if (age < 0) continue;

        const maxLife = s.k === 'burst' ? Math.max(0.5, (s.et ?? s.t + 0.5) - s.t + 0.6) : s.k === 'hit' ? 0.55 : 1.65;
        if (age > maxLife) continue;

        const actorPlayer = playersByUid.get(s.u);
        if (focusActive) {
          if (!isFocusUid(s.u)) continue;
        } else {
          if (filters.hiddenPlayerUids[s.u]) continue;
          if (actorPlayer && s.u !== targetUid) {
            const isActorAlly = actorPlayer.team === targetTeam;
            if (isActorAlly && !filters.showAllies) continue;
            if (!isActorAlly && !filters.showEnemies) continue;
          }
        }

        const isAir = Boolean(
          actorPlayer?.vehicle_class && isAirVehicleClass(normalizeVehicleClass(actorPlayer.vehicle_class))
        );
        const baseY3 = this.getEntityY3(s.x, s.y, s.z, groundBaseY, altScale, isAir);

        if (s.k === 'hit') {
          const fade = clamp(1 - age / 0.5, 0, 1);
          const hy3 = baseY3 + (isAir ? 0 : 2.1);
          this.glowPointBatch.addPoint(s.x, hy3, -s.z, 1.0, 0.72, 0.25, fade * 0.95);
          const sp = (2.2 + age * 14.0);
          this.brightLineBatch.addSegment(s.x, hy3, -s.z, s.x + sp, hy3 + sp * 0.5, -s.z, 1.0, 0.85, 0.4, fade * 0.8);
          this.brightLineBatch.addSegment(s.x, hy3, -s.z, s.x - sp * 0.8, hy3 + sp * 0.6, -s.z + sp * 0.4, 1.0, 0.65, 0.2, fade * 0.75);
          this.brightLineBatch.addSegment(s.x, hy3, -s.z, s.x + sp * 0.3, hy3 + sp * 0.7, -s.z - sp * 0.8, 1.0, 0.92, 0.55, fade * 0.7);
          continue;
        }

        const yaw = s.yaw ?? 0;
        const pit = s.pit ?? 0;
        const cp = Math.cos(pit);
        const dx = Math.sin(yaw) * cp;
        const dy = Math.sin(pit);
        const dz3 = -Math.cos(yaw) * cp;
        const muzzleX = s.x + dx * (isAir ? 3.2 : 4.2);
        const muzzleY = baseY3 + (isAir ? 0 : 2.3) + dy * (isAir ? 3.2 : 4.2);
        const muzzleZ3 = -s.z + dz3 * (isAir ? 3.2 : 4.2);

        if (s.k === 'shot') {
          // Shell-specific visual ballistics: speed (m/s), head tracer length (m), width (px), gravity, life (s), RGB
          let speed = 900;
          let widthPx = 2.3;
          let grav = 9.81;
          let life = 1.4;
          let r = 1.0, g = 0.86, b = 0.4;

          switch (s.st) {
            case 'apfsds':
              speed = 1350;
              widthPx = 2.4;
              grav = 9.81;
              life = 1.35;
              r = 0.68; g = 0.95; b = 1.0;
              break;
            case 'apds':
              speed = 1150;
              widthPx = 2.25;
              grav = 9.81;
              life = 1.35;
              r = 0.55; g = 0.88; b = 1.0;
              break;
            case 'heat':
              speed = 860;
              widthPx = 2.65;
              grav = 22.0;
              life = 1.5;
              r = 1.0; g = 0.48; b = 0.12;
              break;
            case 'hesh':
            case 'he':
              speed = 660;
              widthPx = 2.85;
              grav = 28.0;
              life = 1.6;
              r = 1.0; g = 0.3; b = 0.2;
              break;
            case 'smoke':
              speed = 420;
              widthPx = 2.6;
              grav = 32.0;
              life = 1.65;
              r = 0.88; g = 0.92; b = 0.96;
              break;
            case 'mg':
              speed = 680;
              widthPx = 1.05;
              grav = 9.81;
              life = 0.7;
              r = 1.0; g = 0.82; b = 0.34;
              break;
          }

          if (age > life) continue;

          // Bright muzzle flash for first 0.38s
          if (age < 0.38) {
            const flash = 1 - age / 0.38;
            this.glowPointBatch.addPoint(
              muzzleX,
              muzzleY,
              muzzleZ3,
              Math.min(1, r * 0.4 + 0.6),
              Math.min(1, g * 0.4 + 0.5),
              Math.min(1, b * 0.3 + 0.2),
              flash
            );
          }

          // Full lingering parabolic wake from muzzle to flying shell head so tank cannon shots
          // read unmistakably at BOTH close-up 1st/3rd-person AND high orbital zoom!
          const flightT = Math.min(age, 0.85);
          const fade = clamp(1 - age / life, 0, 1);
          const segs = grav > 12 ? 8 : 4;
          const dropK = Math.min(altScale, 2.0);
          let prevX = muzzleX;
          let prevY = muzzleY;
          let prevZ3 = muzzleZ3;
          for (let si = 1; si <= segs; si++) {
            const ft = (flightT * si) / segs;
            const d = ft * speed;
            const drp = 0.5 * grav * ft * ft * dropK;
            const cx = muzzleX + dx * d;
            const cy = muzzleY + dy * d - drp;
            const cz3 = muzzleZ3 + dz3 * d;
            // Bright core near head, softly tapering vapor wake toward muzzle
            const wakeAlpha = (0.28 + 0.72 * (si / segs)) * fade;
            this.ribbonBatch.addBillboardSegment(
              prevX,
              prevY,
              prevZ3,
              cx,
              cy,
              cz3,
              this.camWorldX,
              this.camWorldY,
              this.camWorldZ,
              this.pixelToWorldFactor,
              widthPx * (0.65 + 0.5 * (si / segs)),
              r,
              g,
              b,
              wakeAlpha
            );
            prevX = cx;
            prevY = cy;
            prevZ3 = cz3;
          }
          // Blazing shell tip
          this.glowPointBatch.addPoint(
            prevX,
            prevY,
            prevZ3,
            Math.min(1, r + 0.2),
            Math.min(1, g + 0.2),
            Math.min(1, b + 0.2),
            Math.min(1, fade * 1.25)
          );
        } else if (s.k === 'burst') {
          const burstEnd = s.et ?? s.t + 0.5;
          const active = currentTime <= burstEnd;
          if (active) {
            const flicker = 0.65 + 0.35 * Math.abs(Math.sin(age * 42.0));
            this.glowPointBatch.addPoint(muzzleX, muzzleY, muzzleZ3, 1.0, 0.78, 0.32, flicker);
          }
          // Emit rapid tracer bolts along the firing line during the burst
          const stepT = 0.14;
          const firstIdx = Math.max(0, Math.floor((age - 0.65) / stepT));
          const lastIdx = Math.floor(Math.min(age, burstEnd - s.t) / stepT);
          for (let bi = firstIdx; bi <= lastIdx; bi++) {
            const boltAge = age - bi * stepT;
            if (boltAge < 0 || boltAge > 0.6) continue;
            const speed = 640;
            const hd = boltAge * speed;
            const td = Math.max(0, hd - 26);
            const bf = clamp(1 - boltAge / 0.6, 0, 1);
            this.ribbonBatch.addBillboardSegment(
              muzzleX + dx * td,
              muzzleY + dy * td,
              muzzleZ3 + dz3 * td,
              muzzleX + dx * hd,
              muzzleY + dy * hd,
              muzzleZ3 + dz3 * hd,
              this.camWorldX,
              this.camWorldY,
              this.camWorldZ,
              this.pixelToWorldFactor,
              0.78,
              1.0,
              0.82,
              0.38,
              bf * 0.62
            );
          }
        }
      }
    }

    // Events
    if (filters.showEvents && battle.events && battle.events.length > 0) {
      for (const ev of battle.events) {
        if (ev.t > currentTime) continue;
        if (tailSec != null && ev.t < minTime) continue;
        if (ev.type !== 'kill' && ev.type !== 'death' && ev.type !== 'capture') continue;
        if (focusActive) {
          if (!isFocusUid(ev.actor_uid) && !isFocusUid(ev.target_uid)) continue;
        } else if (ev.actor_uid || ev.target_uid) {
          const actorHidden = !ev.actor_uid || Boolean(filters.hiddenPlayerUids[ev.actor_uid]);
          const targetHidden = !ev.target_uid || Boolean(filters.hiddenPlayerUids[ev.target_uid]);
          if (actorHidden && targetHidden) continue;
        }

        const ey3 = Math.max(
          toY3(ev.y ?? groundBaseY, groundBaseY, altScale),
          this.getSurfaceY3(ev.x, ev.z, altScale)
        ) + 1.4;
        const proj = this.projectPoint(ev.x, ey3, -ev.z);
        if (!proj) continue;

        const isRecent = currentTime - ev.t <= 18;
        drawables.push({
          kind: 'event',
          ndcZ: proj.ndcZ,
          priority: 62,
          sx: proj.sx,
          sy: proj.sy,
          color: ev.type === 'death' ? COLOR_ENEMY : ev.type === 'capture' ? COLOR_CAPTURE : COLOR_AMBER,
          alpha: isRecent ? 1 : 0.68,
          eventType: ev.type,
          isHighlight: isRecent,
        });

        const title =
          ev.type === 'kill'
            ? `Уничтожение (${formatTime(ev.t)})`
            : ev.type === 'death'
              ? `Потеря техники (${formatTime(ev.t)})`
              : `Захват точки (${formatTime(ev.t)})`;
        const lines: string[] = [];
        if (ev.actor_name && ev.target_name) lines.push(`${ev.actor_name} → ${ev.target_name}`);
        else if (ev.actor_name) lines.push(ev.actor_name);
        if (ev.weapon) lines.push(`Оружие: ${ev.weapon}`);
        if (ev.text) lines.push(ev.text);
        lines.push(`Координаты: X ${Math.round(ev.x)} м, Z ${Math.round(ev.z)} м`);

        hitTargets.push({
          kind: 'event',
          screenX: proj.sx,
          screenY: proj.sy,
          radius: 10,
          title,
          lines,
          accentColor:
            ev.type === 'death' ? COLOR_ENEMY : ev.type === 'capture' ? COLOR_CAPTURE : COLOR_AMBER,
          jumpTime: ev.t,
          worldX: ev.x,
          worldY: ev.y ?? groundBaseY,
          worldZ: ev.z,
        });
      }
    }

    // Wrecks from events
    if (filters.showWrecks && battle.events && battle.events.length > 0) {
      for (const ev of battle.events) {
        if (ev.t > currentTime) continue;
        if (tailSec != null && ev.t < minTime) continue;
        if (ev.type !== 'kill' && ev.type !== 'death') continue;
        if (ev.x === 0 && ev.z === 0) continue;

        const victimUid = ev.target_uid || (ev.type === 'death' ? ev.actor_uid : '');
        const victimPlayer = victimUid ? playersByUid.get(victimUid) : undefined;
        const isVictimTarget = Boolean(victimUid && victimUid === targetUid);
        const isVictimSquad = isSquadmate(victimPlayer);
        const isVictimAlly = victimPlayer ? victimPlayer.team === targetTeam : false;

        if (focusActive) {
          if (!isFocusUid(victimUid) && !isFocusUid(ev.actor_uid)) continue;
        } else {
          if (victimPlayer && filters.hiddenPlayerUids[victimPlayer.uid]) continue;
          if (!isVictimTarget && victimPlayer) {
            if (isVictimAlly && !filters.showAllies) continue;
            if (!isVictimAlly && !filters.showEnemies) continue;
          }
        }

        let wreckVcRaw: string | undefined = victimPlayer?.vehicle_class;
        let wreckYaw: number | null = null;
        let wreckPitch: number | null = null;
        let wreckRoll: number | null = null;
        let wreckY = ev.y ?? groundBaseY;
        if (victimUid && battle.tracks[victimUid]?.length) {
          const atDeath = sampleTrackAtTime(battle.tracks[victimUid], Math.max(0, ev.t - 0.5));
          if (atDeath) {
            wreckVcRaw =
              atDeath.vehicleClass ||
              victimPlayer?.vehicle_classes?.[atDeath.vehicleIdx] ||
              wreckVcRaw;
            wreckYaw = atDeath.hullYaw;
            wreckPitch = atDeath.hullPitch;
            wreckRoll = atDeath.hullRoll;
            if (Number.isFinite(atDeath.y)) wreckY = atDeath.y;
          }
        }

        const wreckVc = normalizeVehicleClass(wreckVcRaw);
        if (!isVictimTarget && !focusActive) {
          const wreckIsAir = isAirVehicleClass(wreckVc);
          if (wreckIsAir && !filters.showAir) continue;
          if (!wreckIsAir && !filters.showGround) continue;
        }
        const wreckColor = isVictimSquad
          ? COLOR_SQUAD_WRECK
          : getWreckColor(isVictimTarget, isVictimAlly);
        const wreckIsAir = isAirVehicleClass(wreckVc);
        const wy3 = this.getEntityY3(
          ev.x,
          wreckY,
          ev.z,
          groundBaseY,
          altScale,
          wreckIsAir
        ) + (this.models3dEnabled ? 0.25 : 0.8);

        if (this.models3dEnabled) {
          const wreckHasAtt = wreckPitch != null && wreckRoll != null;
          const terrainNorm =
            !wreckHasAtt && !wreckIsAir && this.reliefEnabled && this.activeHeightfield.hasRelief
              ? this.activeHeightfield.sampleNormal(ev.x, ev.z, altScale, this.scratchNormal)
              : null;
          const wreckVehId = victimPlayer?.vehicles?.[0] || '';
          this.modelPool.upsertVehicle({
            key: `w:${victimUid || 'u'}:${ev.t.toFixed(1)}:${Math.round(ev.x)}`,
            vc: wreckVc,
            vehicleId: wreckVehId,
            colorHex: wreckColor,
            alive: false,
            isTarget: isVictimTarget,
            x3: ev.x,
            y3: wy3,
            z3: -ev.z,
            hullYaw: wreckYaw,
            lookYaw: null,
            pitchRad: wreckHasAtt ? wreckPitch! : 0,
            bankRad: wreckHasAtt ? wreckRoll! : 0,
            hasRealAttitude: wreckHasAtt,
            terrainNormal: terrainNorm,
            camDistance: this.camState.distance,
            pixelToWorldFactor: this.pixelToWorldFactor,
            timeSec: currentTime,
          });
        }

        const proj = this.projectPoint(ev.x, wy3, -ev.z);
        if (!proj) continue;

        drawables.push({
          kind: 'wreck',
          ndcZ: proj.ndcZ,
          priority: 42,
          sx: proj.sx,
          sy: proj.sy,
          color: wreckColor,
          alpha: 0.85,
          vc: wreckVc,
          isTarget: isVictimTarget,
          headingYaw: this.models3dEnabled
            ? null
            : this.projectHeadingYaw(ev.x, wy3, ev.z, wreckYaw),
          useModel3D: this.models3dEnabled,
        });

        const victimLabel = ev.target_name || victimPlayer?.name || 'Неизвестный';
        const lines = [
          `Класс: ${getVehicleClassLabelRu(wreckVc)}`,
          ev.actor_name ? `Уничтожил: ${ev.actor_name}` : '',
          ev.weapon ? `Оружие: ${ev.weapon}` : '',
          `Время гибели: ${formatTime(ev.t)}`,
          `X ${Math.round(ev.x)} м, Z ${Math.round(ev.z)} м`,
        ].filter(Boolean);

        hitTargets.push({
          kind: 'event',
          screenX: proj.sx,
          screenY: proj.sy,
          radius: 9,
          title: `Подбит: ${victimLabel}`,
          lines,
          accentColor: isVictimTarget
            ? COLOR_TARGET
            : isVictimSquad
              ? COLOR_SQUAD
              : isVictimAlly
                ? COLOR_ALLY
                : COLOR_ENEMY,
          jumpTime: ev.t,
          worldX: ev.x,
          worldY: wreckY,
          worldZ: ev.z,
        });
      }
    }

    void mapMeta;
  }

  private renderOverlayMode(
    overlay: OverlayResponse,
    filters: OverlayFilters,
    currentTime: number,
    mapScale: MapScale,
    groundBaseY: number,
    altScale: number,
    zones: MapZone[] | undefined,
    airfields: Airfield[] | undefined,
    helipads: Helipad[] | undefined,
    drawables: ProjectedDrawable[],
    hitTargets: HoverTarget[]
  ): void {
    const tailSec = filters.trailMode === 'tail' ? Math.max(1, filters.trailSeconds || 90) : null;
    const minTime = tailSec != null ? currentTime - tailSec : -Infinity;

    this.collectInfraOverlay(
      zones,
      null,
      airfields,
      helipads,
      filters.showZones,
      filters.showAirBases,
      groundBaseY,
      altScale,
      drawables,
      hitTargets
    );
    void mapScale;

    const tracks = overlay.player_tracks ?? [];
    const hoveredId = filters.hoveredSessionId;
    const sessionMeta = new Map<string, { color: string; index: number }>();
    for (let idx = 0; idx < tracks.length; idx++) {
      sessionMeta.set(tracks[idx].session_id, {
        color: getOverlayTrackColor(idx),
        index: idx,
      });
    }

    const drawIndices: number[] = [];
    for (let i = 0; i < tracks.length; i++) {
      if (tracks[i].session_id !== hoveredId) drawIndices.push(i);
    }
    for (let i = 0; i < tracks.length; i++) {
      if (tracks[i].session_id === hoveredId) drawIndices.push(i);
    }

    const useRibbonsForNormal = tracks.length <= 24;

    for (const idx of drawIndices) {
      const tr = tracks[idx];
      if (filters.hiddenSessionIds[tr.session_id]) continue;
      if (!tr.points || tr.points.length === 0) continue;

      const color = getOverlayTrackColor(idx);
      const isHovered = hoveredId === tr.session_id;
      const isDimmed = hoveredId !== null && !isHovered;

      // Full-battle ghost route
      if (filters.trailMode !== 'full' && filters.showFullGhost) {
        this.emitUnitTrail3D({
          points: tr.points,
          currentTime: Infinity,
          minTime: -Infinity,
          maxTime: Infinity,
          lastIndex: tr.points.length - 1,
          sampledX: 0,
          sampledY: 0,
          sampledZ: 0,
          sampledVehicleIdx: -1,
          vehicleClasses: tr.vehicle_classes,
          groundBaseY,
          altScale,
          colorHex: color,
          alpha: isDimmed ? 0.05 : isHovered ? 0.34 : 0.16,
          useRibbon: false,
          ribbonHalfWidthPx: 1,
          maxGapSec: 40,
          minJumpGround: 280,
          battleEnded: true,
          drawDrops: false,
          drawShadows: false,
          isDimmed: true,
        });
      }

      const sampled = sampleTrackAtTime(tr.points, currentTime);
      const lastPt = tr.points[tr.points.length - 1];
      const battleEnded = currentTime > lastPt.t + 2;
      const trailMaxT = filters.trailMode === 'full' ? Infinity : currentTime;
      const trailMinT = filters.trailMode === 'tail' ? minTime : -Infinity;
      const trailLastIdx = filters.trailMode === 'full' ? tr.points.length - 1 : sampled?.lastIndex ?? -1;

      if (trailLastIdx >= 0) {
        this.emitUnitTrail3D({
          points: tr.points,
          currentTime,
          minTime: trailMinT,
          maxTime: trailMaxT,
          lastIndex: trailLastIdx,
          sampledX: sampled?.x ?? lastPt.x,
          sampledY: sampled?.y ?? lastPt.y,
          sampledZ: sampled?.z ?? lastPt.z,
          sampledVehicleIdx: sampled?.vehicleIdx ?? lastPt.v,
          sampledVc: sampled?.vehicleClass,
          vehicleClasses: tr.vehicle_classes,
          groundBaseY,
          altScale,
          colorHex: color,
          alpha: isDimmed ? 0.18 : isHovered ? 1.0 : 0.88,
          useRibbon: isHovered || useRibbonsForNormal,
          ribbonHalfWidthPx: isHovered ? 1.7 : 1.15,
          maxGapSec: 40,
          minJumpGround: 280,
          battleEnded: filters.trailMode === 'full' || battleEnded,
          isDimmed,
        });
      }

      // Start ring
      const first = tr.points[0];
      if (
        (filters.trailMode === 'full' || first.t <= currentTime) &&
        (tailSec == null || first.t >= minTime)
      ) {
        const fy3 = toY3(first.y, groundBaseY, altScale) + 0.9;
        const projF = this.projectPoint(first.x, fy3, -first.z);
        if (projF) {
          drawables.push({
            kind: 'start_ring',
            ndcZ: projF.ndcZ,
            priority: 48,
            sx: projF.sx,
            sy: projF.sy,
            color,
            alpha: isDimmed ? 0.22 : 0.95,
            isHovered,
          });
        }
      }

      if (sampled && !battleEnded) {
        if (!sampled.alive && tailSec != null && findDeathTime(tr.points) < minTime) {
          continue;
        }
        const rawClass =
          sampled.vehicleClass ||
          tr.vehicle_classes?.[sampled.vehicleIdx] ||
          tr.vehicle_classes?.[0] ||
          'medium_tank';
        const vc = normalizeVehicleClass(rawClass);
        const isAir = isAirVehicleClass(vc);
        const altMeters = Number.isFinite(sampled.y)
          ? Math.max(0, sampled.y - (isAir ? this.activeWorldDatumY : groundBaseY))
          : 0;
        const sy3 = this.getEntityY3(
          sampled.x,
          sampled.y,
          sampled.z,
          groundBaseY,
          altScale,
          isAir
        ) + (this.models3dEnabled ? (isAir ? 0.8 : 0.25) : 0.9);
        const groundUnderY3 = this.getSurfaceY3(sampled.x, sampled.z, altScale) + Y_SHADOW;

        if (sampled.alive && (isAir || altMeters > 25)) {
          const [cr, cg, cb] = hexToLinearRGB(color);
          this.brightLineBatch.addSegment(
            sampled.x,
            sy3,
            -sampled.z,
            sampled.x,
            groundUnderY3,
            -sampled.z,
            cr,
            cg,
            cb,
            isDimmed ? 0.14 : 0.58
          );
          this.shadowPointBatch.addPoint(
            sampled.x,
            groundUnderY3 + 0.2,
            -sampled.z,
            cr,
            cg,
            cb,
            isDimmed ? 0.18 : 0.72
          );
        }

        let labelY3 = sy3;
        if (this.models3dEnabled) {
          let pitchRad = 0;
          let bankRad = 0;
          if (isAir && sampled.alive && tr.points.length >= 2) {
            const idx1 = Math.min(tr.points.length - 1, Math.max(0, sampled.lastIndex));
            const idx0 = Math.max(0, idx1 - 1);
            const p0 = tr.points[idx0];
            const p1 = tr.points[idx1];
            const dHoriz = Math.hypot(p1.x - p0.x, p1.z - p0.z);
            if (dHoriz > 1 && Number.isFinite(p0.y) && Number.isFinite(p1.y)) {
              pitchRad = clamp(Math.atan2((p1.y - p0.y) * Math.min(altScale, 2.2), dHoriz), -0.62, 0.62);
            }
            if (p0.hull_yaw != null && p1.hull_yaw != null && p1.t - p0.t > 0.05) {
              let dYaw = p1.hull_yaw - p0.hull_yaw;
              while (dYaw > Math.PI) dYaw -= Math.PI * 2;
              while (dYaw < -Math.PI) dYaw += Math.PI * 2;
              bankRad = clamp(-(dYaw / Math.max(0.15, p1.t - p0.t)) * 0.55, -0.58, 0.58);
            }
          }
          const terrainNorm =
            !isAir && this.reliefEnabled && this.activeHeightfield.hasRelief
              ? this.activeHeightfield.sampleNormal(sampled.x, sampled.z, altScale, this.scratchNormal)
              : null;
          const ovVehId = tr.vehicles?.[sampled.vehicleIdx] || tr.vehicles?.[0] || '';
          const modelH = this.modelPool.upsertVehicle({
            key: `ov:${tr.session_id}:${idx}`,
            vc,
            vehicleId: ovVehId,
            colorHex: color,
            alive: sampled.alive,
            isTarget: isHovered,
            x3: sampled.x,
            y3: sy3,
            z3: -sampled.z,
            hullYaw: sampled.hullYaw,
            lookYaw: sampled.lookYaw,
            pitchRad,
            bankRad,
            terrainNormal: terrainNorm,
            camDistance: this.camState.distance,
            pixelToWorldFactor: this.pixelToWorldFactor,
            timeSec: currentTime,
          });
          labelY3 = sy3 + modelH * 0.72;
        }

        const proj = this.projectPoint(sampled.x, this.models3dEnabled ? labelY3 : sy3, -sampled.z);
        const projCenter = this.models3dEnabled
          ? this.projectPoint(sampled.x, sy3 + 1.0, -sampled.z)
          : proj;
        if (proj && projCenter) {
          drawables.push({
            kind: 'player',
            ndcZ: projCenter.ndcZ,
            priority: isHovered ? 100 : 72,
            sx: proj.sx,
            sy: proj.sy,
            color,
            alpha: isDimmed ? 0.25 : 1,
            alive: sampled.alive,
            vc,
            isAir: isAir || altMeters > 25,
            isTarget: isHovered,
            isHovered,
            headingYaw: this.models3dEnabled
              ? null
              : this.projectHeadingYaw(sampled.x, sy3, sampled.z, sampled.hullYaw),
            label: isHovered || tracks.length <= 12 ? `#${idx + 1}` : undefined,
            altMeters: sampled.alive && (isAir || altMeters > 25) ? altMeters : undefined,
            useModel3D: this.models3dEnabled,
          });

          const vehName = tr.vehicles?.[sampled.vehicleIdx] || tr.vehicles?.[0] || '';
          const kdLine = `Киллы: ${tr.kills} (См: ${tr.deaths}${tr.assists ? `, Пом: ${tr.assists}` : ''}${tr.captures ? `, Захв: ${tr.captures}` : ''})`;
          hitTargets.push({
            kind: 'overlay_track',
            screenX: projCenter.sx,
            screenY: projCenter.sy,
            radius: 15,
            title: `Бой #${idx + 1} · ${shortSessionId(tr.session_id)}`,
            lines: [
              `${tr.player_name} · Команда ${tr.team}${tr.result === 'win' ? ' · Победа' : tr.result === 'loss' ? ' · Поражение' : ''}`,
              kdLine,
              vehName ? `Техника: ${formatVehicleName(vehName)}` : '',
              `Время: ${formatTime(currentTime)} / ${formatTime(tr.duration_sec || lastPt.t)}`,
            ].filter(Boolean),
            accentColor: color,
            worldX: sampled.x,
            worldY: sampled.y,
            worldZ: sampled.z,
          });
        }
      } else if (
        (filters.trailMode === 'full' || battleEnded) &&
        (tailSec == null || lastPt.t >= minTime)
      ) {
        const ly3 = toY3(lastPt.y, groundBaseY, altScale) + 0.9;
        const projL = this.projectPoint(lastPt.x, ly3, -lastPt.z);
        if (projL) {
          drawables.push({
            kind: 'end_diamond',
            ndcZ: projL.ndcZ,
            priority: isHovered ? 95 : 50,
            sx: projL.sx,
            sy: projL.sy,
            color,
            alpha: isDimmed ? 0.18 : battleEnded && filters.trailMode !== 'full' ? 0.58 : 0.92,
          });

          hitTargets.push({
            kind: 'overlay_track',
            screenX: projL.sx,
            screenY: projL.sy,
            radius: 10,
            title: `Бой #${idx + 1} · ${shortSessionId(tr.session_id)}`,
            lines: [
              `${tr.player_name} · Команда ${tr.team}${tr.result === 'win' ? ' · Победа' : tr.result === 'loss' ? ' · Поражение' : ''}`,
              `Киллы: ${tr.kills} · Смерти: ${tr.deaths}${tr.captures ? ` · Захваты: ${tr.captures}` : ''}`,
              `Длительность: ${formatTime(tr.duration_sec || lastPt.t)}`,
            ],
            accentColor: color,
            jumpTime: lastPt.t,
            worldX: lastPt.x,
            worldY: lastPt.y,
            worldZ: lastPt.z,
          });
        }
      }
    }

    // Overlay projectiles
    const renderedOverlayProjIds = new Set<string>();
    if (filters.showShotLines && overlay.projectiles && overlay.projectiles.length > 0) {
      const visibleProjs: OverlayProjectileTrack[] = [];
      for (const proj of overlay.projectiles) {
        renderedOverlayProjIds.add(`${proj.session_id}:${proj.id}`);
        if (!isProjectileAllowed(proj.kind, filters)) continue;
        if (filters.hiddenSessionIds[proj.session_id]) continue;
        if (filters.myActionsOnly && !proj.is_target_owner) continue;
        if (filters.trailMode !== 'full' && proj.launch_t > currentTime) continue;
        if (tailSec != null && Math.max(proj.launch_t, proj.end_t) < minTime) continue;
        if (!proj.points || proj.points.length < 2) continue;
        visibleProjs.push(proj);
      }

      visibleProjs.sort((a, b) => (a.session_id === hoveredId ? 1 : 0) - (b.session_id === hoveredId ? 1 : 0));

      for (const proj of visibleProjs) {
        const meta = sessionMeta.get(proj.session_id);
        const battleColor = meta?.color ?? COLOR_AMBER;
        const battleNum = meta ? `#${meta.index + 1}` : shortSessionId(proj.session_id);
        const isHovered = hoveredId === proj.session_id;
        const isDimmed = hoveredId !== null && !isHovered;

        this.emitProjectile3D(
          proj,
          currentTime,
          groundBaseY,
          altScale,
          battleColor,
          drawables,
          hitTargets,
          {
            baseAlpha: 0.62,
            isHovered,
            isDimmed,
            forceFull: filters.trailMode === 'full',
            battleLabel: `Бой ${battleNum}`,
            minActionTime: tailSec != null ? minTime : undefined,
          }
        );
      }
    }

    // Overlay unguided shot lines
    if (filters.showShotLines && filters.showGunShots && overlay.events && overlay.events.length > 0) {
      const shotEvents: OverlayEvent[] = [];
      for (const ev of overlay.events) {
        if (ev.type !== 'kill' || !ev.has_actor_pos) continue;
        if (ev.projectile_id && renderedOverlayProjIds.has(`${ev.session_id}:${ev.projectile_id}`)) continue;
        if (filters.hiddenSessionIds[ev.session_id]) continue;
        const isMyKill = Boolean(ev.is_target_actor);
        const isMyDeath = Boolean(ev.is_target_victim);
        if (filters.myActionsOnly && !isMyKill && !isMyDeath) continue;
        if (filters.trailMode !== 'full' && (ev.launch_t ?? ev.t) > currentTime) continue;
        if (tailSec != null && ev.t < minTime) continue;
        shotEvents.push(ev);
      }

      shotEvents.sort((a, b) => (a.session_id === hoveredId ? 1 : 0) - (b.session_id === hoveredId ? 1 : 0));

      for (const ev of shotEvents) {
        const meta = sessionMeta.get(ev.session_id);
        const battleColor = meta?.color ?? COLOR_AMBER;
        const battleNum = meta ? `#${meta.index + 1}` : shortSessionId(ev.session_id);
        const isHovered = hoveredId === ev.session_id;
        const isDimmed = hoveredId !== null && !isHovered;
        const color = ev.is_target_victim ? COLOR_ENEMY : battleColor;

        this.emitShotArc3D(ev, currentTime, groundBaseY, altScale, color, drawables, hitTargets, {
          baseAlpha: 0.6,
          isHovered,
          isDimmed,
          battleLabel: `Бой ${battleNum}`,
        });
      }
    }

    // Overlay events
    if (filters.showEvents && overlay.events && overlay.events.length > 0) {
      for (const ev of overlay.events) {
        if (filters.hiddenSessionIds[ev.session_id]) continue;
        if (ev.type !== 'kill' && ev.type !== 'death' && ev.type !== 'capture') continue;
        const isMyKill = ev.type === 'kill' && Boolean(ev.is_target_actor);
        const isMyDeath =
          (ev.type === 'kill' && Boolean(ev.is_target_victim)) ||
          (ev.type === 'death' && Boolean(ev.is_target_victim));
        const isMyCapture = ev.type === 'capture' && Boolean(ev.is_target_actor);
        if (filters.myActionsOnly && !isMyKill && !isMyDeath && !isMyCapture) continue;
        if (filters.trailMode !== 'full' && ev.t > currentTime) continue;
        if (tailSec != null && ev.t < minTime) continue;

        const ey3 = Math.max(
          toY3(ev.y ?? groundBaseY, groundBaseY, altScale),
          this.getSurfaceY3(ev.x, ev.z, altScale)
        ) + 1.4;
        const proj = this.projectPoint(ev.x, ey3, -ev.z);
        if (!proj) continue;

        const meta = sessionMeta.get(ev.session_id);
        const battleColor = meta?.color ?? COLOR_AMBER;
        const battleNum = meta ? `#${meta.index + 1}` : shortSessionId(ev.session_id);
        const isHovered = hoveredId === ev.session_id;
        const isDimmed = hoveredId !== null && !isHovered;
        const isRecent = Math.abs(currentTime - ev.t) <= 8;

        drawables.push({
          kind: 'overlay_event',
          ndcZ: proj.ndcZ,
          priority: isHovered ? 92 : 64,
          sx: proj.sx,
          sy: proj.sy,
          color: battleColor,
          alpha: isDimmed ? 0.16 : isRecent ? 1 : 0.9,
          eventType: ev.type,
          isMyKill,
          isMyDeath,
          isMyCapture,
          isHighlight: isRecent,
          isHovered,
        });

        const lines: string[] = [
          `Бой ${battleNum} (${shortSessionId(ev.session_id)}) · ${formatTime(ev.t)}`,
        ];
        if (ev.actor_name && ev.target_name) lines.push(`${ev.actor_name} → ${ev.target_name}`);
        else if (ev.actor_name) lines.push(ev.actor_name);
        if (ev.weapon) lines.push(`Оружие: ${formatVehicleName(ev.weapon)}`);
        if (ev.text) lines.push(ev.text);

        hitTargets.push({
          kind: 'event',
          screenX: proj.sx,
          screenY: proj.sy,
          radius: 9,
          title: isMyKill
            ? `Мой килл (${battleNum})`
            : isMyDeath
              ? `Моя смерть (${battleNum})`
              : ev.type === 'capture'
                ? `Захват точки (${battleNum})`
                : ev.type === 'kill'
                  ? 'Уничтожение'
                  : 'Событие',
          lines,
          accentColor: isMyDeath ? COLOR_ENEMY : isMyCapture ? COLOR_CAPTURE : battleColor,
          jumpTime: ev.t,
          worldX: ev.x,
          worldY: ev.y ?? groundBaseY,
          worldZ: ev.z,
        });
      }
    }
  }

  private collectInfraOverlay(
    zones: MapZone[] | undefined,
    zoneOwnership: Map<string, number> | null,
    airfields: Airfield[] | undefined,
    helipads: Helipad[] | undefined,
    showZones: boolean,
    showAirBases: boolean,
    groundBaseY: number,
    altScale: number,
    drawables: ProjectedDrawable[],
    hitTargets: HoverTarget[]
  ): void {
    const tankSpan = Math.max(
      100,
      this.worldTankBounds.map_max[0] - this.worldTankBounds.map_min[0],
      this.worldTankBounds.map_max[1] - this.worldTankBounds.map_min[1]
    );
    const showHeliLabel =
      this.camState.distance > tankSpan * 1.8 || this.camState.distance < tankSpan * 0.9;

    if (showZones && zones) {
      for (const z of zones) {
        if (z.kind === 'capture') {
          const owner = zoneOwnership?.get(z.id) ?? z.team ?? 0;
          const badgeStroke =
            owner === 1 ? COLOR_TEAM1 : owner === 2 ? COLOR_TEAM2 : COLOR_NEUTRAL;
          const ownerLabel =
            owner === 1
              ? 'Команда 1 (Синие)'
              : owner === 2
                ? 'Команда 2 (Красные)'
                : 'Нейтральная';
          const badgeY = this.getSurfaceY3(z.x, z.z, altScale) + Math.min(80, 14 * Math.min(altScale, 3));
          const proj = this.projectPoint(z.x, badgeY, -z.z);
          if (!proj) continue;

          drawables.push({
            kind: 'zone',
            ndcZ: proj.ndcZ,
            priority: 30,
            sx: proj.sx,
            sy: proj.sy,
            color: badgeStroke,
            alpha: 1,
            label: z.id,
            team: owner,
          });

          hitTargets.push({
            kind: 'zone',
            screenX: proj.sx,
            screenY: proj.sy,
            radius: 14,
            title: `Точка захвата ${z.id}`,
            lines: [
              `Контроль: ${ownerLabel}`,
              `Координаты: X ${Math.round(z.x)} м, Z ${Math.round(z.z)} м`,
            ],
            accentColor: badgeStroke,
            worldX: z.x,
            worldY: groundBaseY,
            worldZ: z.z,
          });
        } else if (z.kind === 'spawn_t1' || z.kind === 'spawn_t2') {
          const isT1 = z.kind === 'spawn_t1' || z.team === 1;
          const proj = this.projectPoint(z.x, this.getSurfaceY3(z.x, z.z, altScale) + 4, -z.z);
          if (!proj) continue;
          drawables.push({
            kind: 'spawn',
            ndcZ: proj.ndcZ,
            priority: 20,
            sx: proj.sx,
            sy: proj.sy,
            color: isT1 ? COLOR_ALLY : COLOR_ENEMY,
            alpha: 0.92,
            label: z.id || (isT1 ? 'T1' : 'T2'),
          });
        }
      }
    }

    if (showAirBases) {
      if (airfields) {
        for (const af of airfields) {
          const proj = this.projectPoint(af.x, this.getSurfaceY3(af.x, af.z, altScale) + 8, -af.z);
          if (!proj) continue;
          const teamColor = af.team === 1 ? COLOR_TEAM1 : af.team === 2 ? COLOR_TEAM2 : '#cbd5e1';
          const label = af.team === 1 ? 'ВПП К1' : af.team === 2 ? 'ВПП К2' : 'ВПП';

          drawables.push({
            kind: 'airfield',
            ndcZ: proj.ndcZ,
            priority: 25,
            sx: proj.sx,
            sy: proj.sy,
            color: teamColor,
            alpha: 1,
            label,
          });

          hitTargets.push({
            kind: 'airfield',
            screenX: proj.sx,
            screenY: proj.sy,
            radius: 18,
            title: `Аэродром ${af.id || label}`,
            lines: [
              `Команда ${af.team}${af.team === 1 ? ' (Синие)' : af.team === 2 ? ' (Красные)' : ''}`,
              af.length ? `Длина ВПП: ${Math.round(af.length)} м` : '',
              af.rank_tier ? `Ранг: ${af.rank_tier}` : '',
              `X ${Math.round(af.x)} м, Z ${Math.round(af.z)} м`,
            ].filter(Boolean),
            accentColor: teamColor,
            worldX: af.x,
            worldY: groundBaseY,
            worldZ: af.z,
          });
        }
      }

      if (helipads) {
        for (const hp of helipads) {
          const proj = this.projectPoint(hp.x, this.getSurfaceY3(hp.x, hp.z, altScale) + 6, -hp.z);
          if (!proj) continue;
          const teamColor = hp.team === 1 ? COLOR_TEAM1 : hp.team === 2 ? COLOR_TEAM2 : '#cbd5e1';

          drawables.push({
            kind: 'helipad',
            ndcZ: proj.ndcZ,
            priority: 26,
            sx: proj.sx,
            sy: proj.sy,
            color: teamColor,
            alpha: 1,
            subLabel: showHeliLabel ? `Вертодром К${hp.team}` : undefined,
          });

          hitTargets.push({
            kind: 'helipad',
            screenX: proj.sx,
            screenY: proj.sy,
            radius: 12,
            title: `Вертодром К${hp.team}`,
            lines: [
              `Тип: ${hp.far ? 'Дальний' : 'Ближний'}`,
              `Команда ${hp.team}${hp.team === 1 ? ' (Синие)' : hp.team === 2 ? ' (Красные)' : ''}`,
              `X ${Math.round(hp.x)} м, Z ${Math.round(hp.z)} м`,
            ],
            accentColor: teamColor,
            worldX: hp.x,
            worldY: groundBaseY,
            worldZ: hp.z,
          });
        }
      }
    }
  }

  private drawRulerOverlay2D(
    ctx: CanvasRenderingContext2D,
    ruler: RulerState | undefined,
    groundBaseY: number,
    altScale: number
  ): void {
    if (!ruler?.active || !ruler.p1) return;

    const drawBadge = (sx: number, sy: number, text: string, strokeColor: string) => {
      ctx.save();
      ctx.beginPath();
      ctx.arc(sx, sy, 10, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(11, 18, 32, 0.94)';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = strokeColor;
      ctx.stroke();

      ctx.font = '800 10.5px ui-sans-serif, system-ui, sans-serif';
      ctx.fillStyle = strokeColor;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, sx, sy + 0.5);
      ctx.restore();
    };

    const p1 = ruler.p1;
    const y1 = toY3(p1.y, groundBaseY, altScale) + 1.5;
    const pp1 = this.projectPoint(p1.x, y1, -p1.z);

    if (ruler.p2) {
      const p2 = ruler.p2;
      const y2 = toY3(p2.y, groundBaseY, altScale) + 1.5;
      const pp2 = this.projectPoint(p2.x, y2, -p2.z);

      if (pp1) drawBadge(pp1.sx, pp1.sy, 'A', '#22d3ee');
      if (pp2) drawBadge(pp2.sx, pp2.sy, 'B', '#fde047');

      const midX = (p1.x + p2.x) * 0.5;
      const midY = (y1 + y2) * 0.5;
      const midZ = (p1.z + p2.z) * 0.5;
      const pm =
        this.projectPoint(midX, midY, -midZ) ??
        (pp1 && pp2 ? { sx: (pp1.sx + pp2.sx) * 0.5, sy: (pp1.sy + pp2.sy) * 0.5, ndcZ: 0 } : null);

      if (pm) {
        const dx = p2.x - p1.x;
        const dz = p2.z - p1.z;
        const dH = p2.y - p1.y;
        const horizDist = Math.hypot(dx, dz);
        const dist3D = Math.hypot(dx, dH, dz);
        const bearingDeg = Math.round(((Math.atan2(dx, dz) * 180) / Math.PI + 360) % 360);
        const hasVert = Math.abs(dH) >= 5;
        const elevDeg = Math.round((Math.atan2(dH, Math.max(0.001, horizDist)) * 180) / Math.PI);

        const line1 = `${formatMeters(horizDist)} · ${bearingDeg}°`;
        const line2 = hasVert
          ? `3D: ${formatMeters(dist3D)} · ΔH: ${dH >= 0 ? '+' : ''}${Math.round(dH)} м · Угол: ${elevDeg}°`
          : '';

        ctx.save();
        ctx.font = '700 11.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        let maxW = ctx.measureText(line1).width;
        if (line2) {
          ctx.font = '600 10.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
          maxW = Math.max(maxW, ctx.measureText(line2).width);
        }

        const padX = 9;
        const padY = 5;
        const boxW = maxW + padX * 2;
        const boxH = hasVert ? 38 : 23;
        const bx = clamp(pm.sx - boxW * 0.5, 10, Math.max(10, this.width - boxW - 10));
        const by = clamp(pm.sy - boxH - 12, 10, Math.max(10, this.height - boxH - 10));

        ctx.fillStyle = 'rgba(8, 12, 20, 0.92)';
        ctx.strokeStyle = 'rgba(34, 211, 238, 0.78)';
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.roundRect(bx, by, boxW, boxH, 6);
        ctx.fill();
        ctx.stroke();

        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.font = '700 11.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        ctx.fillStyle = '#f8fafc';
        ctx.fillText(line1, bx + boxW * 0.5, by + padY);

        if (line2) {
          ctx.font = '600 10.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
          ctx.fillStyle = '#fde047';
          ctx.fillText(line2, bx + boxW * 0.5, by + padY + 16);
        }
        ctx.restore();
      }
    } else if (pp1) {
      drawBadge(pp1.sx, pp1.sy, 'A', '#22d3ee');
    }
  }

  private drawOverlay2D(
    drawables: ProjectedDrawable[],
    hitTargets: HoverTarget[],
    cursorScreen: { x: number; y: number } | null,
    tankBounds: MapBounds,
    ruler: RulerState | undefined,
    groundBaseY: number,
    altScale: number
  ): void {
    const ctx = this.overlayCtx;
    if (!ctx) return;

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    // Back-to-front depth sort (largest NDC z first, then lower priority first)
    drawables.sort((a, b) => {
      if (Math.abs(b.ndcZ - a.ndcZ) > 0.00025) return b.ndcZ - a.ndcZ;
      return a.priority - b.priority;
    });

    for (const d of drawables) {
      ctx.save();
      ctx.globalAlpha = d.alpha;

      switch (d.kind) {
        case 'zone': {
          const r = 11.5;
          ctx.beginPath();
          ctx.moveTo(d.sx, d.sy - r);
          ctx.lineTo(d.sx + r, d.sy);
          ctx.lineTo(d.sx, d.sy + r);
          ctx.lineTo(d.sx - r, d.sy);
          ctx.closePath();
          ctx.fillStyle =
            d.team === 1
              ? 'rgba(10, 32, 54, 0.94)'
              : d.team === 2
                ? 'rgba(56, 14, 20, 0.94)'
                : 'rgba(12, 18, 28, 0.92)';
          ctx.fill();
          ctx.lineWidth = 1.8;
          ctx.strokeStyle = d.color;
          ctx.stroke();

          ctx.font = '800 11px ui-sans-serif, system-ui, sans-serif';
          ctx.fillStyle = d.team === 1 ? '#7dd3fc' : d.team === 2 ? '#fca5a5' : COLOR_NEUTRAL;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(d.label || '', d.sx, d.sy + 0.5);
          break;
        }

        case 'spawn': {
          ctx.beginPath();
          ctx.moveTo(d.sx, d.sy - 6);
          ctx.lineTo(d.sx + 6, d.sy + 5);
          ctx.lineTo(d.sx - 6, d.sy + 5);
          ctx.closePath();
          ctx.fillStyle = d.color;
          ctx.fill();
          ctx.strokeStyle = '#090d14';
          ctx.lineWidth = 1.2;
          ctx.stroke();

          if (d.label) {
            ctx.font = '600 9px ui-monospace, monospace';
            ctx.fillStyle = 'rgba(226, 232, 240, 0.85)';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'top';
            ctx.fillText(d.label, d.sx, d.sy + 7);
          }
          break;
        }

        case 'airfield': {
          const text = d.label || 'ВПП';
          ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
          const w = ctx.measureText(text).width + 8;
          drawPill(ctx, d.sx - w * 0.5, d.sy - 12, text, d.color, 'rgba(9, 14, 22, 0.88)', d.color);
          break;
        }

        case 'helipad': {
          ctx.beginPath();
          ctx.arc(d.sx, d.sy, 8.8, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(10, 16, 26, 0.94)';
          ctx.fill();
          ctx.lineWidth = 1.8;
          ctx.strokeStyle = d.color;
          ctx.stroke();

          ctx.font = '800 10.5px ui-sans-serif, system-ui, sans-serif';
          ctx.fillStyle = d.color;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('H', d.sx, d.sy + 0.5);

          if (d.subLabel) {
            ctx.font = '600 9.5px ui-sans-serif, system-ui, sans-serif';
            ctx.fillStyle = 'rgba(226, 232, 240, 0.86)';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'top';
            ctx.fillText(d.subLabel, d.sx, d.sy + 11);
          }
          break;
        }

        case 'start_ring': {
          ctx.beginPath();
          ctx.arc(d.sx, d.sy, d.isHovered ? 5.5 : 4.2, 0, Math.PI * 2);
          ctx.fillStyle = '#090d14';
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = d.color;
          ctx.stroke();
          break;
        }

        case 'end_diamond': {
          const r = 5.5;
          ctx.beginPath();
          ctx.moveTo(d.sx, d.sy - r);
          ctx.lineTo(d.sx + r, d.sy);
          ctx.lineTo(d.sx, d.sy + r);
          ctx.lineTo(d.sx - r, d.sy);
          ctx.closePath();
          ctx.fillStyle = d.color;
          ctx.fill();
          ctx.lineWidth = 1.4;
          ctx.strokeStyle = '#090d14';
          ctx.stroke();
          break;
        }

        case 'event': {
          drawEventIcon2D(ctx, d.sx, d.sy, d.eventType || 'kill', Boolean(d.isHighlight), d.alpha);
          break;
        }

        case 'overlay_event': {
          if (d.isHighlight) {
            ctx.beginPath();
            ctx.arc(d.sx, d.sy, 12, 0, Math.PI * 2);
            ctx.fillStyle = d.isMyDeath ? 'rgba(239, 68, 68, 0.25)' : 'rgba(251, 191, 36, 0.22)';
            ctx.fill();
            ctx.lineWidth = 1.6;
            ctx.strokeStyle = d.isMyDeath ? COLOR_ENEMY : d.color;
            ctx.stroke();
          }

          if (d.isMyKill) {
            ctx.beginPath();
            ctx.arc(d.sx, d.sy, d.isHighlight || d.isHovered ? 6.4 : 5.2, 0, Math.PI * 2);
            ctx.fillStyle = d.color;
            ctx.fill();
            ctx.lineWidth = 1.6;
            ctx.strokeStyle = '#090d14';
            ctx.stroke();

            ctx.beginPath();
            ctx.moveTo(d.sx - 3, d.sy);
            ctx.lineTo(d.sx + 3, d.sy);
            ctx.moveTo(d.sx, d.sy - 3);
            ctx.lineTo(d.sx, d.sy + 3);
            ctx.stroke();
          } else if (d.isMyDeath) {
            ctx.beginPath();
            ctx.arc(d.sx, d.sy, d.isHighlight || d.isHovered ? 7.2 : 6.0, 0, Math.PI * 2);
            ctx.fillStyle = 'rgba(15, 10, 14, 0.92)';
            ctx.fill();
            ctx.lineWidth = 2.0;
            ctx.strokeStyle = d.color;
            ctx.stroke();

            ctx.strokeStyle = COLOR_ENEMY;
            ctx.lineWidth = 2.0;
            ctx.beginPath();
            ctx.moveTo(d.sx - 3.4, d.sy - 3.4);
            ctx.lineTo(d.sx + 3.4, d.sy + 3.4);
            ctx.moveTo(d.sx + 3.4, d.sy - 3.4);
            ctx.lineTo(d.sx - 3.4, d.sy + 3.4);
            ctx.stroke();
          } else if (d.isMyCapture) {
            ctx.beginPath();
            ctx.arc(d.sx, d.sy, 6, 0, Math.PI * 2);
            ctx.fillStyle = COLOR_CAPTURE;
            ctx.fill();
            ctx.lineWidth = 1.8;
            ctx.strokeStyle = d.color;
            ctx.stroke();
          } else {
            drawEventIcon2D(ctx, d.sx, d.sy, d.eventType || 'kill', Boolean(d.isHighlight), 0.85);
          }
          break;
        }

        case 'wreck': {
          if (!d.useModel3D) {
            drawVehicleIconCanvas(
              ctx,
              d.sx,
              d.sy,
              d.vc || 'medium_tank',
              d.color,
              d.headingYaw ?? null,
              Boolean(d.isTarget),
              true
            );
          }
          break;
        }

        case 'proj_launch': {
          const r = 4.6;
          ctx.beginPath();
          ctx.moveTo(d.sx, d.sy - r);
          ctx.lineTo(d.sx + r, d.sy);
          ctx.lineTo(d.sx, d.sy + r);
          ctx.lineTo(d.sx - r, d.sy);
          ctx.closePath();
          ctx.fillStyle = 'rgba(9, 14, 22, 0.92)';
          ctx.fill();
          ctx.lineWidth = 1.7;
          ctx.strokeStyle = d.color;
          ctx.stroke();
          break;
        }

        case 'proj_impact': {
          ctx.beginPath();
          ctx.arc(d.sx, d.sy, 3.8, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(9, 14, 22, 0.88)';
          ctx.fill();
          ctx.lineWidth = 1.4;
          ctx.strokeStyle = d.color;
          ctx.stroke();

          const c = 2.4;
          ctx.beginPath();
          ctx.moveTo(d.sx - c, d.sy - c);
          ctx.lineTo(d.sx + c, d.sy + c);
          ctx.moveTo(d.sx + c, d.sy - c);
          ctx.lineTo(d.sx - c, d.sy + c);
          ctx.stroke();
          break;
        }

        case 'proj_head': {
          if (!d.useModel3D) {
            ctx.beginPath();
            ctx.arc(d.sx, d.sy, 6.5, 0, Math.PI * 2);
            ctx.fillStyle = d.color;
            ctx.globalAlpha = d.alpha * 0.3;
            ctx.fill();

            ctx.globalAlpha = d.alpha;
            ctx.beginPath();
            ctx.arc(d.sx, d.sy, 3.0, 0, Math.PI * 2);
            ctx.fillStyle = '#ffffff';
            ctx.fill();
            ctx.lineWidth = 1.6;
            ctx.strokeStyle = d.color;
            ctx.stroke();

            if (d.screenAngle != null && Number.isFinite(d.screenAngle)) {
              ctx.save();
              ctx.translate(d.sx, d.sy);
              ctx.rotate(d.screenAngle);
              ctx.fillStyle = '#ffffff';
              ctx.strokeStyle = d.color;
              ctx.lineWidth = 1.2;
              ctx.beginPath();
              ctx.moveTo(8.5, 0);
              ctx.lineTo(2.5, -3.2);
              ctx.lineTo(4.0, 0);
              ctx.lineTo(2.5, 3.2);
              ctx.closePath();
              ctx.fill();
              ctx.stroke();
              ctx.restore();
            }
          }

          if (d.altMeters != null && d.altMeters > 25) {
            drawPill(
              ctx,
              d.sx + 9,
              d.sy - 8,
              `H ${Math.round(d.altMeters)} м`,
              '#fde68a',
              'rgba(9, 14, 22, 0.86)'
            );
          }
          break;
        }

        case 'shot_origin': {
          if (d.isAir) {
            const r = 4.5;
            ctx.beginPath();
            ctx.moveTo(d.sx, d.sy - r);
            ctx.lineTo(d.sx + r, d.sy);
            ctx.lineTo(d.sx, d.sy + r);
            ctx.lineTo(d.sx - r, d.sy);
            ctx.closePath();
          } else {
            ctx.beginPath();
            ctx.arc(d.sx, d.sy, 3.2, 0, Math.PI * 2);
          }
          ctx.fillStyle = 'rgba(9, 14, 22, 0.92)';
          ctx.fill();
          ctx.lineWidth = 1.7;
          ctx.strokeStyle = d.color;
          ctx.stroke();
          break;
        }

        case 'shot_head': {
          ctx.beginPath();
          ctx.arc(d.sx, d.sy, 6.2, 0, Math.PI * 2);
          ctx.fillStyle = d.color;
          ctx.globalAlpha = d.alpha * 0.28;
          ctx.fill();

          ctx.globalAlpha = d.alpha;
          ctx.beginPath();
          ctx.arc(d.sx, d.sy, 3.2, 0, Math.PI * 2);
          ctx.fillStyle = '#ffffff';
          ctx.fill();
          ctx.lineWidth = 1.6;
          ctx.strokeStyle = d.color;
          ctx.stroke();
          break;
        }

        case 'player': {
          if (!d.useModel3D) {
            drawVehicleIconCanvas(
              ctx,
              d.sx,
              d.sy,
              d.vc || 'medium_tank',
              d.color,
              d.headingYaw ?? null,
              Boolean(d.isTarget),
              !d.alive
            );
          }

          if (d.alive) {
            let nextX = d.useModel3D ? d.sx - 18 : d.sx + (d.isTarget ? 15 : 11);
            const ly = d.useModel3D ? d.sy - 16 : d.sy - 11;
            if (d.label) {
              const font = d.isTarget
                ? '700 11px ui-sans-serif, system-ui, sans-serif'
                : '500 10px ui-sans-serif, system-ui, sans-serif';
              const w = drawPill(
                ctx,
                nextX - 3,
                ly,
                d.label,
                d.isTarget ? '#fde68a' : d.color === COLOR_SQUAD ? '#86efac' : '#e2e8f0',
                'rgba(8, 12, 18, 0.84)',
                undefined,
                font
              );
              nextX += w + 1;
            }
            if (d.altMeters != null && d.altMeters > 25) {
              drawPill(
                ctx,
                nextX - 3,
                ly,
                `H ${Math.round(d.altMeters)} м`,
                '#bae6fd',
                'rgba(8, 14, 24, 0.86)',
                'rgba(56, 189, 248, 0.4)'
              );
            }
          }
          break;
        }
      }

      ctx.restore();
    }

    // Auto-show "Танковая зона" pill when zoomed out
    const tankSpan = Math.max(
      100,
      tankBounds.map_max[0] - tankBounds.map_min[0],
      tankBounds.map_max[1] - tankBounds.map_min[1]
    );
    if (this.camState.distance > tankSpan * 2.2) {
      const tcx = (tankBounds.map_min[0] + tankBounds.map_max[0]) * 0.5;
      const tczNorth = tankBounds.map_max[1];
      const projTz = this.projectPoint(tcx, Y_AREA_FILL + 1.0, -tczNorth);
      if (projTz) {
        const text = 'Танковая зона';
        ctx.save();
        ctx.font = '700 10px ui-sans-serif, system-ui, sans-serif';
        const w = ctx.measureText(text).width + 8;
        drawPill(
          ctx,
          projTz.sx - w * 0.5,
          projTz.sy - 11,
          text,
          '#fde68a',
          'rgba(15, 23, 42, 0.88)',
          'rgba(251, 191, 36, 0.6)',
          '700 10px ui-sans-serif, system-ui, sans-serif'
        );
        ctx.restore();
      }
    }

    // 3D Ruler endpoint badges and measurement readout pill
    this.drawRulerOverlay2D(ctx, ruler, groundBaseY, altScale);

    // Hover tooltip
    if (cursorScreen) {
      const best = findHoverTarget(cursorScreen.x, cursorScreen.y, hitTargets);
      if (best) {
        drawHoverTooltip2D(ctx, best, this.width, this.height);
      }
    }

    // Top-left HUD chip (world cursor coordinates + pitch + altitude scale)
    this.drawHudAndCompass(ctx, cursorScreen);
  }

  private drawHudAndCompass(
    ctx: CanvasRenderingContext2D,
    cursorScreen: { x: number; y: number } | null
  ): void {
    ctx.save();

    let coordText = 'Курсор вне карты';
    if (cursorScreen) {
      const hit = this.raycastGroundWorld(cursorScreen.x, cursorScreen.y);
      if (hit) {
        const sx = hit.x >= 0 ? `+${Math.round(hit.x)}` : `${Math.round(hit.x)}`;
        const sz = hit.z >= 0 ? `+${Math.round(hit.z)}` : `${Math.round(hit.z)}`;
        const sy =
          this.reliefEnabled && this.activeHeightfield.hasRelief
            ? `  Y: ${Math.round(hit.y)} м`
            : '';
        coordText = `X: ${sx} м  Z: ${sz} м${sy}`;
      }
    }

    const pitchDeg = Math.round((this.camState.pitch * 180) / Math.PI);
    const chipText = `${coordText}  |  Наклон: ${pitchDeg}°`;

    ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    const chipW = Math.max(250, ctx.measureText(chipText).width + 20);
    const chipX = 14;
    const chipY = 52;

    ctx.fillStyle = 'rgba(9, 14, 22, 0.84)';
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(chipX, chipY, chipW, 25, 6);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#cbd5e1';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(chipText, chipX + 10, chipY + 13);

    // Authentic War Thunder Player-Action Sight & Aim HUD (mode === 'player')
    if (this.cameraMode === 'player' && this.activeFollowedPose) {
      const pose = this.activeFollowedPose;
      const pc = pose.playerCam;
      const pMode = pc?.mode ?? 0;
      const mx = this.width * 0.5;
      const my = this.height * 0.5;
      const minDim = Math.min(this.width, this.height);
      const zoomX = pc ? Math.max(1, pc.zoom / 1.19) : 1;

      ctx.save();
      if (pMode === 1) {
        // Gunner Sight (Прицел наводчика): circular optic vignette + WT stadia & elevation ladder
        const r = minDim * 0.45;
        ctx.fillStyle = 'rgba(2, 4, 8, 0.92)';
        ctx.beginPath();
        ctx.rect(0, 0, this.width, this.height);
        ctx.arc(mx, my, r, 0, Math.PI * 2, true);
        ctx.fill('evenodd');

        ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(mx, my, r, 0, Math.PI * 2);
        ctx.stroke();

        ctx.strokeStyle = 'rgba(15, 23, 42, 0.92)';
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        ctx.moveTo(mx - r, my);
        ctx.lineTo(mx + r, my);
        ctx.moveTo(mx, my - r);
        ctx.lineTo(mx, my + r);
        ctx.stroke();

        ctx.strokeStyle = 'rgba(248, 250, 252, 0.85)';
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.moveTo(mx - r, my);
        ctx.lineTo(mx + r, my);
        ctx.moveTo(mx, my - r * 0.65);
        ctx.lineTo(mx, my + r);
        for (let k = -6; k <= 6; k++) {
          if (k === 0) continue;
          const tx = mx + k * (r * 0.11);
          const th = Math.abs(k) % 2 === 0 ? 7 : 4;
          ctx.moveTo(tx, my - th);
          ctx.lineTo(tx, my + th);
        }
        for (let k = 1; k <= 4; k++) {
          const ty = my + k * (r * 0.15);
          const tw = k % 2 === 0 ? 18 : 11;
          ctx.moveTo(mx - tw, ty);
          ctx.lineTo(mx + tw, ty);
        }
        ctx.stroke();

        ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        ctx.fillStyle = 'rgba(248, 250, 252, 0.82)';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        for (let k = 1; k <= 4; k++) {
          ctx.fillText(String(k * 4), mx + (k % 2 === 0 ? 22 : 15), my + k * (r * 0.15));
        }
      } else if (pMode === 2) {
        // Binoculars (Бинокль): twin overlapping lens mask + bearing scale
        const r = minDim * 0.41;
        const sep = r * 0.52;
        ctx.fillStyle = 'rgba(2, 4, 8, 0.94)';
        ctx.beginPath();
        ctx.rect(0, 0, this.width, this.height);
        ctx.moveTo(mx - sep + r, my);
        ctx.arc(mx - sep, my, r, 0, Math.PI * 2, true);
        ctx.moveTo(mx + sep + r, my);
        ctx.arc(mx + sep, my, r, 0, Math.PI * 2, true);
        ctx.fill('evenodd');

        ctx.strokeStyle = 'rgba(226, 232, 240, 0.72)';
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.moveTo(mx - r * 0.9, my);
        ctx.lineTo(mx + r * 0.9, my);
        ctx.moveTo(mx, my - 26);
        ctx.lineTo(mx, my + 26);
        for (let k = -8; k <= 8; k++) {
          if (k === 0) continue;
          const tx = mx + k * (r * 0.09);
          const th = Math.abs(k) % 2 === 0 ? 7 : 3.5;
          ctx.moveTo(tx, my - th);
          ctx.lineTo(tx, my + th);
        }
        ctx.stroke();
      } else if (pMode === 3 || pMode === 4) {
        // Commander CITV / Targeting Pod optic frame
        const fw = Math.min(this.width * 0.52, 420);
        const fh = Math.min(this.height * 0.52, 300);
        const c = 26;
        ctx.strokeStyle = pMode === 3 ? 'rgba(56, 189, 248, 0.85)' : 'rgba(52, 211, 153, 0.85)';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(mx - fw * 0.5, my - fh * 0.5 + c);
        ctx.lineTo(mx - fw * 0.5, my - fh * 0.5);
        ctx.lineTo(mx - fw * 0.5 + c, my - fh * 0.5);
        ctx.moveTo(mx + fw * 0.5 - c, my - fh * 0.5);
        ctx.lineTo(mx + fw * 0.5, my - fh * 0.5);
        ctx.lineTo(mx + fw * 0.5, my - fh * 0.5 + c);
        ctx.moveTo(mx - fw * 0.5, my + fh * 0.5 - c);
        ctx.lineTo(mx - fw * 0.5, my + fh * 0.5);
        ctx.lineTo(mx - fw * 0.5 + c, my + fh * 0.5);
        ctx.moveTo(mx + fw * 0.5 - c, my + fh * 0.5);
        ctx.lineTo(mx + fw * 0.5, my + fh * 0.5);
        ctx.lineTo(mx + fw * 0.5, my + fh * 0.5 - c);
        ctx.moveTo(mx - 22, my);
        ctx.lineTo(mx - 6, my);
        ctx.moveTo(mx + 6, my);
        ctx.lineTo(mx + 22, my);
        ctx.moveTo(mx, my - 18);
        ctx.lineTo(mx, my - 6);
        ctx.moveTo(mx, my + 6);
        ctx.lineTo(mx, my + 18);
        ctx.stroke();
      } else {
        // 3rd-person Player View: center mouse-look crosshair + live 3D Gun Aim Circle!
        ctx.strokeStyle = 'rgba(248, 250, 252, 0.58)';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(mx - 12, my);
        ctx.lineTo(mx - 4, my);
        ctx.moveTo(mx + 4, my);
        ctx.lineTo(mx + 12, my);
        ctx.moveTo(mx, my - 12);
        ctx.lineTo(mx, my - 4);
        ctx.moveTo(mx, my + 4);
        ctx.lineTo(mx, my + 12);
        ctx.stroke();

        if (pc && pc.hasGun) {
          const dist = 450;
          const cp = Math.cos(pc.gunPitch);
          const gx = pose.x3 + Math.sin(pc.gunYaw) * cp * dist;
          const gy = pose.y3 + pose.baseHeight * 0.8 + Math.sin(pc.gunPitch) * dist;
          const gz3 = pose.z3 - Math.cos(pc.gunYaw) * cp * dist;
          const gp = this.projectPoint(gx, gy, gz3);
          if (gp) {
            ctx.strokeStyle = 'rgba(251, 191, 36, 0.88)';
            ctx.lineWidth = 1.5;
            ctx.setLineDash([4, 3]);
            ctx.beginPath();
            ctx.arc(gp.sx, gp.sy, 11, 0, Math.PI * 2);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.fillStyle = 'rgba(251, 191, 36, 0.92)';
            ctx.beginPath();
            ctx.arc(gp.sx, gp.sy, 2.0, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      const modeTitle =
        pMode === 1
          ? 'ПРИЦЕЛ НАВОДЧИКА'
          : pMode === 2
            ? 'БИНОКЛЬ'
            : pMode === 3
              ? 'КОМАНДИРСКИЙ ПРИЦЕЛ'
              : pMode === 4
                ? 'ОПТИКА / ОЛС'
                : zoomX >= 1.7
                  ? '3-Е ЛИЦО · ЗУМ'
                  : '3-Е ЛИЦО (ИГРОК)';
      const badgeText = pc
        ? `${modeTitle} · ${zoomX.toFixed(1)}× · ${pose.name} (${pose.vehName})`
        : `ДЕЙСТВИЯ ИГРОКА · ${pose.name} (обновите реплей для прицела и зума)`;
      ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      const bw = ctx.measureText(badgeText).width + 20;
      const borderCol =
        pMode === 1
          ? 'rgba(239, 68, 68, 0.65)'
          : pMode === 2
            ? 'rgba(56, 189, 248, 0.65)'
            : pMode >= 3
              ? 'rgba(52, 211, 153, 0.65)'
              : 'rgba(251, 191, 36, 0.48)';
      ctx.fillStyle = 'rgba(9, 14, 22, 0.84)';
      ctx.strokeStyle = borderCol;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.roundRect(mx - bw * 0.5, 56, bw, 24, 6);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = pMode === 1 ? '#fecaca' : pMode === 2 ? '#bae6fd' : '#fef3c7';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(badgeText, mx, 68.5);
      ctx.restore();
    }

    // Subtle commander crosshair + attitude readout in 1st-person mode
    if (this.cameraMode === 'first' && this.activeFollowedPose) {
      const mx = this.width * 0.5;
      const my = this.height * 0.5;
      ctx.save();
      ctx.strokeStyle = 'rgba(248, 250, 252, 0.48)';
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(mx - 14, my);
      ctx.lineTo(mx - 4, my);
      ctx.moveTo(mx + 4, my);
      ctx.lineTo(mx + 14, my);
      ctx.moveTo(mx, my - 10);
      ctx.lineTo(mx, my - 3);
      ctx.moveTo(mx, my + 3);
      ctx.lineTo(mx, my + 10);
      ctx.stroke();
      ctx.fillStyle = 'rgba(251, 191, 36, 0.85)';
      ctx.beginPath();
      ctx.arc(mx, my, 1.8, 0, Math.PI * 2);
      ctx.fill();

      const pDeg = Math.round((this.activeFollowedPose.pitchRad * 180) / Math.PI);
      const rDeg = Math.round((this.activeFollowedPose.rollRad * 180) / Math.PI);
      const hudLine = `${this.activeFollowedPose.name} · ${this.activeFollowedPose.vehName} · Тангаж ${pDeg >= 0 ? '+' : ''}${pDeg}° · Крен ${rDeg >= 0 ? '+' : ''}${rDeg}°`;
      ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      const hw = ctx.measureText(hudLine).width + 18;
      ctx.fillStyle = 'rgba(9, 14, 22, 0.78)';
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(mx - hw * 0.5, 56, hw, 24, 6);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#fef3c7';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(hudLine, mx, 68.5);
      ctx.restore();
    }

    // Bottom-left rotating North compass + compact hint (automatically hides hint text
    // when viewport is narrow so it NEVER overlaps the bottom-right 3D dock!)
    let hintText: string;
    if (this.cameraMode === 'free') {
      hintText = `WASD · E/Q · Shift · ${Math.round(this.freeSpeed)} м/с`;
    } else if (this.cameraMode === 'player') {
      hintText = 'Клик по технике — сменить игрока';
    } else if (this.cameraMode === 'third') {
      hintText = `ЛКМ — обзор · Колесо — ${Math.round(this.chaseDist)} м`;
    } else if (this.cameraMode === 'first') {
      hintText = 'ЛКМ — осмотр · R — по прицелу';
    } else {
      hintText = 'ЛКМ — вращ. · ПКМ — сдвиг · Колесо — зум';
    }
    ctx.font = '500 10px ui-sans-serif, system-ui, sans-serif';
    const hintW = ctx.measureText(hintText).width;
    const dockReservePx = 640; // max width of 2-row right-aligned 3D dock
    const showHintText = this.width - dockReservePx >= hintW + 76;
    const boxX = 12;
    const boxH = 34;
    const boxY = this.height - boxH - 12;
    const boxW = showHintText ? hintW + 54 : 38;

    ctx.fillStyle = 'rgba(9, 14, 22, 0.84)';
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.24)';
    ctx.beginPath();
    ctx.roundRect(boxX, boxY, boxW, boxH, 7);
    ctx.fill();
    ctx.stroke();

    // Rotating compass dial centered at (cx, cy)
    const cx = boxX + 19;
    const cy = boxY + boxH * 0.5;
    ctx.beginPath();
    ctx.arc(cx, cy, 13, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.92)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.34)';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(this.camState.yaw);
    // North pointer (amber)
    ctx.fillStyle = COLOR_TARGET;
    ctx.beginPath();
    ctx.moveTo(0, -6.5);
    ctx.lineTo(3.0, 0);
    ctx.lineTo(0, -1.8);
    ctx.lineTo(-3.0, 0);
    ctx.closePath();
    ctx.fill();

    // South counter-pointer (slate)
    ctx.fillStyle = 'rgba(148, 163, 184, 0.65)';
    ctx.beginPath();
    ctx.moveTo(0, 7.5);
    ctx.lineTo(2.4, 0);
    ctx.lineTo(0, 1.8);
    ctx.lineTo(-2.4, 0);
    ctx.closePath();
    ctx.fill();
    ctx.restore();

    // Upright 'N' badge rotating cleanly on the dial rim
    const nX = cx + Math.sin(this.camState.yaw) * 9.5;
    const nY = cy - Math.cos(this.camState.yaw) * 9.5;
    ctx.font = '800 7.5px ui-monospace, monospace';
    ctx.fillStyle = '#fef08a';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', nX, nY);

    if (showHintText) {
      ctx.font = '500 10px ui-sans-serif, system-ui, sans-serif';
      ctx.fillStyle = '#94a3b8';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(hintText, boxX + 42, cy + 0.5);
    }

    ctx.restore();
  }

  public render(state: Render3DState): { hitTargets: HoverTarget[] } {
    if (this.disposed) return { hitTargets: [] };

    const { activeBounds, tankBounds, airBounds } = resolveCanvasBounds({
      mode: state.mode,
      mapScale: state.mapScale,
      battle: state.battle,
      overlay: state.overlay,
      mapMeta: state.mapMeta,
    });

    this.worldAirBounds = sanitizeBounds(airBounds);
    this.worldTankBounds = sanitizeBounds(tankBounds);

    const levelKey = `${state.mode}:${this.worldTankBounds.map_min.join(',')}:${this.worldTankBounds.map_max.join(',')}`;
    if (!this.hasAutoCentered || levelKey !== this.lastLevelKey) {
      this.focusOnBounds(activeBounds, 'iso');
      this.lastLevelKey = levelKey;
    }

    if (state.cameraMode && state.cameraMode !== this.cameraMode) {
      this.setCameraMode(state.cameraMode);
    }

    const groundBaseY = this.getGroundBaseY(state);
    this.lastGroundBaseY = groundBaseY;
    const altScale = this.camState.altScale;

    this.reliefEnabled = state.terrain3d ?? true;
    this.models3dEnabled = state.models3d ?? true;
    this.modelPool.setRealScale(state.realScale ?? true);
    this.modelPool.setUseRealModels(
      Boolean(state.useRealModels),
      state.onModelReady,
      state.onModelProgress
    );
    const nextQuality: Quality3D = state.quality3d ?? 'high';
    if (nextQuality !== this.quality3d) {
      this.quality3d = nextQuality;
      this.modelPool.setQuality(nextQuality);
      const isHigh = nextQuality === 'high';
      this.renderer.shadowMap.enabled = isHigh;
      this.renderer.toneMapping = isHigh ? THREE.ACESFilmicToneMapping : THREE.NoToneMapping;
      this.renderer.toneMappingExposure = isHigh ? 1.12 : 1.0;
      this.shadowBoundsKey = '';
      // Force scene materials/textures to respect updated shadow/tonemapping pipeline
      this.mapSignature = '';
      this.infraSignature = '';
    }
    const sKey = `${this.quality3d}:${tankBounds.map_min.join(',')}:${tankBounds.map_max.join(',')}`;
    if (sKey !== this.shadowBoundsKey) {
      this.shadowBoundsKey = sKey;
      fitSunShadowToBounds(this.lights, tankBounds, this.quality3d);
    }
    this.activeHeightfield = this.getOrBuildHeightfield(state, tankBounds, groundBaseY);
    this.activeWorldDatumY = this.resolveWorldDatumY(state, groundBaseY);

    // Resolve followed player pose BEFORE syncing camera so 3rd/1st/player modes have ZERO 1-frame lag!
    this.activeFollowedPose =
      this.cameraMode === 'third' || this.cameraMode === 'first' || this.cameraMode === 'player'
        ? this.resolveFollowedVehiclePose(state, groundBaseY, altScale)
        : null;
    this.clampDistance(activeBounds);
    this.syncCameraTransform();

    this.modelPool.vehicleGroup.visible = this.models3dEnabled;
    this.modelPool.projectileGroup.visible = this.models3dEnabled;

    this.rebuildMapPlanes(
      activeBounds,
      tankBounds,
      airBounds,
      state.tankMapImage,
      state.airMapImage,
      state.mapMeta,
      this.activeHeightfield,
      altScale,
      this.reliefEnabled,
      state.gameScene3D,
      Boolean(state.useGameScene)
    );
    this.updateHeatmapPlane(state);

    // Resolve infrastructure data
    const battleAreas =
      state.mode === 'overlay'
        ? state.overlay?.battle_areas?.length
          ? state.overlay.battle_areas
          : state.mapMeta?.battle_areas
        : state.battle?.battle_areas?.length
          ? state.battle.battle_areas
          : state.mapMeta?.battle_areas;
    const excludeAreas =
      state.mode === 'overlay'
        ? state.overlay?.exclude_areas?.length
          ? state.overlay.exclude_areas
          : state.mapMeta?.exclude_areas
        : state.battle?.exclude_areas?.length
          ? state.battle.exclude_areas
          : state.mapMeta?.exclude_areas;
    const zones =
      state.mode === 'overlay'
        ? state.overlay?.zones?.length
          ? state.overlay.zones
          : state.mapMeta?.zones
        : state.battle?.zones?.length
          ? state.battle.zones
          : state.mapMeta?.zones;
    const airfields =
      state.mode === 'overlay'
        ? state.overlay?.airfields?.length
          ? state.overlay.airfields
          : state.mapMeta?.airfields
        : state.battle?.airfields?.length
          ? state.battle.airfields
          : state.mapMeta?.airfields;
    const helipads =
      state.mode === 'overlay'
        ? state.overlay?.helipads?.length
          ? state.overlay.helipads
          : state.mapMeta?.helipads
        : state.battle?.helipads?.length
          ? state.battle.helipads
          : state.mapMeta?.helipads;

    const showZones =
      state.mode === 'overlay' ? state.overlayFilters.showZones : state.singleFilters.showZones;
    const showBarriers =
      state.mode === 'overlay'
        ? state.overlayFilters.showBarriers
        : state.singleFilters.showBarriers;
    const showAirBases =
      state.mode === 'overlay'
        ? state.overlayFilters.showAirBases
        : state.singleFilters.showAirBases;

    const zoneOwnership =
      state.mode === 'single' && state.battle && showZones
        ? computeZoneOwnershipAtTime(state.battle, zones, state.currentTime)
        : null;

    this.rebuildInfrastructure({
      tankBounds,
      battleAreas,
      excludeAreas,
      zones,
      zoneOwnership,
      airfields,
      helipads,
      showZones,
      showBarriers,
      showAirBases,
      altScale,
    });

    // Reset pooled dynamic batches & 3D model pool
    this.modelPool.beginFrame();
    this.areaBatch.reset();
    this.envLineBatch.reset();
    this.softLineBatch.reset();
    this.brightLineBatch.reset();
    this.ribbonBatch.reset();
    this.shadowPointBatch.reset();
    this.glowPointBatch.reset();

    this.emitEnvironmentLines(activeBounds, tankBounds);

    const drawables: ProjectedDrawable[] = [];
    const hitTargets: HoverTarget[] = [];

    if (state.mode === 'single' && state.battle) {
      this.renderSingleBattle(
        state.battle,
        state.singleFilters,
        state.currentTime,
        activeBounds,
        state.mapScale,
        state.mapMeta,
        groundBaseY,
        altScale,
        zones,
        zoneOwnership ?? new Map<string, number>(),
        airfields,
        helipads,
        drawables,
        hitTargets
      );
    } else if (state.mode === 'overlay' && state.overlay) {
      this.renderOverlayMode(
        state.overlay,
        state.overlayFilters,
        state.currentTime,
        state.mapScale,
        groundBaseY,
        altScale,
        zones,
        airfields,
        helipads,
        drawables,
        hitTargets
      );
    }

    // 3D Ruler geometry
    if (state.ruler?.active && state.ruler.p1) {
      const p1 = state.ruler.p1;
      const y1 = toY3(p1.y, groundBaseY, altScale) + 1.5;
      const [rr, rg, rb] = hexToLinearRGB('#22d3ee');
      const [gr, gg, gb] = hexToLinearRGB('#fde047');

      if (state.ruler.p2) {
        const p2 = state.ruler.p2;
        const y2 = toY3(p2.y, groundBaseY, altScale) + 1.5;

        this.ribbonBatch.addBillboardSegment(
          p1.x,
          y1,
          -p1.z,
          p2.x,
          y2,
          -p2.z,
          this.camWorldX,
          this.camWorldY,
          this.camWorldZ,
          this.pixelToWorldFactor,
          1.7,
          rr,
          rg,
          rb,
          0.98
        );

        this.glowPointBatch.addPoint(p1.x, y1, -p1.z, rr, rg, rb, 0.95);
        this.glowPointBatch.addPoint(p2.x, y2, -p2.z, gr, gg, gb, 0.95);

        if (Math.abs(p2.y - p1.y) >= 5) {
          const horizDist = Math.hypot(p2.x - p1.x, p2.z - p1.z);
          const vDash = clamp(Math.abs(y2 - y1) * 0.1, 3, 250);
          const hDash = clamp(horizDist * 0.03, 15, 400);
          this.softLineBatch.addDashedSegment(
            p2.x,
            y1,
            -p2.z,
            p2.x,
            y2,
            -p2.z,
            vDash,
            vDash * 0.65,
            gr,
            gg,
            gb,
            0.7
          );
          this.softLineBatch.addDashedSegment(
            p1.x,
            y1,
            -p1.z,
            p2.x,
            y1,
            -p2.z,
            hDash,
            hDash * 0.65,
            rr,
            rg,
            rb,
            0.55
          );
        }
      } else {
        this.glowPointBatch.addPoint(p1.x, y1, -p1.z, rr, rg, rb, 0.95);
      }
    }

    // Flush dynamic batches & finalize 3D model visibility
    this.modelPool.endFrame();
    this.areaBatch.flush();
    this.envLineBatch.flush();
    this.softLineBatch.flush();
    this.brightLineBatch.flush();
    this.ribbonBatch.flush();
    this.shadowPointBatch.flush();
    this.glowPointBatch.flush();

    // Render 3D scene
    this.renderer.render(this.scene, this.camera);

    // Render synced sharp 2D overlay
    this.drawOverlay2D(
      drawables,
      hitTargets,
      state.cursorScreen,
      tankBounds,
      state.ruler,
      groundBaseY,
      altScale
    );

    return { hitTargets };
  }

  public getModelLoadProgress(): ModelLoadProgress {
    return this.modelPool.getModelLoadProgress();
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.areaBatch.dispose();
    this.envLineBatch.dispose();
    this.softLineBatch.dispose();
    this.brightLineBatch.dispose();
    this.ribbonBatch.dispose();
    this.shadowPointBatch.dispose();
    this.glowPointBatch.dispose();

    while (this.mapGroup.children.length > 0) {
      const child = this.mapGroup.children[0];
      this.mapGroup.remove(child);
      disposeObjectSubtree(child);
    }
    while (this.heatmapGroup.children.length > 0) {
      const child = this.heatmapGroup.children[0];
      this.heatmapGroup.remove(child);
      disposeObjectSubtree(child);
    }
    while (this.infraGroup.children.length > 0) {
      const child = this.infraGroup.children[0];
      this.infraGroup.remove(child);
      disposeObjectSubtree(child);
    }

    for (const entry of this.imageTextureCache.values()) {
      entry.tex.dispose();
    }
    this.imageTextureCache.clear();

    if (this.heatmapTexture) {
      this.heatmapTexture.dispose();
      this.heatmapTexture = null;
    }
    if (this.barrierTexture) {
      this.barrierTexture.dispose();
      this.barrierTexture = null;
    }
    this.heatmapCanvasRef = null;
    this.heatmapMesh = null;

    this.modelPool.dispose();
    disposeObjectSubtree(this.skyDome);
    disposeObjectSubtree(this.lights.group);
    this.dotTexture.dispose();
    this.renderer.dispose();
  }
}
