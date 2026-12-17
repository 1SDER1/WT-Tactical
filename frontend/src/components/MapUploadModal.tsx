import React, { useState } from 'react';
import { uploadMapImage } from '../api/client';
import type { MapBounds, MapMetaResponse } from '../types/api';

interface MapUploadModalProps {
  open: boolean;
  levelId: string | null;
  currentBounds?: MapBounds | null;
  onClose: () => void;
  onUploaded: (meta: MapMetaResponse) => void;
}

export function MapUploadModal({
  open,
  levelId,
  currentBounds,
  onClose,
  onUploaded,
}: MapUploadModalProps) {
  const [file, setFile] = useState<File | null>(null);
  const [minX, setMinX] = useState('');
  const [minZ, setMinZ] = useState('');
  const [maxX, setMaxX] = useState('');
  const [maxZ, setMaxZ] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open || !levelId) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file) {
      setError('Выберите PNG или JPG изображение миникарты.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const meta = await uploadMapImage({
        levelId,
        image: file,
        mapMinX: minX,
        mapMinZ: minZ,
        mapMaxX: maxX,
        mapMaxZ: maxZ,
      });
      setFile(null);
      onUploaded(meta);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка загрузки миникарты');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-card-sm" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>Загрузить миникарту: {levelId}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Закрыть">
            ×
          </button>
        </div>
        <form className="modal-body" onSubmit={handleSubmit}>
          {error && <div className="alert-error">{error}</div>}

          <div className="field">
            <label className="section-label">Файл изображения (PNG / JPG)</label>
            <input
              type="file"
              className="input"
              accept="image/png,image/jpeg,image/webp"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
          </div>

          <div className="field">
            <div className="section-label">
              Границы карты в мировых метрах (опционально)
            </div>
            <p className="field-hint">
              Оставьте пустыми, чтобы сохранить текущие границы (
              {currentBounds
                ? `[${currentBounds.map_min[0]}, ${currentBounds.map_min[1]}] .. [${currentBounds.map_max[0]}, ${currentBounds.map_max[1]}]`
                : 'по умолчанию'}
              ).
            </p>
            <div className="bounds-grid">
              <label className="mini-field">
                <span>map_min X</span>
                <input
                  type="number"
                  className="input input-sm"
                  placeholder={String(currentBounds?.map_min[0] ?? -2048)}
                  value={minX}
                  onChange={(e) => setMinX(e.target.value)}
                />
              </label>
              <label className="mini-field">
                <span>map_min Z</span>
                <input
                  type="number"
                  className="input input-sm"
                  placeholder={String(currentBounds?.map_min[1] ?? -2048)}
                  value={minZ}
                  onChange={(e) => setMinZ(e.target.value)}
                />
              </label>
              <label className="mini-field">
                <span>map_max X</span>
                <input
                  type="number"
                  className="input input-sm"
                  placeholder={String(currentBounds?.map_max[0] ?? 2048)}
                  value={maxX}
                  onChange={(e) => setMaxX(e.target.value)}
                />
              </label>
              <label className="mini-field">
                <span>map_max Z</span>
                <input
                  type="number"
                  className="input input-sm"
                  placeholder={String(currentBounds?.map_max[1] ?? 2048)}
                  value={maxZ}
                  onChange={(e) => setMaxZ(e.target.value)}
                />
              </label>
            </div>
          </div>

          <div className="import-actions-right">
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>
              Отмена
            </button>
            <button type="submit" className="btn btn-primary" disabled={!file || busy}>
              {busy ? 'Сохранение…' : 'Сохранить карту'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
