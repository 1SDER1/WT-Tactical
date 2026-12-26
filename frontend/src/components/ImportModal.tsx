import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  importByUrl,
  importDemo,
  importFiles,
  importLocalBatch,
  importLocalReplay,
  listLocalReplays,
} from '../api/client';
import type { BattleMeta, LocalReplayInfo } from '../types/api';
import {
  formatBattleType,
  formatFileSize,
  formatFlexibleDate,
  formatMapLabel,
  formatMapNameShort,
  formatMissionMode,
  shortSessionId,
} from '../utils/format';

interface ImportModalProps {
  open: boolean;
  onClose: () => void;
  onImported: (battles: BattleMeta[], message: string) => void;
}

type ImportTab = 'url' | 'files' | 'local';

const DEFAULT_LOCAL_DIR = '';

export function ImportModal({ open, onClose, onImported }: ImportModalProps) {
  const [activeTab, setActiveTab] = useState<ImportTab>('url');
  const [urlInput, setUrlInput] = useState('');
  const [demoPlayer, setDemoPlayer] = useState('PlayerOne');
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [dragActive, setDragActive] = useState(false);

  // Local PC replays scanner state
  const [localDir, setLocalDir] = useState(DEFAULT_LOCAL_DIR);
  const [localReplays, setLocalReplays] = useState<LocalReplayInfo[]>([]);
  const [localScanned, setLocalScanned] = useState(false);
  const [scanningLocal, setScanningLocal] = useState(false);
  const [localWarning, setLocalWarning] = useState<string | null>(null);
  const [importingLocalPath, setImportingLocalPath] = useState<string | null>(null);
  const [selectedMaps, setSelectedMaps] = useState<string[]>([]);
  const [mapSearch, setMapSearch] = useState<string>('');
  const [localBattleType, setLocalBattleType] = useState<string>('');
  const [localTanksOnly, setLocalTanksOnly] = useState<boolean>(true);
  const [localOnlyNew, setLocalOnlyNew] = useState<boolean>(false);

  const [busyAction, setBusyAction] = useState<'url' | 'files' | 'demo' | 'local' | 'batch' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleScanLocal = useCallback(async (dirToScan: string) => {
    setError(null);
    setLocalWarning(null);
    setScanningLocal(true);
    try {
      const res = await listLocalReplays(dirToScan);
      if (res.dir) {
        setLocalDir(res.dir);
      }
      setLocalReplays(res.replays ?? []);
      setLocalScanned(true);
      if (res.error) {
        setLocalWarning(res.error);
      }
    } catch (err) {
      setLocalReplays([]);
      setLocalScanned(true);
      setError(err instanceof Error ? err.message : 'Не удалось просканировать папку реплеев');
    } finally {
      setScanningLocal(false);
    }
  }, []);

  // Auto-scan when switching to Local (PC) tab for the first time
  useEffect(() => {
    if (open && activeTab === 'local' && !localScanned && !scanningLocal) {
      void handleScanLocal(localDir);
    }
  }, [open, activeTab, localScanned, scanningLocal, localDir, handleScanLocal]);

  const baseLocalReplays = useMemo(() => {
    return localReplays.filter((item) => {
      if (localTanksOnly && item.is_tank === false) return false;
      if (localBattleType && (item.battle_type || '').toLowerCase() !== localBattleType) return false;
      return true;
    });
  }, [localReplays, localTanksOnly, localBattleType]);

  const localMapCounts = useMemo(() => {
    const counts = new Map<string, { total: number; fresh: number }>();
    for (const item of baseLocalReplays) {
      if (!item.level_id) continue;
      const entry = counts.get(item.level_id) ?? { total: 0, fresh: 0 };
      entry.total += 1;
      if (!item.already_imported) {
        entry.fresh += 1;
      }
      counts.set(item.level_id, entry);
    }
    return Array.from(counts.entries()).sort(
      (a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0])
    );
  }, [baseLocalReplays]);

  const visibleMapCounts = useMemo(() => {
    const q = mapSearch.trim().toLowerCase();
    if (!q) return localMapCounts;
    return localMapCounts.filter(
      ([lvl]) => lvl.toLowerCase().includes(q) || formatMapLabel(lvl).toLowerCase().includes(q)
    );
  }, [localMapCounts, mapSearch]);

  const filteredLocalReplays = useMemo(() => {
    const selectedSet = new Set(selectedMaps);
    return baseLocalReplays.filter((item) => {
      if (selectedSet.size > 0 && !selectedSet.has(item.level_id)) return false;
      if (localOnlyNew && item.already_imported) return false;
      return true;
    });
  }, [baseLocalReplays, selectedMaps, localOnlyNew]);

  const freshFilteredReplays = useMemo(
    () => filteredLocalReplays.filter((r) => !r.already_imported),
    [filteredLocalReplays]
  );

  if (!open) return null;

  const handleUrlSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!urlInput.trim()) return;
    setError(null);
    setBusyAction('url');
    try {
      const res = await importByUrl(urlInput.trim());
      const dl = res.download;
      const msg = dl
        ? `Серверный реплей ${dl.session_hex} загружен (частей: ${dl.chunk_paths?.length ?? dl.downloaded}${dl.from_cache ? ', из кеша' : ''}).`
        : `Реплей ${res.battle.session_id} импортирован.`;
      setUrlInput('');
      onImported([res.battle], msg);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось скачать серверный реплей');
    } finally {
      setBusyAction(null);
    }
  };

  const handleFilesSubmit = async () => {
    if (selectedFiles.length === 0) return;
    setError(null);
    setBusyAction('files');
    try {
      const res = await importFiles(selectedFiles);
      setSelectedFiles([]);
      onImported([res.battle], `Импортирован реплей (${res.battle.level_id}).`);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка загрузки файлов .wrpl / .zip');
    } finally {
      setBusyAction(null);
    }
  };

  const handleImportLocalItem = async (item: LocalReplayInfo) => {
    setError(null);
    setBusyAction('local');
    setImportingLocalPath(item.path);
    try {
      const res = await importLocalReplay(item.path);
      onImported(
        [res.battle],
        `Импортирован локальный реплей «${item.filename}» (${res.battle.level_id}).`
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Не удалось импортировать ${item.filename}`);
    } finally {
      setBusyAction(null);
      setImportingLocalPath(null);
    }
  };

  const toggleMap = (lvl: string) => {
    setSelectedMaps((prev) =>
      prev.includes(lvl) ? prev.filter((id) => id !== lvl) : [...prev, lvl]
    );
  };

  const selectVisibleMaps = () => {
    setSelectedMaps((prev) => {
      const next = new Set(prev);
      for (const [lvl] of visibleMapCounts) {
        next.add(lvl);
      }
      return Array.from(next);
    });
  };

  const handleImportLocalBatchAction = async () => {
    const paths = freshFilteredReplays.map((r) => r.path);
    if (paths.length === 0) {
      setError('Все отфильтрованные реплеи уже импортированы.');
      return;
    }
    setError(null);
    setBusyAction('batch');
    try {
      const res = await importLocalBatch({ paths, skip_existing: true });
      let label = 'выбранные локальные';
      if (selectedMaps.length === 1) {
        label = formatMapLabel(selectedMaps[0]);
      } else if (selectedMaps.length > 1) {
        label = `выбранных карт: ${selectedMaps.length}`;
      }
      onImported(
        res.imported ?? [],
        `Импортировано ${res.imported?.length ?? 0} боёв (${label})${res.skipped ? `, пропущено: ${res.skipped}` : ''}.`
      );
      await handleScanLocal(localDir);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка массового импорта реплеев');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDemoSubmit = async () => {
    setError(null);
    setBusyAction('demo');
    try {
      const res = await importDemo(demoPlayer.trim() || 'PlayerOne');
      onImported(
        res.battles,
        `Созданы демо-бои (${res.battles.length} шт.) для «${demoPlayer.trim() || 'PlayerOne'}».`
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось создать демо-бои');
    } finally {
      setBusyAction(null);
    }
  };

  const acceptFiles = (list: FileList | null) => {
    if (!list || list.length === 0) return;
    const arr = Array.from(list).filter(
      (f) => f.name.toLowerCase().endsWith('.wrpl') || f.name.toLowerCase().endsWith('.zip')
    );
    if (arr.length === 0) {
      setError('Поддерживаются только файлы .wrpl (одна или несколько частей) или .zip архивы.');
      return;
    }
    setError(null);
    setSelectedFiles(arr);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-card-lg" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>Импорт реплея</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Закрыть">
            ×
          </button>
        </div>

        {/* 3-Tab Switcher */}
        <div className="modal-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'url'}
            className={`modal-tab ${activeTab === 'url' ? 'active' : ''}`}
            onClick={() => {
              setError(null);
              setActiveTab('url');
            }}
          >
            По ссылке
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'files'}
            className={`modal-tab ${activeTab === 'files' ? 'active' : ''}`}
            onClick={() => {
              setError(null);
              setActiveTab('files');
            }}
          >
            Файлы .wrpl
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'local'}
            className={`modal-tab ${activeTab === 'local' ? 'active' : ''}`}
            onClick={() => {
              setError(null);
              setActiveTab('local');
            }}
          >
            Локальные (ПК)
          </button>
        </div>

        <div className="modal-body">
          {error && <div className="alert-error">{error}</div>}

          {/* Tab 1: Server Replay URL / Session ID */}
          {activeTab === 'url' && (
            <form className="import-block" onSubmit={handleUrlSubmit}>
              <div className="import-block-title">Серверный реплей по URL или Session ID</div>
              <p className="import-block-desc">
                Вставьте ссылку <code>warthunder.com/.../tournament/replay/&lt;id&gt;</code>,
                десятичный ID или 16-символьный hex — все части <code>0000.wrpl..00NN.wrpl</code>{' '}
                скачаются автоматически с CDN без логина.
              </p>
              <div className="import-inline-row">
                <input
                  type="text"
                  className="input"
                  placeholder="https://warthunder.com/ru/tournament/replay/... или Session ID"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  disabled={busyAction !== null}
                />
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={!urlInput.trim() || busyAction !== null}
                >
                  {busyAction === 'url' ? 'Загрузка…' : 'Скачать'}
                </button>
              </div>
            </form>
          )}

          {/* Tab 2: Upload .wrpl / .zip */}
          {activeTab === 'files' && (
            <div className="import-block">
              <div className="import-block-title">Загрузка файлов .wrpl или .zip</div>
              <div
                className={`dropzone ${dragActive ? 'active' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragActive(true);
                }}
                onDragLeave={() => setDragActive(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragActive(false);
                  acceptFiles(e.dataTransfer.files);
                }}
                onClick={() => fileInputRef.current?.click()}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept=".wrpl,.zip"
                  style={{ display: 'none' }}
                  onChange={(e) => acceptFiles(e.target.files)}
                />
                {selectedFiles.length === 0 ? (
                  <>
                    <div className="dropzone-main">
                      Перетащите файлы <code>.wrpl</code> / <code>.zip</code> сюда или нажмите для
                      выбора
                    </div>
                    <div className="dropzone-sub">
                      Можно выделить сразу все части одного серверного боя (0000.wrpl..00NN.wrpl)
                    </div>
                  </>
                ) : (
                  <div className="dropzone-selected">
                    <strong>Выбрано файлов: {selectedFiles.length}</strong>
                    <div className="dropzone-filelist">
                      {selectedFiles
                        .slice(0, 6)
                        .map((f) => f.name)
                        .join(', ')}
                      {selectedFiles.length > 6 ? ` и ещё ${selectedFiles.length - 6}` : ''}
                    </div>
                  </div>
                )}
              </div>
              {selectedFiles.length > 0 && (
                <div className="import-actions-right">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setSelectedFiles([])}
                    disabled={busyAction !== null}
                  >
                    Очистить
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleFilesSubmit}
                    disabled={busyAction !== null}
                  >
                    {busyAction === 'files' ? 'Разбор…' : 'Загрузить и разобрать'}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Tab 3: Local PC Replays Folder Scanner */}
          {activeTab === 'local' && (
            <div className="import-block">
              <div className="import-block-title">Папка локальных реплеев War Thunder (ПК)</div>
              <p className="import-block-desc">
                Укажите путь к папке <code>Replays</code> вашей игры и нажмите «Сканировать» для
                импорта боёв в 1 клик.
              </p>
              <form
                className="import-inline-row"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleScanLocal(localDir);
                }}
              >
                <input
                  type="text"
                  className="input"
                  value={localDir}
                  onChange={(e) => setLocalDir(e.target.value)}
                  placeholder="C:\Program Files (x86)\Steam\steamapps\common\War Thunder\Replays"
                  disabled={scanningLocal || busyAction !== null}
                />
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={!localDir.trim() || scanningLocal || busyAction !== null}
                >
                  {scanningLocal ? 'Поиск…' : 'Сканировать'}
                </button>
              </form>

              {localWarning && <div className="alert-warn">{localWarning}</div>}

              {!scanningLocal && localReplays.length > 0 && (
                <>
                  <div className="local-map-filter-box">
                    <div className="local-map-filter-head">
                      <div className="local-map-filter-title">
                        <span>Фильтр по картам</span>
                        <span className="mode-pill">
                          {selectedMaps.length > 0
                            ? `Выбрано карт: ${selectedMaps.length}`
                            : `Все карты (${localMapCounts.length})`}
                        </span>
                      </div>
                      <div className="local-map-filter-actions">
                        {mapSearch.trim() && visibleMapCounts.length > 0 && (
                          <button
                            type="button"
                            className="btn-link"
                            onClick={selectVisibleMaps}
                          >
                            Выбрать найденные
                          </button>
                        )}
                        {selectedMaps.length > 0 && (
                          <button
                            type="button"
                            className="btn-link btn-link-muted"
                            onClick={() => setSelectedMaps([])}
                          >
                            Сбросить
                          </button>
                        )}
                      </div>
                    </div>
                    <input
                      type="text"
                      className="input input-sm"
                      placeholder="Поиск карты (Польша, sinai, avg_…)…"
                      value={mapSearch}
                      onChange={(e) => setMapSearch(e.target.value)}
                      aria-label="Поиск карты"
                    />
                    <div className="local-map-chips">
                      {visibleMapCounts.length === 0 ? (
                        <span className="local-map-chips-empty">Карты не найдены</span>
                      ) : (
                        visibleMapCounts.map(([lvl, counts]) => {
                          const isSelected = selectedMaps.includes(lvl);
                          const tooltip =
                            counts.fresh > 0 && counts.fresh < counts.total
                              ? `${formatMapLabel(lvl)} · Новых: ${counts.fresh} из ${counts.total}`
                              : formatMapLabel(lvl);
                          return (
                            <button
                              key={lvl}
                              type="button"
                              className={`local-map-chip ${isSelected ? 'active' : ''}`}
                              onClick={() => toggleMap(lvl)}
                              title={tooltip}
                            >
                              <span>{formatMapNameShort(lvl)}</span>
                              <span className="local-map-chip-count">{counts.total}</span>
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>

                  <div className="local-batch-bar">
                    <select
                      className="select input-sm local-bt-select"
                      value={localBattleType}
                      onChange={(e) => setLocalBattleType(e.target.value)}
                      aria-label="Режим боя"
                    >
                      <option value="">Все режимы</option>
                      <option value="realistic">РБ</option>
                      <option value="arcade">АБ</option>
                      <option value="simulator">СБ</option>
                    </select>
                    <label className="sidebar-toggle-row">
                      <input
                        type="checkbox"
                        checked={localTanksOnly}
                        onChange={(e) => setLocalTanksOnly(e.target.checked)}
                      />
                      <span>Только ТРБ/танки</span>
                    </label>
                    <label className="sidebar-toggle-row">
                      <input
                        type="checkbox"
                        checked={localOnlyNew}
                        onChange={(e) => setLocalOnlyNew(e.target.checked)}
                      />
                      <span>Только новые</span>
                    </label>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busyAction !== null || freshFilteredReplays.length === 0}
                      onClick={() => void handleImportLocalBatchAction()}
                    >
                      {busyAction === 'batch'
                        ? 'Импорт…'
                        : selectedMaps.length > 0
                          ? `Импорт выбранных карт (${freshFilteredReplays.length})`
                          : `Импорт новых (${freshFilteredReplays.length})`}
                    </button>
                  </div>
                </>
              )}

              <div className="local-replays-list">
                {scanningLocal && (
                  <div className="local-replays-empty">Сканирование папки с реплеями…</div>
                )}
                {!scanningLocal && localScanned && filteredLocalReplays.length === 0 && !localWarning && (
                  <div className="local-replays-empty">
                    Файлы <code>.wrpl</code> по текущему фильтру не найдены.
                  </div>
                )}
                {!scanningLocal &&
                  filteredLocalReplays.map((item) => {
                    const missionModeRu = formatMissionMode(item.mission_mode, item.mission_file);
                    const isImportingThis = importingLocalPath === item.path;
                    return (
                      <div key={item.path} className="local-replay-row">
                        <div className="local-replay-info">
                          <div className="local-replay-top">
                            <span
                              className="local-replay-map"
                              title={formatMapLabel(item.level_id)}
                            >
                              {formatMapLabel(item.level_id)}
                            </span>
                            {item.battle_type && (
                              <span className="mode-pill">
                                {formatBattleType(item.battle_type)}
                              </span>
                            )}
                            {item.is_server ? (
                              <span className="badge badge-server">Серверный</span>
                            ) : (
                              <span className="badge badge-local">Локальный</span>
                            )}
                            {item.already_imported && (
                              <span className="badge badge-server">В базе</span>
                            )}
                          </div>
                          {missionModeRu && (
                            <div className="local-replay-mode">{missionModeRu}</div>
                          )}
                          <div className="local-replay-sub">
                            <span className="mono-val" title={item.filename}>
                              {item.filename}
                            </span>
                            {item.session_id && (
                              <span className="mono-val">· {shortSessionId(item.session_id)}</span>
                            )}
                            <span>· {formatFlexibleDate(item.modified_at)}</span>
                            <span>· {formatFileSize(item.size_bytes)}</span>
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn btn-accent btn-sm"
                          disabled={busyAction !== null}
                          onClick={() => void handleImportLocalItem(item)}
                        >
                          {isImportingThis ? 'Импорт…' : 'Импорт'}
                        </button>
                      </div>
                    );
                  })}
              </div>
            </div>
          )}

          {/* Compact Demo Battles section at bottom */}
          <div className="import-block import-block-demo">
            <div className="import-block-title">Демо-бои для проверки аналитики</div>
            <p className="import-block-desc">
              Создаёт 4 тестовых боя (3 на <code>avg_poland</code> для наложения и тепловой карты +
              1 на <code>avg_normandy</code>) с треками, конусами взгляда и событиями.
            </p>
            <div className="import-inline-row">
              <input
                type="text"
                className="input"
                placeholder="Ник целевого игрока (например, PlayerOne)"
                value={demoPlayer}
                onChange={(e) => setDemoPlayer(e.target.value)}
                disabled={busyAction !== null}
              />
              <button
                type="button"
                className="btn btn-secondary"
                onClick={handleDemoSubmit}
                disabled={busyAction !== null}
              >
                {busyAction === 'demo' ? 'Создание…' : 'Создать DEMO'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
