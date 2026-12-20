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

const SPEEDS = [1, 2, 5, 10];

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

    useImperativeHandle(
      ref,
      () => ({
        setTime(t: number) {
          if (sliderRef.current) {
            sliderRef.current.value = String(t);
          }
          if (currentLabelRef.current) {
            currentLabelRef.current.textContent = formatTime(t);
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
            step={0.5}
            defaultValue={0}
            disabled={disabled}
            onChange={(e) => {
              const val = Number(e.target.value);
              if (currentLabelRef.current) {
                currentLabelRef.current.textContent = formatTime(val);
              }
              onScrub(val);
            }}
          />
        </div>

        <div className="timeline-speeds" role="group" aria-label="Скорость воспроизведения">
          {SPEEDS.map((spd) => (
            <button
              key={spd}
              type="button"
              className={`speed-btn ${playbackSpeed === spd ? 'active' : ''}`}
              disabled={disabled}
              onClick={() => onSpeedChange(spd)}
            >
              {spd}x
            </button>
          ))}
        </div>
      </div>
    );
  }
);
