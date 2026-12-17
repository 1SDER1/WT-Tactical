export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export function formatDate(unixSec: number): string {
  if (!unixSec) return '—';
  const d = new Date(unixSec * 1000);
  return d.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatBattleType(bt: string): string {
  const lower = (bt || '').toLowerCase();
  if (lower.includes('real')) return 'РБ';
  if (lower.includes('arcad')) return 'АБ';
  if (lower.includes('sim')) return 'СБ';
  return bt ? bt.toUpperCase() : '—';
}

export function formatBattleTypeLong(bt: string): string {
  const lower = (bt || '').toLowerCase();
  if (lower.includes('real')) return 'Реалистичный (РБ)';
  if (lower.includes('arcad')) return 'Аркадный (АБ)';
  if (lower.includes('sim')) return 'Симуляторный (СБ)';
  return bt || 'Неизвестно';
}

const KNOWN_MAPS: Record<string, string> = {
  avg_poland: 'Польша',
  avg_normandy: 'Нормандия',
  avg_berlin: 'Берлин',
  avg_rheinland: 'Переправа через Рейн',
  avg_eastern_europe: 'Восточная Европа',
  avg_mozdok: 'Моздок',
  avg_kursk: 'Огненная дуга',
  avg_sinai: 'Синай',
  avg_tunisia_desert: 'Тунис',
  avg_karelia_forest_a: 'Карелия',
  avg_kuban: 'Кубань',
  avg_karpaty_passage: 'Карпаты',
  avg_finland: 'Финляндия',
  avg_stalingrad_factory: 'Сталинград',
  avg_volokolamsk: 'Волоколамск',
  avg_fulda: 'Фульда',
  avg_maginot: 'Линия Мажино',
  avg_american_valley: 'Американская пустыня',
  avg_italy: 'Кампания (Италия)',
  avg_sweden: 'Швеция',
  avg_alaska_town: 'Аляска',
  avg_vietnam_hills: 'Вьетнам',
  avg_breslau: 'Бреслау',
  avg_sun_city: 'Солнечный город',
  avg_seversk_13: 'Северск-13',
  avg_abandoned_factory: 'Заброшенный завод',
};

export function formatMapLabel(levelId: string): string {
  if (!levelId) return 'Неизвестная карта';
  const ru = KNOWN_MAPS[levelId];
  return ru ? `${ru} (${levelId})` : levelId;
}

export function formatVehicleName(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/^(ussr|germ|us|uk|jp|cn|it|fr|sw|il)_/i, '')
    .replace(/_/g, ' ')
    .toUpperCase();
}

export function shortSessionId(sessionId: string): string {
  if (!sessionId) return '';
  if (sessionId.length <= 10) return sessionId;
  return `${sessionId.slice(0, 4)}…${sessionId.slice(-6)}`;
}

// High-contrast palette for multi-battle target trajectories
export const OVERLAY_TRACK_COLORS = [
  '#f59e0b', // amber gold
  '#22d3ee', // cyan
  '#a78bfa', // violet
  '#34d399', // emerald
  '#fb7185', // rose
  '#facc15', // yellow
  '#60a5fa', // sky blue
  '#f97316', // orange
  '#e879f9', // fuchsia
  '#4ade80', // green
  '#38bdf8', // light blue
  '#fda4af', // pink
];

export function getOverlayTrackColor(index: number): string {
  return OVERLAY_TRACK_COLORS[index % OVERLAY_TRACK_COLORS.length];
}

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}
