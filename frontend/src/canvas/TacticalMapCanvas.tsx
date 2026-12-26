import React, { useEffect, useImperativeHandle, useRef, useState } from 'react';
import type {
  AppMode,
  BattleRecord,
  MapMetaResponse,
  OverlayFilters,
  OverlayResponse,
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
import { TacticalScene3D } from './scene3d';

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
        scene3dRef.current?.focusOnBounds(target === 'air' ? airBounds : tankBounds, 'iso');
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

    // Sync altitude exaggeration scale to 3D scene
    useEffect(() => {
      altScaleRef.current = altScale;
      scene3dRef.current?.setAltScale(altScale);
      markDirty();
    }, [altScale]);

    // Reset camera to tank battlefield and clear ruler points when map level or mode changes
    const activeLevelId = mode === 'overlay' ? overlay?.level_id : battle?.level_id;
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
            });
            lastHitTargetsRef.current = res.hitTargets;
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

        {/* Bottom-right floating 3D camera & altitude dock */}
        {viewMode === '3d' && (
          <div className="map-3d-dock">
            <div className="map-3d-toolbar">
              <div className="map-scale-switch" role="group" aria-label="Ракурс 3D камеры">
                <button
                  type="button"
                  className="map-scale-btn"
                  onClick={() => {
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
                    scene3dRef.current?.setPreset('low', getFocusBounds());
                    markDirty();
                  }}
                  title="Низкий ракурс у горизонта"
                >
                  Горизонт
                </button>
              </div>
              <div className="map-scale-switch" role="group" aria-label="Масштаб высоты">
                {[1, 2, 3].map((scale) => (
                  <button
                    key={scale}
                    type="button"
                    className={`map-scale-btn ${altScale === scale ? 'active' : ''}`}
                    onClick={() => setAltScale(scale)}
                    title={`Масштаб высоты: ${scale}x`}
                  >
                    {`H: ${scale}x`}
                  </button>
                ))}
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
