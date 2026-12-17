import type { MapBounds, TrackPoint } from '../types/api';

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

export function sanitizeBounds(bounds?: MapBounds | null): MapBounds {
  if (!bounds || !bounds.map_min || !bounds.map_max) {
    return DEFAULT_BOUNDS;
  }
  const spanX = bounds.map_max[0] - bounds.map_min[0];
  const spanZ = bounds.map_max[1] - bounds.map_min[1];
  if (!Number.isFinite(spanX) || !Number.isFinite(spanZ) || spanX <= 1 || spanZ <= 1) {
    return DEFAULT_BOUNDS;
  }
  const stepX = bounds.grid_steps?.[0] > 0 ? bounds.grid_steps[0] : spanX / 8;
  const stepZ = bounds.grid_steps?.[1] > 0 ? bounds.grid_steps[1] : spanZ / 8;
  return {
    map_min: [bounds.map_min[0], bounds.map_min[1]],
    map_max: [bounds.map_max[0], bounds.map_max[1]],
    grid_steps: [stepX, stepZ],
  };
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
  lookYaw: number | null;
  alive: boolean;
  vehicleIdx: number;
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
      lookYaw: last.look_yaw ?? null,
      alive: last.alive && t <= last.t + 15,
      vehicleIdx: last.v,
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
  if (dt <= 0.0001 || dt > 40) {
    // Huge time gap (e.g., respawn / missing chunk): do not interpolate across teleports
    return {
      x: a.x,
      y: a.y,
      z: a.z,
      hullYaw: a.hull_yaw ?? null,
      lookYaw: a.look_yaw ?? null,
      alive: a.alive,
      vehicleIdx: a.v,
      lastIndex: lo,
    };
  }

  // Detect respawn jump (> 250m between adjacent samples)
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  if (dx * dx + dz * dz > 250 * 250) {
    return {
      x: a.x,
      y: a.y,
      z: a.z,
      hullYaw: a.hull_yaw ?? null,
      lookYaw: a.look_yaw ?? null,
      alive: a.alive,
      vehicleIdx: a.v,
      lastIndex: lo,
    };
  }

  const frac = (t - a.t) / dt;
  const hullYaw =
    a.hull_yaw != null && b.hull_yaw != null
      ? lerpAngle(a.hull_yaw, b.hull_yaw, frac)
      : a.hull_yaw ?? b.hull_yaw ?? null;
  const lookYaw =
    a.look_yaw != null && b.look_yaw != null
      ? lerpAngle(a.look_yaw, b.look_yaw, frac)
      : a.look_yaw ?? b.look_yaw ?? null;

  return {
    x: a.x + dx * frac,
    y: a.y + (b.y - a.y) * frac,
    z: a.z + dz * frac,
    hullYaw,
    lookYaw,
    alive: a.alive,
    vehicleIdx: a.v,
    lastIndex: lo,
  };
}

export function chooseScaleBarMeters(metersPerPixel: number, targetPx = 110): { meters: number; pixels: number; label: string } {
  const rawMeters = metersPerPixel * targetPx;
  const steps = [10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000];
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
