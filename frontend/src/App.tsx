import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  deleteBattle,
  deleteBattles,
  fetchOverlay,
  getBattle,
  getHealth,
  getMapImageUrl,
  getMapMeta,
  harvestMap,
  importByUrl,
  listBattles,
  upgradeLocalReplays,
} from './api/client';
import { TacticalMapCanvas, TacticalMapHandle } from './canvas/TacticalMapCanvas';
import { BattleSidebar } from './components/BattleSidebar';
import { Header } from './components/Header';
import { HelpDrawer } from './components/HelpDrawer';
import { ImportModal } from './components/ImportModal';
import { MapUploadModal } from './components/MapUploadModal';
import { RightPanel } from './components/RightPanel';
import { TimelineBar, TimelineBarHandle } from './components/TimelineBar';
import {
  CURRENT_PARSER_ENGINE,
  type AppMode,
  type BattleMeta,
  type BattleRecord,
  type MapMetaResponse,
  type OverlayFilters,
  type OverlayResponse,
  type SingleBattleFilters,
  type ViewMode,
} from './types/api';
import { extractServerSessionId } from './utils/format';

interface ToastMessage {
  id: number;
  kind: 'info' | 'success' | 'error';
  text: string;
}

const DEFAULT_SINGLE_FILTERS: SingleBattleFilters = {
  targetPlayerUid: '',
  onlyTarget: false,
  onlySquad: false,
  showAllies: true,
  showEnemies: true,
  showGround: true,
  showAir: true,
  showLookCones: true,
  showEvents: true,
  showShotLines: true,
  showProjSamAtgm: true,
  showProjBombs: true,
  showProjMissiles: true,
  showGunShots: true,
  showWrecks: true,
  showZones: true,
  showBarriers: true,
  showAirBases: true,
  trailMode: 'full',
  trailSeconds: 90,
  hiddenPlayerUids: {},
};

const DEFAULT_OVERLAY_FILTERS: OverlayFilters = {
  playerName: '',
  heatmapLayer: 'off',
  heatmapOpacity: 0.72,
  teamFilter: 0,
  missionMode: '',
  missionVariant: '',
  vehicles: [],
  tMinMin: 0,
  tMaxMin: 25,
  trailMode: 'up_to_t',
  trailSeconds: 90,
  showFullGhost: true,
  myActionsOnly: true,
  showEvents: true,
  showShotLines: true,
  showProjSamAtgm: true,
  showProjBombs: true,
  showProjMissiles: true,
  showGunShots: true,
  showZones: true,
  showBarriers: true,
  showAirBases: true,
  hiddenSessionIds: {},
  hoveredSessionId: null,
};

