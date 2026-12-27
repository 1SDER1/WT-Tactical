import type {
  Airfield,
  AppMode,
  BattleEvent,
  BattleRecord,
  HeatmapLayer,
  Helipad,
  MapBounds,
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
  RulerState,
  SingleBattleFilters,
  TrackPoint,
  VehicleClass,
} from '../types/api';
import { formatTime, formatVehicleName, getOverlayTrackColor, shortSessionId } from '../utils/format';
import {
  CameraState,
  ViewportRect,
  chooseScaleBarMeters,
  computeViewportRect,
  metersToPixels,
  resolveCanvasBounds,
  sampleTrackAtTime,
  sanitizeBounds,
  screenToWorld,
  worldToScreen,
} from './projection';
import { getEffectiveProjectileEndT, sanitizeProjectilePoints } from './projectileSanitize';
import {
  drawVehicleIconCanvas,
  getVehicleClassLabelRu,
  getWreckColor,
  isAirVehicleClass,
  normalizeVehicleClass,
} from './vehicleIcons';

export interface HoverTarget {
  kind: 'player' | 'event' | 'zone' | 'overlay_track' | 'airfield' | 'helipad';
  screenX: number;
  screenY: number;
  radius: number;
  title: string;
  subtitle?: string;
  lines: string[];
  accentColor: string;
  jumpTime?: number;
  playerUid?: string;
  worldX?: number;
  worldY?: number;
  worldZ?: number;
}

export interface RenderContextState {
  mode: AppMode;
  mapScale: MapScale;
  battle: BattleRecord | null;
  overlay: OverlayResponse | null;
  singleFilters: SingleBattleFilters;
  overlayFilters: OverlayFilters;
  currentTime: number;
  camera: CameraState;
  tankMapImage: HTMLImageElement | null;
  airMapImage: HTMLImageElement | null;
  mapMeta?: MapMetaResponse | null;
  cursorScreen: { x: number; y: number } | null;
  heatmapCache: HeatmapCanvasCache;
  ruler?: RulerState;
}

export interface HeatmapCanvasCache {
  heatmapRef: OverlayHeatmap | null;
  layer: HeatmapLayer | null;
  canvas: HTMLCanvasElement | null;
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

// Cached tiny diagonal red-stripe pattern tiles for mission death-zone barriers
let barrierExteriorTile: HTMLCanvasElement | null = null;
let barrierExcludeTile: HTMLCanvasElement | null = null;
let cachedBarrierCtx: CanvasRenderingContext2D | null = null;
let cachedExteriorPattern: CanvasPattern | null = null;
let cachedExcludePattern: CanvasPattern | null = null;

function createHatchTile(bgAlpha: number, stripeAlpha: number): HTMLCanvasElement {
  const tile = document.createElement('canvas');
  tile.width = 16;
  tile.height = 16;
  const tctx = tile.getContext('2d');
  if (tctx) {
    tctx.fillStyle = `rgba(239, 68, 68, ${bgAlpha})`;
    tctx.fillRect(0, 0, 16, 16);
    tctx.strokeStyle = `rgba(239, 68, 68, ${stripeAlpha})`;
    tctx.lineWidth = 2;
    tctx.beginPath();
    tctx.moveTo(-4, 16);
    tctx.lineTo(16, -4);
    tctx.moveTo(0, 20);
    tctx.lineTo(20, 0);
    tctx.stroke();
  }
  return tile;
}

function getBarrierPatterns(ctx: CanvasRenderingContext2D): {
  exterior: CanvasPattern | null;
  exclude: CanvasPattern | null;
} {
  if (!barrierExteriorTile) {
    barrierExteriorTile = createHatchTile(0.14, 0.34);
  }
  if (!barrierExcludeTile) {
    barrierExcludeTile = createHatchTile(0.22, 0.44);
  }
  if (cachedBarrierCtx !== ctx) {
    cachedBarrierCtx = ctx;
    cachedExteriorPattern = ctx.createPattern(barrierExteriorTile, 'repeat');
    cachedExcludePattern = ctx.createPattern(barrierExcludeTile, 'repeat');
  }
  return { exterior: cachedExteriorPattern, exclude: cachedExcludePattern };
}

function sampleRamp(t: number, layer: HeatmapLayer): [number, number, number, number] {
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
    if (v < 0.5) {
      const f = v / 0.5;
      return [
        Math.round(5 + (52 - 5) * f),
        Math.round(150 + (211 - 150) * f),
        Math.round(105 + (153 - 105) * f),
        Math.round(55 + 145 * f),
      ];
    }
    const f = (v - 0.5) / 0.5;
    return [
      Math.round(52 + (253 - 52) * f),
      Math.round(211 + (224 - 211) * f),
      Math.round(153 + (71 - 153) * f),
      Math.round(200 + 50 * f),
    ];
  }

  if (layer === 'deaths') {
    // deep rose (#9f1239) -> crimson (#f43f5e) -> bright coral-pink (#fecdd3)
    if (v < 0.5) {
      const f = v / 0.5;
      return [
        Math.round(159 + (244 - 159) * f),
        Math.round(18 + (63 - 18) * f),
        Math.round(57 + (94 - 57) * f),
        Math.round(55 + 145 * f),
      ];
    }
    const f = (v - 0.5) / 0.5;
    return [
      Math.round(244 + (254 - 244) * f),
      Math.round(63 + (205 - 63) * f),
      Math.round(94 + (211 - 94) * f),
      Math.round(200 + 50 * f),
    ];
  }

  if (layer === 'killers') {
    // deep violet (#6d28d9) -> bright magenta (#d946ef) -> orange (#fb923c)
    if (v < 0.5) {
      const f = v / 0.5;
      return [
        Math.round(109 + (217 - 109) * f),
        Math.round(40 + (70 - 40) * f),
        Math.round(217 + (239 - 217) * f),
        Math.round(55 + 145 * f),
      ];
    }
    const f = (v - 0.5) / 0.5;
    return [
      Math.round(217 + (251 - 217) * f),
      Math.round(70 + (146 - 70) * f),
      Math.round(239 + (60 - 239) * f),
      Math.round(200 + 50 * f),
    ];
  }

  // Default: enemies (crimson -> coral red -> hot orange -> bright yellow)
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
  const values =
    layer === 'enemies'
      ? heatmap.enemies
      : layer === 'allies'
        ? heatmap.allies
        : layer === 'kills'
          ? heatmap.kills
          : layer === 'deaths'
            ? heatmap.deaths
            : layer === 'killers'
              ? heatmap.killers
              : heatmap.target;
  const maxVal =
    layer === 'enemies'
      ? heatmap.max_enemies
      : layer === 'allies'
        ? heatmap.max_allies
        : layer === 'kills'
          ? (heatmap.max_kills ?? 0)
          : layer === 'deaths'
            ? (heatmap.max_deaths ?? 0)
            : layer === 'killers'
              ? (heatmap.max_killers ?? 0)
              : heatmap.max_target;

  if (!values || values.length < size * size || maxVal <= 0) {
    cache.heatmapRef = heatmap;
    cache.layer = layer;
    cache.canvas = null;
    return null;
  }

  // Apply gentle 3x3 box blur on normalized density so the grid looks smooth & tactical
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
      const [r, g, b, a] = sampleRamp(norm, layer);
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

function isProjectileAllowed(
  kind: string,
  f: { showProjSamAtgm: boolean; showProjBombs: boolean; showProjMissiles: boolean }
): boolean {
  if (kind === 'sam_atgm') return f.showProjSamAtgm;
  if (kind === 'bomb') return f.showProjBombs;
  return f.showProjMissiles;
}

function drawTacticalBackdrop(
  ctx: CanvasRenderingContext2D,
  activeBounds: MapBounds,
  tankBounds: MapBounds,
  airBounds: MapBounds,
  mapScale: MapScale,
  cameraZoom: number,
  vp: ViewportRect,
  tankMapImage: HTMLImageElement | null,
  airMapImage: HTMLImageElement | null,
  mapMeta?: MapMetaResponse | null
): void {
  // Full canvas deep slate background
  ctx.fillStyle = '#080c12';
  ctx.fillRect(0, 0, vp.width, vp.height);

  // Subtle radial vignette around viewport
  const bgGrad = ctx.createRadialGradient(
    vp.width * 0.5,
    vp.height * 0.5,
    Math.min(vp.width, vp.height) * 0.15,
    vp.width * 0.5,
    vp.height * 0.5,
    Math.max(vp.width, vp.height) * 0.72
  );
  bgGrad.addColorStop(0, 'rgba(18, 28, 44, 0.38)');
  bgGrad.addColorStop(1, 'rgba(5, 8, 13, 0.75)');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, vp.width, vp.height);

  // Map frame area
  ctx.save();
  ctx.fillStyle = '#0d141f';
  ctx.fillRect(vp.mapLeft, vp.mapTop, vp.mapWidth, vp.mapHeight);

  const hasTankImg = Boolean(tankMapImage && tankMapImage.complete && tankMapImage.naturalWidth > 0);
  const hasAirImg = Boolean(airMapImage && airMapImage.complete && airMapImage.naturalWidth > 0);
  let drewPrimaryImage = false;

  // Dual-layer map rendering (always active in both Tank and Aviation scales!):
  // Layer 1 (bottom): Aviation map projected onto exact air_bounds (fills outer world seamlessly).
  if (hasAirImg && airMapImage) {
    const aBounds = mapMeta?.air_bounds ? sanitizeBounds(mapMeta.air_bounds) : airBounds;
    const [ax0, ay0] = worldToScreen(aBounds.map_min[0], aBounds.map_max[1], activeBounds, vp);
    const [ax1, ay1] = worldToScreen(aBounds.map_max[0], aBounds.map_min[1], activeBounds, vp);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(airMapImage, ax0, ay0, ax1 - ax0, ay1 - ay0);
    drewPrimaryImage = true;
  }

  // Layer 2 (top): High-resolution Tank minimap projected directly over tank_bounds on top of Layer 1!
  if (hasTankImg && tankMapImage) {
    const tBounds = mapMeta?.bounds ? sanitizeBounds(mapMeta.bounds) : tankBounds;
    const [tx0, ty0] = worldToScreen(tBounds.map_min[0], tBounds.map_max[1], activeBounds, vp);
    const [tx1, ty1] = worldToScreen(tBounds.map_max[0], tBounds.map_min[1], activeBounds, vp);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(tankMapImage, tx0, ty0, tx1 - tx0, ty1 - ty0);
    drewPrimaryImage = true;
  }

  if (drewPrimaryImage) {
    // Subtle uniform dark tactical scrim across viewport so tracks, icons, and vision cones stay crisp
    ctx.fillStyle = mapScale === 'air' ? 'rgba(7, 11, 18, 0.24)' : 'rgba(7, 11, 18, 0.25)';
    ctx.fillRect(0, 0, vp.width, vp.height);
  }

  if (!drewPrimaryImage) {
    // Crisp tactical procedural terrain styling (subtle topo elevation rings)
    ctx.save();
    ctx.beginPath();
    ctx.rect(vp.mapLeft, vp.mapTop, vp.mapWidth, vp.mapHeight);
    ctx.clip();

    const cx = vp.mapLeft + vp.mapWidth * 0.5;
    const cy = vp.mapTop + vp.mapHeight * 0.5;
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.045)';
    ctx.lineWidth = 1;
    for (let r = 1; r <= 6; r++) {
      const rx = vp.mapWidth * 0.085 * r;
      const ry = vp.mapHeight * 0.085 * r;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  // Tactical grid lines & A1..H8 ruler
  const spanX = activeBounds.map_max[0] - activeBounds.map_min[0];
  const spanZ = activeBounds.map_max[1] - activeBounds.map_min[1];
  let cols = Math.round(spanX / Math.max(1, activeBounds.grid_steps[0]));
  let rows = Math.round(spanZ / Math.max(1, activeBounds.grid_steps[1]));
  if (!Number.isFinite(cols) || cols < 4 || cols > 16) cols = 8;
  if (!Number.isFinite(rows) || rows < 4 || rows > 16) rows = 8;

  ctx.strokeStyle = drewPrimaryImage ? 'rgba(148, 163, 184, 0.16)' : 'rgba(148, 163, 184, 0.14)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let c = 1; c < cols; c++) {
    const x = vp.mapLeft + (c / cols) * vp.mapWidth;
    ctx.moveTo(x, vp.mapTop);
    ctx.lineTo(x, vp.mapTop + vp.mapHeight);
  }
  for (let r = 1; r < rows; r++) {
    const y = vp.mapTop + (r / rows) * vp.mapHeight;
    ctx.moveTo(vp.mapLeft, y);
    ctx.lineTo(vp.mapLeft + vp.mapWidth, y);
  }
  ctx.stroke();

