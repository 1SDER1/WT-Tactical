import type { Airfield, BattleRecord, CameraPoint, Helipad, MapBounds, MapMetaResponse, MapScale, OverlayResponse, TrackPoint } from '../types/api';

export interface CameraState {
  zoom: number;
  panX: number;
  panY: number;
}

export interface ViewportRect {
  width: number;
  height: number;
  mapLeft: number;
  mapTop: number;
  mapWidth: number;
  mapHeight: number;
  baseWidth: number;
  baseHeight: number;
}

export const DEFAULT_BOUNDS: MapBounds = {
  map_min: [-2048, -2048],
  map_max: [2048, 2048],
  grid_steps: [512, 512],
};

export function isValidBounds(bounds?: MapBounds | null): bounds is MapBounds {
  if (!bounds || !bounds.map_min || !bounds.map_max) return false;
  const spanX = bounds.map_max[0] - bounds.map_min[0];
  const spanZ = bounds.map_max[1] - bounds.map_min[1];
  return Number.isFinite(spanX) && Number.isFinite(spanZ) && spanX > 1 && spanZ > 1;
}

export function sanitizeBounds(bounds?: MapBounds | null): MapBounds {
  if (!isValidBounds(bounds)) {
    return DEFAULT_BOUNDS;
  }
  const spanX = bounds.map_max[0] - bounds.map_min[0];
  const spanZ = bounds.map_max[1] - bounds.map_min[1];
  const stepX = bounds.grid_steps?.[0] > 0 ? bounds.grid_steps[0] : spanX / 8;
  const stepZ = bounds.grid_steps?.[1] > 0 ? bounds.grid_steps[1] : spanZ / 8;
  return {
    map_min: [bounds.map_min[0], bounds.map_min[1]],
    map_max: [bounds.map_max[0], bounds.map_max[1]],
    grid_steps: [stepX, stepZ],
  };
}

/**
 * Computes aviation-scale world bounds:
 * 1. Prefer explicit air_bounds from BattleRecord / OverlayResponse / MapMetaResponse
 * 2. Otherwise auto-compute a square bounding box covering tank bounds, airfields,
 *    helipads, and all track points with 15% padding.
 */
export function computeAirBounds(params: {
  tankBounds: MapBounds;
  explicitAirBounds?: MapBounds | null;
  airfields?: Airfield[];
  helipads?: Helipad[];
  tracks?: Record<string, TrackPoint[]>;
}): MapBounds {
  if (isValidBounds(params.explicitAirBounds)) {
    return sanitizeBounds(params.explicitAirBounds);
  }

  let minX = params.tankBounds.map_min[0];
  let minZ = params.tankBounds.map_min[1];
  let maxX = params.tankBounds.map_max[0];
  let maxZ = params.tankBounds.map_max[1];

  const expand = (x: number, z: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  };

  if (params.airfields) {
    for (const af of params.airfields) {
      const pad = Math.max(600, af.length * 0.6);
      expand(af.x - pad, af.z - pad);
      expand(af.x + pad, af.z + pad);
    }
  }
  if (params.helipads) {
    for (const hp of params.helipads) {
      expand(hp.x - 400, hp.z - 400);
      expand(hp.x + 400, hp.z + 400);
    }
  }
  if (params.tracks) {
    for (const pts of Object.values(params.tracks)) {
      // Stride sample for performance on large replays
      const step = Math.max(1, Math.floor(pts.length / 400));
      for (let i = 0; i < pts.length; i += step) {
        const pt = pts[i];
        // Ignore obviously corrupt astronomical outlier coords (> 80km)
        if (Math.abs(pt.x) < 80000 && Math.abs(pt.z) < 80000) {
          expand(pt.x, pt.z);
        }
      }
    }
  }

  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const tankSpan = Math.max(
    params.tankBounds.map_max[0] - params.tankBounds.map_min[0],
    params.tankBounds.map_max[1] - params.tankBounds.map_min[1]
  );
  const rawSpan = Math.max(maxX - minX, maxZ - minZ, tankSpan * 3.5, 12000);
  const paddedHalf = (rawSpan * 1.15) * 0.5;
  const fullSpan = paddedHalf * 2;
  const step = fullSpan / 8;

  return {
    map_min: [cx - paddedHalf, cz - paddedHalf],
    map_max: [cx + paddedHalf, cz + paddedHalf],
    grid_steps: [step, step],
  };
}

