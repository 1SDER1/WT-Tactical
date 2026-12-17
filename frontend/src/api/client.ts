import type {
  BattleMeta,
  BattleRecord,
  ImportDemoResponse,
  ImportFilesResponse,
  ImportUrlResponse,
  ListBattlesResponse,
  MapMetaResponse,
  OverlayRequest,
  OverlayResponse,
} from '../types/api';

async function parseJsonOrThrow<T>(res: Response): Promise<T> {
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      if (!res.ok) {
        throw new Error(text || `HTTP ${res.status}`);
      }
      throw new Error(`Некорректный JSON-ответ сервера (HTTP ${res.status})`);
    }
  }
  if (!res.ok) {
    const errObj = data as { error?: string; message?: string } | null;
    throw new Error(errObj?.error || errObj?.message || `Ошибка сервера: HTTP ${res.status}`);
  }
  return data as T;
}

export async function listBattles(params?: {
  player?: string;
  level_id?: string;
  battle_type?: string;
}): Promise<BattleMeta[]> {
  const q = new URLSearchParams();
  if (params?.player) q.set('player', params.player);
  if (params?.level_id) q.set('level_id', params.level_id);
  if (params?.battle_type) q.set('battle_type', params.battle_type);
  const qs = q.toString();
  const res = await fetch(`/api/battles${qs ? `?${qs}` : ''}`);
  const data = await parseJsonOrThrow<ListBattlesResponse>(res);
  return data.battles ?? [];
}

export async function getBattle(sessionId: string): Promise<BattleRecord> {
  const res = await fetch(`/api/battles/${encodeURIComponent(sessionId)}`);
  return parseJsonOrThrow<BattleRecord>(res);
}

export async function deleteBattle(sessionId: string): Promise<void> {
  const res = await fetch(`/api/battles/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  });
  await parseJsonOrThrow<unknown>(res);
}

export async function importByUrl(input: string): Promise<ImportUrlResponse> {
  const res = await fetch('/api/import/url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input }),
  });
  return parseJsonOrThrow<ImportUrlResponse>(res);
}

export async function importFiles(files: File[]): Promise<ImportFilesResponse> {
  const form = new FormData();
  for (const file of files) {
    form.append('files', file);
  }
  const res = await fetch('/api/import/files', {
    method: 'POST',
    body: form,
  });
  return parseJsonOrThrow<ImportFilesResponse>(res);
}

export async function importDemo(playerName: string): Promise<ImportDemoResponse> {
  const res = await fetch('/api/import/demo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ player_name: playerName }),
  });
  return parseJsonOrThrow<ImportDemoResponse>(res);
}

export async function fetchOverlay(req: OverlayRequest): Promise<OverlayResponse> {
  const res = await fetch('/api/overlay', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
  return parseJsonOrThrow<OverlayResponse>(res);
}

export async function getMapMeta(levelId: string): Promise<MapMetaResponse> {
  const res = await fetch(`/api/maps/${encodeURIComponent(levelId)}/meta`);
  return parseJsonOrThrow<MapMetaResponse>(res);
}

export function getMapImageUrl(levelId: string, cacheBust?: number): string {
  const base = `/api/maps/${encodeURIComponent(levelId)}/image`;
  return cacheBust ? `${base}?v=${cacheBust}` : base;
}

export async function harvestMap(levelId: string): Promise<MapMetaResponse> {
  const res = await fetch('/api/maps/harvest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ level_id: levelId }),
  });
  return parseJsonOrThrow<MapMetaResponse>(res);
}

export async function uploadMapImage(params: {
  levelId: string;
  image: File;
  mapMinX?: string;
  mapMinZ?: string;
  mapMaxX?: string;
  mapMaxZ?: string;
}): Promise<MapMetaResponse> {
  const form = new FormData();
  form.append('image', params.image);
  if (params.mapMinX?.trim()) form.append('map_min_x', params.mapMinX.trim());
  if (params.mapMinZ?.trim()) form.append('map_min_z', params.mapMinZ.trim());
  if (params.mapMaxX?.trim()) form.append('map_max_x', params.mapMaxX.trim());
  if (params.mapMaxZ?.trim()) form.append('map_max_z', params.mapMaxZ.trim());

  const res = await fetch(`/api/maps/${encodeURIComponent(params.levelId)}/upload`, {
    method: 'POST',
    body: form,
  });
  return parseJsonOrThrow<MapMetaResponse>(res);
}
