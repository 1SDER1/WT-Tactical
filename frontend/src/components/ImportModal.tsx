import React, { useRef, useState } from 'react';
import { importByUrl, importDemo, importFiles } from '../api/client';
import type { BattleMeta } from '../types/api';

interface ImportModalProps {
  open: boolean;
  onClose: () => void;
  onImported: (battles: BattleMeta[], message: string) => void;
}

export function ImportModal({ open, onClose, onImported }: ImportModalProps) {
  const [urlInput, setUrlInput] = useState('');
  const [demoPlayer, setDemoPlayer] = useState('PlayerOne');
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [busyAction, setBusyAction] = useState<'url' | 'files' | 'demo' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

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
        ? `Серверный реплей ${dl.session_hex} загружен (чанков: ${dl.chunk_paths?.length ?? dl.downloaded}${dl.from_cache ? ', из кеша' : ''}).`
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
      onImported([res.battle], `Импортирован локальный реплей (${res.battle.level_id}).`);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка загрузки файлов .wrpl / .zip');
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
      setError('Поддерживаются только файлы .wrpl (один или несколько чанков) или .zip архивы.');
      return;
    }
    setError(null);
    setSelectedFiles(arr);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>Импорт реплея</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Закрыть">
            ×
          </button>
        </div>

        <div className="modal-body">
          {error && <div className="alert-error">{error}</div>}

          {/* Section 1: Server Replay URL / Session ID */}
          <form className="import-block" onSubmit={handleUrlSubmit}>
            <div className="import-block-title">1. Серверный реплей по URL или Session ID</div>
            <p className="import-block-desc">
              Вставьте ссылку <code>warthunder.com/.../tournament/replay/&lt;id&gt;</code>,
              десятичный ID или 16-символьный hex — все чанки <code>0000.wrpl..00NN.wrpl</code>{' '}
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

          {/* Section 2: Local .wrpl / .zip drag-and-drop */}
          <div className="import-block">
            <div className="import-block-title">2. Локальные файлы .wrpl или .zip</div>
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
                    Можно выделить сразу все чанки одного серверного боя (0000.wrpl..00NN.wrpl)
                  </div>
                </>
              ) : (
                <div className="dropzone-selected">
                  <strong>Выбрано файлов: {selectedFiles.length}</strong>
                  <div className="dropzone-filelist">
                    {selectedFiles.slice(0, 6).map((f) => f.name).join(', ')}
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

          {/* Section 3: Demo battles */}
          <div className="import-block import-block-demo">
            <div className="import-block-title">3. Демо-бои для проверки аналитики</div>
            <p className="import-block-desc">
              Создаёт 4 реалистичных танковых боя (3 на <code>avg_poland</code> для наложения и
              тепловой карты + 1 на <code>avg_normandy</code>) с треками, конусами взгляда и
              событиями.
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
                className="btn btn-accent"
                onClick={handleDemoSubmit}
                disabled={busyAction !== null}
              >
                {busyAction === 'demo' ? 'Создание…' : 'Демо-бои'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
