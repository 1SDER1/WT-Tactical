import { useMemo, useState } from 'react';
import type { AppMode, BattleMeta } from '../types/api';
import {
  extractServerSessionId,
  formatBattleType,
  formatDate,
  formatMapLabel,
  formatMissionMode,
  formatTime,
  shortSessionId,
} from '../utils/format';

interface BattleSidebarProps {
  mode: AppMode;
  battles: BattleMeta[];
  loading: boolean;
  searchPlayer: string;
  onSearchPlayerChange: (v: string) => void;
  filterLevelId: string;
  onFilterLevelIdChange: (v: string) => void;
  filterBattleType: string;
  onFilterBattleTypeChange: (v: string) => void;
  selectedSessionId: string | null;
  onSelectBattle: (sessionId: string) => void;
  overlayLevelId: string;
  overlaySelectedIds: string[];
  onToggleOverlayBattle: (battle: BattleMeta) => void;
  onSelectAllOnMap: (levelId: string) => void;
  onClearOverlaySelection: () => void;
  onDeleteBattle: (sessionId: string) => void;
  onDownloadServerReplay: (sessionId: string) => void;
  downloadingServerId: string | null;
}

export function BattleSidebar({
  mode,
  battles,
  loading,
  searchPlayer,
  onSearchPlayerChange,
  filterLevelId,
  onFilterLevelIdChange,
  filterBattleType,
  onFilterBattleTypeChange,
  selectedSessionId,
  onSelectBattle,
  overlayLevelId,
  overlaySelectedIds,
  onToggleOverlayBattle,
  onSelectAllOnMap,
  onClearOverlaySelection,
  onDeleteBattle,
  onDownloadServerReplay,
  downloadingServerId,
}: BattleSidebarProps) {
  const [hideDemo, setHideDemo] = useState(false);

  const uniqueLevels = useMemo(() => {
    const counts = new Map<string, number>();
    for (const b of battles) {
      if (hideDemo && b.source === 'demo') continue;
      if (b.level_id) counts.set(b.level_id, (counts.get(b.level_id) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [battles, hideDemo]);

  const demoCount = useMemo(
    () => battles.filter((b) => b.source === 'demo').length,
    [battles]
  );

  const filteredBattles = useMemo(() => {
    const q = searchPlayer.trim().toLowerCase();
    return battles.filter((b) => {
      if (hideDemo && b.source === 'demo') return false;
      if (filterLevelId && b.level_id !== filterLevelId) return false;
      if (filterBattleType && !b.battle_type.toLowerCase().includes(filterBattleType)) {
        return false;
      }
      if (q) {
        const hitName = (b.player_names || []).some((n) => n.toLowerCase().includes(q));
        const hitId = b.session_id.toLowerCase().includes(q);
        const hitMap = b.level_id.toLowerCase().includes(q);
        if (!hitName && !hitId && !hitMap) return false;
      }
      return true;
    });
  }, [battles, hideDemo, searchPlayer, filterLevelId, filterBattleType]);

  const activeMapForBulk = filterLevelId || overlayLevelId || uniqueLevels[0]?.[0] || '';
  const selectedSet = useMemo(() => new Set(overlaySelectedIds), [overlaySelectedIds]);

  return (
    <aside className="sidebar sidebar-left">
      <div className="sidebar-header">
        <h2 className="sidebar-title">Библиотека боёв</h2>
        <span className="count-pill">{filteredBattles.length}</span>
      </div>

      <div className="sidebar-filters">
        <div className="field">
          <input
            type="text"
            className="input"
            placeholder="Ник игрока или ID боя…"
            value={searchPlayer}
            onChange={(e) => onSearchPlayerChange(e.target.value)}
          />
        </div>
        <div className="filter-row-2">
          <select
            className="select"
            value={filterLevelId}
            onChange={(e) => onFilterLevelIdChange(e.target.value)}
            aria-label="Фильтр по карте"
          >
            <option value="">Все карты</option>
            {uniqueLevels.map(([lvl, cnt]) => (
              <option key={lvl} value={lvl}>
                {formatMapLabel(lvl)} ({cnt})
              </option>
            ))}
          </select>
          <select
            className="select"
            value={filterBattleType}
            onChange={(e) => onFilterBattleTypeChange(e.target.value)}
            aria-label="Фильтр по режиму"
          >
            <option value="">Все режимы</option>
            <option value="realistic">РБ (Realistic)</option>
            <option value="arcade">АБ (Arcade)</option>
            <option value="simulator">СБ (Simulator)</option>
          </select>
        </div>

        <label className="sidebar-toggle-row">
          <input
            type="checkbox"
            checked={hideDemo}
            onChange={(e) => setHideDemo(e.target.checked)}
          />
          <span>Скрыть DEMO</span>
          {demoCount > 0 && <span className="count-muted">({demoCount})</span>}
        </label>

        {mode === 'overlay' && (
          <div className="overlay-bulk-bar">
            <div className="overlay-bulk-info">
              <span>Выбрано: {overlaySelectedIds.length}</span>
              {overlayLevelId && <span className="mono-tag">{overlayLevelId}</span>}
            </div>
            <div className="overlay-bulk-btns">
              {activeMapForBulk && (
                <button
                  type="button"
                  className="btn-link"
                  onClick={() => onSelectAllOnMap(activeMapForBulk)}
                >
                  Выбрать все на этой карте
                </button>
              )}
              {overlaySelectedIds.length > 0 && (
                <button
                  type="button"
                  className="btn-link btn-link-muted"
                  onClick={onClearOverlaySelection}
                >
                  Сбросить
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="battle-list">
        {loading && battles.length === 0 && (
          <div className="sidebar-empty">Загрузка библиотеки…</div>
        )}
        {!loading && filteredBattles.length === 0 && (
          <div className="sidebar-empty">
            Бои не найдены. Нажмите «Импорт реплея», чтобы добавить серверные или локальные
            реплеи.
          </div>
        )}

        {filteredBattles.map((b) => {
          const isSelectedSingle = mode === 'single' && selectedSessionId === b.session_id;
          const isCheckedOverlay = mode === 'overlay' && selectedSet.has(b.session_id);
          const isDifferentMap =
            mode === 'overlay' &&
            overlayLevelId !== '' &&
            overlaySelectedIds.length > 0 &&
            b.level_id !== overlayLevelId;
          const missing = b.telemetry_quality?.missing_chunks;
          const isDemo = b.source === 'demo';
          const isLocal = !b.is_server_replay && !isDemo;
          const missionModeRu = formatMissionMode(b.mission_mode, b.mission_file);
          const serverSid = extractServerSessionId(b.session_id);
          const isDownloadingThis = downloadingServerId === b.session_id;

          return (
            <div
              key={b.session_id}
              className={`battle-card ${isSelectedSingle || isCheckedOverlay ? 'selected' : ''} ${
                isDifferentMap ? 'dimmed' : ''
              }`}
              onClick={() => {
                if (mode === 'single') {
                  onSelectBattle(b.session_id);
                } else {
                  onToggleOverlayBattle(b);
                }
              }}
            >
              <div className="battle-card-top">
                <div className="battle-card-title-wrap">
                  {mode === 'overlay' && (
                    <input
                      type="checkbox"
                      className="card-checkbox"
                      checked={isCheckedOverlay}
                      onChange={() => onToggleOverlayBattle(b)}
                      onClick={(e) => e.stopPropagation()}
                    />
                  )}
                  <span className="battle-map-name" title={formatMapLabel(b.level_id)}>
                    {b.level_id}
                  </span>
                  <span className="mode-pill">{formatBattleType(b.battle_type)}</span>
                </div>
                <button
                  type="button"
                  className="icon-btn icon-btn-danger"
                  title="Удалить бой из библиотеки"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteBattle(b.session_id);
                  }}
                >
                  ×
                </button>
              </div>

              {missionModeRu && <div className="battle-card-mode">{missionModeRu}</div>}

              <div className="battle-card-meta">
                <span>{formatDate(b.start_time)}</span>
                <span>{formatTime(b.duration_sec)}</span>
                <span>{b.player_count} игр.</span>
              </div>

              <div className="battle-card-badges">
                {isDemo ? (
                  <span className="badge badge-demo">DEMO</span>
                ) : b.is_server_replay ? (
                  <span className="badge badge-server">Серверный</span>
                ) : (
                  <span
                    className="badge badge-local"
                    title="В локальных клиентских реплеях враги за пределами зоны видимости не записываются сервером"
                  >
                    Локальный
                  </span>
                )}
                {b.telemetry_quality?.has_positions ? (
                  <span className="badge badge-ok">Позиции</span>
                ) : (
                  <span className="badge badge-muted">Без позиций</span>
                )}
                {b.telemetry_quality?.has_look_angles && (
                  <span className="badge badge-info">Взгляд</span>
                )}
                {b.telemetry_quality?.has_events && (
                  <span className="badge badge-info">События</span>
                )}
                {b.telemetry_quality?.chunks_count > 0 && (
                  <span className="badge badge-neutral">
                    Частей: {b.telemetry_quality.chunks_count}
                  </span>
                )}
                {missing && missing.length > 0 && (
                  <span
                    className="badge badge-warn"
                    title={`Пропущенные части: ${missing.join(', ')}`}
                  >
                    Пропущено: {missing.length}
                  </span>
                )}
              </div>

              <div className="battle-card-foot">
                <span className="session-mono">{shortSessionId(b.session_id)}</span>
                {isLocal && serverSid && (
                  <button
                    type="button"
                    className="btn-card-server"
                    disabled={Boolean(downloadingServerId)}
                    title={`Скачать полный серверный реплей (${serverSid}) со всеми игроками`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onDownloadServerReplay(b.session_id);
                    }}
                  >
                    {isDownloadingThis ? 'Загрузка…' : 'Скачать серверный'}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </aside>
  );
}