export function resolveCanvasBounds(params: {
  mode: 'single' | 'overlay';
  mapScale: MapScale;
  battle: BattleRecord | null;
  overlay: OverlayResponse | null;
  mapMeta?: MapMetaResponse | null;
}): { activeBounds: MapBounds; tankBounds: MapBounds; airBounds: MapBounds } {
  const metaHasAuthoritativeBounds =
    Boolean(params.mapMeta && params.mapMeta.source !== 'default' && isValidBounds(params.mapMeta.bounds));
  const rawTank =
    params.mode === 'overlay'
      ? (metaHasAuthoritativeBounds ? params.mapMeta?.bounds : params.overlay?.bounds ?? params.mapMeta?.bounds)
      : (metaHasAuthoritativeBounds ? params.mapMeta?.bounds : params.battle?.bounds ?? params.mapMeta?.bounds);
  const tankBounds = sanitizeBounds(rawTank);

  const explicitAir =
    params.mode === 'overlay'
      ? params.overlay?.air_bounds ?? params.mapMeta?.air_bounds
      : params.battle?.air_bounds ?? params.mapMeta?.air_bounds;

  const airfields =
    params.mode === 'overlay'
      ? params.overlay?.airfields ?? params.mapMeta?.airfields
      : params.battle?.airfields ?? params.mapMeta?.airfields;

  const helipads =
    params.mode === 'overlay'
      ? params.overlay?.helipads ?? params.mapMeta?.helipads
      : params.battle?.helipads ?? params.mapMeta?.helipads;

  let tracks: Record<string, TrackPoint[]> | undefined;
  if (params.mode === 'single') {
    tracks = params.battle?.tracks;
  } else if (!isValidBounds(explicitAir) && params.overlay?.player_tracks?.length) {
    tracks = {};
    for (const tr of params.overlay.player_tracks) {
      if (tr.points?.length) {
        tracks[tr.session_id] = tr.points;
      }
    }
  }

  const airBounds = computeAirBounds({
    tankBounds,
    explicitAirBounds: explicitAir,
    airfields,
    helipads,
    tracks,
  });

  const activeBounds = params.mapScale === 'air' ? airBounds : tankBounds;
  return { activeBounds, tankBounds, airBounds };
}

export function computeViewportRect(
  canvasWidth: number,
  canvasHeight: number,
  bounds: MapBounds,
  camera: CameraState,
  padding = 36
): ViewportRect {
  const spanX = Math.max(1, bounds.map_max[0] - bounds.map_min[0]);
  const spanZ = Math.max(1, bounds.map_max[1] - bounds.map_min[1]);
  const aspect = spanX / spanZ;

  const availW = Math.max(80, canvasWidth - padding * 2);
  const availH = Math.max(80, canvasHeight - padding * 2);

  let baseWidth = availW;
  let baseHeight = availW / aspect;
  if (baseHeight > availH) {
    baseHeight = availH;
    baseWidth = availH * aspect;
  }

  const mapWidth = baseWidth * camera.zoom;
  const mapHeight = baseHeight * camera.zoom;
  const mapLeft = (canvasWidth - mapWidth) / 2 + camera.panX;
  const mapTop = (canvasHeight - mapHeight) / 2 + camera.panY;

  return {
    width: canvasWidth,
    height: canvasHeight,
    mapLeft,
    mapTop,
    mapWidth,
    mapHeight,
    baseWidth,
    baseHeight,
  };
}

/**
 * Exact Dagor world meters (X = East, Z = North) -> Canvas screen pixels.
 * u = (x - map_min[0]) / (map_max[0] - map_min[0])
 * v = (map_max[1] - z) / (map_max[1] - map_min[1])
 */
export function worldToScreen(
  x: number,
  z: number,
  bounds: MapBounds,
  vp: ViewportRect
): [number, number] {
  const spanX = bounds.map_max[0] - bounds.map_min[0];
  const spanZ = bounds.map_max[1] - bounds.map_min[1];
  const u = (x - bounds.map_min[0]) / spanX;
  const v = (bounds.map_max[1] - z) / spanZ;
  return [vp.mapLeft + u * vp.mapWidth, vp.mapTop + v * vp.mapHeight];
}

