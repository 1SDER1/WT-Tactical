import type {
  BattleMeta,
  BattleRecord,
  CDKStatus,
  ExporterStatus,
  GameMapMesh,
  GameMapsStatus,
  GameScene3DData,
  GameScene3DInstance,
  GameScene3DMeta,
  GameScene3DModel,
  HealthResponse,
  ImportDemoResponse,
  ImportFilesResponse,
  ImportLocalBatchRequest,
  ImportLocalBatchResponse,
  ImportLocalResponse,
  ImportUrlResponse,
  ListBattlesResponse,
  LocalReplaysResponse,
  MapHeightmapResponse,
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

export async function getMapHeightmap(
  levelId: string,
  signal?: AbortSignal,
  cacheBust?: number
): Promise<MapHeightmapResponse | null> {
  const qs = cacheBust ? `?v=${cacheBust}` : '';
  const res = await fetch(`/api/maps/${encodeURIComponent(levelId)}/heightmap${qs}`, { signal });
  if (res.status === 404) return null;
  return parseJsonOrThrow<MapHeightmapResponse>(res);
}

export async function getGameMapsStatus(signal?: AbortSignal): Promise<GameMapsStatus> {
  const res = await fetch('/api/maps/game-status', { signal });
  return parseJsonOrThrow<GameMapsStatus>(res);
}

export async function getCDKStatus(signal?: AbortSignal): Promise<CDKStatus> {
  const res = await fetch('/api/maps/cdk-status', { signal });
  return parseJsonOrThrow<CDKStatus>(res);
}

export async function extractLevelHM2(levelId: string): Promise<MapHeightmapResponse> {
  const res = await fetch(`/api/maps/${encodeURIComponent(levelId)}/extract-hm2`, {
    method: 'POST',
  });
  return parseJsonOrThrow<MapHeightmapResponse>(res);
}

export async function getExporterStatus(signal?: AbortSignal): Promise<ExporterStatus> {
  const res = await fetch('/api/maps/exporter-status', { signal });
  return parseJsonOrThrow<ExporterStatus>(res);
}

export async function getLevelScene3DMeta(
  levelId: string,
  signal?: AbortSignal
): Promise<GameScene3DMeta | null> {
  const res = await fetch(`/api/maps/${encodeURIComponent(levelId)}/scene3d/meta`, { signal });
  if (res.status === 404) return null;
  return parseJsonOrThrow<GameScene3DMeta>(res);
}

export async function buildLevelScene3D(levelId: string, force = false): Promise<GameScene3DMeta> {
  const q = force ? '?force=1' : '';
  const res = await fetch(`/api/maps/${encodeURIComponent(levelId)}/scene3d/build${q}`, {
    method: 'POST',
  });
  return parseJsonOrThrow<GameScene3DMeta>(res);
}

export async function getLevelScene3DWTSC(
  levelId: string,
  signal?: AbortSignal
): Promise<GameScene3DData | null> {
  const res = await fetch(`/api/maps/${encodeURIComponent(levelId)}/scene3d/wtsc`, { signal });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`Ошибка загрузки 3D-сцены (HTTP ${res.status})`);
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength < 24) throw new Error('Повреждённый буфер WTSC');
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  const magic =
    String.fromCharCode(bytes[0]) +
    String.fromCharCode(bytes[1]) +
    String.fromCharCode(bytes[2]) +
    String.fromCharCode(bytes[3]);
  if (magic !== 'WTSC') throw new Error('Неверный формат сцены (ожидался WTSC)');

  let off = 4;
  const _ver = view.getUint32(off, true);
  off += 4;
  void _ver;
  const waterLevelVal = view.getFloat32(off, true);
  off += 4;
  const hasWater = view.getUint32(off, true) !== 0;
  off += 4;
  const modelCount = view.getUint32(off, true);
  off += 4;
  const instanceCount = view.getUint32(off, true);
  off += 4;

  const decoder = new TextDecoder('utf-8');
  const models: GameScene3DModel[] = new Array(modelCount);
  for (let m = 0; m < modelCount; m++) {
    const nameLen = view.getUint16(off, true);
    off += 2;
    const name = decoder.decode(bytes.subarray(off, off + nameLen));
    off += nameLen;
    const vCount = view.getUint32(off, true);
    off += 4;
    const iCount = view.getUint32(off, true);
    off += 4;

    const posLen = vCount * 3;
    const positions = new Float32Array(posLen);
    for (let i = 0; i < posLen; i++) {
      positions[i] = view.getFloat32(off, true);
      off += 4;
    }
    const normals = new Float32Array(posLen);
    for (let i = 0; i < posLen; i++) {
      normals[i] = view.getFloat32(off, true);
      off += 4;
    }
    const colors = bytes.slice(off, off + posLen);
    off += posLen;
    const indices = new Uint32Array(iCount);
    for (let i = 0; i < iCount; i++) {
      indices[i] = view.getUint32(off, true);
      off += 4;
    }
    models[m] = { name, positions, normals, colors, indices };
  }

  const instances: GameScene3DInstance[] = new Array(instanceCount);
  for (let i = 0; i < instanceCount; i++) {
    const modelIdx = view.getUint32(off, true);
    off += 4;
    const tx = view.getFloat32(off, true);
    off += 4;
    const ty = view.getFloat32(off, true);
    off += 4;
    const tz = view.getFloat32(off, true);
    off += 4;
    const qx = view.getFloat32(off, true);
    off += 4;
    const qy = view.getFloat32(off, true);
    off += 4;
    const qz = view.getFloat32(off, true);
    off += 4;
    const qw = view.getFloat32(off, true);
    off += 4;
    const sx = view.getFloat32(off, true);
    off += 4;
    const sy = view.getFloat32(off, true);
    off += 4;
    const sz = view.getFloat32(off, true);
    off += 4;
    instances[i] = { modelIdx, tx, ty, tz, qx, qy, qz, qw, sx, sy, sz };
  }

  return {
    level_id: levelId.toLowerCase(),
    waterLevel: hasWater ? waterLevelVal : null,
    models,
    instances,
  };
}

