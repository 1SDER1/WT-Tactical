import { useState } from 'react';
import { extractLevelHM2, getCDKStatus } from '../api/client';
import type { CDKStatus, MapHeightmapResponse } from '../types/api';

interface CDKModalProps {
  open: boolean;
  levelId: string | null;
  status: CDKStatus | null;
  onStatusChange: (status: CDKStatus) => void;
  onExtracted: (levelId: string, hm: MapHeightmapResponse) => void;
  onClose: () => void;
}

export function CDKModal({
  open,
  levelId,
  status,
  onStatusChange,
  onExtracted,
  onClose,
}: CDKModalProps) {
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  if (!open) return null;

  const handleRecheck = async () => {
    setChecking(true);
    setError(null);
    setSuccess(null);
    try {
      const next = await getCDKStatus();
      onStatusChange(next);
      if (next.ready) {
        setSuccess('War Thunder CDK обнаружен — можно распаковывать карты высот HM2.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось проверить статус CDK');
    } finally {
      setChecking(false);
    }
  };

  const handleExtract = async () => {
    if (!levelId) return;
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      const hm = await extractLevelHM2(levelId);
      onExtracted(levelId.toLowerCase(), hm);
      setSuccess(
        `Готово: распакована карта высот ${levelId} (${hm.cols}×${hm.rows}, ${Math.round(hm.min_height)}..${Math.round(hm.max_height)} м).`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка распаковки HM2');
    } finally {
      setBusy(false);
    }
  };

  const downloadUrl = status?.download_url || 'https://wiki.warthunder.com/war_thunder_cdk';

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-card-sm" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h3>Распаковка карт из War Thunder CDK</h3>
            <p className="modal-subtitle">
              Использует ваш локальный <code>daKernel-dev.dll</code> (Oodle) для чтения{' '}
              <code>HM2</code> из <code>levels/*.bin</code>
            </p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Закрыть">
            ✕
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div
            style={{
              background: 'rgba(15, 23, 42, 0.72)',
              border: '1px solid rgba(148, 163, 184, 0.22)',
              borderRadius: 8,
              padding: '10px 12px',
              fontSize: 12.5,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div>
              <span className="meta-k">Папка игры: </span>
              <code>{status?.game_dir || 'не найдена'}</code>
              {status?.levels_count ? ` (${status.levels_count} карт)` : ''}
            </div>
            <div>
              <span className="meta-k">Статус CDK / Oodle: </span>
              {status?.ready ? (
                <span style={{ color: '#4ade80', fontWeight: 700 }}>
                  Готово — <code>{status.oodle_dll}</code>
                </span>
              ) : (
                <span style={{ color: '#fbbf24', fontWeight: 700 }}>
                  Не найден (<code>daKernel-dev.dll</code>)
                </span>
              )}
            </div>
          </div>

          {!status?.ready && (
            <div style={{ fontSize: 12.5, lineHeight: 1.5, color: '#cbd5e1' }}>
              <p style={{ margin: '0 0 8px' }}>
                Для распаковки высокодетального рельефа <strong>HM2</strong> (2048×2048) напрямую
                из файлов игры требуется официальный бесплатный <strong>War Thunder CDK</strong>{' '}
                (~1–2 ГБ на диске).
              </p>
              <ol style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <li>Откройте официальную страницу загрузки War Thunder CDK.</li>
                <li>
                  Установите CDK прямо в папку игры:{' '}
                  <code>{status?.game_dir || 'D:\\Games\\WarThunder2'}</code>.
                </li>
                <li>Нажмите «Проверить снова» ниже и распакуйте нужную карту.</li>
              </ol>
              <p style={{ margin: '8px 0 0', fontSize: 11.5, color: '#94a3b8' }}>
                Без CDK уже доступны готовые карты высот из WT-MAP-ANALYZE для всех 60 карт{' '}
                <code>avg_*</code>.
              </p>
            </div>
          )}

          {error && <div className="form-error">{error}</div>}
          {success && (
            <div
              style={{
                background: 'rgba(34, 197, 94, 0.14)',
                border: '1px solid rgba(34, 197, 94, 0.45)',
                color: '#86efac',
                borderRadius: 6,
                padding: '8px 10px',
                fontSize: 12,
              }}
            >
              {success}
            </div>
          )}

          <div className="modal-actions" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {!status?.ready && (
                <a
                  href={downloadUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="btn btn-primary"
                  style={{ textDecoration: 'none' }}
                >
                  Скачать CDK (wiki)
                </a>
              )}
              <button
                type="button"
                className="btn btn-secondary"
                disabled={checking || busy}
                onClick={handleRecheck}
              >
                {checking ? 'Проверка…' : 'Проверить снова'}
              </button>
              {status?.ready && levelId && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={handleExtract}
                >
                  {busy ? 'Распаковка…' : `Распаковать ${levelId} (HM2)`}
                </button>
              )}
            </div>
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              Закрыть
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
