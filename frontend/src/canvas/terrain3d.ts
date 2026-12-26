import * as THREE from 'three';
import type {
  GameMapMesh,
  GameScene3DData,
  MapBounds,
  MapHeightmapResponse,
  Quality3D,
} from '../types/api';
import { clamp } from '../utils/format';
import { sanitizeBounds } from './projection';

export type TerrainSourceKind = 'map' | 'telemetry' | 'flat';

export interface ElevationSample {
  x: number;
  y: number;
  z: number;
}

export interface TerrainBuildParams {
  bounds: MapBounds;
  groundBaseY: number;
  samples: ElevationSample[];
  gridSize?: number;
}

export class TerrainHeightfield {
  public readonly bounds: MapBounds;
  public readonly cols: number;
  public readonly rows: number;
  public readonly minX: number;
  public readonly maxX: number;
  public readonly minZ: number;
  public readonly maxZ: number;
  public readonly spanX: number;
  public readonly spanZ: number;
  /** Signed relative elevation in meters above groundBaseY. */
  public readonly heights: Float32Array;
  public readonly minHeight: number;
  public readonly maxHeight: number;
  public readonly reliefSpan: number;
  public readonly hasRelief: boolean;
  public readonly sampleCount: number;
  public readonly sourceKind: TerrainSourceKind;
  public readonly rawSource: string;
  public readonly water: number[][][];

  constructor(params: {
    bounds: MapBounds;
    cols: number;
    rows: number;
    heights: Float32Array;
    minHeight: number;
    maxHeight: number;
    sampleCount: number;
    sourceKind?: TerrainSourceKind;
    rawSource?: string;
    water?: number[][][];
  }) {
    this.bounds = sanitizeBounds(params.bounds);
    this.cols = params.cols;
    this.rows = params.rows;
    this.minX = this.bounds.map_min[0];
    this.maxX = this.bounds.map_max[0];
    this.minZ = this.bounds.map_min[1];
    this.maxZ = this.bounds.map_max[1];
    this.spanX = Math.max(1, this.maxX - this.minX);
    this.spanZ = Math.max(1, this.maxZ - this.minZ);
    this.heights = params.heights;
    this.minHeight = params.minHeight;
    this.maxHeight = params.maxHeight;
    this.reliefSpan = Math.max(0, this.maxHeight - this.minHeight);
    this.hasRelief = this.reliefSpan >= 1.5;
    this.sampleCount = params.sampleCount;
    this.sourceKind = params.sourceKind ?? (this.hasRelief ? 'telemetry' : 'flat');
    this.rawSource = params.rawSource ?? '';
    this.water = params.water ?? [];
  }

  /** Bilinear height sample in Dagor meters relative to groundBaseY. */
  public sampleHeight(x: number, z: number): number {
    if (!this.hasRelief) return 0;
    const u = clamp((x - this.minX) / this.spanX, 0, 1);
    const v = clamp((z - this.minZ) / this.spanZ, 0, 1);
    const fx = u * (this.cols - 1);
    const fz = v * (this.rows - 1);
    const ix = Math.min(this.cols - 2, Math.max(0, Math.floor(fx)));
    const iz = Math.min(this.rows - 2, Math.max(0, Math.floor(fz)));
    const tx = fx - ix;
    const tz = fz - iz;
    const row0 = iz * this.cols;
    const row1 = (iz + 1) * this.cols;
    const h00 = this.heights[row0 + ix];
    const h10 = this.heights[row0 + ix + 1];
    const h01 = this.heights[row1 + ix];
    const h11 = this.heights[row1 + ix + 1];
    const h0 = h00 + (h10 - h00) * tx;
    const h1 = h01 + (h11 - h01) * tx;
    return h0 + (h1 - h0) * tz;
  }

  /** Smoothstep-filtered height sample for silky ridges in high quality. */
  public sampleHeightSmooth(x: number, z: number): number {
    if (!this.hasRelief) return 0;
    const u = clamp((x - this.minX) / this.spanX, 0, 1);
    const v = clamp((z - this.minZ) / this.spanZ, 0, 1);
    const fx = u * (this.cols - 1);
    const fz = v * (this.rows - 1);
    const ix = Math.min(this.cols - 2, Math.max(0, Math.floor(fx)));
    const iz = Math.min(this.rows - 2, Math.max(0, Math.floor(fz)));
    let tx = fx - ix;
    let tz = fz - iz;
    // Cubic Hermite smoothstep softens faceted grid creases without overshooting peaks
    tx = tx * tx * (3 - 2 * tx);
    tz = tz * tz * (3 - 2 * tz);
    const row0 = iz * this.cols;
    const row1 = (iz + 1) * this.cols;
    const h00 = this.heights[row0 + ix];
    const h10 = this.heights[row0 + ix + 1];
    const h01 = this.heights[row1 + ix];
    const h11 = this.heights[row1 + ix + 1];
    const h0 = h00 + (h10 - h00) * tx;
    const h1 = h01 + (h11 - h01) * tx;
    return h0 + (h1 - h0) * tz;
  }

  /** Three.js Y coordinate of the terrain surface at Dagor (x, z). */
  public sampleY3(x: number, z: number, altScale: number): number {
    if (!this.hasRelief) return 0;
    return this.sampleHeight(x, z) * altScale;
  }

  /** Surface normal in Three.js world coordinates (+X East, +Y Up, -Z North). */
  public sampleNormal(
    x: number,
    z: number,
    altScale: number,
    out: THREE.Vector3
  ): THREE.Vector3 {
    if (!this.hasRelief) {
      return out.set(0, 1, 0);
    }
    const stepX = this.spanX / Math.max(1, this.cols - 1);
    const stepZ = this.spanZ / Math.max(1, this.rows - 1);
    const hL = this.sampleHeight(x - stepX, z) * altScale;
    const hR = this.sampleHeight(x + stepX, z) * altScale;
    const hS = this.sampleHeight(x, z - stepZ) * altScale; // Dagor -Z -> Three +Z
    const hN = this.sampleHeight(x, z + stepZ) * altScale; // Dagor +Z -> Three -Z
    const dHdX = (hR - hL) / (2 * stepX);
    const dHdZ3 = (hS - hN) / (2 * stepZ);
    return out.set(-dHdX, 1, -dHdZ3).normalize();
  }
}

export function createFlatTerrain(bounds: MapBounds): TerrainHeightfield {
  const cols = 2;
  const rows = 2;
  return new TerrainHeightfield({
    bounds,
    cols,
    rows,
    heights: new Float32Array(cols * rows),
    minHeight: 0,
    maxHeight: 0,
    sampleCount: 0,
    sourceKind: 'flat',
  });
}

