import { useEffect, useMemo, useState } from 'react';
import type {
  AppMode,
  BattleRecord,
  HeatmapLayer,
  OverlayFilters,
  OverlayResponse,
  OverlayTrailMode,
  PlayerSummary,
  SingleBattleFilters,
  TrailMode,
} from '../types/api';
import {
  formatDate,
  formatMissionMode,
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
  onSoloOverlayTrack: (sessionId: string) => void;
  onShowAllOverlayTracks: () => void;
  onOpenBattle: (sessionId: string) => void;
}

interface ShotSubfilterChipsProps {
  showProjSamAtgm: boolean;
  showProjBombs: boolean;
  showProjMissiles: boolean;
  showGunShots: boolean;
  onToggle: (
    key: 'showProjSamAtgm' | 'showProjBombs' | 'showProjMissiles' | 'showGunShots',
    next: boolean
  ) => void;
}

function ShotSubfilterChips({
  showProjSamAtgm,
  showProjBombs,
  showProjMissiles,
  showGunShots,
  onToggle,
}: ShotSubfilterChipsProps) {
  const items: {
    key: 'showProjSamAtgm' | 'showProjBombs' | 'showProjMissiles' | 'showGunShots';
    label: string;
    active: boolean;
  }[] = [
    { key: 'showProjSamAtgm', label: 'ЗУР / ПТУР', active: showProjSamAtgm },
    { key: 'showProjBombs', label: 'Бомбы / УАБ', active: showProjBombs },
    { key: 'showProjMissiles', label: 'Ракеты', active: showProjMissiles },
    { key: 'showGunShots', label: 'Выстрелы', active: showGunShots },
  ];

  return (
    <div className="subfilter-chips-row subfilter-chips-indented">
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          className={`chip-btn ${item.active ? 'active' : ''}`}
          aria-pressed={item.active}
          onClick={() => onToggle(item.key, !item.active)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

interface TrailSecondsControlProps {
  inputId: string;
  trailSeconds: number;
  onCommit: (seconds: number) => void;
}

function TrailSecondsControl({ inputId, trailSeconds, onCommit }: TrailSecondsControlProps) {
  const [draft, setDraft] = useState<string>(String(trailSeconds));

  useEffect(() => {
    setDraft(String(trailSeconds));
  }, [trailSeconds]);

  const clampTrailSeconds = (n: number): number => Math.min(3600, Math.max(1, Math.round(n)));

  const handleChange = (raw: string) => {
    setDraft(raw);
    const trimmed = raw.trim();
    if (!trimmed) return;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed >= 1) {
      const clamped = clampTrailSeconds(parsed);
      if (clamped !== trailSeconds) {
        onCommit(clamped);
      }
    }
  };

  const handleBlur = () => {
    const trimmed = draft.trim();
    const parsed = Number(trimmed);
    const next =
      trimmed && Number.isFinite(parsed) && parsed >= 1
        ? clampTrailSeconds(parsed)
        : clampTrailSeconds(Number.isFinite(trailSeconds) && trailSeconds >= 1 ? trailSeconds : 90);
    setDraft(String(next));
    if (next !== trailSeconds) {
      onCommit(next);
    }
  };

  return (
    <div className="trail-seconds-block">
      <div className="trail-seconds-row">
        <label className="trail-label" htmlFor={inputId}>
          Длительность следа:
        </label>
        <div className="trail-seconds-input-wrap">
          <input
            id={inputId}
            type="number"
            className="input input-sm trail-seconds-input"
            min={1}
            max={3600}
            step={5}
            value={draft}
            onChange={(e) => handleChange(e.target.value)}
            onBlur={handleBlur}
          />
          <span className="trail-unit">сек</span>
        </div>
      </div>
      <span className="field-hint">
        Скрывает старые траектории, выстрелы, боеприпасы, события и трупы.
      </span>
    </div>
  );
}

type SinglePanelTab = 'layers' | 'players' | 'events';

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
  onSoloOverlayTrack,
  onShowAllOverlayTracks,
  onOpenBattle,
}: RightPanelProps) {
  const [singleTab, setSingleTab] = useState<SinglePanelTab>('layers');
  const [alliesOpen, setAlliesOpen] = useState(false);
  const [enemiesOpen, setEnemiesOpen] = useState(false);

  const {
    targetTeam,
    targetPlayer,
    squadMemberUids,
    squadCount,
    isRealSquad,
    allies,
    enemies,
  } = useMemo(() => {
    if (!battle) {
      return {
        targetTeam: 1,
        targetPlayer: undefined as PlayerSummary | undefined,
        squadMemberUids: new Set<string>(),
        squadCount: 0,
        isRealSquad: false,
        allies: [] as PlayerSummary[],
        enemies: [] as PlayerSummary[],
      };
    }
    const target =
      battle.players.find((p) => p.uid === singleFilters.targetPlayerUid) ?? battle.players[0];
    const tTeam = target?.team ?? 1;
    const sqUids = new Set<string>();
    let sqReal = false;
    if (target && (target.squad_id ?? 0) > 0) {
      for (const p of battle.players) {
        if (p.team === target.team && p.squad_id === target.squad_id) {
          sqUids.add(p.uid);
        }
      }
      sqReal = (target.squad_id ?? 0) >= 4096;
    }
    const al: PlayerSummary[] = [];
    const en: PlayerSummary[] = [];
    for (const p of battle.players) {
      if (p.team === tTeam) al.push(p);
      else en.push(p);
    }
    return {
      targetTeam: tTeam,
      targetPlayer: target,
      squadMemberUids: sqUids,
      squadCount: sqUids.size,
      isRealSquad: sqReal,
      allies: al,
      enemies: en,
    };
  }, [battle, singleFilters.targetPlayerUid]);

  const targetUid = targetPlayer?.uid ?? '';

  const sortedEvents = useMemo(() => {
    if (!battle?.events) return [];
    const squadActive = Boolean(singleFilters.onlySquad && squadCount >= 2);
    const focusActive = Boolean(singleFilters.onlyTarget || squadActive);
    const isFocusUid = (uid?: string): boolean => {
      if (!uid) return false;
      if (uid === targetUid) return true;
      if (squadActive) return squadMemberUids.has(uid);
      return false;
    };
    const filtered = focusActive
      ? battle.events.filter((ev) => isFocusUid(ev.actor_uid) || isFocusUid(ev.target_uid))
      : battle.events;
    return [...filtered].sort((a, b) => a.t - b.t);
  }, [
    battle,
    singleFilters.onlyTarget,
    singleFilters.onlySquad,
    squadCount,
    targetUid,
    squadMemberUids,
  ]);

  if (mode === 'overlay') {
    const tracks = overlay?.player_tracks ?? [];
    const visibleTracks = tracks.filter((tr) => !overlayFilters.hiddenSessionIds[tr.session_id]);
    const totalKills = visibleTracks.reduce((acc, t) => acc + (t.kills || 0), 0);
    const totalDeaths = visibleTracks.reduce((acc, t) => acc + (t.deaths || 0), 0);
    const totalAssists = visibleTracks.reduce((acc, t) => acc + (t.assists || 0), 0);
    const totalCaptures = visibleTracks.reduce((acc, t) => acc + (t.captures || 0), 0);
    const wins = visibleTracks.filter((t) => t.result === 'win').length;
    const losses = visibleTracks.filter((t) => t.result === 'loss').length;
    const bestKills = visibleTracks.reduce((m, t) => Math.max(m, t.kills || 0), 0);
    const avgKills = visibleTracks.length > 0 ? (totalKills / visibleTracks.length).toFixed(1) : '0.0';
    const kdRatio = totalDeaths > 0 ? (totalKills / totalDeaths).toFixed(2) : String(totalKills);

    const trackIndexBySid = new Map<string, number>();
    tracks.forEach((tr, i) => trackIndexBySid.set(tr.session_id, i));

    const myOverlayEvents = (overlay?.events ?? []).filter((ev) => {
      if (overlayFilters.hiddenSessionIds[ev.session_id]) return false;
      if (ev.type !== 'kill' && ev.type !== 'death' && ev.type !== 'capture') return false;
      if (overlayFilters.myActionsOnly) {
        return Boolean(ev.is_target_actor || ev.is_target_victim);
      }
      return true;
    });

    const hasHiddenTracks = tracks.some((tr) => overlayFilters.hiddenSessionIds[tr.session_id]);

    return (
      <aside className="sidebar sidebar-right">
        <div className="sidebar-header">
          <h2 className="sidebar-title">Аналитика наложения</h2>
          {overlay && <span className="count-pill">{visibleTracks.length}/{overlay.battle_count}</span>}
        </div>

        <div className="panel-scroll">
          <section className="panel-section">
            <label className="section-label" htmlFor="overlay-player-input">
              Целевой игрок (ник или UID)
            </label>
            <input
              id="overlay-player-input"
              type="text"
              className="input"
              list="overlay-player-suggestions"
              placeholder="Введите ник игрока или UID…"
              value={overlayFilters.playerName}
              onChange={(e) => onChangeOverlayFilters({ playerName: e.target.value })}
            />
            <datalist id="overlay-player-suggestions">
              {overlayCandidatePlayers.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
            <span className="field-hint">
              {overlay?.resolved_player_uid
                ? `UID ${overlay.resolved_player_uid} — учитываются и бои со скрытым ником.`
                : 'Траектории этого игрока раскрашиваются по боям поверх карты.'}
            </span>
          </section>

          {/* Sample Filters: Spawn Side, Mission Mode, Player Vehicles */}
          <section className="panel-section">
            <div className="section-label">Фильтры выборки</div>

            <div className="subfilter-block">
              <div className="subfilter-label">Сторона спауна</div>
              <div className="segmented-3">
                {(
                  [
                    [0, 'Все'],
                    [1, overlay?.spawn_side_1_label || 'Спаун 1'],
                    [2, overlay?.spawn_side_2_label || 'Спаун 2'],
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
            </div>

            {(overlay?.available_mission_variants?.length ?? 0) > 0 ? (
              <div className="subfilter-block">
                <div className="subfilter-label">Вариант миссии (без смешивания)</div>
                <div className="vehicle-chips">
                  {(overlay?.available_mission_variants ?? []).map((v) => {
                    const active =
                      (overlayFilters.missionVariant || overlay?.active_mission_variant) === v.key;
                    return (
                      <button
                        key={v.key}
                        type="button"
                        className={`chip-btn ${active ? 'active' : ''}`}
                        onClick={() =>
                          onChangeOverlayFilters({
                            missionVariant: v.key,
                            missionMode: v.mode || '',
                          })
                        }
                      >
                        {`${v.label} (${v.count})`}
                      </button>
                    );
                  })}
                </div>
                {(overlay?.available_mission_variants?.length ?? 0) > 1 && (
                  <span className="field-hint">
                    Наложение строится строго по одному варианту карты, чтобы зоны и спауны не
                    смешивались.
                  </span>
                )}
              </div>
            ) : (
              ((overlay?.available_mission_modes?.length ?? 0) > 0 ||
                overlayFilters.missionMode !== '') && (
                <div className="subfilter-block">
                  <div className="subfilter-label">Режим миссии</div>
                  <div className="vehicle-chips">
                    <button
                      type="button"
                      className={`chip-btn ${overlayFilters.missionMode === '' ? 'active' : ''}`}
                      onClick={() => onChangeOverlayFilters({ missionMode: '' })}
                    >
                      Все
                    </button>
                    {(overlay?.available_mission_modes ?? []).map((m) => {
                      const modeLabel = formatMissionMode(m) || m.toUpperCase();
                      return (
                        <button
                          key={m}
                          type="button"
                          className={`chip-btn ${overlayFilters.missionMode === m ? 'active' : ''}`}
                          onClick={() =>
                            onChangeOverlayFilters({
                              missionMode: overlayFilters.missionMode === m ? '' : m,
                            })
                          }
                        >
                          {modeLabel}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )
            )}

            {((overlay?.available_vehicles?.length ?? 0) > 0 ||
              overlayFilters.vehicles.length > 0) && (
              <div className="subfilter-block">
                <div className="section-header-row">
                  <span className="subfilter-label">Техника игрока</span>
                  {overlayFilters.vehicles.length > 0 && (
                    <button
                      type="button"
                      className="btn-link"
                      onClick={() => onChangeOverlayFilters({ vehicles: [] })}
                    >
                      Сбросить
                    </button>
                  )}
                </div>
                <div className="vehicle-chips">
                  {(overlay?.available_vehicles ?? []).map((v) => {
                    const active = overlayFilters.vehicles.includes(v);
                    return (
                      <button
                        key={v}
                        type="button"
                        className={`chip-btn ${active ? 'active' : ''}`}
                        onClick={() => {
                          const next = active
                            ? overlayFilters.vehicles.filter((item) => item !== v)
                            : [...overlayFilters.vehicles, v];
                          onChangeOverlayFilters({ vehicles: next });
                        }}
                        title={v}
                      >
                        {formatVehicleName(v)}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </section>

          {/* Aggregate Stats Summary */}
          {visibleTracks.length > 0 && (
            <section className="panel-section">
              <div className="section-label">Сводка по выборке</div>
              <div className="overlay-stats-grid">
                <div className="stat-box stat-box-gold">
                  <div className="stat-val">{totalKills}</div>
                  <div className="stat-lbl">Килов ({avgKills}/бой)</div>
                </div>
                <div className="stat-box">
                  <div className="stat-val">{kdRatio}</div>
                  <div className="stat-lbl">K/D ({totalKills}/{totalDeaths})</div>
                </div>
                <div className="stat-box">
                  <div className="stat-val">{bestKills}</div>
                  <div className="stat-lbl">Рекорд за бой</div>
                </div>
                <div className="stat-box">
                  <div className="stat-val">
                    {totalCaptures} / {totalAssists}
                  </div>
                  <div className="stat-lbl">Захваты / Помощи</div>
                </div>
              </div>
              {(wins > 0 || losses > 0) && (
                <div className="overlay-wl-row">
                  <span className="wl-win">Побед: {wins}</span>
                  <span className="wl-sep">·</span>
                  <span className="wl-loss">Поражений: {losses}</span>
                </div>
              )}
            </section>
          )}

          {/* Per-Battle Trajectories & Kills Stats */}
          <section className="panel-section">
            <div className="section-header-row">
              <span className="section-label">Бои и статистика ({tracks.length})</span>
              {hasHiddenTracks && (
                <button type="button" className="btn-link" onClick={onShowAllOverlayTracks}>
                  Показать все
                </button>
              )}
            </div>
            {tracks.length === 0 ? (
              <div className="muted-empty">
                Выберите бои слева и укажите ник целевого игрока для сравнения маршрутов.
              </div>
            ) : (
              <div className="checklist">
                {tracks.map((tr, idx) => {
                  const visible = !overlayFilters.hiddenSessionIds[tr.session_id];
                  const isHovered = overlayFilters.hoveredSessionId === tr.session_id;
                  const color = getOverlayTrackColor(idx);
                  const modeRu = formatMissionMode(tr.mission_mode, tr.mission_file);
                  const killBreakdown =
                    tr.ground_kills || tr.air_kills
                      ? `Танки: ${tr.ground_kills ?? 0}, Авиация: ${tr.air_kills ?? 0}`
                      : undefined;
                  const topVehs = (tr.vehicles ?? []).slice(0, 2).map(formatVehicleName).join(', ');
                  return (
                    <div
                      key={tr.session_id}
                      className={`overlay-battle-card ${!visible ? 'is-hidden' : ''} ${isHovered ? 'is-hovered' : ''}`}
                      onMouseEnter={() =>
                        onChangeOverlayFilters({ hoveredSessionId: tr.session_id })
                      }
                      onMouseLeave={() =>
                        onChangeOverlayFilters({
                          hoveredSessionId:
                            overlayFilters.hoveredSessionId === tr.session_id
                              ? null
                              : overlayFilters.hoveredSessionId,
                        })
                      }
                    >
                      <div className="overlay-battle-top">
                        <label className="overlay-battle-check">
                          <input
                            type="checkbox"
                            checked={visible}
                            onChange={() => onToggleOverlayTrack(tr.session_id)}
                          />
                          <span className="color-swatch" style={{ backgroundColor: color }} />
                          <span className="battle-idx-tag">#{idx + 1}</span>
                          <span className="team-mini">
                            {tr.spawn_side_label ||
                              (tr.spawn_side ? `С${tr.spawn_side}` : `К${tr.team}`)}
                          </span>
                          {tr.result === 'win' && <span className="res-pill res-win">Победа</span>}
                          {tr.result === 'loss' && <span className="res-pill res-loss">Пораж.</span>}
                        </label>
                        <div className="overlay-battle-kda" title={killBreakdown}>
                          <span className="kda-kills">{tr.kills}K</span>
                          <span className="kda-sep">/</span>
                          <span className="kda-deaths">{tr.deaths}D</span>
                          {tr.assists > 0 && (
                            <>
                              <span className="kda-sep">/</span>
                              <span className="kda-assists">{tr.assists}A</span>
                            </>
                          )}
                          {tr.captures > 0 && <span className="kda-caps">⚑{tr.captures}</span>}
                        </div>
                      </div>

                      <div className="overlay-battle-sub">
                        <span>{formatDate(tr.start_time)}</span>
                        <span>{formatTime(tr.duration_sec)}</span>
                        {modeRu && <span className="overlay-mode-mini">{modeRu.split(' ')[0]}</span>}
                      </div>

                      {topVehs && (
                        <div className="overlay-battle-veh" title={topVehs}>
                          {topVehs}
                        </div>
                      )}

                      <div className="overlay-battle-actions">
                        <span className="mono-mini">{shortSessionId(tr.session_id)}</span>
                        <div className="mini-actions">
                          <button
                            type="button"
                            className="btn-link"
                            onClick={() => onSoloOverlayTrack(tr.session_id)}
                            title="Показать только этот бой"
                          >
                            Только этот
                          </button>
                          <button
                            type="button"
                            className="btn-link btn-link-muted"
                            onClick={() => onOpenBattle(tr.session_id)}
                            title="Открыть детальный разбор этого боя"
                          >
                            Разбор →
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Trail & Action Controls */}
          <section className="panel-section">
            <div className="section-label">Отображение маршрутов и действий</div>
            <div className="segmented-3">
              {(
                [
                  ['up_to_t', 'По времени'],
                  ['tail', 'След'],
                  ['full', 'Весь бой'],
                ] as [OverlayTrailMode, string][]
              ).map(([tm, label]) => (
                <button
                  key={tm}
                  type="button"
                  className={`seg-btn ${overlayFilters.trailMode === tm ? 'active' : ''}`}
                  onClick={() => onChangeOverlayFilters({ trailMode: tm })}
                >
                  {label}
                </button>
              ))}
            </div>

            {overlayFilters.trailMode === 'tail' && (
              <TrailSecondsControl
                inputId="overlay-trail-seconds"
                trailSeconds={overlayFilters.trailSeconds}
                onCommit={(sec) => onChangeOverlayFilters({ trailSeconds: sec })}
              />
            )}

            {overlayFilters.trailMode !== 'full' && (
              <label className="toggle-row">
                <input
                  type="checkbox"
                  checked={overlayFilters.showFullGhost}
                  onChange={(e) => onChangeOverlayFilters({ showFullGhost: e.target.checked })}
                />
                <span>Призрак полного маршрута</span>
              </label>
            )}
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
                checked={overlayFilters.showShotLines}
                onChange={(e) => onChangeOverlayFilters({ showShotLines: e.target.checked })}
              />
              <span>Траектории выстрелов и сбросов</span>
            </label>
            {overlayFilters.showShotLines && (
              <ShotSubfilterChips
                showProjSamAtgm={overlayFilters.showProjSamAtgm}
                showProjBombs={overlayFilters.showProjBombs}
                showProjMissiles={overlayFilters.showProjMissiles}
                showGunShots={overlayFilters.showGunShots}
                onToggle={(key, next) => onChangeOverlayFilters({ [key]: next })}
              />
            )}
            {overlayFilters.showEvents && (
              <label className="toggle-row">
                <input
                  type="checkbox"
                  checked={overlayFilters.myActionsOnly}
                  onChange={(e) => onChangeOverlayFilters({ myActionsOnly: e.target.checked })}
                />
                <span>Только мои действия</span>
              </label>
            )}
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
            <div className="section-label">Тепловая карта (Heatmap)</div>
            <div className="segmented-grid">
              {(
                [
                  ['off', 'Выкл'],
                  ['enemies', 'Враги'],
                  ['allies', 'Союзники'],
                  ['target', 'Мой след'],
                  ['kills', 'Мои килы'],
                  ['deaths', 'Мои смерти'],
                  ['killers', 'Откуда убили'],
                ] as [HeatmapLayer, string][]
              ).map(([layer, label]) => (
                <button
                  key={layer}
                  type="button"
                  className={`seg-btn ${layer === 'off' ? 'seg-btn-full' : ''} ${
                    overlayFilters.heatmapLayer === layer ? 'active' : ''
                  }`}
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
            <div className="section-label">Окно выборки (мин)</div>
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
                      tMaxMin: Math.max(0.5, Number(e.target.value) || 25),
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
                0–3 мин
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
                3–10 мин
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

          {/* Clickable My Actions Feed across all selected battles */}
          <section className="panel-section">
            <div className="section-header-row">
              <span className="section-label">
                {overlayFilters.myActionsOnly ? 'Мои действия' : 'События боёв'}
              </span>
              <span className="count-muted">{myOverlayEvents.length}</span>
            </div>
            {myOverlayEvents.length === 0 ? (
              <div className="muted-empty">Нет действий в выбранном временном окне.</div>
            ) : (
              <div className="events-feed">
                {myOverlayEvents.slice(0, 120).map((ev, idx) => {
                  const bIdx = trackIndexBySid.get(ev.session_id) ?? 0;
                  const bColor = getOverlayTrackColor(bIdx);
                  const isMyDeath = ev.type === 'death' || (ev.type === 'kill' && ev.is_target_victim);
                  return (
                    <button
                      key={`${ev.session_id}-${ev.t}-${idx}`}
                      type="button"
                      className={`event-item event-${isMyDeath ? 'death' : ev.type}`}
                      onClick={() => onJumpToEvent(ev.t)}
                      onMouseEnter={() =>
                        onChangeOverlayFilters({ hoveredSessionId: ev.session_id })
                      }
                      onMouseLeave={() =>
                        onChangeOverlayFilters({
                          hoveredSessionId:
                            overlayFilters.hoveredSessionId === ev.session_id
                              ? null
                              : overlayFilters.hoveredSessionId,
                        })
                      }
                      title="Перейти к этому моменту на ползунке времени"
                    >
                      <span
                        className="color-swatch"
                        style={{ backgroundColor: bColor, marginTop: 3 }}
                      />
                      <span className="event-time">{formatTime(ev.t)}</span>
                      <div className="event-body">
                        <div className="event-main">
                          <span className="battle-idx-mini">#{bIdx + 1}</span>
                          {isMyDeath ? (
                            <>
                              <span className="ev-badge ev-death">СМЕРТЬ</span>
                              <span>от {ev.actor_name || '?'}</span>
                            </>
                          ) : ev.type === 'kill' ? (
                            <>
                              <span className="ev-badge ev-kill">КИЛЛ</span>
                              <span>→ {ev.target_name || '?'}</span>
                            </>
                          ) : (
                            <>
                              <span className="ev-badge ev-cap">ЗАХВАТ</span>
                              <span>{ev.text || 'Точка'}</span>
                            </>
                          )}
                        </div>
                        {ev.weapon && (
                          <div className="event-sub">{formatVehicleName(ev.weapon)}</div>
                        )}
                      </div>
                    </button>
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
  const isolationActive = singleFilters.onlyTarget || (singleFilters.onlySquad && squadCount >= 2);
  const alliesVisibleCount = allies.filter((p) => !singleFilters.hiddenPlayerUids[p.uid]).length;
  const enemiesVisibleCount = enemies.filter((p) => !singleFilters.hiddenPlayerUids[p.uid]).length;

  return (
    <aside className="sidebar sidebar-right">
      <div className="sidebar-header">
        <h2 className="sidebar-title">Фильтры, слои и события</h2>
      </div>

      {!battle ? (
        <div className="sidebar-empty">Выберите бой слева, чтобы настроить слои и игроков.</div>
      ) : (
        <>
          <div className="right-panel-top">
            <label className="section-label" htmlFor="single-target-player">
              Целевой игрок
            </label>
            <select
              id="single-target-player"
              className="select select-compact"
              value={singleFilters.targetPlayerUid}
              onChange={(e) => onChangeSingleFilters({ targetPlayerUid: e.target.value })}
            >
              {battle.players.map((p) => (
                <option key={p.uid} value={p.uid}>
                  {p.name} (К{p.team} · {p.kills}/{p.deaths})
                </option>
              ))}
            </select>
          </div>

          <div className="right-panel-tabs" role="tablist" aria-label="Разделы панели">
            <button
              type="button"
              role="tab"
              id="right-tab-layers"
              aria-selected={singleTab === 'layers'}
              aria-controls="right-tabpanel-layers"
              className={`right-panel-tab ${singleTab === 'layers' ? 'active' : ''}`}
              onClick={() => setSingleTab('layers')}
            >
              Быстрые слои
            </button>
            <button
              type="button"
              role="tab"
              id="right-tab-players"
              aria-selected={singleTab === 'players'}
              aria-controls="right-tabpanel-players"
              className={`right-panel-tab ${singleTab === 'players' ? 'active' : ''}`}
              onClick={() => setSingleTab('players')}
            >
              Союзники/Враги
            </button>
            <button
              type="button"
              role="tab"
              id="right-tab-events"
              aria-selected={singleTab === 'events'}
              aria-controls="right-tabpanel-events"
              className={`right-panel-tab ${singleTab === 'events' ? 'active' : ''}`}
              onClick={() => setSingleTab('events')}
            >
              <span>События</span>
              <span className="right-panel-tab-count">{sortedEvents.length}</span>
            </button>
          </div>

          <div
            className="panel-scroll right-panel-tab-body"
            role="tabpanel"
            id={`right-tabpanel-${singleTab}`}
            aria-labelledby={`right-tab-${singleTab}`}
          >
            {singleTab === 'layers' && (
              <section className="panel-section panel-section-flush">
                <label className="toggle-row">
                  <input
                    type="checkbox"
                    checked={singleFilters.onlyTarget}
                    onChange={(e) =>
                      onChangeSingleFilters({
                        onlyTarget: e.target.checked,
                        onlySquad: e.target.checked ? false : singleFilters.onlySquad,
                      })
                    }
                  />
                  <span>Только целевой игрок</span>
                </label>
                <label className={`toggle-row ${squadCount < 2 ? 'disabled' : ''}`}>
                  <input
                    type="checkbox"
                    checked={singleFilters.onlySquad && squadCount >= 2}
                    disabled={squadCount < 2}
                    onChange={(e) =>
                      onChangeSingleFilters({
                        onlySquad: e.target.checked,
                        onlyTarget: e.target.checked ? false : singleFilters.onlyTarget,
                      })
                    }
                  />
                  <span className="dot dot-squad" />
                  <span>
                    Только отряд
                    {squadCount >= 2 ? (
                      <em className="inline-note">
                        {' '}({squadCount}{isRealSquad ? '' : ', авто'})
                      </em>
                    ) : (
                      <em className="inline-note"> (нет отряда)</em>
                    )}
                  </span>
                </label>
                <label className={`toggle-row ${isolationActive ? 'disabled' : ''}`}>
                  <input
                    type="checkbox"
                    checked={singleFilters.showAllies}
                    disabled={isolationActive}
                    onChange={(e) => onChangeSingleFilters({ showAllies: e.target.checked })}
                  />
                  <span className="dot dot-ally" />
                  <span>Союзники (К{targetTeam})</span>
                </label>
                <label className={`toggle-row ${isolationActive ? 'disabled' : ''}`}>
                  <input
                    type="checkbox"
                    checked={singleFilters.showEnemies}
                    disabled={isolationActive}
                    onChange={(e) => onChangeSingleFilters({ showEnemies: e.target.checked })}
                  />
                  <span className="dot dot-enemy" />
                  <span>Враги (К{targetTeam === 1 ? 2 : 1})</span>
                </label>
                <div className={`subfilter-chips-row ${isolationActive ? 'is-disabled' : ''}`}>
                  <button
                    type="button"
                    className={`chip-btn ${singleFilters.showGround ? 'active' : ''}`}
                    disabled={isolationActive}
                    aria-pressed={singleFilters.showGround}
                    onClick={() =>
                      onChangeSingleFilters({ showGround: !singleFilters.showGround })
                    }
                  >
                    Наземка
                  </button>
                  <button
                    type="button"
                    className={`chip-btn ${singleFilters.showAir ? 'active' : ''}`}
                    disabled={isolationActive}
                    aria-pressed={singleFilters.showAir}
                    onClick={() => onChangeSingleFilters({ showAir: !singleFilters.showAir })}
                  >
                    Авиация
                  </button>
                </div>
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
                    checked={singleFilters.showShotLines}
                    onChange={(e) => onChangeSingleFilters({ showShotLines: e.target.checked })}
                  />
                  <span>Траектории выстрелов и сбросов</span>
                </label>
                {singleFilters.showShotLines && (
                  <ShotSubfilterChips
                    showProjSamAtgm={singleFilters.showProjSamAtgm}
                    showProjBombs={singleFilters.showProjBombs}
                    showProjMissiles={singleFilters.showProjMissiles}
                    showGunShots={singleFilters.showGunShots}
                    onToggle={(key, next) => onChangeSingleFilters({ [key]: next })}
                  />
                )}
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
                    {(
                      [
                        ['full', 'Весь'],
                        ['tail', 'След'],
                      ] as [TrailMode, string][]
                    ).map(([tm, label]) => (
                      <button
                        key={tm}
                        type="button"
                        className={`seg-btn ${singleFilters.trailMode === tm ? 'active' : ''}`}
                        onClick={() => onChangeSingleFilters({ trailMode: tm })}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {singleFilters.trailMode === 'tail' && (
                  <TrailSecondsControl
                    inputId="single-trail-seconds"
                    trailSeconds={singleFilters.trailSeconds}
                    onCommit={(sec) => onChangeSingleFilters({ trailSeconds: sec })}
                  />
                )}
              </section>
            )}

            {singleTab === 'players' && (
              <div className="players-accordion">
                {/* Collapsible Allies dropdown */}
                <section className={`player-dropdown ${alliesOpen ? 'is-open' : ''}`}>
                  <div
                    className="player-dropdown-header"
                    onClick={() => setAlliesOpen((v) => !v)}
                  >
                    <button
                      type="button"
                      className="player-dropdown-trigger"
                      aria-expanded={alliesOpen}
                      onClick={(e) => {
                        e.stopPropagation();
                        setAlliesOpen((v) => !v);
                      }}
                    >
                      <span className="player-dropdown-chevron" aria-hidden="true">
                        {alliesOpen ? '▾' : '▸'}
                      </span>
                      <span className="section-label text-ally">Союзники</span>
                      <span className="player-dropdown-count">
                        {alliesVisibleCount}/{allies.length}
                      </span>
                    </button>
                    <div className="mini-actions">
                      <button
                        type="button"
                        className="btn-link"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSetGroupVisibility(
                            allies.map((p) => p.uid),
                            true
                          );
                        }}
                      >
                        Все
                      </button>
                      <button
                        type="button"
                        className="btn-link btn-link-muted"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSetGroupVisibility(
                            allies
                              .filter((p) => p.uid !== singleFilters.targetPlayerUid)
                              .map((p) => p.uid),
                            false
                          );
                        }}
                      >
                        Скрыть
                      </button>
                    </div>
                  </div>
                  {alliesOpen && (
                    <div className="player-dropdown-body">
                      <div className="checklist">
                        {allies.map((p) => {
                          const isTarget =
                            p.uid === (targetPlayer?.uid ?? singleFilters.targetPlayerUid);
                          const isSquadmate = !isTarget && squadMemberUids.has(p.uid);
                          const checked = !singleFilters.hiddenPlayerUids[p.uid];
                          const primaryClass = p.vehicle_class || p.vehicle_classes?.[0];
                          const iconColor = isTarget
                            ? '#f59e0b'
                            : isSquadmate
                              ? '#22c55e'
                              : '#38bdf8';
                          return (
                            <label
                              key={p.uid}
                              className={`player-row ${
                                isTarget
                                  ? 'player-row-target'
                                  : isSquadmate
                                    ? 'player-row-squad'
                                    : ''
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => onTogglePlayerVisibility(p.uid)}
                              />
                              <VehicleClassIcon
                                vehicleClass={primaryClass}
                                color={iconColor}
                                size={16}
                              />
                              <div className="player-info">
                                <div className="player-name-line">
                                  <span className="player-name">{p.name}</span>
                                  {isSquadmate && <span className="squad-pill">Отряд</span>}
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
                    </div>
                  )}
                </section>

                {/* Collapsible Enemies dropdown */}
                <section className={`player-dropdown ${enemiesOpen ? 'is-open' : ''}`}>
                  <div
                    className="player-dropdown-header"
                    onClick={() => setEnemiesOpen((v) => !v)}
                  >
                    <button
                      type="button"
                      className="player-dropdown-trigger"
                      aria-expanded={enemiesOpen}
                      onClick={(e) => {
                        e.stopPropagation();
                        setEnemiesOpen((v) => !v);
                      }}
                    >
                      <span className="player-dropdown-chevron" aria-hidden="true">
                        {enemiesOpen ? '▾' : '▸'}
                      </span>
                      <span className="section-label text-enemy">Враги</span>
                      <span className="player-dropdown-count">
                        {enemiesVisibleCount}/{enemies.length}
                      </span>
                    </button>
                    <div className="mini-actions">
                      <button
                        type="button"
                        className="btn-link"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSetGroupVisibility(
                            enemies.map((p) => p.uid),
                            true
                          );
                        }}
                      >
                        Все
                      </button>
                      <button
                        type="button"
                        className="btn-link btn-link-muted"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSetGroupVisibility(
                            enemies.map((p) => p.uid),
                            false
                          );
                        }}
                      >
                        Скрыть
                      </button>
                    </div>
                  </div>
                  {enemiesOpen && (
                    <div className="player-dropdown-body">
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
                              <VehicleClassIcon
                                vehicleClass={primaryClass}
                                color="#ef4444"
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
                    </div>
                  )}
                </section>
              </div>
            )}

            {singleTab === 'events' && (
              <section className="panel-section panel-section-flush panel-section-events">
                {sortedEvents.length === 0 ? (
                  <div className="muted-empty">События в этом реплее отсутствуют.</div>
                ) : (
                  <div className="events-feed events-feed-full">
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
                            {ev.type !== 'kill' &&
                              ev.type !== 'death' &&
                              ev.type !== 'capture' && (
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
            )}
          </div>
        </>
      )}
    </aside>
  );
}
