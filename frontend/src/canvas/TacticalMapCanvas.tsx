import React, { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import {
  buildLevelScene3D,
  getExporterStatus,
  getLevelScene3DMeta,
  getLevelScene3DWTSC,
  getMapHeightmap,
} from '../api/client';
import type {
  AppMode,
  BattleRecord,
  Camera3DMode,
  ExporterStatus,
  GameScene3DData,
  GameScene3DMeta,
  MapHeightmapResponse,
  MapMetaResponse,
  OverlayFilters,
  OverlayResponse,
  Quality3D,
  RulerPoint,
  RulerState,
  SingleBattleFilters,
  ViewMode,
} from '../types/api';
import {
  clamp,
  extractServerSessionId,
  formatBattleTypeLong,
  formatDate,
  formatMapLabel,
  formatMapNameShort,
  formatMissionMode,
  formatTime,
  formatVehicleName,
} from '../utils/format';
import {
  CameraState,
  computeViewportRect,
  resolveCanvasBounds,
  screenToWorld,
  worldToScreen,
} from './projection';
import {
  HeatmapCanvasCache,
  HoverTarget,
  findHoverTarget,
  renderTacticalMap,
} from './renderer';
import { type ModelLoadProgress, TacticalScene3D, type TerrainInfo } from './scene3d';

export interface TacticalMapHandle {
  resetView: () => void;
  setTime: (t: number) => void;
  getTime: () => number;
  zoomBy: (factor: number) => void;
  toggleRuler: () => void;
  clearRuler: () => void;
}

interface TacticalMapCanvasProps {
  mode: AppMode;
  viewMode: ViewMode;
  onViewModeChange: (viewMode: ViewMode) => void;
  battle: BattleRecord | null;
  overlay: OverlayResponse | null;
  singleFilters: SingleBattleFilters;
  overlayFilters: OverlayFilters;
  tankMapImage: HTMLImageElement | null;
  airMapImage: HTMLImageElement | null;
  mapMeta: MapMetaResponse | null;
  isPlaying: boolean;
  playbackSpeed: number;
  initialTime: number;
  onFrameTime: (t: number) => void;
  onPlaybackEnded: () => void;
  onJumpToTime: (t: number) => void;
  onDownloadServerReplay?: (sessionId: string) => void;
  downloadingServerId?: string | null;
  loading?: boolean;
}

const MIN_ZOOM = 0.012;
const MAX_ZOOM = 24;
const EMPTY_MODEL_PROGRESS: ModelLoadProgress = {
  total: 0,
  loaded: 0,
  missing: 0,
  pending: 0,
  activeIds: [],
};

export const TacticalMapCanvas = React.forwardRef<TacticalMapHandle, TacticalMapCanvasProps>(
  function TacticalMapCanvas(props, ref) {
    const {
      mode,
      viewMode,
      onViewModeChange,
      battle,
      overlay,
      singleFilters,
      overlayFilters,
      tankMapImage,
      airMapImage,
      mapMeta,
      isPlaying,
      playbackSpeed,
      initialTime,
      onDownloadServerReplay,
      downloadingServerId,
      loading,
    } = props;

    const containerRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const webglCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const scene3dRef = useRef<TacticalScene3D | null>(null);

    const [altScale, setAltScale] = useState<number>(1);
    const [terrain3d, setTerrain3d] = useState<boolean>(true);
    const [models3d, setModels3d] = useState<boolean>(true);
    const [realScale, setRealScale] = useState<boolean>(() => {
      try {
        const saved = localStorage.getItem('wt_tactical_3d_real_scale');
        return saved === null ? true : saved === '1';
      } catch {
        return true;
      }
    });
    const [cameraMode, setCameraMode] = useState<Camera3DMode>('orbit');
    const [followPlayerUid, setFollowPlayerUid] = useState<string>('');
    const [useGameScene, setUseGameScene] = useState<boolean>(() => {
      try {
        const saved = localStorage.getItem('wt_tactical_3d_game_scene');
        return saved === null ? true : saved === '1';
      } catch {
        return true;
      }
    });
    const [useRealModels, setUseRealModels] = useState<boolean>(() => {
      try {
        const saved = localStorage.getItem('wt_tactical_3d_real_models');
        return saved === null ? true : saved === '1';
      } catch {
        return true;
      }
    });
    const [exporterStatus, setExporterStatus] = useState<ExporterStatus | null>(null);
    const [heightmapBusy, setHeightmapBusy] = useState<boolean>(false);
    const [sceneBuildBusy, setSceneBuildBusy] = useState<boolean>(false);
    const [sceneBuildStage, setSceneBuildStage] = useState<
      null | 'checking' | 'exporting' | 'downloading' | 'heightmap'
    >(null);
    const [sceneRetryNonce, setSceneRetryNonce] = useState<number>(0);
    const [sceneMeta, setSceneMeta] = useState<GameScene3DMeta | null>(null);
    const [sceneError, setSceneError] = useState<string | null>(null);
    const [modelLoadProgress, setModelLoadProgress] =
      useState<ModelLoadProgress>(EMPTY_MODEL_PROGRESS);
    const [quality3d, setQuality3d] = useState<Quality3D>(() => {
      try {
        const saved = localStorage.getItem('wt_tactical_3d_quality');
        if (saved === 'low' || saved === 'medium' || saved === 'high') return saved;
      } catch {
        // ignore storage errors
      }
      return 'high';
    });
    const [terrainInfo, setTerrainInfo] = useState<TerrainInfo>({
      hasRelief: false,
      reliefSpan: 0,
      sampleCount: 0,
      sourceKind: 'flat',
      rawSource: '',
    });
    const [webglError, setWebglError] = useState<string | null>(null);
    const [focusHint, setFocusHint] = useState<'tank' | 'air'>('tank');
    const [rulerActive, setRulerActive] = useState<boolean>(false);
    const lastFocusRef = useRef<'tank' | 'air'>('tank');
    const rulerRef = useRef<RulerState>({
      active: false,
      p1: null,
      p2: null,
      locked: false,
    });
    const altScaleRef = useRef<number>(altScale);
    altScaleRef.current = altScale;
    const terrain3dRef = useRef<boolean>(terrain3d);
    terrain3dRef.current = terrain3d;
    const models3dRef = useRef<boolean>(models3d);
    models3dRef.current = models3d;
    const realScaleRef = useRef<boolean>(realScale);
    realScaleRef.current = realScale;
    const cameraModeRef = useRef<Camera3DMode>(cameraMode);
    cameraModeRef.current = cameraMode;
    const followPlayerUidRef = useRef<string>(followPlayerUid);
    followPlayerUidRef.current = followPlayerUid;
    const keysPressedRef = useRef<Set<string>>(new Set());
    const quality3dRef = useRef<Quality3D>(quality3d);
    quality3dRef.current = quality3d;
    const mapHeightmapRef = useRef<MapHeightmapResponse | null>(null);
    const heightmapCacheRef = useRef<Map<string, MapHeightmapResponse | null>>(new Map());
    const gameSceneRef = useRef<GameScene3DData | null>(null);
    const gameSceneCacheRef = useRef<Map<string, GameScene3DData | null>>(new Map());
    const useGameSceneRef = useRef<boolean>(useGameScene);
    useGameSceneRef.current = useGameScene;
    const useRealModelsRef = useRef<boolean>(useRealModels);
    useRealModelsRef.current = useRealModels;
    const exporterAvailableRef = useRef<boolean>(false);
    exporterAvailableRef.current = Boolean(exporterStatus?.available);
    const lastTerrainSigRef = useRef<string>('');

    // Mutable refs read inside rAF — zero React re-renders on hot path!
    const propsRef = useRef(props);
    propsRef.current = props;

    const cameraRef = useRef<CameraState>({ zoom: 1, panX: 0, panY: 0 });
    const currentTimeRef = useRef<number>(initialTime);
    const cursorRef = useRef<{ x: number; y: number } | null>(null);
    const dragRef = useRef<{
      active: boolean;
      button: number;
      moved: boolean;
      startX: number;
      startY: number;
      startPanX: number;
      startPanY: number;
    }>({
      active: false,
      button: 0,
      moved: false,
      startX: 0,
      startY: 0,
      startPanX: 0,
      startPanY: 0,
    });
    const drag3dRef = useRef<{
      active: boolean;
      mode: 'orbit' | 'pan';
      button: number;
      moved: boolean;
      startX: number;
      startY: number;
      lastX: number;
      lastY: number;
    }>({
      active: false,
      mode: 'orbit',
      button: 0,
      moved: false,
      startX: 0,
      startY: 0,
      lastX: 0,
      lastY: 0,
    });
    const dirtyRef = useRef<boolean>(true);
    const sizeRef = useRef<{ w: number; h: number; dpr: number }>({ w: 800, h: 600, dpr: 1 });
    const lastHitTargetsRef = useRef<HoverTarget[]>([]);
    const heatmapCacheRef = useRef<HeatmapCanvasCache>({
      heatmapRef: null,
      layer: null,
      canvas: null,
    });
    const lastFrameTsRef = useRef<number>(0);

    const markDirty = () => {
      dirtyRef.current = true;
    };

    const handleModelProgress = useCallback((next: ModelLoadProgress) => {
      setModelLoadProgress((prev) => {
        if (
          prev.total === next.total &&
          prev.loaded === next.loaded &&
          prev.missing === next.missing &&
          prev.pending === next.pending &&
          prev.activeIds.length === next.activeIds.length &&
          prev.activeIds.every((id, idx) => id === next.activeIds[idx])
        ) {
          return prev;
        }
        return next;
      });
    }, []);

    const getBoundsBundle = () => {
      const p = propsRef.current;
      return resolveCanvasBounds({
        mode: p.mode,
        mapScale: 'tank',
        battle: p.battle,
        overlay: p.overlay,
        mapMeta: p.mapMeta,
      });
    };

    const getFocusBounds = () => {
      const { tankBounds, airBounds } = getBoundsBundle();
      return lastFocusRef.current === 'air' ? airBounds : tankBounds;
    };

    const focusCamera = (target: 'tank' | 'air') => {
      lastFocusRef.current = target;
      setFocusHint(target);
      const { tankBounds, airBounds } = getBoundsBundle();

      if (propsRef.current.viewMode === '3d') {
        if (cameraModeRef.current !== 'orbit') {
          scene3dRef.current?.resetCamera(target === 'air' ? airBounds : tankBounds);
        } else {
          scene3dRef.current?.focusOnBounds(target === 'air' ? airBounds : tankBounds, 'iso');
        }
      } else if (target === 'tank') {
        cameraRef.current = { zoom: 1, panX: 0, panY: 0 };
      } else {
        const { w, h } = sizeRef.current;
        const vp0 = computeViewportRect(w, h, tankBounds, { zoom: 1, panX: 0, panY: 0 });
        const tankSpanX = Math.max(1, tankBounds.map_max[0] - tankBounds.map_min[0]);
        const tankSpanZ = Math.max(1, tankBounds.map_max[1] - tankBounds.map_min[1]);
        const airSpanX = Math.max(1, airBounds.map_max[0] - airBounds.map_min[0]);
        const airSpanZ = Math.max(1, airBounds.map_max[1] - airBounds.map_min[1]);
        const zoomX = Math.max(80, w - 72) / (vp0.baseWidth * (airSpanX / tankSpanX));
        const zoomZ = Math.max(80, h - 72) / (vp0.baseHeight * (airSpanZ / tankSpanZ));
        const nextZoom = clamp(Math.min(zoomX, zoomZ), MIN_ZOOM, MAX_ZOOM);
        const vpZ = computeViewportRect(w, h, tankBounds, { zoom: nextZoom, panX: 0, panY: 0 });
        const airCx = (airBounds.map_min[0] + airBounds.map_max[0]) * 0.5;
        const airCz = (airBounds.map_min[1] + airBounds.map_max[1]) * 0.5;
        const [sx, sy] = worldToScreen(airCx, airCz, tankBounds, vpZ);
        cameraRef.current = { zoom: nextZoom, panX: w * 0.5 - sx, panY: h * 0.5 - sy };
      }
      markDirty();
    };

    const setRulerEnabled = (enabled: boolean) => {
      if (enabled) {
        rulerRef.current.active = true;
        setRulerActive(true);
      } else {
        rulerRef.current.active = false;
        rulerRef.current.p1 = null;
        rulerRef.current.p2 = null;
        rulerRef.current.locked = false;
        setRulerActive(false);
      }
      markDirty();
    };

    const toggleRuler = () => {
      setRulerEnabled(!rulerRef.current.active);
    };

    const clearRuler = () => {
      if (rulerRef.current.p1 || rulerRef.current.p2) {
        rulerRef.current.p1 = null;
        rulerRef.current.p2 = null;
        rulerRef.current.locked = false;
        markDirty();
      } else if (rulerRef.current.active) {
        setRulerEnabled(false);
      }
    };

    const pickRulerPoint = (sx: number, sy: number): RulerPoint | null => {
      const hit = findHoverTarget(sx, sy, lastHitTargetsRef.current);
      if (hit && hit.worldX != null && hit.worldZ != null) {
        return {
          x: hit.worldX,
          y: hit.worldY ?? 0,
          z: hit.worldZ,
          label: hit.title,
        };
      }
      if (propsRef.current.viewMode === '3d') {
        return scene3dRef.current?.raycastGroundWorld(sx, sy) ?? null;
      }
      const { w, h } = sizeRef.current;
      const { tankBounds } = getBoundsBundle();
      const vp = computeViewportRect(w, h, tankBounds, cameraRef.current);
      const [wx, wz] = screenToWorld(sx, sy, tankBounds, vp);
      return { x: wx, y: 0, z: wz };
    };

    const zoomAtPoint = (factor: number, sx: number, sy: number) => {
      const cam = cameraRef.current;
      const nextZoom = clamp(cam.zoom * factor, MIN_ZOOM, MAX_ZOOM);
      if (Math.abs(nextZoom - cam.zoom) < 0.0001) return;

      const { w, h } = sizeRef.current;
      const { activeBounds } = getBoundsBundle();

      const vpBefore = computeViewportRect(w, h, activeBounds, cam);
      const u = (sx - vpBefore.mapLeft) / Math.max(1, vpBefore.mapWidth);
      const v = (sy - vpBefore.mapTop) / Math.max(1, vpBefore.mapHeight);

      const newDrawW = vpBefore.baseWidth * nextZoom;
      const newDrawH = vpBefore.baseHeight * nextZoom;
      const newMapLeft = sx - u * newDrawW;
      const newMapTop = sy - v * newDrawH;

      cam.zoom = nextZoom;
      cam.panX = newMapLeft - (w - newDrawW) / 2;
      cam.panY = newMapTop - (h - newDrawH) / 2;
      markDirty();
    };

    useImperativeHandle(
      ref,
      () => ({
        resetView() {
          focusCamera(lastFocusRef.current);
        },
        setTime(t: number) {
          currentTimeRef.current = Math.max(0, t);
          markDirty();
        },
        getTime() {
          return currentTimeRef.current;
        },
        zoomBy(factor: number) {
          if (propsRef.current.viewMode === '3d') {
            scene3dRef.current?.zoomBy(factor, getFocusBounds());
            markDirty();
          } else {
            const { w, h } = sizeRef.current;
            zoomAtPoint(factor, w / 2, h / 2);
          }
        },
        toggleRuler() {
          toggleRuler();
        },
        clearRuler() {
          clearRuler();
        },
      }),
      []
    );

    // Sync time when battle or initialTime changes
    useEffect(() => {
      currentTimeRef.current = initialTime;
      markDirty();
    }, [battle?.session_id, overlay?.level_id, initialTime]);

    // Initialize and dispose WebGL 3D scene strictly when viewMode === '3d'
    useEffect(() => {
      if (viewMode !== '3d') {
        if (scene3dRef.current) {
          scene3dRef.current.dispose();
          scene3dRef.current = null;
        }
        setWebglError(null);
        markDirty();
        return;
      }

      const webglCanvas = webglCanvasRef.current;
      const overlayCanvas = overlayCanvasRef.current;
      if (!webglCanvas || !overlayCanvas) return;

      let scene: TacticalScene3D | null = null;
      try {
        setWebglError(null);
        scene = new TacticalScene3D(webglCanvas, overlayCanvas);
        scene3dRef.current = scene;

        const container = containerRef.current;
        const rect = container?.getBoundingClientRect();
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = rect ? Math.max(1, Math.floor(rect.width)) : sizeRef.current.w;
        const h = rect ? Math.max(1, Math.floor(rect.height)) : sizeRef.current.h;
        sizeRef.current = { w, h, dpr };

        scene.resize(w, h, dpr);
        scene.setAltScale(altScaleRef.current);
        scene.focusOnBounds(getFocusBounds(), 'iso');
        markDirty();
      } catch (err) {
        scene3dRef.current = null;
        const details = err instanceof Error && err.message ? ` (${err.message})` : '';
        setWebglError(
          `Не удалось инициализировать WebGL для 3D-режима${details}. Проверьте поддержку аппаратного ускорения в браузере.`
        );
      }

      return () => {
        if (scene) {
          scene.dispose();
        }
        scene3dRef.current = null;
      };
    }, [viewMode]);

    // Sync altitude exaggeration scale & 3D toggles to 3D scene
    useEffect(() => {
      altScaleRef.current = altScale;
      scene3dRef.current?.setAltScale(altScale);
      markDirty();
    }, [altScale]);

    useEffect(() => {
      terrain3dRef.current = terrain3d;
      models3dRef.current = models3d;
      realScaleRef.current = realScale;
      quality3dRef.current = quality3d;
      useGameSceneRef.current = useGameScene;
      useRealModelsRef.current = useRealModels;
      try {
        localStorage.setItem('wt_tactical_3d_quality', quality3d);
        localStorage.setItem('wt_tactical_3d_real_scale', realScale ? '1' : '0');
        localStorage.setItem('wt_tactical_3d_game_scene', useGameScene ? '1' : '0');
        localStorage.setItem('wt_tactical_3d_real_models', useRealModels ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      markDirty();
    }, [terrain3d, models3d, realScale, quality3d, useGameScene, useRealModels]);

    // Sync camera mode & followed player cleanly
    useEffect(() => {
      cameraModeRef.current = cameraMode;
      scene3dRef.current?.setCameraMode(cameraMode);
      markDirty();
    }, [cameraMode]);

    useEffect(() => {
      if (mode !== 'single' || !battle) {
        if (cameraMode === 'third' || cameraMode === 'first' || cameraMode === 'player') {
          setCameraMode('orbit');
        }
        return;
      }
      const hasCurrent = followPlayerUid && (battle.tracks[followPlayerUid]?.length ?? 0) > 0;
      if (!hasCurrent) {
        const preferred =
          (singleFilters.targetPlayerUid && (battle.tracks[singleFilters.targetPlayerUid]?.length ?? 0) > 0
            ? singleFilters.targetPlayerUid
            : battle.players.find((pl) => (battle.tracks[pl.uid]?.length ?? 0) > 0)?.uid) || '';
        setFollowPlayerUid(preferred);
      }
    }, [mode, battle?.session_id, singleFilters.targetPlayerUid]);

    useEffect(() => {
      followPlayerUidRef.current = followPlayerUid;
      markDirty();
    }, [followPlayerUid]);

    // Free-fly WASD + E/Q/C + Shift/Alt keyboard input (layout-independent via e.code!)
    useEffect(() => {
      if (viewMode !== '3d') {
        keysPressedRef.current.clear();
        return;
      }
      const isFlyKey = (code: string) =>
        code === 'KeyW' ||
        code === 'KeyS' ||
        code === 'KeyA' ||
        code === 'KeyD' ||
        code === 'KeyE' ||
        code === 'KeyQ' ||
        code === 'KeyC' ||
        code === 'ArrowUp' ||
        code === 'ArrowDown' ||
        code === 'ArrowLeft' ||
        code === 'ArrowRight' ||
        code === 'ShiftLeft' ||
        code === 'ShiftRight' ||
        code === 'AltLeft' ||
        code === 'AltRight';

      const onKeyDown = (e: KeyboardEvent) => {
        if (cameraModeRef.current !== 'free') return;
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable)
        ) {
          return;
        }
        if (isFlyKey(e.code)) {
          keysPressedRef.current.add(e.code);
          if (e.code.startsWith('Arrow')) e.preventDefault();
          markDirty();
        }
      };
      const onKeyUp = (e: KeyboardEvent) => {
        if (keysPressedRef.current.delete(e.code)) {
          markDirty();
        }
      };
      const onBlur = () => {
        keysPressedRef.current.clear();
      };
      window.addEventListener('keydown', onKeyDown);
      window.addEventListener('keyup', onKeyUp);
      window.addEventListener('blur', onBlur);
      return () => {
        keysPressedRef.current.clear();
        window.removeEventListener('keydown', onKeyDown);
        window.removeEventListener('keyup', onKeyUp);
        window.removeEventListener('blur', onBlur);
      };
    }, [viewMode]);

    // Reset camera to tank battlefield and clear ruler points when map level or mode changes
    const activeLevelId = mode === 'overlay' ? overlay?.level_id : battle?.level_id;

    // Reset model load progress when 3D real models are inactive
    useEffect(() => {
      if (viewMode !== '3d' || !useRealModels || !exporterStatus?.available) {
        setModelLoadProgress((prev) =>
          prev.total === 0 && prev.pending === 0 ? prev : EMPTY_MODEL_PROGRESS
        );
      } else if (scene3dRef.current) {
        handleModelProgress(scene3dRef.current.getModelLoadProgress());
      }
    }, [viewMode, useRealModels, exporterStatus?.available, handleModelProgress]);

    // Load pre-baked real terrain heightmap (if synced via scripts/sync_heightmaps.py) when in 3D mode
    useEffect(() => {
      if (viewMode !== '3d' || !activeLevelId) {
        setHeightmapBusy(false);
        return;
      }
      const key = activeLevelId.toLowerCase();
      if (heightmapCacheRef.current.has(key)) {
        mapHeightmapRef.current = heightmapCacheRef.current.get(key) ?? null;
        setHeightmapBusy(false);
        markDirty();
        return;
      }
      mapHeightmapRef.current = null;
      setHeightmapBusy(true);
      markDirty();

      const ac = new AbortController();
      getMapHeightmap(key, ac.signal)
        .then((hm) => {
          if (ac.signal.aborted) return;
          heightmapCacheRef.current.set(key, hm);
          if ((propsRef.current.mode === 'overlay' ? propsRef.current.overlay?.level_id : propsRef.current.battle?.level_id)?.toLowerCase() === key) {
            mapHeightmapRef.current = hm;
            markDirty();
          }
        })
        .catch(() => {
          if (ac.signal.aborted) return;
          // Do not poison cache on transient errors; telemetry heightfield remains active.
        })
        .finally(() => {
          if (!ac.signal.aborted) {
            setHeightmapBusy(false);
          }
        });
      return () => {
        ac.abort();
        setHeightmapBusy(false);
      };
    }, [viewMode, activeLevelId]);

    // Check once when entering 3D mode whether wt-scene-exporter + War Thunder folder are available
    useEffect(() => {
      if (viewMode !== '3d' || exporterStatus !== null) return;
      const ac = new AbortController();
      getExporterStatus(ac.signal)
        .then((st) => {
          if (!ac.signal.aborted) setExporterStatus(st);
        })
        .catch(() => {
          if (!ac.signal.aborted) {
            setExporterStatus({
              available: false,
              game_dir: '',
              exporter_bin: '',
              levels_count: 0,
            });
          }
        });
      return () => ac.abort();
    }, [viewMode, exporterStatus]);

    // Auto-load cached full 3D game scene (buildings/trees/rocks) when "Карта (игра)" is enabled;
    // build on demand automatically if exporter is ready.
    useEffect(() => {
      if (viewMode !== '3d' || !useGameScene || !activeLevelId || !exporterStatus?.available) {
        gameSceneRef.current = null;
        setSceneMeta(null);
        setSceneBuildBusy(false);
        setSceneBuildStage(null);
        setSceneError(null);
        markDirty();
        return;
      }
      const key = activeLevelId.toLowerCase();
      if (gameSceneCacheRef.current.has(key)) {
        const cached = gameSceneCacheRef.current.get(key) ?? null;
        gameSceneRef.current = cached;
        setSceneBuildBusy(false);
        setSceneBuildStage(null);
        setSceneError(null);
        if (cached) {
          getLevelScene3DMeta(key)
            .then((m) => setSceneMeta(m))
            .catch(() => {});
        } else {
          setSceneMeta(null);
        }
        markDirty();
        return;
      }

      gameSceneRef.current = null;
      setSceneMeta(null);
      setSceneError(null);
      setSceneBuildBusy(true);
      setSceneBuildStage('checking');
      markDirty();

      const ac = new AbortController();
      (async () => {
        try {
          setSceneBuildStage('checking');
          let meta = await getLevelScene3DMeta(key, ac.signal);
          const wasBuiltNow = !meta;
          if (!meta) {
            setSceneBuildStage('exporting');
            meta = await buildLevelScene3D(key);
          }
          if (ac.signal.aborted) return;
          setSceneBuildStage('downloading');
          const wtsc = await getLevelScene3DWTSC(key, ac.signal);
          if (ac.signal.aborted) return;
          gameSceneCacheRef.current.set(key, wtsc);

          // Upgrade heightmap to the freshly exported game HM2 heightmap (exact vertical datum!)
          const cachedHm = heightmapCacheRef.current.get(key);
          if (wasBuiltNow || !cachedHm || cachedHm.raw_source !== 'hm2_game') {
            try {
              setSceneBuildStage('heightmap');
              const freshHm = await getMapHeightmap(key, ac.signal, Date.now());
              if (!ac.signal.aborted && freshHm) {
                heightmapCacheRef.current.set(key, freshHm);
                const curHm = (
                  propsRef.current.mode === 'overlay'
                    ? propsRef.current.overlay?.level_id
                    : propsRef.current.battle?.level_id
                )?.toLowerCase();
                if (curHm === key) {
                  mapHeightmapRef.current = freshHm;
                }
              }
            } catch {
              // Keep existing heightmap if refresh fails
            }
          }

          const cur = (
            propsRef.current.mode === 'overlay'
              ? propsRef.current.overlay?.level_id
              : propsRef.current.battle?.level_id
          )?.toLowerCase();
          if (cur === key) {
            gameSceneRef.current = wtsc;
            setSceneMeta(meta);
            markDirty();
          }
        } catch (err) {
          if (!ac.signal.aborted) {
            setSceneError(err instanceof Error ? err.message : 'Не удалось экспортировать 3D-карту');
          }
        } finally {
          if (!ac.signal.aborted) {
            setSceneBuildBusy(false);
            setSceneBuildStage(null);
          }
        }
      })();
      return () => {
        ac.abort();
        setSceneBuildBusy(false);
        setSceneBuildStage(null);
      };
    }, [viewMode, useGameScene, activeLevelId, exporterStatus?.available, sceneRetryNonce]);
    useEffect(() => {
      rulerRef.current.p1 = null;
      rulerRef.current.p2 = null;
      rulerRef.current.locked = false;
      focusCamera('tank');
    }, [activeLevelId, mode]);

    // Mark dirty whenever visual props change
    useEffect(() => {
      markDirty();
    }, [
      mode,
      viewMode,
      battle,
      overlay,
      singleFilters,
      overlayFilters,
      tankMapImage,
      airMapImage,
      mapMeta,
      isPlaying,
      playbackSpeed,
    ]);

    // ResizeObserver for sharp DPI rendering across 2D and 3D canvases
    useEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      const updateSize = () => {
        const rect = container.getBoundingClientRect();
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.max(1, Math.floor(rect.width));
        const h = Math.max(1, Math.floor(rect.height));
        sizeRef.current = { w, h, dpr };

        if (viewMode === '2d') {
          const canvas = canvasRef.current;
          if (canvas) {
            canvas.width = Math.floor(w * dpr);
            canvas.height = Math.floor(h * dpr);
            canvas.style.width = `${w}px`;
            canvas.style.height = `${h}px`;
          }
        } else {
          scene3dRef.current?.resize(w, h, dpr);
        }
        markDirty();
      };

      updateSize();
      const ro = new ResizeObserver(updateSize);
      ro.observe(container);
      window.addEventListener('resize', updateSize);
      return () => {
        ro.disconnect();
        window.removeEventListener('resize', updateSize);
      };
    }, [viewMode]);

    // Pointer & wheel interaction listeners bound directly to active canvas (zero React state updates)
    useEffect(() => {
      if (viewMode === '2d') {
        const canvas = canvasRef.current;
        if (!canvas) return;

        const getLocalXY = (e: MouseEvent | WheelEvent): { x: number; y: number } => {
          const rect = canvas.getBoundingClientRect();
          return { x: e.clientX - rect.left, y: e.clientY - rect.top };
        };

        const onContextMenu = (e: MouseEvent) => {
          if (rulerRef.current.active) {
            e.preventDefault();
          }
        };

        const onAuxClick = (e: MouseEvent) => {
          if (e.button === 1) {
            e.preventDefault();
          }
        };

        const onWheel = (e: WheelEvent) => {
          e.preventDefault();
          const pos = getLocalXY(e);
          cursorRef.current = pos;
          const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
          zoomAtPoint(factor, pos.x, pos.y);
        };

        const onMouseDown = (e: MouseEvent) => {
          if (e.button !== 0 && e.button !== 1) return;
          if (e.button === 1) {
            e.preventDefault();
          }
          const pos = getLocalXY(e);
          dragRef.current = {
            active: true,
            button: e.button,
            moved: false,
            startX: pos.x,
            startY: pos.y,
            startPanX: cameraRef.current.panX,
            startPanY: cameraRef.current.panY,
          };
          canvas.style.cursor = 'grabbing';
        };

        const onMouseMove = (e: MouseEvent) => {
          const pos = getLocalXY(e);
          cursorRef.current = pos;

          const drag = dragRef.current;
          if (drag.active) {
            const dx = pos.x - drag.startX;
            const dy = pos.y - drag.startY;
            if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
              drag.moved = true;
            }
            cameraRef.current.panX = drag.startPanX + dx;
            cameraRef.current.panY = drag.startPanY + dy;
          } else if (
            rulerRef.current.active &&
            rulerRef.current.p1 &&
            !rulerRef.current.locked
          ) {
            rulerRef.current.p2 = pickRulerPoint(pos.x, pos.y);
          }
          markDirty();
        };

        const onMouseUp = (e: MouseEvent) => {
          const drag = dragRef.current;
          const wasShortLeftClick = drag.active && !drag.moved && drag.button === 0;
          drag.active = false;
          canvas.style.cursor = '';

          if (rulerRef.current.active) {
            if (wasShortLeftClick) {
              const pos = getLocalXY(e);
              const pt = pickRulerPoint(pos.x, pos.y);
              if (pt) {
                if (!rulerRef.current.p1 || rulerRef.current.locked) {
                  rulerRef.current.p1 = pt;
                  rulerRef.current.p2 = pt;
                  rulerRef.current.locked = false;
                } else {
                  rulerRef.current.p2 = pt;
                  rulerRef.current.locked = true;
                }
                markDirty();
              }
            } else if (e.button === 2 && e.target === canvas && rulerRef.current.p1) {
              rulerRef.current.p1 = null;
              rulerRef.current.p2 = null;
              rulerRef.current.locked = false;
              markDirty();
            }
            return;
          }

          if (wasShortLeftClick) {
            const pos = getLocalXY(e);
            const hit = findHoverTarget(pos.x, pos.y, lastHitTargetsRef.current);
            if (hit && hit.jumpTime != null) {
              currentTimeRef.current = hit.jumpTime;
              propsRef.current.onFrameTime(hit.jumpTime);
              propsRef.current.onJumpToTime(hit.jumpTime);
              markDirty();
            }
          }
        };

        const onMouseLeave = () => {
          cursorRef.current = null;
          if (dragRef.current.active) {
            dragRef.current.active = false;
            canvas.style.cursor = '';
          }
          markDirty();
        };

        const onDoubleClick = () => {
          if (rulerRef.current.active) return;
          focusCamera(lastFocusRef.current);
        };

        canvas.addEventListener('contextmenu', onContextMenu);
        canvas.addEventListener('auxclick', onAuxClick);
        canvas.addEventListener('wheel', onWheel, { passive: false });
        canvas.addEventListener('mousedown', onMouseDown);
        window.addEventListener('mousemove', onMouseMove);
        window.addEventListener('mouseup', onMouseUp);
        canvas.addEventListener('mouseleave', onMouseLeave);
        canvas.addEventListener('dblclick', onDoubleClick);

        return () => {
          dragRef.current.active = false;
          canvas.removeEventListener('contextmenu', onContextMenu);
          canvas.removeEventListener('auxclick', onAuxClick);
          canvas.removeEventListener('wheel', onWheel);
          canvas.removeEventListener('mousedown', onMouseDown);
          window.removeEventListener('mousemove', onMouseMove);
          window.removeEventListener('mouseup', onMouseUp);
          canvas.removeEventListener('mouseleave', onMouseLeave);
          canvas.removeEventListener('dblclick', onDoubleClick);
        };
      }

      const webglCanvas = webglCanvasRef.current;
      if (!webglCanvas) return;

      const getLocalXY = (e: MouseEvent | WheelEvent): { x: number; y: number } => {
        const rect = webglCanvas.getBoundingClientRect();
        return { x: e.clientX - rect.left, y: e.clientY - rect.top };
      };

      const onContextMenu = (e: MouseEvent) => {
        e.preventDefault();
      };

      const onAuxClick = (e: MouseEvent) => {
        if (e.button === 1) {
          e.preventDefault();
        }
      };

      const onMouseDown = (e: MouseEvent) => {
        const pos = getLocalXY(e);
        if (e.button === 1) {
          e.preventDefault();
        }
        if (e.button === 0 && !e.shiftKey) {
          drag3dRef.current = {
            active: true,
            mode: 'orbit',
            button: e.button,
            moved: false,
            startX: pos.x,
            startY: pos.y,
            lastX: pos.x,
            lastY: pos.y,
          };
          webglCanvas.style.cursor = 'grabbing';
        } else if (e.button === 2 || e.button === 1 || (e.button === 0 && e.shiftKey)) {
          drag3dRef.current = {
            active: true,
            mode: 'pan',
            button: e.button,
            moved: false,
            startX: pos.x,
            startY: pos.y,
            lastX: pos.x,
            lastY: pos.y,
          };
          webglCanvas.style.cursor = 'move';
        }
      };

      const onMouseMove = (e: MouseEvent) => {
        const pos = getLocalXY(e);
        cursorRef.current = pos;

        const drag = drag3dRef.current;
        if (drag.active) {
          const ddx = pos.x - drag.lastX;
          const ddy = pos.y - drag.lastY;
          drag.lastX = pos.x;
          drag.lastY = pos.y;
          if (Math.abs(pos.x - drag.startX) > 3 || Math.abs(pos.y - drag.startY) > 3) {
            drag.moved = true;
          }
          if (drag.mode === 'orbit') {
            scene3dRef.current?.orbitBy(ddx, ddy);
          } else {
            scene3dRef.current?.panBy(ddx, ddy, getBoundsBundle().airBounds);
          }
        } else if (
          rulerRef.current.active &&
          rulerRef.current.p1 &&
          !rulerRef.current.locked
        ) {
          rulerRef.current.p2 = pickRulerPoint(pos.x, pos.y);
        }
        markDirty();
      };

      const onMouseUp = (e: MouseEvent) => {
        const drag = drag3dRef.current;
        const wasShortClick = drag.active && !drag.moved;
        const dragButton = drag.button;
        drag.active = false;
        webglCanvas.style.cursor = '';

        if (!wasShortClick) return;
        const pos = getLocalXY(e);

        if (rulerRef.current.active) {
          if (dragButton === 0) {
            const pt = pickRulerPoint(pos.x, pos.y);
            if (pt) {
              if (!rulerRef.current.p1 || rulerRef.current.locked) {
                rulerRef.current.p1 = pt;
                rulerRef.current.p2 = pt;
                rulerRef.current.locked = false;
              } else {
                rulerRef.current.p2 = pt;
                rulerRef.current.locked = true;
              }
              markDirty();
            }
          } else if (dragButton === 2 && rulerRef.current.p1) {
            rulerRef.current.p1 = null;
            rulerRef.current.p2 = null;
            rulerRef.current.locked = false;
            markDirty();
          }
          return;
        }

        if (dragButton === 0) {
          const hit = findHoverTarget(pos.x, pos.y, lastHitTargetsRef.current);
          if (
            hit &&
            hit.kind === 'player' &&
            hit.playerUid &&
            (cameraModeRef.current === 'third' ||
              cameraModeRef.current === 'first' ||
              cameraModeRef.current === 'player')
          ) {
            setFollowPlayerUid(hit.playerUid);
            markDirty();
            return;
          }
          if (hit && hit.jumpTime != null) {
            currentTimeRef.current = hit.jumpTime;
            propsRef.current.onFrameTime(hit.jumpTime);
            propsRef.current.onJumpToTime(hit.jumpTime);
            markDirty();
          }
        }
      };

      const onWheel = (e: WheelEvent) => {
        e.preventDefault();
        const pos = getLocalXY(e);
        cursorRef.current = pos;
        const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
        scene3dRef.current?.zoomBy(factor, getFocusBounds());
        markDirty();
      };

      const onDoubleClick = () => {
        if (rulerRef.current.active) return;
        focusCamera(lastFocusRef.current);
      };

      const onMouseLeave = () => {
        if (!drag3dRef.current.active) {
          cursorRef.current = null;
        }
        markDirty();
      };

      webglCanvas.addEventListener('contextmenu', onContextMenu);
      webglCanvas.addEventListener('auxclick', onAuxClick);
      webglCanvas.addEventListener('mousedown', onMouseDown);
      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
      webglCanvas.addEventListener('wheel', onWheel, { passive: false });
      webglCanvas.addEventListener('dblclick', onDoubleClick);
      webglCanvas.addEventListener('mouseleave', onMouseLeave);

      return () => {
        drag3dRef.current.active = false;
        webglCanvas.removeEventListener('contextmenu', onContextMenu);
        webglCanvas.removeEventListener('auxclick', onAuxClick);
        webglCanvas.removeEventListener('mousedown', onMouseDown);
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
        webglCanvas.removeEventListener('wheel', onWheel);
        webglCanvas.removeEventListener('dblclick', onDoubleClick);
        webglCanvas.removeEventListener('mouseleave', onMouseLeave);
      };
    }, [viewMode]);

    // Dedicated 60 FPS requestAnimationFrame loop
    useEffect(() => {
      let rafId = 0;

      const loop = (now: number) => {
        const p = propsRef.current;
        const prevTs = lastFrameTsRef.current || now;
        const dtSec = Math.min(0.1, Math.max(0, (now - prevTs) / 1000));
        lastFrameTsRef.current = now;

        if (p.isPlaying) {
          const maxDur =
            p.mode === 'single'
              ? Math.max(1, p.battle?.duration_sec || 0)
              : Math.max(1, p.overlay?.max_duration_sec || 0);
          const hasData = p.mode === 'single' ? Boolean(p.battle) : Boolean(p.overlay);
          if (hasData) {
            let nextT = currentTimeRef.current + dtSec * p.playbackSpeed;
            if (nextT >= maxDur) {
              nextT = maxDur;
              currentTimeRef.current = nextT;
              p.onFrameTime(nextT);
              p.onPlaybackEnded();
            } else {
              currentTimeRef.current = nextT;
              p.onFrameTime(nextT);
            }
            dirtyRef.current = true;
          }
        }

        if (p.viewMode === '3d' && cameraModeRef.current === 'free' && scene3dRef.current) {
          const keys = keysPressedRef.current;
          if (keys.size > 0) {
            const forward =
              (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0) -
              (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0);
            const right =
              (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0) -
              (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0);
            const up =
              (keys.has('KeyE') ? 1 : 0) -
              (keys.has('KeyQ') || keys.has('KeyC') ? 1 : 0);
            const boost = keys.has('ShiftLeft') || keys.has('ShiftRight');
            const slow = keys.has('AltLeft') || keys.has('AltRight');
            if (scene3dRef.current.stepFreeCamera(dtSec, { forward, right, up, boost, slow })) {
              dirtyRef.current = true;
            }
          }
        }

        if (dirtyRef.current) {
          if (p.viewMode === '3d' && scene3dRef.current) {
            const res = scene3dRef.current.render({
              mode: p.mode,
              mapScale: 'tank',
              battle: p.battle,
              overlay: p.overlay,
              singleFilters: p.singleFilters,
              overlayFilters: p.overlayFilters,
              currentTime: currentTimeRef.current,
              tankMapImage: p.tankMapImage,
              airMapImage: p.airMapImage,
              mapMeta: p.mapMeta,
              cursorScreen: cursorRef.current,
              heatmapCache: heatmapCacheRef.current,
              ruler: rulerRef.current,
              mapHeightmap: mapHeightmapRef.current,
              gameScene3D: gameSceneRef.current,
              useGameScene: useGameSceneRef.current,
              useRealModels: useRealModelsRef.current && exporterAvailableRef.current,
              realScale: realScaleRef.current,
              cameraMode: cameraModeRef.current,
              followPlayerUid: followPlayerUidRef.current || null,
              onModelReady: markDirty,
              onModelProgress: handleModelProgress,
              terrain3d: terrain3dRef.current,
              models3d: models3dRef.current,
              quality3d: quality3dRef.current,
            });
            lastHitTargetsRef.current = res.hitTargets;
            const info = scene3dRef.current.getTerrainInfo();
            const sig = `${info.sourceKind}:${info.hasRelief ? 1 : 0}:${Math.round(info.reliefSpan)}:${info.rawSource}`;
            if (sig !== lastTerrainSigRef.current) {
              lastTerrainSigRef.current = sig;
              setTerrainInfo(info);
            }
          } else if (p.viewMode === '2d' && canvasRef.current) {
            const canvas = canvasRef.current;
            const ctx = canvas.getContext('2d');
            if (ctx) {
              const { w, h, dpr } = sizeRef.current;
              ctx.save();
              ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
              const res = renderTacticalMap(ctx, w, h, {
                mode: p.mode,
                mapScale: 'tank',
                battle: p.battle,
                overlay: p.overlay,
                singleFilters: p.singleFilters,
                overlayFilters: p.overlayFilters,
                currentTime: currentTimeRef.current,
                camera: cameraRef.current,
                tankMapImage: p.tankMapImage,
                airMapImage: p.airMapImage,
                mapMeta: p.mapMeta,
                cursorScreen: cursorRef.current,
                heatmapCache: heatmapCacheRef.current,
                ruler: rulerRef.current,
              });
              lastHitTargetsRef.current = res.hitTargets;
              ctx.restore();
            }
          }
          dirtyRef.current = false;
        }

        rafId = window.requestAnimationFrame(loop);
      };

      rafId = window.requestAnimationFrame(loop);
      return () => window.cancelAnimationFrame(rafId);
    }, []);

    const showNoPositionsBanner =
      mode === 'single' && battle != null && !battle.telemetry_quality.has_positions;

    const showClientWarning =
      mode === 'single' &&
      battle != null &&
      battle.telemetry_quality.has_positions &&
      !battle.is_server_replay &&
      battle.source !== 'demo';

    const showEmptyState =
      !loading &&
      ((mode === 'single' && !battle) || (mode === 'overlay' && !overlay));

    const missionModeLabel =
      mode === 'single' && battle
        ? formatMissionMode(battle.mission_mode || mapMeta?.mission_mode, battle.mission_file)
        : '';

    const activeMapTitle = activeLevelId ? formatMapNameShort(activeLevelId) : '';
    const serverSid = battle ? extractServerSessionId(battle.session_id) : '';
    const isDownloadingThisServer = Boolean(
      battle && downloadingServerId && downloadingServerId === battle.session_id
    );

    const handleRetryScene = () => {
      if (activeLevelId) {
        gameSceneCacheRef.current.delete(activeLevelId.toLowerCase());
      }
      setSceneError(null);
      setSceneRetryNonce((n) => n + 1);
    };

    const showExporterCheck = exporterStatus === null;
    const showHeightmapLoading = !sceneBuildBusy && heightmapBusy;
    const showModelsLoading = Boolean(
      useRealModels && exporterStatus?.available && modelLoadProgress.pending > 0
    );
    const showSceneError = Boolean(!sceneBuildBusy && sceneError);
    const show3dLoadingHud =
      viewMode === '3d' &&
      !webglError &&
      (showExporterCheck ||
        sceneBuildBusy ||
        showHeightmapLoading ||
        showModelsLoading ||
        showSceneError);

    const sceneStageLabel =
      sceneBuildStage === 'checking'
        ? 'Проверка кэша 3D-карты…'
        : sceneBuildStage === 'exporting'
          ? 'Экспорт 3D-карты и рельефа HM2…'
          : sceneBuildStage === 'downloading'
            ? 'Загрузка 3D-сцены карты…'
            : sceneBuildStage === 'heightmap'
              ? 'Обновление рельефа HM2…'
              : 'Загрузка 3D-карты…';

    const modelDone = modelLoadProgress.loaded + modelLoadProgress.missing;
    const modelPct =
      modelLoadProgress.total > 0
        ? Math.min(100, Math.round((modelDone / modelLoadProgress.total) * 100))
        : 0;

    return (
      <div className="map-stage" ref={containerRef}>
        {viewMode === '2d' ? (
          <canvas
            ref={canvasRef}
            className={`tactical-canvas ${rulerActive ? 'is-ruler' : ''}`}
          />
        ) : (
          <>
            <canvas
              ref={webglCanvasRef}
              className={`tactical-canvas tactical-canvas-3d ${rulerActive ? 'is-ruler' : ''}`}
            />
            <canvas ref={overlayCanvasRef} className="tactical-canvas-overlay" />
          </>
        )}

        {/* Top-left HUD: Tank/Aviation camera focus + 2D/3D switcher + Ruler + Mission Header Pill */}
        <div className="map-hud-topleft">
          <div className="map-scale-switch" role="group" aria-label="Фокус камеры">
            <button
              type="button"
              className={`map-scale-btn ${focusHint === 'tank' ? 'active' : ''}`}
              onClick={() => focusCamera('tank')}
              title="Сбросить камеру на танковое поле"
            >
              Танки
            </button>
            <button
              type="button"
              className={`map-scale-btn ${focusHint === 'air' ? 'active' : ''}`}
              onClick={() => focusCamera('air')}
              title="Сбросить камеру на авиационную зону"
            >
              Авиация
            </button>
          </div>

          <div className="map-scale-switch map-view-switch" role="group" aria-label="Режим проекции">
            <button
              type="button"
              className={`map-scale-btn ${viewMode === '2d' ? 'active' : ''}`}
              onClick={() => onViewModeChange('2d')}
              title="Плоская 2D-карта"
            >
              2D
            </button>
            <button
              type="button"
              className={`map-scale-btn map-scale-btn-3d ${viewMode === '3d' ? 'active' : ''}`}
              onClick={() => onViewModeChange('3d')}
              title="Объёмная 3D-карта с высотой техники и траекторий (клавиша 3)"
            >
              3D
            </button>
          </div>

          <button
            type="button"
            className={`map-tool-btn ${rulerActive ? 'active' : ''}`}
            onClick={toggleRuler}
            title="Линейка: измерить дистанцию, азимут и перепад высот (клавиша M; ПКМ/Esc — сброс)"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M3 17L17 3l4 4L7 21H3v-4z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
              <path d="M12 8l2 2M8.5 11.5l2 2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            </svg>
            <span>Линейка</span>
          </button>

          {activeMapTitle && (
            <div className="map-header-pill" title={activeLevelId ? formatMapLabel(activeLevelId) : ''}>
              <span className="map-header-name">{activeMapTitle}</span>
              {missionModeLabel && (
                <>
                  <span className="map-header-sep">·</span>
                  <span className="map-header-mode">{missionModeLabel}</span>
                </>
              )}
            </div>
          )}
        </div>

        {/* Non-blocking floating 3D loading HUD */}
        {show3dLoadingHud && (
          <div className="map-3d-loading-hud" role="status" aria-live="polite">
            {showExporterCheck && (
              <div className="map-3d-loading-card">
                <div className="map-3d-loading-row">
                  <span className="spinner-sm spinner-cyan" aria-hidden="true" />
                  <span>Проверка 3D-экспортёра…</span>
                </div>
              </div>
            )}

            {sceneBuildBusy && (
              <div className="map-3d-loading-card">
                <div className="map-3d-loading-row">
                  <span className="spinner-sm spinner-cyan" aria-hidden="true" />
                  <span>{sceneStageLabel}</span>
                </div>
                {sceneBuildStage === 'exporting' && (
                  <div className="map-3d-loading-sub">
                    Первый экспорт карты занимает 10–60 сек, затем кэшируется
                  </div>
                )}
              </div>
            )}

            {showHeightmapLoading && (
              <div className="map-3d-loading-card">
                <div className="map-3d-loading-row">
                  <span className="spinner-sm spinner-cyan" aria-hidden="true" />
                  <span>Загрузка рельефа карты…</span>
                </div>
              </div>
            )}

            {showModelsLoading && (
              <div className="map-3d-loading-card">
                <div className="map-3d-loading-row">
                  <span className="spinner-sm" aria-hidden="true" />
                  <span>{`Загрузка 3D-моделей: ${modelDone} / ${modelLoadProgress.total}`}</span>
                </div>
                <div className="map-3d-progress-track">
                  <div className="map-3d-progress-bar" style={{ width: `${modelPct}%` }} />
                </div>
                {modelLoadProgress.activeIds.length > 0 && (
                  <div className="map-3d-loading-sub">
                    {modelLoadProgress.activeIds.map(formatVehicleName).join(', ')}
                  </div>
                )}
              </div>
            )}

            {showSceneError && sceneError && (
              <div className="map-3d-loading-card map-3d-loading-error">
                <div className="map-3d-loading-row">
                  <span>{`Ошибка 3D-карты: ${sceneError}`}</span>
                </div>
                <div className="map-3d-error-actions">
                  <button type="button" className="map-3d-retry-btn" onClick={handleRetryScene}>
                    Повторить
                  </button>
                  <button
                    type="button"
                    className="map-3d-dismiss-btn"
                    onClick={() => setSceneError(null)}
                    title="Скрыть уведомление"
                    aria-label="Скрыть уведомление"
                  >
                    ✕
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Top-right floating zoom & reset controls */}
        <div className="map-floating-controls">
          <button
            type="button"
            className="map-ctrl-btn"
            title="Приблизить"
            onClick={() => {
              if (viewMode === '3d') {
                scene3dRef.current?.zoomBy(1.3, getFocusBounds());
                markDirty();
              } else {
                const { w, h } = sizeRef.current;
                zoomAtPoint(1.3, w / 2, h / 2);
              }
            }}
          >
            +
          </button>
          <button
            type="button"
            className="map-ctrl-btn"
            title="Отдалить"
            onClick={() => {
              if (viewMode === '3d') {
                scene3dRef.current?.zoomBy(1 / 1.3, getFocusBounds());
                markDirty();
              } else {
                const { w, h } = sizeRef.current;
                zoomAtPoint(1 / 1.3, w / 2, h / 2);
              }
            }}
          >
            −
          </button>
          <button
            type="button"
            className="map-ctrl-btn map-ctrl-reset"
            title="Сбросить масштаб и позицию (Двойной клик)"
            onClick={() => {
              focusCamera(lastFocusRef.current);
            }}
          >
            Сброс
          </button>
        </div>

        {/* Bottom-right floating 3D camera & layers dock (2 clean non-overlapping rows) */}
        {viewMode === '3d' && (
          <div className="map-3d-dock">
            {/* Row 1: Camera mode, followed player / presets, height scale */}
            <div className="map-3d-row">
              <div className="map-scale-switch" role="group" aria-label="Режим 3D камеры">
                {(
                  [
                    ['orbit', 'Орбита', 'Тактическая орбитальная камера'],
                    ['free', 'Свободная', 'Свободный полёт по карте (WASD + E/Q + Shift + мышь)'],
                    ['third', '3-е лицо', 'Камера слежения позади выбранного игрока'],
                    ['first', '1-е лицо', 'Вид от командира / кабины с реальными наклонами и переворотами'],
                    ['player', 'Игрок', 'Как видел игрок в бою: реальный обзор, прицел наводчика, бинокль, зум и круг наводки пушки'],
                  ] as [Camera3DMode, string, string][]
                ).map(([cm, label, title]) => {
                  const disabled =
                    (cm === 'third' || cm === 'first' || cm === 'player') && (mode !== 'single' || !battle);
                  return (
                    <button
                      key={cm}
                      type="button"
                      disabled={disabled}
                      className={`map-scale-btn ${cameraMode === cm ? 'active' : ''}`}
                      onClick={() => setCameraMode(cm)}
                      title={disabled ? 'Доступно в режиме одиночного боя' : title}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              {(cameraMode === 'third' || cameraMode === 'first' || cameraMode === 'player') &&
                mode === 'single' &&
                battle && (
                  <select
                    className="map-3d-select"
                    value={followPlayerUid}
                    onChange={(e) => setFollowPlayerUid(e.target.value)}
                    title="Игрок для камеры от 3-го / 1-го лица (также можно кликнуть по технике на карте)"
                  >
                    {battle.players
                      .filter((pl) => (battle.tracks[pl.uid]?.length ?? 0) > 0)
                      .sort((a, b) => {
                        const at = a.uid === singleFilters.targetPlayerUid ? 0 : 1;
                        const bt = b.uid === singleFilters.targetPlayerUid ? 0 : 1;
                        if (at !== bt) return at - bt;
                        if (a.team !== b.team) return a.team - b.team;
                        return a.name.localeCompare(b.name);
                      })
                      .map((pl) => {
                        const vLabel = pl.vehicles?.[0] ? formatVehicleName(pl.vehicles[0]) : '';
                        const tag = pl.uid === singleFilters.targetPlayerUid ? '★ ' : pl.team === 1 ? '● ' : '◆ ';
                        return (
                          <option key={pl.uid} value={pl.uid}>
                            {`${tag}${pl.name}${vLabel ? ` (${vLabel})` : ''}`}
                          </option>
                        );
                      })}
                  </select>
                )}
              {cameraMode === 'orbit' && (
                <div className="map-scale-switch" role="group" aria-label="Ракурс 3D камеры">
                  <button
                    type="button"
                    className="map-scale-btn"
                    onClick={() => {
                      setCameraMode('orbit');
                      scene3dRef.current?.setPreset('top', getFocusBounds());
                      markDirty();
                    }}
                    title="Вид сверху"
                  >
                    Сверху
                  </button>
                  <button
                    type="button"
                    className="map-scale-btn"
                    onClick={() => {
                      setCameraMode('orbit');
                      scene3dRef.current?.setPreset('iso', getFocusBounds());
                      markDirty();
                    }}
                    title="Изометрический 3D ракурс"
                  >
                    3D
                  </button>
                  <button
                    type="button"
                    className="map-scale-btn"
                    onClick={() => {
                      setCameraMode('orbit');
                      scene3dRef.current?.setPreset('low', getFocusBounds());
                      markDirty();
                    }}
                    title="Низкий ракурс у горизонта"
                  >
                    Горизонт
                  </button>
                </div>
              )}
              <div className="map-scale-switch" role="group" aria-label="Масштаб высоты">
                {[1, 2, 3].map((scale) => (
                  <button
                    key={scale}
                    type="button"
                    className={`map-scale-btn ${altScale === scale ? 'active' : ''}`}
                    onClick={() => setAltScale(scale)}
                    title={`Масштаб высоты: ${scale}x`}
                  >
                    {`H:${scale}x`}
                  </button>
                ))}
              </div>
            </div>

            {/* Row 2: Quality & 3D layers */}
            <div className="map-3d-row">
              <div className="map-scale-switch" role="group" aria-label="Качество 3D">
                {(
                  [
                    ['low', 'Низк.', 'Упрощённая геометрия без теней (быстро)'],
                    ['medium', 'Сред.', 'Сбалансированный рельеф, вода и 3D-техника'],
                    ['high', 'Выс.', 'Тени, ACES, 160×160 рельеф, детализация техники и дым остовов'],
                  ] as [Quality3D, string, string][]
                ).map(([q, label, title]) => (
                  <button
                    key={q}
                    type="button"
                    className={`map-scale-btn ${quality3d === q ? 'active' : ''}`}
                    onClick={() => setQuality3d(q)}
                    title={`Качество 3D: ${title}`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="map-scale-switch" role="group" aria-label="3D слои">
                <button
                  type="button"
                  className={`map-scale-btn ${terrain3d ? 'active' : ''}`}
                  onClick={() => setTerrain3d((v) => !v)}
                  title={
                    terrainInfo.hasRelief
                      ? terrainInfo.sourceKind === 'map'
                        ? `3D-рельеф карты (${terrainInfo.rawSource || 'WT'}, ΔH ${Math.round(terrainInfo.reliefSpan)} м)`
                        : `3D-рельеф из телеметрии боя (ΔH ${Math.round(terrainInfo.reliefSpan)} м)`
                      : '3D-рельеф (для этой карты данные высот плоские)'
                  }
                >
                  {terrain3d && terrainInfo.hasRelief
                    ? `Рельеф ${Math.round(terrainInfo.reliefSpan)}м`
                    : 'Рельеф'}
                </button>
                <button
                  type="button"
                  className={`map-scale-btn ${models3d ? 'active' : ''}`}
                  onClick={() => setModels3d((v) => !v)}
                  title="3D-модели техники и боеприпасов (выкл — плоские 2D-иконки)"
                >
                  Техника
                </button>
                <button
                  type="button"
                  className={`map-scale-btn ${realScale ? 'active' : ''}`}
                  onClick={() => setRealScale((v) => !v)}
                  title={
                    realScale
                      ? 'Масштаб техники 1:1 (настоящие размеры в метрах, не меняется при зуме)'
                      : 'Авто-масштаб техники под высоту камеры (нажмите для 1:1)'
                  }
                >
                  1:1
                </button>
                {exporterStatus?.available && (
                  <>
                    <button
                      type="button"
                      className={`map-scale-btn ${useGameScene ? 'active' : ''} ${sceneBuildBusy ? 'map-scale-btn-loading' : ''}`}
                      onClick={() => setUseGameScene((v) => !v)}
                      title={
                        sceneError
                          ? `Ошибка: ${sceneError}`
                          : sceneMeta
                            ? `Реальные здания, мосты, скалы и деревья из ${exporterStatus.game_dir}\\levels\\${sceneMeta.level_id}.bin (${sceneMeta.models_count} моделей, ${sceneMeta.instances_count.toLocaleString('ru-RU')} объектов)`
                            : `Экспортировать реальные 3D-здания и деревья из ${exporterStatus.game_dir} (кэшируется один раз на карту)`
                      }
                    >
                      {sceneBuildBusy ? (
                        <>
                          <span className="spinner-xs" aria-hidden="true" />
                          <span>{sceneBuildStage === 'exporting' ? 'Экспорт…' : 'Загрузка…'}</span>
                        </>
                      ) : sceneMeta && useGameScene ? (
                        `Карта (${Math.round(sceneMeta.instances_count / 1000)}k)`
                      ) : (
                        'Карта'
                      )}
                    </button>
                    <button
                      type="button"
                      className={`map-scale-btn ${useRealModels ? 'active' : ''} ${useRealModels && modelLoadProgress.pending > 0 ? 'map-scale-btn-loading' : ''}`}
                      onClick={() => setUseRealModels((v) => !v)}
                      title={`Загружать настоящие 3D-модели техники (.glb с текстурами и башней) из ${exporterStatus.game_dir}`}
                    >
                      {useRealModels && modelLoadProgress.pending > 0 ? (
                        <>
                          <span className="spinner-xs" aria-hidden="true" />
                          <span>{`Модели ${modelDone}/${modelLoadProgress.total}`}</span>
                        </>
                      ) : (
                        'Модели'
                      )}
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Client replay honest notice + 1-click Download Server Replay button */}
        {showClientWarning && battle && (
          <div
            className={
              viewMode === '3d'
                ? 'map-notice-pill map-notice-warn map-notice-pill-raised'
                : 'map-notice-pill map-notice-warn'
            }
          >
            <span>
              Локальный реплей — враги вне зоны видимости не записываются сервером
            </span>
            {onDownloadServerReplay && serverSid && (
              <button
                type="button"
                className="btn-inline-server"
                disabled={Boolean(downloadingServerId)}
                onClick={() => onDownloadServerReplay(battle.session_id)}
                title={`Скачать полный серверный реплей (${serverSid}) со всеми 32 игроками`}
              >
                {isDownloadingThisServer ? 'Загрузка…' : 'Скачать серверный'}
              </button>
            )}
          </div>
        )}

        {/* Honest banner when parsed replay has no decoded positions yet */}
        {showNoPositionsBanner && battle && (
          <div className="telemetry-honest-banner">
            <div className="telemetry-honest-header">
              <span className="badge badge-warn">Только метаданные</span>
              <strong>Позиции юнитов не декодированы (has_positions = false)</strong>
            </div>
            <p className="telemetry-honest-desc">
              Парсер честно сохранил разобранный заголовок, части и пакеты без подделки
              координат. Для полной визуализации траекторий используйте серверный реплей с
              поддерживаемой версией протокола или загрузите демо-бои.
            </p>
            <div className="telemetry-honest-grid">
              <div>
                <span className="meta-k">Карта:</span> {formatMapLabel(battle.level_id)}
              </div>
              <div>
                <span className="meta-k">Режим:</span> {formatBattleTypeLong(battle.battle_type)}
                {missionModeLabel ? ` · ${missionModeLabel}` : ''}
              </div>
              <div>
                <span className="meta-k">Дата:</span> {formatDate(battle.start_time)}
              </div>
              <div>
                <span className="meta-k">Длительность:</span> {formatTime(battle.duration_sec)}
              </div>
              <div>
                <span className="meta-k">Частей:</span> {battle.telemetry_quality.chunks_count}
                {battle.telemetry_quality.missing_chunks &&
                battle.telemetry_quality.missing_chunks.length > 0
                  ? ` (пропущены: ${battle.telemetry_quality.missing_chunks.join(', ')})`
                  : ''}
              </div>
              <div>
                <span className="meta-k">Пакетов / Версия:</span>{' '}
                {battle.telemetry_quality.packet_count ?? 0} /{' '}
                {battle.telemetry_quality.replay_version ?? '—'}
              </div>
              <div>
                <span className="meta-k">Парсер:</span> {battle.telemetry_quality.parser_engine}
              </div>
              <div>
                <span className="meta-k">Миссия:</span>{' '}
                <code className="inline-code">{battle.mission_file || '—'}</code>
              </div>
            </div>
            {battle.telemetry_quality.parser_notes &&
              battle.telemetry_quality.parser_notes.length > 0 && (
                <ul className="telemetry-notes-list">
                  {battle.telemetry_quality.parser_notes.map((note, idx) => (
                    <li key={idx}>{note}</li>
                  ))}
                </ul>
              )}
          </div>
        )}

        {/* WebGL 3D error card */}
        {viewMode === '3d' && webglError && (
          <div className="map-empty-overlay" style={{ pointerEvents: 'auto', zIndex: 7 }}>
            <div className="map-empty-card">
              <h3>3D-режим недоступен</h3>
              <p>{webglError}</p>
              <div style={{ marginTop: 14 }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => onViewModeChange('2d')}
                >
                  Вернуться в 2D
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Loading indicator */}
        {loading && (
          <div className="map-loading-overlay">
            <div className="spinner" />
            <span>Загрузка телеметрии…</span>
          </div>
        )}

        {/* Empty state */}
        {showEmptyState && (
          <div className="map-empty-overlay">
            <div className="map-empty-card">
              <h3>
                {mode === 'single'
                  ? 'Выберите бой для тактического разбора'
                  : 'Выберите бои на одной карте для наложения'}
              </h3>
              <p>
                {mode === 'single'
                  ? 'Выберите реплей в библиотеке слева или нажмите «Импорт реплея», чтобы скачать серверный бой по URL/ID, загрузить локальные .wrpl файлы или создать демо-бои.'
                  : 'Отметьте чекбоксами несколько боёв на одной карте слева (например, avg_poland), чтобы построить тепловую карту врагов и сравнить свои маршруты.'}
              </p>
            </div>
          </div>
        )}
      </div>
    );
  }
);