  // Origin axes (X=0, Z=0) slightly emphasized
  const [ox, oy] = worldToScreen(0, 0, activeBounds, vp);
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.22)';
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  if (ox >= vp.mapLeft && ox <= vp.mapLeft + vp.mapWidth) {
    ctx.moveTo(ox, vp.mapTop);
    ctx.lineTo(ox, vp.mapTop + vp.mapHeight);
  }
  if (oy >= vp.mapTop && oy <= vp.mapTop + vp.mapHeight) {
    ctx.moveTo(vp.mapLeft, oy);
    ctx.lineTo(vp.mapLeft + vp.mapWidth, oy);
  }
  ctx.stroke();
  ctx.setLineDash([]);

  // In Aviation scale or zoomed-out view, draw glowing dashed rectangle highlighting the Tank Battlefield area
  if (mapScale === 'air' || cameraZoom < 0.48) {
    const [tx0, ty0] = worldToScreen(tankBounds.map_min[0], tankBounds.map_max[1], activeBounds, vp);
    const [tx1, ty1] = worldToScreen(tankBounds.map_max[0], tankBounds.map_min[1], activeBounds, vp);
    const tw = tx1 - tx0;
    const th = ty1 - ty0;

    ctx.save();
    ctx.fillStyle = 'rgba(245, 158, 11, 0.05)';
    ctx.fillRect(tx0, ty0, tw, th);

    ctx.shadowColor = 'rgba(245, 158, 11, 0.55)';
    ctx.shadowBlur = 8;
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.9)';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([6, 4]);
    ctx.strokeRect(tx0, ty0, tw, th);
    ctx.setLineDash([]);
    ctx.shadowBlur = 0;

    // Corner label
    const label = 'Танковая зона';
    ctx.font = '600 10px ui-sans-serif, system-ui, sans-serif';
    const lw = ctx.measureText(label).width + 10;
    const lx = tx0 + 2;
    const ly = ty0 - 16;
    ctx.fillStyle = 'rgba(11, 17, 27, 0.86)';
    ctx.fillRect(lx, ly, lw, 14);
    ctx.fillStyle = '#fde68a';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, lx + 5, ly + 7);
    ctx.restore();
  }

  // Outer tactical border
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(vp.mapLeft, vp.mapTop, vp.mapWidth, vp.mapHeight);

  // Coordinate ruler labels (A..H along top, 1..8 along left)
  ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.fillStyle = 'rgba(148, 163, 184, 0.72)';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const topLabelY = Math.max(12, vp.mapTop - 12);
  for (let c = 0; c < cols; c++) {
    const lx = vp.mapLeft + ((c + 0.5) / cols) * vp.mapWidth;
    if (lx > 20 && lx < vp.width - 20) {
      const letter = String.fromCharCode(65 + (c % 26));
      ctx.fillText(letter, lx, topLabelY);
    }
  }
  const leftLabelX = Math.max(14, vp.mapLeft - 14);
  for (let r = 0; r < rows; r++) {
    const ly = vp.mapTop + ((r + 0.5) / rows) * vp.mapHeight;
    if (ly > 20 && ly < vp.height - 20) {
      ctx.fillText(String(r + 1), leftLabelX, ly);
    }
  }

  ctx.restore();
}

function tracePolygon(
  ctx: CanvasRenderingContext2D,
  poly: number[][],
  bounds: MapBounds,
  vp: ViewportRect
): boolean {
  if (!poly || poly.length < 3) return false;
  let started = false;
  for (const pt of poly) {
    if (!pt || pt.length < 2) continue;
    const [sx, sy] = worldToScreen(pt[0], pt[1], bounds, vp);
    if (!started) {
      ctx.moveTo(sx, sy);
      started = true;
    } else {
      ctx.lineTo(sx, sy);
    }
  }
  if (started) ctx.closePath();
  return started;
}

/**
 * Draws mission death-zone barriers:
 * - Exterior of `battle_areas` inside the tank map frame filled with red diagonal hatching
 * - Interior of `exclude_areas` filled with red diagonal hatching + dashed red borders
 */
