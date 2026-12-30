import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { getVehicleModelGlbUrl } from '../api/client';
import type { Quality3D, VehicleClass } from '../types/api';
import { clamp } from '../utils/format';
import { isAirVehicleClass } from './vehicleIcons';

export interface ModelLoadProgress {
  total: number;
  loaded: number;
  missing: number;
  pending: number;
  activeIds: string[];
}

interface RealModelTemplate {
  scene: THREE.Group;
  baseLength: number;
  baseHeight: number;
  hasTurret: boolean;
}

interface VehicleMaterialSet {
  armor: THREE.MeshStandardMaterial;
  armorDark: THREE.MeshStandardMaterial;
  barrel: THREE.MeshStandardMaterial;
  track: THREE.MeshStandardMaterial;
  glass: THREE.MeshStandardMaterial;
  glow: THREE.MeshStandardMaterial;
  ring: THREE.MeshBasicMaterial;
  smoke: THREE.MeshBasicMaterial;
}

export interface VehicleInstance3D {
  root: THREE.Group;
  hull: THREE.Group;
  turret: THREE.Group | null;
  rotor: THREE.Object3D | null;
  tailRotor: THREE.Object3D | null;
  radar: THREE.Object3D | null;
  baseRing: THREE.Mesh | null;
  smokePuffs: THREE.Mesh[];
  vc: VehicleClass;
  vehicleId: string;
  usesRealModel: boolean;
  alive: boolean;
  colorHex: string;
  isTarget: boolean;
  quality: Quality3D;
  materials: VehicleMaterialSet;
}

type ProjectileArchetype = 'aam_ir' | 'aam_bvr' | 'agm' | 'sam' | 'atgm' | 'bomb_glide' | 'bomb';

function classifyProjectileArchetype(kind: string, weapon?: string): ProjectileArchetype {
  const w = (weapon || '').toLowerCase().replace(/-/g, '_');

  if (kind === 'bomb') {
    if (/gbu_39|ls_6|jsow|grom|sdb|agm_154/.test(w)) return 'bomb_glide';
    return 'bomb';
  }

  if (w) {
    if (/gbu|kab|jdam|paveway|hobos|walleye|bomb/.test(w)) {
      return /gbu_39|ls_6|jsow|grom|sdb|agm_154/.test(w) ? 'bomb_glide' : 'bomb';
    }
    if (/aim9|aim_9|sidewinder|r_60|r_73|magic|pl5|pl_5|pl8|pl_8|python|ty_90|mistral|stinger|igla|strela|iris_t/.test(w)) {
      return 'aam_ir';
    }
    if (/aim7|aim_7|sparrow|amraam|aim_120|aim_54|phoenix|r_24|r_27|r_77|r_33|r_37|mica|pl12|pl_12|sd_10|super_530|derby|skyflash|fakour|meteor|aam_4/.test(w)) {
      return 'aam_bvr';
    }
    if (/agm_65|maverick|kh_29|kh_25|kh_38|agm_88|harm|bullpup|as_30|as_34|brimstone|pars|mokopa|agm_114|hellfire|grom_1|pgms/.test(w)) {
      return 'agm';
    }
    if (/zur|95ya6|57e6|9m331|9m311|mim146|vt_1|vt1|roland|adats|fk_2000|patriot|buk|s_300|pantsir|samp|nasams|hawk|osa|tor|crotale|aps_03/.test(w)) {
      return 'sam';
    }
    if (/9m120|9m127|9m133|kornet|hj9|hj_9|9m_119|9m119|spike|tow|hot|milan|konkurs|fagot|shturm|ataka|vikhr|swingfire|eryx|atgm/.test(w)) {
      return 'atgm';
    }
  }

  return kind === 'sam_atgm' ? 'sam' : 'aam_bvr';
}

interface ProjectileInstance3D {
  root: THREE.Group;
  archetype: ProjectileArchetype;
  colorHex: string;
  material: THREE.MeshStandardMaterial;
  plume: THREE.Object3D | null;
  basePlumeScale: number;
}

function getBaseLengthForClass(vc: VehicleClass): number {
  switch (vc) {
    case 'light_tank':
      return 6.2;
    case 'medium_tank':
      return 6.8;
    case 'heavy_tank':
      return 7.6;
    case 'spg':
      return 7.0;
    case 'spaa':
      return 6.4;
    case 'fighter':
      return 13.5;
    case 'attacker':
      return 13.0;
    case 'bomber':
      return 18.0;
    case 'helicopter':
      return 12.0;
    case 'ship':
      return 24.0;
  }
}

function getTargetScreenPx(vc: VehicleClass, isTarget: boolean, isWreck: boolean): number {
  let px: number;
  switch (vc) {
    case 'heavy_tank':
      px = 29;
      break;
    case 'spg':
    case 'spaa':
      px = 27;
      break;
    case 'light_tank':
      px = 24;
      break;
    case 'fighter':
      px = 32;
      break;
    case 'attacker':
      px = 34;
      break;
    case 'bomber':
      px = 42;
      break;
    case 'helicopter':
      px = 30;
      break;
    case 'ship':
      px = 40;
      break;
    case 'medium_tank':
    default:
      px = 27;
      break;
  }
  if (isTarget) px *= 1.18;
  if (isWreck) px *= 0.86;
  return px;
}

