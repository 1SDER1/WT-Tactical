import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  deleteBattle,
  fetchOverlay,
  getBattle,
  getMapImageUrl,
  getMapMeta,
  harvestMap,
  importByUrl,
  listBattles,
} from './api/client';
import { TacticalMapCanvas, TacticalMapHandle } from './canvas/TacticalMapCanvas';
import { BattleSidebar } from './components/BattleSidebar';
import { Header } from './components/Header';
import { ImportModal } from './components/ImportModal';
import { MapUploadModal } from './components/MapUploadModal';
import { RightPanel } from './components/RightPanel';
import { TimelineBar, TimelineBarHandle } from './components/TimelineBar';
import type {
  AppMode,
  BattleMeta,
  BattleRecord,
  MapMetaResponse,
  MapScale,
  OverlayFilters,
  OverlayResponse,
  SingleBattleFilters,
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
  showAllies: true,
  showEnemies: true,
  showLookCones: true,
  showEvents: true,
  showWrecks: true,
  showZones: true,
  showBarriers: true,
  showAirBases: true,
  trailMode: 'full',
  hiddenPlayerUids: {},
};

const DEFAULT_OVERLAY_FILTERS: OverlayFilters = {
  playerName: '',
  heatmapLayer: 'enemies',
  heatmapOpacity: 0.72,
  teamFilter: 0,
  tMinMin: 0,
  tMaxMin: 15,
  showEvents: true,
  showZones: true,
  showBarriers: true,
  showAirBases: true,
  hiddenSessionIds: {},
};

function findMostCommonPlayer(battles: BattleMeta[]): string {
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

export function App() {
  const [mode, setMode] = useState<AppMode>('single');
  const [mapScale, setMapScale] = useState<MapScale>('tank');
  const [battles, setBattles] = useState<BattleMeta[]>([]);
  const [loadingList, setLoadingList] = useState(true);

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

  // Load full BattleRecord when selectedSessionId changes (and reset mapScale to 'tank')
  useEffect(() => {
    setMapScale('tank');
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
          rec.players.find((p) => p.uid === 'u_target')?.uid ?? rec.players[0]?.uid ?? '';
        setSingleFilters((prev) => ({
          ...prev,
          targetPlayerUid: defaultTarget,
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
        const sameMapBattles = counts.get(targetLvl) ?? [];
        if (targetLvl && sameMapBattles.length > 0) {
          setOverlayLevelId(targetLvl);
          setOverlaySelectedIds(sameMapBattles.map((b) => b.session_id));
          if (!overlayFilters.playerName) {
            const common = findMostCommonPlayer(sameMapBattles);
            if (common) {
              setOverlayFilters((prev) => ({ ...prev, playerName: common }));
            }
          }
        }
      }
    },
    [activeBattle?.level_id, battles, overlayFilters.playerName, overlaySelectedIds.length]
  );

  // Fetch multi-battle overlay whenever overlay selection or parameters change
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
        t_min: Math.max(0, overlayFilters.tMinMin * 60),
        t_max: Math.max(overlayFilters.tMinMin * 60 + 10, overlayFilters.tMaxMin * 60),
        heatmap_grid: 48,
      })
        .then((res) => {
          if (!cancelled) setOverlayData(res);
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
      if (e.code === 'Space' && mode === 'single' && activeBattle) {
        e.preventDefault();
        setIsPlaying((prev) => !prev);
      } else if (
        (e.key === 'r' || e.key === 'R' || e.key === 'к' || e.key === 'К') &&
        !e.ctrlKey
      ) {
        mapCanvasRef.current?.resetView();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mode, activeBattle]);

  const handleToggleOverlayBattle = useCallback(
    (battle: BattleMeta) => {
      if (overlaySelectedIds.length > 0 && overlayLevelId && battle.level_id !== overlayLevelId) {
        setOverlayLevelId(battle.level_id);
        setOverlaySelectedIds([battle.session_id]);
        setOverlayFilters((prev) => ({
          ...prev,
          hiddenSessionIds: {},
          playerName: prev.playerName || battle.player_names?.[0] || '',
        }));
        return;
      }

      setOverlayLevelId(battle.level_id);
      setOverlaySelectedIds((prev) => {
        if (prev.includes(battle.session_id)) {
          const next = prev.filter((id) => id !== battle.session_id);
          if (next.length === 0) setOverlayLevelId('');
          return next;
        }
        return [...prev, battle.session_id];
      });
    },
    [overlayLevelId, overlaySelectedIds.length]
  );

  const handleSelectAllOnMap = useCallback(
    (levelId: string) => {
      const matching = battles.filter((b) => b.level_id === levelId);
      setOverlayLevelId(levelId);
      setOverlaySelectedIds(matching.map((b) => b.session_id));
      const common = findMostCommonPlayer(matching);
      if (common) {
        setOverlayFilters((prev) => ({
          ...prev,
          playerName: prev.playerName || common,
          hiddenSessionIds: {},
        }));
      }
    },
    [battles]
  );

  const handleDeleteBattle = useCallback(
    async (sessionId: string) => {
      try {
        await deleteBattle(sessionId);
        setOverlaySelectedIds((prev) => prev.filter((id) => id !== sessionId));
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
    [refreshBattles, selectedSessionId, showToast]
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
          ? `Серверный реплей ${dl.session_hex} загружен (частей: ${dl.chunk_paths?.length ?? dl.downloaded}${dl.from_cache ? ', из кеша' : ''}).`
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
    if (!activeBattle) return;
    const cur = mapCanvasRef.current?.getTime() ?? 0;
    if (!isPlaying && cur >= Math.max(0, activeBattle.duration_sec - 0.5)) {
      mapCanvasRef.current?.setTime(0);
      timelineRef.current?.setTime(0);
    }
    setIsPlaying((prev) => !prev);
  }, [activeBattle, isPlaying]);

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
          overlaySelectedIds={overlaySelectedIds}
          onToggleOverlayBattle={handleToggleOverlayBattle}
          onSelectAllOnMap={handleSelectAllOnMap}
          onClearOverlaySelection={() => {
            setOverlaySelectedIds([]);
            setOverlayLevelId('');
            setOverlayData(null);
          }}
          onDeleteBattle={(id) => void handleDeleteBattle(id)}
          onDownloadServerReplay={(id) => void handleDownloadServerReplay(id)}
          downloadingServerId={downloadingServerId}
        />

        <section className="center-stage">
          <TacticalMapCanvas
            ref={mapCanvasRef}
            mode={mode}
            mapScale={mapScale}
            onMapScaleChange={setMapScale}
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

          {mode === 'single' && (
            <TimelineBar
              ref={timelineRef}
              durationSec={activeBattle?.duration_sec ?? 0}
              isPlaying={isPlaying}
              playbackSpeed={playbackSpeed}
              events={activeBattle?.events ?? []}
              disabled={!activeBattle || !activeBattle.telemetry_quality.has_positions}
              onTogglePlay={handleTogglePlay}
              onSpeedChange={setPlaybackSpeed}
              onScrub={handleScrub}
            />
          )}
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
    </div>
  );
}
export default App;