/**
 * Decodes a pre-baked War Thunder heightmap JSON (from scripts/sync_heightmaps.py)
 * into a TerrainHeightfield relative to groundBaseY.
 */
export function heightfieldFromMapData(
  data: MapHeightmapResponse,
  groundBaseY: number
): TerrainHeightfield | null {
  const cols = Math.round(data.cols || 0);
  const rows = Math.round(data.rows || 0);
  if (cols < 2 || rows < 2 || !data.heights_u16_b64) return null;

  let binary: string;
  try {
    binary = atob(data.heights_u16_b64);
  } catch {
    return null;
  }
  const expectedBytes = cols * rows * 2;
  if (binary.length < expectedBytes) return null;

  const bytes = new Uint8Array(expectedBytes);
  for (let i = 0; i < expectedBytes; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, expectedBytes);
  const minAbs = Number.isFinite(data.min_height) ? data.min_height : 0;
  const maxAbs = Number.isFinite(data.max_height) ? data.max_height : minAbs;
  const span = Math.max(0, maxAbs - minAbs);
  const heights = new Float32Array(cols * rows);
  for (let i = 0; i < cols * rows; i++) {
    const q = view.getUint16(i * 2, true);
    const absH = minAbs + (q / 65535) * span;
    heights[i] = absH - groundBaseY;
  }

  return new TerrainHeightfield({
    bounds: data.bounds,
    cols,
    rows,
    heights,
    minHeight: minAbs - groundBaseY,
    maxHeight: maxAbs - groundBaseY,
    sampleCount: cols * rows,
    sourceKind: 'map',
    rawSource: data.raw_source || data.source || 'wt_map',
    water: data.water ?? [],
  });
}

/**
 * Reconstructs a smooth, honest terrain heightfield strictly from recorded
 * ground telemetry (x, y, z) samples using bilinear splatting and masked
 * iterative diffusion interpolation. No synthetic/fake hills are added.
 */
export function buildTerrainHeightfield(params: TerrainBuildParams): TerrainHeightfield {
  const bounds = sanitizeBounds(params.bounds);
  const gridSize = clamp(Math.round(params.gridSize ?? 64), 16, 96);
  const cols = gridSize;
  const rows = gridSize;
  const n = cols * rows;

  const minX = bounds.map_min[0];
  const maxX = bounds.map_max[0];
  const minZ = bounds.map_min[1];
  const maxZ = bounds.map_max[1];
  const spanX = Math.max(1, maxX - minX);
  const spanZ = Math.max(1, maxZ - minZ);

  const sum = new Float32Array(n);
  const wt = new Float32Array(n);
  const rawMin = -120;
  const rawMax = 650;
  let validCount = 0;

  for (let i = 0; i < params.samples.length; i++) {
    const s = params.samples[i];
    if (!Number.isFinite(s.x) || !Number.isFinite(s.y) || !Number.isFinite(s.z)) continue;
    if (s.x < minX - spanX * 0.05 || s.x > maxX + spanX * 0.05) continue;
    if (s.z < minZ - spanZ * 0.05 || s.z > maxZ + spanZ * 0.05) continue;

    const relY = s.y - params.groundBaseY;
    if (relY < rawMin || relY > rawMax) continue;

    const u = clamp((s.x - minX) / spanX, 0, 1);
    const v = clamp((s.z - minZ) / spanZ, 0, 1);
    const fx = u * (cols - 1);
    const fz = v * (rows - 1);
    const ix = Math.min(cols - 2, Math.max(0, Math.floor(fx)));
    const iz = Math.min(rows - 2, Math.max(0, Math.floor(fz)));
    const tx = fx - ix;
    const tz = fz - iz;

    const w00 = (1 - tx) * (1 - tz);
    const w10 = tx * (1 - tz);
    const w01 = (1 - tx) * tz;
    const w11 = tx * tz;

    const i00 = iz * cols + ix;
    const i10 = i00 + 1;
    const i01 = i00 + cols;
    const i11 = i01 + 1;

    sum[i00] += relY * w00;
    wt[i00] += w00;
    sum[i10] += relY * w10;
    wt[i10] += w10;
    sum[i01] += relY * w01;
    wt[i01] += w01;
    sum[i11] += relY * w11;
    wt[i11] += w11;
    validCount++;
  }

  if (validCount < 4) {
    return createFlatTerrain(bounds);
  }

  // Compute observed min/max to detect flat telemetry early
  let obsMin = Infinity;
  let obsMax = -Infinity;
  const known = new Uint8Array(n);
  const heights = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    if (wt[i] > 0.05) {
      const h = sum[i] / wt[i];
      heights[i] = h;
      known[i] = 1;
      if (h < obsMin) obsMin = h;
      if (h > obsMax) obsMax = h;
    }
  }

  if (!Number.isFinite(obsMin) || !Number.isFinite(obsMax) || obsMax - obsMin < 1.5) {
    return new TerrainHeightfield({
      bounds,
      cols,
      rows,
      heights: new Float32Array(n),
      minHeight: 0,
      maxHeight: 0,
      sampleCount: validCount,
    });
  }

  // Seed empty cells with nearest coarse average via multi-pass pull-push
  const tmp = new Float32Array(n);
  const knownCurr = new Uint8Array(known);
  const knownNext = new Uint8Array(known);
  let filledRemaining = 0;
  for (let i = 0; i < n; i++) {
    if (!knownCurr[i]) filledRemaining++;
  }

  // Fast BFS/dilation fill so distant empty corners start near neighboring elevations
  let guard = 0;
  while (filledRemaining > 0 && guard < gridSize * 2) {
    guard++;
    let changed = 0;
    for (let r = 0; r < rows; r++) {
      const rowOff = r * cols;
      for (let c = 0; c < cols; c++) {
        const idx = rowOff + c;
        if (knownCurr[idx]) {
          tmp[idx] = heights[idx];
          knownNext[idx] = 1;
          continue;
        }
        let acc = 0;
        let cnt = 0;
        if (c > 0 && knownCurr[idx - 1]) {
          acc += heights[idx - 1];
          cnt++;
        }
        if (c + 1 < cols && knownCurr[idx + 1]) {
          acc += heights[idx + 1];
          cnt++;
        }
        if (r > 0 && knownCurr[idx - cols]) {
          acc += heights[idx - cols];
          cnt++;
        }
        if (r + 1 < rows && knownCurr[idx + cols]) {
          acc += heights[idx + cols];
          cnt++;
        }
        if (cnt > 0) {
          tmp[idx] = acc / cnt;
          knownNext[idx] = 1;
          changed++;
          filledRemaining--;
        } else {
          tmp[idx] = 0;
          knownNext[idx] = 0;
        }
      }
    }
    heights.set(tmp);
    knownCurr.set(knownNext);
    if (changed === 0) break;
  }

  // Smooth harmonic relaxation (Laplacian diffusion) keeping real cells anchored
  const iterations = 26;
  for (let it = 0; it < iterations; it++) {
    for (let r = 0; r < rows; r++) {
      const rowOff = r * cols;
      const rUp = r > 0 ? rowOff - cols : rowOff;
      const rDn = r + 1 < rows ? rowOff + cols : rowOff;
      for (let c = 0; c < cols; c++) {
        const idx = rowOff + c;
        const cL = c > 0 ? c - 1 : c;
        const cR = c + 1 < cols ? c + 1 : c;
        const avg =
          (heights[rowOff + cL] +
            heights[rowOff + cR] +
            heights[rUp + c] +
            heights[rDn + c]) *
          0.25;
        if (known[idx]) {
          // Anchor measured terrain tightly with slight denoising for smooth normals
          const anchor = clamp(wt[idx] / (wt[idx] + 1.5), 0.62, 0.92);
          tmp[idx] = heights[idx] * anchor + avg * (1 - anchor);
        } else {
          tmp[idx] = avg;
        }
      }
    }
    heights.set(tmp);
  }

  // Clamp subtle drift and find final min/max
  let finalMin = Infinity;
  let finalMax = -Infinity;
  const loClamp = obsMin - 6;
  const hiClamp = obsMax + 6;
  for (let i = 0; i < n; i++) {
    const h = clamp(heights[i], loClamp, hiClamp);
    heights[i] = h;
    if (h < finalMin) finalMin = h;
    if (h > finalMax) finalMax = h;
  }

  return new TerrainHeightfield({
    bounds,
    cols,
    rows,
    heights,
    minHeight: finalMin,
    maxHeight: finalMax,
    sampleCount: validCount,
  });
}

