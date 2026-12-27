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
  inferBattleDomain,
  inferMissionMode,
  type BattleDomain,
} from '../utils/format';

type SortKey = 'date' | 'count' | 'duration' | 'alpha';
type SortDir = 'desc' | 'asc';
type DomainFilter = 'all' | BattleDomain;

const DOMAIN_OPTIONS: { value: DomainFilter; label: string }[] = [
  { value: 'all', label: 'Все' },
  { value: 'ground', label: 'Танки' },
  { value: 'air', label: 'Авиа' },
  { value: 'naval', label: 'Флот' },
];

const WT_BR_STEPS = [
  1.0, 1.3, 1.7, 2.0, 2.3, 2.7, 3.0, 3.3, 3.7, 4.0, 4.3, 4.7, 5.0, 5.3, 5.7, 6.0, 6.3, 6.7, 7.0,
  7.3, 7.7, 8.0, 8.3, 8.7, 9.0, 9.3, 9.7, 10.0, 10.3, 10.7, 11.0, 11.3, 11.7, 12.0, 12.3, 12.7,
  13.0, 13.3, 13.7, 14.0,
];

const MISSION_MODE_ORDER = [
  'dom',
  'conq',
  'bttl',
  'bto',
  'ec',
  'air_dom',
  'air_gs',
  'ndom',
  'nconq',
  'nbttl',
  'nenc',
] as const;

interface MapGroup {
  key: string;
  levelId: string;
  nameRu: string;
  missionVariant: string;
  isLarge: boolean;
  displayTitle: string;
  displaySub: string;
  count: number;
  latestDate: number;
  earliestDate: number;
  maxDuration: number;
  minDuration: number;
  battles: BattleMeta[];
}

