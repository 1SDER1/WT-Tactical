import React, { useEffect, useImperativeHandle, useRef } from 'react';
import type {
  AppMode,
  BattleRecord,
  MapBounds,
  OverlayFilters,
  OverlayResponse,
  SingleBattleFilters,
} from '../types/api';
import { clamp, formatBattleTypeLong, formatDate, formatMapLabel, formatTime } from '../utils/format';
import { CameraState, computeViewportRect, sanitizeBounds } from './projection';
import {
  HeatmapCanvasCache,
  HoverTarget,
  findHoverTarget,
  renderTacticalMap,
} from './renderer';

export interface TacticalMapHandle {
  resetView: () => void;
  setTime: (t: number) => void;
  getTime: () => number;
  zoomBy: (factor: number) => void;
}

interface TacticalMapCanvasProps {
  mode: AppMode;
  battle: BattleRecord | null;
  overlay: OverlayResponse | null;
  singleFilters: SingleBattleFilters;
  overlayFilters: OverlayFilters;
  mapImage: HTMLImageElement | null;
  mapImageBounds: MapBounds | null;
  isPlaying: boolean;
  playbackSpeed: number;
  initialTime: number;
  onFrameTime: (t: number) => void;
  onPlaybackEnded: () => void;
  onJumpToTime: (t: number) => void;
  loading?: boolean;
}

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 16;

