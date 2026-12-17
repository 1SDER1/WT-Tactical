import type {
  AppMode,
  BattleEvent,
  BattleRecord,
  HeatmapLayer,
  MapBounds,
  MapZone,
  OverlayEvent,
  OverlayFilters,
  OverlayHeatmap,
  OverlayResponse,
  PlayerSummary,
  SingleBattleFilters,
  TrackPoint,
} from '../types/api';
import { formatTime, formatVehicleName, getOverlayTrackColor, shortSessionId } from '../utils/format';
import {
  CameraState,
  ViewportRect,
  chooseScaleBarMeters,
  computeViewportRect,
  metersToPixels,
  sampleTrackAtTime,
  sanitizeBounds,
  screenToWorld,
  worldToScreen,
} from './projection';

export interface HoverTarget {
  kind: 'player' | 'event' | 'zone' | 'overlay_track';
  screenX: number;
  screenY: number;
  radius: number;
  title: string;
  subtitle?: string;
  lines: string[];
  accentColor: string;
  jumpTime?: number;
}

export interface RenderContextState {
  mode: AppMode;
  battle: BattleRecord | null;
  overlay: OverlayResponse | null;
  singleFilters: SingleBattleFilters;
  overlayFilters: OverlayFilters;
  currentTime: number;
  camera: CameraState;
  mapImage: HTMLImageElement | null;
  mapImageBounds?: MapBounds | null;
  cursorScreen: { x: number; y: number } | null;
  heatmapCache: HeatmapCanvasCache;
}

export interface HeatmapCanvasCache {
  heatmapRef: OverlayHeatmap | null;
  layer: HeatmapLayer | null;
  canvas: HTMLCanvasElement | null;
}

const COLOR_TARGET = '#f59e0b';
const COLOR_ALLY = '#38bdf8';
const COLOR_ENEMY = '#ef4444';
const COLOR_CAPTURE = '#34d399';

