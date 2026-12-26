import React, { useImperativeHandle, useRef } from 'react';
import { formatTime } from '../utils/format';

export interface TimelineBarHandle {
  setTime: (t: number) => void;
}

export interface TimelineTickEvent {
  t: number;
  type: string;
  is_target_victim?: boolean;
}

interface TimelineBarProps {
  durationSec: number;
  isPlaying: boolean;
  playbackSpeed: number;
  events: TimelineTickEvent[];
  disabled: boolean;
  onTogglePlay: () => void;
  onSpeedChange: (speed: number) => void;
  onScrub: (t: number) => void;
}

const MIN_SPEED = 0.01;
const MAX_SPEED = 10;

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
    },
    ref
  ) {
    const sliderRef = useRef<HTMLInputElement | null>(null);
    const currentLabelRef = useRef<HTMLSpanElement | null>(null);
    const playbackSpeedRef = useRef<number>(playbackSpeed);
    playbackSpeedRef.current = playbackSpeed;

    useImperativeHandle(
      ref,
      () => ({
        setTime(t: number) {
          if (sliderRef.current) {
            sliderRef.current.value = String(t);
          }
          if (currentLabelRef.current) {
            currentLabelRef.current.textContent = formatScrubberTime(t, playbackSpeedRef.current);
          }
        },
      }),
      []
    );

    const safeDuration = Math.max(1, durationSec || 0);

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
              if (currentLabelRef.current) {
                currentLabelRef.current.textContent = formatScrubberTime(
                  val,
                  playbackSpeedRef.current
                );
              }
              onScrub(val);
            }}
          />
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
