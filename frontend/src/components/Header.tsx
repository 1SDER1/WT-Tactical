import type { AppMode } from '../types/api';

interface HeaderProps {
  mode: AppMode;
  onModeChange: (mode: AppMode) => void;
  onOpenImport: () => void;
  onHarvestMap: () => void;
  onOpenMapUpload: () => void;
  onOpenHelp: () => void;
  activeLevelId: string | null;
  harvestingMap: boolean;
}

export function Header({
  mode,
  onModeChange,
  onOpenImport,
  onHarvestMap,
  onOpenMapUpload,
  onOpenHelp,
  activeLevelId,
  harvestingMap,
}: HeaderProps) {
  return (
    <header className="app-header">
      <div className="header-brand">
        <div className="brand-emblem" aria-hidden="true">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
            <circle cx="12" cy="12" r="9" stroke="#f59e0b" strokeWidth="1.8" />
            <path d="M12 3v4M12 17v4M3 12h4M17 12h4" stroke="#f59e0b" strokeWidth="1.8" />
            <circle cx="12" cy="12" r="2.2" fill="#38bdf8" />
          </svg>
        </div>
        <div className="brand-text">
          <span className="brand-title">WT Tactical</span>
          <span className="brand-sub">Тактический анализ боёв</span>
        </div>
      </div>

      <nav className="mode-tabs" role="tablist" aria-label="Режим анализа">
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'single'}
          className={`mode-tab ${mode === 'single' ? 'active' : ''}`}
          onClick={() => onModeChange('single')}
        >
          Разбор боя
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'overlay'}
          className={`mode-tab ${mode === 'overlay' ? 'active' : ''}`}
          onClick={() => onModeChange('overlay')}
        >
          Наложение боёв
        </button>
      </nav>

      <div className="header-actions">
        <button type="button" className="btn btn-primary" onClick={onOpenImport}>
          Импорт реплея
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={onHarvestMap}
          disabled={!activeLevelId || harvestingMap}
          title={
            activeLevelId
              ? `Захватить миникарту ${activeLevelId} с localhost:8111 запущенной игры`
              : 'Сначала выберите бой с картой'
          }
        >
          {harvestingMap ? 'Захват 8111…' : 'Захватить карту (8111)'}
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={onOpenMapUpload}
          disabled={!activeLevelId}
          title={
            activeLevelId
              ? `Загрузить PNG/JPG миникарту для ${activeLevelId}`
              : 'Сначала выберите бой с картой'
          }
        >
          Загрузить PNG карты
        </button>
        <button
          type="button"
          className="btn btn-help"
          onClick={onOpenHelp}
          title="Открыть руководство и список возможностей (F1 или ?)"
        >
          ? Помощь
        </button>
      </div>
    </header>
  );
}