interface BattleSidebarProps {
  mode: AppMode;
  battles: BattleMeta[];
  loading: boolean;
  selectedSessionId: string | null;
  onSelectBattle: (sessionId: string) => void;
  overlayLevelId: string;
  overlayMissionVariant?: string;
  overlaySelectedIds: string[];
  onToggleOverlayBattle: (battle: BattleMeta) => void;
  onSelectOverlayGroup: (levelId: string, missionVariant: string, sessionIds: string[]) => void;
  onClearOverlaySelection: () => void;
  overlayHoveredSessionId?: string | null;
  onHoverOverlaySession?: (sessionId: string | null) => void;
  overlayTrackColors?: Record<string, string>;
  onOpenBattle?: (sessionId: string) => void;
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
  selectedSessionId,
  onSelectBattle,
  overlayLevelId,
  overlayMissionVariant,
  overlaySelectedIds,
  onToggleOverlayBattle,
  onSelectOverlayGroup,
  onClearOverlaySelection,
  overlayHoveredSessionId,
  onHoverOverlaySession,
  overlayTrackColors,
  onOpenBattle,
  onDeleteBattle,
  onDeleteBattles,
  deletingAll,
  onDownloadServerReplay,
  downloadingServerId,
  outdatedLocalCount,
  upgradingLocal,
  onUpgradeLocalReplays,
}: BattleSidebarProps) {
  const [domainFilter, setDomainFilter] = useState<DomainFilter>('all');
  const [missionFilter, setMissionFilter] = useState<string>('');
  const [minBr, setMinBr] = useState<number>(0);
  const [maxBr, setMaxBr] = useState<number>(0);
  const [sortKey, setSortKey] = useState<SortKey>('date');
  const [sortDir, setSortDir] = useState<SortDir>('desc');
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  const domainBattles = useMemo(() => {
    if (domainFilter === 'all') return battles;
    return battles.filter((b) => inferBattleDomain(b) === domainFilter);
  }, [battles, domainFilter]);

  const { missionModeOptions, missionLabelOptions } = useMemo(() => {
    const modeCounts = new Map<string, number>();
    const labelCounts = new Map<string, number>();

    for (const b of domainBattles) {
      const m = inferMissionMode(b.mission_mode, b.mission_file);
      if (m && (MISSION_MODE_ORDER as readonly string[]).includes(m)) {
        modeCounts.set(m, (modeCounts.get(m) ?? 0) + 1);
      }
      const lbl = (b.mission_label || '').trim();
      if (lbl) {
        labelCounts.set(lbl, (labelCounts.get(lbl) ?? 0) + 1);
      }
    }

    const modes = MISSION_MODE_ORDER.filter((m) => (modeCounts.get(m) ?? 0) > 0)
      .map((m) => ({
        value: `mode:${m}`,
        label: `${formatMissionMode(m)} (${modeCounts.get(m) ?? 0})`,
      }));

    const labels = Array.from(labelCounts.entries())
      .sort((a, b) => a[0].localeCompare(b[0], 'ru'))
      .map(([lbl, count]) => ({
        value: `label:${lbl}`,
        label: `${lbl} (${count})`,
      }));

    return { missionModeOptions: modes, missionLabelOptions: labels };
  }, [domainBattles]);

  const filteredBattles = useMemo(() => {
    return domainBattles.filter((b) => {
      const br = b.battle_rating ?? 0;
      if (minBr > 0 && br < minBr) return false;
      if (maxBr > 0 && (br <= 0 || br > maxBr)) return false;

      if (missionFilter) {
        if (missionFilter.startsWith('mode:')) {
          const targetMode = missionFilter.slice('mode:'.length);
          const modeKey = inferMissionMode(b.mission_mode, b.mission_file);
          if (modeKey !== targetMode) return false;
        } else if (missionFilter.startsWith('label:')) {
          const targetLabel = missionFilter.slice('label:'.length);
          if ((b.mission_label || '').trim() !== targetLabel) return false;
        }
      }

      return true;
    });
  }, [domainBattles, minBr, maxBr, missionFilter]);

  const mapGroups = useMemo(() => {
    const byGroup = new Map<string, BattleMeta[]>();
    for (const b of filteredBattles) {
      const groupKey = `${b.level_id}::${
        b.mission_variant || inferMissionMode(b.mission_mode, b.mission_file) || 'default'
      }`;
      const arr = byGroup.get(groupKey);
      if (arr) {
        arr.push(b);
      } else {
        byGroup.set(groupKey, [b]);
      }
    }

    const mult = sortDir === 'desc' ? -1 : 1;
    const groups: MapGroup[] = [];

    for (const [key, list] of byGroup.entries()) {
      const rep = list[0];
      const levelId = rep.level_id || 'unknown';
      const missionVariant = rep.mission_variant || '';
      let firstNameRu: string | undefined;
      let firstLabel: string | undefined;
      let latestDate = -Infinity;
      let earliestDate = Infinity;
      let maxDuration = -Infinity;
      let minDuration = Infinity;

      for (const b of list) {
        if (!firstNameRu && b.level_name_ru) {
          firstNameRu = b.level_name_ru;
        }
        if (!firstLabel && b.mission_label) {
          firstLabel = b.mission_label;
        }
        const st = b.start_time || 0;
        if (st > latestDate) latestDate = st;
        if (st < earliestDate) earliestDate = st;

        const dur = b.duration_sec || 0;
        if (dur > maxDuration) maxDuration = dur;
        if (dur < minDuration) minDuration = dur;
      }

      const baseMapName = formatMapNameShort(levelId, firstNameRu);
      const rawLabel =
        firstLabel || formatMissionMode(rep.mission_mode, rep.mission_file) || '';
      const isLarge = rawLabel.includes('Большая');
      const cleanLabel = rawLabel.replace(/\s*·\s*Большая\b/g, '').trim();

      let displayTitle = baseMapName;
      let displaySub = cleanLabel;
      const sepIdx = cleanLabel.indexOf(' · ');
      if (sepIdx !== -1) {
        displayTitle = cleanLabel.slice(0, sepIdx).trim() || baseMapName;
        displaySub = cleanLabel.slice(sepIdx + 3).trim();
      }

      const sortedBattles = [...list].sort((a, b) => {
        switch (sortKey) {
          case 'date':
            return (
              ((a.start_time || 0) - (b.start_time || 0)) * mult ||
              a.session_id.localeCompare(b.session_id)
            );
          case 'count':
          case 'alpha':
            return (
              (b.start_time || 0) - (a.start_time || 0) ||
              a.session_id.localeCompare(b.session_id)
            );
          case 'duration':
            return (
              ((a.duration_sec || 0) - (b.duration_sec || 0)) * mult ||
              (b.start_time || 0) - (a.start_time || 0) ||
              a.session_id.localeCompare(b.session_id)
            );
        }
      });

      groups.push({
        key,
        levelId,
        nameRu: baseMapName,
        missionVariant,
        isLarge,
        displayTitle,
        displaySub,
        count: list.length,
        latestDate: Number.isFinite(latestDate) ? latestDate : 0,
        earliestDate: Number.isFinite(earliestDate) ? earliestDate : 0,
        maxDuration: Number.isFinite(maxDuration) ? maxDuration : 0,
        minDuration: Number.isFinite(minDuration) ? minDuration : 0,
        battles: sortedBattles,
      });
    }

    groups.sort((a, b) => {
      switch (sortKey) {
        case 'date':
          return (
            (sortDir === 'desc'
              ? b.latestDate - a.latestDate
              : a.earliestDate - b.earliestDate) ||
            a.displayTitle.localeCompare(b.displayTitle, 'ru') ||
            a.displaySub.localeCompare(b.displaySub, 'ru')
          );
        case 'count':
          return (
            (a.count - b.count) * mult ||
            b.latestDate - a.latestDate ||
            a.displayTitle.localeCompare(b.displayTitle, 'ru') ||
            a.displaySub.localeCompare(b.displaySub, 'ru')
          );
        case 'duration':
          return (
            (sortDir === 'desc'
              ? b.maxDuration - a.maxDuration
              : a.minDuration - b.minDuration) ||
            b.latestDate - a.latestDate ||
            a.displayTitle.localeCompare(b.displayTitle, 'ru') ||
            a.displaySub.localeCompare(b.displaySub, 'ru')
          );
        case 'alpha': {
          const cmp =
            a.displayTitle.localeCompare(b.displayTitle, 'ru') ||
            (a.isLarge === b.isLarge ? 0 : a.isLarge ? 1 : -1) ||
            a.displaySub.localeCompare(b.displaySub, 'ru') ||
            b.latestDate - a.latestDate;
          return sortDir === 'asc' ? cmp : -cmp;
        }
      }
    });

    return groups;
  }, [filteredBattles, sortKey, sortDir]);

  const selectedSet = useMemo(() => new Set(overlaySelectedIds), [overlaySelectedIds]);

  const overlayMapNameRu = useMemo(() => {
    if (!overlayLevelId) return undefined;
    return battles.find((b) => b.level_id === overlayLevelId && b.level_name_ru)?.level_name_ru;
  }, [battles, overlayLevelId]);

  const handleSortClick = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'alpha' ? 'asc' : 'desc');
    }
  };

  const handleDomainChange = (next: DomainFilter) => {
    setDomainFilter(next);
    if (!missionFilter) return;
    const nextBattles =
      next === 'all' ? battles : battles.filter((b) => inferBattleDomain(b) === next);
    const stillValid = nextBattles.some((b) => {
      if (missionFilter.startsWith('mode:')) {
        return inferMissionMode(b.mission_mode, b.mission_file) === missionFilter.slice(5);
      }
      if (missionFilter.startsWith('label:')) {
        return (b.mission_label || '').trim() === missionFilter.slice(6);
      }
      return false;
    });
    if (!stillValid) {
      setMissionFilter('');
    }
  };

  const toggleGroup = (groupKey: string) => {
    setExpandedGroups((prev) => ({ ...prev, [groupKey]: !prev[groupKey] }));
  };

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
        <div className="segmented-4" role="group" aria-label="Тип боёв">
          {DOMAIN_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className={`seg-btn ${domainFilter === opt.value ? 'active' : ''}`}
              onClick={() => handleDomainChange(opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="sidebar-filter-row">
          <select
            className="select input-sm"
            value={missionFilter}
            onChange={(e) => setMissionFilter(e.target.value)}
            aria-label="Режим игры"
          >
            <option value="">Режим игры: все</option>
            {missionModeOptions.length > 0 && (
              <optgroup label="Тип режима">
                {missionModeOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </optgroup>
            )}
            {missionLabelOptions.length > 0 && (
              <optgroup label="Раскладка и точки">
                {missionLabelOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </div>

        <div className="sidebar-br-row">
          <span className="sidebar-br-label">БР</span>
          <select
            className="select input-sm"
            value={minBr}
            onChange={(e) => setMinBr(Number(e.target.value))}
            aria-label="БР от"
          >
            <option value={0}>от</option>
            {WT_BR_STEPS.map((br) => (
              <option key={br} value={br}>
                {br.toFixed(1)}
              </option>
            ))}
          </select>
          <span className="sidebar-br-sep">—</span>
          <select
            className="select input-sm"
            value={maxBr}
            onChange={(e) => setMaxBr(Number(e.target.value))}
            aria-label="БР до"
          >
            <option value={0}>до</option>
            {WT_BR_STEPS.map((br) => (
              <option key={br} value={br}>
                {br.toFixed(1)}
              </option>
            ))}
          </select>
        </div>

        <div className="sidebar-sort-bar" role="group" aria-label="Сортировка боёв">
          <button
            type="button"
            className={`sort-pill-btn ${sortKey === 'date' ? 'active' : ''}`}
            onClick={() => handleSortClick('date')}
          >
            <span>По дате</span>
            {sortKey === 'date' && (
              <span className="sort-arrow">{sortDir === 'desc' ? '▾' : '▴'}</span>
            )}
          </button>
          <button
            type="button"
            className={`sort-pill-btn ${sortKey === 'count' ? 'active' : ''}`}
            onClick={() => handleSortClick('count')}
            title="По количеству боёв на одинаковой карте с тем же режимом и точками"
          >
            <span>По боям</span>
            {sortKey === 'count' && (
              <span className="sort-arrow">{sortDir === 'desc' ? '▾' : '▴'}</span>
            )}
          </button>
          <button
            type="button"
            className={`sort-pill-btn ${sortKey === 'duration' ? 'active' : ''}`}
            onClick={() => handleSortClick('duration')}
            title="По длительности боя"
          >
            <span>По времени</span>
            {sortKey === 'duration' && (
              <span className="sort-arrow">{sortDir === 'desc' ? '▾' : '▴'}</span>
            )}
          </button>
          <button
            type="button"
            className={`sort-pill-btn ${sortKey === 'alpha' ? 'active' : ''}`}
            onClick={() => handleSortClick('alpha')}
            title="По алфавиту (название карты)"
          >
            <span>А–Я</span>
            {sortKey === 'alpha' && (
              <span className="sort-arrow">{sortDir === 'desc' ? '▾' : '▴'}</span>
            )}
          </button>
        </div>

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

        {mode === 'overlay' && overlaySelectedIds.length > 0 && (
          <div className="overlay-bulk-bar">
            <div className="overlay-bulk-info">
              <span>Выбрано: {overlaySelectedIds.length}</span>
              <div className="overlay-bulk-tags">
                {overlayLevelId && (
                  <span className="mono-tag" title={overlayLevelId}>
                    {formatMapNameShort(overlayLevelId, overlayMapNameRu)}
                  </span>
                )}
                {overlayMissionVariant && (
                  <span className="mono-tag overlay-variant-tag" title="Активный вариант миссии">
                    {overlayMissionVariant}
                  </span>
                )}
              </div>
            </div>
            <div className="overlay-bulk-btns">
              <button
                type="button"
                className="btn-link btn-link-muted"
                onClick={onClearOverlaySelection}
              >
                Сбросить
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="battle-list">
        {loading && battles.length === 0 && (
          <div className="sidebar-empty">Загрузка библиотеки…</div>
        )}
        {!loading && mapGroups.length === 0 && (
          <div className="sidebar-empty">
            Бои не найдены. Нажмите «Импорт реплея», чтобы добавить серверные или локальные
            реплеи.
          </div>
        )}

        {mapGroups.map((g) => {
          const isOpen = Boolean(expandedGroups[g.key]);
          const hasSelectedInGroup =
            mode === 'overlay' && g.battles.some((b) => selectedSet.has(b.session_id));
          const allSelected =
            mode === 'overlay' &&
            g.battles.length > 0 &&
            g.battles.every((b) => selectedSet.has(b.session_id));

          return (
            <div
              key={g.key}
              className={`map-group ${isOpen ? 'open' : ''} ${
                hasSelectedInGroup ? 'has-selected' : ''
              }`}
            >
              <div className="map-group-header">
                <button
                  type="button"
                  className="map-group-trigger"
                  onClick={() => toggleGroup(g.key)}
                  aria-expanded={isOpen}
                >
                  <span className="map-group-chevron">{isOpen ? '▾' : '▸'}</span>
                  <div className="map-group-title-col">
                    <div className="map-group-title-row">
                      <span className="map-group-title" title={formatMapLabel(g.levelId, g.nameRu)}>
                        {g.displayTitle}
                      </span>
                      {g.isLarge && <span className="map-group-large-pill">Большая</span>}
                    </div>
                    {g.displaySub && <div className="map-group-sub">{g.displaySub}</div>}
                  </div>
                  <span className="map-group-count">{g.count}</span>
                </button>
                {mode === 'overlay' && (
                  <button
                    type="button"
                    className={`map-group-overlay-btn ${allSelected ? 'is-active' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (allSelected) {
                        onClearOverlaySelection();
                      } else {
                        onSelectOverlayGroup(
                          g.levelId,
                          g.missionVariant,
                          g.battles.map((b) => b.session_id)
                        );
                      }
                    }}
                    title={
                      allSelected
                        ? 'Снять выбор со всех боёв группы'
                        : 'Выбрать все бои этой совместимой раскладки для наложения'
                    }
                  >
                    {allSelected ? 'Снять' : 'Выбрать все'}
                  </button>
                )}
              </div>

              {isOpen && (
                <div className="map-group-body">
                  {g.battles.map((b) => {
                    const isSelectedSingle =
                      mode === 'single' && selectedSessionId === b.session_id;
                    const isCheckedOverlay = mode === 'overlay' && selectedSet.has(b.session_id);
                    const isHoveredOverlay =
                      mode === 'overlay' && overlayHoveredSessionId === b.session_id;
                    const trackColor = isCheckedOverlay
                      ? overlayTrackColors?.[b.session_id]
                      : undefined;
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
                    const isLocal = !b.is_server_replay && b.source !== 'demo';
                    const serverSid = extractServerSessionId(b.session_id);
                    const isDownloadingThis = downloadingServerId === b.session_id;
                    const dateLabel = formatDate(b.start_time);

                    return (
                      <div
                        key={b.session_id}
                        title={cardTitle}
                        className={`battle-card ${
                          isSelectedSingle || isCheckedOverlay ? 'selected' : ''
                        } ${isDimmed ? 'dimmed' : ''} ${
                          isHoveredOverlay ? 'battle-card-hovered' : ''
                        }`}
                        onMouseEnter={
                          mode === 'overlay'
                            ? () => onHoverOverlaySession?.(b.session_id)
                            : undefined
                        }
                        onMouseLeave={
                          mode === 'overlay' ? () => onHoverOverlaySession?.(null) : undefined
                        }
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
                            {trackColor && (
                              <span
                                className="color-swatch"
                                style={{ backgroundColor: trackColor }}
                              />
                            )}
                            <span className="battle-map-name" title={dateLabel}>
                              {dateLabel}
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

                        <div className="battle-card-meta">
                          <span>{formatTime(b.duration_sec)}</span>
                          <div className="battle-card-badges">
                            {b.is_server_replay ? (
                              <span className="badge badge-server">Серверный</span>
                            ) : (
                              <span
                                className="badge badge-local"
                                title="В локальных клиентских реплеях враги за пределами зоны видимости не записываются сервером"
                              >
                                Локальный
                              </span>
                            )}
                            {b.result === 'win' && (
                              <span className="badge badge-win">Победа</span>
                            )}
                            {b.result === 'loss' && (
                              <span className="badge badge-loss">Пораж.</span>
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
                        </div>

                        {((isLocal && serverSid) || (mode === 'overlay' && onOpenBattle)) && (
                          <div className="battle-card-foot">
                            {isLocal && serverSid ? (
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
                                {isDownloadingThis ? 'Загрузка…' : '↓ Скачать серверный'}
                              </button>
                            ) : (
                              <span />
                            )}
                            {mode === 'overlay' && onOpenBattle && (
                              <button
                                type="button"
                                className="battle-card-open-btn"
                                title="Открыть разбор этого боя"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onOpenBattle(b.session_id);
                                }}
                              >
                                Разбор →
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
}