export interface SceneLightsBundle {
  group: THREE.Group;
  sun: THREE.DirectionalLight;
  rim: THREE.DirectionalLight;
  hemi: THREE.HemisphereLight;
}

export function createSceneLights(): SceneLightsBundle {
  const group = new THREE.Group();
  group.name = 'tactical-lights';

  // Cool sky fill + dark slate ground bounce
  const hemi = new THREE.HemisphereLight(0xd4ebff, 0x1a2636, 0.92);
  group.add(hemi);

  // Warm key sunlight casting soft directional shadows onto terrain in high quality
  const sun = new THREE.DirectionalLight(0xfff0d4, 1.85);
  sun.position.set(1400, 1900, 1100);
  sun.castShadow = false;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 2.0;
  sun.shadow.radius = 2.5;
  group.add(sun);
  group.add(sun.target);

  // Cool rim fill from opposite angle so shadowed hulls & slopes remain crisp
  const rim = new THREE.DirectionalLight(0x7dd3fc, 0.62);
  rim.position.set(-1200, 820, -1100);
  group.add(rim);

  return { group, sun, rim, hemi };
}

export function fitSunShadowToBounds(
  bundle: SceneLightsBundle,
  bounds: MapBounds,
  quality: Quality3D
): void {
  const isHigh = quality === 'high';
  bundle.sun.castShadow = isHigh;
  bundle.hemi.intensity = isHigh ? 0.85 : quality === 'medium' ? 0.98 : 1.25;
  bundle.sun.intensity = isHigh ? 2.05 : quality === 'medium' ? 1.55 : 1.1;
  bundle.rim.intensity = isHigh ? 0.68 : quality === 'medium' ? 0.48 : 0.25;

  const b = sanitizeBounds(bounds);
  const cx = (b.map_min[0] + b.map_max[0]) * 0.5;
  const cz = (b.map_min[1] + b.map_max[1]) * 0.5;
  const span = Math.max(
    400,
    b.map_max[0] - b.map_min[0],
    b.map_max[1] - b.map_min[1]
  );
  const half = span * 0.65;
  bundle.sun.target.position.set(cx, 0, -cz);
  bundle.sun.position.set(cx + span * 0.55, span * 0.78, -cz + span * 0.45);
  bundle.sun.target.updateMatrixWorld();

  const cam = bundle.sun.shadow.camera;
  cam.left = -half;
  cam.right = half;
  cam.top = half;
  cam.bottom = -half;
  cam.near = span * 0.05;
  cam.far = span * 3.2;
  cam.updateProjectionMatrix();
}