function sampleRamp(t: number, layer: HeatmapLayer): [number, number, number, number] {
  // Non-linear gamma makes low/medium traffic corridors clearly visible
  const v = Math.pow(Math.max(0, Math.min(1, t)), 0.62);
  if (v <= 0.01) return [0, 0, 0, 0];

  if (layer === 'allies') {
    if (v < 0.45) {
      const f = v / 0.45;
      return [Math.round(14 * (1 - f) + 56 * f), Math.round(116 * (1 - f) + 189 * f), Math.round(144 * (1 - f) + 248 * f), Math.round(45 + 145 * f)];
    }
    const f = (v - 0.45) / 0.55;
    return [Math.round(56 + (224 - 56) * f), Math.round(189 + (242 - 189) * f), Math.round(248 + (254 - 248) * f), Math.round(190 + 55 * f)];
  }

  if (layer === 'target') {
    if (v < 0.5) {
      const f = v / 0.5;
      return [Math.round(180 + (245 - 180) * f), Math.round(83 + (158 - 83) * f), Math.round(9 + (11 - 9) * f), Math.round(55 + 145 * f)];
    }
    const f = (v - 0.5) / 0.5;
    return [Math.round(245 + (254 - 245) * f), Math.round(158 + (240 - 158) * f), Math.round(11 + (138 - 11) * f), Math.round(200 + 50 * f)];
  }

  // Default: enemies (crimson -> coral red -> hot orange -> bright yellow)
  if (v < 0.35) {
    const f = v / 0.35;
    return [Math.round(153 + (239 - 153) * f), Math.round(27 + (68 - 27) * f), Math.round(27 + (68 - 27) * f), Math.round(45 + 125 * f)];
  }
  if (v < 0.72) {
    const f = (v - 0.35) / 0.37;
    return [Math.round(239 + (249 - 239) * f), Math.round(68 + (115 - 68) * f), Math.round(68 + (22 - 68) * f), Math.round(170 + 55 * f)];
  }
  const f = (v - 0.72) / 0.28;
  return [Math.round(249 + (254 - 249) * f), Math.round(115 + (240 - 115) * f), Math.round(22 + (138 - 22) * f), Math.round(225 + 30 * f)];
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
        : heatmap.target;
  const maxVal =
    layer === 'enemies'
      ? heatmap.max_enemies
      : layer === 'allies'
        ? heatmap.max_allies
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

function drawTacticalBackdrop(
  ctx: CanvasRenderingContext2D,
  bounds: MapBounds,
  vp: ViewportRect,
  mapImage: HTMLImageElement | null,
  mapImageBounds?: MapBounds | null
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

  if (mapImage && mapImage.complete && mapImage.naturalWidth > 0) {
    // Project minimap image into its exact world-meter bounds so cropped 8111/uploaded maps align with tracks
    const imgBounds = mapImageBounds ? sanitizeBounds(mapImageBounds) : bounds;
    const [ix0, iy0] = worldToScreen(imgBounds.map_min[0], imgBounds.map_max[1], bounds, vp);
    const [ix1, iy1] = worldToScreen(imgBounds.map_max[0], imgBounds.map_min[1], bounds, vp);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(mapImage, ix0, iy0, ix1 - ix0, iy1 - iy0);
    // Subtle tactical dark scrim so trajectories & vision cones stay legible
    ctx.fillStyle = 'rgba(7, 11, 18, 0.28)';
    ctx.fillRect(vp.mapLeft, vp.mapTop, vp.mapWidth, vp.mapHeight);
  } else {
    // Crisp tactical procedural terrain styling (subtle topo elevation rings & crosshairs)
    ctx.beginPath();
    ctx.rect(vp.mapLeft, vp.mapTop, vp.mapWidth, vp.mapHeight);
    ctx.clip();

    const cx = vp.mapLeft + vp.mapWidth * 0.5;
    const cy = vp.mapTop + vp.mapHeight * 0.5;
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.045)';
    ctx.lineWidth = 1;
    for (let r = 1; r <= 6; r++) {
      const rx = (vp.mapWidth * 0.085) * r;
      const ry = (vp.mapHeight * 0.085) * r;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  // Tactical grid lines & A1..H8 ruler
  const spanX = bounds.map_max[0] - bounds.map_min[0];
  const spanZ = bounds.map_max[1] - bounds.map_min[1];
  let cols = Math.round(spanX / Math.max(1, bounds.grid_steps[0]));
  let rows = Math.round(spanZ / Math.max(1, bounds.grid_steps[1]));
  if (!Number.isFinite(cols) || cols < 4 || cols > 16) cols = 8;
  if (!Number.isFinite(rows) || rows < 4 || rows > 16) rows = 8;

  ctx.strokeStyle = mapImage ? 'rgba(148, 163, 184, 0.16)' : 'rgba(148, 163, 184, 0.14)';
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
  const [ox, oy] = worldToScreen(0, 0, bounds, vp);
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

function drawZones(
  ctx: CanvasRenderingContext2D,
  zones: MapZone[] | undefined,
  bounds: MapBounds,
  vp: ViewportRect,
  hitTargets: HoverTarget[]
): void {
  if (!zones || zones.length === 0) return;

  for (const zone of zones) {
    const [sx, sy] = worldToScreen(zone.x, zone.z, bounds, vp);
    const radiusPx = Math.max(10, metersToPixels(zone.radius ?? 110, bounds, vp));

    if (zone.kind === 'capture') {
      ctx.save();
      ctx.beginPath();
      ctx.arc(sx, sy, radiusPx, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(245, 158, 11, 0.11)';
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.72)';
      ctx.stroke();
      ctx.setLineDash([]);

      // Tactical diamond badge
      const d = 11;
      ctx.beginPath();
      ctx.moveTo(sx, sy - d);
      ctx.lineTo(sx + d, sy);
      ctx.lineTo(sx, sy + d);
      ctx.lineTo(sx - d, sy);
      ctx.closePath();
      ctx.fillStyle = 'rgba(12, 18, 28, 0.92)';
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#fbbf24';
      ctx.stroke();

      ctx.font = '700 11px ui-sans-serif, system-ui, sans-serif';
      ctx.fillStyle = '#fef3c7';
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
        lines: [`Координаты: X ${Math.round(zone.x)} м, Z ${Math.round(zone.z)} м`],
        accentColor: '#fbbf24',
      });
    } else if (zone.kind === 'spawn_t1' || zone.kind === 'spawn_t2') {
      const isT1 = zone.kind === 'spawn_t1' || zone.team === 1;
      const color = isT1 ? COLOR_ALLY : COLOR_ENEMY;
      ctx.save();
      ctx.beginPath();
      ctx.arc(sx, sy, Math.min(radiusPx, 28), 0, Math.PI * 2);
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
  // Find first point >= minTime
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

  for (let i = startIdx; i <= lastIndex; i++) {
    const pt = points[i];
    if (penDown) {
      const dx = pt.x - prevX;
      const dz = pt.z - prevZ;
      if (dx * dx + dz * dz > 250 * 250 || pt.t - prevT > 40) {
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
  }

  // Connect cleanly to exact interpolated current position
  if (penDown) {
    const dx = sampledX - prevX;
    const dz = sampledZ - prevZ;
    if (dx * dx + dz * dz <= 250 * 250) {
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
  ctx.strokeStyle = isTarget ? 'rgba(251, 191, 36, 0.72)' : 'rgba(226, 232, 240, 0.32)';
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
  label: string,
  showLabel: boolean
): void {
  ctx.save();

  if (!alive) {
    // Dimmed eliminated marker
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 1.6;
    const s = 4.5;
    ctx.beginPath();
    ctx.moveTo(sx - s, sy - s);
    ctx.lineTo(sx + s, sy + s);
    ctx.moveTo(sx + s, sy - s);
    ctx.lineTo(sx - s, sy + s);
    ctx.stroke();
    ctx.restore();
    return;
  }

  // Target outer pulse ring
  if (isTarget) {
    ctx.beginPath();
    ctx.arc(sx, sy, 11, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(245, 158, 11, 0.2)';
    ctx.fill();
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.85)';
    ctx.stroke();
  }

  // Hull heading tick (using exact screen unit vector (sin(yaw), -cos(yaw)))
  if (hullYaw != null) {
    const dx = Math.sin(hullYaw);
    const dy = -Math.cos(hullYaw);
    const tickLen = isTarget ? 13 : 10;
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(sx + dx * tickLen, sy + dy * tickLen);
    ctx.strokeStyle = '#f8fafc';
    ctx.lineWidth = isTarget ? 2.2 : 1.7;
    ctx.lineCap = 'round';
    ctx.stroke();
  }

  // Unit body
  const r = isTarget ? 6 : 4.6;
  ctx.beginPath();
  ctx.arc(sx, sy, r, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = '#090d14';
  ctx.stroke();

  if (showLabel && label) {
    ctx.font = isTarget
      ? '700 11px ui-sans-serif, system-ui, sans-serif'
      : '500 10px ui-sans-serif, system-ui, sans-serif';
    const textW = ctx.measureText(label).width;
    const lx = sx + 9;
    const ly = sy - 11;
    ctx.fillStyle = 'rgba(8, 12, 18, 0.82)';
    ctx.fillRect(lx - 3, ly - 7, textW + 6, 14);
    ctx.fillStyle = isTarget ? '#fde68a' : '#e2e8f0';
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

    // Crosshair lines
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

function renderSingleBattle(
  ctx: CanvasRenderingContext2D,
  battle: BattleRecord,
  filters: SingleBattleFilters,
  currentTime: number,
  camera: CameraState,
  bounds: MapBounds,
  vp: ViewportRect,
  hitTargets: HoverTarget[]
): void {
  if (filters.showZones) {
    drawZones(ctx, battle.zones, bounds, vp, hitTargets);
  }

  const playersByUid = new Map<string, PlayerSummary>();
  for (const p of battle.players) {
    playersByUid.set(p.uid, p);
  }

  const targetPlayer = playersByUid.get(filters.targetPlayerUid) ?? battle.players[0] ?? null;
  const targetUid = targetPlayer?.uid ?? '';
  const targetTeam = targetPlayer?.team ?? 1;
  const tailSeconds = filters.trailMode === 'tail90' ? 90 : null;

  // Draw non-target players first, then target player on top
  const orderedPlayers = [...battle.players].sort((a, b) => {
    if (a.uid === targetUid) return 1;
    if (b.uid === targetUid) return -1;
    return 0;
  });

  // Pass 1: Trails
  for (const player of orderedPlayers) {
    const isTarget = player.uid === targetUid;
    const isAlly = !isTarget && player.team === targetTeam;
    if (!isTarget) {
      if (filters.onlyTarget) continue;
      if (isAlly && !filters.showAllies) continue;
      if (!isAlly && !filters.showEnemies) continue;
    }
    if (filters.hiddenPlayerUids[player.uid]) continue;

    const pts = battle.tracks[player.uid];
    if (!pts || pts.length === 0) continue;

    const sampled = sampleTrackAtTime(pts, currentTime);
    if (!sampled) continue;

    const color = isTarget ? COLOR_TARGET : isAlly ? COLOR_ALLY : COLOR_ENEMY;
    drawTrackTrail(
      ctx,
      pts,
      currentTime,
      sampled.x,
      sampled.z,
      sampled.lastIndex,
      bounds,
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
      const isAlly = !isTarget && player.team === targetTeam;
      if (!isTarget) {
        if (filters.onlyTarget) continue;
        if (isAlly && !filters.showAllies) continue;
        if (!isAlly && !filters.showEnemies) continue;
      }
      if (filters.hiddenPlayerUids[player.uid]) continue;

      const pts = battle.tracks[player.uid];
      if (!pts || pts.length === 0) continue;
      const sampled = sampleTrackAtTime(pts, currentTime);
      if (!sampled || !sampled.alive || sampled.lookYaw == null) continue;

      const [sx, sy] = worldToScreen(sampled.x, sampled.z, bounds, vp);
      const color = isTarget ? COLOR_TARGET : isAlly ? COLOR_ALLY : COLOR_ENEMY;
      drawLookCone(ctx, sx, sy, sampled.lookYaw, color, isTarget, bounds, vp);
    }
  }

  // Pass 3: Events up to currentTime
  if (filters.showEvents && battle.events && battle.events.length > 0) {
    for (const ev of battle.events) {
      if (ev.t > currentTime) continue;
      if (ev.type !== 'kill' && ev.type !== 'death' && ev.type !== 'capture') continue;
      const [sx, sy] = worldToScreen(ev.x, ev.z, bounds, vp);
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
        accentColor: ev.type === 'death' ? COLOR_ENEMY : ev.type === 'capture' ? COLOR_CAPTURE : '#fbbf24',
        jumpTime: ev.t,
      });
    }
  }

  // Pass 4: Player markers
  for (const player of orderedPlayers) {
    const isTarget = player.uid === targetUid;
    const isAlly = !isTarget && player.team === targetTeam;
    if (!isTarget) {
      if (filters.onlyTarget) continue;
      if (isAlly && !filters.showAllies) continue;
      if (!isAlly && !filters.showEnemies) continue;
    }
    if (filters.hiddenPlayerUids[player.uid]) continue;

    const pts = battle.tracks[player.uid];
    if (!pts || pts.length === 0) continue;
    const sampled = sampleTrackAtTime(pts, currentTime);
    if (!sampled) continue;

    const [sx, sy] = worldToScreen(sampled.x, sampled.z, bounds, vp);
    const color = isTarget ? COLOR_TARGET : isAlly ? COLOR_ALLY : COLOR_ENEMY;
    const showLabel = isTarget || camera.zoom >= 1.55;
    drawPlayerMarker(ctx, sx, sy, sampled.hullYaw, sampled.alive, color, isTarget, player.name, showLabel);

    const veh = player.vehicles?.[sampled.vehicleIdx] || player.vehicles?.[0] || '';
    const roleLabel = isTarget ? 'Целевой игрок' : isAlly ? 'Союзник' : 'Противник';
    const lines = [
      `${roleLabel} · Команда ${player.team}`,
      veh ? `Техника: ${formatVehicleName(veh)}` : '',
      `Киллы/Смерти: ${player.kills} / ${player.deaths}`,
      `X ${Math.round(sampled.x)} м, Z ${Math.round(sampled.z)} м`,
    ].filter(Boolean);

    hitTargets.push({
      kind: 'player',
      screenX: sx,
      screenY: sy,
      radius: isTarget ? 12 : 9,
      title: player.name,
      lines,
      accentColor: color,
    });
  }
}

function drawOverlayDirectionArrows(
  ctx: CanvasRenderingContext2D,
  points: TrackPoint[],
  bounds: MapBounds,
  vp: ViewportRect,
  color: string
): void {
  if (points.length < 4) return;
  const stride = Math.max(4, Math.floor(points.length / 5));
  ctx.save();
  ctx.fillStyle = color;
  for (let i = stride; i < points.length - 1; i += stride) {
    const a = points[i - 1];
    const b = points[i];
    const dxw = b.x - a.x;
    const dzw = b.z - a.z;
    if (dxw * dxw + dzw * dzw < 100 || dxw * dxw + dzw * dzw > 250 * 250) continue;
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
  bounds: MapBounds,
  vp: ViewportRect,
  heatmapCache: HeatmapCanvasCache,
  hitTargets: HoverTarget[]
): void {
  // 1. Heatmap layer stretched in world-meter bounds
  if (filters.heatmapLayer !== 'off' && overlay.heatmap && filters.heatmapOpacity > 0.01) {
    const offCanvas = getOrBuildHeatmapCanvas(overlay.heatmap, filters.heatmapLayer, heatmapCache);
    if (offCanvas) {
      const hmBounds = sanitizeBounds(overlay.heatmap.bounds);
      const [x0, y0] = worldToScreen(hmBounds.map_min[0], hmBounds.map_max[1], bounds, vp);
      const [x1, y1] = worldToScreen(hmBounds.map_max[0], hmBounds.map_min[1], bounds, vp);
      ctx.save();
      ctx.globalAlpha = filters.heatmapOpacity;
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(offCanvas, x0, y0, x1 - x0, y1 - y0);
      ctx.restore();
    }
  }

  // 2. Zones
  if (filters.showZones) {
    drawZones(ctx, overlay.zones, bounds, vp, hitTargets);
  }

  // 3. Target player's trajectories across all selected battles
  const tracks = overlay.player_tracks ?? [];
  for (let idx = 0; idx < tracks.length; idx++) {
    const tr = tracks[idx];
    if (filters.hiddenSessionIds[tr.session_id]) continue;
    if (!tr.points || tr.points.length === 0) continue;

    const color = getOverlayTrackColor(idx);
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalAlpha = 0.9;

    ctx.beginPath();
    let penDown = false;
    let prevX = 0;
    let prevZ = 0;
    let prevT = 0;
    for (const pt of tr.points) {
      if (penDown) {
        const dx = pt.x - prevX;
        const dz = pt.z - prevZ;
        if (dx * dx + dz * dz > 250 * 250 || pt.t - prevT > 40) {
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
    }
    ctx.stroke();
    ctx.restore();

    drawOverlayDirectionArrows(ctx, tr.points, bounds, vp, color);

    // Start marker (ring)
    const first = tr.points[0];
    const [fx, fy] = worldToScreen(first.x, first.z, bounds, vp);
    ctx.save();
    ctx.beginPath();
    ctx.arc(fx, fy, 5, 0, Math.PI * 2);
    ctx.fillStyle = '#090d14';
    ctx.fill();
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = color;
    ctx.stroke();
    ctx.restore();

    // End marker (filled diamond)
    const last = tr.points[tr.points.length - 1];
    const [lx, ly] = worldToScreen(last.x, last.z, bounds, vp);
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(lx, ly - 6);
    ctx.lineTo(lx + 6, ly);
    ctx.lineTo(lx, ly + 6);
    ctx.lineTo(lx - 6, ly);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#090d14';
    ctx.stroke();
    ctx.restore();

    hitTargets.push({
      kind: 'overlay_track',
      screenX: lx,
      screenY: ly,
      radius: 10,
      title: `Бой ${shortSessionId(tr.session_id)}`,
      lines: [
        `Игрок: ${tr.player_name} (Команда ${tr.team})`,
        `Окно: ${formatTime(first.t)} — ${formatTime(last.t)}`,
        `Точек трека: ${tr.points.length}`,
      ],
      accentColor: color,
    });
  }

  // 4. Aggregated kill / death / capture events
  if (filters.showEvents && overlay.events && overlay.events.length > 0) {
    for (const ev of overlay.events) {
      if (filters.hiddenSessionIds[ev.session_id]) continue;
      if (ev.type !== 'kill' && ev.type !== 'death' && ev.type !== 'capture') continue;
      const [sx, sy] = worldToScreen(ev.x, ev.z, bounds, vp);
      drawEventIcon(ctx, sx, sy, ev.type, false, 0.9);

      const lines: string[] = [`Бой: ${shortSessionId(ev.session_id)} · ${formatTime(ev.t)}`];
      if (ev.actor_name && ev.target_name) {
        lines.push(`${ev.actor_name} → ${ev.target_name}`);
      } else if (ev.actor_name) {
        lines.push(ev.actor_name);
      }
      if (ev.weapon) lines.push(`Оружие: ${ev.weapon}`);
      if (ev.text) lines.push(ev.text);

      hitTargets.push({
        kind: 'event',
        screenX: sx,
        screenY: sy,
        radius: 9,
        title:
          ev.type === 'kill'
            ? 'Уничтожение'
            : ev.type === 'death'
              ? 'Потеря техники'
              : 'Захват точки',
        lines,
        accentColor: ev.type === 'death' ? COLOR_ENEMY : ev.type === 'capture' ? COLOR_CAPTURE : '#fbbf24',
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

  // Top-left tactical telemetry HUD chip (cursor world coords + zoom)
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
  const chipY = 14;

  ctx.fillStyle = 'rgba(9, 14, 22, 0.84)';
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(chipX, chipY, chipW, 26, 6);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = '#cbd5e1';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(chipText, chipX + 10, chipY + 13.5);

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
  const boxW = Math.min(280, maxW + padX * 2 + 8);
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

export function renderTacticalMap(
  ctx: CanvasRenderingContext2D,
  canvasWidth: number,
  canvasHeight: number,
  state: RenderContextState
): { bounds: MapBounds; vp: ViewportRect; hitTargets: HoverTarget[] } {
  const rawBounds =
    state.mode === 'overlay' ? state.overlay?.bounds : state.battle?.bounds;
  const bounds = sanitizeBounds(rawBounds);
  const vp = computeViewportRect(canvasWidth, canvasHeight, bounds, state.camera);
  const hitTargets: HoverTarget[] = [];

  drawTacticalBackdrop(ctx, bounds, vp, state.mapImage, state.mapImageBounds);

  if (state.mode === 'single' && state.battle) {
    renderSingleBattle(
      ctx,
      state.battle,
      state.singleFilters,
      state.currentTime,
      state.camera,
      bounds,
      vp,
      hitTargets
    );
  } else if (state.mode === 'overlay' && state.overlay) {
    renderOverlayMode(
      ctx,
      state.overlay,
      state.overlayFilters,
      bounds,
      vp,
      state.heatmapCache,
      hitTargets
    );
  }

  // Hover detection & tooltip (pure canvas, zero React re-renders!)
  if (state.cursorScreen) {
    let best: HoverTarget | null = null;
    let bestDistSq = Infinity;
    for (const ht of hitTargets) {
      const dx = state.cursorScreen.x - ht.screenX;
      const dy = state.cursorScreen.y - ht.screenY;
      const d2 = dx * dx + dy * dy;
      const maxR = ht.radius + 4;
      if (d2 <= maxR * maxR && d2 < bestDistSq) {
        bestDistSq = d2;
        best = ht;
      }
    }
    if (best) {
      drawHoverTooltip(ctx, best, vp);
    }
  }

  drawHudOverlay(ctx, bounds, vp, state.camera, state.cursorScreen);

  return { bounds, vp, hitTargets };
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