export function getVehicleModelGlbUrl(vehicleId: string): string {
  return `/api/vehicles/${encodeURIComponent(vehicleId.toLowerCase())}/model.glb`;
}

export async function getGameMapMesh(
  levelId: string,
  signal?: AbortSignal
): Promise<GameMapMesh | null> {
  const res = await fetch(`/api/maps/${encodeURIComponent(levelId)}/game-mesh`, { signal });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`Ошибка загрузки 3D-карты из игры (HTTP ${res.status})`);
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength < 36) {
    throw new Error('Повреждённый бинарный ответ WTGM');
  }
  const view = new DataView(buf);
  const magic =
    String.fromCharCode(view.getUint8(0)) +
    String.fromCharCode(view.getUint8(1)) +
    String.fromCharCode(view.getUint8(2)) +
    String.fromCharCode(view.getUint8(3));
  if (magic !== 'WTGM') {
    throw new Error('Неверный формат 3D-карты (ожидался WTGM)');
  }
  const bmin: [number, number, number] = [
    view.getFloat32(8, true),
    view.getFloat32(12, true),
    view.getFloat32(16, true),
  ];
  const bmax: [number, number, number] = [
    view.getFloat32(20, true),
    view.getFloat32(24, true),
    view.getFloat32(28, true),
  ];
  const triCount = view.getUint32(32, true);
  const posFloatCount = triCount * 9;
  const posByteLen = posFloatCount * 4;
  if (36 + posByteLen + triCount > buf.byteLength) {
    throw new Error('Обрезанный буфер геометрии WTGM');
  }
  const positions = new Float32Array(buf, 36, posFloatCount);
  const areas = new Uint8Array(buf, 36 + posByteLen, triCount);
  return {
    level_id: levelId.toLowerCase(),
    bmin,
    bmax,
    triCount,
    positions,
    areas,
  };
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