function createContactShadowTexture(): THREE.CanvasTexture {
  const size = 64;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  if (ctx) {
    const g = ctx.createRadialGradient(size / 2, size / 2, 2, size / 2, size / 2, size / 2);
    g.addColorStop(0.0, 'rgba(0, 0, 0, 0.58)');
    g.addColorStop(0.55, 'rgba(0, 0, 0, 0.28)');
    g.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.needsUpdate = true;
  return tex;
}

/**
 * Shared procedural 3D model pool for all 10 War Thunder vehicle classes
 * and 3D projectile meshes, supporting 'low' | 'medium' | 'high' detail tiers.
 * Local forward axis is -Z (Dagor yaw=0 North), +X = right, +Y = up.
 */
export class VehicleModelPool {
  public readonly vehicleGroup = new THREE.Group();
  public readonly projectileGroup = new THREE.Group();

  private quality: Quality3D = 'high';
  private useRealModels = false;
  private realScale = true;
  private onModelReady: (() => void) | null = null;
  private onModelProgress: ((progress: ModelLoadProgress) => void) | null = null;
  private readonly gltfLoader = new GLTFLoader();
  private readonly realModelCache = new Map<string, 'queued' | 'loading' | 'missing' | RealModelTemplate>();
  private readonly loadQueue: string[] = [];
  private readonly activeLoadIds = new Set<string>();
  private activeLoads = 0;
  private readonly geometries = new Map<string, THREE.BufferGeometry>();
  private readonly materialSets = new Map<string, VehicleMaterialSet>();
  private readonly projMaterials = new Map<string, THREE.MeshStandardMaterial>();
  private readonly vehiclePool = new Map<string, VehicleInstance3D>();
  private readonly projPool = new Map<string, ProjectileInstance3D>();
  private readonly usedVehicleKeys = new Set<string>();
  private readonly usedProjKeys = new Set<string>();
  private readonly scratchNormal = new THREE.Vector3(0, 1, 0);
  private readonly scratchQuatSlope = new THREE.Quaternion();
  private readonly scratchUp = new THREE.Vector3(0, 1, 0);
  private readonly scratchTarget = new THREE.Vector3();

  private readonly shadowTex: THREE.CanvasTexture;
  private readonly contactShadowMat: THREE.MeshBasicMaterial;
  private readonly navRedMat: THREE.MeshBasicMaterial;
  private readonly navGreenMat: THREE.MeshBasicMaterial;
  private readonly projGlowMat: THREE.MeshBasicMaterial;
  private readonly projPlumeOuterMat: THREE.MeshBasicMaterial;
  private readonly projBodyLightMat: THREE.MeshStandardMaterial;
  private readonly projBodyTacticalMat: THREE.MeshStandardMaterial;
  private readonly projSeekerGlassMat: THREE.MeshStandardMaterial;
  private readonly projRadomeMat: THREE.MeshStandardMaterial;
  private readonly projMetalMat: THREE.MeshStandardMaterial;
  private readonly darkTailMat: THREE.MeshStandardMaterial;
  private readonly emberMat: THREE.MeshBasicMaterial;

  constructor(initialQuality: Quality3D = 'high') {
    this.quality = initialQuality;
    this.vehicleGroup.name = 'vehicles-3d';
    this.projectileGroup.name = 'projectiles-3d';

    this.shadowTex = createContactShadowTexture();
    this.contactShadowMat = new THREE.MeshBasicMaterial({
      map: this.shadowTex,
      transparent: true,
      depthWrite: false,
      opacity: 0.72,
    });
    this.navRedMat = new THREE.MeshBasicMaterial({ color: 0xf87171 });
    this.navGreenMat = new THREE.MeshBasicMaterial({ color: 0x4ade80 });
    this.projGlowMat = new THREE.MeshBasicMaterial({
      color: 0xfffbeb,
      transparent: true,
      opacity: 0.96,
      depthWrite: false,
    });
    this.projPlumeOuterMat = new THREE.MeshBasicMaterial({
      color: 0xfb923c,
      transparent: true,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.projBodyLightMat = new THREE.MeshStandardMaterial({
      color: 0xe2e8f0,
      roughness: 0.34,
      metalness: 0.28,
    });
    this.projBodyTacticalMat = new THREE.MeshStandardMaterial({
      color: 0x475569,
      roughness: 0.44,
      metalness: 0.42,
    });
    this.projSeekerGlassMat = new THREE.MeshStandardMaterial({
      color: 0x0f172a,
      emissive: 0x38bdf8,
      emissiveIntensity: 0.28,
      roughness: 0.08,
      metalness: 0.92,
    });
    this.projRadomeMat = new THREE.MeshStandardMaterial({
      color: 0xcbd5e1,
      roughness: 0.42,
      metalness: 0.16,
    });
    this.projMetalMat = new THREE.MeshStandardMaterial({
      color: 0x64748b,
      roughness: 0.28,
      metalness: 0.82,
    });
    this.darkTailMat = new THREE.MeshStandardMaterial({
      color: 0x1e293b,
      roughness: 0.5,
      metalness: 0.48,
    });
    this.emberMat = new THREE.MeshBasicMaterial({
      color: 0xf97316,
      transparent: true,
      opacity: 0.58,
    });
  }

  public setQuality(quality: Quality3D): void {
    if (this.quality === quality) return;
    this.quality = quality;
    for (const inst of this.vehiclePool.values()) {
      this.vehicleGroup.remove(inst.root);
    }
    this.vehiclePool.clear();
  }

  public setUseRealModels(
    enabled: boolean,
    onModelReady?: () => void,
    onModelProgress?: (progress: ModelLoadProgress) => void
  ): void {
    if (onModelReady) this.onModelReady = onModelReady;
    if (onModelProgress) this.onModelProgress = onModelProgress;
    if (this.useRealModels === enabled) return;
    this.useRealModels = enabled;
    for (const inst of this.vehiclePool.values()) {
      this.vehicleGroup.remove(inst.root);
    }
    this.vehiclePool.clear();
  }

  public getModelLoadProgress(): ModelLoadProgress {
    let loaded = 0;
    let missing = 0;
    let pending = 0;
    for (const entry of this.realModelCache.values()) {
      if (entry === 'queued' || entry === 'loading') {
        pending++;
      } else if (entry === 'missing') {
        missing++;
      } else {
        loaded++;
      }
    }
    return {
      total: loaded + missing + pending,
      loaded,
      missing,
      pending,
      activeIds: Array.from(this.activeLoadIds),
    };
  }

  private emitModelProgress(): void {
    this.onModelProgress?.(this.getModelLoadProgress());
  }

  public setRealScale(enabled: boolean): void {
    this.realScale = enabled;
  }

  public getVehicleMetrics(vc: VehicleClass, vehicleId?: string): { baseLength: number; baseHeight: number } {
    const cleanVid = (vehicleId || '').trim().toLowerCase();
    const entry = this.useRealModels && cleanVid ? this.realModelCache.get(cleanVid) : null;
    if (entry && typeof entry === 'object') {
      return { baseLength: entry.baseLength, baseHeight: entry.baseHeight };
    }
    const baseHeight = isAirVehicleClass(vc)
      ? 3.2
      : vc === 'ship'
        ? 5.8
        : vc === 'heavy_tank'
          ? 3.5
          : 2.8;
    return { baseLength: getBaseLengthForClass(vc), baseHeight };
  }

  private requestRealModel(vehicleId: string): RealModelTemplate | null {
    const key = vehicleId.trim().toLowerCase();
    if (!key) return null;
    const entry = this.realModelCache.get(key);
    if (entry && typeof entry === 'object') return entry;
    if (entry === 'queued' || entry === 'loading' || entry === 'missing') return null;

    this.realModelCache.set(key, 'queued');
    this.loadQueue.push(key);
    this.emitModelProgress();
    this.pumpLoadQueue();
    return null;
  }

  private pumpLoadQueue(): void {
    while (this.activeLoads < 2 && this.loadQueue.length > 0) {
      const vid = this.loadQueue.shift()!;
      if (this.realModelCache.get(vid) !== 'queued') continue;
      this.realModelCache.set(vid, 'loading');
      this.activeLoads++;
      this.activeLoadIds.add(vid);
      this.emitModelProgress();

      const url = getVehicleModelGlbUrl(vid);
      this.gltfLoader.load(
        url,
        (gltf) => {
          this.activeLoads--;
          this.activeLoadIds.delete(vid);
          const root = new THREE.Group();
          root.add(gltf.scene);
          const box = new THREE.Box3().setFromObject(root);
          const size = new THREE.Vector3();
          box.getSize(size);
          const baseLength = Math.max(3, size.z, size.x);
          const baseHeight = Math.max(2, size.y);
          // Shift so model bottom sits cleanly at Y = 0
          if (Number.isFinite(box.min.y)) {
            gltf.scene.position.y -= box.min.y;
          }
          const hasTurret = Boolean(gltf.scene.getObjectByName('turret'));
          this.realModelCache.set(vid, {
            scene: root,
            baseLength,
            baseHeight,
            hasTurret,
          });
          this.emitModelProgress();
          this.onModelReady?.();
          this.pumpLoadQueue();
        },
        undefined,
        () => {
          this.activeLoads--;
          this.activeLoadIds.delete(vid);
          this.realModelCache.set(vid, 'missing');
          this.emitModelProgress();
          this.pumpLoadQueue();
        }
      );
    }
  }

  private buildRealVehicleInstance(
    tmpl: RealModelTemplate,
    vc: VehicleClass,
    vehicleId: string,
    colorHex: string,
    alive: boolean,
    isTarget: boolean
  ): VehicleInstance3D {
    const quality = this.quality;
    const isHigh = quality === 'high';
    const isLow = quality === 'low';
    const mats = this.getMaterialSet(colorHex, alive, isTarget);
    const root = new THREE.Group();
    const hull = new THREE.Group();
    hull.rotation.order = 'YXZ';
    root.add(hull);

    const cloned = tmpl.scene.clone(true);
    let turret: THREE.Group | null = null;
    const foundTurret = cloned.getObjectByName('turret');
    if (foundTurret) {
      turret = foundTurret as THREE.Group;
      if (!alive) {
        turret.rotation.z = 0.14;
        turret.rotation.x = 0.08;
      }
    }

    // Apply subtle charring to wrecks and shadow flags
    cloned.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        if (!alive && mesh.material) {
          const darken = (m: THREE.Material) => {
            const c = m.clone() as THREE.MeshStandardMaterial;
            if (c.color) c.color.multiplyScalar(0.32);
            if ('roughness' in c) c.roughness = 0.95;
            if ('metalness' in c) c.metalness = 0.08;
            return c;
          };
          mesh.material = Array.isArray(mesh.material)
            ? mesh.material.map(darken)
            : darken(mesh.material);
        }
        if (isHigh && alive) {
          mesh.castShadow = true;
          mesh.receiveShadow = true;
        }
      }
    });
    hull.add(cloned);

    let baseRing: THREE.Mesh | null = null;
    const smokePuffs: THREE.Mesh[] = [];
    const ringR = Math.max(3.6, tmpl.baseLength * 0.56);

    if (!isAirVehicleClass(vc) && !isLow) {
      const sGeo = this.getGeo(`csh_r:${ringR.toFixed(1)}`, () =>
        new THREE.PlaneGeometry(ringR * 2.1, ringR * 2.1)
      );
      const shadow = new THREE.Mesh(sGeo, this.contactShadowMat);
      shadow.rotation.x = -Math.PI / 2;
      shadow.position.y = 0.05;
      shadow.renderOrder = 5;
      root.add(shadow);
    }

    // Crisp team-colored tactical ring makes allies/enemies/squad/target immediately readable
    const ringGeo = this.getGeo(`rring:${ringR.toFixed(1)}:${isTarget ? 1 : 0}`, () =>
      new THREE.RingGeometry(ringR * (isTarget ? 0.78 : 0.84), ringR, 32)
    );
    baseRing = new THREE.Mesh(ringGeo, mats.ring);
    baseRing.rotation.x = -Math.PI / 2;
    baseRing.position.y = isAirVehicleClass(vc) ? -0.4 : 0.12;
    baseRing.renderOrder = 6;
    baseRing.visible = alive;
    root.add(baseRing);

    if (!alive && isHigh && !isAirVehicleClass(vc)) {
      const ember = new THREE.Mesh(
        this.getGeo('wrk_emb', () => new THREE.SphereGeometry(0.85, 8, 6)),
        this.emberMat
      );
      ember.position.set(0, 1.8, 0);
      root.add(ember);
      const puffGeo = this.getGeo('wrk_smk', () => new THREE.SphereGeometry(1.0, 8, 6));
      for (let i = 0; i < 4; i++) {
        const puff = new THREE.Mesh(puffGeo, mats.smoke);
        puff.renderOrder = 7;
        root.add(puff);
        smokePuffs.push(puff);
      }
    }

    return {
      root,
      hull,
      turret,
      rotor: null,
      tailRotor: null,
      radar: null,
      baseRing,
      smokePuffs,
      vc,
      vehicleId,
      usesRealModel: true,
      alive,
      colorHex,
      isTarget,
      quality,
      materials: mats,
    };
  }

  private getGeo(key: string, factory: () => THREE.BufferGeometry): THREE.BufferGeometry {
    let g = this.geometries.get(key);
    if (!g) {
      g = factory();
      this.geometries.set(key, g);
    }
    return g;
  }

  private getMaterialSet(colorHex: string, alive: boolean, isTarget: boolean): VehicleMaterialSet {
    const key = `${colorHex}|${alive ? 1 : 0}|${isTarget ? 1 : 0}`;
    const cached = this.materialSets.get(key);
    if (cached) return cached;

    const base = new THREE.Color(colorHex);
    const dark = base.clone().multiplyScalar(alive ? 0.62 : 0.42);
    const barrelCol = base.clone().multiplyScalar(alive ? 0.48 : 0.34);

    const set: VehicleMaterialSet = {
      armor: new THREE.MeshStandardMaterial({
        color: alive ? base : base.clone().multiplyScalar(0.58),
        emissive: isTarget && alive ? base.clone().multiplyScalar(0.24) : new THREE.Color(0x000000),
        roughness: alive ? 0.42 : 0.9,
        metalness: alive ? 0.34 : 0.14,
      }),
      armorDark: new THREE.MeshStandardMaterial({
        color: dark,
        roughness: alive ? 0.54 : 0.94,
        metalness: alive ? 0.28 : 0.12,
      }),
      barrel: new THREE.MeshStandardMaterial({
        color: barrelCol,
        roughness: 0.36,
        metalness: 0.58,
      }),
      track: new THREE.MeshStandardMaterial({
        color: alive ? 0x18202c : 0x0d1015,
        roughness: 0.88,
        metalness: 0.22,
      }),
      glass: new THREE.MeshStandardMaterial({
        color: alive ? 0x7dd3fc : 0x1e293b,
        emissive: alive ? 0x0284c7 : 0x000000,
        emissiveIntensity: alive ? 0.32 : 0,
        roughness: 0.12,
        metalness: 0.82,
      }),
      glow: new THREE.MeshStandardMaterial({
        color: alive ? 0xfef3c7 : 0x1e293b,
        emissive: alive ? base : new THREE.Color(0x000000),
        emissiveIntensity: alive ? 0.78 : 0,
        roughness: 0.26,
        metalness: 0.12,
      }),
      ring: new THREE.MeshBasicMaterial({
        color: base,
        transparent: true,
        opacity: isTarget ? 0.9 : 0.5,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
      smoke: new THREE.MeshBasicMaterial({
        color: 0x0f172a,
        transparent: true,
        opacity: 0.36,
        depthWrite: false,
      }),
    };

    this.materialSets.set(key, set);
    return set;
  }

  private getProjMaterial(colorHex: string): THREE.MeshStandardMaterial {
    let m = this.projMaterials.get(colorHex);
    if (!m) {
      const c = new THREE.Color(colorHex);
      m = new THREE.MeshStandardMaterial({
        color: 0xf8fafc,
        emissive: c,
        emissiveIntensity: 0.62,
        roughness: 0.3,
        metalness: 0.45,
      });
      this.projMaterials.set(colorHex, m);
    }
    return m;
  }

  private enableShadows(obj: THREE.Object3D, cast: boolean): void {
    if (!cast) return;
    obj.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) {
        const mesh = child as THREE.Mesh;
        if (mesh.material !== this.contactShadowMat && mesh.renderOrder < 6) {
          mesh.castShadow = true;
          mesh.receiveShadow = true;
        }
      }
    });
  }

  private buildGroundTracks(
    hull: THREE.Group,
    mats: VehicleMaterialSet,
    w: number,
    h: number,
    l: number,
    isHigh: boolean,
    withSkirts: boolean
  ): void {
    const trackW = w * 0.22;
    const trackGeo = this.getGeo(`trk:${w.toFixed(1)}:${h.toFixed(1)}:${l.toFixed(1)}`, () =>
      new THREE.BoxGeometry(trackW, h * (isHigh ? 0.72 : 1), l * (isHigh ? 0.94 : 1))
    );
    const ty = h * (isHigh ? 0.46 : 0.5);
    for (const side of [-1, 1]) {
      const track = new THREE.Mesh(trackGeo, mats.track);
      track.position.set(side * w * 0.41, ty, 0);
      hull.add(track);

      if (isHigh) {
        // Individual roadwheels + front idler & rear drive sprocket
        const wheelR = h * 0.34;
        const wheelGeo = this.getGeo(`whl:${wheelR.toFixed(2)}:${trackW.toFixed(2)}`, () => {
          const g = new THREE.CylinderGeometry(wheelR, wheelR, trackW * 1.06, 10);
          g.rotateZ(Math.PI / 2);
          return g;
        });
        const wheelCount = l >= 6.8 ? 6 : 5;
        for (let i = 0; i < wheelCount; i++) {
          const f = -0.4 + (0.8 * i) / (wheelCount - 1);
          const wh = new THREE.Mesh(wheelGeo, mats.barrel);
          wh.position.set(side * w * 0.41, wheelR + 0.05, f * l);
          hull.add(wh);
        }

        // Fender / armored side skirt
        if (withSkirts) {
          const skirtGeo = this.getGeo(`skt:${w.toFixed(1)}:${l.toFixed(1)}`, () =>
            new THREE.BoxGeometry(0.18, h * 0.48, l * 0.98)
          );
          const skirt = new THREE.Mesh(skirtGeo, mats.armorDark);
          skirt.position.set(side * (w * 0.41 + trackW * 0.56), h * 0.76, 0);
          hull.add(skirt);

          // ERA armor blocks along skirt
          const eraGeo = this.getGeo('era_blk', () => new THREE.BoxGeometry(0.24, 0.32, 0.62));
          for (let e = 0; e < 4; e++) {
            const ez = -l * 0.34 + e * (l * 0.16);
            const era = new THREE.Mesh(eraGeo, mats.armor);
            era.position.set(side * (w * 0.41 + trackW * 0.62), h * 0.82, ez);
            hull.add(era);
          }
        }
      }
    }
  }

  private addTurretDetails(
    turret: THREE.Group,
    mats: VehicleMaterialSet,
    width: number,
    height: number,
    depth: number,
    isHigh: boolean
  ): void {
    if (!isHigh) return;
    // Bustle / stowage rack at turret rear
    const bustle = new THREE.Mesh(
      this.getGeo(`bst:${width.toFixed(1)}`, () =>
        new THREE.BoxGeometry(width * 0.78, height * 0.56, depth * 0.42)
      ),
      mats.armorDark
    );
    bustle.position.set(0, height * 0.55, depth * 0.56);
    turret.add(bustle);

    // Commander cupola + roof machine gun pintle
    const cupola = new THREE.Mesh(
      this.getGeo('cup_hi', () => new THREE.CylinderGeometry(0.32, 0.36, 0.24, 8)),
      mats.armorDark
    );
    cupola.position.set(-width * 0.24, height + 0.12, depth * 0.1);
    turret.add(cupola);

    const mg = new THREE.Mesh(
      this.getGeo('mg_hi', () => {
        const g = new THREE.CylinderGeometry(0.04, 0.05, 1.15, 6);
        g.rotateX(Math.PI / 2);
        return g;
      }),
      mats.track
    );
    mg.position.set(-width * 0.24, height + 0.34, depth * 0.1 - 0.5);
    turret.add(mg);

    // Smoke grenade launchers (left/right cheeks)
    const sgGeo = this.getGeo('smk_pod', () => {
      const g = new THREE.CylinderGeometry(0.09, 0.09, 0.42, 6);
      g.rotateX(Math.PI / 3);
      return g;
    });
    for (const side of [-1, 1]) {
      const pod = new THREE.Mesh(sgGeo, mats.track);
      pod.position.set(side * (width * 0.5 + 0.08), height * 0.62, -depth * 0.26);
      turret.add(pod);
    }

    // Twin thin radio antenna whips
    const antGeo = this.getGeo('ant_hi', () => new THREE.CylinderGeometry(0.02, 0.03, 1.85, 4));
    for (const ax of [-width * 0.32, width * 0.32]) {
      const ant = new THREE.Mesh(antGeo, mats.track);
      ant.position.set(ax, height + 0.9, depth * 0.46);
      ant.rotation.x = -0.14;
      turret.add(ant);
    }
  }

  private buildVehicleInstance(
    vc: VehicleClass,
    colorHex: string,
    alive: boolean,
    isTarget: boolean
  ): VehicleInstance3D {
    const quality = this.quality;
    const isHigh = quality === 'high';
    const isLow = quality === 'low';
    const mats = this.getMaterialSet(colorHex, alive, isTarget);
    const root = new THREE.Group();
    const hull = new THREE.Group();
    hull.rotation.order = 'YXZ';
    root.add(hull);

    let turret: THREE.Group | null = null;
    let rotor: THREE.Object3D | null = null;
    let tailRotor: THREE.Object3D | null = null;
    let radar: THREE.Object3D | null = null;
    let baseRing: THREE.Mesh | null = null;
    const smokePuffs: THREE.Mesh[] = [];

    if (!isAirVehicleClass(vc)) {
      // Soft contact shadow disc grounds vehicles visually even away from shadow frustum
      if (!isLow) {
        const sR = vc === 'ship' ? 14 : vc === 'heavy_tank' ? 5.2 : 4.4;
        const sGeo = this.getGeo(`csh:${sR}`, () => new THREE.PlaneGeometry(sR * 2, sR * 2.2));
        const shadow = new THREE.Mesh(sGeo, this.contactShadowMat);
        shadow.rotation.x = -Math.PI / 2;
        shadow.position.y = 0.06;
        shadow.renderOrder = 5;
        root.add(shadow);
      }

      const ringR = vc === 'ship' ? 14 : vc === 'heavy_tank' ? 5.0 : 4.4;
      const ringGeo = this.getGeo(`ring:${ringR}`, () =>
        new THREE.RingGeometry(ringR * 0.84, ringR, 32)
      );
      baseRing = new THREE.Mesh(ringGeo, mats.ring);
      baseRing.rotation.x = -Math.PI / 2;
      baseRing.position.y = 0.1;
      baseRing.renderOrder = 6;
      baseRing.visible = isTarget && alive;
      root.add(baseRing);
    }

    switch (vc) {
      case 'light_tank': {
        this.buildGroundTracks(hull, mats, 2.9, 0.85, 5.8, isHigh, isHigh);
        const body = new THREE.Mesh(
          this.getGeo('lt_body', () => new THREE.BoxGeometry(2.3, 0.9, 5.4)),
          mats.armor
        );
        body.position.set(0, 0.95, 0.1);
        hull.add(body);

        const nose = new THREE.Mesh(
          this.getGeo('lt_nose', () => new THREE.BoxGeometry(2.1, 0.55, 1.3)),
          mats.armorDark
        );
        nose.position.set(0, 0.92, -2.6);
        nose.rotation.x = 0.35;
        hull.add(nose);

        turret = new THREE.Group();
        turret.position.set(0, 1.45, -0.1);
        hull.add(turret);

        const tBody = new THREE.Mesh(
          this.getGeo('lt_turret', () => new THREE.BoxGeometry(1.65, 0.72, 2.1)),
          mats.armor
        );
        tBody.position.set(0, 0.36, 0.1);
        turret.add(tBody);

        const barrel = new THREE.Mesh(
          this.getGeo('lt_barrel', () => {
            const g = new THREE.CylinderGeometry(0.11, 0.13, 3.6, isLow ? 6 : 8);
            g.rotateX(Math.PI / 2);
            return g;
          }),
          mats.barrel
        );
        barrel.position.set(0, 0.42, -2.55);
        turret.add(barrel);

        this.addTurretDetails(turret, mats, 1.65, 0.72, 2.1, isHigh);
        if (isHigh) {
          // Side ATGM launcher pod (BMP style!)
          const atgm = new THREE.Mesh(
            this.getGeo('lt_atgm', () => {
              const g = new THREE.CylinderGeometry(0.14, 0.14, 1.25, 6);
              g.rotateX(Math.PI / 2);
              return g;
            }),
            mats.track
          );
          atgm.position.set(0.96, 0.52, -0.2);
          turret.add(atgm);
        }
        break;
      }

      case 'heavy_tank': {
        this.buildGroundTracks(hull, mats, 3.9, 1.05, 7.2, isHigh, isHigh);
        const body = new THREE.Mesh(
          this.getGeo('ht_body', () => new THREE.BoxGeometry(3.1, 1.15, 6.8)),
          mats.armor
        );
        body.position.set(0, 1.15, 0.1);
        hull.add(body);

        const glacis = new THREE.Mesh(
          this.getGeo('ht_glacis', () => new THREE.BoxGeometry(2.9, 0.72, 1.6)),
          mats.armorDark
        );
        glacis.position.set(0, 1.1, -3.25);
        glacis.rotation.x = 0.42;
        hull.add(glacis);

        const deck = new THREE.Mesh(
          this.getGeo('ht_deck', () => new THREE.BoxGeometry(2.5, 0.28, 2.0)),
          mats.armorDark
        );
        deck.position.set(0, 1.82, 2.2);
        hull.add(deck);

        turret = new THREE.Group();
        turret.position.set(0, 1.78, -0.2);
        hull.add(turret);

        const tBody = new THREE.Mesh(
          this.getGeo('ht_turret', () => new THREE.BoxGeometry(2.55, 1.08, 3.1)),
          mats.armor
        );
        tBody.position.set(0, 0.54, 0.15);
        turret.add(tBody);

        const mantlet = new THREE.Mesh(
          this.getGeo('ht_mant', () => new THREE.BoxGeometry(1.5, 0.72, 0.75)),
          mats.armorDark
        );
        mantlet.position.set(0, 0.56, -1.5);
        turret.add(mantlet);

        const barrel = new THREE.Mesh(
          this.getGeo('ht_barrel', () => {
            const g = new THREE.CylinderGeometry(0.18, 0.22, 4.9, isLow ? 6 : 10);
            g.rotateX(Math.PI / 2);
            return g;
          }),
          mats.barrel
        );
        barrel.position.set(0, 0.6, -3.55);
        turret.add(barrel);

        const brake = new THREE.Mesh(
          this.getGeo('ht_brake', () => new THREE.BoxGeometry(0.56, 0.42, 0.65)),
          mats.track
        );
        brake.position.set(0, 0.6, -5.95);
        turret.add(brake);

        this.addTurretDetails(turret, mats, 2.55, 1.08, 3.1, isHigh);
        break;
      }

      case 'spg': {
        this.buildGroundTracks(hull, mats, 3.4, 0.96, 6.6, isHigh, false);
        const body = new THREE.Mesh(
          this.getGeo('spg_body', () => new THREE.BoxGeometry(2.8, 0.98, 6.2)),
          mats.armor
        );
        body.position.set(0, 1.04, 0.1);
        hull.add(body);

        turret = new THREE.Group();
        turret.position.set(0, 1.56, 0.5);
        hull.add(turret);

        const casemate = new THREE.Mesh(
          this.getGeo('spg_case', () => new THREE.BoxGeometry(2.45, 1.18, 3.2)),
          mats.armor
        );
        casemate.position.set(0, 0.59, 0.1);
        turret.add(casemate);

        const roof = new THREE.Mesh(
          this.getGeo('spg_roof', () => new THREE.BoxGeometry(2.2, 0.18, 2.8)),
          mats.armorDark
        );
        roof.position.set(0, 1.24, 0.1);
        turret.add(roof);

        const barrel = new THREE.Mesh(
          this.getGeo('spg_barrel', () => {
            const g = new THREE.CylinderGeometry(0.16, 0.2, 5.4, isLow ? 6 : 10);
            g.rotateX(Math.PI / 2);
            return g;
          }),
          mats.barrel
        );
        barrel.position.set(0, 0.66, -3.95);
        turret.add(barrel);

        if (isHigh) {
          const brake = new THREE.Mesh(
            this.getGeo('spg_brake', () => new THREE.BoxGeometry(0.52, 0.36, 0.58)),
            mats.track
          );
          brake.position.set(0, 0.66, -6.55);
          turret.add(brake);
          const fume = new THREE.Mesh(
            this.getGeo('spg_fume', () => {
              const g = new THREE.CylinderGeometry(0.26, 0.26, 1.1, 8);
              g.rotateX(Math.PI / 2);
              return g;
            }),
            mats.armorDark
          );
          fume.position.set(0, 0.66, -3.65);
          turret.add(fume);
          this.addTurretDetails(turret, mats, 2.45, 1.22, 3.2, true);
        }
        break;
      }

      case 'spaa': {
        this.buildGroundTracks(hull, mats, 3.3, 0.92, 6.1, isHigh, isHigh);
        const body = new THREE.Mesh(
          this.getGeo('spaa_body', () => new THREE.BoxGeometry(2.6, 0.95, 5.6)),
          mats.armor
        );
        body.position.set(0, 1.0, 0.1);
        hull.add(body);

        turret = new THREE.Group();
        turret.position.set(0, 1.5, 0.05);
        hull.add(turret);

        const tBody = new THREE.Mesh(
          this.getGeo('spaa_turret', () => new THREE.BoxGeometry(2.15, 0.92, 2.2)),
          mats.armor
        );
        tBody.position.set(0, 0.46, 0);
        turret.add(tBody);

        const gunGeo = this.getGeo('spaa_gun', () => {
          const g = new THREE.CylinderGeometry(0.08, 0.09, 3.1, 6);
          g.rotateX(Math.PI / 2 - 0.58);
          return g;
        });
        for (const sx of [-0.52, 0.52]) {
          const gun = new THREE.Mesh(gunGeo, mats.barrel);
          gun.position.set(sx, 1.25, -1.65);
          turret.add(gun);
        }

        if (isHigh) {
          // Side SAM launch tubes (Tunguska / ADATS style)
          const samGeo = this.getGeo('spaa_sam', () => {
            const g = new THREE.CylinderGeometry(0.14, 0.14, 1.75, 6);
            g.rotateX(Math.PI / 2 - 0.45);
            return g;
          });
          for (const sx of [-1.26, 1.26]) {
            for (const dy of [0.38, 0.72]) {
              const tube = new THREE.Mesh(samGeo, mats.track);
              tube.position.set(sx, dy, -0.2);
              turret.add(tube);
            }
          }
        }

        const radarPivot = new THREE.Group();
        radarPivot.position.set(0, 1.1, 0.72);
        const mast = new THREE.Mesh(
          this.getGeo('spaa_mast', () => new THREE.CylinderGeometry(0.1, 0.12, 0.65, 6)),
          mats.track
        );
        mast.position.set(0, 0.3, 0);
        radarPivot.add(mast);

        const dish = new THREE.Mesh(
          this.getGeo('spaa_dish', () => new THREE.BoxGeometry(1.95, 0.54, 0.16)),
          mats.glow
        );
        dish.position.set(0, 0.74, 0);
        dish.rotation.x = -0.25;
        radarPivot.add(dish);
        turret.add(radarPivot);
        radar = radarPivot;
        break;
      }

      case 'fighter': {
        const fuse = new THREE.Mesh(
          this.getGeo('fig_fuse', () => {
            const g = new THREE.CylinderGeometry(0.75, 1.05, 11.2, isLow ? 8 : 12);
            g.rotateX(Math.PI / 2);
            return g;
          }),
          mats.armor
        );
        hull.add(fuse);

        const nose = new THREE.Mesh(
          this.getGeo('fig_nose', () => {
            const g = new THREE.ConeGeometry(0.76, 3.8, isLow ? 8 : 12);
            g.rotateX(-Math.PI / 2);
            return g;
          }),
          mats.armorDark
        );
        nose.position.set(0, 0, -7.4);
        hull.add(nose);

        const canopy = new THREE.Mesh(
          this.getGeo('fig_canopy', () => {
            const g = new THREE.SphereGeometry(0.76, isLow ? 8 : 12, 8);
            g.scale(0.85, 0.72, 2.35);
            return g;
          }),
          mats.glass
        );
        canopy.position.set(0, 0.78, -2.45);
        hull.add(canopy);

        const wingGeo = this.getGeo('fig_wing', () => {
          const shape = new THREE.Shape();
          shape.moveTo(0, -1.8);
          shape.lineTo(5.8, 2.0);
          shape.lineTo(5.8, 3.2);
          shape.lineTo(0, 2.6);
          shape.closePath();
          const g = new THREE.ExtrudeGeometry(shape, { depth: 0.28, bevelEnabled: false });
          g.rotateX(Math.PI / 2);
          return g;
        });
        for (const side of [-1, 1]) {
          const w = new THREE.Mesh(wingGeo, mats.armor);
          w.scale.x = side;
          w.position.set(side * 0.4, 0.05, 0);
          hull.add(w);

          if (isHigh) {
            // Side intake fairing
            const intake = new THREE.Mesh(
              this.getGeo('fig_intk', () => new THREE.BoxGeometry(0.75, 0.72, 3.8)),
              mats.armorDark
            );
            intake.position.set(side * 1.15, -0.32, -1.6);
            hull.add(intake);

            // Wingtip air-to-air missile rail + missile
            const rail = new THREE.Mesh(
              this.getGeo('fig_msl', () => {
                const g = new THREE.CylinderGeometry(0.11, 0.11, 2.8, 6);
                g.rotateX(Math.PI / 2);
                return g;
              }),
              mats.track
            );
            rail.position.set(side * 6.25, 0.02, 2.35);
            hull.add(rail);

            // Wingtip navigation light
            const nav = new THREE.Mesh(
              this.getGeo('nav_dot', () => new THREE.SphereGeometry(0.24, 6, 6)),
              side < 0 ? this.navRedMat : this.navGreenMat
            );
            nav.position.set(side * 6.2, 0.2, 2.5);
            hull.add(nav);
          }
        }

        if (isHigh) {
          // Twin canted vertical stabilizers
          const finGeo = this.getGeo('fig_tfin', () => new THREE.BoxGeometry(0.24, 2.85, 2.2));
          for (const side of [-1, 1]) {
            const fin = new THREE.Mesh(finGeo, mats.armorDark);
            fin.position.set(side * 1.15, 1.4, 4.4);
            fin.rotation.z = side * -0.22;
            fin.rotation.x = -0.32;
            hull.add(fin);
          }
          // Belly drop tank
          const tank = new THREE.Mesh(
            this.getGeo('fig_tank', () => {
              const g = new THREE.CapsuleGeometry(0.32, 3.2, 4, 8);
              g.rotateX(Math.PI / 2);
              return g;
            }),
            mats.armorDark
          );
          tank.position.set(0, -1.05, 0.2);
          hull.add(tank);
        } else {
          const tail = new THREE.Mesh(
            this.getGeo('fig_tail', () => new THREE.BoxGeometry(0.28, 3.1, 2.4)),
            mats.armorDark
          );
          tail.position.set(0, 1.55, 4.6);
          tail.rotation.x = -0.35;
          hull.add(tail);
        }

        const stab = new THREE.Mesh(
          this.getGeo('fig_stab', () => new THREE.BoxGeometry(6.4, 0.2, 1.8)),
          mats.armorDark
        );
        stab.position.set(0, 0.1, 4.7);
        hull.add(stab);

        if (alive) {
          const burner = new THREE.Mesh(
            this.getGeo('fig_burn', () => {
              const g = new THREE.ConeGeometry(0.62, isHigh ? 2.8 : 2.1, 8);
              g.rotateX(Math.PI / 2);
              return g;
            }),
            mats.glow
          );
          burner.position.set(0, 0, isHigh ? 6.8 : 6.4);
          hull.add(burner);
        }
        break;
      }

      case 'attacker': {
        const fuse = new THREE.Mesh(
          this.getGeo('atk_fuse', () => new THREE.BoxGeometry(1.85, 1.65, 11.4)),
          mats.armor
        );
        hull.add(fuse);

        const nose = new THREE.Mesh(
          this.getGeo('atk_nose', () => {
            const g = new THREE.ConeGeometry(1.05, 3.1, 8);
            g.rotateX(-Math.PI / 2);
            return g;
          }),
          mats.armorDark
        );
        nose.position.set(0, 0, -7.1);
        hull.add(nose);

        const canopy = new THREE.Mesh(
          this.getGeo('atk_canopy', () => new THREE.BoxGeometry(1.25, 0.85, 2.8)),
          mats.glass
        );
        canopy.position.set(0, 1.05, -2.3);
        hull.add(canopy);

        const wing = new THREE.Mesh(
          this.getGeo('atk_wing', () => new THREE.BoxGeometry(15.6, 0.36, 2.7)),
          mats.armor
        );
        wing.position.set(0, -0.1, -0.4);
        hull.add(wing);

        // Underwing weapon pylons + rocket/bomb pods
        const podGeo = this.getGeo('atk_pod', () => {
          const g = new THREE.CylinderGeometry(0.28, 0.28, 2.5, 6);
          g.rotateX(Math.PI / 2);
          return g;
        });
        for (const px of [-4.8, -3.0, 3.0, 4.8]) {
          const pod = new THREE.Mesh(podGeo, mats.track);
          pod.position.set(px, -0.62, -0.4);
          hull.add(pod);
        }

        if (isHigh) {
          // Twin rear turbofan nacelles (A-10 style!)
          const nacGeo = this.getGeo('atk_nac', () => {
            const g = new THREE.CylinderGeometry(0.68, 0.62, 3.4, 10);
            g.rotateX(Math.PI / 2);
            return g;
          });
          for (const side of [-1, 1]) {
            const nac = new THREE.Mesh(nacGeo, mats.armorDark);
            nac.position.set(side * 1.45, 0.95, 2.9);
            hull.add(nac);

            const nav = new THREE.Mesh(
              this.getGeo('nav_dot', () => new THREE.SphereGeometry(0.24, 6, 6)),
              side < 0 ? this.navRedMat : this.navGreenMat
            );
            nav.position.set(side * 7.85, 0.05, -0.4);
            hull.add(nav);
          }
          // Heavy nose rotary cannon
          const gun = new THREE.Mesh(
            this.getGeo('atk_gun', () => {
              const g = new THREE.CylinderGeometry(0.16, 0.18, 2.2, 6);
              g.rotateX(Math.PI / 2);
              return g;
            }),
            mats.track
          );
          gun.position.set(0, -0.45, -8.5);
          hull.add(gun);
        }

        const stab = new THREE.Mesh(
          this.getGeo('atk_stab', () => new THREE.BoxGeometry(6.8, 0.26, 1.9)),
          mats.armorDark
        );
        stab.position.set(0, 0.45, 5.1);
        hull.add(stab);

        for (const tx of [-3.1, 3.1]) {
          const fin = new THREE.Mesh(
            this.getGeo('atk_fin', () => new THREE.BoxGeometry(0.28, 2.6, 1.85)),
            mats.armorDark
          );
          fin.position.set(tx, 1.5, 5.1);
          hull.add(fin);
        }
        break;
      }

      case 'bomber': {
        const fuse = new THREE.Mesh(
          this.getGeo('bmb_fuse', () => {
            const g = new THREE.CylinderGeometry(1.35, 1.5, 16.5, isLow ? 8 : 12);
            g.rotateX(Math.PI / 2);
            return g;
          }),
          mats.armor
        );
        hull.add(fuse);

        const nose = new THREE.Mesh(
          this.getGeo('bmb_nose', () => new THREE.SphereGeometry(1.35, 10, 8)),
          mats.glass
        );
        nose.position.set(0, 0, -8.3);
        nose.scale.set(1, 0.9, 1.4);
        hull.add(nose);

        const wing = new THREE.Mesh(
          this.getGeo('bmb_wing', () => new THREE.BoxGeometry(24.6, 0.46, 3.1)),
          mats.armor
        );
        wing.position.set(0, 0.35, -1.0);
        hull.add(wing);

        const nacGeo = this.getGeo('bmb_nac', () => {
          const g = new THREE.CylinderGeometry(0.55, 0.48, 3.2, 8);
          g.rotateX(Math.PI / 2);
          return g;
        });
        for (const ex of [-8.4, -4.4, 4.4, 8.4]) {
          const nac = new THREE.Mesh(nacGeo, mats.armorDark);
          nac.position.set(ex, -0.35, -1.6);
          hull.add(nac);
        }

        if (isHigh) {
          for (const side of [-1, 1]) {
            const nav = new THREE.Mesh(
              this.getGeo('nav_dot', () => new THREE.SphereGeometry(0.24, 6, 6)),
              side < 0 ? this.navRedMat : this.navGreenMat
            );
            nav.position.set(side * 12.3, 0.45, -1.0);
            hull.add(nav);
          }
          const dorsal = new THREE.Mesh(
            this.getGeo('bmb_dors', () => new THREE.SphereGeometry(0.75, 8, 6)),
            mats.glass
          );
          dorsal.position.set(0, 1.45, -2.0);
          hull.add(dorsal);
        }

        const tail = new THREE.Mesh(
          this.getGeo('bmb_tail', () => new THREE.BoxGeometry(0.4, 4.8, 3.0)),
          mats.armorDark
        );
        tail.position.set(0, 2.5, 7.2);
        hull.add(tail);

        const stab = new THREE.Mesh(
          this.getGeo('bmb_stab', () => new THREE.BoxGeometry(9.4, 0.3, 2.3)),
          mats.armorDark
        );
        stab.position.set(0, 0.45, 7.3);
        hull.add(stab);
        break;
      }

      case 'helicopter': {
        const cabin = new THREE.Mesh(
          this.getGeo('heli_cab', () => new THREE.BoxGeometry(2.3, 2.1, 5.2)),
          mats.armor
        );
        cabin.position.set(0, 0.35, -0.8);
        hull.add(cabin);

        const glass = new THREE.Mesh(
          this.getGeo('heli_glass', () => new THREE.BoxGeometry(2.0, 1.35, 2.0)),
          mats.glass
        );
        glass.position.set(0, 0.45, -3.4);
        glass.rotation.x = 0.25;
        hull.add(glass);

        const boom = new THREE.Mesh(
          this.getGeo('heli_boom', () => new THREE.BoxGeometry(0.85, 0.9, 7.4)),
          mats.armorDark
        );
        boom.position.set(0, 0.65, 5.2);
        hull.add(boom);

        const tFin = new THREE.Mesh(
          this.getGeo('heli_tfin', () => new THREE.BoxGeometry(0.28, 2.6, 1.5)),
          mats.armorDark
        );
        tFin.position.set(0, 1.65, 8.6);
        hull.add(tFin);

        const stub = new THREE.Mesh(
          this.getGeo('heli_stub', () => new THREE.BoxGeometry(6.6, 0.25, 1.1)),
          mats.armorDark
        );
        stub.position.set(0, 0.1, -0.4);
        hull.add(stub);

        const skidGeo = this.getGeo('heli_skid', () => new THREE.BoxGeometry(0.24, 0.22, 5.4));
        for (const sx of [-1.4, 1.4]) {
          const skid = new THREE.Mesh(skidGeo, mats.track);
          skid.position.set(sx, -1.05, -0.6);
          hull.add(skid);
        }

        if (isHigh) {
          // Chin EO/FLIR sensor ball & autocannon
          const flir = new THREE.Mesh(
            this.getGeo('heli_flir', () => new THREE.SphereGeometry(0.42, 8, 8)),
            mats.track
          );
          flir.position.set(0, -0.35, -4.3);
          hull.add(flir);

          const gun = new THREE.Mesh(
            this.getGeo('heli_gun', () => {
              const g = new THREE.CylinderGeometry(0.08, 0.1, 2.0, 6);
              g.rotateX(Math.PI / 2);
              return g;
            }),
            mats.barrel
          );
          gun.position.set(0, -0.78, -3.7);
          hull.add(gun);

          // ATGM pods under stub wings
          const podGeo = this.getGeo('heli_pod', () => {
            const g = new THREE.BoxGeometry(0.65, 0.55, 2.1);
            return g;
          });
          for (const px of [-2.6, 2.6]) {
            const pod = new THREE.Mesh(podGeo, mats.track);
            pod.position.set(px, -0.25, -0.4);
            hull.add(pod);
          }

          // Spinning tail rotor
          const trPivot = new THREE.Group();
          trPivot.position.set(0.32, 2.15, 8.85);
          const tbGeo = this.getGeo('heli_tblade', () => new THREE.BoxGeometry(0.08, 2.4, 0.22));
          trPivot.add(new THREE.Mesh(tbGeo, mats.track));
          const tb2 = new THREE.Mesh(tbGeo, mats.track);
          tb2.rotation.x = Math.PI / 2;
          trPivot.add(tb2);
          hull.add(trPivot);
          tailRotor = trPivot;
        }

        const rotorPivot = new THREE.Group();
        rotorPivot.position.set(0, 1.9, -0.6);
        const mast = new THREE.Mesh(
          this.getGeo('heli_mast', () => new THREE.CylinderGeometry(0.26, 0.3, 0.75, 8)),
          mats.track
        );
        mast.position.set(0, -0.25, 0);
        rotorPivot.add(mast);

        const bladeGeo = this.getGeo('heli_blade', () => new THREE.BoxGeometry(11.8, 0.12, 0.48));
        const b1 = new THREE.Mesh(bladeGeo, mats.track);
        rotorPivot.add(b1);
        const b2 = new THREE.Mesh(bladeGeo, mats.track);
        b2.rotation.y = Math.PI / 2;
        rotorPivot.add(b2);
        hull.add(rotorPivot);
        rotor = rotorPivot;
        break;
      }

      case 'ship': {
        const mainHull = new THREE.Mesh(
          this.getGeo('ship_hull', () => new THREE.BoxGeometry(4.4, 2.2, 20.0)),
          mats.armor
        );
        mainHull.position.set(0, 1.1, 0.8);
        hull.add(mainHull);

        const bow = new THREE.Mesh(
          this.getGeo('ship_bow', () => {
            const g = new THREE.ConeGeometry(3.0, 7.2, 4);
            g.rotateY(Math.PI / 4);
            g.rotateX(-Math.PI / 2);
            return g;
          }),
          mats.armor
        );
        bow.scale.set(1.04, 0.56, 1.0);
        bow.position.set(0, 1.25, -12.4);
        hull.add(bow);

        const bridge = new THREE.Mesh(
          this.getGeo('ship_bridge', () => new THREE.BoxGeometry(3.2, 3.0, 6.2)),
          mats.armorDark
        );
        bridge.position.set(0, 3.5, -1.6);
        hull.add(bridge);

        const funnel = new THREE.Mesh(
          this.getGeo('ship_fun', () => new THREE.CylinderGeometry(0.95, 1.15, 2.8, 8)),
          mats.track
        );
        funnel.position.set(0, 3.9, 3.8);
        hull.add(funnel);

        turret = new THREE.Group();
        turret.position.set(0, 2.35, -7.2);
        hull.add(turret);
        const tBox = new THREE.Mesh(
          this.getGeo('ship_tur', () => new THREE.BoxGeometry(1.9, 1.1, 2.2)),
          mats.armorDark
        );
        turret.add(tBox);
        const tBar = new THREE.Mesh(
          this.getGeo('ship_bar', () => {
            const g = new THREE.CylinderGeometry(0.14, 0.16, 4.2, 6);
            g.rotateX(Math.PI / 2);
            return g;
          }),
          mats.barrel
        );
        tBar.position.set(0, 0.1, -2.6);
        turret.add(tBar);

        if (isHigh) {
          // Aft turret + rotating radar bar + upper bridge mast
          const aftTur = tBox.clone();
          aftTur.position.set(0, 2.35, 7.6);
          hull.add(aftTur);

          const mast = new THREE.Mesh(
            this.getGeo('ship_mast', () => new THREE.CylinderGeometry(0.22, 0.36, 4.2, 6)),
            mats.track
          );
          mast.position.set(0, 6.6, -1.6);
          hull.add(mast);

          const radarPivot = new THREE.Group();
          radarPivot.position.set(0, 8.4, -1.6);
          const bar = new THREE.Mesh(
            this.getGeo('ship_rbar', () => new THREE.BoxGeometry(3.2, 0.42, 0.32)),
            mats.glow
          );
          radarPivot.add(bar);
          hull.add(radarPivot);
          radar = radarPivot;
        }
        break;
      }

      case 'medium_tank':
      default: {
        this.buildGroundTracks(hull, mats, 3.4, 0.92, 6.4, isHigh, isHigh);
        const body = new THREE.Mesh(
          this.getGeo('mt_body', () => new THREE.BoxGeometry(2.7, 0.98, 6.0)),
          mats.armor
        );
        body.position.set(0, 1.02, 0.1);
        hull.add(body);

        const glacis = new THREE.Mesh(
          this.getGeo('mt_glacis', () => new THREE.BoxGeometry(2.55, 0.6, 1.45)),
          mats.armorDark
        );
        glacis.position.set(0, 0.98, -2.95);
        glacis.rotation.x = 0.48;
        hull.add(glacis);

        turret = new THREE.Group();
        turret.position.set(0, 1.56, -0.15);
        hull.add(turret);

        const tBody = new THREE.Mesh(
          this.getGeo('mt_turret', () => new THREE.CylinderGeometry(1.18, 1.42, 0.86, isLow ? 6 : 10)),
          mats.armor
        );
        tBody.scale.set(1.0, 1.0, 1.2);
        tBody.position.set(0, 0.43, 0.12);
        turret.add(tBody);

        const barrel = new THREE.Mesh(
          this.getGeo('mt_barrel', () => {
            const g = new THREE.CylinderGeometry(0.14, 0.17, 4.4, isLow ? 6 : 10);
            g.rotateX(Math.PI / 2);
            return g;
          }),
          mats.barrel
        );
        barrel.position.set(0, 0.48, -3.15);
        turret.add(barrel);

        const bore = new THREE.Mesh(
          this.getGeo('mt_bore', () => {
            const g = new THREE.CylinderGeometry(0.24, 0.24, 0.9, 8);
            g.rotateX(Math.PI / 2);
            return g;
          }),
          mats.armorDark
        );
        bore.position.set(0, 0.48, -2.85);
        turret.add(bore);

        if (isHigh) {
          // Engine deck vents + front headlights + full turret detail kit
          const deck = new THREE.Mesh(
            this.getGeo('mt_deck', () => new THREE.BoxGeometry(2.2, 0.18, 1.7)),
            mats.track
          );
          deck.position.set(0, 1.55, 2.05);
          hull.add(deck);
          if (isTarget && alive) {
            const lGeo = this.getGeo('hd_lt', () => new THREE.SphereGeometry(0.16, 6, 6));
            for (const lx of [-1.05, 1.05]) {
              const hl = new THREE.Mesh(lGeo, this.projGlowMat);
              hl.position.set(lx, 1.25, -3.2);
              hull.add(hl);
            }
          }
          this.addTurretDetails(turret, mats, 2.35, 0.86, 2.6, true);
        }
        break;
      }
    }

    if (!alive) {
      if (turret) {
        turret.rotation.z = 0.16;
        turret.rotation.x = 0.1;
      }
      if (isHigh && !isAirVehicleClass(vc)) {
        // Subtle ember glow + animated rising dark smoke plume on knocked-out tanks
        const ember = new THREE.Mesh(
          this.getGeo('wrk_emb', () => new THREE.SphereGeometry(0.85, 8, 6)),
          this.emberMat
        );
        ember.position.set(0, 1.65, 0);
        root.add(ember);

        const puffGeo = this.getGeo('wrk_smk', () => new THREE.SphereGeometry(1.0, 8, 6));
        for (let i = 0; i < 4; i++) {
          const puff = new THREE.Mesh(puffGeo, mats.smoke);
          puff.renderOrder = 7;
          root.add(puff);
          smokePuffs.push(puff);
        }
      }
    }

    this.enableShadows(hull, isHigh && alive);

    return {
      root,
      hull,
      turret,
      rotor,
      tailRotor,
      radar,
      baseRing,
      smokePuffs,
      vc,
      vehicleId: '',
      usesRealModel: false,
      alive,
      colorHex,
      isTarget,
      quality,
      materials: mats,
    };
  }

  /**
   * Builds a swept trapezoidal/delta fin geometry lying in the +X/Z plane,
   * extruded symmetrically in Y for crisp multi-angle specular highlights.
   * Leading edge points toward -Z (missile nose).
   */
  private getSweptFinGeo(
    key: string,
    rootChord: number,
    tipChord: number,
    span: number,
    sweepBack: number,
    thickness = 0.045
  ): THREE.BufferGeometry {
    return this.getGeo(key, () => {
      const shape = new THREE.Shape();
      // Shape is in XY; rotateX(-PI/2) maps +X -> +X, +Y -> -Z (forward)
      // Root chord spans y in [0, -rootChord] (leading edge at 0, trailing at -rootChord)
      shape.moveTo(0, 0);
      shape.lineTo(span, -sweepBack);
      shape.lineTo(span, -(sweepBack + tipChord));
      shape.lineTo(0, -rootChord);
      shape.closePath();
      const g = new THREE.ExtrudeGeometry(shape, {
        depth: thickness,
        bevelEnabled: false,
      });
      g.translate(0, 0, -thickness * 0.5);
      g.rotateX(-Math.PI / 2);
      g.computeVertexNormals();
      return g;
    });
  }

  /**
   * Attaches 4 cruciform fins mounted at 45° (X-wing layout) so all fins remain
   * clearly visible from both top-down tactical and side chase camera angles.
   */
  private addCruciformFins(
    parent: THREE.Group,
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    mountRadius: number,
    zPos: number,
    angleOffset = Math.PI / 4
  ): void {
    const finGroup = new THREE.Group();
    finGroup.position.z = zPos;
    finGroup.rotation.z = angleOffset;
    for (let i = 0; i < 4; i++) {
      const holder = new THREE.Group();
      holder.rotation.z = (i * Math.PI) / 2;
      const fin = new THREE.Mesh(geo, mat);
      fin.position.x = mountRadius;
      holder.add(fin);
      finGroup.add(holder);
    }
    parent.add(finGroup);
  }

  /**
   * Builds a smooth axisymmetric body/nose/bomb silhouette revolved around the Z axis
   * (with local nose pointing toward -Z).
   */
  private getLatheZGeo(key: string, points: [number, number][], segments = 14): THREE.BufferGeometry {
    return this.getGeo(key, () => {
      const pts = points.map(([r, z]) => new THREE.Vector2(Math.max(0.002, r), z));
      const g = new THREE.LatheGeometry(pts, segments);
      // LatheGeometry revolves around +Y; rotateX(+PI/2) maps (x, y, z) -> (x, -z, +y),
      // so negative profile z stays at -Z (missile nose) and positive profile z stays at +Z (tail).
      g.rotateX(Math.PI / 2);
      g.computeVertexNormals();
      return g;
    });
  }

  private addExhaustPlume(
    parent: THREE.Group,
    nozzleZ: number,
    coreRadius: number,
    length: number
  ): THREE.Group {
    const plume = new THREE.Group();
    plume.position.z = nozzleZ;

    // ConeGeometry has base at y=-h/2 and apex at y=+h/2.
    // Translate +h/2 then rotateX(+PI/2) puts wide flame base at z=0 (nozzle) and sharp tip at z=+h (trailing aft).
    const inner = new THREE.Mesh(
      this.getGeo(`plm_i:${coreRadius.toFixed(2)}:${length.toFixed(2)}`, () => {
        const len = length * 0.68;
        const g = new THREE.ConeGeometry(coreRadius * 0.68, len, 8);
        g.translate(0, len * 0.5, 0);
        g.rotateX(Math.PI / 2);
        return g;
      }),
      this.projGlowMat
    );
    inner.renderOrder = 8;
    plume.add(inner);

    const outer = new THREE.Mesh(
      this.getGeo(`plm_o:${coreRadius.toFixed(2)}:${length.toFixed(2)}`, () => {
        const g = new THREE.ConeGeometry(coreRadius * 1.18, length, 10);
        g.translate(0, length * 0.5, 0);
        g.rotateX(Math.PI / 2);
        return g;
      }),
      this.projPlumeOuterMat
    );
    outer.renderOrder = 7;
    plume.add(outer);

    parent.add(plume);
    return plume;
  }

  private buildProjectileInstance(
    archetype: ProjectileArchetype,
    colorHex: string
  ): ProjectileInstance3D {
    const root = new THREE.Group();
    const bandMat = this.getProjMaterial(colorHex);
    let plume: THREE.Object3D | null = null;
    let basePlumeScale = 1.0;

    switch (archetype) {
      case 'bomb':
      case 'bomb_glide': {
        const isGlide = archetype === 'bomb_glide';
        // Smooth ogive bomb casing (total length ~3.3m, diameter ~0.78m)
        const casing = new THREE.Mesh(
          this.getLatheZGeo('bomb_casing_v2', [
            [0.01, -1.65],
            [0.18, -1.52],
            [0.34, -1.18],
            [0.42, -0.68],
            [0.43, 0.25],
            [0.36, 0.85],
            [0.24, 1.32],
            [0.15, 1.56],
          ], 14),
          this.projBodyTacticalMat
        );
        root.add(casing);

        // Optical / laser seeker dome in nose bezel
        const seeker = new THREE.Mesh(
          this.getGeo('bomb_seeker', () => new THREE.SphereGeometry(0.19, 10, 8)),
          this.projSeekerGlassMat
        );
        seeker.position.z = -1.58;
        root.add(seeker);

        // Team-colored nose & mid guidance bands
        const bandGeo = this.getGeo('bomb_band', () => {
          const g = new THREE.CylinderGeometry(0.435, 0.435, 0.22, 14);
          g.rotateX(Math.PI / 2);
          return g;
        });
        const bandF = new THREE.Mesh(bandGeo, bandMat);
        bandF.position.z = -0.58;
        root.add(bandF);
        const bandR = new THREE.Mesh(bandGeo, bandMat);
        bandR.position.z = 0.22;
        bandR.scale.setScalar(0.99);
        root.add(bandR);

        // Top suspension lugs
        const lugGeo = this.getGeo('bomb_lug', () => new THREE.BoxGeometry(0.08, 0.16, 0.22));
        for (const lz of [-0.35, 0.2]) {
          const lug = new THREE.Mesh(lugGeo, this.projMetalMat);
          lug.position.set(0, 0.48, lz);
          root.add(lug);
        }

        // Front seeker canards (Paveway / KAB style)
        const canardGeo = this.getSweptFinGeo('bomb_canard', 0.42, 0.14, 0.46, 0.26, 0.04);
        this.addCruciformFins(root, canardGeo, this.darkTailMat, 0.34, -0.98);

        if (isGlide) {
          // High-aspect swept glide wings (GBU-39 / LS-6 / JSOW)
          const glideWingGeo = this.getSweptFinGeo('bomb_glide_wing', 0.62, 0.24, 1.55, 0.72, 0.05);
          const wingGroup = new THREE.Group();
          wingGroup.position.set(0, 0.28, -0.15);
          const wR = new THREE.Mesh(glideWingGeo, this.projBodyLightMat);
          wingGroup.add(wR);
          const wL = new THREE.Mesh(glideWingGeo, this.projBodyLightMat);
          wL.rotation.z = Math.PI;
          wingGroup.add(wL);
          root.add(wingGroup);

          const tailGeo = this.getSweptFinGeo('bomb_glide_tail', 0.48, 0.2, 0.62, 0.26, 0.04);
          this.addCruciformFins(root, tailGeo, this.darkTailMat, 0.18, 1.15);
        } else {
          // Cruciform tail fins + iconic circular tail shroud ring
          const tailGeo = this.getSweptFinGeo('bomb_tail_fin', 0.78, 0.44, 0.68, 0.24, 0.045);
          this.addCruciformFins(root, tailGeo, this.darkTailMat, 0.2, 0.92);

          const shroud = new THREE.Mesh(
            this.getLatheZGeo('bomb_shroud_solid', [
              [0.80, -0.22],
              [0.86, -0.22],
              [0.86, 0.22],
              [0.80, 0.22],
              [0.80, -0.22],
            ], 18),
            this.projBodyTacticalMat
          );
          shroud.position.z = 1.38;
          root.add(shroud);
        }
        break;
      }

      case 'aam_ir': {
        // Slender IR dogfight missile (AIM-9 / R-73 / R-60 / Magic 2 / PL-5)
        const body = new THREE.Mesh(
          this.getLatheZGeo('aam_ir_body', [
            [0.08, -1.62],
            [0.14, -1.48],
            [0.145, 1.38],
            [0.125, 1.62],
          ], 12),
          this.projBodyLightMat
        );
        root.add(body);

        // Dark anodized guidance section + glossy IR seeker dome
        const collar = new THREE.Mesh(
          this.getGeo('aam_ir_collar', () => {
            const g = new THREE.CylinderGeometry(0.148, 0.148, 0.34, 12);
            g.rotateX(Math.PI / 2);
            return g;
          }),
          this.darkTailMat
        );
        collar.position.z = -1.42;
        root.add(collar);

        const dome = new THREE.Mesh(
          this.getGeo('aam_ir_dome', () => new THREE.SphereGeometry(0.132, 10, 8)),
          this.projSeekerGlassMat
        );
        dome.position.z = -1.6;
        root.add(dome);

        // Team-colored warhead & motor bands
        const bandGeo = this.getGeo('aam_ir_band', () => {
          const g = new THREE.CylinderGeometry(0.152, 0.152, 0.22, 12);
          g.rotateX(Math.PI / 2);
          return g;
        });
        const b1 = new THREE.Mesh(bandGeo, bandMat);
        b1.position.z = -0.82;
        root.add(b1);
        const b2 = new THREE.Mesh(bandGeo, bandMat);
        b2.position.z = 0.26;
        root.add(b2);

        // Forward cruciform swept canards + wide rear delta stabilizers
        const canardGeo = this.getSweptFinGeo('aam_ir_canard', 0.42, 0.1, 0.44, 0.28, 0.032);
        this.addCruciformFins(root, canardGeo, this.darkTailMat, 0.13, -1.25);
        const tailGeo = this.getSweptFinGeo('aam_ir_tail', 0.68, 0.16, 0.64, 0.46, 0.036);
        this.addCruciformFins(root, tailGeo, this.darkTailMat, 0.13, 0.94);

        const nozzle = new THREE.Mesh(
          this.getGeo('aam_ir_noz', () => {
            const g = new THREE.CylinderGeometry(0.1, 0.13, 0.22, 10);
            g.rotateX(Math.PI / 2);
            return g;
          }),
          this.projMetalMat
        );
        nozzle.position.z = 1.66;
        root.add(nozzle);

        plume = this.addExhaustPlume(root, 1.72, 0.18, 2.2);
        basePlumeScale = 1.0;
        break;
      }

      case 'agm': {
        // Heavy tactical air-to-ground missile (AGM-65 / Kh-29 / Kh-25 / AGM-88 / Hellfire)
        const body = new THREE.Mesh(
          this.getLatheZGeo('agm_body', [
            [0.02, -1.85],
            [0.16, -1.68],
            [0.24, -1.18],
            [0.25, 1.28],
            [0.2, 1.62],
          ], 14),
          this.projBodyTacticalMat
        );
        root.add(body);

        const dome = new THREE.Mesh(
          this.getGeo('agm_seeker', () => new THREE.SphereGeometry(0.175, 10, 8)),
          this.projSeekerGlassMat
        );
        dome.position.z = -1.72;
        root.add(dome);

        const bandGeo = this.getGeo('agm_band', () => {
          const g = new THREE.CylinderGeometry(0.258, 0.258, 0.24, 14);
          g.rotateX(Math.PI / 2);
          return g;
        });
        const b1 = new THREE.Mesh(bandGeo, bandMat);
        b1.position.z = -0.82;
        root.add(b1);
        const b2 = new THREE.Mesh(bandGeo, bandMat);
        b2.position.z = 0.54;
        root.add(b2);

        // Long mid-body delta wings + rear control fins
        const wingGeo = this.getSweptFinGeo('agm_wing', 1.62, 0.34, 0.72, 1.22, 0.045);
        this.addCruciformFins(root, wingGeo, this.projBodyLightMat, 0.22, -0.58);
        const tailGeo = this.getSweptFinGeo('agm_tail', 0.44, 0.22, 0.62, 0.16, 0.042);
        this.addCruciformFins(root, tailGeo, this.darkTailMat, 0.2, 1.12);

        const nozzle = new THREE.Mesh(
          this.getGeo('agm_noz', () => {
            const g = new THREE.CylinderGeometry(0.16, 0.21, 0.24, 12);
            g.rotateX(Math.PI / 2);
            return g;
          }),
          this.projMetalMat
        );
        nozzle.position.z = 1.68;
        root.add(nozzle);

        plume = this.addExhaustPlume(root, 1.76, 0.24, 2.4);
        basePlumeScale = 1.0;
        break;
      }

      case 'atgm': {
        // Sleek tube-launched ATGM (9M120 / 9M133 Kornet / HJ-9 / 9M119 / Spike)
        const body = new THREE.Mesh(
          this.getLatheZGeo('atgm_body', [
            [0.015, -1.65],
            [0.08, -1.48],
            [0.145, -1.12],
            [0.15, 1.32],
            [0.12, 1.54],
          ], 12),
          this.projBodyTacticalMat
        );
        root.add(body);

        // Stand-off tandem probe tip
        const probe = new THREE.Mesh(
          this.getGeo('atgm_probe', () => {
            const g = new THREE.CylinderGeometry(0.025, 0.045, 0.46, 8);
            g.rotateX(Math.PI / 2);
            return g;
          }),
          this.projMetalMat
        );
        probe.position.z = -1.78;
        root.add(probe);

        const bandGeo = this.getGeo('atgm_band', () => {
          const g = new THREE.CylinderGeometry(0.156, 0.156, 0.24, 12);
          g.rotateX(Math.PI / 2);
          return g;
        });
        const b1 = new THREE.Mesh(bandGeo, bandMat);
        b1.position.z = -0.65;
        root.add(b1);

        const canardGeo = this.getSweptFinGeo('atgm_canard', 0.26, 0.1, 0.34, 0.14, 0.032);
        this.addCruciformFins(root, canardGeo, this.projBodyLightMat, 0.13, -1.05);
        const tailGeo = this.getSweptFinGeo('atgm_tail', 0.46, 0.18, 0.48, 0.22, 0.036);
        this.addCruciformFins(root, tailGeo, this.darkTailMat, 0.13, 0.98);

        plume = this.addExhaustPlume(root, 1.55, 0.15, 1.65);
        basePlumeScale = 0.92;
        break;
      }

      case 'sam': {
        // Two-stage high-speed SAM (57E6 / 95Ya6 / VT-1 / MIM-146 / 9M331 / FK-2000)
        const sustainer = new THREE.Mesh(
          this.getLatheZGeo('sam_sustainer', [
            [0.015, -2.15],
            [0.12, -1.72],
            [0.16, -1.18],
            [0.165, 0.72],
            [0.24, 0.88],
            [0.245, 1.98],
            [0.20, 2.15],
          ], 14),
          this.projBodyLightMat
        );
        root.add(sustainer);

        const nose = new THREE.Mesh(
          this.getLatheZGeo('sam_nose', [
            [0.01, -2.22],
            [0.08, -1.96],
            [0.158, -1.24],
          ], 12),
          this.darkTailMat
        );
        root.add(nose);

        const band1 = new THREE.Mesh(
          this.getGeo('sam_band1', () => {
            const g = new THREE.CylinderGeometry(0.17, 0.17, 0.24, 12);
            g.rotateX(Math.PI / 2);
            return g;
          }),
          bandMat
        );
        band1.position.z = -0.58;
        root.add(band1);

        const band2 = new THREE.Mesh(
          this.getGeo('sam_band2', () => {
            const g = new THREE.CylinderGeometry(0.252, 0.252, 0.28, 12);
            g.rotateX(Math.PI / 2);
            return g;
          }),
          bandMat
        );
        band2.position.z = 1.24;
        root.add(band2);

        const foreFins = this.getSweptFinGeo('sam_fore', 0.48, 0.12, 0.48, 0.34, 0.036);
        this.addCruciformFins(root, foreFins, this.darkTailMat, 0.15, -0.95);
        const midFins = this.getSweptFinGeo('sam_mid', 0.56, 0.16, 0.56, 0.34, 0.038);
        this.addCruciformFins(root, midFins, this.darkTailMat, 0.16, 0.12);
        const tailFins = this.getSweptFinGeo('sam_tail', 0.68, 0.2, 0.78, 0.42, 0.044);
        this.addCruciformFins(root, tailFins, this.darkTailMat, 0.22, 1.38);

        const nozzle = new THREE.Mesh(
          this.getGeo('sam_noz', () => {
            const g = new THREE.CylinderGeometry(0.15, 0.2, 0.24, 12);
            g.rotateX(Math.PI / 2);
            return g;
          }),
          this.projMetalMat
        );
        nozzle.position.z = 2.2;
        root.add(nozzle);

        plume = this.addExhaustPlume(root, 2.26, 0.26, 3.1);
        basePlumeScale = 1.1;
        break;
      }

      case 'aam_bvr':
      default: {
        // Medium/long-range radar BVR missile (AIM-7 / AMRAAM / R-27 / R-24 / R-77 / AIM-54)
        const fuselage = new THREE.Mesh(
          this.getLatheZGeo('bvr_body', [
            [0.18, -1.2],
            [0.185, 1.72],
            [0.145, 1.98],
          ], 14),
          this.projBodyLightMat
        );
        root.add(fuselage);

        // Smooth pointed ogive radome nosecone
        const radome = new THREE.Mesh(
          this.getLatheZGeo('bvr_radome', [
            [0.01, -2.18],
            [0.07, -1.98],
            [0.14, -1.62],
            [0.182, -1.2],
          ], 14),
          this.projRadomeMat
        );
        root.add(radome);

        // Team-colored identification bands
        const bandGeo = this.getGeo('bvr_band', () => {
          const g = new THREE.CylinderGeometry(0.192, 0.192, 0.24, 14);
          g.rotateX(Math.PI / 2);
          return g;
        });
        const b1 = new THREE.Mesh(bandGeo, bandMat);
        b1.position.z = -0.82;
        root.add(b1);
        const b2 = new THREE.Mesh(bandGeo, bandMat);
        b2.position.z = 0.72;
        root.add(b2);

        // Classic BVR cruciform mid-body steering wings + rear stabilizer fins
        const midWingGeo = this.getSweptFinGeo('bvr_mid_wing', 0.86, 0.22, 0.76, 0.56, 0.04);
        this.addCruciformFins(root, midWingGeo, this.darkTailMat, 0.17, -0.35);
        const tailFinGeo = this.getSweptFinGeo('bvr_tail_fin', 0.62, 0.18, 0.64, 0.36, 0.04);
        this.addCruciformFins(root, tailFinGeo, this.darkTailMat, 0.16, 1.24);

        const nozzle = new THREE.Mesh(
          this.getGeo('bvr_noz', () => {
            const g = new THREE.CylinderGeometry(0.125, 0.16, 0.22, 12);
            g.rotateX(Math.PI / 2);
            return g;
          }),
          this.projMetalMat
        );
        nozzle.position.z = 2.02;
        root.add(nozzle);

        plume = this.addExhaustPlume(root, 2.08, 0.22, 2.8);
        basePlumeScale = 1.05;
        break;
      }
    }

    return { root, archetype, colorHex, material: bandMat, plume, basePlumeScale };
  }

  public beginFrame(): void {
    this.usedVehicleKeys.clear();
    this.usedProjKeys.clear();
  }

  public upsertVehicle(params: {
    key: string;
    vc: VehicleClass;
    vehicleId?: string;
    colorHex: string;
    alive: boolean;
    isTarget: boolean;
    x3: number;
    y3: number;
    z3: number;
    hullYaw: number | null;
    lookYaw: number | null;
    pitchRad?: number;
    bankRad?: number;
    hasRealAttitude?: boolean;
    hideRing?: boolean;
    terrainNormal?: THREE.Vector3 | null;
    camDistance: number;
    pixelToWorldFactor: number;
    timeSec: number;
  }): number {
    const {
      key,
      vc,
      vehicleId,
      colorHex,
      alive,
      isTarget,
      x3,
      y3,
      z3,
      hullYaw,
      lookYaw,
      camDistance,
      pixelToWorldFactor,
      timeSec,
    } = params;

    const cleanVid = (vehicleId || '').trim().toLowerCase();
    const realTmpl = this.useRealModels && cleanVid ? this.requestRealModel(cleanVid) : null;
    const wantReal = realTmpl !== null;

    let inst = this.vehiclePool.get(key);
    if (
      !inst ||
      inst.vc !== vc ||
      inst.alive !== alive ||
      inst.colorHex !== colorHex ||
      inst.isTarget !== isTarget ||
      inst.quality !== this.quality ||
      inst.usesRealModel !== wantReal ||
      (wantReal && inst.vehicleId !== cleanVid)
    ) {
      if (inst) {
        this.vehicleGroup.remove(inst.root);
      }
      inst =
        wantReal && realTmpl
          ? this.buildRealVehicleInstance(realTmpl, vc, cleanVid, colorHex, alive, isTarget)
          : this.buildVehicleInstance(vc, colorHex, alive, isTarget);
      this.vehiclePool.set(key, inst);
      this.vehicleGroup.add(inst.root);
    }

    this.usedVehicleKeys.add(key);
    inst.root.visible = true;
    inst.root.position.set(x3, y3, z3);

    // Align ground vehicles smoothly with terrain slope normal ONLY when real server
    // pitch/roll angles are unavailable (legacy replays); when hasRealAttitude is true,
    // exact server Euler angles already encode slopes, jumps, and full 180-deg flips!
    if (!params.hasRealAttitude && !isAirVehicleClass(vc) && vc !== 'ship' && params.terrainNormal) {
      this.scratchNormal.copy(params.terrainNormal).normalize();
      this.scratchQuatSlope.setFromUnitVectors(this.scratchUp, this.scratchNormal);
      inst.root.quaternion.copy(this.scratchQuatSlope);
    } else {
      inst.root.quaternion.identity();
    }

    // True 1:1 world meters scale (default) — vehicles never shrink/grow when zooming in!
    // When realScale is toggled off, falls back to tactical screen-size scaling (min 1.0x).
    let scale = 1.0;
    if (!this.realScale) {
      const worldPerPx = Math.max(0.05, camDistance * pixelToWorldFactor);
      const targetPx = getTargetScreenPx(vc, isTarget, !alive);
      const baseLen = wantReal && realTmpl ? realTmpl.baseLength : getBaseLengthForClass(vc);
      const maxScale = isAirVehicleClass(vc) ? 18 : vc === 'ship' ? 14 : 12;
      scale = clamp((targetPx * worldPerPx) / baseLen, 1.0, maxScale);
    }
    inst.root.scale.setScalar(scale);

    // Intrinsic YXZ hull rotation:
    //   Y = -hullYaw (0 = North = Three -Z, +pi/2 = East = Three +X)
    //   X = +pitchRad (+ = nose up)
    //   Z = -bankRad (+ = right side/wing down, +-pi = upside down on roof)
    const effectiveHullYaw = hullYaw ?? lookYaw ?? 0;
    inst.hull.rotation.order = 'YXZ';
    inst.hull.rotation.set(
      params.pitchRad ?? 0,
      -effectiveHullYaw,
      -(params.bankRad ?? 0)
    );

    if (inst.turret && alive) {
      if (lookYaw != null && Number.isFinite(lookYaw)) {
        inst.turret.rotation.y = -(lookYaw - effectiveHullYaw);
      } else {
        inst.turret.rotation.y = 0;
      }
    }

    if (inst.rotor && alive) {
      inst.rotor.rotation.y = (timeSec * 14.0) % (Math.PI * 2);
    }
    if (inst.tailRotor && alive) {
      inst.tailRotor.rotation.x = (timeSec * 22.0) % (Math.PI * 2);
    }
    if (inst.radar && alive) {
      inst.radar.rotation.y = (timeSec * 2.8) % (Math.PI * 2);
    }
    if (inst.baseRing) {
      inst.baseRing.visible = !params.hideRing && (inst.usesRealModel ? alive : isTarget && alive);
    }

    // Animate rising wreck smoke puffs gently
    if (inst.smokePuffs.length > 0) {
      const seed = (x3 * 0.017 + z3 * 0.013) % 1;
      for (let i = 0; i < inst.smokePuffs.length; i++) {
        const phase = (timeSec * 0.35 + seed + i / inst.smokePuffs.length) % 1;
        const puff = inst.smokePuffs[i];
        puff.position.set(
          Math.sin(phase * Math.PI * 2 + i) * 0.65 * phase,
          2.0 + phase * 6.8,
          Math.cos(phase * Math.PI * 1.7 + i) * 0.65 * phase
        );
        const s = 0.7 + phase * 1.9;
        puff.scale.set(s, s * 0.85, s);
      }
    }

    const baseHeight =
      wantReal && realTmpl
        ? realTmpl.baseHeight
        : isAirVehicleClass(vc)
          ? 3.2
          : vc === 'ship'
            ? 5.8
            : vc === 'heavy_tank'
              ? 3.5
              : 3.0;
    return baseHeight * scale;
  }

  public upsertProjectile(params: {
    key: string;
    kind: string;
    weapon?: string;
    colorHex: string;
    x3: number;
    y3: number;
    z3: number;
    dirX3: number;
    dirY3: number;
    dirZ3: number;
    camDistance: number;
    pixelToWorldFactor: number;
    timeSec?: number;
  }): void {
    const {
      key,
      kind,
      weapon,
      colorHex,
      x3,
      y3,
      z3,
      dirX3,
      dirY3,
      dirZ3,
      camDistance,
      pixelToWorldFactor,
      timeSec = 0,
    } = params;

    const archetype = classifyProjectileArchetype(kind, weapon);
    let inst = this.projPool.get(key);
    if (!inst || inst.archetype !== archetype || inst.colorHex !== colorHex) {
      if (inst) {
        this.projectileGroup.remove(inst.root);
      }
      inst = this.buildProjectileInstance(archetype, colorHex);
      this.projPool.set(key, inst);
      this.projectileGroup.add(inst.root);
    }

    this.usedProjKeys.add(key);
    inst.root.visible = true;
    inst.root.position.set(x3, y3, z3);

    const dLen = Math.hypot(dirX3, dirY3, dirZ3);
    if (dLen > 1e-4) {
      this.scratchTarget.set(x3 - dirX3, y3 - dirY3, z3 - dirZ3);
      inst.root.lookAt(this.scratchTarget);
    }

    if (inst.plume) {
      const flicker = 0.85 + 0.25 * Math.sin(timeSec * 38.0 + x3 * 0.13 + z3 * 0.17);
      const radial = 0.92 + 0.12 * Math.cos(timeSec * 46.0 + y3 * 0.21);
      inst.plume.scale.set(radial, radial, inst.basePlumeScale * flicker);
    }

    const worldPerPx = Math.max(0.05, camDistance * pixelToWorldFactor);
    const scale = this.realScale
      ? clamp((11 * worldPerPx) / 3.6, 1.0, 10)
      : clamp((16 * worldPerPx) / 3.6, 1.0, 20);
    inst.root.scale.setScalar(scale);
  }

  public endFrame(): void {
    for (const [k, inst] of this.vehiclePool) {
      if (!this.usedVehicleKeys.has(k)) {
        inst.root.visible = false;
      }
    }
    for (const [k, inst] of this.projPool) {
      if (!this.usedProjKeys.has(k)) {
        inst.root.visible = false;
      }
    }
  }

  public dispose(): void {
    for (const g of this.geometries.values()) {
      g.dispose();
    }
    this.geometries.clear();

    for (const set of this.materialSets.values()) {
      set.armor.dispose();
      set.armorDark.dispose();
      set.barrel.dispose();
      set.track.dispose();
      set.glass.dispose();
      set.glow.dispose();
      set.ring.dispose();
      set.smoke.dispose();
    }
    this.materialSets.clear();

    for (const m of this.projMaterials.values()) {
      m.dispose();
    }
    this.projMaterials.clear();

    this.shadowTex.dispose();
    this.contactShadowMat.dispose();
    this.navRedMat.dispose();
    this.navGreenMat.dispose();
    this.projGlowMat.dispose();
    this.projPlumeOuterMat.dispose();
    this.projBodyLightMat.dispose();
    this.projBodyTacticalMat.dispose();
    this.projSeekerGlassMat.dispose();
    this.projRadomeMat.dispose();
    this.projMetalMat.dispose();
    this.darkTailMat.dispose();
    this.emberMat.dispose();
    this.vehiclePool.clear();
    this.projPool.clear();
    this.vehicleGroup.clear();
    this.projectileGroup.clear();
  }
}
