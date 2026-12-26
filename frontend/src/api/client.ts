import type {
  BattleMeta,
  BattleRecord,
  HealthResponse,
  ImportDemoResponse,
  ImportFilesResponse,
  ImportLocalBatchRequest,
  ImportLocalBatchResponse,
  ImportLocalResponse,
  ImportUrlResponse,
  ListBattlesResponse,
  LocalReplaysResponse,
  MapMetaResponse,
  OverlayRequest,
  OverlayResponse,
  UpgradeLocalReplaysResponse,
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

export async function deleteBattles(params: {
  all?: boolean;
  sessionIds?: string[];
}): Promise<{ deleted: number }> {
  const res = await fetch('/api/battles', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      params.all ? { all: true } : { session_ids: params.sessionIds ?? [] }
    ),
  });
  return parseJsonOrThrow<{ deleted: number }>(res);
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

export async function listLocalReplays(dir: string): Promise<LocalReplaysResponse> {
  const q = new URLSearchParams();
  if (dir.trim()) q.set('dir', dir.trim());
  const qs = q.toString();
  const res = await fetch(`/api/local-replays${qs ? `?${qs}` : ''}`);
  return parseJsonOrThrow<LocalReplaysResponse>(res);
}

export async function importLocalReplay(path: string): Promise<ImportLocalResponse> {
  const res = await fetch('/api/import/local', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  });
  return parseJsonOrThrow<ImportLocalResponse>(res);
}

export async function importLocalBatch(
  req: ImportLocalBatchRequest
): Promise<ImportLocalBatchResponse> {
  const res = await fetch('/api/import/local-batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
  return parseJsonOrThrow<ImportLocalBatchResponse>(res);
}

export async function getHealth(): Promise<HealthResponse> {
  const res = await fetch('/api/health');
  return parseJsonOrThrow<HealthResponse>(res);
}

export async function upgradeLocalReplays(dir?: string): Promise<UpgradeLocalReplaysResponse> {
  const res = await fetch('/api/local-replays/upgrade', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(dir?.trim() ? { dir: dir.trim() } : {}),
  });
  return parseJsonOrThrow<UpgradeLocalReplaysResponse>(res);
}

export async function fetchOverlay(req: OverlayRequest): Promise<OverlayResponse> {
  const res = await fetch('/api/overlay', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
  return parseJsonOrThrow<OverlayResponse>(res);
}

export async function getMapMeta(levelId: string, missionFile?: string): Promise<MapMetaResponse> {
  const q = new URLSearchParams();
  if (missionFile) q.set('mission_file', missionFile);
  const qs = q.toString();
  const res = await fetch(
    `/api/maps/${encodeURIComponent(levelId)}/meta${qs ? `?${qs}` : ''}`
  );
  return parseJsonOrThrow<MapMetaResponse>(res);
}

export function getMapImageUrl(
  levelId: string,
  kind: 'tankmap' | 'map' = 'tankmap',
  cacheBust?: number
): string {
  const q = new URLSearchParams();
  q.set('kind', kind);
  if (cacheBust) q.set('v', String(cacheBust));
  return `/api/maps/${encodeURIComponent(levelId)}/image?${q.toString()}`;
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
