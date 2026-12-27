export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export function formatDate(unixSec: number): string {
  if (!unixSec) return '—';
  const ms = unixSec > 1e12 ? unixSec : unixSec * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatFlexibleDate(value: number | string | undefined): string {
  if (value == null || value === '') return '—';
  if (typeof value === 'number') return formatDate(value);
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 Б';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} КБ`;
  return `${bytes} Б`;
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

const MISSION_MODES = [
  'ndom',
  'nconq',
  'nbttl',
  'nenc',
  'ec',
  'air_dom',
  'air_gs',
  'dom',
  'conq',
  'bttl',
  'bto',
] as const;

const MISSION_MODE_LABELS: Record<string, string> = {
  ndom: 'Морское превосходство',
  nconq: 'Морской захват',
  nbttl: 'Морское сражение',
  nenc: 'Морское столкновение',
  ec: 'Противостояние',
  air_dom: 'Превосходство в воздухе',
  air_gs: 'Авиабой',
  dom: 'Превосходство (3 точки)',
  conq: 'Захват (1 точка)',
  bttl: 'Сражение (2 точки)',
  bto: 'Прорыв',
};

export function inferMissionMode(mode?: string, missionFile?: string): string {
  const m = (mode || '').trim().toLowerCase();
  if ((MISSION_MODES as readonly string[]).includes(m)) return m;
  const f = (missionFile || '').toLowerCase();
  for (const candidate of MISSION_MODES) {
    const re = new RegExp(`(?:^|_)${candidate}\\d*(?:\\.|_|$)`);
    if (re.test(f)) return candidate;
  }
  return m;
}

export function formatMissionMode(mode?: string, missionFile?: string): string {
  const key = inferMissionMode(mode, missionFile);
  return MISSION_MODE_LABELS[key] || '';
}

export type BattleDomain = 'ground' | 'air' | 'naval';

export function inferBattleDomain(b: {
  level_id?: string;
  mission_file?: string;
  mission_mode?: string;
}): BattleDomain {
  const mode = inferMissionMode(b.mission_mode, b.mission_file);
  const file = (b.mission_file || '').toLowerCase();
  const levelId = (b.level_id || '').toLowerCase();

  if (
    mode === 'ndom' ||
    mode === 'nconq' ||
    mode === 'nbttl' ||
    mode === 'nenc' ||
    file.includes('/ships/') ||
    file.includes('_ndom') ||
    file.includes('_nconq') ||
    file.includes('_nbttl') ||
    file.includes('_nenc') ||
    levelId.startsWith('avn_')
  ) {
    return 'naval';
  }

  if (
    file.includes('/tanks/') ||
    file.includes('tank_') ||
    levelId.startsWith('avg_')
  ) {
    return 'ground';
  }

  return 'air';
}

export function extractServerSessionId(sessionId: string): string {
  return (sessionId || '').replace(/_local$/i, '').trim();
}

const KNOWN_MAPS: Record<string, string> = {
  avg_abandoned_factory: 'Заброшенный завод',
  avg_abandoned_town: 'Заброшенный город',
  avg_africa_desert: 'Эль-Аламейн',
  avg_alaska_town: 'Аляска',
  avg_american_valley: 'Американская пустыня',
  avg_aral_sea: 'Аральское море',
  avg_arctic: 'Арктика',
  avg_ardennes: 'Арденны',
  avg_ardennes_snow: 'Арденны (Зима)',
  avg_berlin: 'Берлин',
  avg_breslau: 'Бреслау',
  avg_container_port: 'Грузовой порт',
  avg_cargo_port: 'Грузовой порт',
  avg_eastern_europe: 'Восточная Европа',
  avg_egypt_sinai: 'Синай',
  avg_sinai: 'Синай',
  avg_european_fortress: 'Белая скала',
  avg_falklands: 'Фолклендские острова',
  avg_finland: 'Финляндия',
  avg_football_field: 'Футбольное поле',
  avg_fulda: 'Фульда',
  avg_greece: 'Аттика',
  avg_guadalcanal: 'Джунгли',
  avg_jungle: 'Джунгли',
  avg_hurtgen: 'Хюртгенский лес',
  avg_iberian_castle: 'Иберийская крепость',
  avg_ireland: 'Пепельная река',
  avg_ash_river: 'Пепельная река',
  avg_israel: 'Солнечный город',
  avg_sun_city: 'Солнечный город',
  avg_japan: 'Япония',
  avg_karantan: 'Карантан',
  avg_karelia_forest_a: 'Карелия',
  avg_karpaty_passage: 'Карпаты',
  avg_korea_lake: '38-я параллель',
  avg_krymsk: 'Кубань',
  avg_kuban: 'Кубань',
  avg_kursk_villages: 'Огненная дуга',
  avg_kursk: 'Огненная дуга',
  avg_lazzaro_italy_new_city: 'Кампания',
  avg_italy: 'Кампания',
  avg_maginot_rework: 'Линия Мажино',
  avg_maginot: 'Линия Мажино',
  avg_mozdok: 'Моздок',
  avg_netherlands: 'Северная Голландия',
  avg_holland: 'Северная Голландия',
  avg_normandy: 'Нормандия',
  avg_northern_india: 'Прув',
  avg_northern_valley: 'Золотой карьер',
  avg_golden_quarry: 'Золотой карьер',
  avg_nuclear_incident: 'Космодром',
  avg_spaceport: 'Космодром',
  avg_poland: 'Польша',
  avg_poland_snow: 'Польша (Зима)',
  avg_port_novorossiysk: 'Порт Новороссийск',
  avg_red_desert: 'Красная пустыня',
  avg_rheinland: 'Переправа через Рейн',
  avg_rheinland_snow: 'Переправа через Рейн (Зима)',
  avg_sector_montmedy: 'Линия Мажино',
  avg_sector_montmedy_snow: 'Линия Мажино (Зима)',
  avg_snow_alps: 'Ледяной перевал',
  avg_frozen_pass: 'Ледяной перевал',
  avg_soviet_range: 'Тестовый полигон-2271',
  avg_soviet_suburban: 'Северск-13',
  avg_seversk_13: 'Северск-13',
  avg_soviet_suburban_snow: 'Северск-13 (Зима)',
  avg_stalingrad_factory: 'Сталинград',
  avg_sweden: 'Швеция',
  avg_syria: 'Ближний Восток',
  avg_middle_east: 'Ближний Восток',
  avg_training_ground: 'Полигон',
  avg_tunisia_desert: 'Тунис',
  avg_vietnam_hills: 'Вьетнам',
  avg_vlaanderen: 'Фландрия',
  avg_flanders: 'Фландрия',
  avg_volokolamsk: 'Волоколамск',
  avg_western_europe: 'Поля Нормандии',
  avg_el_alamein: 'Эль-Аламейн',
};

export function formatMapLabel(levelId: string, nameRu?: string): string {
  if (!levelId) return 'Неизвестная карта';
  const ru = nameRu?.trim() || KNOWN_MAPS[levelId];
  return ru && ru !== levelId ? `${ru} (${levelId})` : levelId;
}

export function formatMapNameShort(levelId: string, nameRu?: string): string {
  if (!levelId) return 'Неизвестная карта';
  return nameRu?.trim() || KNOWN_MAPS[levelId] || levelId;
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
  if (sessionId.length <= 12) return sessionId;
  return `${sessionId.slice(0, 4)}…${sessionId.slice(-6)}`;
}

// High-contrast 20-color palette for multi-battle target trajectories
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
  '#c084fc', // purple
  '#2dd4bf', // teal
  '#fbbf24', // warm gold
  '#818cf8', // indigo
  '#a3e635', // lime
  '#f472b6', // hot pink
  '#67e8f9', // ice cyan
  '#fb923c', // tangerine
];

export function getOverlayTrackColor(index: number): string {
  return OVERLAY_TRACK_COLORS[index % OVERLAY_TRACK_COLORS.length];
}

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}
