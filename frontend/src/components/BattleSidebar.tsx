import { useMemo } from 'react';
import type { AppMode, BattleMeta } from '../types/api';
import {
  formatBattleType,
  formatDate,
  formatMapLabel,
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
}: BattleSidebarProps) {
  const uniqueLevels = useMemo(() => {
    const set = new Set<string>();
    for (const b of battles) {
      if (b.level_id) set.add(b.level_id);
    }
    return Array.from(set).sort();
  }, [battles]);

  const filteredBattles = useMemo(() => {
    const q = searchPlayer.trim().toLowerCase();
    return battles.filter((b) => {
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
  }, [battles, searchPlayer, filterLevelId, filterBattleType]);

  const activeMapForBulk = filterLevelId || overlayLevelId || uniqueLevels[0] || '';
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
            {uniqueLevels.map((lvl) => (
              <option key={lvl} value={lvl}>
                {lvl}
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
                <button type="button" className="btn-link btn-link-muted" onClick={onClearOverlaySelection}>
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
            Бои не найдены. Нажмите «Импорт реплея», чтобы добавить реплеи или демо-набор.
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

              <div className="battle-card-meta">
                <span>{formatDate(b.start_time)}</span>
                <span>{formatTime(b.duration_sec)}</span>
                <span>{b.player_count} игр.</span>
              </div>

              <div className="battle-card-badges">
                {b.is_server_replay ? (
                  <span className="badge badge-server">Серверный</span>
                ) : (
                  <span className="badge badge-client" title="В клиентских реплеях враги за пределами видимости скрыты">
                    Клиентский — враги скрыты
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
                    Чанков: {b.telemetry_quality.chunks_count}
                  </span>
                )}
                {missing && missing.length > 0 && (
                  <span className="badge badge-warn" title={`Пропущенные чанки: ${missing.join(', ')}`}>
                    Пропущено: {missing.length}
                  </span>
                )}
              </div>

              <div className="battle-card-foot">
                <span className="session-mono">{shortSessionId(b.session_id)}</span>
                {b.source === 'demo' && <span className="demo-tag">DEMO</span>}
              </div>
            </div>
          );
        })}
      </div>
    </aside>
  );
}
