import { useMemo, useState } from 'react';
import type { AppMode, BattleMeta } from '../types/api';
import {
  extractServerSessionId,
  formatBattleType,
  formatDate,
  formatMapLabel,
  formatMapNameShort,
  formatMissionMode,
  formatTime,
  inferMissionMode,
  shortSessionId,
} from '../utils/format';

type BattleSortKey =
  | 'date_desc'
  | 'date_asc'
  | 'duration_desc'
  | 'duration_asc'
  | 'br_desc'
  | 'br_asc'
  | 'server_first'
  | 'local_first';
type SourceFilter = 'all' | 'server' | 'local';
type ResultFilter = 'all' | 'win' | 'loss';

const WT_BR_STEPS = [
  1.0, 1.3, 1.7, 2.0, 2.3, 2.7, 3.0, 3.3, 3.7, 4.0, 4.3, 4.7, 5.0, 5.3, 5.7, 6.0, 6.3, 6.7, 7.0,
  7.3, 7.7, 8.0, 8.3, 8.7, 9.0, 9.3, 9.7, 10.0, 10.3, 10.7, 11.0, 11.3, 11.7, 12.0, 12.3, 12.7,
  13.0, 13.3, 13.7, 14.0,
];

function getSourceRank(b: BattleMeta, mode: 'server_first' | 'local_first'): number {
  if (b.source === 'demo') return 2;
  if (mode === 'server_first') return b.is_server_replay ? 0 : 1;
  return !b.is_server_replay ? 0 : 1;
}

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
  overlayMissionVariant?: string;
  overlaySelectedIds: string[];
  onToggleOverlayBattle: (battle: BattleMeta) => void;
  onSelectAllOnMap: (levelId: string) => void;
  onClearOverlaySelection: () => void;
  onDeleteBattle: (sessionId: string) => void;
  onDeleteBattles?: (params: { all?: boolean; sessionIds?: string[] }) => void;
  deletingAll?: boolean;
  onDownloadServerReplay: (sessionId: string) => void;
  downloadingServerId: string | null;
  outdatedLocalCount?: number;
  upgradingLocal?: boolean;
  onUpgradeLocalReplays?: () => void;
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
  overlayMissionVariant,
  overlaySelectedIds,
  onToggleOverlayBattle,
  onSelectAllOnMap,
  onClearOverlaySelection,
  onDeleteBattle,
  onDeleteBattles,
  deletingAll,
  onDownloadServerReplay,
  downloadingServerId,
  outdatedLocalCount,
  upgradingLocal,
  onUpgradeLocalReplays,
}: BattleSidebarProps) {
  const [hideDemo, setHideDemo] = useState(false);
  const [sortBy, setSortBy] = useState<BattleSortKey>('date_desc');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [advFiltersOpen, setAdvFiltersOpen] = useState(false);
  const [minBr, setMinBr] = useState<number>(0);
  const [maxBr, setMaxBr] = useState<number>(0);
  const [missionFilter, setMissionFilter] = useState<string>('');
  const [resultFilter, setResultFilter] = useState<ResultFilter>('all');
  const [onlyWithAir, setOnlyWithAir] = useState(false);
  const [onlyWithProj, setOnlyWithProj] = useState(false);

  const uniqueLevels = useMemo(() => {
    const map = new Map<string, { count: number; nameRu?: string }>();
    for (const b of battles) {
      if (hideDemo && b.source === 'demo') continue;
      if (!b.level_id) continue;
      const existing = map.get(b.level_id);
      if (existing) {
        existing.count += 1;
        if (!existing.nameRu && b.level_name_ru) existing.nameRu = b.level_name_ru;
      } else {
        map.set(b.level_id, { count: 1, nameRu: b.level_name_ru });
      }
    }
    return Array.from(map.entries()).sort(
      (a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0])
    );
  }, [battles, hideDemo]);

  const mapVariants = useMemo(() => {
    if (!filterLevelId) return [];
    const map = new Map<string, { variant: string; label: string; count: number }>();
    for (const b of battles) {
      if (hideDemo && b.source === 'demo') continue;
      if (b.level_id !== filterLevelId || !b.mission_variant) continue;
      const existing = map.get(b.mission_variant);
      if (existing) {
        existing.count += 1;
      } else {
        const label =
          b.mission_label ||
          formatMissionMode(b.mission_mode, b.mission_file) ||
          b.mission_variant;
        map.set(b.mission_variant, { variant: b.mission_variant, label, count: 1 });
      }
    }
    return Array.from(map.values()).sort((a, b) => b.count - a.count || a.variant.localeCompare(b.variant));
  }, [battles, filterLevelId, hideDemo]);

  const { demoCount, serverCount, localCount } = useMemo(() => {
    let demo = 0;
    let server = 0;
    let local = 0;
    for (const b of battles) {
      if (b.source === 'demo') {
        demo++;
      } else if (b.is_server_replay) {
        server++;
      } else {
        local++;
      }
    }
    return { demoCount: demo, serverCount: server, localCount: local };
  }, [battles]);

  const activeAdvFilterCount =
    (minBr > 0 || maxBr > 0 ? 1 : 0) +
    (missionFilter ? 1 : 0) +
    (resultFilter !== 'all' ? 1 : 0) +
    (onlyWithAir ? 1 : 0) +
    (onlyWithProj ? 1 : 0);

  const isAdvOpen = advFiltersOpen || activeAdvFilterCount > 0;

  const resetAdvFilters = () => {
    setMinBr(0);
    setMaxBr(0);
    setMissionFilter('');
    setResultFilter('all');
    setOnlyWithAir(false);
    setOnlyWithProj(false);
  };

  const filteredBattles = useMemo(() => {
    const q = searchPlayer.trim().toLowerCase();
    const filtered = battles.filter((b) => {
      if (hideDemo && b.source === 'demo') return false;
      if (sourceFilter === 'server' && (!b.is_server_replay || b.source === 'demo')) return false;
      if (sourceFilter === 'local' && (b.is_server_replay || b.source === 'demo')) return false;
      if (filterLevelId && b.level_id !== filterLevelId) return false;
      if (filterBattleType && !b.battle_type.toLowerCase().includes(filterBattleType)) {
        return false;
      }

      const br = b.battle_rating ?? 0;
      if (minBr > 0 && br < minBr) return false;
      if (maxBr > 0 && (br <= 0 || br > maxBr)) return false;

      if (missionFilter) {
        if (missionFilter.startsWith('variant:')) {
          const targetVar = missionFilter.slice('variant:'.length);
          if (b.mission_variant !== targetVar) return false;
        } else {
          const modeKey = inferMissionMode(b.mission_mode, b.mission_file);
          if (modeKey !== missionFilter) return false;
        }
      }

      if (resultFilter !== 'all' && b.result !== resultFilter) return false;
      if (onlyWithAir && !b.has_air) return false;
      if (onlyWithProj && !b.telemetry_quality?.has_projectiles) return false;

      if (q) {
        const hitName = (b.player_names || []).some((n) => n.toLowerCase().includes(q));
        const hitVehicle = (b.player_vehicles || []).some((v) => v.toLowerCase().includes(q));
        const hitId = b.session_id.toLowerCase().includes(q);
        const hitMap =
          b.level_id.toLowerCase().includes(q) ||
          formatMapNameShort(b.level_id, b.level_name_ru).toLowerCase().includes(q);
        if (!hitName && !hitVehicle && !hitId && !hitMap) return false;
      }
      return true;
    });

    return filtered.sort((a, b) => {
      switch (sortBy) {
        case 'date_desc':
          return (b.start_time || 0) - (a.start_time || 0) || a.session_id.localeCompare(b.session_id);
        case 'date_asc':
          return (a.start_time || 0) - (b.start_time || 0) || a.session_id.localeCompare(b.session_id);
        case 'duration_desc':
          return (
            (b.duration_sec || 0) - (a.duration_sec || 0) ||
            (b.start_time || 0) - (a.start_time || 0) ||
            a.session_id.localeCompare(b.session_id)
          );
        case 'duration_asc':
          return (
            (a.duration_sec || 0) - (b.duration_sec || 0) ||
            (b.start_time || 0) - (a.start_time || 0) ||
            a.session_id.localeCompare(b.session_id)
          );
        case 'br_desc':
          return (
            (b.battle_rating || 0) - (a.battle_rating || 0) ||
            (b.start_time || 0) - (a.start_time || 0) ||
            a.session_id.localeCompare(b.session_id)
          );
        case 'br_asc':
          return (
            (a.battle_rating && a.battle_rating > 0 ? a.battle_rating : 999) -
              (b.battle_rating && b.battle_rating > 0 ? b.battle_rating : 999) ||
            (b.start_time || 0) - (a.start_time || 0) ||
            a.session_id.localeCompare(b.session_id)
          );
        case 'server_first':
          return (
            getSourceRank(a, 'server_first') - getSourceRank(b, 'server_first') ||
            (b.start_time || 0) - (a.start_time || 0) ||
            a.session_id.localeCompare(b.session_id)
          );
        case 'local_first':
          return (
            getSourceRank(a, 'local_first') - getSourceRank(b, 'local_first') ||
            (b.start_time || 0) - (a.start_time || 0) ||
            a.session_id.localeCompare(b.session_id)
          );
      }
    });
  }, [
    battles,
    hideDemo,
    sourceFilter,
    sortBy,
    searchPlayer,
    filterLevelId,
    filterBattleType,
    minBr,
    maxBr,
    missionFilter,
    resultFilter,
    onlyWithAir,
    onlyWithProj,
  ]);

  const activeMapForBulk = filterLevelId || overlayLevelId || uniqueLevels[0]?.[0] || '';
  const selectedSet = useMemo(() => new Set(overlaySelectedIds), [overlaySelectedIds]);

  return (
    <aside className="sidebar sidebar-left">
      <div className="sidebar-header">
        <h2 className="sidebar-title">Библиотека боёв</h2>
        <div className="sidebar-header-actions">
          <span className="count-pill">{filteredBattles.length}</span>
          {battles.length > 0 && onDeleteBattles && (
            <button
              type="button"
              className="btn-clear-lib"
              disabled={Boolean(deletingAll)}
              title="Удалить отфильтрованные или все бои из библиотеки"
              onClick={() => setConfirmClearOpen((prev) => !prev)}
            >
              {deletingAll ? 'Удаление…' : 'Очистить'}
            </button>
          )}
        </div>
      </div>

      {confirmClearOpen && battles.length > 0 && onDeleteBattles && (
        <div className="clear-confirm-bar">
          <div className="clear-confirm-text">Удалить бои из библиотеки?</div>
          <div className="clear-confirm-actions">
            {filteredBattles.length > 0 && filteredBattles.length < battles.length && (
              <button
                type="button"
                className="btn-clear-action btn-clear-filtered"
                disabled={Boolean(deletingAll)}
                onClick={() => {
                  onDeleteBattles({ sessionIds: filteredBattles.map((b) => b.session_id) });
                  setConfirmClearOpen(false);
                }}
              >
                Отфильтрованные ({filteredBattles.length})
              </button>
            )}
            <button
              type="button"
              className="btn-clear-action btn-clear-all"
              disabled={Boolean(deletingAll)}
              onClick={() => {
                onDeleteBattles({ all: true });
                setConfirmClearOpen(false);
              }}
            >
              Все ({battles.length})
            </button>
            <button
              type="button"
              className="btn-clear-action btn-clear-cancel"
              onClick={() => setConfirmClearOpen(false)}
            >
              Отмена
            </button>
          </div>
        </div>
      )}

      <div className="sidebar-filters">
        <div className="field">
          <input
            type="text"
            className="input"
            placeholder="Ник, техника или ID боя…"
            value={searchPlayer}
            onChange={(e) => onSearchPlayerChange(e.target.value)}
          />
        </div>
        <div className="filter-row-2">
          <select
            className="select"
            value={filterLevelId}
            onChange={(e) => {
              const nextLevel = e.target.value;
              if (missionFilter.startsWith('variant:')) {
                setMissionFilter('');
              }
              onFilterLevelIdChange(nextLevel);
            }}
            aria-label="Фильтр по карте"
          >
            <option value="">Все карты</option>
            {uniqueLevels.map(([lvl, info]) => (
              <option key={lvl} value={lvl}>
                {formatMapLabel(lvl, info.nameRu)} ({info.count})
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

        <div className="sidebar-sort-row">
          <span className="sidebar-sort-label">Сортировка:</span>
          <select
            className="select input-sm"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as BattleSortKey)}
            aria-label="Сортировка библиотеки боёв"
          >
            <option value="date_desc">Дата боя: новые</option>
            <option value="date_asc">Дата боя: старые</option>
            <option value="duration_desc">Время боя: дольше</option>
            <option value="duration_asc">Время боя: короче</option>
            <option value="br_desc">БР: выше сначала</option>
            <option value="br_asc">БР: ниже сначала</option>
            <option value="server_first">Сначала серверные</option>
            <option value="local_first">Сначала локальные</option>
          </select>
        </div>

        <div className="segmented-3" role="group" aria-label="Фильтр по источнику реплея">
          <button
            type="button"
            className={`seg-btn ${sourceFilter === 'all' ? 'active' : ''}`}
            onClick={() => setSourceFilter('all')}
            title={`Все бои (${battles.length})`}
          >
            Все
          </button>
          <button
            type="button"
            className={`seg-btn ${sourceFilter === 'server' ? 'active' : ''}`}
            onClick={() => setSourceFilter('server')}
            title={`Только серверные реплеи (${serverCount})`}
          >
            Серверные
          </button>
          <button
            type="button"
            className={`seg-btn ${sourceFilter === 'local' ? 'active' : ''}`}
            onClick={() => setSourceFilter('local')}
            title={`Только локальные реплеи (${localCount})`}
          >
            Локальные
          </button>
        </div>

        <div className="sidebar-adv-toggle-row">
          <button
            type="button"
            className={`btn-adv-toggle ${isAdvOpen ? 'open' : ''}`}
            onClick={() => setAdvFiltersOpen((prev) => !prev)}
            aria-expanded={isAdvOpen}
          >
            <span>
              Фильтры{activeAdvFilterCount > 0 ? ` (${activeAdvFilterCount})` : ''}
            </span>
            <span className="adv-caret">{isAdvOpen ? '▴' : '▾'}</span>
          </button>
          {activeAdvFilterCount > 0 && (
            <button
              type="button"
              className="btn-link btn-link-muted"
              onClick={resetAdvFilters}
            >
              Сбросить
            </button>
          )}
        </div>

        {isAdvOpen && (
          <div className="sidebar-adv-filters">
            <div className="adv-br-row">
              <div className="adv-field">
                <label className="adv-label" htmlFor="filter-br-min">
                  БР от
                </label>
                <select
                  id="filter-br-min"
                  className="select input-sm"
                  value={minBr}
                  onChange={(e) => setMinBr(Number(e.target.value))}
                >
                  <option value={0}>Любой</option>
                  {WT_BR_STEPS.map((br) => (
                    <option key={br} value={br}>
                      {br.toFixed(1)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="adv-field">
                <label className="adv-label" htmlFor="filter-br-max">
                  БР до
                </label>
                <select
                  id="filter-br-max"
                  className="select input-sm"
                  value={maxBr}
                  onChange={(e) => setMaxBr(Number(e.target.value))}
                >
                  <option value={0}>Любой</option>
                  {WT_BR_STEPS.map((br) => (
                    <option key={br} value={br}>
                      {br.toFixed(1)}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="adv-field">
              <label className="adv-label" htmlFor="filter-mission-mode">
                Миссия / точки
              </label>
              <select
                id="filter-mission-mode"
                className="select input-sm"
                value={missionFilter}
                onChange={(e) => setMissionFilter(e.target.value)}
              >
                <option value="">Все миссии</option>
                <option value="dom">Превосходство (3 точки)</option>
                <option value="conq">Захват (1 точка)</option>
                <option value="bttl">Сражение (2 точки)</option>
                <option value="bto">Прорыв</option>
                {filterLevelId && mapVariants.length > 1 && (
                  <optgroup label="Варианты на карте">
                    {mapVariants.map((mv) => (
                      <option key={mv.variant} value={`variant:${mv.variant}`}>
                        {mv.label} · {mv.variant} ({mv.count})
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            </div>

            <div className="adv-field">
              <span className="adv-label">Исход боя</span>
              <div className="segmented-3" role="group" aria-label="Фильтр по исходу боя">
                <button
                  type="button"
                  className={`seg-btn ${resultFilter === 'all' ? 'active' : ''}`}
                  onClick={() => setResultFilter('all')}
                >
                  Все
                </button>
                <button
                  type="button"
                  className={`seg-btn ${resultFilter === 'win' ? 'active' : ''}`}
                  onClick={() => setResultFilter('win')}
                >
                  Победы
                </button>
                <button
                  type="button"
                  className={`seg-btn ${resultFilter === 'loss' ? 'active' : ''}`}
                  onClick={() => setResultFilter('loss')}
                >
                  Пораж.
                </button>
              </div>
            </div>

            <div className="adv-chips-row">
              <button
                type="button"
                className={`chip-btn ${onlyWithAir ? 'active' : ''}`}
                onClick={() => setOnlyWithAir((v) => !v)}
              >
                Авиация
              </button>
              <button
                type="button"
                className={`chip-btn ${onlyWithProj ? 'active' : ''}`}
                onClick={() => setOnlyWithProj((v) => !v)}
              >
                Снаряды 3D
              </button>
            </div>
          </div>
        )}

        <label className="sidebar-toggle-row">
          <input
            type="checkbox"
            checked={hideDemo}
            onChange={(e) => setHideDemo(e.target.checked)}
          />
          <span>Скрыть DEMO</span>
          {demoCount > 0 && <span className="count-muted">({demoCount})</span>}
        </label>

        {(outdatedLocalCount ?? 0) > 0 && onUpgradeLocalReplays && (
          <div className="sidebar-upgrade-bar">
            <div className="sidebar-upgrade-text">
              Устаревших локальных: <strong>{outdatedLocalCount}</strong>
            </div>
            <button
              type="button"
              className="btn btn-sm btn-upgrade-local"
              disabled={Boolean(upgradingLocal)}
              onClick={onUpgradeLocalReplays}
              title="Перепарсить старые локальные реплеи новым парсером (полные 3D-траектории всех самолётов)"
            >
              {upgradingLocal ? 'Обновление…' : '↻ Обновить'}
            </button>
          </div>
        )}

        {mode === 'overlay' && (
          <div className="overlay-bulk-bar">
            <div className="overlay-bulk-info">
              <span>Выбрано: {overlaySelectedIds.length}</span>
              <div className="overlay-bulk-tags">
                {overlayLevelId && <span className="mono-tag">{overlayLevelId}</span>}
                {overlayMissionVariant && (
                  <span className="mono-tag overlay-variant-tag" title="Активный вариант миссии">
                    {overlayMissionVariant}
                  </span>
                )}
              </div>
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
          const isDifferentVariant =
            mode === 'overlay' &&
            overlayLevelId !== '' &&
            overlaySelectedIds.length > 0 &&
            b.level_id === overlayLevelId &&
            Boolean(overlayMissionVariant) &&
            Boolean(b.mission_variant) &&
            b.mission_variant !== overlayMissionVariant;
          const isDimmed = isDifferentMap || isDifferentVariant;
          const cardTitle = isDifferentVariant
            ? 'Другой вариант миссии — клик переключит выборку на этот вариант'
            : undefined;
          const missing = b.telemetry_quality?.missing_chunks;
          const isDemo = b.source === 'demo';
          const isLocal = !b.is_server_replay && !isDemo;
          const missionModeRu = b.mission_label || formatMissionMode(b.mission_mode, b.mission_file);
          const serverSid = extractServerSessionId(b.session_id);
          const isDownloadingThis = downloadingServerId === b.session_id;

          return (
            <div
              key={b.session_id}
              title={cardTitle}
              className={`battle-card ${isSelectedSingle || isCheckedOverlay ? 'selected' : ''} ${
                isDimmed ? 'dimmed' : ''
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
                  <span className="battle-map-name" title={formatMapLabel(b.level_id, b.level_name_ru)}>
                    {formatMapNameShort(b.level_id, b.level_name_ru)}
                  </span>
                  <span className="mode-pill">{formatBattleType(b.battle_type)}</span>
                  {Boolean(b.battle_rating && b.battle_rating > 0) && (
                    <span className="br-pill">БР {b.battle_rating!.toFixed(1)}</span>
                  )}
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
