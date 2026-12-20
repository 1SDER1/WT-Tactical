import React, { useEffect, useImperativeHandle, useRef } from 'react';
import type {
  AppMode,
  BattleRecord,
  MapMetaResponse,
  MapScale,
  OverlayFilters,
  OverlayResponse,
  SingleBattleFilters,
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
import { CameraState, computeViewportRect, resolveCanvasBounds } from './projection';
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
  mapScale: MapScale;
  onMapScaleChange: (scale: MapScale) => void;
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

const MIN_ZOOM = 0.04;
const MAX_ZOOM = 24;

export const TacticalMapCanvas = React.forwardRef<TacticalMapHandle, TacticalMapCanvasProps>(
  function TacticalMapCanvas(props, ref) {
    const {
      mode,
      mapScale,
      onMapScaleChange,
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
    const heatmapCacheRef = useRef<HeatmapCanvasCache>({
      heatmapRef: null,
      layer: null,
      canvas: null,
    });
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
      const { activeBounds } = resolveCanvasBounds({
        mode: p.mode,
        mapScale: p.mapScale,
        battle: p.battle,
        overlay: p.overlay,
        mapMeta: p.mapMeta,
      });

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

    // Sync time when battle or initialTime changes
    useEffect(() => {
      currentTimeRef.current = initialTime;
      markDirty();
    }, [battle?.session_id, overlay?.level_id, initialTime]);

    // Reset camera when map level, mode, or tank/air scale changes
    const activeLevelId = mode === 'overlay' ? overlay?.level_id : battle?.level_id;
    useEffect(() => {
      cameraRef.current = { zoom: 1, panX: 0, panY: 0 };
      markDirty();
    }, [activeLevelId, mode, mapScale]);

    // Mark dirty whenever visual props change
    useEffect(() => {
      markDirty();
    }, [
      mode,
      mapScale,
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
          const canvas = canvasRef.current;
          if (canvas) {
            const ctx = canvas.getContext('2d');
            if (ctx) {
              const { w, h, dpr } = sizeRef.current;
              ctx.save();
              ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
              const res = renderTacticalMap(ctx, w, h, {
                mode: p.mode,
                mapScale: p.mapScale,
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
        <canvas ref={canvasRef} className="tactical-canvas" />

        {/* Top-left HUD: Tank Scale <-> Aviation Scale switcher + Mission Header Pill */}
        <div className="map-hud-topleft">
          <div className="map-scale-switch" role="group" aria-label="Масштаб карты">
            <button
              type="button"
              className={`map-scale-btn ${mapScale === 'tank' ? 'active' : ''}`}
              onClick={() => onMapScaleChange('tank')}
              title="Танковый масштаб карты"
            >
              Танки
            </button>
            <button
              type="button"
              className={`map-scale-btn ${mapScale === 'air' ? 'active' : ''}`}
              onClick={() => onMapScaleChange('air')}
              title="Авиационный масштаб: аэродромы, вертодромы и полёты авиации"
            >
              Авиация
            </button>
          </div>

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

        {/* Client replay honest notice + 1-click Download Server Replay button */}
        {showClientWarning && battle && (
          <div className="map-notice-pill map-notice-warn">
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
