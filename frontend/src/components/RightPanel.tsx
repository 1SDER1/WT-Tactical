import { useMemo } from 'react';
import type {
  AppMode,
  BattleRecord,
  HeatmapLayer,
  OverlayFilters,
  OverlayResponse,
  PlayerSummary,
  SingleBattleFilters,
} from '../types/api';
import {
  formatDate,
  formatTime,
  formatVehicleName,
  getOverlayTrackColor,
  shortSessionId,
} from '../utils/format';
import { VehicleClassIcon } from './VehicleClassIcon';

interface RightPanelProps {
  mode: AppMode;
  battle: BattleRecord | null;
  singleFilters: SingleBattleFilters;
  onChangeSingleFilters: (patch: Partial<SingleBattleFilters>) => void;
  onTogglePlayerVisibility: (uid: string) => void;
  onSetGroupVisibility: (uids: string[], visible: boolean) => void;
  onJumpToEvent: (t: number) => void;
  overlay: OverlayResponse | null;
  overlayFilters: OverlayFilters;
  overlayCandidatePlayers: string[];
  onChangeOverlayFilters: (patch: Partial<OverlayFilters>) => void;
  onToggleOverlayTrack: (sessionId: string) => void;
}

export function RightPanel({
  mode,
  battle,
  singleFilters,
  onChangeSingleFilters,
  onTogglePlayerVisibility,
  onSetGroupVisibility,
  onJumpToEvent,
  overlay,
  overlayFilters,
  overlayCandidatePlayers,
  onChangeOverlayFilters,
  onToggleOverlayTrack,
}: RightPanelProps) {
  const { targetTeam, allies, enemies } = useMemo(() => {
    if (!battle) {
      return { targetTeam: 1, allies: [] as PlayerSummary[], enemies: [] as PlayerSummary[] };
    }
    const target =
      battle.players.find((p) => p.uid === singleFilters.targetPlayerUid) ?? battle.players[0];
    const tTeam = target?.team ?? 1;
    const al: PlayerSummary[] = [];
    const en: PlayerSummary[] = [];
    for (const p of battle.players) {
      if (p.team === tTeam) al.push(p);
      else en.push(p);
    }
    return { targetTeam: tTeam, allies: al, enemies: en };
  }, [battle, singleFilters.targetPlayerUid]);

  const sortedEvents = useMemo(() => {
    if (!battle?.events) return [];
    return [...battle.events].sort((a, b) => a.t - b.t);
  }, [battle]);

  if (mode === 'overlay') {
    const tracks = overlay?.player_tracks ?? [];
    return (
      <aside className="sidebar sidebar-right">
        <div className="sidebar-header">
          <h2 className="sidebar-title">Слои наложения</h2>
          {overlay && <span className="count-pill">{overlay.battle_count} боёв</span>}
        </div>

        <div className="panel-scroll">
          <section className="panel-section">
            <label className="section-label" htmlFor="overlay-player-input">
              Целевой игрок
            </label>
            <input
              id="overlay-player-input"
              type="text"
              className="input"
              list="overlay-player-suggestions"
              placeholder="Введите ник игрока…"
              value={overlayFilters.playerName}
              onChange={(e) => onChangeOverlayFilters({ playerName: e.target.value })}
            />
            <datalist id="overlay-player-suggestions">
              {overlayCandidatePlayers.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
            <span className="field-hint">
              Траектории этого игрока накладываются поверх тепловой карты.
            </span>
          </section>

          <section className="panel-section">
            <div className="section-label">Тепловая карта (Heatmap)</div>
            <div className="segmented-grid">
              {(
                [
                  ['enemies', 'Враги'],
                  ['allies', 'Союзники'],
                  ['target', 'Целевой игрок'],
                  ['off', 'Выкл'],
                ] as [HeatmapLayer, string][]
              ).map(([layer, label]) => (
                <button
                  key={layer}
                  type="button"
                  className={`seg-btn ${overlayFilters.heatmapLayer === layer ? 'active' : ''}`}
                  onClick={() => onChangeOverlayFilters({ heatmapLayer: layer })}
                >
                  {label}
                </button>
              ))}
            </div>

            {overlayFilters.heatmapLayer !== 'off' && (
              <div className="slider-row">
                <div className="slider-row-head">
                  <span>Прозрачность слоя</span>
                  <span className="mono-val">
                    {Math.round(overlayFilters.heatmapOpacity * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  className="range-input"
                  min={0.1}
                  max={1}
                  step={0.05}
                  value={overlayFilters.heatmapOpacity}
                  onChange={(e) =>
                    onChangeOverlayFilters({ heatmapOpacity: Number(e.target.value) })
                  }
                />
              </div>
            )}
          </section>

          <section className="panel-section">
            <div className="section-label">Сторона спауна</div>
            <div className="segmented-3">
              {(
                [
                  [0, 'Все спауны'],
                  [1, 'Команда 1'],
                  [2, 'Команда 2'],
                ] as [0 | 1 | 2, string][]
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  className={`seg-btn ${overlayFilters.teamFilter === val ? 'active' : ''}`}
                  onClick={() => onChangeOverlayFilters({ teamFilter: val })}
                >
                  {label}
                </button>
              ))}
            </div>
          </section>

          <section className="panel-section">
            <div className="section-label">Временное окно боя</div>
            <div className="time-window-inputs">
              <label className="mini-field">
                <span>От (мин)</span>
                <input
                  type="number"
                  className="input input-sm"
                  min={0}
                  max={60}
                  step={0.5}
                  value={overlayFilters.tMinMin}
                  onChange={(e) =>
                    onChangeOverlayFilters({ tMinMin: Math.max(0, Number(e.target.value) || 0) })
                  }
                />
              </label>
              <label className="mini-field">
                <span>До (мин)</span>
                <input
                  type="number"
                  className="input input-sm"
                  min={0.5}
                  max={60}
                  step={0.5}
                  value={overlayFilters.tMaxMin}
                  onChange={(e) =>
                    onChangeOverlayFilters({
                      tMaxMin: Math.max(0.5, Number(e.target.value) || 15),
                    })
                  }
                />
              </label>
            </div>
            <div className="preset-chips">
              <button
                type="button"
                className="chip-btn"
                onClick={() => onChangeOverlayFilters({ tMinMin: 0, tMaxMin: 3 })}
              >
                0–3 мин (Разъезд)
              </button>
              <button
                type="button"
                className="chip-btn"
                onClick={() => onChangeOverlayFilters({ tMinMin: 0, tMaxMin: 5 })}
              >
                0–5 мин
              </button>
              <button
                type="button"
                className="chip-btn"
                onClick={() => onChangeOverlayFilters({ tMinMin: 3, tMaxMin: 10 })}
              >
                3–10 мин (Мидгейм)
              </button>
              <button
                type="button"
                className="chip-btn"
                onClick={() => onChangeOverlayFilters({ tMinMin: 0, tMaxMin: 25 })}
              >
                Весь бой
              </button>
            </div>
          </section>

          <section className="panel-section">
            <div className="section-label">Отображение на карте</div>
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={overlayFilters.showEvents}
                onChange={(e) => onChangeOverlayFilters({ showEvents: e.target.checked })}
              />
              <span>Маркеры килов / смертей / захватов</span>
            </label>
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={overlayFilters.showZones}
                onChange={(e) => onChangeOverlayFilters({ showZones: e.target.checked })}
              />
              <span>Зоны A/B/C и спауны</span>
            </label>
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={overlayFilters.showBarriers}
                onChange={(e) => onChangeOverlayFilters({ showBarriers: e.target.checked })}
              />
              <span>Барьеры зоны боя</span>
            </label>
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={overlayFilters.showAirBases}
                onChange={(e) => onChangeOverlayFilters({ showAirBases: e.target.checked })}
              />
              <span>Аэродромы и вертодромы</span>
            </label>
          </section>

          <section className="panel-section">
            <div className="section-header-row">
              <span className="section-label">Траектории по боям</span>
              <span className="count-muted">{tracks.length}</span>
            </div>
            {tracks.length === 0 ? (
              <div className="muted-empty">
                Выберите бои слева и укажите ник целевого игрока для сравнения маршрутов.
              </div>
            ) : (
              <div className="checklist">
                {tracks.map((tr, idx) => {
                  const visible = !overlayFilters.hiddenSessionIds[tr.session_id];
                  const color = getOverlayTrackColor(idx);
                  return (
                    <label key={tr.session_id} className="overlay-track-item">
                      <input
                        type="checkbox"
                        checked={visible}
                        onChange={() => onToggleOverlayTrack(tr.session_id)}
                      />
                      <span className="color-swatch" style={{ backgroundColor: color }} />
                      <div className="overlay-track-meta">
                        <div className="overlay-track-top">
                          <span className="mono-val">{shortSessionId(tr.session_id)}</span>
                          <span className="team-mini">К{tr.team}</span>
                        </div>
                        <div className="overlay-track-sub">
                          {formatDate(tr.start_time)} · {tr.points.length} точек
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </aside>
    );
  }

  // Single Battle Mode
  return (
    <aside className="sidebar sidebar-right">
      <div className="sidebar-header">
        <h2 className="sidebar-title">Фильтры, слои и события</h2>
      </div>

      {!battle ? (
        <div className="sidebar-empty">Выберите бой слева, чтобы настроить слои и игроков.</div>
      ) : (
        <div className="panel-scroll">
          <section className="panel-section">
            <label className="section-label" htmlFor="single-target-player">
              Целевой игрок
            </label>
            <select
              id="single-target-player"
              className="select"
              value={singleFilters.targetPlayerUid}
              onChange={(e) => onChangeSingleFilters({ targetPlayerUid: e.target.value })}
            >
              {battle.players.map((p) => (
                <option key={p.uid} value={p.uid}>
                  {p.name} (К{p.team} · {p.kills}/{p.deaths})
                </option>
              ))}
            </select>
          </section>

          <section className="panel-section">
            <div className="section-label">Быстрые слои</div>
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={singleFilters.onlyTarget}
                onChange={(e) => onChangeSingleFilters({ onlyTarget: e.target.checked })}
              />
              <span>Только целевой игрок</span>
            </label>
            <label className={`toggle-row ${singleFilters.onlyTarget ? 'disabled' : ''}`}>
              <input
                type="checkbox"
                checked={singleFilters.showAllies}
                disabled={singleFilters.onlyTarget}
                onChange={(e) => onChangeSingleFilters({ showAllies: e.target.checked })}
              />
              <span className="dot dot-ally" />
              <span>Союзники (К{targetTeam})</span>
            </label>
            <label className={`toggle-row ${singleFilters.onlyTarget ? 'disabled' : ''}`}>
              <input
                type="checkbox"
                checked={singleFilters.showEnemies}
                disabled={singleFilters.onlyTarget}
                onChange={(e) => onChangeSingleFilters({ showEnemies: e.target.checked })}
              />
              <span className="dot dot-enemy" />
              <span>Враги (К{targetTeam === 1 ? 2 : 1})</span>
            </label>
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={singleFilters.showLookCones}
                onChange={(e) => onChangeSingleFilters({ showLookCones: e.target.checked })}
              />
              <span>
                Конусы взгляда
                {!battle.telemetry_quality.has_look_angles && (
                  <em className="inline-note"> (нет данных)</em>
                )}
              </span>
            </label>
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={singleFilters.showEvents}
                onChange={(e) => onChangeSingleFilters({ showEvents: e.target.checked })}
              />
              <span>События (килы / смерти)</span>
            </label>
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={singleFilters.showWrecks}
                onChange={(e) => onChangeSingleFilters({ showWrecks: e.target.checked })}
              />
              <span>Трупы техники (подбитые)</span>
            </label>
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={singleFilters.showZones}
                onChange={(e) => onChangeSingleFilters({ showZones: e.target.checked })}
              />
              <span>Зоны A/B/C</span>
            </label>
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={singleFilters.showBarriers}
                onChange={(e) => onChangeSingleFilters({ showBarriers: e.target.checked })}
              />
              <span>Барьеры зоны боя</span>
            </label>
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={singleFilters.showAirBases}
                onChange={(e) => onChangeSingleFilters({ showAirBases: e.target.checked })}
              />
              <span>Аэродромы и вертодромы</span>
            </label>

            <div className="trail-mode-row">
              <span className="trail-label">Режим следа:</span>
              <div className="segmented-2">
                <button
                  type="button"
                  className={`seg-btn ${singleFilters.trailMode === 'full' ? 'active' : ''}`}
                  onClick={() => onChangeSingleFilters({ trailMode: 'full' })}
                >
                  Весь
                </button>
                <button
                  type="button"
                  className={`seg-btn ${singleFilters.trailMode === 'tail90' ? 'active' : ''}`}
                  onClick={() => onChangeSingleFilters({ trailMode: 'tail90' })}
                >
                  Хвост 90с
                </button>
              </div>
            </div>
          </section>

          {/* Per-player checklist: Allies */}
          <section className="panel-section">
            <div className="section-header-row">
              <span className="section-label text-ally">Союзники ({allies.length})</span>
              <div className="mini-actions">
                <button
                  type="button"
                  className="btn-link"
                  onClick={() =>
                    onSetGroupVisibility(
                      allies.map((p) => p.uid),
                      true
                    )
                  }
                >
                  Все
                </button>
                <button
                  type="button"
                  className="btn-link btn-link-muted"
                  onClick={() =>
                    onSetGroupVisibility(
                      allies
                        .filter((p) => p.uid !== singleFilters.targetPlayerUid)
                        .map((p) => p.uid),
                      false
                    )
                  }
                >
                  Скрыть
                </button>
              </div>
            </div>
            <div className="checklist">
              {allies.map((p) => {
                const isTarget = p.uid === singleFilters.targetPlayerUid;
                const checked = !singleFilters.hiddenPlayerUids[p.uid];
                const primaryClass = p.vehicle_class || p.vehicle_classes?.[0];
                return (
                  <label
                    key={p.uid}
                    className={`player-row ${isTarget ? 'player-row-target' : ''}`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => onTogglePlayerVisibility(p.uid)}
                    />
                    <VehicleClassIcon
                      vehicleClass={primaryClass}
                      color={isTarget ? '#f59e0b' : '#38bdf8'}
                      size={16}
                    />
                    <div className="player-info">
                      <div className="player-name-line">
                        <span className="player-name">{p.name}</span>
                        <span className="player-kd">
                          {p.kills}/{p.deaths}
                        </span>
                      </div>
                      <div className="player-veh">
                        {p.vehicles?.length ? formatVehicleName(p.vehicles[0]) : '—'}
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
          </section>

          {/* Per-player checklist: Enemies */}
          <section className="panel-section">
            <div className="section-header-row">
              <span className="section-label text-enemy">Враги ({enemies.length})</span>
              <div className="mini-actions">
                <button
                  type="button"
                  className="btn-link"
                  onClick={() =>
                    onSetGroupVisibility(
                      enemies.map((p) => p.uid),
                      true
                    )
                  }
                >
                  Все
                </button>
                <button
                  type="button"
                  className="btn-link btn-link-muted"
                  onClick={() =>
                    onSetGroupVisibility(
                      enemies.map((p) => p.uid),
                      false
                    )
                  }
                >
                  Скрыть
                </button>
              </div>
            </div>
            <div className="checklist">
              {enemies.map((p) => {
                const checked = !singleFilters.hiddenPlayerUids[p.uid];
                const primaryClass = p.vehicle_class || p.vehicle_classes?.[0];
                return (
                  <label key={p.uid} className="player-row">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => onTogglePlayerVisibility(p.uid)}
                    />
                    <VehicleClassIcon vehicleClass={primaryClass} color="#ef4444" size={16} />
                    <div className="player-info">
                      <div className="player-name-line">
                        <span className="player-name">{p.name}</span>
                        <span className="player-kd">
                          {p.kills}/{p.deaths}
                        </span>
                      </div>
                      <div className="player-veh">
                        {p.vehicles?.length ? formatVehicleName(p.vehicles[0]) : '—'}
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
          </section>

          {/* Clickable Events feed */}
          <section className="panel-section">
            <div className="section-header-row">
              <span className="section-label">Лента событий</span>
              <span className="count-muted">{sortedEvents.length}</span>
            </div>
            {sortedEvents.length === 0 ? (
              <div className="muted-empty">События в этом реплее отсутствуют.</div>
            ) : (
              <div className="events-feed">
                {sortedEvents.map((ev, idx) => (
                  <button
                    key={`${ev.t}-${ev.type}-${idx}`}
                    type="button"
                    className={`event-item event-${ev.type}`}
                    onClick={() => onJumpToEvent(ev.t)}
                    title="Нажмите, чтобы перейти к этому моменту на таймлайне"
                  >
                    <span className="event-time">{formatTime(ev.t)}</span>
                    <div className="event-body">
                      <div className="event-main">
                        {ev.type === 'kill' && (
                          <>
                            <span className="ev-badge ev-kill">КИЛЛ</span>
                            <span>
                              {ev.actor_name || '?'} → {ev.target_name || '?'}
                            </span>
                          </>
                        )}
                        {ev.type === 'death' && (
                          <>
                            <span className="ev-badge ev-death">СМЕРТЬ</span>
                            <span>
                              {ev.target_name || '?'} от {ev.actor_name || '?'}
                            </span>
                          </>
                        )}
                        {ev.type === 'capture' && (
                          <>
                            <span className="ev-badge ev-cap">ЗАХВАТ</span>
                            <span>
                              {ev.actor_name ? `${ev.actor_name} · ` : ''}
                              {ev.text || 'Точка захвачена'}
                            </span>
                          </>
                        )}
                        {ev.type !== 'kill' && ev.type !== 'death' && ev.type !== 'capture' && (
                          <>
                            <span className="ev-badge ev-other">{ev.type}</span>
                            <span>{ev.text || ev.actor_name || 'Событие'}</span>
                          </>
                        )}
                      </div>
                      {ev.weapon && <div className="event-sub">{ev.weapon}</div>}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </aside>
  );
}