export function screenToWorld(
  sx: number,
  sy: number,
  bounds: MapBounds,
  vp: ViewportRect
): [number, number] {
  const u = (sx - vp.mapLeft) / vp.mapWidth;
  const v = (sy - vp.mapTop) / vp.mapHeight;
  const x = bounds.map_min[0] + u * (bounds.map_max[0] - bounds.map_min[0]);
  const z = bounds.map_max[1] - v * (bounds.map_max[1] - bounds.map_min[1]);
  return [x, z];
}

export function metersToPixels(meters: number, bounds: MapBounds, vp: ViewportRect): number {
  const spanX = Math.max(1, bounds.map_max[0] - bounds.map_min[0]);
  return (meters / spanX) * vp.mapWidth;
}

/**
 * Shortest-path angular interpolation in radians.
 */
export function lerpAngle(a: number, b: number, t: number): number {
  let diff = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
}

export interface SampledTrackState {
  x: number;
  y: number;
  z: number;
  hullYaw: number | null;
  hullPitch: number | null;
  hullRoll: number | null;
  lookYaw: number | null;
  alive: boolean;
  vehicleIdx: number;
  vehicleClass?: string;
  lastIndex: number; // highest point index with pt.t <= t
}

/**
 * O(log N) binary search interpolation of player position & angles at timestamp `t`.
 * Returns null if track hasn't started yet or track is empty.
 */
export function sampleTrackAtTime(points: TrackPoint[], t: number): SampledTrackState | null {
  const n = points.length;
  if (n === 0) return null;
  if (t < points[0].t) return null;

  if (t >= points[n - 1].t) {
    const last = points[n - 1];
    return {
      x: last.x,
      y: last.y,
      z: last.z,
      hullYaw: last.hull_yaw ?? null,
      hullPitch: last.hull_pitch ?? null,
      hullRoll: last.hull_roll ?? null,
      lookYaw: last.look_yaw ?? null,
      alive: last.alive && t <= last.t + 15,
      vehicleIdx: last.v,
      vehicleClass: last.vc,
      lastIndex: n - 1,
    };
  }

  // Binary search for largest index lo where points[lo].t <= t
  let lo = 0;
  let hi = n - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t <= t) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const a = points[lo];
  const b = points[lo + 1];
  const dt = b.t - a.t;
  if (dt <= 0.0001 || dt > 40 || a.v !== b.v) {
    // Huge time gap or vehicle switch: do not interpolate across teleports
    return {
      x: a.x,
      y: a.y,
      z: a.z,
      hullYaw: a.hull_yaw ?? null,
      hullPitch: a.hull_pitch ?? null,
      hullRoll: a.hull_roll ?? null,
      lookYaw: a.look_yaw ?? null,
      alive: a.alive,
      vehicleIdx: a.v,
      vehicleClass: a.vc,
      lastIndex: lo,
    };
  }

  // Detect respawn jump (> 110m for ground, scaled generously for fast aircraft)
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const isAir =
    a.vc === 'fighter' ||
    a.vc === 'attacker' ||
    a.vc === 'bomber' ||
    a.vc === 'helicopter';
  const maxStepDist = isAir ? Math.max(600, dt * 450) : 110;
  if (dx * dx + dz * dz > maxStepDist * maxStepDist) {
    return {
      x: a.x,
      y: a.y,
      z: a.z,
      hullYaw: a.hull_yaw ?? null,
      hullPitch: a.hull_pitch ?? null,
      hullRoll: a.hull_roll ?? null,
      lookYaw: a.look_yaw ?? null,
      alive: a.alive,
      vehicleIdx: a.v,
      vehicleClass: a.vc,
      lastIndex: lo,
    };
  }

  const frac = (t - a.t) / dt;
  const hullYaw =
    a.hull_yaw != null && b.hull_yaw != null
      ? lerpAngle(a.hull_yaw, b.hull_yaw, frac)
      : a.hull_yaw ?? b.hull_yaw ?? null;
  const hullPitch =
    a.hull_pitch != null && b.hull_pitch != null
      ? a.hull_pitch + (b.hull_pitch - a.hull_pitch) * frac
      : a.hull_pitch ?? b.hull_pitch ?? null;
  const hullRoll =
    a.hull_roll != null && b.hull_roll != null
      ? lerpAngle(a.hull_roll, b.hull_roll, frac)
      : a.hull_roll ?? b.hull_roll ?? null;
  const lookYaw =
    a.look_yaw != null && b.look_yaw != null
      ? lerpAngle(a.look_yaw, b.look_yaw, frac)
      : a.look_yaw ?? b.look_yaw ?? null;

  return {
    x: a.x + dx * frac,
    y: a.y + (b.y - a.y) * frac,
    z: a.z + dz * frac,
    hullYaw,
    hullPitch,
    hullRoll,
    lookYaw,
    alive: a.alive,
    vehicleIdx: a.v,
    vehicleClass: a.vc,
    lastIndex: lo,
  };
}