function findMostCommonPlayer(battles: BattleMeta[]): string {
  // Prefer unmasked local replay author_name (e.g. PlayerOne) when present
  const authorCounts = new Map<string, number>();
  for (const b of battles) {
    if (b.author_name) {
      authorCounts.set(b.author_name, (authorCounts.get(b.author_name) ?? 0) + 1);
    }
  }
  let bestAuthor = '';
  let bestAuthorCount = 0;
  for (const [name, c] of authorCounts.entries()) {
    if (c > bestAuthorCount) {
      bestAuthor = name;
      bestAuthorCount = c;
    }
  }
  if (bestAuthor) return bestAuthor;

  const counts = new Map<string, number>();
  for (const b of battles) {
    for (const name of b.player_names || []) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  let best = '';
  let bestCount = 0;
  for (const [name, c] of counts.entries()) {
    if (c > bestCount) {
      best = name;
      bestCount = c;
    }
  }
  return best;
}

function pickDominantVariant(list: BattleMeta[]): string {
  const counts = new Map<string, number>();
  for (const b of list) {
    const v = b.mission_variant?.trim() ?? '';
    if (!v) continue;
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  let best = '';
  let bestCount = 0;
  for (const [v, c] of counts.entries()) {
    if (c > bestCount) {
      best = v;
      bestCount = c;
    }
  }
  return best;
}

export function App() {
  const [mode, setMode] = useState<AppMode>('single');
  const [viewMode, setViewMode] = useState<ViewMode>('2d');
  const [battles, setBattles] = useState<BattleMeta[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [currentParserEngine, setCurrentParserEngine] = useState<string>(CURRENT_PARSER_ENGINE);
  const [upgradingLocal, setUpgradingLocal] = useState(false);
  const [deletingAll, setDeletingAll] = useState(false);

  // Sidebar search & filters
  const [searchPlayer, setSearchPlayer] = useState('');
  const [filterLevelId, setFilterLevelId] = useState('');
  const [filterBattleType, setFilterBattleType] = useState('');

  // Single battle state
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [activeBattle, setActiveBattle] = useState<BattleRecord | null>(null);
  const [loadingBattle, setLoadingBattle] = useState(false);
  const [singleFilters, setSingleFilters] = useState<SingleBattleFilters>(DEFAULT_SINGLE_FILTERS);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackSpeed, setPlaybackSpeed] = useState(2);
  const [initialTime, setInitialTime] = useState(0);

  // Multi-battle overlay state
  const [overlayLevelId, setOverlayLevelId] = useState('');
  const [overlaySelectedIds, setOverlaySelectedIds] = useState<string[]>([]);
  const [overlayFilters, setOverlayFilters] = useState<OverlayFilters>(DEFAULT_OVERLAY_FILTERS);
  const [overlayData, setOverlayData] = useState<OverlayResponse | null>(null);
  const [loadingOverlay, setLoadingOverlay] = useState(false);

  // Modals & map assets (tank + air scale)
  const [importOpen, setImportOpen] = useState(false);
  const [mapUploadOpen, setMapUploadOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [harvestingMap, setHarvestingMap] = useState(false);
  const [downloadingServerId, setDownloadingServerId] = useState<string | null>(null);
  const [mapMeta, setMapMeta] = useState<MapMetaResponse | null>(null);
  const [tankMapImage, setTankMapImage] = useState<HTMLImageElement | null>(null);
  const [airMapImage, setAirMapImage] = useState<HTMLImageElement | null>(null);
  const [mapImageBust, setMapImageBust] = useState(0);

  // Toast notification
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  // Imperative handles for 60 FPS zero-rerender sync between canvas and timeline
  const mapCanvasRef = useRef<TacticalMapHandle | null>(null);
  const timelineRef = useRef<TimelineBarHandle | null>(null);

  const showToast = useCallback((text: string, kind: 'info' | 'success' | 'error' = 'info') => {
    if (toastTimerRef.current) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToast({ id: Date.now(), kind, text });
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
    }, 4800);
  }, []);

  const refreshBattles = useCallback(
    async (autoSelectId?: string) => {
      setLoadingList(true);
      try {
        const list = await listBattles();
        setBattles(list);
        if (autoSelectId) {
          setSelectedSessionId(autoSelectId);
        } else if (list.length > 0) {
          setSelectedSessionId((prev) =>
            prev && list.some((b) => b.session_id === prev) ? prev : list[0].session_id
          );
        } else {
          setSelectedSessionId(null);
          setActiveBattle(null);
        }
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Не удалось загрузить список боёв',
          'error'
        );
      } finally {
        setLoadingList(false);
      }
    },
    [showToast]
  );

  useEffect(() => {
    void refreshBattles();
  }, [refreshBattles]);

  useEffect(() => {
    let cancelled = false;
    getHealth()
      .then((res) => {
        if (!cancelled && res.parser_engine) {
          setCurrentParserEngine(res.parser_engine);
        }
      })
      .catch(() => {
        // Fallback to CURRENT_PARSER_ENGINE
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Load full BattleRecord when selectedSessionId changes
  useEffect(() => {
    if (!selectedSessionId) {
      setActiveBattle(null);
      return;
    }
    let cancelled = false;
    setLoadingBattle(true);
    setIsPlaying(false);

    getBattle(selectedSessionId)
      .then((rec) => {
        if (cancelled) return;
        setActiveBattle(rec);
        const defaultTarget =
          (rec.author_uid && rec.players.find((p) => p.uid === rec.author_uid)?.uid) ||
          rec.players.find((p) => p.uid === 'u_target')?.uid ||
          rec.players[0]?.uid ||
          '';
        setSingleFilters((prev) => ({
          ...prev,
          targetPlayerUid: defaultTarget,
          onlySquad: false,
          hiddenPlayerUids: {},
        }));
        const startT = rec.telemetry_quality.has_positions
          ? Math.min(rec.duration_sec * 0.45, Math.max(0, rec.duration_sec))
          : 0;
        setInitialTime(startT);
        timelineRef.current?.setTime(startT);
        mapCanvasRef.current?.setTime(startT);
      })
      .catch((err) => {
        if (cancelled) return;
        showToast(err instanceof Error ? err.message : 'Ошибка загрузки боя', 'error');
      })
      .finally(() => {
        if (!cancelled) setLoadingBattle(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedSessionId, showToast]);

  // Auto-populate overlay selection when switching into overlay mode for the first time
  const handleModeChange = useCallback(
    (nextMode: AppMode) => {
      setMode(nextMode);
      if (nextMode === 'single') return;

      setIsPlaying(false);
      if (overlaySelectedIds.length === 0 && battles.length > 0) {
        const counts = new Map<string, BattleMeta[]>();
        for (const b of battles) {
          const arr = counts.get(b.level_id) ?? [];
          arr.push(b);
          counts.set(b.level_id, arr);
        }
        let targetLvl = activeBattle?.level_id ?? '';
        if (!targetLvl || (counts.get(targetLvl)?.length ?? 0) < 2) {
          let bestCount = 0;
          for (const [lvl, list] of counts.entries()) {
            if (list.length > bestCount) {
              targetLvl = lvl;
              bestCount = list.length;
            }
          }
        }
        const allSameMap = counts.get(targetLvl) ?? [];
        const dominantVariant =
          activeBattle?.level_id === targetLvl && activeBattle.mission_variant
            ? activeBattle.mission_variant
            : pickDominantVariant(allSameMap);
        const sameMapBattles = dominantVariant
          ? allSameMap.filter((b) => b.mission_variant === dominantVariant)
          : allSameMap;
        if (targetLvl && sameMapBattles.length > 0) {
          const levelChanged = targetLvl !== overlayLevelId;
          setOverlayLevelId(targetLvl);
          setOverlaySelectedIds(sameMapBattles.map((b) => b.session_id));
          const common = !overlayFilters.playerName ? findMostCommonPlayer(sameMapBattles) : '';
          setOverlayFilters((prev) => ({
            ...prev,
            ...(levelChanged ? { missionMode: '', vehicles: [], hiddenSessionIds: {} } : {}),
            missionVariant: dominantVariant,
            ...(common ? { playerName: common } : {}),
          }));
        }
      }
    },
    [
      activeBattle?.level_id,
      activeBattle?.mission_variant,
      battles,
      overlayFilters.playerName,
      overlayLevelId,
      overlaySelectedIds.length,
    ]
  );

  // Fetch multi-battle overlay whenever overlay selection or parameters change
  const lastOverlayLevelRef = useRef<string>('');
  useEffect(() => {
    if (mode !== 'overlay') return;
    if (!overlayLevelId || overlaySelectedIds.length === 0) {
      setOverlayData(null);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      setLoadingOverlay(true);
      fetchOverlay({
        level_id: overlayLevelId,
        session_ids: overlaySelectedIds,
        player_name: overlayFilters.playerName.trim(),
        team_filter: overlayFilters.teamFilter,
        mission_mode: overlayFilters.missionMode || undefined,
        mission_variant: overlayFilters.missionVariant || undefined,
        vehicles: overlayFilters.vehicles.length > 0 ? overlayFilters.vehicles : undefined,
        t_min: Math.max(0, overlayFilters.tMinMin * 60),
        t_max: Math.max(overlayFilters.tMinMin * 60 + 10, overlayFilters.tMaxMin * 60),
        heatmap_grid: 48,
      })
        .then((res) => {
          if (cancelled) return;
          setOverlayData(res);
          const maxDur = Math.max(0, res.max_duration_sec || 0);
          if (lastOverlayLevelRef.current !== res.level_id) {
            lastOverlayLevelRef.current = res.level_id;
            setIsPlaying(false);
            setInitialTime(maxDur);
            timelineRef.current?.setTime(maxDur);
            mapCanvasRef.current?.setTime(maxDur);
          } else {
            const cur = mapCanvasRef.current?.getTime() ?? maxDur;
            const clamped = maxDur > 0 ? Math.min(cur, maxDur) : 0;
            timelineRef.current?.setTime(clamped);
            mapCanvasRef.current?.setTime(clamped);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            showToast(err instanceof Error ? err.message : 'Ошибка расчёта наложения', 'error');
          }
        })
        .finally(() => {
          if (!cancelled) setLoadingOverlay(false);
        });
    }, 160);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    mode,
    overlayLevelId,
    overlaySelectedIds,
    overlayFilters.playerName,
    overlayFilters.teamFilter,
    overlayFilters.missionMode,
    overlayFilters.missionVariant,
    overlayFilters.vehicles,
    overlayFilters.tMinMin,
    overlayFilters.tMaxMin,
    showToast,
  ]);

  const activeLevelId =
    mode === 'overlay'
      ? overlayLevelId || overlayData?.level_id || null
      : activeBattle?.level_id || null;

  const activeMissionFile =
    mode === 'single' ? activeBattle?.mission_file || undefined : undefined;

  const activeBounds =
    mode === 'overlay' ? overlayData?.bounds ?? null : activeBattle?.bounds ?? null;

  // Load map metadata + BOTH tankmap (ground scale) and map (aviation scale) WebP images
  useEffect(() => {
    if (!activeLevelId) {
      setMapMeta(null);
      setTankMapImage(null);
      setAirMapImage(null);
      return;
    }
    let cancelled = false;
    const bust = mapImageBust || Date.now();

    getMapMeta(activeLevelId, activeMissionFile)
      .then((meta) => {
        if (cancelled) return;
        setMapMeta(meta);

        if (meta.has_image) {
          const tImg = new Image();
          tImg.onload = () => {
            if (!cancelled) setTankMapImage(tImg);
          };
          tImg.onerror = () => {
            if (!cancelled) setTankMapImage(null);
          };
          tImg.src = getMapImageUrl(activeLevelId, 'tankmap', bust);
        } else {
          setTankMapImage(null);
        }

        if (meta.has_air_image) {
          const aImg = new Image();
          aImg.onload = () => {
            if (!cancelled) setAirMapImage(aImg);
          };
          aImg.onerror = () => {
            if (!cancelled) setAirMapImage(null);
          };
          aImg.src = getMapImageUrl(activeLevelId, 'map', bust);
        } else {
          setAirMapImage(null);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setMapMeta(null);
          setTankMapImage(null);
          setAirMapImage(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [activeLevelId, activeMissionFile, mapImageBust]);

  // Keep TimelineBar synced with canvas currentTime when returning from overlay -> single mode
  useEffect(() => {
    if (mode === 'single') {
      const t = mapCanvasRef.current?.getTime() ?? 0;
      timelineRef.current?.setTime(t);
    }
  }, [mode, activeBattle?.session_id]);

  // Keyboard shortcuts: Space (play/pause), R (reset view)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.code === 'Space' && ((mode === 'single' && activeBattle) || (mode === 'overlay' && overlayData))) {
        e.preventDefault();
        const maxDur =
          mode === 'single'
            ? activeBattle?.duration_sec ?? 0
            : overlayData?.max_duration_sec ?? 0;
        const cur = mapCanvasRef.current?.getTime() ?? 0;
        if (!isPlaying && maxDur > 0 && cur >= Math.max(0, maxDur - 0.5)) {
          mapCanvasRef.current?.setTime(0);
          timelineRef.current?.setTime(0);
        }
        setIsPlaying((prev) => !prev);
      } else if (
        (e.key === 'r' || e.key === 'R' || e.key === 'к' || e.key === 'К') &&
        !e.ctrlKey
      ) {
        mapCanvasRef.current?.resetView();
      } else if (
        (e.key === 'm' || e.key === 'M' || e.key === 'ь' || e.key === 'Ь') &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.metaKey
      ) {
        mapCanvasRef.current?.toggleRuler();
      } else if (e.key === 'Escape' && !helpOpen && !importOpen && !mapUploadOpen) {
        mapCanvasRef.current?.clearRuler();
      } else if (e.key === '3' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        setViewMode((prev) => (prev === '2d' ? '3d' : '2d'));
      } else if (e.key === 'F1' || e.key === '?') {
        e.preventDefault();
        setHelpOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mode, activeBattle, overlayData, isPlaying, helpOpen, importOpen, mapUploadOpen]);

  const handleToggleOverlayBattle = useCallback(
    (battle: BattleMeta) => {
      const activeVariant =
        overlayFilters.missionVariant || overlayData?.active_mission_variant || '';

      if (
        overlaySelectedIds.length > 0 &&
        (battle.level_id !== overlayLevelId ||
          (activeVariant && battle.mission_variant && battle.mission_variant !== activeVariant))
      ) {
        setOverlayLevelId(battle.level_id);
        setOverlaySelectedIds([battle.session_id]);
        setOverlayFilters((prev) => ({
          ...prev,
          missionVariant: battle.mission_variant || '',
          missionMode: '',
          vehicles: [],
          hiddenSessionIds: {},
          playerName: prev.playerName || battle.player_names?.[0] || '',
        }));
        return;
      }

      if (overlaySelectedIds.includes(battle.session_id)) {
        const next = overlaySelectedIds.filter((id) => id !== battle.session_id);
        setOverlaySelectedIds(next);
        if (next.length === 0) {
          setOverlayLevelId('');
          setOverlayFilters((p) => ({
            ...p,
            missionMode: '',
            missionVariant: '',
            vehicles: [],
            hiddenSessionIds: {},
          }));
        }
        return;
      }

      const isFirst = overlaySelectedIds.length === 0;
      const levelChanged = battle.level_id !== overlayLevelId;
      setOverlayLevelId(battle.level_id);
      setOverlaySelectedIds([...overlaySelectedIds, battle.session_id]);
      if (isFirst || levelChanged || (!overlayFilters.missionVariant && battle.mission_variant)) {
        setOverlayFilters((prev) => ({
          ...prev,
          ...(levelChanged ? { missionMode: '', vehicles: [] } : {}),
          missionVariant:
            isFirst || levelChanged
              ? battle.mission_variant || ''
              : prev.missionVariant || battle.mission_variant || '',
          ...(isFirst || levelChanged
            ? { playerName: prev.playerName || battle.player_names?.[0] || '' }
            : {}),
        }));
      }
    },
    [
      overlayData?.active_mission_variant,
      overlayFilters.missionVariant,
      overlayLevelId,
      overlaySelectedIds,
    ]
  );

  const handleSelectAllOnMap = useCallback(
    (levelId: string) => {
      const onMap = battles.filter((b) => b.level_id === levelId);
      const levelChanged = levelId !== overlayLevelId;
      const targetVariant =
        (levelId === overlayLevelId
          ? overlayFilters.missionVariant || overlayData?.active_mission_variant
          : '') || pickDominantVariant(onMap);
      const matching = targetVariant
        ? onMap.filter((b) => b.mission_variant === targetVariant)
        : onMap;
      setOverlayLevelId(levelId);
      setOverlaySelectedIds(matching.map((b) => b.session_id));
      const common = findMostCommonPlayer(matching);
      setOverlayFilters((prev) => ({
        ...prev,
        ...(levelChanged ? { missionMode: '', vehicles: [] } : {}),
        missionVariant: targetVariant,
        playerName: prev.playerName || common || '',
        hiddenSessionIds: {},
      }));
    },
    [battles, overlayData?.active_mission_variant, overlayFilters.missionVariant, overlayLevelId]
  );

  const handleDeleteBattle = useCallback(
    async (sessionId: string) => {
      try {
        await deleteBattle(sessionId);
        const nextOverlayIds = overlaySelectedIds.filter((id) => id !== sessionId);
        setOverlaySelectedIds(nextOverlayIds);
        if (nextOverlayIds.length === 0) {
          setOverlayLevelId('');
          setOverlayData(null);
          setOverlayFilters((prev) => ({
            ...prev,
            missionMode: '',
            missionVariant: '',
            vehicles: [],
            hiddenSessionIds: {},
          }));
        }
        if (selectedSessionId === sessionId) {
          setSelectedSessionId(null);
          setActiveBattle(null);
        }
        await refreshBattles();
        showToast('Бой удалён из библиотеки.', 'info');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Ошибка удаления боя', 'error');
      }
    },
    [overlaySelectedIds, refreshBattles, selectedSessionId, showToast]
  );

  const handleDeleteBattles = useCallback(
    async (params: { all?: boolean; sessionIds?: string[] }) => {
      if (deletingAll) return;
      if (!params.all && (!params.sessionIds || params.sessionIds.length === 0)) return;
      setDeletingAll(true);
      try {
        const res = await deleteBattles(params);
        if (params.all) {
          setOverlaySelectedIds([]);
          setOverlayLevelId('');
          setOverlayData(null);
          setOverlayFilters((prev) => ({
            ...prev,
            missionMode: '',
            missionVariant: '',
            vehicles: [],
            hiddenSessionIds: {},
          }));
          setSelectedSessionId(null);
          setActiveBattle(null);
        } else if (params.sessionIds) {
          const deletedSet = new Set(params.sessionIds);
          const nextOverlayIds = overlaySelectedIds.filter((id) => !deletedSet.has(id));
          setOverlaySelectedIds(nextOverlayIds);
          if (nextOverlayIds.length === 0) {
            setOverlayLevelId('');
            setOverlayData(null);
            setOverlayFilters((prev) => ({
              ...prev,
              missionMode: '',
              missionVariant: '',
              vehicles: [],
              hiddenSessionIds: {},
            }));
          }
          if (selectedSessionId && deletedSet.has(selectedSessionId)) {
            setSelectedSessionId(null);
            setActiveBattle(null);
          }
        }
        await refreshBattles();
        showToast(`Удалено боёв: ${res.deleted}.`, 'info');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Ошибка удаления боёв', 'error');
      } finally {
        setDeletingAll(false);
      }
    },
    [deletingAll, overlaySelectedIds, refreshBattles, selectedSessionId, showToast]
  );

  const handleDownloadServerReplay = useCallback(
    async (localSessionId: string) => {
      const serverSid = extractServerSessionId(localSessionId);
      if (!serverSid) return;
      setDownloadingServerId(localSessionId);
      try {
        const res = await importByUrl(serverSid);
        const dl = res.download;
        const msg = dl
          ? `Серверный реплей ${dl.session_hex} загружен (частей: ${dl.chunk_paths?.length ?? dl.downloaded}${dl.from_cache ? ', из кеша' : ''}).${dl.dir ? ` Папка: ${dl.dir}` : ''}`
          : `Серверный реплей ${res.battle.session_id} загружен.`;
        showToast(msg, 'success');
        setMode('single');
        await refreshBattles(res.battle.session_id);
      } catch (err) {
        showToast(
          err instanceof Error
            ? err.message
            : 'Не удалось скачать серверный реплей с CDN',
          'error'
        );
      } finally {
        setDownloadingServerId(null);
      }
    },
    [refreshBattles, showToast]
  );

  const handleHarvestMap = useCallback(async () => {
    if (!activeLevelId) return;
    setHarvestingMap(true);
    try {
      await harvestMap(activeLevelId);
      setMapImageBust(Date.now());
      showToast(`Миникарта ${activeLevelId} захвачена с localhost:8111.`, 'success');
    } catch (err) {
      showToast(
        err instanceof Error
          ? err.message
          : 'Не удалось подключиться к War Thunder (localhost:8111)',
        'error'
      );
    } finally {
      setHarvestingMap(false);
    }
  }, [activeLevelId, showToast]);

  const handleFrameTime = useCallback((t: number) => {
    timelineRef.current?.setTime(t);
  }, []);

  const handlePlaybackEnded = useCallback(() => {
    setIsPlaying(false);
  }, []);

  const handleScrub = useCallback((t: number) => {
    mapCanvasRef.current?.setTime(t);
  }, []);

  const handleJumpToTime = useCallback((t: number) => {
    setIsPlaying(false);
    mapCanvasRef.current?.setTime(t);
    timelineRef.current?.setTime(t);
  }, []);

  const handleTogglePlay = useCallback(() => {
    const maxDur =
      mode === 'single'
        ? activeBattle?.duration_sec ?? 0
        : overlayData?.max_duration_sec ?? 0;
    if (maxDur <= 0) return;
    const cur = mapCanvasRef.current?.getTime() ?? 0;
    if (!isPlaying && cur >= Math.max(0, maxDur - 0.5)) {
      mapCanvasRef.current?.setTime(0);
      timelineRef.current?.setTime(0);
    }
    setIsPlaying((prev) => !prev);
  }, [mode, activeBattle, overlayData, isPlaying]);

  const outdatedLocalCount = useMemo(
    () =>
      battles.filter(
        (b) =>
          !b.is_server_replay &&
          b.source !== 'demo' &&
          b.telemetry_quality?.parser_engine !== currentParserEngine
      ).length,
    [battles, currentParserEngine]
  );

  const handleUpgradeLocalReplays = useCallback(async () => {
    if (upgradingLocal) return;
    setUpgradingLocal(true);
    try {
      const res = await upgradeLocalReplays();
      await refreshBattles(selectedSessionId ?? undefined);
      if (
        selectedSessionId &&
        res.upgraded.some((b) => b.session_id === selectedSessionId)
      ) {
        try {
          const rec = await getBattle(selectedSessionId);
          setActiveBattle(rec);
        } catch {
          // Ignore reload error; battle list was already refreshed
        }
      }
      if (res.upgraded.length > 0) {
        showToast(
          `Обновлено локальных реплеев: ${res.upgraded.length}${
            res.missing_files ? ` (исходный .wrpl не найден: ${res.missing_files})` : ''
          }.`,
          'success'
        );
      } else if (res.missing_files > 0) {
        showToast(
          `Обновление не выполнено: исходный .wrpl не найден (${res.missing_files}).`,
          'info'
        );
      } else {
        showToast('Все локальные реплеи уже используют актуальный парсер.', 'info');
      }
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Ошибка обновления локальных реплеев',
        'error'
      );
    } finally {
      setUpgradingLocal(false);
    }
  }, [upgradingLocal, refreshBattles, selectedSessionId, showToast]);

  const activeTargetTeam = useMemo(() => {
    if (!activeBattle?.players?.length) return 1;
    const target = activeBattle.players.find((p) => p.uid === singleFilters.targetPlayerUid);
    return target?.team ?? activeBattle.players[0]?.team ?? 1;
  }, [activeBattle, singleFilters.targetPlayerUid]);

  const singleTimelineEvents = useMemo(() => {
    if (!activeBattle?.events) return [];
    const players = activeBattle.players ?? [];
    const target = players.find((p) => p.uid === singleFilters.targetPlayerUid) ?? players[0];
    const targetUid = target?.uid ?? '';
    const targetTeam = target?.team ?? 1;
    const targetSquadId = target?.squad_id ?? 0;
    const squadUids = new Set<string>();
    if (target && targetSquadId > 0) {
      for (const p of players) {
        if (p.team === targetTeam && p.squad_id === targetSquadId) {
          squadUids.add(p.uid);
        }
      }
    }
    const squadActive = Boolean(singleFilters.onlySquad && squadUids.size >= 2);
    const focusActive = Boolean(singleFilters.onlyTarget || squadActive);
    if (!focusActive) return activeBattle.events;
    const isFocusUid = (uid?: string): boolean => {
      if (!uid) return false;
      if (uid === targetUid) return true;
      if (squadActive) return squadUids.has(uid);
      return false;
    };
    return activeBattle.events.filter((ev) => isFocusUid(ev.actor_uid) || isFocusUid(ev.target_uid));
  }, [activeBattle, singleFilters.targetPlayerUid, singleFilters.onlyTarget, singleFilters.onlySquad]);

  const overlayTimelineEvents = useMemo(() => {
    if (!overlayData?.events) return [];
    return overlayData.events.filter((ev) => {
      if (overlayFilters.hiddenSessionIds[ev.session_id]) return false;
      if (ev.type !== 'kill' && ev.type !== 'death' && ev.type !== 'capture') return false;
      if (overlayFilters.myActionsOnly) {
        return Boolean(ev.is_target_actor || ev.is_target_victim);
      }
      return true;
    });
  }, [overlayData, overlayFilters.hiddenSessionIds, overlayFilters.myActionsOnly]);

  const overlayCandidatePlayers = useMemo(() => {
    const selectedSet = new Set(overlaySelectedIds);
    const counts = new Map<string, number>();
    for (const b of battles) {
      if (selectedSet.size > 0 && !selectedSet.has(b.session_id)) continue;
      for (const name of b.player_names || []) {
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name]) => name);
  }, [battles, overlaySelectedIds]);

  return (
    <div className="app-shell">
      <Header
        mode={mode}
        onModeChange={handleModeChange}
        onOpenImport={() => setImportOpen(true)}
        onHarvestMap={() => void handleHarvestMap()}
        onOpenMapUpload={() => setMapUploadOpen(true)}
        onOpenHelp={() => setHelpOpen(true)}
        activeLevelId={activeLevelId}
        harvestingMap={harvestingMap}
      />

      {toast && (
        <div className={`toast toast-${toast.kind}`} role="status">
          <span>{toast.text}</span>
          <button
            type="button"
            className="toast-close"
            onClick={() => setToast(null)}
            aria-label="Скрыть уведомление"
          >
            ×
          </button>
        </div>
      )}

      <main className="workspace">
        <BattleSidebar
          mode={mode}
          battles={battles}
          loading={loadingList}
          searchPlayer={searchPlayer}
          onSearchPlayerChange={setSearchPlayer}
          filterLevelId={filterLevelId}
          onFilterLevelIdChange={setFilterLevelId}
          filterBattleType={filterBattleType}
          onFilterBattleTypeChange={setFilterBattleType}
          selectedSessionId={selectedSessionId}
          onSelectBattle={(id) => setSelectedSessionId(id)}
          overlayLevelId={overlayLevelId}
          overlayMissionVariant={
            overlayFilters.missionVariant || overlayData?.active_mission_variant || ''
          }
          overlaySelectedIds={overlaySelectedIds}
          onToggleOverlayBattle={handleToggleOverlayBattle}
          onSelectAllOnMap={handleSelectAllOnMap}
          onClearOverlaySelection={() => {
            setOverlaySelectedIds([]);
            setOverlayLevelId('');
            setOverlayData(null);
            setOverlayFilters((prev) => ({
              ...prev,
              missionMode: '',
              missionVariant: '',
              vehicles: [],
              hiddenSessionIds: {},
            }));
          }}
          onDeleteBattle={(id) => void handleDeleteBattle(id)}
          onDeleteBattles={(params) => void handleDeleteBattles(params)}
          deletingAll={deletingAll}
          onDownloadServerReplay={(id) => void handleDownloadServerReplay(id)}
          downloadingServerId={downloadingServerId}
          outdatedLocalCount={outdatedLocalCount}
          upgradingLocal={upgradingLocal}
          onUpgradeLocalReplays={() => void handleUpgradeLocalReplays()}
        />

        <section className="center-stage">
          <TacticalMapCanvas
            ref={mapCanvasRef}
            mode={mode}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
            battle={activeBattle}
            overlay={overlayData}
            singleFilters={singleFilters}
            overlayFilters={overlayFilters}
            tankMapImage={tankMapImage}
            airMapImage={airMapImage}
            mapMeta={mapMeta}
            isPlaying={isPlaying}
            playbackSpeed={playbackSpeed}
            initialTime={initialTime}
            onFrameTime={handleFrameTime}
            onPlaybackEnded={handlePlaybackEnded}
            onJumpToTime={handleJumpToTime}
            onDownloadServerReplay={(id) => void handleDownloadServerReplay(id)}
            downloadingServerId={downloadingServerId}
            loading={mode === 'single' ? loadingBattle : loadingOverlay}
          />

          <TimelineBar
            ref={timelineRef}
            durationSec={
              mode === 'single'
                ? activeBattle?.duration_sec ?? 0
                : overlayData?.max_duration_sec ?? 0
            }
            isPlaying={isPlaying}
            playbackSpeed={playbackSpeed}
            events={mode === 'single' ? singleTimelineEvents : overlayTimelineEvents}
            disabled={
              mode === 'single'
                ? !activeBattle || !activeBattle.telemetry_quality.has_positions
                : !overlayData || (overlayData.player_tracks?.length ?? 0) === 0
            }
            mode={mode}
            battle={activeBattle}
            overlay={overlayData}
            targetTeam={activeTargetTeam}
            onTogglePlay={handleTogglePlay}
            onSpeedChange={setPlaybackSpeed}
            onScrub={handleScrub}
          />
        </section>

        <RightPanel
          mode={mode}
          battle={activeBattle}
          singleFilters={singleFilters}
          onChangeSingleFilters={(patch) =>
            setSingleFilters((prev) => ({ ...prev, ...patch }))
          }
          onTogglePlayerVisibility={(uid) =>
            setSingleFilters((prev) => ({
              ...prev,
              hiddenPlayerUids: {
                ...prev.hiddenPlayerUids,
                [uid]: !prev.hiddenPlayerUids[uid],
              },
            }))
          }
          onSetGroupVisibility={(uids, visible) =>
            setSingleFilters((prev) => {
              const next = { ...prev.hiddenPlayerUids };
              for (const uid of uids) {
                next[uid] = !visible;
              }
              return { ...prev, hiddenPlayerUids: next };
            })
          }
          onJumpToEvent={handleJumpToTime}
          overlay={overlayData}
          overlayFilters={overlayFilters}
          overlayCandidatePlayers={overlayCandidatePlayers}
          onChangeOverlayFilters={(patch) =>
            setOverlayFilters((prev) => ({ ...prev, ...patch }))
          }
          onToggleOverlayTrack={(sessionId) =>
            setOverlayFilters((prev) => ({
              ...prev,
              hiddenSessionIds: {
                ...prev.hiddenSessionIds,
                [sessionId]: !prev.hiddenSessionIds[sessionId],
              },
            }))
          }
          onSoloOverlayTrack={(sessionId) =>
            setOverlayFilters((prev) => {
              const tracks = overlayData?.player_tracks ?? [];
              const next: Record<string, boolean> = {};
              for (const t of tracks) {
                if (t.session_id !== sessionId) next[t.session_id] = true;
              }
              return { ...prev, hiddenSessionIds: next, hoveredSessionId: null };
            })
          }
          onShowAllOverlayTracks={() =>
            setOverlayFilters((prev) => ({ ...prev, hiddenSessionIds: {} }))
          }
          onOpenBattle={(sessionId) => {
            setIsPlaying(false);
            setMode('single');
            setSelectedSessionId(sessionId);
          }}
        />
      </main>

      <ImportModal
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImported={(imported, msg) => {
          showToast(msg, 'success');
          const first = imported[0];
          void refreshBattles(first?.session_id);
        }}
      />

      <MapUploadModal
        open={mapUploadOpen}
        levelId={activeLevelId}
        currentBounds={activeBounds}
        onClose={() => setMapUploadOpen(false)}
        onUploaded={(meta) => {
          setMapImageBust(Date.now());
          showToast(`Миникарта ${meta.level_id} сохранена.`, 'success');
        }}
      />

      <HelpDrawer open={helpOpen} onClose={() => setHelpOpen(false)} />
    </div>
  );
}
export default App;