export const TacticalMapCanvas = React.forwardRef<TacticalMapHandle, TacticalMapCanvasProps>(
  function TacticalMapCanvas(props, ref) {
    const {
      mode,
      battle,
      overlay,
      singleFilters,
      overlayFilters,
      mapImage,
      mapImageBounds,
      isPlaying,
      playbackSpeed,
      initialTime,
      loading,
    } = props;

    const containerRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);

    // Mutable refs read inside rAF — zero React re-renders on hot path!
    const propsRef = useRef(props);
    propsRef.current = props;

    const cameraRef = useRef<CameraState>({ zoom: 1, panX: 0, panY: 0 });
    const currentTimeRef = useRef<number>(initialTime);
    const cursorRef = useRef<{ x: number; y: number } | null>(null);
    const dragRef = useRef<{
      active: boolean;
      moved: boolean;
      startX: number;
      startY: number;
      startPanX: number;
      startPanY: number;
    }>({
      active: false,
      moved: false,
      startX: 0,
      startY: 0,
      startPanX: 0,
      startPanY: 0,
    });
    const dirtyRef = useRef<boolean>(true);
    const sizeRef = useRef<{ w: number; h: number; dpr: number }>({ w: 800, h: 600, dpr: 1 });
    const lastHitTargetsRef = useRef<HoverTarget[]>([]);
    const heatmapCacheRef = useRef<HeatmapCanvasCache>({ heatmapRef: null, layer: null, canvas: null });
    const lastFrameTsRef = useRef<number>(0);

    const markDirty = () => {
      dirtyRef.current = true;
    };

    const zoomAtPoint = (factor: number, sx: number, sy: number) => {
      const cam = cameraRef.current;
      const nextZoom = clamp(cam.zoom * factor, MIN_ZOOM, MAX_ZOOM);
      if (Math.abs(nextZoom - cam.zoom) < 0.0001) return;

      const { w, h } = sizeRef.current;
      const p = propsRef.current;
      const rawBounds = p.mode === 'overlay' ? p.overlay?.bounds : p.battle?.bounds;
      const bounds = sanitizeBounds(rawBounds);

      const vpBefore = computeViewportRect(w, h, bounds, cam);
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
          cameraRef.current = { zoom: 1, panX: 0, panY: 0 };
          markDirty();
        },
        setTime(t: number) {
          currentTimeRef.current = Math.max(0, t);
          markDirty();
        },
        getTime() {
          return currentTimeRef.current;
        },
        zoomBy(factor: number) {
          const { w, h } = sizeRef.current;
          zoomAtPoint(factor, w / 2, h / 2);
        },
      }),
      []
    );

    // Sync time when battle changes
    useEffect(() => {
      currentTimeRef.current = initialTime;
      markDirty();
    }, [battle?.session_id, initialTime]);

    // Reset camera when map level changes
    const activeLevelId = mode === 'overlay' ? overlay?.level_id : battle?.level_id;
    useEffect(() => {
      cameraRef.current = { zoom: 1, panX: 0, panY: 0 };
      markDirty();
    }, [activeLevelId, mode]);

    // Mark dirty whenever visual props change
    useEffect(() => {
      markDirty();
    }, [mode, battle, overlay, singleFilters, overlayFilters, mapImage, mapImageBounds, isPlaying, playbackSpeed]);

    // ResizeObserver for sharp DPI rendering
    useEffect(() => {
      const container = containerRef.current;
      const canvas = canvasRef.current;
      if (!container || !canvas) return;

      const updateSize = () => {
        const rect = container.getBoundingClientRect();
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.max(1, Math.floor(rect.width));
        const h = Math.max(1, Math.floor(rect.height));
        sizeRef.current = { w, h, dpr };
        canvas.width = Math.floor(w * dpr);
        canvas.height = Math.floor(h * dpr);
        canvas.style.width = `${w}px`;
        canvas.style.height = `${h}px`;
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
    }, []);

    // Pointer & wheel interaction listeners bound directly to canvas (zero React state updates)
    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;

      const getLocalXY = (e: MouseEvent | WheelEvent): { x: number; y: number } => {
        const rect = canvas.getBoundingClientRect();
        return { x: e.clientX - rect.left, y: e.clientY - rect.top };
      };

      const onWheel = (e: WheelEvent) => {
        e.preventDefault();
        const pos = getLocalXY(e);
        cursorRef.current = pos;
        const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
        zoomAtPoint(factor, pos.x, pos.y);
      };

      const onMouseDown = (e: MouseEvent) => {
        if (e.button !== 0) return;
        const pos = getLocalXY(e);
        dragRef.current = {
          active: true,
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
        }
        markDirty();
      };

      const onMouseUp = (e: MouseEvent) => {
        const drag = dragRef.current;
        const wasClick = drag.active && !drag.moved;
        drag.active = false;
        canvas.style.cursor = 'grab';

        if (wasClick) {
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
          canvas.style.cursor = 'grab';
        }
        markDirty();
      };

      const onDoubleClick = () => {
        cameraRef.current = { zoom: 1, panX: 0, panY: 0 };
        markDirty();
      };

      canvas.addEventListener('wheel', onWheel, { passive: false });
      canvas.addEventListener('mousedown', onMouseDown);
      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
      canvas.addEventListener('mouseleave', onMouseLeave);
      canvas.addEventListener('dblclick', onDoubleClick);

      return () => {
        canvas.removeEventListener('wheel', onWheel);
        canvas.removeEventListener('mousedown', onMouseDown);
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
        canvas.removeEventListener('mouseleave', onMouseLeave);
        canvas.removeEventListener('dblclick', onDoubleClick);
      };
    }, []);

    // Dedicated 60 FPS requestAnimationFrame loop
    useEffect(() => {
      let rafId = 0;

      const loop = (now: number) => {
        const p = propsRef.current;
        const prevTs = lastFrameTsRef.current || now;
        const dtSec = Math.min(0.1, Math.max(0, (now - prevTs) / 1000));
        lastFrameTsRef.current = now;

        if (p.mode === 'single' && p.battle && p.isPlaying) {
          const maxDur = Math.max(1, p.battle.duration_sec || 0);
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

        if (dirtyRef.current) {
          const canvas = canvasRef.current;
          if (canvas) {
            const ctx = canvas.getContext('2d');
            if (ctx) {
              const { w, h, dpr } = sizeRef.current;
              ctx.save();
              ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
              const res = renderTacticalMap(ctx, w, h, {
                mode: p.mode,
                battle: p.battle,
                overlay: p.overlay,
                singleFilters: p.singleFilters,
                overlayFilters: p.overlayFilters,
                currentTime: currentTimeRef.current,
                camera: cameraRef.current,
                mapImage: p.mapImage,
                mapImageBounds: p.mapImageBounds,
                cursorScreen: cursorRef.current,
                heatmapCache: heatmapCacheRef.current,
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
      !battle.is_server_replay;

    const showEmptyState =
      !loading &&
      ((mode === 'single' && !battle) || (mode === 'overlay' && !overlay));

    return (
      <div className="map-stage" ref={containerRef}>
        <canvas ref={canvasRef} className="tactical-canvas" />

        {/* Top-right floating zoom & reset controls */}
        <div className="map-floating-controls">
          <button
            type="button"
            className="map-ctrl-btn"
            title="Приблизить"
            onClick={() => {
              const { w, h } = sizeRef.current;
              zoomAtPoint(1.3, w / 2, h / 2);
            }}
          >
            +
          </button>
          <button
            type="button"
            className="map-ctrl-btn"
            title="Отдалить"
            onClick={() => {
              const { w, h } = sizeRef.current;
              zoomAtPoint(1 / 1.3, w / 2, h / 2);
            }}
          >
            −
          </button>
          <button
            type="button"
            className="map-ctrl-btn map-ctrl-reset"
            title="Сбросить масштаб и позицию (Двойной клик)"
            onClick={() => {
              cameraRef.current = { zoom: 1, panX: 0, panY: 0 };
              markDirty();
            }}
          >
            Сброс
          </button>
        </div>

        {/* Client replay honest notice */}
        {showClientWarning && (
          <div className="map-notice-pill map-notice-warn">
            Клиентский реплей — враги вне зоны видимости игрока не записываются сервером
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
              Парсер честно сохранил разобранный заголовок, чанки и пакеты без подделки
              координат. Для полной визуализации траекторий используйте серверный реплей с
              поддерживаемой версией протокола или загрузите демо-бои.
            </p>
            <div className="telemetry-honest-grid">
              <div>
                <span className="meta-k">Карта:</span> {formatMapLabel(battle.level_id)}
              </div>
              <div>
                <span className="meta-k">Режим:</span> {formatBattleTypeLong(battle.battle_type)}
              </div>
              <div>
                <span className="meta-k">Дата:</span> {formatDate(battle.start_time)}
              </div>
              <div>
                <span className="meta-k">Длительность:</span> {formatTime(battle.duration_sec)}
              </div>
              <div>
                <span className="meta-k">Чанков:</span> {battle.telemetry_quality.chunks_count}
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
                  ? 'Выберите реплей в библиотеке слева или нажмите «Импорт реплея», чтобы скачать серверный бой по URL/ID, загрузить .wrpl файлы или создать демо-бои.'
                  : 'Отметьте чекбоксами несколько боёв на одной карте слева (например, avg_poland), чтобы построить тепловую карту врагов и сравнить свои маршруты.'}
              </p>
            </div>
          </div>
        )}
      </div>
    );
  }
);