export function createSkyDomeMesh(radius = 120000): THREE.Mesh {
  const geom = new THREE.SphereGeometry(radius, 32, 20);
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      topColor: { value: new THREE.Color(0x060b14) },
      horizonColor: { value: new THREE.Color(0x16283f) },
      bottomColor: { value: new THREE.Color(0x09101a) },
      glowColor: { value: new THREE.Color(0x284364) },
    },
    vertexShader: `
      varying vec3 vLocalPos;
      void main() {
        vLocalPos = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 topColor;
      uniform vec3 horizonColor;
      uniform vec3 bottomColor;
      uniform vec3 glowColor;
      varying vec3 vLocalPos;
      void main() {
        vec3 dir = normalize(vLocalPos);
        float h = dir.y;
        vec3 col;
        if (h >= 0.0) {
          float t = pow(clamp(h, 0.0, 1.0), 0.55);
          col = mix(horizonColor, topColor, t);
          float band = exp(-h * 8.5) * 0.28;
          col += glowColor * band;
        } else {
          float t = pow(clamp(-h, 0.0, 1.0), 0.6);
          col = mix(horizonColor, bottomColor, t);
        }
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const mesh = new THREE.Mesh(geom, mat);
  mesh.renderOrder = -10;
  mesh.frustumCulled = false;
  return mesh;
}

function chooseContourStep(reliefSpan: number): number {
  if (reliefSpan <= 12) return 2;
  if (reliefSpan <= 30) return 5;
  if (reliefSpan <= 70) return 10;
  if (reliefSpan <= 160) return 20;
  if (reliefSpan <= 360) return 50;
  return 100;
}

/**
 * Generates marching-squares topographic contour segments draped slightly above the terrain mesh.
 */
function buildContourLinesGeometry(
  hf: TerrainHeightfield,
  altScale: number
): THREE.BufferGeometry | null {
  if (!hf.hasRelief) return null;
  const step = chooseContourStep(hf.reliefSpan);
  const startLevel = Math.ceil(hf.minHeight / step) * step;
  const endLevel = Math.floor(hf.maxHeight / step) * step;
  if (endLevel < startLevel) return null;

  const verts: number[] = [];
  const colors: number[] = [];
  const majorStep = step * 5;
  const minX = hf.minX;
  const minZ = hf.minZ;
  const dx = hf.spanX / (hf.cols - 1);
  const dz = hf.spanZ / (hf.rows - 1);

  const interp = (a: number, b: number, level: number): number => {
    const denom = b - a;
    if (Math.abs(denom) < 1e-5) return 0.5;
    return clamp((level - a) / denom, 0, 1);
  };

  for (let level = startLevel; level <= endLevel + 0.001; level += step) {
    const isMajor = Math.abs(Math.round(level / majorStep) * majorStep - level) < 0.01;
    const y3 = level * altScale + 0.65;
    const r = isMajor ? 0.42 : 0.24;
    const g = isMajor ? 0.62 : 0.36;
    const b = isMajor ? 0.78 : 0.48;

    for (let rz = 0; rz < hf.rows - 1; rz++) {
      const z0 = minZ + rz * dz;
      const z1 = z0 + dz;
      const row0 = rz * hf.cols;
      const row1 = (rz + 1) * hf.cols;
      for (let cx = 0; cx < hf.cols - 1; cx++) {
        const h00 = hf.heights[row0 + cx];
        const h10 = hf.heights[row0 + cx + 1];
        const h11 = hf.heights[row1 + cx + 1];
        const h01 = hf.heights[row1 + cx];

        let mask = 0;
        if (h00 >= level) mask |= 1;
        if (h10 >= level) mask |= 2;
        if (h11 >= level) mask |= 4;
        if (h01 >= level) mask |= 8;
        if (mask === 0 || mask === 15) continue;

        const x0 = minX + cx * dx;
        const x1 = x0 + dx;

        // Edge points: 0=bottom(00-10), 1=right(10-11), 2=top(01-11), 3=left(00-01)
        const e0x = x0 + interp(h00, h10, level) * dx;
        const e0z = z0;
        const e1x = x1;
        const e1z = z0 + interp(h10, h11, level) * dz;
        const e2x = x0 + interp(h01, h11, level) * dx;
        const e2z = z1;
        const e3x = x0;
        const e3z = z0 + interp(h00, h01, level) * dz;

        const pushEdge = (ax: number, az: number, bx: number, bz: number) => {
          verts.push(ax, y3, -az, bx, y3, -bz);
          colors.push(r, g, b, r, g, b);
        };

        switch (mask) {
          case 1:
          case 14:
            pushEdge(e3x, e3z, e0x, e0z);
            break;
          case 2:
          case 13:
            pushEdge(e0x, e0z, e1x, e1z);
            break;
          case 3:
          case 12:
            pushEdge(e3x, e3z, e1x, e1z);
            break;
          case 4:
          case 11:
            pushEdge(e1x, e1z, e2x, e2z);
            break;
          case 5:
            pushEdge(e3x, e3z, e2x, e2z);
            pushEdge(e0x, e0z, e1x, e1z);
            break;
          case 6:
          case 9:
            pushEdge(e0x, e0z, e2x, e2z);
            break;
          case 7:
          case 8:
            pushEdge(e3x, e3z, e2x, e2z);
            break;
          case 10:
            pushEdge(e3x, e3z, e0x, e0z);
            pushEdge(e1x, e1z, e2x, e2z);
            break;
        }
      }
    }
  }

  if (verts.length === 0) return null;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  geom.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  return geom;
}

/**
 * Builds the 3D tank battlefield diorama slab:
 * - Lit displaced terrain mesh with map texture (when available)
 * - Solid beveled side plinth skirt down to skirtBottomY
 * - Subtle cyan border frame hugging the terrain perimeter
 * - Topographic contour lines when real elevation relief is present
 */
export function buildTankTerrainSlab(params: {
  bounds: MapBounds;
  texture: THREE.Texture | null;
  heightfield: TerrainHeightfield;
  altScale: number;
  reliefEnabled: boolean;
  skirtBottomY: number;
  quality?: Quality3D;
  waterLevel?: number | null;
  waterDatumY?: number;
}): { group: THREE.Group; terrainMesh: THREE.Mesh } {
  const quality: Quality3D = params.quality ?? 'medium';
  const isHigh = quality === 'high';
  const b = sanitizeBounds(params.bounds);
  const spanX = Math.max(10, b.map_max[0] - b.map_min[0]);
  const spanZ = Math.max(10, b.map_max[1] - b.map_min[1]);
  const cx = (b.map_min[0] + b.map_max[0]) * 0.5;
  const cz = (b.map_min[1] + b.map_max[1]) * 0.5;

  const group = new THREE.Group();
  const useRelief = params.reliefEnabled && params.heightfield.hasRelief;
  const segs = useRelief
    ? quality === 'high'
      ? clamp(Math.max(params.heightfield.cols - 1, 128), 128, 160)
      : quality === 'medium'
        ? clamp(Math.max(params.heightfield.cols - 1, 64), 64, 96)
        : 40
    : 1;

  const geom = new THREE.PlaneGeometry(spanX, spanZ, segs, segs);
  if (useRelief) {
    const pos = geom.attributes.position as THREE.BufferAttribute;
    const hf = params.heightfield;
    for (let i = 0; i < pos.count; i++) {
      const lx = pos.getX(i);
      const ly = pos.getY(i);
      const worldX = cx + lx;
      // After rotation.x = -PI/2, local +Y becomes Three.js -Z (+Z in Dagor)
      const worldZ = cz + ly;
      const hRel = isHigh ? hf.sampleHeightSmooth(worldX, worldZ) : hf.sampleHeight(worldX, worldZ);
      pos.setZ(i, hRel * params.altScale);
    }
    pos.needsUpdate = true;
    geom.computeVertexNormals();

    // Subtle elevation & slope micro-shading blended gently with the minimap texture
    if (isHigh) {
      const norm = geom.attributes.normal as THREE.BufferAttribute;
      const colArr = new Float32Array(pos.count * 3);
      const hMin = hf.minHeight * params.altScale;
      const hSpan = Math.max(1, hf.reliefSpan * params.altScale);
      for (let i = 0; i < pos.count; i++) {
        const zLocal = pos.getZ(i);
        const hT = clamp((zLocal - hMin) / hSpan, 0, 1);
        // PlaneGeometry pre-rotation normal +Z corresponds to world +Y
        const flat = clamp(norm.getZ(i), 0, 1);
        const slope = 1 - flat;
        // Cool slightly deeper valleys, warm slightly higher ridges, slight rocky contrast on steep slopes
        const elevBoost = 0.88 + hT * 0.22;
        const slopeDark = 1.0 - slope * 0.26;
        const baseLum = elevBoost * slopeDark;
        colArr[i * 3] = clamp(baseLum * (0.97 + slope * 0.06), 0.55, 1.15);
        colArr[i * 3 + 1] = clamp(baseLum * (0.98 + hT * 0.02), 0.55, 1.15);
        colArr[i * 3 + 2] = clamp(baseLum * (1.03 - hT * 0.04), 0.55, 1.15);
      }
      geom.setAttribute('color', new THREE.BufferAttribute(colArr, 3));
    }
  }

  const mat = new THREE.MeshStandardMaterial({
    map: params.texture ?? undefined,
    color: params.texture ? (isHigh ? 0xf2f6fa : 0xeaf0f6) : 0x101826,
    vertexColors: useRelief && isHigh,
    roughness: isHigh ? 0.86 : 0.92,
    metalness: isHigh ? 0.06 : 0.04,
    side: THREE.DoubleSide,
  });

  const terrainMesh = new THREE.Mesh(geom, mat);
  terrainMesh.rotation.x = -Math.PI / 2;
  terrainMesh.position.set(cx, useRelief ? 0 : -0.5, -cz);
  terrainMesh.receiveShadow = isHigh;
  terrainMesh.renderOrder = 1;
  group.add(terrainMesh);

  // Solid 3D diorama plinth skirt around all 4 edges so the map looks like a tactile 3D slab
  const skirtSegs = useRelief ? 64 : 1;
  const bottomY = params.skirtBottomY;
  const topOffset = useRelief ? 0 : -0.5;
  const skirtVerts: number[] = [];
  const skirtNorms: number[] = [];
  const borderVerts: number[] = [];

  const sampleEdgeY = (wx: number, wz: number) =>
    useRelief ? params.heightfield.sampleY3(wx, wz, params.altScale) : topOffset;

  const addSkirtSide = (
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    nx: number,
    nz3: number
  ) => {
    for (let i = 0; i < skirtSegs; i++) {
      const t0 = i / skirtSegs;
      const t1 = (i + 1) / skirtSegs;
      const ax = x0 + (x1 - x0) * t0;
      const az = z0 + (z1 - z0) * t0;
      const bx = x0 + (x1 - x0) * t1;
      const bz = z0 + (z1 - z0) * t1;
      const ya = sampleEdgeY(ax, az);
      const yb = sampleEdgeY(bx, bz);

      // Triangle 1
      skirtVerts.push(ax, ya, -az, bx, yb, -bz, bx, bottomY, -bz);
      // Triangle 2
      skirtVerts.push(ax, ya, -az, bx, bottomY, -bz, ax, bottomY, -az);
      for (let k = 0; k < 6; k++) skirtNorms.push(nx, 0, nz3);

      borderVerts.push(ax, ya + 0.5, -az, bx, yb + 0.5, -bz);
    }
  };

  const xMin = b.map_min[0];
  const xMax = b.map_max[0];
  const zMin = b.map_min[1];
  const zMax = b.map_max[1];

  // South edge (Three +Z normal)
  addSkirtSide(xMin, zMin, xMax, zMin, 0, 1);
  // East edge (Three +X normal)
  addSkirtSide(xMax, zMin, xMax, zMax, 1, 0);
  // North edge (Three -Z normal)
  addSkirtSide(xMax, zMax, xMin, zMax, 0, -1);
  // West edge (Three -X normal)
  addSkirtSide(xMin, zMax, xMin, zMin, -1, 0);

  const skirtGeom = new THREE.BufferGeometry();
  skirtGeom.setAttribute('position', new THREE.Float32BufferAttribute(skirtVerts, 3));
  skirtGeom.setAttribute('normal', new THREE.Float32BufferAttribute(skirtNorms, 3));
  const skirtMat = new THREE.MeshStandardMaterial({
    color: 0x0f1a2b,
    roughness: 0.78,
    metalness: 0.18,
    side: THREE.DoubleSide,
  });
  const skirtMesh = new THREE.Mesh(skirtGeom, skirtMat);
  skirtMesh.renderOrder = 1;
  group.add(skirtMesh);

  // Subtle glowing rim border hugging the top perimeter
  const rimGeom = new THREE.BufferGeometry();
  rimGeom.setAttribute('position', new THREE.Float32BufferAttribute(borderVerts, 3));
  const rimMat = new THREE.LineBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.42,
  });
  const rimLines = new THREE.LineSegments(rimGeom, rimMat);
  rimLines.renderOrder = 5;
  group.add(rimLines);

  // Topographic contour lines for real elevation relief
  if (useRelief) {
    const contourGeom = buildContourLinesGeometry(params.heightfield, params.altScale);
    if (contourGeom) {
      const contourMat = new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: isHigh ? 0.3 : quality === 'medium' ? 0.36 : 0.44,
        depthWrite: false,
      });
      const contourLines = new THREE.LineSegments(contourGeom, contourMat);
      contourLines.renderOrder = 4;
      group.add(contourLines);
    }

    // Translucent reflective water: prefer exact carved HM2 bathymetry water plane when available,
    // otherwise draw WT-MAP-ANALYZE water polygons.
    const hm2WaterDatum = params.waterDatumY ?? 0;
    const hasHm2WaterPlane =
      quality !== 'low' &&
      params.heightfield.rawSource === 'hm2_game' &&
      params.waterLevel != null &&
      Number.isFinite(params.waterLevel) &&
      params.heightfield.minHeight + hm2WaterDatum < params.waterLevel - 0.35;

    if (hasHm2WaterPlane && params.waterLevel != null) {
      const waterMat = new THREE.MeshStandardMaterial({
        color: isHigh ? 0x1a5683 : 0x1b4b75,
        emissive: isHigh ? 0x0a304e : 0x0b2a47,
        emissiveIntensity: isHigh ? 0.32 : 0.24,
        roughness: isHigh ? 0.1 : 0.22,
        metalness: isHigh ? 0.72 : 0.5,
        transparent: true,
        opacity: isHigh ? 0.74 : 0.62,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const wGeom = new THREE.PlaneGeometry(spanX, spanZ);
      const wMesh = new THREE.Mesh(wGeom, waterMat);
      wMesh.rotation.x = -Math.PI / 2;
      wMesh.position.set(cx, (params.waterLevel - hm2WaterDatum) * params.altScale, -cz);
      wMesh.renderOrder = 2;
      group.add(wMesh);
    } else if (quality !== 'low' && params.heightfield.water.length > 0) {
      const waterMat = new THREE.MeshStandardMaterial({
        color: isHigh ? 0x1e6091 : 0x1d4e7a,
        emissive: isHigh ? 0x0b3556 : 0x0c2d4d,
        emissiveIntensity: isHigh ? 0.35 : 0.25,
        roughness: isHigh ? 0.08 : 0.2,
        metalness: isHigh ? 0.78 : 0.55,
        transparent: true,
        opacity: isHigh ? 0.64 : 0.52,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const shoreLineMat = isHigh
        ? new THREE.LineBasicMaterial({
            color: 0x7dd3fc,
            transparent: true,
            opacity: 0.38,
          })
        : null;
      const bMinX = b.map_min[0];
      const bMaxX = b.map_max[0];
      const bMinZ = b.map_min[1];
      const bMaxZ = b.map_max[1];
      for (const poly of params.heightfield.water) {
        if (!poly || poly.length < 3) continue;
        const pts2: THREE.Vector2[] = [];
        let sumY = 0;
        let cntY = 0;
        for (const p of poly) {
          if (!Array.isArray(p) || p.length < 2) continue;
          const wx = clamp(p[0], bMinX, bMaxX);
          const wz = clamp(p[1], bMinZ, bMaxZ);
          pts2.push(new THREE.Vector2(wx, wz));
          sumY += params.heightfield.sampleY3(wx, wz, params.altScale);
          cntY++;
        }
        if (pts2.length < 3) continue;
        try {
          if (THREE.ShapeUtils.isClockWise(pts2)) pts2.reverse();
          const shape = new THREE.Shape(pts2);
          const wGeom = new THREE.ShapeGeometry(shape);
          const wMesh = new THREE.Mesh(wGeom, waterMat);
          wMesh.rotation.x = -Math.PI / 2;
          const waterY = (cntY > 0 ? sumY / cntY : params.heightfield.minHeight * params.altScale) + 0.35;
          wMesh.position.y = waterY;
          wMesh.renderOrder = 2;
          group.add(wMesh);

          if (shoreLineMat) {
            const sPts = pts2.map((p) => new THREE.Vector3(p.x, waterY + 0.2, -p.y));
            sPts.push(sPts[0].clone());
            const sGeom = new THREE.BufferGeometry().setFromPoints(sPts);
            const sLine = new THREE.Line(sGeom, shoreLineMat);
            sLine.renderOrder = 3;
            group.add(sLine);
          }
        } catch {
          // Ignore degenerate water polygon
        }
      }
    }
  }

  return { group, terrainMesh };
}

/**
 * Renders real placed 3D War Thunder buildings, houses, bridges, walls, rocks,
 * and trees exported from levels/<map>.bin (RIGz + .grp) using InstancedMesh
 * for smooth 60 FPS WebGL performance.
 */
export function buildGameSceneObjectsGroup(params: {
  sceneData: GameScene3DData;
  datumY: number;
  altScale: number;
  quality: Quality3D;
}): THREE.Group {
  const { sceneData, datumY, altScale, quality } = params;
  const isHigh = quality === 'high';
  const group = new THREE.Group();
  group.name = 'game-scene-objects';

  const modelCount = sceneData.models.length;
  if (modelCount === 0 || sceneData.instances.length === 0) return group;

  // Group instances by model index
  const buckets: number[][] = Array.from({ length: modelCount }, () => []);
  for (let i = 0; i < sceneData.instances.length; i++) {
    const inst = sceneData.instances[i];
    if (inst.modelIdx < modelCount) {
      buckets[inst.modelIdx].push(i);
    }
  }

  const sharedMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    emissive: 0x0f1928,
    emissiveIntensity: 0.2,
    roughness: isHigh ? 0.82 : 0.88,
    metalness: 0.06,
    side: THREE.DoubleSide,
  });

  const dummyPos = new THREE.Vector3();
  const dummyQuat = new THREE.Quaternion();
  const dummyScale = new THREE.Vector3();
  const dummyMat = new THREE.Matrix4();

  // Precompute sRGB byte -> linear float LUT so baked game textures have rich, accurate colors
  const srgbLut = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    srgbLut[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  // In low/medium quality, draw slightly fewer small decorative instances
  const stride = quality === 'low' ? 2 : 1;

  for (let m = 0; m < modelCount; m++) {
    const idxList = buckets[m];
    if (idxList.length === 0) continue;
    const mod = sceneData.models[m];
    if (mod.indices.length < 3 || mod.positions.length < 9) continue;

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(mod.positions, 3));
    geom.setAttribute('normal', new THREE.BufferAttribute(mod.normals, 3));
    const linColors = new Float32Array(mod.colors.length);
    for (let c = 0; c < mod.colors.length; c++) {
      linColors[c] = srgbLut[mod.colors[c]];
    }
    geom.setAttribute('color', new THREE.BufferAttribute(linColors, 3));
    geom.setIndex(new THREE.BufferAttribute(mod.indices, 1));

    const drawCount = stride === 1 ? idxList.length : Math.ceil(idxList.length / stride);
    const triCount = Math.floor(mod.indices.length / 3);
    const im = new THREE.InstancedMesh(geom, sharedMat, drawCount);
    // Cast shadows for real structures/buildings while skipping huge distant cliff/fence swarms to keep 60 FPS
    im.castShadow = isHigh && drawCount <= 450 && drawCount * triCount <= 160000;
    im.receiveShadow = isHigh;
    im.renderOrder = 3;

    let outI = 0;
    for (let k = 0; k < idxList.length && outI < drawCount; k += stride) {
      const inst = sceneData.instances[idxList[k]];
      const y3 = (inst.ty - datumY) * altScale;
      dummyPos.set(inst.tx, y3, -inst.tz);
      dummyQuat.set(inst.qx, inst.qy, inst.qz, inst.qw);
      dummyScale.set(inst.sx, inst.sy, inst.sz);
      dummyMat.compose(dummyPos, dummyQuat, dummyScale);
      im.setMatrixAt(outI, dummyMat);
      outI++;
    }
    im.count = outI;
    im.instanceMatrix.needsUpdate = true;
    im.computeBoundingSphere();
    group.add(im);
  }

  return group;
}

/**
 * Extracts real interior obstacle/building boundary walls from a War Thunder
 * level's Lnav (Recast/Detour VAND) navmesh and extrudes them into a single
 * merged 3D architectural layer placed directly ON TOP of the full 3D terrain slab.
 *
 * Every edge used by exactly 1 navmesh triangle (excluding outer navmesh border
 * edges and lakes/long cliffs) corresponds to a real house, wall, boulder, or
 * obstacle straight from D:\Games\WarThunder2\levels\<map>.bin.
 */
export function buildGameObstaclesLayer(params: {
  mesh: GameMapMesh;
  heightfield: TerrainHeightfield;
  datumY: number;
  altScale: number;
  reliefEnabled: boolean;
  quality: Quality3D;
}): THREE.Group {
  const { mesh, heightfield, datumY, altScale, reliefEnabled, quality } = params;
  const isHigh = quality === 'high';
  const group = new THREE.Group();
  group.name = 'game-lnav-obstacles';

  const pos = mesh.positions;
  const tc = mesh.triCount;
  if (tc <= 0 || pos.length < tc * 9) return group;

  // Compute tight XZ bounds of the navmesh so we skip its outer playable-zone perimeter
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < tc * 3; i++) {
    const x = pos[i * 3];
    const z = pos[i * 3 + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const margin = 12;

  // Count edge occurrences using quantized XZ integer keys (0.5 m resolution)
  interface EdgeEntry {
    count: number;
    x0: number;
    y0: number;
    z0: number;
    x1: number;
    y1: number;
    z1: number;
  }
  const edgeMap = new Map<string, EdgeEntry>();
  const q = (v: number) => Math.round(v * 2);

  const addEdge = (
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number
  ) => {
    const qx0 = q(x0);
    const qz0 = q(z0);
    const qx1 = q(x1);
    const qz1 = q(z1);
    const key =
      qx0 < qx1 || (qx0 === qx1 && qz0 < qz1)
        ? `${qx0},${qz0}|${qx1},${qz1}`
        : `${qx1},${qz1}|${qx0},${qz0}`;
    const existing = edgeMap.get(key);
    if (existing) {
      existing.count++;
    } else {
      edgeMap.set(key, { count: 1, x0, y0, z0, x1, y1, z1 });
    }
  };

  for (let t = 0; t < tc; t++) {
    const o = t * 9;
    const ax = pos[o];
    const ay = pos[o + 1];
    const az = pos[o + 2];
    const bx = pos[o + 3];
    const by = pos[o + 4];
    const bz = pos[o + 5];
    const cx = pos[o + 6];
    const cy = pos[o + 7];
    const cz = pos[o + 8];
    addEdge(ax, ay, az, bx, by, bz);
    addEdge(bx, by, bz, cx, cy, cz);
    addEdge(cx, cy, cz, ax, ay, az);
  }

  // Simple point-in-polygon check so open lake/river shorelines don't get building walls
  const waterPolys = heightfield.water;
  const isInsideWater = (px: number, pz: number): boolean => {
    for (let wi = 0; wi < waterPolys.length; wi++) {
      const poly = waterPolys[wi];
      if (!poly || poly.length < 3) continue;
      let inside = false;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const xi = poly[i][0];
        const zi = poly[i][1];
        const xj = poly[j][0];
        const zj = poly[j][1];
        const intersect =
          zi > pz !== zj > pz && px < ((xj - xi) * (pz - zi)) / (zj - zi + 1e-9) + xi;
        if (intersect) inside = !inside;
      }
      if (inside) return true;
    }
    return false;
  };

  const useRelief = reliefEnabled && heightfield.hasRelief;
  const wallVerts: number[] = [];
  const wallNorms: number[] = [];
  const topLineVerts: number[] = [];
  const baseLineVerts: number[] = [];
  const wallHeightBase = isHigh ? 10.5 : 8.5;

  for (const e of edgeMap.values()) {
    if (e.count !== 1) continue;
    const segLen = Math.hypot(e.x1 - e.x0, e.z1 - e.z0);
    if (segLen < 1.2 || segLen > 140) continue;

    // Skip outermost navmesh bounding-box border
    if (
      (Math.abs(e.x0 - minX) < margin && Math.abs(e.x1 - minX) < margin) ||
      (Math.abs(e.x0 - maxX) < margin && Math.abs(e.x1 - maxX) < margin) ||
      (Math.abs(e.z0 - minZ) < margin && Math.abs(e.z1 - minZ) < margin) ||
      (Math.abs(e.z0 - maxZ) < margin && Math.abs(e.z1 - maxZ) < margin)
    ) {
      continue;
    }

    const mx = (e.x0 + e.x1) * 0.5;
    const mz = (e.z0 + e.z1) * 0.5;
    if (waterPolys.length > 0 && isInsideWater(mx, mz)) continue;

    const baseY0 = useRelief
      ? heightfield.sampleY3(e.x0, e.z0, altScale)
      : (e.y0 - datumY) * altScale;
    const baseY1 = useRelief
      ? heightfield.sampleY3(e.x1, e.z1, altScale)
      : (e.y1 - datumY) * altScale;

    // Slightly taller walls for longer building facades, shorter for compact walls/boulders
    const h = clamp(wallHeightBase + Math.min(segLen, 30) * 0.22, 6.5, 18) * Math.min(altScale, 2.2);
    const y0b = baseY0 - 0.5;
    const y1b = baseY1 - 0.5;
    const y0t = baseY0 + h;
    const y1t = baseY1 + h;

    // Outward horizontal normal (DoubleSide ensures visibility from all angles)
    const dx = e.x1 - e.x0;
    const dz3 = -(e.z1 - e.z0);
    const nLen = Math.hypot(dx, dz3) || 1;
    const nx = -dz3 / nLen;
    const nz = dx / nLen;

    wallVerts.push(
      e.x0, y0b, -e.z0,
      e.x1, y1b, -e.z1,
      e.x1, y1t, -e.z1,
      e.x0, y0b, -e.z0,
      e.x1, y1t, -e.z1,
      e.x0, y0t, -e.z0
    );
    for (let k = 0; k < 6; k++) wallNorms.push(nx, 0.15, nz);

    topLineVerts.push(e.x0, y0t + 0.12, -e.z0, e.x1, y1t + 0.12, -e.z1);
    baseLineVerts.push(e.x0, baseY0 + 0.35, -e.z0, e.x1, baseY1 + 0.35, -e.z1);
  }

  if (wallVerts.length === 0) return group;

  const wallGeom = new THREE.BufferGeometry();
  wallGeom.setAttribute('position', new THREE.Float32BufferAttribute(wallVerts, 3));
  wallGeom.setAttribute('normal', new THREE.Float32BufferAttribute(wallNorms, 3));
  const wallMat = new THREE.MeshStandardMaterial({
    color: isHigh ? 0x64748b : 0x475569,
    emissive: 0x0f2a44,
    emissiveIntensity: isHigh ? 0.38 : 0.28,
    roughness: isHigh ? 0.62 : 0.78,
    metalness: isHigh ? 0.24 : 0.12,
    transparent: true,
    opacity: isHigh ? 0.86 : 0.78,
    side: THREE.DoubleSide,
  });
  const wallMesh = new THREE.Mesh(wallGeom, wallMat);
  wallMesh.castShadow = isHigh;
  wallMesh.receiveShadow = isHigh;
  wallMesh.renderOrder = 3;
  group.add(wallMesh);

  // Crisp cyan architectural roofline highlights
  const topGeom = new THREE.BufferGeometry();
  topGeom.setAttribute('position', new THREE.Float32BufferAttribute(topLineVerts, 3));
  const topMat = new THREE.LineBasicMaterial({
    color: 0x7dd3fc,
    transparent: true,
    opacity: isHigh ? 0.78 : 0.55,
  });
  const topLines = new THREE.LineSegments(topGeom, topMat);
  topLines.renderOrder = 4;
  group.add(topLines);

  // Subtle footprint grounding line
  if (quality !== 'low') {
    const baseGeom = new THREE.BufferGeometry();
    baseGeom.setAttribute('position', new THREE.Float32BufferAttribute(baseLineVerts, 3));
    const baseMat = new THREE.LineBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.3,
    });
    const baseLines = new THREE.LineSegments(baseGeom, baseMat);
    baseLines.renderOrder = 4;
    group.add(baseLines);
  }

  return group;
}

/**
 * Builds a small stylized low-poly airfield landmark cluster (control tower + hangar)
 * placed strictly beside a real mission airfield runway.
 */
export function buildAirfieldLandmarks(
  width: number,
  len: number,
  teamHex: number,
  quality: Quality3D = 'medium'
): THREE.Group {
  const g = new THREE.Group();
  if (quality === 'low') return g;
  const isHigh = quality === 'high';
  const sideOffset = width * 0.5 + Math.max(24, width * 0.35);

  const concreteMat = new THREE.MeshStandardMaterial({
    color: 0x64748b,
    roughness: 0.82,
    metalness: 0.12,
  });
  const roofMat = new THREE.MeshStandardMaterial({
    color: 0x1e293b,
    roughness: 0.65,
    metalness: 0.32,
  });
  const glassMat = new THREE.MeshStandardMaterial({
    color: teamHex,
    emissive: teamHex,
    emissiveIntensity: isHigh ? 0.55 : 0.35,
    roughness: 0.2,
    metalness: 0.68,
  });

  // Control tower
  const towerH = clamp(len * 0.032, 22, 48);
  const shaft = new THREE.Mesh(
    new THREE.BoxGeometry(towerH * 0.28, towerH, towerH * 0.28),
    concreteMat
  );
  shaft.position.set(sideOffset, towerH * 0.5, 0);
  shaft.castShadow = isHigh;
  g.add(shaft);

  const cab = new THREE.Mesh(
    new THREE.CylinderGeometry(towerH * 0.3, towerH * 0.21, towerH * 0.22, 8),
    glassMat
  );
  cab.position.set(sideOffset, towerH + towerH * 0.08, 0);
  cab.castShadow = isHigh;
  g.add(cab);

  const cap = new THREE.Mesh(
    new THREE.CylinderGeometry(towerH * 0.34, towerH * 0.34, towerH * 0.06, 8),
    roofMat
  );
  cap.position.set(sideOffset, towerH + towerH * 0.21, 0);
  g.add(cap);

  if (isHigh) {
    // Antenna mast + glowing red aviation beacon
    const mast = new THREE.Mesh(
      new THREE.CylinderGeometry(0.4, 0.7, towerH * 0.36, 6),
      roofMat
    );
    mast.position.set(sideOffset, towerH + towerH * 0.4, 0);
    g.add(mast);
    const beacon = new THREE.Mesh(
      new THREE.SphereGeometry(1.6, 8, 8),
      new THREE.MeshBasicMaterial({ color: 0xfef08a })
    );
    beacon.position.set(sideOffset, towerH + towerH * 0.58, 0);
    g.add(beacon);

    // Runway edge lights
    const edgeLightMat = new THREE.MeshBasicMaterial({ color: teamHex });
    const lightGeo = new THREE.SphereGeometry(Math.max(1.5, width * 0.025), 6, 6);
    const count = Math.min(10, Math.max(4, Math.floor(len / 180)));
    for (let i = 0; i < count; i++) {
      const f = -0.45 + (0.9 * i) / (count - 1);
      for (const sx of [-1, 1]) {
        const l = new THREE.Mesh(lightGeo, edgeLightMat);
        l.position.set(sx * width * 0.52, 2.2, f * len);
        g.add(l);
      }
    }
  }

  // Arched hangars
  const hangarCount = isHigh ? 3 : 2;
  const hW = clamp(width * 0.55, 22, 52);
  const hL = clamp(hW * 1.15, 28, 62);
  const hH = hW * 0.44;
  for (let i = 0; i < hangarCount; i++) {
    const hz = (i - (hangarCount - 1) * 0.5) * Math.max(hL * 1.45, len * 0.16) + (hangarCount === 3 ? hL * 1.25 : 0);
    if (Math.abs(hz) < towerH * 0.9) continue;
    const body = new THREE.Mesh(new THREE.BoxGeometry(hW, hH * 0.65, hL), concreteMat);
    body.position.set(sideOffset + hW * 0.25, hH * 0.325, hz);
    body.castShadow = isHigh;
    body.receiveShadow = isHigh;
    g.add(body);

    const roof = new THREE.Mesh(
      new THREE.CylinderGeometry(hW * 0.52, hW * 0.52, hL, 12, 1, false, 0, Math.PI),
      roofMat
    );
    roof.rotation.z = Math.PI / 2;
    roof.rotation.y = Math.PI / 2;
    roof.position.set(sideOffset + hW * 0.25, hH * 0.62, hz);
    roof.castShadow = isHigh;
    g.add(roof);
  }

  return g;
}

/**
 * Builds 4 subtle corner beacon posts around a helipad in high quality.
 */
export function buildHelipadLandmarks(radius: number, teamHex: number): THREE.Group {
  const g = new THREE.Group();
  const postMat = new THREE.MeshStandardMaterial({
    color: 0x334155,
    roughness: 0.6,
    metalness: 0.4,
  });
  const glowMat = new THREE.MeshBasicMaterial({ color: teamHex });
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2 + Math.PI / 4;
    const px = Math.cos(a) * radius * 0.98;
    const pz = Math.sin(a) * radius * 0.98;
    const post = new THREE.Mesh(new THREE.CylinderGeometry(1.1, 1.4, 7, 6), postMat);
    post.position.set(px, 3.5, pz);
    post.castShadow = true;
    g.add(post);
    const bulb = new THREE.Mesh(new THREE.SphereGeometry(2.1, 6, 6), glowMat);
    bulb.position.set(px, 7.6, pz);
    g.add(bulb);
  }
  return g;
}
