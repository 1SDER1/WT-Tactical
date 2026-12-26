import React, {
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { AppMode, BattleRecord, OverlayResponse } from '../types/api';
import { formatTime } from '../utils/format';

export interface TimelineBarHandle {
  setTime: (t: number) => void;
}

export interface TimelineTickEvent {
  t: number;
  type: string;
  is_target_victim?: boolean;
}

export interface TimelineBarProps {
  durationSec: number;
  isPlaying: boolean;
  playbackSpeed: number;
  events: TimelineTickEvent[];
  disabled: boolean;
  onTogglePlay: () => void;
  onSpeedChange: (speed: number) => void;
  onScrub: (t: number) => void;
  mode?: AppMode;
  battle?: BattleRecord | null;
  overlay?: OverlayResponse | null;
  targetTeam?: number;
}

const MIN_SPEED = 0.01;
const MAX_SPEED = 10;

const BINS = 96;
const SVG_W = 960;
const SVG_H = 32;
const Y_TOP = 3;
const Y_BOTTOM = 30.5;
const Y_SPAN = Y_BOTTOM - Y_TOP;

interface ZoneStripSpan {
  startBin: number;
  endBin: number;
  team: number; // 1 = ally majority, 2 = enemy majority
}

interface MomentumData {
  hasChartData: boolean;
  isOverlay: boolean;
  allyAlive: number[];
  enemyAlive: number[];
  maxCount: number;
  allyLine: string;
  allyArea: string;
  enemyLine: string;
  enemyArea: string;
  zoneStrip: ZoneStripSpan[];
}

interface HoverInfo {
  bin: number;
  time: number;
  pct: number;
}

export function sliderPosToSpeed(pos: number): number {
  const clampedPos = Math.max(0, Math.min(1000, pos));
  const raw = MIN_SPEED * Math.pow(MAX_SPEED / MIN_SPEED, clampedPos / 1000);
  if (Math.abs(raw - 1) < 0.035) return 1;
  if (raw < 0.1) return Math.max(MIN_SPEED, Math.round(raw * 100) / 100);
  if (raw < 1) return Math.round(raw * 100) / 100;
  if (raw < 10) return Math.round(raw * 10) / 10;
  return MAX_SPEED;
}

export function speedToSliderPos(speed: number): number {
  const safe = Math.max(MIN_SPEED, Math.min(MAX_SPEED, Number.isFinite(speed) ? speed : 1));
  const pos = Math.round((Math.log(safe / MIN_SPEED) / Math.log(MAX_SPEED / MIN_SPEED)) * 1000);
  return Math.max(0, Math.min(1000, pos));
}

export function formatSpeed(speed: number): string {
  const safe = Math.max(MIN_SPEED, Math.min(MAX_SPEED, Number.isFinite(speed) ? speed : 1));
  if (safe < 0.1) return `${safe.toFixed(2)}x`;
  if (safe < 1) return `${safe.toFixed(2).replace(/0$/, '')}x`;
  if (safe < 10) return `${Number.isInteger(safe) ? safe : safe.toFixed(1)}x`;
  return '10x';
}

function formatScrubberTime(t: number, speed: number): string {
  const base = formatTime(t);
  if (speed < 0.5) {
    const safeT = Number.isFinite(t) && t >= 0 ? t : 0;
    const tenths = Math.floor((safeT % 1) * 10) % 10;
    return `${base}.${tenths}`;
  }
  return base;
}

function buildSeriesPaths(values: number[], maxCount: number): { line: string; area: string } {
  let line = '';
  for (let i = 0; i < BINS; i++) {
    const x = ((i / (BINS - 1)) * SVG_W).toFixed(1);
    const y = (Y_BOTTOM - (values[i] / maxCount) * Y_SPAN).toFixed(1);
    line += i === 0 ? `M${x} ${y}` : ` L${x} ${y}`;
  }
  const area = `M0 ${Y_BOTTOM} ${line.replace(/^M/, 'L')} L${SVG_W} ${Y_BOTTOM} Z`;
  return { line, area };
}

const EMPTY_MOMENTUM: MomentumData = {
  hasChartData: false,
  isOverlay: false,
  allyAlive: [],
  enemyAlive: [],
  maxCount: 1,
  allyLine: '',
  allyArea: '',
  enemyLine: '',
  enemyArea: '',
  zoneStrip: [],
};

export const TimelineBar = React.forwardRef<TimelineBarHandle, TimelineBarProps>(
  function TimelineBar(
    {
      durationSec,
      isPlaying,
      playbackSpeed,
      events,
      disabled,
      onTogglePlay,
      onSpeedChange,
      onScrub,
      mode = 'single',
      battle = null,
      overlay = null,
      targetTeam = 1,
    },
    ref
  ) {
    const sliderRef = useRef<HTMLInputElement | null>(null);
    const currentLabelRef = useRef<HTMLSpanElement | null>(null);
    const playheadRef = useRef<HTMLDivElement | null>(null);
    const chartWrapRef = useRef<HTMLDivElement | null>(null);

    const lastTimeRef = useRef<number>(0);
    const isDraggingRef = useRef<boolean>(false);

    const hasValidDuration = Number.isFinite(durationSec) && durationSec > 0;
    const safeDuration = Math.max(1, hasValidDuration ? durationSec : 0);

    const playbackSpeedRef = useRef<number>(playbackSpeed);
    playbackSpeedRef.current = playbackSpeed;
    const safeDurationRef = useRef<number>(safeDuration);
    safeDurationRef.current = safeDuration;

    const [hoverInfo, setHoverInfo] = useState<HoverInfo | null>(null);

    const gradBaseId = useId().replace(/:/g, '');
    const allyGradId = `momentum-ally-${gradBaseId}`;
    const enemyGradId = `momentum-enemy-${gradBaseId}`;

    const myTeam = targetTeam === 2 ? 2 : 1;

    const momentum = useMemo<MomentumData>(() => {
      if (!hasValidDuration) return EMPTY_MOMENTUM;

      const isOverlay = mode === 'overlay';
      const allyAlive = new Array<number>(BINS).fill(0);
      const enemyAlive = new Array<number>(BINS).fill(0);
      const zoneStrip: ZoneStripSpan[] = [];
      const scale = (BINS - 1) / safeDuration;

      if (!isOverlay && battle) {
        const tracks = battle.tracks ?? {};
        const players = battle.players ?? [];
        const playerMask = new Uint8Array(BINS);

        for (let pIdx = 0; pIdx < players.length; pIdx++) {
          const p = players[pIdx];
          const pts = tracks[p.uid];
          if (!pts || pts.length === 0) continue;

          const targetArr = p.team === myTeam ? allyAlive : enemyAlive;
          playerMask.fill(0);

          let segStart = -1;
          let segEnd = -1;
          let segV = -1;

          const markInterval = (t0: number, t1: number) => {
            if (t1 < 0 || t0 > safeDuration) return;
            const ct0 = Math.max(0, t0);
            const ct1 = Math.min(safeDuration, t1);
            const b0 = Math.max(0, Math.min(BINS - 1, Math.round(ct0 * scale)));
            const b1 = Math.max(0, Math.min(BINS - 1, Math.round(ct1 * scale)));
            for (let b = b0; b <= b1; b++) {
              if (playerMask[b] === 0) {
                playerMask[b] = 1;
                targetArr[b]++;
              }
            }
          };

          for (let i = 0; i < pts.length; i++) {
            const pt = pts[i];
            if (!pt.alive) {
              if (segStart >= 0) {
                markInterval(segStart, segEnd);
                segStart = -1;
              }
              continue;
            }
            if (segStart < 0) {
              segStart = pt.t;
              segEnd = pt.t;
              segV = pt.v;
            } else if (pt.v !== segV || pt.t - segEnd > 25 || pt.t < segEnd) {
              markInterval(segStart, segEnd);
              segStart = pt.t;
              segEnd = pt.t;
              segV = pt.v;
            } else {
              segEnd = pt.t;
            }
          }
          if (segStart >= 0) {
            markInterval(segStart, segEnd);
          }
        }

        const captureZones = (battle.zones ?? []).filter((z) => z.kind === 'capture');
        if (captureZones.length > 0 && battle.zone_states && battle.zone_states.length > 0) {
          const owners = new Map<string, number>();
          for (const z of captureZones) {
            owners.set(z.id, z.team ?? 0);
          }
          const sortedStates = [...battle.zone_states].sort((a, b) => a.t - b.t);
          let zsIdx = 0;
          const binDominant = new Int8Array(BINS);

          for (let i = 0; i < BINS; i++) {
            const tBin = (i / (BINS - 1)) * safeDuration;
            while (zsIdx < sortedStates.length && sortedStates[zsIdx].t <= tBin) {
              const zs = sortedStates[zsIdx];
              if (owners.has(zs.zone_id)) {
                owners.set(zs.zone_id, zs.team);
              }
              zsIdx++;
            }
            let allyZones = 0;
            let enemyZones = 0;
            for (const team of owners.values()) {
              if (team === myTeam) allyZones++;
              else if (team !== 0) enemyZones++;
            }
            if (allyZones > enemyZones) binDominant[i] = 1;
            else if (enemyZones > allyZones) binDominant[i] = 2;
          }

          let spanStart = -1;
          let spanTeam = 0;
          for (let i = 0; i < BINS; i++) {
            const d = binDominant[i];
            if (d !== spanTeam) {
              if (spanTeam !== 0 && spanStart >= 0) {
                zoneStrip.push({ startBin: spanStart, endBin: i - 1, team: spanTeam });
              }
              spanStart = i;
              spanTeam = d;
            }
          }
          if (spanTeam !== 0 && spanStart >= 0) {
            zoneStrip.push({ startBin: spanStart, endBin: BINS - 1, team: spanTeam });
          }
        }
      } else if (isOverlay && overlay) {
        const tracks = overlay.player_tracks ?? [];
        const battleRanges = new Map<string, [number, number]>();

        for (let idx = 0; idx < tracks.length; idx++) {
          const tr = tracks[idx];
          const pts = tr.points;
          if (!pts || pts.length === 0) continue;
          const firstT = pts[0].t;
          const lastT = pts[pts.length - 1].t;
          const key = tr.session_id || `__tr_${idx}`;
          const existing = battleRanges.get(key);
          if (existing) {
            if (firstT < existing[0]) existing[0] = firstT;
            if (lastT > existing[1]) existing[1] = lastT;
          } else {
            battleRanges.set(key, [firstT, lastT]);
          }
        }

        for (const [firstT, lastT] of battleRanges.values()) {
          if (lastT < 0 || firstT > safeDuration) continue;
          const ct0 = Math.max(0, firstT);
          const ct1 = Math.min(safeDuration, lastT);
          const b0 = Math.max(0, Math.min(BINS - 1, Math.round(ct0 * scale)));
          const b1 = Math.max(0, Math.min(BINS - 1, Math.round(ct1 * scale)));
          for (let b = b0; b <= b1; b++) {
            allyAlive[b]++;
          }
        }

        const ovEvents = overlay.events ?? [];
        for (let i = 0; i < ovEvents.length; i++) {
          const ev = ovEvents[i];
          if (ev.type !== 'kill' && ev.type !== 'death') continue;
          if (ev.t < 0 || ev.t > safeDuration) continue;
          const b = Math.max(0, Math.min(BINS - 1, Math.round(ev.t * scale)));
          enemyAlive[b]++;
        }
      } else {
        return EMPTY_MOMENTUM;
      }

      let maxVal = 0;
      for (let i = 0; i < BINS; i++) {
        if (allyAlive[i] > maxVal) maxVal = allyAlive[i];
        if (enemyAlive[i] > maxVal) maxVal = enemyAlive[i];
      }

      if (maxVal === 0) {
        return EMPTY_MOMENTUM;
      }

      const maxCount = Math.max(1, maxVal);
      const allyPaths = buildSeriesPaths(allyAlive, maxCount);
      const enemyPaths = buildSeriesPaths(enemyAlive, maxCount);

      return {
        hasChartData: true,
        isOverlay,
        allyAlive,
        enemyAlive,
        maxCount,
        allyLine: allyPaths.line,
        allyArea: allyPaths.area,
        enemyLine: enemyPaths.line,
        enemyArea: enemyPaths.area,
        zoneStrip,
      };
    }, [battle, overlay, mode, safeDuration, hasValidDuration, myTeam]);

    const showMomentumChart = !disabled && hasValidDuration && momentum.hasChartData;

    const applyTimeToDom = (t: number) => {
      lastTimeRef.current = t;
      if (sliderRef.current) {
        sliderRef.current.value = String(t);
      }
      if (currentLabelRef.current) {
        currentLabelRef.current.textContent = formatScrubberTime(t, playbackSpeedRef.current);
      }
      if (playheadRef.current) {
        const pct = Math.max(0, Math.min(100, (t / safeDurationRef.current) * 100));
        playheadRef.current.style.left = `${pct}%`;
      }
    };

    useImperativeHandle(
      ref,
      () => ({
        setTime(t: number) {
          applyTimeToDom(t);
        },
      }),
      []
    );

    useLayoutEffect(() => {
      if (!playheadRef.current) return;
      const pct = Math.max(0, Math.min(100, (lastTimeRef.current / safeDuration) * 100));
      playheadRef.current.style.left = `${pct}%`;
    }, [showMomentumChart, safeDuration]);

    const pointerToChartPos = (clientX: number): HoverInfo | null => {
      const el = chartWrapRef.current;
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return null;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return {
        bin: Math.max(0, Math.min(BINS - 1, Math.round(ratio * (BINS - 1)))),
        time: ratio * safeDuration,
        pct: ratio * 100,
      };
    };

    const handleChartPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || disabled) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      isDraggingRef.current = true;
      const pos = pointerToChartPos(e.clientX);
      if (!pos) return;
      setHoverInfo(pos);
      applyTimeToDom(pos.time);
      onScrub(pos.time);
    };

    const handleChartPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      const pos = pointerToChartPos(e.clientX);
      if (!pos) return;
      setHoverInfo(pos);
      if (isDraggingRef.current) {
        applyTimeToDom(pos.time);
        onScrub(pos.time);
      }
    };

    const handleChartPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isDraggingRef.current) return;
      isDraggingRef.current = false;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    };

    const handleChartPointerLeave = () => {
      if (!isDraggingRef.current) {
        setHoverInfo(null);
      }
    };

    const enemyColor = momentum.isOverlay ? '#f59e0b' : '#ef4444';
    const allyLabel = momentum.isOverlay ? 'Бои' : myTeam === 2 ? 'К2' : 'К1';
    const enemyLabel = momentum.isOverlay ? 'События' : myTeam === 2 ? 'К1' : 'К2';

    let tooltipStyle: React.CSSProperties | undefined;
    if (hoverInfo) {
      if (hoverInfo.pct < 16) {
        tooltipStyle = { left: '0%', transform: 'translateX(0%)' };
      } else if (hoverInfo.pct > 84) {
        tooltipStyle = { left: '100%', transform: 'translateX(-100%)' };
      } else {
        tooltipStyle = { left: `${hoverInfo.pct}%`, transform: 'translateX(-50%)' };
      }
    }

    return (
      <div className="timeline-bar">
        <button
          type="button"
          className={`timeline-play-btn ${isPlaying ? 'playing' : ''}`}
          onClick={onTogglePlay}
          disabled={disabled}
          title="Воспроизведение / Пауза (Пробел)"
        >
          {isPlaying ? '❚❚' : '▶'}
        </button>

        <div className="timeline-time-readout">
          <span ref={currentLabelRef} className="time-current">
            00:00
          </span>
          <span className="time-sep">/</span>
          <span className="time-total">{formatTime(durationSec)}</span>
        </div>

        <div className="timeline-center-col">
          {showMomentumChart && (
            <div
              ref={chartWrapRef}
              className="momentum-chart-wrap"
              onPointerDown={handleChartPointerDown}
              onPointerMove={handleChartPointerMove}
              onPointerUp={handleChartPointerUp}
              onPointerCancel={handleChartPointerUp}
              onPointerLeave={handleChartPointerLeave}
              title="График хода боя (нажмите или перетащите для перемотки)"
            >
              <svg
                viewBox={`0 0 ${SVG_W} ${SVG_H}`}
                preserveAspectRatio="none"
                className="momentum-svg"
                aria-hidden="true"
              >
                <defs>
                  <linearGradient id={allyGradId} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.28" />
                    <stop offset="100%" stopColor="#38bdf8" stopOpacity="0.02" />
                  </linearGradient>
                  <linearGradient id={enemyGradId} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={enemyColor} stopOpacity="0.26" />
                    <stop offset="100%" stopColor={enemyColor} stopOpacity="0.02" />
                  </linearGradient>
                </defs>

                {momentum.zoneStrip.map((span) => {
                  const x1 = (span.startBin / (BINS - 1)) * SVG_W;
                  const x2 = Math.min(SVG_W, ((span.endBin + 1) / (BINS - 1)) * SVG_W);
                  return (
                    <rect
                      key={`${span.startBin}-${span.team}`}
                      x={x1.toFixed(1)}
                      y="0.5"
                      width={Math.max(2, x2 - x1).toFixed(1)}
                      height="2"
                      fill={span.team === 1 ? '#38bdf8' : '#ef4444'}
                      fillOpacity="0.72"
                    />
                  );
                })}

                <path d={momentum.enemyArea} fill={`url(#${enemyGradId})`} />
                <path d={momentum.allyArea} fill={`url(#${allyGradId})`} />
                <path
                  d={momentum.enemyLine}
                  fill="none"
                  stroke={enemyColor}
                  strokeWidth="1.5"
                  vectorEffect="non-scaling-stroke"
                />
                <path
                  d={momentum.allyLine}
                  fill="none"
                  stroke="#38bdf8"
                  strokeWidth="1.5"
                  vectorEffect="non-scaling-stroke"
                />
              </svg>

              <div className="momentum-legend" aria-hidden="true">
                <span className="momentum-legend-item">
                  <span className="momentum-dot momentum-dot-ally" />
                  {allyLabel}
                </span>
                <span className="momentum-legend-item">
                  <span
                    className={`momentum-dot ${
                      momentum.isOverlay ? 'momentum-dot-amber' : 'momentum-dot-enemy'
                    }`}
                  />
                  {enemyLabel}
                </span>
              </div>

              {hoverInfo && (
                <div
                  className="momentum-hover-line"
                  style={{ left: `${hoverInfo.pct}%` }}
                  aria-hidden="true"
                />
              )}

              <div ref={playheadRef} className="momentum-playhead" aria-hidden="true" />

              {hoverInfo && (
                <div className="momentum-tooltip" style={tooltipStyle}>
                  {momentum.isOverlay
                    ? `${formatTime(hoverInfo.time)} · Активных боёв: ${
                        momentum.allyAlive[hoverInfo.bin]
                      } · Событий: ${momentum.enemyAlive[hoverInfo.bin]}`
                    : `${formatTime(hoverInfo.time)} · Союзн: ${
                        momentum.allyAlive[hoverInfo.bin]
                      } · Враги: ${momentum.enemyAlive[hoverInfo.bin]}`}
                </div>
              )}
            </div>
          )}

          <div className="timeline-scrubber-wrap">
            <div className="timeline-event-ticks" aria-hidden="true">
              {events.map((ev, idx) => {
                if (ev.type !== 'kill' && ev.type !== 'death' && ev.type !== 'capture') return null;
                const tickKind = ev.type === 'kill' && ev.is_target_victim ? 'death' : ev.type;
                const pct = Math.max(0, Math.min(100, (ev.t / safeDuration) * 100));
                return (
                  <span
                    key={`${ev.t}-${idx}`}
                    className={`timeline-tick tick-${tickKind}`}
                    style={{ left: `${pct}%` }}
                  />
                );
              })}
            </div>
            <input
              ref={sliderRef}
              type="range"
              className="timeline-slider"
              min={0}
              max={safeDuration}
              step={0.05}
              defaultValue={0}
              disabled={disabled}
              onChange={(e) => {
                const val = Number(e.target.value);
                lastTimeRef.current = val;
                if (currentLabelRef.current) {
                  currentLabelRef.current.textContent = formatScrubberTime(
                    val,
                    playbackSpeedRef.current
                  );
                }
                if (playheadRef.current) {
                  const pct = Math.max(0, Math.min(100, (val / safeDurationRef.current) * 100));
                  playheadRef.current.style.left = `${pct}%`;
                }
                onScrub(val);
              }}
            />
          </div>
        </div>

        <div className="timeline-speed-control" role="group" aria-label="Скорость воспроизведения">
          <span className="speed-label" title="Скорость воспроизведения">
            Скор.
          </span>
          <span className="speed-bound">0.01x</span>
          <input
            type="range"
            className="speed-slider"
            min={0}
            max={1000}
            step={1}
            value={speedToSliderPos(playbackSpeed)}
            disabled={disabled}
            onChange={(e) => onSpeedChange(sliderPosToSpeed(Number(e.target.value)))}
            onDoubleClick={() => onSpeedChange(1)}
            aria-label="Скорость воспроизведения от 0.01x до 10x"
          />
          <span className="speed-bound">10x</span>
          <button
            type="button"
            className="speed-readout-btn"
            onClick={() => onSpeedChange(1)}
            disabled={disabled}
            title="Скорость воспроизведения (нажмите для сброса на 1x)"
          >
            {formatSpeed(playbackSpeed)}
          </button>
        </div>
      </div>
    );
  }
);