function drawMissionBarriers(
  ctx: CanvasRenderingContext2D,
  battleAreas: number[][][] | undefined,
  excludeAreas: number[][][] | undefined,
  activeBounds: MapBounds,
  tankBounds: MapBounds,
  vp: ViewportRect
): void {
  const hasBattle = Boolean(battleAreas && battleAreas.length > 0);
  const hasExclude = Boolean(excludeAreas && excludeAreas.length > 0);
  if (!hasBattle && !hasExclude) return;

  const patterns = getBarrierPatterns(ctx);
  const [tx0, ty0] = worldToScreen(tankBounds.map_min[0], tankBounds.map_max[1], activeBounds, vp);
  const [tx1, ty1] = worldToScreen(tankBounds.map_max[0], tankBounds.map_min[1], activeBounds, vp);

  ctx.save();

  if (hasBattle && battleAreas) {
    // Exterior death zone via evenodd winding inside the tank map rectangle
    ctx.beginPath();
    ctx.rect(tx0, ty0, tx1 - tx0, ty1 - ty0);
    let tracedAny = false;
    for (const poly of battleAreas) {
      if (tracePolygon(ctx, poly, activeBounds, vp)) {
        tracedAny = true;
      }
    }
    if (tracedAny) {
      ctx.fillStyle = patterns.exterior ?? 'rgba(239, 68, 68, 0.22)';
      ctx.fill('evenodd');

      // Crisp dashed tactical playable boundary outline
      ctx.beginPath();
      for (const poly of battleAreas) {
        tracePolygon(ctx, poly, activeBounds, vp);
      }
      ctx.strokeStyle = 'rgba(248, 113, 113, 0.85)';
      ctx.lineWidth = 1.7;
      ctx.setLineDash([7, 5]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  if (hasExclude && excludeAreas) {
    for (const poly of excludeAreas) {
      ctx.beginPath();
      if (!tracePolygon(ctx, poly, activeBounds, vp)) continue;
      ctx.fillStyle = patterns.exclude ?? 'rgba(239, 68, 68, 0.28)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(239, 68, 68, 0.92)';
      ctx.lineWidth = 1.6;
      ctx.setLineDash([5, 4]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  ctx.restore();
}

/**
 * Draws airfields (oriented runway strips) and helipads (circle-H tactical icons).
 */
function drawAirBases(
  ctx: CanvasRenderingContext2D,
  airfields: Airfield[] | undefined,
  helipads: Helipad[] | undefined,
  bounds: MapBounds,
  vp: ViewportRect,
  mapScale: MapScale,
  cameraZoom: number,
  hitTargets: HoverTarget[]
): void {
  const margin = 80;

  if (airfields && airfields.length > 0) {
    for (const af of airfields) {
      const [sx, sy] = worldToScreen(af.x, af.z, bounds, vp);
      if (sx < -margin || sx > vp.width + margin || sy < -margin || sy > vp.height + margin) {
        continue;
      }

      const teamColor = af.team === 1 ? COLOR_TEAM1 : af.team === 2 ? COLOR_TEAM2 : '#cbd5e1';
      const teamFill =
        af.team === 1
          ? 'rgba(12, 34, 56, 0.92)'
          : af.team === 2
            ? 'rgba(56, 15, 20, 0.92)'
            : 'rgba(15, 23, 42, 0.92)';
      const lenPx = Math.max(28, metersToPixels(af.length || 1200, bounds, vp));
      const widthPx = Math.max(7, Math.min(14, lenPx * 0.16));
      const halfL = lenPx * 0.5;
      const halfW = widthPx * 0.5;

      ctx.save();
      ctx.translate(sx, sy);
      ctx.rotate(af.yaw || 0);

      // Runway body
      ctx.fillStyle = teamFill;
      ctx.strokeStyle = teamColor;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.roundRect(-halfW, -halfL, widthPx, lenPx, 2);
      ctx.fill();
      ctx.stroke();

      // Threshold stripes at both ends
      ctx.strokeStyle = 'rgba(248, 250, 252, 0.85)';
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(-halfW + 1.8, -halfL + 3.2);
      ctx.lineTo(halfW - 1.8, -halfL + 3.2);
      ctx.moveTo(-halfW + 1.8, halfL - 3.2);
      ctx.lineTo(halfW - 1.8, halfL - 3.2);
      ctx.stroke();

      // Dashed centerline
      ctx.strokeStyle = 'rgba(248, 250, 252, 0.72)';
      ctx.lineWidth = 1.1;
      ctx.setLineDash([3.5, 3]);
      ctx.beginPath();
      ctx.moveTo(0, -halfL + 5.5);
      ctx.lineTo(0, halfL - 5.5);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();

      // Crisp label tag positioned ABOVE runway so nearby helipad labels below never overlap
      const label = af.team === 1 ? 'ВПП К1' : af.team === 2 ? 'ВПП К2' : 'ВПП';
      ctx.save();
      ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      const lw = ctx.measureText(label).width + 8;
      const lx = sx - lw / 2;
      const ly = sy - Math.min(halfL, 18) - 21;
      ctx.fillStyle = 'rgba(9, 14, 22, 0.88)';
      ctx.strokeStyle = teamColor;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(lx, ly, lw, 15, 3);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = teamColor;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, sx, ly + 8);
      ctx.restore();

      const lines = [
        `Команда ${af.team}${af.team === 1 ? ' (Синие)' : af.team === 2 ? ' (Красные)' : ''}`,
        af.length ? `Длина ВПП: ${Math.round(af.length)} м` : '',
        af.rank_tier ? `Ранг: ${af.rank_tier}` : '',
        `X ${Math.round(af.x)} м, Z ${Math.round(af.z)} м`,
      ].filter(Boolean);

      hitTargets.push({
        kind: 'airfield',
        screenX: sx,
        screenY: sy,
        radius: Math.max(14, Math.min(26, halfL * 0.7)),
        title: `Аэродром ${af.id || label}`,
        lines,
        accentColor: teamColor,
        worldX: af.x,
        worldY: 0,
        worldZ: af.z,
      });
    }
  }

  if (helipads && helipads.length > 0) {
    for (const hp of helipads) {
      const [sx, sy] = worldToScreen(hp.x, hp.z, bounds, vp);
      if (sx < -margin || sx > vp.width + margin || sy < -margin || sy > vp.height + margin) {
        continue;
      }

      const teamColor = hp.team === 1 ? COLOR_TEAM1 : hp.team === 2 ? COLOR_TEAM2 : '#cbd5e1';
      const haloFill =
        hp.team === 1
          ? 'rgba(56, 189, 248, 0.16)'
          : hp.team === 2
            ? 'rgba(239, 68, 68, 0.16)'
            : 'rgba(148, 163, 184, 0.14)';

      ctx.save();
      ctx.beginPath();
      ctx.arc(sx, sy, 12.5, 0, Math.PI * 2);
      ctx.fillStyle = haloFill;
      ctx.fill();

      ctx.beginPath();
      ctx.arc(sx, sy, 8.8, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(10, 16, 26, 0.94)';
      ctx.fill();
      ctx.lineWidth = 1.8;
      ctx.strokeStyle = teamColor;
      ctx.stroke();

      ctx.font = '800 10.5px ui-sans-serif, system-ui, sans-serif';
      ctx.fillStyle = teamColor;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('H', sx, sy + 0.5);

      if (mapScale === 'air' || cameraZoom < 0.58) {
        const tag = `Вертодром К${hp.team}`;
        ctx.font = '600 9.5px ui-sans-serif, system-ui, sans-serif';
        ctx.fillStyle = 'rgba(226, 232, 240, 0.85)';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(tag, sx, sy + 12);
      }
      ctx.restore();

      hitTargets.push({
        kind: 'helipad',
        screenX: sx,
        screenY: sy,
        radius: 12,
        title: `Вертодром К${hp.team}`,
        lines: [
          `Тип: ${hp.far ? 'Дальний' : 'Ближний'}`,
          `Команда ${hp.team}${hp.team === 1 ? ' (Синие)' : hp.team === 2 ? ' (Красные)' : ''}`,
          `X ${Math.round(hp.x)} м, Z ${Math.round(hp.z)} м`,
        ],
        accentColor: teamColor,
        worldX: hp.x,
        worldY: 0,
        worldZ: hp.z,
      });
    }
  }
}

/**
 * Computes active team ownership (0 = white neutral, 1 = team1 blue, 2 = team2 red)
 * for every capture zone at timeline timestamp `t`.
 */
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
        // Preserve initial team ownership (e.g., `bttl` 2-point battles start owned by Team 1 & Team 2)
        ownership.set(z.id, z.team ?? 0);
      }
    }
  }

  // Primary source: dynamic battle.zone_states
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

  // Fallback: capture events up to current time `t` for any zone not driven by zone_states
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

      // Determine capturing team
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

      // Match capture event to a capture zone by letter or nearest distance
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

function drawZones(
  ctx: CanvasRenderingContext2D,
  zones: MapZone[] | undefined,
  bounds: MapBounds,
  vp: ViewportRect,
  hitTargets: HoverTarget[],
  zoneOwnership?: Map<string, number>
): void {
  if (!zones || zones.length === 0) return;

  for (const zone of zones) {
    const [sx, sy] = worldToScreen(zone.x, zone.z, bounds, vp);
    const radiusPx = Math.max(9, metersToPixels(zone.radius ?? 110, bounds, vp));

    if (zone.kind === 'capture') {
      const ownerTeam = zoneOwnership?.get(zone.id) ?? zone.team ?? 0;

      // Authentic War Thunder capture zone colors: 0 = White neutral, 1 = Blue, 2 = Red
      let ringStroke = 'rgba(255, 255, 255, 0.85)';
      let ringFill = 'rgba(255, 255, 255, 0.08)';
      let badgeFill = 'rgba(12, 18, 28, 0.92)';
      let badgeStroke = COLOR_NEUTRAL;
      let letterColor = COLOR_NEUTRAL;
      let ownerLabel = 'Нейтральная';

      if (ownerTeam === 1) {
        ringStroke = 'rgba(56, 189, 248, 0.92)';
        ringFill = 'rgba(56, 189, 248, 0.16)';
        badgeFill = 'rgba(10, 32, 54, 0.94)';
        badgeStroke = COLOR_TEAM1;
        letterColor = '#7dd3fc';
        ownerLabel = 'Команда 1 (Синие)';
      } else if (ownerTeam === 2) {
        ringStroke = 'rgba(239, 68, 68, 0.92)';
        ringFill = 'rgba(239, 68, 68, 0.16)';
        badgeFill = 'rgba(56, 14, 20, 0.94)';
        badgeStroke = COLOR_TEAM2;
        letterColor = '#fca5a5';
        ownerLabel = 'Команда 2 (Красные)';
      }

      ctx.save();
      ctx.beginPath();
      ctx.arc(sx, sy, radiusPx, 0, Math.PI * 2);
      ctx.fillStyle = ringFill;
      ctx.fill();
      ctx.lineWidth = 1.6;
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = ringStroke;
      ctx.stroke();
      ctx.setLineDash([]);

      // Tactical diamond badge
      const d = 11.5;
      ctx.beginPath();
      ctx.moveTo(sx, sy - d);
      ctx.lineTo(sx + d, sy);
      ctx.lineTo(sx, sy + d);
      ctx.lineTo(sx - d, sy);
      ctx.closePath();
      ctx.fillStyle = badgeFill;
      ctx.fill();
      ctx.lineWidth = 1.8;
      ctx.strokeStyle = badgeStroke;
      ctx.stroke();

      ctx.font = '800 11px ui-sans-serif, system-ui, sans-serif';
      ctx.fillStyle = letterColor;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(zone.id, sx, sy + 0.5);
      ctx.restore();

      hitTargets.push({
        kind: 'zone',
        screenX: sx,
        screenY: sy,
        radius: 14,
        title: `Точка захвата ${zone.id}`,
        lines: [
          `Контроль: ${ownerLabel}`,
          `Координаты: X ${Math.round(zone.x)} м, Z ${Math.round(zone.z)} м`,
        ],
        accentColor: badgeStroke,
        worldX: zone.x,
        worldY: 0,
        worldZ: zone.z,
      });
    } else if (zone.kind === 'spawn_t1' || zone.kind === 'spawn_t2') {
      const isT1 = zone.kind === 'spawn_t1' || zone.team === 1;
      const color = isT1 ? COLOR_ALLY : COLOR_ENEMY;
      ctx.save();
      ctx.beginPath();
      ctx.arc(sx, sy, Math.min(radiusPx, 26), 0, Math.PI * 2);
      ctx.fillStyle = isT1 ? 'rgba(56, 189, 248, 0.12)' : 'rgba(239, 68, 68, 0.12)';
      ctx.fill();
      ctx.strokeStyle = isT1 ? 'rgba(56, 189, 248, 0.55)' : 'rgba(239, 68, 68, 0.55)';
      ctx.lineWidth = 1.25;
      ctx.stroke();

      // Spawn triangle emblem
      ctx.beginPath();
      ctx.moveTo(sx, sy - 6);
      ctx.lineTo(sx + 6, sy + 5);
      ctx.lineTo(sx - 6, sy + 5);
      ctx.closePath();
      ctx.fillStyle = color;
      ctx.fill();

      ctx.font = '600 9px ui-monospace, monospace';
      ctx.fillStyle = 'rgba(226, 232, 240, 0.85)';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(zone.id || (isT1 ? 'T1' : 'T2'), sx, sy + 8);
      ctx.restore();
    }
  }
}

function drawTrackTrail(
  ctx: CanvasRenderingContext2D,
  points: TrackPoint[],
  t: number,
  sampledX: number,
  sampledZ: number,
  lastIndex: number,
  bounds: MapBounds,
  vp: ViewportRect,
  color: string,
  isTarget: boolean,
  tailSeconds: number | null
): void {
  if (lastIndex < 0 || points.length === 0) return;

  const minTime = tailSeconds != null ? t - tailSeconds : -Infinity;
  let startIdx = 0;
  if (tailSeconds != null) {
    let lo = 0;
    let hi = lastIndex;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (points[mid].t < minTime) lo = mid + 1;
      else hi = mid;
    }
    startIdx = lo;
  }

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = isTarget ? 2.6 : 1.5;
  ctx.strokeStyle = color;
  ctx.globalAlpha = isTarget ? 0.92 : 0.48;

  ctx.beginPath();
  let penDown = false;
  let prevX = 0;
  let prevZ = 0;
  let prevT = 0;
  let prevV = -1;

  for (let i = startIdx; i <= lastIndex; i++) {
    const pt = points[i];
    if (penDown) {
      const dt = Math.max(0.1, pt.t - prevT);
      const dx = pt.x - prevX;
      const dz = pt.z - prevZ;
      const isAir =
        pt.vc === 'fighter' ||
        pt.vc === 'attacker' ||
        pt.vc === 'bomber' ||
        pt.vc === 'helicopter';
      const maxDist = isAir ? Math.max(600, dt * 450) : 110;
      if (dx * dx + dz * dz > maxDist * maxDist || pt.t - prevT > 16 || pt.v !== prevV) {
        penDown = false;
      }
    }
    const [sx, sy] = worldToScreen(pt.x, pt.z, bounds, vp);
    if (!penDown) {
      ctx.moveTo(sx, sy);
      penDown = true;
    } else {
      ctx.lineTo(sx, sy);
    }
    prevX = pt.x;
    prevZ = pt.z;
    prevT = pt.t;
    prevV = pt.v;
  }

  // Connect cleanly to exact interpolated current position (never across respawn teleports!)
  if (penDown) {
    const lastPt = points[lastIndex];
    const lastIsAir =
      lastPt.vc === 'fighter' ||
      lastPt.vc === 'attacker' ||
      lastPt.vc === 'bomber' ||
      lastPt.vc === 'helicopter';
    const maxEndDist = lastIsAir ? 600 : 110;
    const dx = sampledX - prevX;
    const dz = sampledZ - prevZ;
    if (dx * dx + dz * dz <= maxEndDist * maxEndDist) {
      const [ex, ey] = worldToScreen(sampledX, sampledZ, bounds, vp);
      ctx.lineTo(ex, ey);
    }
  }
  ctx.stroke();
  ctx.restore();
}

function drawLookCone(
  ctx: CanvasRenderingContext2D,
  sx: number,
  sy: number,
  lookYaw: number,
  color: string,
  isTarget: boolean,
  bounds: MapBounds,
  vp: ViewportRect
): void {
  // Convention: 0 = North (+Z), +pi/2 = East (+X).
  // Screen vector: (sin(yaw), -cos(yaw)) -> canvas angle = yaw - pi/2.
  const canvasAngle = lookYaw - Math.PI / 2;
  const halfFov = (isTarget ? 21 : 17) * (Math.PI / 180);
  const worldConeLen = isTarget ? 260 : 190;
  const coneLen = Math.max(isTarget ? 34 : 24, Math.min(130, metersToPixels(worldConeLen, bounds, vp)));

  ctx.save();
  const grad = ctx.createRadialGradient(sx, sy, 4, sx, sy, coneLen);
  if (isTarget) {
    grad.addColorStop(0, 'rgba(245, 158, 11, 0.42)');
    grad.addColorStop(1, 'rgba(245, 158, 11, 0.02)');
  } else if (color === COLOR_SQUAD) {
    grad.addColorStop(0, 'rgba(34, 197, 94, 0.34)');
    grad.addColorStop(1, 'rgba(34, 197, 94, 0.01)');
  } else if (color === COLOR_ALLY) {
    grad.addColorStop(0, 'rgba(56, 189, 248, 0.28)');
    grad.addColorStop(1, 'rgba(56, 189, 248, 0.01)');
  } else {
    grad.addColorStop(0, 'rgba(239, 68, 68, 0.30)');
    grad.addColorStop(1, 'rgba(239, 68, 68, 0.01)');
  }

  ctx.beginPath();
  ctx.moveTo(sx, sy);
  ctx.arc(sx, sy, coneLen, canvasAngle - halfFov, canvasAngle + halfFov);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  // Crisp center aim ray
  const dirX = Math.sin(lookYaw);
  const dirY = -Math.cos(lookYaw);
  ctx.beginPath();
  ctx.moveTo(sx, sy);
  ctx.lineTo(sx + dirX * coneLen * 0.92, sy + dirY * coneLen * 0.92);
  ctx.strokeStyle = isTarget
    ? 'rgba(251, 191, 36, 0.72)'
    : color === COLOR_SQUAD
      ? 'rgba(134, 239, 172, 0.52)'
      : 'rgba(226, 232, 240, 0.32)';
  ctx.lineWidth = isTarget ? 1.4 : 0.9;
  ctx.stroke();
  ctx.restore();
}

function drawPlayerMarker(
  ctx: CanvasRenderingContext2D,
  sx: number,
  sy: number,
  hullYaw: number | null,
  alive: boolean,
  color: string,
  isTarget: boolean,
  vehicleClassRaw: string | undefined,
  label: string,
  showLabel: boolean
): void {
  ctx.save();

  const vc = normalizeVehicleClass(vehicleClassRaw);
  if (!alive) {
    // Darkened vehicle wreck icon at death position
    drawVehicleIconCanvas(ctx, sx, sy, vc, color, hullYaw, false, true);
    ctx.restore();
    return;
  }

  drawVehicleIconCanvas(ctx, sx, sy, vc, color, hullYaw, isTarget, false);

  if (showLabel && label) {
    ctx.font = isTarget
      ? '700 11px ui-sans-serif, system-ui, sans-serif'
      : '500 10px ui-sans-serif, system-ui, sans-serif';
    const textW = ctx.measureText(label).width;
    const lx = sx + (isTarget ? 15 : 11);
    const ly = sy - 11;
    ctx.fillStyle = 'rgba(8, 12, 18, 0.84)';
    ctx.fillRect(lx - 3, ly - 7, textW + 6, 14);
    ctx.fillStyle = isTarget ? '#fde68a' : color === COLOR_SQUAD ? '#86efac' : '#e2e8f0';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, lx, ly);
  }

  ctx.restore();
}

function drawEventIcon(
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
    ctx.strokeStyle = '#fbbf24';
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

function drawShotTrajectory(
  ctx: CanvasRenderingContext2D,
  ev: ShotEventLike,
  currentTime: number,
  bounds: MapBounds,
  vp: ViewportRect,
  color: string,
  hitTargets: HoverTarget[],
  options: {
    baseAlpha: number;
    isHovered?: boolean;
    isDimmed?: boolean;
    battleLabel?: string;
  }
): void {
  if (!ev.has_actor_pos || ev.actor_x == null || ev.actor_z == null) return;

  const dx = ev.x - ev.actor_x;
  const dz = ev.z - ev.actor_z;
  const dist = Math.hypot(dx, dz);
  if (!Number.isFinite(dist) || dist <= 15) return;

  const [ax, ay] = worldToScreen(ev.actor_x, ev.actor_z, bounds, vp);
  const [tx, ty] = worldToScreen(ev.x, ev.z, bounds, vp);
  const sdx = tx - ax;
  const sdy = ty - ay;
  const sLen = Math.hypot(sdx, sdy);
  if (sLen < 2) return;
  const ang = Math.atan2(sdy, sdx);

  const isAir = Boolean(ev.is_air_weapon);
  const hasFlightPhase = ev.launch_t != null && ev.launch_t < ev.t - 0.5;
  const isInFlight =
    hasFlightPhase && currentTime >= (ev.launch_t as number) && currentTime < ev.t;
  const isRecentKill = currentTime >= ev.t && currentTime - ev.t <= 12;
  const isHovered = Boolean(options.isHovered);
  const isDimmed = Boolean(options.isDimmed);

  const lineAlpha = isDimmed
    ? 0.14
    : isHovered
      ? 0.95
      : isRecentKill
        ? 0.95
        : options.baseAlpha;
  const lineWidth = isHovered ? 2.1 : isRecentKill ? 2.0 : 1.45;

  ctx.save();
  if (isInFlight) {
    const launchT = ev.launch_t as number;
    const frac = Math.max(0, Math.min(1, (currentTime - launchT) / (ev.t - launchT)));
    const px = ax + sdx * frac;
    const py = ay + sdy * frac;

    // Full faint target guide line from drop/launch point to impact
    ctx.save();
    ctx.globalAlpha = isDimmed ? 0.08 : isHovered ? 0.42 : 0.3;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.25;
    ctx.setLineDash([4, 5]);
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(tx, ty);
    ctx.stroke();
    ctx.restore();

    // Bright active segment from drop/launch point to current ordnance position
    ctx.save();
    ctx.globalAlpha = isDimmed ? 0.25 : 0.98;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.2;
    ctx.shadowColor = color;
    ctx.shadowBlur = 6;
    ctx.setLineDash(isAir ? [8, 4] : [5, 4]);
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(px, py);
    ctx.stroke();
    ctx.setLineDash([]);

    // Glowing projectile / bomb dot moving along the trajectory
    ctx.beginPath();
    ctx.arc(px, py, 6.2, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.globalAlpha = isDimmed ? 0.15 : 0.28;
    ctx.fill();

    ctx.globalAlpha = isDimmed ? 0.35 : 1;
    ctx.beginPath();
    ctx.arc(px, py, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = color;
    ctx.stroke();
    ctx.restore();
  } else {
    ctx.globalAlpha = lineAlpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    if (isHovered) {
      ctx.shadowColor = color;
      ctx.shadowBlur = 6;
    }
    ctx.setLineDash(isAir ? [8, 4] : [5, 4]);
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(tx, ty);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.shadowBlur = 0;

    // Small directional arrowhead pointing at (x, z)
    const tipPull = sLen > 14 ? 5.5 : 0;
    const tipX = tx - Math.cos(ang) * tipPull;
    const tipY = ty - Math.sin(ang) * tipPull;
    const arrowLen = isHovered || isRecentKill ? 7.5 : 6.2;
    const arrowHalfW = isHovered || isRecentKill ? 3.8 : 3.1;
    ctx.save();
    ctx.translate(tipX, tipY);
    ctx.rotate(ang);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(-arrowLen, -arrowHalfW);
    ctx.lineTo(-arrowLen * 0.72, 0);
    ctx.lineTo(-arrowLen, arrowHalfW);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // Origin marker at (actor_x, actor_z)
  ctx.globalAlpha = isDimmed
    ? 0.18
    : isInFlight || isHovered || isRecentKill
      ? 0.96
      : Math.max(0.65, lineAlpha);
  if (isAir) {
    const r = 4.5;
    ctx.beginPath();
    ctx.moveTo(ax, ay - r);
    ctx.lineTo(ax + r, ay);
    ctx.lineTo(ax, ay + r);
    ctx.lineTo(ax - r, ay);
    ctx.closePath();
    ctx.fillStyle = 'rgba(9, 14, 22, 0.92)';
    ctx.fill();
    ctx.lineWidth = 1.7;
    ctx.strokeStyle = color;
    ctx.stroke();
  } else {
    const r = 3.2;
    ctx.beginPath();
    ctx.arc(ax, ay, r, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(9, 14, 22, 0.92)';
    ctx.fill();
    ctx.lineWidth = 1.7;
    ctx.strokeStyle = color;
    ctx.stroke();
  }
  ctx.restore();

  const lines: string[] = [];
  if (options.battleLabel) {
    lines.push(`${options.battleLabel} · ${formatTime(ev.launch_t ?? ev.t)}`);
  }
  lines.push(`${ev.actor_name || '?'} → ${ev.target_name || '?'}`);
  if (ev.weapon) {
    lines.push(`Оружие: ${formatVehicleName(ev.weapon)}`);
  }
  lines.push(`Дистанция: ${Math.round(dist)} м`);
  if (isAir) {
    if (ev.actor_y != null) {
      lines.push(`Высота сброса: ${Math.round(ev.actor_y)} м`);
    }
    if (ev.launch_t != null && ev.t >= ev.launch_t) {
      lines.push(`Время полёта: ${(ev.t - ev.launch_t).toFixed(1)} с`);
    }
  }

  hitTargets.push({
    kind: 'event',
    screenX: ax,
    screenY: ay,
    radius: isAir ? 8 : 7,
    title: isAir ? 'Сброс / пуск (авиация)' : 'Позиция выстрела',
    lines,
    accentColor: color,
    jumpTime: ev.launch_t ?? ev.t,
    worldX: ev.actor_x,
    worldY: ev.actor_y ?? 0,
    worldZ: ev.actor_z,
  });
}

function sampleProjectileAtTime(
  points: ProjectilePoint[],
  t: number
): { x: number; y: number; z: number; vx: number; vz: number; lastIdx: number } {
  const n = points.length;
  if (n === 1 || t <= points[0].t) {
    const p0 = points[0];
    const p1 = n > 1 ? points[1] : p0;
    return { x: p0.x, y: p0.y, z: p0.z, vx: p1.x - p0.x, vz: p1.z - p0.z, lastIdx: 0 };
  }
  const last = points[n - 1];
  if (t >= last.t) {
    const prev = points[n - 2];
    return { x: last.x, y: last.y, z: last.z, vx: last.x - prev.x, vz: last.z - prev.z, lastIdx: n - 1 };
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
  let vz = b.z - a.z;
  if (vx === 0 && vz === 0 && lo > 0) {
    vx = a.x - points[lo - 1].x;
    vz = a.z - points[lo - 1].z;
  }
  return {
    x: a.x + (b.x - a.x) * frac,
    y: a.y + (b.y - a.y) * frac,
    z: a.z + (b.z - a.z) * frac,
    vx,
    vz,
    lastIdx: lo,
  };
}

function drawProjectileTrajectory(
  ctx: CanvasRenderingContext2D,
  proj: ProjectileTrack,
  currentTime: number,
  bounds: MapBounds,
  vp: ViewportRect,
  color: string,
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
  const points = sanitizeProjectilePoints(proj.points, 0);
  if (points.length < 2) return;

  const forceFull = Boolean(options.forceFull);
  if (!forceFull && currentTime < proj.launch_t) return;

  const effectiveEndT = getEffectiveProjectileEndT(proj, points);
  if (options.minActionTime != null && Math.max(proj.launch_t, effectiveEndT) < options.minActionTime) {
    return;
  }
  const isHovered = Boolean(options.isHovered);
  const isDimmed = Boolean(options.isDimmed);
  const isInFlight = !forceFull && currentTime >= proj.launch_t && currentTime <= effectiveEndT;
  const isRecentImpact = !forceFull && currentTime > effectiveEndT && currentTime - effectiveEndT <= 15;
  const dashPattern =
    proj.kind === 'bomb' ? [7, 4] : proj.kind === 'sam_atgm' ? [4, 3] : [6, 3];

  const [sx0, sy0] = worldToScreen(points[0].x, points[0].z, bounds, vp);
  const lastPt = points[points.length - 1];
  const [sxLast, syLast] = worldToScreen(lastPt.x, lastPt.z, bounds, vp);

  // Compute path distance & max altitude for tooltip
  let pathDist = 0;
  let maxY = points[0].y;
  for (let i = 0; i < points.length; i++) {
    if (points[i].y > maxY) maxY = points[i].y;
    if (i > 0) {
      pathDist += Math.hypot(
        points[i].x - points[i - 1].x,
        points[i].y - points[i - 1].y,
        points[i].z - points[i - 1].z
      );
    }
  }
  if (pathDist < 1 && points.length >= 2) {
    pathDist = Math.hypot(lastPt.x - points[0].x, lastPt.y - points[0].y, lastPt.z - points[0].z);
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
  if (options.battleLabel) {
    lines.push(`${options.battleLabel} · ${formatTime(proj.launch_t)}`);
  }
  if (proj.owner_name) {
    lines.push(`Пуск: ${proj.owner_name}`);
  }
  if (proj.weapon) {
    lines.push(`Оружие: ${formatVehicleName(proj.weapon)}`);
  }
  lines.push(`Время полёта: ${Math.max(0, effectiveEndT - proj.launch_t).toFixed(1)} с`);
  lines.push(`Дистанция: ${Math.round(pathDist)} м`);
  lines.push(`Макс. высота: ${Math.round(maxY)} м`);

  ctx.save();

  if (isInFlight) {
    // Faint full-curve preview
    if (points.length >= 2) {
      ctx.save();
      ctx.globalAlpha = isDimmed ? 0.08 : isHovered ? 0.42 : 0.22;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.25;
      ctx.setLineDash([4, 5]);
      ctx.beginPath();
      ctx.moveTo(sx0, sy0);
      for (let i = 1; i < points.length; i++) {
        const [px, py] = worldToScreen(points[i].x, points[i].z, bounds, vp);
        ctx.lineTo(px, py);
      }
      ctx.stroke();
      ctx.restore();
    }

    // Active flight curve up to live interpolated head
    const head = sampleProjectileAtTime(points, currentTime);
    const [shx, shy] = worldToScreen(head.x, head.z, bounds, vp);

    ctx.save();
    ctx.globalAlpha = isDimmed ? 0.25 : 0.96;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.shadowColor = color;
    ctx.shadowBlur = 6;
    ctx.beginPath();
    ctx.moveTo(sx0, sy0);
    for (let i = 1; i <= head.lastIdx; i++) {
      const [px, py] = worldToScreen(points[i].x, points[i].z, bounds, vp);
      ctx.lineTo(px, py);
    }
    ctx.lineTo(shx, shy);
    ctx.stroke();
    ctx.restore();

    // Glowing moving ordnance dot + directional chevron
    const [vdx, vdy] = worldToScreen(head.x + head.vx, head.z + head.vz, bounds, vp);
    const velAng = Math.atan2(vdy - shy, vdx - shx);

    ctx.save();
    ctx.beginPath();
    ctx.arc(shx, shy, 6.5, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.globalAlpha = isDimmed ? 0.16 : 0.28;
    ctx.fill();

    ctx.globalAlpha = isDimmed ? 0.35 : 1;
    ctx.beginPath();
    ctx.arc(shx, shy, 3.0, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = color;
    ctx.stroke();

    if (Number.isFinite(velAng) && (head.vx !== 0 || head.vz !== 0)) {
      ctx.translate(shx, shy);
      ctx.rotate(velAng);
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(8.5, 0);
      ctx.lineTo(2.5, -3.2);
      ctx.lineTo(4.0, 0);
      ctx.lineTo(2.5, 3.2);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();

    hitTargets.push({
      kind: 'event',
      screenX: shx,
      screenY: shy,
      radius: 10,
      title: `${kindLabel} (в полёте)`,
      lines,
      accentColor: color,
      jumpTime: proj.launch_t,
      worldX: head.x,
      worldY: head.y,
      worldZ: head.z,
    });
  } else {
    // Full real curved trajectory as tactical dashed curve
    const lineAlpha = isDimmed
      ? 0.14
      : isHovered
        ? 0.92
        : isRecentImpact
          ? 0.88
          : options.baseAlpha;
    const lineWidth = isHovered ? 2.1 : isRecentImpact ? 1.9 : 1.5;

    if (points.length >= 2) {
      ctx.save();
      ctx.globalAlpha = lineAlpha;
      ctx.strokeStyle = color;
      ctx.lineWidth = lineWidth;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (isHovered || isRecentImpact) {
        ctx.shadowColor = color;
        ctx.shadowBlur = 5;
      }
      ctx.setLineDash(dashPattern);
      ctx.beginPath();
      ctx.moveTo(sx0, sy0);
      for (let i = 1; i < points.length; i++) {
        const [px, py] = worldToScreen(points[i].x, points[i].z, bounds, vp);
        ctx.lineTo(px, py);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    // Small impact ring/cross at points[last]
    ctx.save();
    ctx.globalAlpha = isDimmed ? 0.18 : isHovered || isRecentImpact ? 0.95 : Math.max(0.6, lineAlpha);
    ctx.beginPath();
    ctx.arc(sxLast, syLast, 3.8, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(9, 14, 22, 0.88)';
    ctx.fill();
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = color;
    ctx.stroke();

    const c = 2.4;
    ctx.beginPath();
    ctx.moveTo(sxLast - c, syLast - c);
    ctx.lineTo(sxLast + c, syLast + c);
    ctx.moveTo(sxLast + c, syLast - c);
    ctx.lineTo(sxLast - c, syLast + c);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.3;
    ctx.stroke();
    ctx.restore();
  }

  // Crisp launch diamond (◆) at points[0]
  ctx.globalAlpha = isDimmed
    ? 0.18
    : isInFlight || isHovered || isRecentImpact
      ? 0.96
      : Math.max(0.65, options.baseAlpha);
  const r = 4.6;
  ctx.beginPath();
  ctx.moveTo(sx0, sy0 - r);
  ctx.lineTo(sx0 + r, sy0);
  ctx.lineTo(sx0, sy0 + r);
  ctx.lineTo(sx0 - r, sy0);
  ctx.closePath();
  ctx.fillStyle = 'rgba(9, 14, 22, 0.92)';
  ctx.fill();
  ctx.lineWidth = 1.7;
  ctx.strokeStyle = color;
  ctx.stroke();
  ctx.restore();

  hitTargets.push({
    kind: 'event',
    screenX: sx0,
    screenY: sy0,
    radius: 8,
    title: kindLabel,
    lines,
    accentColor: color,
    jumpTime: proj.launch_t,
    worldX: points[0].x,
    worldY: points[0].y,
    worldZ: points[0].z,
  });
}

function findPlayerDeathTime(points: TrackPoint[], lastIndex: number): number {
  if (points.length === 0) return 0;
  let i = Math.max(0, Math.min(lastIndex, points.length - 1));
  while (i > 0 && !points[i].alive) {
    i--;
  }
  return points[i].t;
}

function renderSingleBattle(
  ctx: CanvasRenderingContext2D,
  battle: BattleRecord,
  filters: SingleBattleFilters,
  currentTime: number,
  camera: CameraState,
  activeBounds: MapBounds,
  tankBounds: MapBounds,
  mapScale: MapScale,
  mapMeta: MapMetaResponse | null | undefined,
  vp: ViewportRect,
  hitTargets: HoverTarget[]
): void {
  const battleAreas = battle.battle_areas?.length ? battle.battle_areas : mapMeta?.battle_areas;
  const excludeAreas = battle.exclude_areas?.length ? battle.exclude_areas : mapMeta?.exclude_areas;
  const zones = battle.zones?.length ? battle.zones : mapMeta?.zones;
  const airfields = battle.airfields?.length ? battle.airfields : mapMeta?.airfields;
  const helipads = battle.helipads?.length ? battle.helipads : mapMeta?.helipads;

  if (filters.showBarriers) {
    drawMissionBarriers(ctx, battleAreas, excludeAreas, activeBounds, tankBounds, vp);
  }

  if (filters.showAirBases) {
    drawAirBases(ctx, airfields, helipads, activeBounds, vp, mapScale, camera.zoom, hitTargets);
  }

  if (filters.showZones) {
    const zoneOwnership = computeZoneOwnershipAtTime(battle, zones, currentTime);
    drawZones(ctx, zones, activeBounds, vp, hitTargets, zoneOwnership);
  }

  const playersByUid = new Map<string, PlayerSummary>();
  for (const p of battle.players) {
    playersByUid.set(p.uid, p);
  }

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
  const tailSeconds =
    filters.trailMode === 'tail' ? Math.max(1, Number(filters.trailSeconds) || 90) : null;
  const minActionTime = tailSeconds != null ? currentTime - tailSeconds : -Infinity;
  const isPlayerClassVisible = (vc: VehicleClass, isTarget: boolean): boolean =>
    isTarget || focusActive
      ? true
      : isAirVehicleClass(vc)
        ? filters.showAir
        : filters.showGround;

  // Draw non-target players first, squadmates above regular units, target player on top
  const orderedPlayers = [...battle.players].sort((a, b) => {
    if (a.uid === targetUid) return 1;
    if (b.uid === targetUid) return -1;
    const aSquad = isSquadmate(a);
    const bSquad = isSquadmate(b);
    if (aSquad !== bSquad) return aSquad ? 1 : -1;
    return 0;
  });

  // Pass 1: Trails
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
    const rawClass =
      sampled.vehicleClass ||
      player.vehicle_classes?.[sampled.vehicleIdx] ||
      player.vehicle_class ||
      'medium_tank';
    const vc = normalizeVehicleClass(rawClass);
    if (!isPlayerClassVisible(vc, isTarget)) continue;

    const color = isTarget ? COLOR_TARGET : isSquad ? COLOR_SQUAD : isAlly ? COLOR_ALLY : COLOR_ENEMY;
    drawTrackTrail(
      ctx,
      pts,
      currentTime,
      sampled.x,
      sampled.z,
      sampled.lastIndex,
      activeBounds,
      vp,
      color,
      isTarget,
      tailSeconds
    );
  }

  // Pass 2: Look cones (only when telemetry actually has look angles)
  if (filters.showLookCones) {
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
      if (!sampled || !sampled.alive || sampled.lookYaw == null) continue;
      const rawClass =
        sampled.vehicleClass ||
        player.vehicle_classes?.[sampled.vehicleIdx] ||
        player.vehicle_class ||
        'medium_tank';
      const vc = normalizeVehicleClass(rawClass);
      if (!isPlayerClassVisible(vc, isTarget)) continue;

      const [sx, sy] = worldToScreen(sampled.x, sampled.z, activeBounds, vp);
      const color = isTarget ? COLOR_TARGET : isSquad ? COLOR_SQUAD : isAlly ? COLOR_ALLY : COLOR_ENEMY;
      drawLookCone(ctx, sx, sy, sampled.lookYaw, color, isTarget, activeBounds, vp);
    }
  }

  // Pass 2b: Real curved projectiles (bombs, SAMs, ATGMs, missiles) + unguided shot trajectories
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
      if (!isProjectileAllowed(proj.kind, filters)) continue;
      if (proj.launch_t > currentTime) continue;
      if (tailSeconds != null && Math.max(proj.launch_t, proj.end_t) < minActionTime) continue;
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
              ? '#2dd4bf'
              : COLOR_ALLY
            : COLOR_ENEMY;

      drawProjectileTrajectory(ctx, proj, currentTime, activeBounds, vp, color, hitTargets, {
        baseAlpha: 0.42,
        minActionTime: tailSeconds != null ? minActionTime : undefined,
      });
      renderedProjIds.add(proj.id);
    }
  }

  if (filters.showShotLines && filters.showGunShots && battle.events && battle.events.length > 0) {
    for (const ev of battle.events) {
      if (ev.type !== 'kill' || !ev.has_actor_pos) continue;
      if (ev.projectile_id && renderedProjIds.has(ev.projectile_id)) continue;
      if ((ev.launch_t ?? ev.t) > currentTime) continue;
      if (tailSeconds != null && ev.t < minActionTime) continue;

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
      drawShotTrajectory(ctx, ev, currentTime, activeBounds, vp, color, hitTargets, {
        baseAlpha: 0.42,
      });
    }
  }

  // Pass 3: Events up to currentTime
  if (filters.showEvents && battle.events && battle.events.length > 0) {
    for (const ev of battle.events) {
      if (ev.t > currentTime) continue;
      if (tailSeconds != null && ev.t < minActionTime) continue;
      if (ev.type !== 'kill' && ev.type !== 'death' && ev.type !== 'capture') continue;
      if (focusActive) {
        if (!isFocusUid(ev.actor_uid) && !isFocusUid(ev.target_uid)) continue;
      } else if (ev.actor_uid || ev.target_uid) {
        const actorHidden = !ev.actor_uid || Boolean(filters.hiddenPlayerUids[ev.actor_uid]);
        const targetHidden = !ev.target_uid || Boolean(filters.hiddenPlayerUids[ev.target_uid]);
        if (actorHidden && targetHidden) continue;
      }
      const [sx, sy] = worldToScreen(ev.x, ev.z, activeBounds, vp);
      const age = currentTime - ev.t;
      const isRecent = age <= 18;
      const alpha = isRecent ? 1 : 0.62;
      drawEventIcon(ctx, sx, sy, ev.type, isRecent, alpha);

      const title =
        ev.type === 'kill'
          ? `Уничтожение (${formatTime(ev.t)})`
          : ev.type === 'death'
            ? `Потеря техники (${formatTime(ev.t)})`
            : `Захват точки (${formatTime(ev.t)})`;
      const lines: string[] = [];
      if (ev.actor_name && ev.target_name) {
        lines.push(`${ev.actor_name} → ${ev.target_name}`);
      } else if (ev.actor_name) {
        lines.push(ev.actor_name);
      }
      if (ev.weapon) lines.push(`Оружие: ${ev.weapon}`);
      if (ev.text) lines.push(ev.text);
      lines.push(`Координаты: X ${Math.round(ev.x)} м, Z ${Math.round(ev.z)} м`);

      hitTargets.push({
        kind: 'event',
        screenX: sx,
        screenY: sy,
        radius: 10,
        title,
        lines,
        accentColor:
          ev.type === 'death' ? COLOR_ENEMY : ev.type === 'capture' ? COLOR_CAPTURE : '#fbbf24',
        jumpTime: ev.t,
        worldX: ev.x,
        worldY: ev.y ?? 0,
        worldZ: ev.z,
      });
    }
  }

  // Pass 3b: Destroyed Vehicle Wrecks (Трупы техники) — darkened vehicle icons at exact death locations
  if (filters.showWrecks && battle.events && battle.events.length > 0) {
    for (const ev of battle.events) {
      if (ev.t > currentTime) continue;
      if (tailSeconds != null && ev.t < minActionTime) continue;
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

      // Determine exact vehicle class & heading at the moment of destruction
      let wreckVcRaw: string | undefined = victimPlayer?.vehicle_class;
      let wreckYaw: number | null = null;
      if (victimUid && battle.tracks[victimUid]?.length) {
        const atDeath = sampleTrackAtTime(battle.tracks[victimUid], Math.max(0, ev.t - 0.5));
        if (atDeath) {
          wreckVcRaw =
            atDeath.vehicleClass ||
            victimPlayer?.vehicle_classes?.[atDeath.vehicleIdx] ||
            wreckVcRaw;
          wreckYaw = atDeath.hullYaw;
        }
      }

      const wreckVc = normalizeVehicleClass(wreckVcRaw);
      if (!isPlayerClassVisible(wreckVc, isVictimTarget)) continue;
      const wreckColor = isVictimSquad
        ? COLOR_SQUAD_WRECK
        : getWreckColor(isVictimTarget, isVictimAlly);
      const [sx, sy] = worldToScreen(ev.x, ev.z, activeBounds, vp);

      drawVehicleIconCanvas(ctx, sx, sy, wreckVc, wreckColor, wreckYaw, isVictimTarget, true);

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
        screenX: sx,
        screenY: sy,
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
        worldY: ev.y ?? 0,
        worldZ: ev.z,
      });
    }
  }

  // Pass 4: Authentic War Thunder Vehicle Markers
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
    if (!sampled.alive && !filters.showWrecks) continue;
    if (!sampled.alive && tailSeconds != null) {
      const deathT = findPlayerDeathTime(pts, sampled.lastIndex);
      if (deathT < minActionTime) continue;
    }

    const rawClass =
      sampled.vehicleClass ||
      player.vehicle_classes?.[sampled.vehicleIdx] ||
      player.vehicle_class ||
      'medium_tank';
    const vc = normalizeVehicleClass(rawClass);
    if (!isPlayerClassVisible(vc, isTarget)) continue;

    const [sx, sy] = worldToScreen(sampled.x, sampled.z, activeBounds, vp);
    const color = !sampled.alive
      ? isSquad
        ? COLOR_SQUAD_WRECK
        : getWreckColor(isTarget, isAlly)
      : isTarget
        ? COLOR_TARGET
        : isSquad
          ? COLOR_SQUAD
          : isAlly
            ? COLOR_ALLY
            : COLOR_ENEMY;
    const showLabel =
      sampled.alive &&
      (isTarget || isSquad || camera.zoom >= 1.55 || (mapScale === 'air' && isAirVehicleClass(vc)));

    drawPlayerMarker(
      ctx,
      sx,
      sy,
      sampled.hullYaw,
      sampled.alive,
      color,
      isTarget,
      vc,
      player.name,
      showLabel
    );

    const veh = player.vehicles?.[sampled.vehicleIdx] || player.vehicles?.[0] || '';
    const roleLabel = isTarget ? 'Целевой игрок' : isSquad ? 'Отряд' : isAlly ? 'Союзник' : 'Противник';
    const lines = [
      `${roleLabel} · Команда ${player.team}`,
      `Класс: ${getVehicleClassLabelRu(vc)}`,
      veh ? `Техника: ${formatVehicleName(veh)}` : '',
      `Киллы/Смерти: ${player.kills} / ${player.deaths}`,
      isAirVehicleClass(vc)
        ? `X ${Math.round(sampled.x)} м, Z ${Math.round(sampled.z)} м, H ${Math.round(sampled.y)} м`
        : `X ${Math.round(sampled.x)} м, Z ${Math.round(sampled.z)} м`,
    ].filter(Boolean);

    hitTargets.push({
      kind: 'player',
      screenX: sx,
      screenY: sy,
      radius: isTarget ? 14 : 11,
      title: player.name,
      lines,
      accentColor: color,
      worldX: sampled.x,
      worldY: sampled.y,
      worldZ: sampled.z,
    });
  }
}

function drawOverlayDirectionArrows(
  ctx: CanvasRenderingContext2D,
  points: TrackPoint[],
  bounds: MapBounds,
  vp: ViewportRect,
  color: string,
  vehicleClasses?: (VehicleClass | string)[]
): void {
  if (points.length < 4) return;
  const stride = Math.max(4, Math.floor(points.length / 5));
  ctx.save();
  ctx.fillStyle = color;
  for (let i = stride; i < points.length - 1; i += stride) {
    const a = points[i - 1];
    const b = points[i];
    if (b.v !== a.v) continue;
    const dt = Math.max(0.1, b.t - a.t);
    const vc = b.vc || vehicleClasses?.[b.v];
    const isAir = isAirVehicleClass(normalizeVehicleClass(vc));
    const maxDist = isAir ? Math.max(600, dt * 450) : 280;
    const dxw = b.x - a.x;
    const dzw = b.z - a.z;
    const distSq = dxw * dxw + dzw * dzw;
    if (distSq < 100 || distSq > maxDist * maxDist) continue;
    const [ax, ay] = worldToScreen(a.x, a.z, bounds, vp);
    const [bx, by] = worldToScreen(b.x, b.z, bounds, vp);
    const ang = Math.atan2(by - ay, bx - ax);
    ctx.save();
    ctx.translate(bx, by);
    ctx.rotate(ang);
    ctx.beginPath();
    ctx.moveTo(5, 0);
    ctx.lineTo(-4, -3.5);
    ctx.lineTo(-4, 3.5);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
  ctx.restore();
}

function renderOverlayMode(
  ctx: CanvasRenderingContext2D,
  overlay: OverlayResponse,
  filters: OverlayFilters,
  currentTime: number,
  camera: CameraState,
  activeBounds: MapBounds,
  tankBounds: MapBounds,
  mapScale: MapScale,
  mapMeta: MapMetaResponse | null | undefined,
  vp: ViewportRect,
  heatmapCache: HeatmapCanvasCache,
  hitTargets: HoverTarget[]
): void {
  const battleAreas = overlay.battle_areas?.length ? overlay.battle_areas : mapMeta?.battle_areas;
  const excludeAreas = overlay.exclude_areas?.length ? overlay.exclude_areas : mapMeta?.exclude_areas;
  const zones = overlay.zones?.length ? overlay.zones : mapMeta?.zones;
  const airfields = overlay.airfields?.length ? overlay.airfields : mapMeta?.airfields;
  const helipads = overlay.helipads?.length ? overlay.helipads : mapMeta?.helipads;

  if (filters.showBarriers) {
    drawMissionBarriers(ctx, battleAreas, excludeAreas, activeBounds, tankBounds, vp);
  }

  // 1. Heatmap layer stretched in world-meter bounds
  if (filters.heatmapLayer !== 'off' && overlay.heatmap && filters.heatmapOpacity > 0.01) {
    const offCanvas = getOrBuildHeatmapCanvas(overlay.heatmap, filters.heatmapLayer, heatmapCache);
    if (offCanvas) {
      const hmBounds = sanitizeBounds(overlay.heatmap.bounds);
      const [x0, y0] = worldToScreen(hmBounds.map_min[0], hmBounds.map_max[1], activeBounds, vp);
      const [x1, y1] = worldToScreen(hmBounds.map_max[0], hmBounds.map_min[1], activeBounds, vp);
      ctx.save();
      ctx.globalAlpha = filters.heatmapOpacity;
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(offCanvas, x0, y0, x1 - x0, y1 - y0);
      ctx.restore();
    }
  }

  if (filters.showAirBases) {
    drawAirBases(ctx, airfields, helipads, activeBounds, vp, mapScale, camera.zoom, hitTargets);
  }

  // 2. Zones
  if (filters.showZones) {
    drawZones(ctx, zones, activeBounds, vp, hitTargets);
  }

  const tracks = overlay.player_tracks ?? [];
  const hoveredId = filters.hoveredSessionId;
  const tailSeconds =
    filters.trailMode === 'tail' ? Math.max(1, Number(filters.trailSeconds) || 90) : null;
  const minActionTime = tailSeconds != null ? currentTime - tailSeconds : -Infinity;
  const sessionMeta = new Map<string, { color: string; index: number; kills: number; deaths: number }>();
  for (let idx = 0; idx < tracks.length; idx++) {
    sessionMeta.set(tracks[idx].session_id, {
      color: getOverlayTrackColor(idx),
      index: idx,
      kills: tracks[idx].kills ?? 0,
      deaths: tracks[idx].deaths ?? 0,
    });
  }

  const strokeTrackSegment = (
    pts: TrackPoint[],
    alpha: number,
    width: number,
    dashed = false,
    vehicleClasses?: (VehicleClass | string)[]
  ) => {
    if (pts.length < 2) return;
    ctx.save();
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalAlpha = alpha;
    if (dashed) ctx.setLineDash([4, 4]);

    ctx.beginPath();
    let penDown = false;
    let prevX = 0;
    let prevZ = 0;
    let prevT = 0;
    let prevV = -1;
    for (const pt of pts) {
      if (penDown) {
        const dt = Math.max(0.1, pt.t - prevT);
        const dx = pt.x - prevX;
        const dz = pt.z - prevZ;
        const vc = pt.vc || vehicleClasses?.[pt.v];
        const isAir = isAirVehicleClass(normalizeVehicleClass(vc));
        const maxDist = isAir ? Math.max(600, dt * 450) : 280;
        if (dx * dx + dz * dz > maxDist * maxDist || pt.t - prevT > 40 || pt.v !== prevV) {
          penDown = false;
        }
      }
      const [sx, sy] = worldToScreen(pt.x, pt.z, activeBounds, vp);
      if (!penDown) {
        ctx.moveTo(sx, sy);
        penDown = true;
      } else {
        ctx.lineTo(sx, sy);
      }
      prevX = pt.x;
      prevZ = pt.z;
      prevT = pt.t;
      prevV = pt.v;
    }
    ctx.stroke();
    ctx.restore();
  };

  // Draw order: non-hovered tracks first, hovered track on top
  const drawIndices: number[] = [];
  for (let i = 0; i < tracks.length; i++) {
    if (tracks[i].session_id !== hoveredId) drawIndices.push(i);
  }
  for (let i = 0; i < tracks.length; i++) {
    if (tracks[i].session_id === hoveredId) drawIndices.push(i);
  }

  // 3. Target player's multi-colored trajectories across all selected battles
  for (const idx of drawIndices) {
    const tr = tracks[idx];
    if (filters.hiddenSessionIds[tr.session_id]) continue;
    if (!tr.points || tr.points.length === 0) continue;

    const color = getOverlayTrackColor(idx);
    const isHovered = hoveredId === tr.session_id;
    const isDimmed = hoveredId !== null && !isHovered;

    // Optional faint full-battle route ghost behind animated trail
    if (filters.trailMode !== 'full' && filters.showFullGhost) {
      ctx.strokeStyle = color;
      strokeTrackSegment(
        tr.points,
        isDimmed ? 0.05 : isHovered ? 0.34 : 0.16,
        1.3,
        false,
        tr.vehicle_classes
      );
    }

    // Filter points according to timeline scrubber & trail mode
    let activePts: TrackPoint[];
    if (filters.trailMode === 'full') {
      activePts = tr.points;
    } else if (filters.trailMode === 'tail') {
      const tStart = Math.max(0, currentTime - (tailSeconds ?? 90));
      activePts = tr.points.filter((pt) => pt.t >= tStart && pt.t <= currentTime);
    } else {
      activePts = tr.points.filter((pt) => pt.t <= currentTime);
    }

    // Live position state at currentTime (or final marker if battle ended)
    const sampled = sampleTrackAtTime(tr.points, currentTime);
    const lastPt = tr.points[tr.points.length - 1];
    const battleEnded = currentTime > lastPt.t + 2;

    if (filters.trailMode !== 'full' && !battleEnded && sampled && activePts.length > 0) {
      const tailPt = activePts[activePts.length - 1];
      const tailVc = tailPt.vc || tr.vehicle_classes?.[tailPt.v];
      const lastIsAir = isAirVehicleClass(normalizeVehicleClass(tailVc));
      const maxEndDist = lastIsAir ? 600 : 110;
      const dx = sampled.x - tailPt.x;
      const dz = sampled.z - tailPt.z;
      if (sampled.vehicleIdx === tailPt.v && dx * dx + dz * dz <= maxEndDist * maxEndDist) {
        activePts = [
          ...activePts,
          {
            t: currentTime,
            x: sampled.x,
            y: sampled.y,
            z: sampled.z,
            hull_yaw: sampled.hullYaw,
            look_yaw: sampled.lookYaw,
            alive: sampled.alive,
            v: sampled.vehicleIdx,
            vc: sampled.vehicleClass,
          },
        ];
      }
    }

    if (activePts.length >= 2) {
      ctx.save();
      if (isHovered) {
        ctx.shadowColor = color;
        ctx.shadowBlur = 9;
      }
      ctx.strokeStyle = color;
      strokeTrackSegment(
        activePts,
        isDimmed ? 0.18 : isHovered ? 1 : 0.9,
        isHovered ? 3.5 : 2.35,
        false,
        tr.vehicle_classes
      );
      ctx.restore();

      if (!isDimmed) {
        drawOverlayDirectionArrows(ctx, activePts, activeBounds, vp, color, tr.vehicle_classes);
      }
    }

    // Start marker (ring)
    const first = tr.points[0];
    if (
      (filters.trailMode === 'full' || first.t <= currentTime) &&
      !(tailSeconds != null && first.t < minActionTime)
    ) {
      const [fx, fy] = worldToScreen(first.x, first.z, activeBounds, vp);
      ctx.save();
      ctx.globalAlpha = isDimmed ? 0.22 : 0.95;
      ctx.beginPath();
      ctx.arc(fx, fy, isHovered ? 5.5 : 4.2, 0, Math.PI * 2);
      ctx.fillStyle = '#090d14';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = color;
      ctx.stroke();
      ctx.restore();
    }

    if (sampled && !battleEnded) {
      const isExpiredDead =
        !sampled.alive &&
        tailSeconds != null &&
        findPlayerDeathTime(tr.points, sampled.lastIndex) < minActionTime;
      if (!isExpiredDead) {
        const [sx, sy] = worldToScreen(sampled.x, sampled.z, activeBounds, vp);
        const rawClass =
          sampled.vehicleClass ||
          tr.vehicle_classes?.[sampled.vehicleIdx] ||
          tr.vehicle_classes?.[0] ||
          'medium_tank';
        const vc = normalizeVehicleClass(rawClass);

        ctx.save();
        ctx.globalAlpha = isDimmed ? 0.25 : 1;
        drawPlayerMarker(
          ctx,
          sx,
          sy,
          sampled.hullYaw,
          sampled.alive,
          color,
          isHovered,
          vc,
          `#${idx + 1}`,
          isHovered || tracks.length <= 12
        );
        ctx.restore();

        const vehName = tr.vehicles?.[sampled.vehicleIdx] || tr.vehicles?.[0] || '';
        const kdLine = `Киллы: ${tr.kills} (См: ${tr.deaths}${tr.assists ? `, Пом: ${tr.assists}` : ''}${tr.captures ? `, Захв: ${tr.captures}` : ''})`;
        hitTargets.push({
          kind: 'overlay_track',
          screenX: sx,
          screenY: sy,
          radius: 12,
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
    } else if (filters.trailMode === 'full' || battleEnded) {
      if (!(tailSeconds != null && lastPt.t < minActionTime)) {
        // Finished / end diamond marker
        const [lx, ly] = worldToScreen(lastPt.x, lastPt.z, activeBounds, vp);
        ctx.save();
        ctx.globalAlpha = isDimmed ? 0.18 : battleEnded && filters.trailMode !== 'full' ? 0.55 : 0.92;
        ctx.beginPath();
        ctx.moveTo(lx, ly - 5.5);
        ctx.lineTo(lx + 5.5, ly);
        ctx.lineTo(lx, ly + 5.5);
        ctx.lineTo(lx - 5.5, ly);
        ctx.closePath();
        ctx.fillStyle = color;
        ctx.fill();
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = '#090d14';
        ctx.stroke();
        ctx.restore();

        hitTargets.push({
          kind: 'overlay_track',
          screenX: lx,
          screenY: ly,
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

  // 3b. Real curved projectile trajectories + unguided shot lines across selected battles
  const renderedOverlayProjIds = new Set<string>();
  if (filters.showShotLines && overlay.projectiles && overlay.projectiles.length > 0) {
    const visibleProjs: OverlayProjectileTrack[] = [];
    for (const proj of overlay.projectiles) {
      if (!isProjectileAllowed(proj.kind, filters)) continue;
      if (filters.hiddenSessionIds[proj.session_id]) continue;
      if (filters.myActionsOnly && !proj.is_target_owner) continue;
      if (filters.trailMode !== 'full' && proj.launch_t > currentTime) continue;
      if (tailSeconds != null && Math.max(proj.launch_t, proj.end_t) < minActionTime) continue;
      if (!proj.points || proj.points.length < 2) continue;
      visibleProjs.push(proj);
    }

    visibleProjs.sort((a, b) => {
      const ah = a.session_id === hoveredId ? 1 : 0;
      const bh = b.session_id === hoveredId ? 1 : 0;
      return ah - bh;
    });

    for (const proj of visibleProjs) {
      const meta = sessionMeta.get(proj.session_id);
      const battleColor = meta?.color ?? '#fbbf24';
      const battleNum = meta ? `#${meta.index + 1}` : shortSessionId(proj.session_id);
      const isHovered = hoveredId === proj.session_id;
      const isDimmed = hoveredId !== null && !isHovered;

      drawProjectileTrajectory(ctx, proj, currentTime, activeBounds, vp, battleColor, hitTargets, {
        baseAlpha: 0.55,
        isHovered,
        isDimmed,
        forceFull: filters.trailMode === 'full',
        battleLabel: `Бой ${battleNum}`,
        minActionTime: tailSeconds != null ? minActionTime : undefined,
      });
      renderedOverlayProjIds.add(`${proj.session_id}:${proj.id}`);
    }
  }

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
      if (tailSeconds != null && ev.t < minActionTime) continue;
      shotEvents.push(ev);
    }

    shotEvents.sort((a, b) => {
      const ah = a.session_id === hoveredId ? 1 : 0;
      const bh = b.session_id === hoveredId ? 1 : 0;
      return ah - bh;
    });

    for (const ev of shotEvents) {
      const meta = sessionMeta.get(ev.session_id);
      const battleColor = meta?.color ?? '#fbbf24';
      const battleNum = meta ? `#${meta.index + 1}` : shortSessionId(ev.session_id);
      const isHovered = hoveredId === ev.session_id;
      const isDimmed = hoveredId !== null && !isHovered;
      const isMyDeath = Boolean(ev.is_target_victim);
      const color = isMyDeath ? '#ef4444' : battleColor;

      drawShotTrajectory(ctx, ev, currentTime, activeBounds, vp, color, hitTargets, {
        baseAlpha: 0.55,
        isHovered,
        isDimmed,
        battleLabel: `Бой ${battleNum}`,
      });
    }
  }

  // 4. Target player actions (or all battle events) synchronized with timeline
  if (filters.showEvents && overlay.events && overlay.events.length > 0) {
    for (const ev of overlay.events) {
      if (filters.hiddenSessionIds[ev.session_id]) continue;
      if (ev.type !== 'kill' && ev.type !== 'death' && ev.type !== 'capture') continue;
      const isMyKill = ev.type === 'kill' && Boolean(ev.is_target_actor);
      const isMyDeath = (ev.type === 'kill' && Boolean(ev.is_target_victim)) || (ev.type === 'death' && Boolean(ev.is_target_victim));
      const isMyCapture = ev.type === 'capture' && Boolean(ev.is_target_actor);
      if (filters.myActionsOnly && !isMyKill && !isMyDeath && !isMyCapture) {
        continue;
      }
      if (filters.trailMode !== 'full' && ev.t > currentTime) {
        continue;
      }
      if (tailSeconds != null && ev.t < minActionTime) {
        continue;
      }

      const meta = sessionMeta.get(ev.session_id);
      const battleColor = meta?.color ?? '#fbbf24';
      const battleNum = meta ? `#${meta.index + 1}` : shortSessionId(ev.session_id);
      const isHovered = hoveredId === ev.session_id;
      const isDimmed = hoveredId !== null && !isHovered;
      const isRecent = Math.abs(currentTime - ev.t) <= 8;

      const [sx, sy] = worldToScreen(ev.x, ev.z, activeBounds, vp);

      ctx.save();
      ctx.globalAlpha = isDimmed ? 0.16 : isRecent ? 1 : 0.9;

      if (isRecent && !isDimmed) {
        ctx.beginPath();
        ctx.arc(sx, sy, 12, 0, Math.PI * 2);
        ctx.fillStyle = isMyDeath ? 'rgba(239, 68, 68, 0.25)' : 'rgba(251, 191, 36, 0.22)';
        ctx.fill();
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = isMyDeath ? '#ef4444' : battleColor;
        ctx.stroke();
      }

      if (isMyKill) {
        // Distinct battle-colored kill crosshair badge
        ctx.beginPath();
        ctx.arc(sx, sy, isRecent || isHovered ? 6.4 : 5.2, 0, Math.PI * 2);
        ctx.fillStyle = battleColor;
        ctx.fill();
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = '#090d14';
        ctx.stroke();

        ctx.strokeStyle = '#090d14';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(sx - 3, sy);
        ctx.lineTo(sx + 3, sy);
        ctx.moveTo(sx, sy - 3);
        ctx.lineTo(sx, sy + 3);
        ctx.stroke();
      } else if (isMyDeath) {
        // Red death X ringed by the battle's color so you see which battle ended here
        ctx.beginPath();
        ctx.arc(sx, sy, isRecent || isHovered ? 7.2 : 6.0, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(15, 10, 14, 0.92)';
        ctx.fill();
        ctx.lineWidth = 2.0;
        ctx.strokeStyle = battleColor;
        ctx.stroke();

        ctx.strokeStyle = '#ef4444';
        ctx.lineWidth = 2.0;
        ctx.beginPath();
        ctx.moveTo(sx - 3.4, sy - 3.4);
        ctx.lineTo(sx + 3.4, sy + 3.4);
        ctx.moveTo(sx + 3.4, sy - 3.4);
        ctx.lineTo(sx - 3.4, sy + 3.4);
        ctx.stroke();
      } else if (isMyCapture) {
        ctx.beginPath();
        ctx.arc(sx, sy, 6, 0, Math.PI * 2);
        ctx.fillStyle = COLOR_CAPTURE;
        ctx.fill();
        ctx.lineWidth = 1.8;
        ctx.strokeStyle = battleColor;
        ctx.stroke();
      } else {
        drawEventIcon(ctx, sx, sy, ev.type, isRecent, 0.85);
      }
      ctx.restore();

      const lines: string[] = [`Бой ${battleNum} (${shortSessionId(ev.session_id)}) · ${formatTime(ev.t)}`];
      if (ev.actor_name && ev.target_name) {
        lines.push(`${ev.actor_name} → ${ev.target_name}`);
      } else if (ev.actor_name) {
        lines.push(ev.actor_name);
      }
      if (ev.weapon) lines.push(`Оружие: ${formatVehicleName(ev.weapon)}`);
      if (ev.text) lines.push(ev.text);

      hitTargets.push({
        kind: 'event',
        screenX: sx,
        screenY: sy,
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
        worldY: ev.y ?? 0,
        worldZ: ev.z,
      });
    }
  }
}

function drawHudOverlay(
  ctx: CanvasRenderingContext2D,
  bounds: MapBounds,
  vp: ViewportRect,
  camera: CameraState,
  cursorScreen: { x: number; y: number } | null
): void {
  ctx.save();

  // Top-left tactical telemetry HUD chip (placed cleanly below the Tank/Air segmented toggle)
  let coordText = 'Курсор вне карты';
  if (cursorScreen) {
    const [wx, wz] = screenToWorld(cursorScreen.x, cursorScreen.y, bounds, vp);
    const sx = wx >= 0 ? `+${Math.round(wx)}` : `${Math.round(wx)}`;
    const sz = wz >= 0 ? `+${Math.round(wz)}` : `${Math.round(wz)}`;
    coordText = `X: ${sx} м   Z: ${sz} м`;
  }
  const zoomText = `${Math.round(camera.zoom * 100)}%`;

  ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  const chipText = `${coordText}   |   Зум: ${zoomText}`;
  const chipW = Math.max(210, ctx.measureText(chipText).width + 20);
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

  // Bottom-left metric scale bar + North indicator
  const spanX = Math.max(1, bounds.map_max[0] - bounds.map_min[0]);
  const metersPerPixel = spanX / Math.max(1, vp.mapWidth);
  const scale = chooseScaleBarMeters(metersPerPixel, 105);

  const sbX = 16;
  const sbY = vp.height - 24;
  const boxW = scale.pixels + 54;
  ctx.fillStyle = 'rgba(9, 14, 22, 0.82)';
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.24)';
  ctx.beginPath();
  ctx.roundRect(sbX - 8, sbY - 22, boxW, 32, 6);
  ctx.fill();
  ctx.stroke();

  // Scale ruler stroke
  ctx.strokeStyle = '#e2e8f0';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(sbX, sbY - 4);
  ctx.lineTo(sbX, sbY);
  ctx.lineTo(sbX + scale.pixels, sbY);
  ctx.lineTo(sbX + scale.pixels, sbY - 4);
  ctx.stroke();

  ctx.font = '600 10px ui-monospace, monospace';
  ctx.fillStyle = '#e2e8f0';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.fillText(scale.label, sbX + scale.pixels / 2, sbY - 5);

  // North compass arrow
  const nx = sbX + scale.pixels + 22;
  const ny = sbY - 6;
  ctx.fillStyle = '#f59e0b';
  ctx.beginPath();
  ctx.moveTo(nx, ny - 10);
  ctx.lineTo(nx + 4, ny - 1);
  ctx.lineTo(nx, ny - 3);
  ctx.lineTo(nx - 4, ny - 1);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#cbd5e1';
  ctx.font = '700 9px ui-monospace, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillText('N', nx, ny);

  ctx.restore();
}

function drawHoverTooltip(ctx: CanvasRenderingContext2D, target: HoverTarget, vp: ViewportRect): void {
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
  if (bx + boxW > vp.width - 10) bx = target.screenX - boxW - 14;
  if (by < 10) by = 10;
  if (by + boxH > vp.height - 10) by = vp.height - boxH - 10;

  // Highlight ring around hovered object
  ctx.beginPath();
  ctx.arc(target.screenX, target.screenY, target.radius + 3, 0, Math.PI * 2);
  ctx.strokeStyle = target.accentColor;
  ctx.lineWidth = 1.6;
  ctx.stroke();

  // Tooltip panel
  ctx.fillStyle = 'rgba(11, 17, 27, 0.95)';
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(bx, by, boxW, boxH, 7);
  ctx.fill();
  ctx.stroke();

  // Accent bar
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

function formatDist(meters: number): string {
  if (meters < 1000) return `${Math.round(meters)} м`;
  return `${(meters / 1000).toFixed(2)} км`;
}

function drawRuler2D(
  ctx: CanvasRenderingContext2D,
  ruler: RulerState,
  bounds: MapBounds,
  vp: ViewportRect
): void {
  const p1 = ruler.p1;
  if (!p1) return;
  const p2 = ruler.p2;

  const [sx1, sy1] = worldToScreen(p1.x, p1.z, bounds, vp);
  const drawBadge = (x: number, y: number, letter: string) => {
    ctx.save();
    ctx.shadowColor = 'rgba(34, 211, 238, 0.6)';
    ctx.shadowBlur = 7;
    ctx.beginPath();
    ctx.arc(x, y, 10, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(9, 14, 22, 0.94)';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#22d3ee';
    ctx.stroke();
    ctx.shadowBlur = 0;

    ctx.font = '800 10.5px ui-sans-serif, system-ui, sans-serif';
    ctx.fillStyle = '#ecfeff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(letter, x, y + 0.5);
    ctx.restore();
  };

  if (p2) {
    const [sx2, sy2] = worldToScreen(p2.x, p2.z, bounds, vp);

    ctx.save();
    ctx.strokeStyle = '#22d3ee';
    ctx.lineWidth = 2;
    ctx.shadowColor = 'rgba(34, 211, 238, 0.65)';
    ctx.shadowBlur = 8;
    ctx.setLineDash([7, 5]);
    ctx.beginPath();
    ctx.moveTo(sx1, sy1);
    ctx.lineTo(sx2, sy2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();

    drawBadge(sx1, sy1, 'A');
    drawBadge(sx2, sy2, 'B');

    const dx = p2.x - p1.x;
    const dz = p2.z - p1.z;
    const dH = p2.y - p1.y;
    const horizDist = Math.hypot(dx, dz);
    const dist3D = Math.hypot(dx, dH, dz);
    const bearingDeg = Math.round(((Math.atan2(dx, dz) * 180) / Math.PI + 360) % 360) % 360;
    const show3D = Math.abs(dH) >= 5;
    const elevDeg =
      horizDist > 0.1 || Math.abs(dH) > 0.1
        ? Math.round((Math.atan2(dH, horizDist) * 180) / Math.PI)
        : 0;

    const line1 = `${formatDist(horizDist)} · ${bearingDeg}°`;
    const line2 = show3D
      ? `3D: ${formatDist(dist3D)} · ΔH: ${dH >= 0 ? '+' : ''}${Math.round(dH)} м · Угол: ${elevDeg}°`
      : '';

    ctx.save();
    ctx.font = '700 11.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    let maxW = ctx.measureText(line1).width;
    if (show3D) {
      ctx.font = '600 10.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      maxW = Math.max(maxW, ctx.measureText(line2).width);
    }

    const padX = 10;
    const padY = 6;
    const boxW = maxW + padX * 2;
    const boxH = padY * 2 + (show3D ? 32 : 16);

    const mx = (sx1 + sx2) * 0.5;
    const my = (sy1 + sy2) * 0.5;
    let bx = Math.max(8, Math.min(vp.width - boxW - 8, mx - boxW * 0.5));
    let by = my - boxH - 12;
    if (by < 8) by = my + 12;
    by = Math.max(8, Math.min(vp.height - boxH - 8, by));

    ctx.fillStyle = 'rgba(7, 11, 17, 0.92)';
    ctx.strokeStyle = 'rgba(34, 211, 238, 0.65)';
    ctx.lineWidth = 1.25;
    ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
    ctx.shadowBlur = 8;
    ctx.beginPath();
    ctx.roundRect(bx, by, boxW, boxH, 7);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.font = '700 11.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillStyle = '#ecfeff';
    ctx.fillText(line1, bx + boxW * 0.5, by + padY);

    if (show3D) {
      ctx.font = '600 10.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      ctx.fillStyle = '#67e8f9';
      ctx.fillText(line2, bx + boxW * 0.5, by + padY + 17);
    }
    ctx.restore();
  } else {
    drawBadge(sx1, sy1, 'A');
  }
}

export function renderTacticalMap(
  ctx: CanvasRenderingContext2D,
  canvasWidth: number,
  canvasHeight: number,
  state: RenderContextState
): { bounds: MapBounds; vp: ViewportRect; hitTargets: HoverTarget[] } {
  const { activeBounds, tankBounds, airBounds } = resolveCanvasBounds({
    mode: state.mode,
    mapScale: state.mapScale,
    battle: state.battle,
    overlay: state.overlay,
    mapMeta: state.mapMeta,
  });

  const vp = computeViewportRect(canvasWidth, canvasHeight, activeBounds, state.camera);
  const hitTargets: HoverTarget[] = [];

  drawTacticalBackdrop(
    ctx,
    activeBounds,
    tankBounds,
    airBounds,
    state.mapScale,
    state.camera.zoom,
    vp,
    state.tankMapImage,
    state.airMapImage,
    state.mapMeta
  );

  if (state.mode === 'single' && state.battle) {
    renderSingleBattle(
      ctx,
      state.battle,
      state.singleFilters,
      state.currentTime,
      state.camera,
      activeBounds,
      tankBounds,
      state.mapScale,
      state.mapMeta,
      vp,
      hitTargets
    );
  } else if (state.mode === 'overlay' && state.overlay) {
    renderOverlayMode(
      ctx,
      state.overlay,
      state.overlayFilters,
      state.currentTime,
      state.camera,
      activeBounds,
      tankBounds,
      state.mapScale,
      state.mapMeta,
      vp,
      state.heatmapCache,
      hitTargets
    );
  }

  if (state.ruler?.active && state.ruler.p1) {
    drawRuler2D(ctx, state.ruler, activeBounds, vp);
  }

  // Hover detection & tooltip (pure canvas, zero React re-renders!)
  if (state.cursorScreen) {
    const best = findHoverTarget(state.cursorScreen.x, state.cursorScreen.y, hitTargets);
    if (best) {
      drawHoverTooltip(ctx, best, vp);
    }
  }

  drawHudOverlay(ctx, activeBounds, vp, state.camera, state.cursorScreen);

  return { bounds: activeBounds, vp, hitTargets };
}

export function findHoverTarget(
  cursorX: number,
  cursorY: number,
  hitTargets: HoverTarget[]
): HoverTarget | null {
  let best: HoverTarget | null = null;
  let bestDistSq = Infinity;
  for (const ht of hitTargets) {
    const dx = cursorX - ht.screenX;
    const dy = cursorY - ht.screenY;
    const d2 = dx * dx + dy * dy;
    const maxR = ht.radius + 4;
    if (d2 <= maxR * maxR && d2 < bestDistSq) {
      bestDistSq = d2;
      best = ht;
    }
  }
  return best;
}

export function countOverlayEvents(events: OverlayEvent[] | undefined): number {
  return events?.length ?? 0;
}

export function countBattleEvents(events: BattleEvent[] | undefined): number {
  return events?.length ?? 0;
}