export interface SampledCameraState {
  lookYaw: number;
  lookPitch: number;
  gunYaw: number;
  gunPitch: number;
  hasGun: boolean;
  mode: number; // 0=3rd, 1=gunner, 2=binocs, 3=commander, 4=optic pod
  zoom: number; // cot(hFOV/2)
  offX: number;
  offY: number;
  offZ: number;
}

/**
 * O(log N) interpolation of a player's real in-game camera (from 0xF0CC).
 * Smoothly interpolates pan/zoom within the same camera mode, and snaps cleanly
 * on instant view transitions (3rd-person <-> gunner sight <-> binoculars).
 */
export function sampleCameraAtTime(points: CameraPoint[], t: number): SampledCameraState | null {
  const n = points.length;
  if (n === 0) return null;

  const pack = (p: CameraPoint): SampledCameraState => ({
    lookYaw: p.ly,
    lookPitch: p.lp,
    gunYaw: p.hg ? (p.gy ?? p.ly) : p.ly,
    gunPitch: p.hg ? (p.gp ?? p.lp) : p.lp,
    hasGun: Boolean(p.hg),
    mode: p.m ?? 0,
    zoom: p.z && p.z > 0.3 ? p.z : 1.19,
    offX: p.ox ?? 0,
    offY: p.oy ?? 0,
    offZ: p.oz ?? 0,
  });

  if (t <= points[0].t) return pack(points[0]);
  if (t >= points[n - 1].t) return pack(points[n - 1]);

  let lo = 0;
  let hi = n - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t <= t) lo = mid;
    else hi = mid;
  }

  const a = points[lo];
  const b = points[lo + 1];
  const dt = b.t - a.t;
  const modeA = a.m ?? 0;
  const modeB = b.m ?? 0;
  if (dt <= 0.0001 || dt > 4.0 || modeA !== modeB) {
    return pack(a);
  }

  const frac = (t - a.t) / dt;
  const hasGun = Boolean(a.hg && b.hg);
  const zA = a.z && a.z > 0.3 ? a.z : 1.19;
  const zB = b.z && b.z > 0.3 ? b.z : 1.19;
  return {
    lookYaw: lerpAngle(a.ly, b.ly, frac),
    lookPitch: a.lp + (b.lp - a.lp) * frac,
    gunYaw: hasGun ? lerpAngle(a.gy ?? a.ly, b.gy ?? b.ly, frac) : lerpAngle(a.ly, b.ly, frac),
    gunPitch: hasGun
      ? (a.gp ?? a.lp) + ((b.gp ?? b.lp) - (a.gp ?? a.lp)) * frac
      : a.lp + (b.lp - a.lp) * frac,
    hasGun,
    mode: modeA,
    zoom: zA + (zB - zA) * frac,
    offX: (a.ox ?? 0) + ((b.ox ?? 0) - (a.ox ?? 0)) * frac,
    offY: (a.oy ?? 0) + ((b.oy ?? 0) - (a.oy ?? 0)) * frac,
    offZ: (a.oz ?? 0) + ((b.oz ?? 0) - (a.oz ?? 0)) * frac,
  };
}

export function chooseScaleBarMeters(
  metersPerPixel: number,
  targetPx = 110
): { meters: number; pixels: number; label: string } {
  const rawMeters = metersPerPixel * targetPx;
  const steps = [10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000, 20000, 25000, 50000];
  let best = steps[steps.length - 1];
  for (const s of steps) {
    if (s >= rawMeters * 0.65) {
      best = s;
      break;
    }
  }
  const pixels = best / Math.max(0.0001, metersPerPixel);
  const label = best >= 1000 ? `${best / 1000} км` : `${best} м`;
  return { meters: best, pixels, label };
}
