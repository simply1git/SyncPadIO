import { useState, useEffect, useRef, useCallback, useMemo, lazy, Suspense } from 'react';
import { RealtimeChannel } from '@supabase/supabase-js';
import { Toaster, toast } from 'react-hot-toast';
import {
  supabase,
  isProxyFallbackActive,
  isAuthRlsV3Enabled,
  ensureAnonymousAuth,
  ensureRoomMembership,
  checkRoomExistsV3,
} from './supabaseClient';
import { useRoomLifecycle, TWENTY_FOUR_HOURS_MS, DEFAULT_EPHEMERAL_TIMEOUT_MS } from './hooks/useRoomLifecycle';
import { uploadFileToRoom, deleteFileFromRoom } from './utils/roomUtils';
import { encryptText, generateRoomKey, getRoomKeyFromHash, setRoomKeyToHash } from './utils/crypto';
import { sweepOrphanedOPFSFiles } from './utils/opfsStorage';
import { startKeepAliveService } from './utils/keepAlive';
import {
  extractRoomCode,
  generateRoomId,
  generateUserId,
  disambiguateParticipants,
  DisambiguatedParticipant,
  RawParticipant,
} from './utils/helpers';
import {
  saveRoomOffline,
  saveSnippetsOffline,
  getCachedSnippets,
  savePendingSnippetOffline,
  getPendingSnippets,
  resolvePendingSnippet,
  saveFilesOffline,
  getCachedFiles,
  clearRoomOffline,
} from './utils/offlineStore';
import { HomeScreen } from './components/HomeScreen';
import { RoomHeader } from './components/RoomHeader';
import { ShareModal } from './components/ShareModal';
import { BiometricModal } from './components/BiometricModal';
import { LockScreen } from './components/LockScreen';
import { SessionLifetimeModal } from './components/SessionLifetimeModal';
import { InstallModal } from './components/InstallModal';
import { ErrorBoundary } from './components/ErrorBoundary';

const SnippetFeed = lazy(() =>
  import('./components/SnippetFeed').then((m) => ({ default: m.SnippetFeed }))
);
const FileManager = lazy(() =>
  import('./components/FileManager').then((m) => ({ default: m.FileManager }))
);
const PreviewModal = lazy(() =>
  import('./components/PreviewModal').then((m) => ({ default: m.PreviewModal }))
);
const LiveDocPanel = lazy(() =>
  import('./components/LiveDocPanel').then((m) => ({ default: m.LiveDocPanel }))
);
import { usePWAInstall } from './hooks/usePWAInstall';
import { WebRTCMeshManager } from './utils/webrtcMesh';
import type { LiveDocSignal } from './components/LiveDocPanel';
import { hasRoomPasskey, isRoomLocked } from './utils/webAuthn';
import {
  sendRealtimeHttpBroadcast,
  publishPresenceBeacon,
  publishSignalMailbox,
  pollFallbackMailbox,
} from './utils/httpFallbackSync';
import { Snippet, FileData, UploadItem, ConnectionStatusType, P2PTransfer, P2PTunnelState, WebRTCSignalPayload } from './types';

const STORAGE_KEY_DEVICE_ID = 'syncpad_user_id';
const SESSION_KEY_TAB_USER_ID = 'syncpad_tab_user_id';
const STORAGE_KEY_USER_NAME = 'syncpad_user_name';

const getDeviceCreatorId = (): string => {
  try {
    let deviceId = localStorage.getItem(STORAGE_KEY_DEVICE_ID);
    if (!deviceId) {
      deviceId = generateUserId();
      localStorage.setItem(STORAGE_KEY_DEVICE_ID, deviceId);
    }
    return deviceId;
  } catch {
    return generateUserId();
  }
};

/**
 * Generates a unique per-tab peer ID stored in sessionStorage so reloading
 * preserves identity while multiple tabs or PWA+browser windows on the same
 * device still form distinct WebRTC peers without ignoring each other.
 */
const getTabUserId = (): string => {
  try {
    let tabId = sessionStorage.getItem(SESSION_KEY_TAB_USER_ID);
    if (!tabId) {
      tabId = generateUserId();
      sessionStorage.setItem(SESSION_KEY_TAB_USER_ID, tabId);
    }
    return tabId;
  } catch {
    return generateUserId();
  }
};

export default function App() {
  // ── Session & Room State ────────────────────────────────────────────────
  const [roomId, setRoomId] = useState('');
  const [encryptionKey, setEncryptionKey] = useState<string | undefined>(undefined);
  const [isJoined, setIsJoined] = useState(false);
  const [isJoining, setIsJoining] = useState(false);
  const [connStatus, setConnStatus] = useState<ConnectionStatusType>('connecting');
  const [userCount, setUserCount] = useState(1);
  const [activeTab, setActiveTab] = useState<'text' | 'doc' | 'files'>('text');
  const [desktopLeftTab, setDesktopLeftTab] = useState<'text' | 'doc'>('text');
  const [keepAlive24h, setKeepAlive24h] = useState(false);
  const [isCreator, setIsCreator] = useState(false);
  const [, setIsOnline] = useState(() => typeof navigator !== 'undefined' ? navigator.onLine : true);

  // ── Content State ───────────────────────────────────────────────────────
  const [snippets, setSnippets] = useState<Snippet[]>([]);
  const [files, setFiles] = useState<FileData[]>([]);
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [p2pTransfers, setP2pTransfers] = useState<P2PTransfer[]>([]);
  const [p2pTunnelState, setP2pTunnelState] = useState<P2PTunnelState>({
    status: 'disconnected',
    latencyMs: null,
  });

  // ── UI / Preferences ────────────────────────────────────────────────────
  const [userName, setUserName] = useState(() => localStorage.getItem(STORAGE_KEY_USER_NAME) || '');
  const [darkMode, setDarkMode] = useState(true);
  const [showShare, setShowShare] = useState(false);
  const [showBiometricModal, setShowBiometricModal] = useState(false);
  const [showLifetimeModal, setShowLifetimeModal] = useState(false);
  const [isLocked, setIsLocked] = useState(false);
  const [previewFile, setPreviewFile] = useState<FileData | null>(null);
  const [showNameModal, setShowNameModal] = useState(false);
  const [showInstallModal, setShowInstallModal] = useState(false);
  const [participants, setParticipants] = useState<DisambiguatedParticipant[]>([]);
  const [pendingShareDraft, setPendingShareDraft] = useState<string | undefined>(undefined);
  const [initialFileMode, setInitialFileMode] = useState<'cloud' | 'p2p'>('cloud');

  const participantMap = useMemo(() => {
    const map = new Map<string, DisambiguatedParticipant>();
    for (const p of participants) {
      map.set(p.userId, p);
    }
    return map;
  }, [participants]);

  const { isInstallable, isInstalled, isIOS, hasNativePrompt, triggerInstall } = usePWAInstall();

  // ── Refs ────────────────────────────────────────────────────────────────
  const channelRef = useRef<RealtimeChannel | null>(null);
  const p2pServiceRef = useRef<WebRTCMeshManager | null>(null);
  const liveDocHandlerRef = useRef<((signal: LiveDocSignal) => void) | null>(null);
  const abortMapRef = useRef<Map<string, () => void>>(new Map());
  const desertionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const httpFallbackCleanupRef = useRef<(() => void) | null>(null);
  const httpFallbackActiveRef = useRef(false);
  const peerUsesHttpFallbackRef = useRef<Set<string>>(new Set());
  const seenFallbackSignalsRef = useRef<Set<string>>(new Set());
  const myBeaconPathRef = useRef<string | null>(null);
  const wsPeersRef = useRef<RawParticipant[]>([]);
  const fallbackPeersRef = useRef<RawParticipant[]>([]);
  const roomCreatePromiseRef = useRef<Promise<boolean>>(Promise.resolve(true));
  const isSyncingRef = useRef(false);
  const [myUserId] = useState(getTabUserId);
  const [myDeviceId] = useState(getDeviceCreatorId);
  const isJoinedRef = useRef(isJoined);
  const roomIdRef = useRef(roomId);
  const userNameRef = useRef(userName);
  useEffect(() => {
    isJoinedRef.current = isJoined;
    roomIdRef.current = roomId;
    userNameRef.current = userName;
  }, [isJoined, roomId, userName]);

  // ── Initialize P2P Service ──────────────────────────────────────────────
  useEffect(() => {
    const service = new WebRTCMeshManager(myUserId);
    p2pServiceRef.current = service;
    const unsubTransfers = service.subscribe(setP2pTransfers);
    const unsubTunnel = service.subscribeTunnel(setP2pTunnelState);
    return () => {
      unsubTransfers();
      unsubTunnel();
      if (httpFallbackCleanupRef.current) {
        httpFallbackCleanupRef.current();
        httpFallbackCleanupRef.current = null;
      }
      service.cleanup();
    };
  }, [myUserId]);

  // Keep P2P service sender name in sync with user's display name
  useEffect(() => {
    if (p2pServiceRef.current && userName) {
      p2pServiceRef.current.setSenderName(userName);
    }
  }, [userName]);

  // ── Dark/Light Mode Theme Toggle ────────────────────────────────────────
  useEffect(() => {
    document.documentElement.classList.toggle('light-mode', !darkMode);
  }, [darkMode]);

  // ── Keep-Alive Background Service ───────────────────────────────────────
  useEffect(() => {
    const cleanup = startKeepAliveService();
    return cleanup;
  }, []);

  // ── Room Lifecycle Hook ─────────────────────────────────────────────────
  const onRoomDeleted = useCallback(() => {
    toast.error('Session was closed or expired');
    const currentId = roomIdRef.current;
    if (currentId) clearRoomOffline(currentId);
    setIsJoined(false);
    setRoomId('');
    setSnippets([]);
    setFiles([]);
    window.history.replaceState({}, '', window.location.pathname);
  }, []);

  const { updateLastActivity, deleteRoom } = useRoomLifecycle({
    roomId,
    userId: myUserId,
    onRoomDeleted,
    inactivityTimeoutMs: keepAlive24h ? TWENTY_FOUR_HOURS_MS : DEFAULT_EPHEMERAL_TIMEOUT_MS,
  });

  // ── Flush Pending Offline Snippets ──────────────────────────────────────
  const flushPendingOfflineSnippets = useCallback(async (targetRoomId: string) => {
    if (isSyncingRef.current || !targetRoomId || !navigator.onLine) return;
    isSyncingRef.current = true;

    try {
      const pending = await getPendingSnippets(targetRoomId);
      if (pending.length === 0) return;

      let syncedCount = 0;
      for (const item of pending) {
        const { data, error } = await supabase.from('snippets')
          .insert({
            room_id: targetRoomId,
            text: item.text,
            sender_id: item.sender_id,
            timestamp: item.timestamp,
            sender_name: item.sender_name || 'Anonymous',
          })
          .select().single();

        if (!error && data) {
          await resolvePendingSnippet(item.id, data as Snippet);
          setSnippets(prev => prev.map(s => s.id === item.id ? { ...(data as Snippet), sync_status: 'synced' } : s));
          syncedCount++;
        }
      }

      if (syncedCount > 0) {
        toast.success(`Synced ${syncedCount} offline message${syncedCount > 1 ? 's' : ''}!`);
      }
    } catch (err) {
      if (import.meta.env.DEV) console.warn('[Sync] Flush error:', err);
    } finally {
      isSyncingRef.current = false;
    }
  }, []);

  // ── Network Connectivity Listeners ──────────────────────────────────────
  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      setConnStatus('connecting');
      toast.success('Connection restored');
      if (roomId) {
        flushPendingOfflineSnippets(roomId);
        if (channelRef.current && !isProxyFallbackActive()) {
          if (!supabase.realtime.isConnected()) {
            supabase.realtime.connect();
          }
          channelRef.current.subscribe();
        }
      }
    };

    const handleOffline = () => {
      setIsOnline(false);
      setConnStatus('offline');
      toast('Offline mode — edits are saved locally', { icon: '📡' });
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [roomId, flushPendingOfflineSnippets]);

  // ── Save User Display Name ──────────────────────────────────────────────
  const handleUpdateUserName = (name: string) => {
    setUserName(name);
    try {
      const trimmed = name.trim();
      if (trimmed) {
        localStorage.setItem(STORAGE_KEY_USER_NAME, trimmed);
      } else {
        localStorage.removeItem(STORAGE_KEY_USER_NAME);
      }
    } catch { /* ignore */ }
  };

  const handleSaveModalUserName = (name: string) => {
    const trimmed = name.trim();
    if (trimmed) {
      try { localStorage.setItem(STORAGE_KEY_USER_NAME, trimmed); } catch { /* ignore */ }
      setUserName(trimmed);
      if (p2pServiceRef.current) {
        p2pServiceRef.current.setSenderName(trimmed);
      }
      if (channelRef.current && channelRef.current.state === 'joined') {
        channelRef.current.track({
          user: myUserId,
          userName: trimmed,
          joined: Date.now(),
        }).catch(() => {});
      }
      if (httpFallbackActiveRef.current && roomIdRef.current) {
        publishPresenceBeacon(
          roomIdRef.current,
          myUserId,
          trimmed,
          Date.now(),
          myBeaconPathRef.current
        ).then((path) => {
          if (path) myBeaconPathRef.current = path;
        });
      }
      toast.success(`Display name set to "${trimmed}"`);
    }
    setShowNameModal(false);
  };

  // ── High-Speed Realtime Channel Setup (with Automatic HTTP Fallback) ───
  const setupRealtimeChannel = useCallback((cleanId: string, is24h: boolean) => {
    if (httpFallbackCleanupRef.current) {
      httpFallbackCleanupRef.current();
      httpFallbackCleanupRef.current = null;
    }
    if (channelRef.current) {
      supabase.removeChannel(channelRef.current);
      channelRef.current = null;
    }

    httpFallbackActiveRef.current = false;
    peerUsesHttpFallbackRef.current.clear();
    seenFallbackSignalsRef.current.clear();
    wsPeersRef.current = [];
    fallbackPeersRef.current = [];
    myBeaconPathRef.current = null;

    const ch = supabase.channel(`room:${cleanId}`);

    const syncCombinedParticipants = () => {
      const merged: RawParticipant[] = [
        {
          userId: myUserId,
          userName: userNameRef.current.trim() || 'Anonymous',
          joined: Date.now(),
        },
        ...wsPeersRef.current.filter((p) => p.userId !== myUserId),
        ...fallbackPeersRef.current.filter((p) => p.userId !== myUserId),
      ];
      const disambiguated = disambiguateParticipants(merged, myUserId);
      setParticipants(disambiguated);
      const count = Math.max(1, disambiguated.length);
      setUserCount(count);
      return disambiguated;
    };

    const dispatchSignal = async (signal: WebRTCSignalPayload) => {
      const enriched: WebRTCSignalPayload = {
        ...signal,
        userName: userNameRef.current.trim() || 'Anonymous',
        httpFallback: httpFallbackActiveRef.current,
      };

      const targetUsesFallback = Boolean(
        signal.toUserId && peerUsesHttpFallbackRef.current.has(signal.toUserId)
      );
      const needsMailbox =
        ch.state !== 'joined' || targetUsesFallback || peerUsesHttpFallbackRef.current.size > 0;

      if (ch.state === 'joined') {
        ch.send({
          type: 'broadcast',
          event: 'webrtc-signal',
          payload: enriched,
        }).catch(() => {});
      } else {
        // Fallback when WS is unreachable (reaches WS-connected remote peers via HTTP Broadcast)
        sendRealtimeHttpBroadcast(cleanId, 'webrtc-signal', enriched).catch(() => {});
      }

      if (needsMailbox) {
        publishSignalMailbox(cleanId, enriched).catch(() => {});
      }
    };

    if (p2pServiceRef.current) {
      p2pServiceRef.current.setSignalSender(dispatchSignal);
    }

    let disposed = false;
    let pollInterval: ReturnType<typeof setInterval> | null = null;
    let beaconInterval: ReturnType<typeof setInterval> | null = null;
    let mixedNetworkPollInterval: ReturnType<typeof setInterval> | null = null;
    let wsFailureCount = 0;

    const runHttpPollCycle = async () => {
      if (disposed || !isJoinedRef.current || roomIdRef.current !== cleanId) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;

      try {
        if (ch.state !== 'joined') {
          const [snipRes, fileRes] = await Promise.all([
            supabase.from('snippets').select('*').eq('room_id', cleanId).order('timestamp'),
            supabase.from('files').select('*').eq('room_id', cleanId).order('timestamp'),
          ]);

          if (!snipRes.error && snipRes.data) {
            setConnStatus('connected');
            const fresh = snipRes.data as Snippet[];
            setSnippets((prev) => {
              const pending = prev.filter((s) => s.sync_status === 'pending');
              const existingIds = new Set(fresh.map((s) => s.id));
              const merged = [...fresh, ...pending.filter((p) => !existingIds.has(p.id))];
              if (merged.length === prev.length && merged.every((s, idx) => s.id === prev[idx]?.id)) {
                return prev;
              }
              saveSnippetsOffline(cleanId, merged).catch(() => {});
              return merged;
            });
          }

          if (!fileRes.error && fileRes.data) {
            const freshFiles = fileRes.data as FileData[];
            setFiles((prev) => {
              if (freshFiles.length === prev.length && freshFiles.every((f, idx) => f.id === prev[idx]?.id)) {
                return prev;
              }
              saveFilesOffline(cleanId, freshFiles).catch(() => {});
              return freshFiles;
            });
          }
        }

        const { signals, peers } = await pollFallbackMailbox(
          cleanId,
          myUserId,
          seenFallbackSignalsRef.current
        );

        if (peers.length > 0) {
          peers.forEach((p) => peerUsesHttpFallbackRef.current.add(p.userId));
          fallbackPeersRef.current = peers;
          const disambiguated = syncCombinedParticipants();
          const remote = disambiguated.find((p) => !p.isMe);
          if (remote && p2pServiceRef.current) {
            p2pServiceRef.current.prewarm(remote.userId);
          }
        } else if (fallbackPeersRef.current.length > 0) {
          fallbackPeersRef.current = [];
          syncCombinedParticipants();
        }

        for (const sig of signals) {
          if (sig.httpFallback) {
            peerUsesHttpFallbackRef.current.add(sig.fromUserId);
          }
          if (p2pServiceRef.current) {
            await p2pServiceRef.current.handleSignal(sig);
          }
        }
      } catch {
        // Retry next cycle
      }
    };

    const activateHttpFallbackLoop = () => {
      if (disposed || httpFallbackActiveRef.current) return;
      httpFallbackActiveRef.current = true;

      // Announce self immediately via HTTP Broadcast + Presence Beacon
      const now = Date.now();
      publishPresenceBeacon(
        cleanId,
        myUserId,
        userNameRef.current.trim() || 'Anonymous',
        now,
        myBeaconPathRef.current
      ).then((path) => {
        if (path) myBeaconPathRef.current = path;
      });

      dispatchSignal({
        type: 'peer-ready',
        fromUserId: myUserId,
      });

      runHttpPollCycle();
      pollInterval = setInterval(runHttpPollCycle, 2500);
      beaconInterval = setInterval(() => {
        if (disposed || !isJoinedRef.current) return;
        publishPresenceBeacon(
          cleanId,
          myUserId,
          userNameRef.current.trim() || 'Anonymous',
          Date.now(),
          myBeaconPathRef.current
        ).then((path) => {
          if (path) myBeaconPathRef.current = path;
        });
      }, 12000);
    };

    const stopBlockedWebSocketRetries = () => {
      if (channelRef.current === ch) {
        channelRef.current = null;
      }
      supabase.removeChannel(ch).catch(() => {});
      supabase.realtime.disconnect().catch(() => {});
    };

    const wsWatchdogTimer = setTimeout(() => {
      if (!disposed && ch.state !== 'joined') {
        activateHttpFallbackLoop();
      }
    }, 3500);

    httpFallbackCleanupRef.current = () => {
      disposed = true;
      clearTimeout(wsWatchdogTimer);
      if (pollInterval) clearInterval(pollInterval);
      if (beaconInterval) clearInterval(beaconInterval);
      if (mixedNetworkPollInterval) clearInterval(mixedNetworkPollInterval);
      httpFallbackActiveRef.current = false;
      if (myBeaconPathRef.current) {
        supabase.storage.from('uploads').remove([myBeaconPathRef.current]).catch(() => {});
        myBeaconPathRef.current = null;
      }
    };

    ch.on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'snippets', filter: `room_id=eq.${cleanId}` },
      (p) => {
        const newSnip = p.new as Snippet;
        setSnippets(prev => {
          if (prev.find(s => s.id === newSnip.id)) return prev;
          const updated = [...prev, newSnip];
          saveSnippetsOffline(cleanId, updated).catch(() => {});
          return updated;
        });
      }
    )
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'snippets', filter: `room_id=eq.${cleanId}` },
      (p) => {
        setSnippets(prev => {
          const updated = prev.filter(s => s.id !== p.old.id);
          saveSnippetsOffline(cleanId, updated).catch(() => {});
          return updated;
        });
      }
    )
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'files', filter: `room_id=eq.${cleanId}` },
      (p) => {
        const newFile = p.new as FileData;
        setFiles(prev => {
          if (prev.find(f => f.id === newFile.id)) return prev;
          const updated = [...prev, newFile];
          saveFilesOffline(cleanId, updated).catch(() => {});
          return updated;
        });
      }
    )
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'files', filter: `room_id=eq.${cleanId}` },
      (p) => {
        setFiles(prev => {
          const updated = prev.filter(f => f.id !== p.old.id);
          saveFilesOffline(cleanId, updated).catch(() => {});
          return updated;
        });
      }
    );

    const handlePresenceUpdate = () => {
      const state = ch.presenceState();
      const rawList: RawParticipant[] = [];
      for (const key of Object.keys(state)) {
        const list = state[key] as Array<{ user?: string; userName?: string; joined?: number }>;
        for (const item of list) {
          if (item.user) {
            rawList.push({
              userId: item.user,
              userName: item.userName || 'Anonymous',
              joined: item.joined || Date.now(),
            });
          }
        }
      }
      wsPeersRef.current = rawList;
      const disambiguated = syncCombinedParticipants();
      return { count: Math.max(1, disambiguated.length), disambiguated, state };
    };

    ch.on('presence', { event: 'sync' }, () => {
      const { count, disambiguated } = handlePresenceUpdate();
      if (desertionTimerRef.current) {
        clearTimeout(desertionTimerRef.current);
        desertionTimerRef.current = null;
      }

      // Automatic Mesh Pre-Warming: open dedicated P2P pipes for every remote peer in the room
      if (count > 1 && p2pServiceRef.current && ch.state === 'joined') {
        const remotePeers = disambiguated.filter((p) => !p.isMe);
        for (const remote of remotePeers) {
          p2pServiceRef.current.prewarm(remote.userId);
        }
        p2pServiceRef.current.pruneMissingPeers(new Set(remotePeers.map((p) => p.userId)));
      }
    })
    .on('presence', { event: 'leave' }, () => {
      const state = ch.presenceState();
      const wsTotal = Object.values(state).reduce((a, v) => a + v.length, 0);
      handlePresenceUpdate();
      if (wsTotal === 0 && fallbackPeersRef.current.length === 0) {
        if (is24h) {
          updateLastActivity(true);
        } else {
          if (desertionTimerRef.current) clearTimeout(desertionTimerRef.current);
          desertionTimerRef.current = setTimeout(() => {
            deleteRoom();
          }, 5 * 60 * 1000);
        }
      }
    })
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'rooms', filter: `id=eq.${cleanId}` },
      (p) => {
        const updated = p.new as { status?: string };
        if (updated?.status) {
          setKeepAlive24h(updated.status === 'keep-24h');
        }
      }
    )
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'rooms', filter: `id=eq.${cleanId}` },
      () => {
        onRoomDeleted();
      }
    )
    .on('broadcast', { event: 'webrtc-signal' }, (res) => {
      const sig = res.payload as WebRTCSignalPayload | undefined;
      if (!sig || sig.fromUserId === myUserId) return;

      if (sig.httpFallback) {
        peerUsesHttpFallbackRef.current.add(sig.fromUserId);
        if (!fallbackPeersRef.current.some((p) => p.userId === sig.fromUserId)) {
          fallbackPeersRef.current = [
            ...fallbackPeersRef.current,
            {
              userId: sig.fromUserId,
              userName: sig.userName || 'Anonymous',
              joined: Date.now(),
            },
          ];
          syncCombinedParticipants();
        }
      }

      if (p2pServiceRef.current) {
        p2pServiceRef.current.handleSignal(sig);
      }
    })
    .on('broadcast', { event: 'yjs-update' }, (res) => {
      const sig = res.payload as LiveDocSignal | undefined;
      if (!sig || sig.fromUserId === myUserId) return;
      liveDocHandlerRef.current?.(sig);
    });
    channelRef.current = ch;
    setConnStatus('connecting');

    // If ISP block on *.supabase.co was already detected by HTTPS failover, skip broken wss:// loop cleanly
    if (isProxyFallbackActive()) {
      clearTimeout(wsWatchdogTimer);
      channelRef.current = null;
      supabase.removeChannel(ch).catch(() => {});
      activateHttpFallbackLoop();
    } else {
      if (!supabase.realtime.isConnected()) {
        supabase.realtime.connect();
      }
      ch.subscribe(async (status) => {
        if (status === 'SUBSCRIBED') {
          clearTimeout(wsWatchdogTimer);
          wsFailureCount = 0;
          httpFallbackActiveRef.current = false;
          setConnStatus('connected');
          await ch.track({
            user: myUserId,
            userName: userNameRef.current.trim() || 'Anonymous',
            joined: Date.now(),
          });

          // Broadcast peer-ready to existing peers
          await dispatchSignal({
            type: 'peer-ready',
            fromUserId: myUserId,
          });

          // Discover any HTTP-fallback peer (e.g. peer on ISP blocking wss://)
          runHttpPollCycle();
          if (!mixedNetworkPollInterval) {
            mixedNetworkPollInterval = setInterval(() => {
              if (disposed || !isJoinedRef.current) return;
              // Only check fallback mailbox when waiting solo on WS or talking to an HTTP-fallback peer
              const hasRemoteWsPeer = wsPeersRef.current.some((p) => p.userId !== myUserId);
              if (!hasRemoteWsPeer || peerUsesHttpFallbackRef.current.size > 0) {
                runHttpPollCycle();
              }
            }, 4000);
          }
        } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          if (typeof navigator !== 'undefined' && !navigator.onLine) {
            setConnStatus('offline');
          } else {
            wsFailureCount += 1;
            activateHttpFallbackLoop();
            // Stop endless console/battery WebSocket reconnect spam once ISP block is confirmed
            if (isProxyFallbackActive() || wsFailureCount >= 2) {
              clearTimeout(wsWatchdogTimer);
              stopBlockedWebSocketRetries();
            }
          }
        }
      });
    }

    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      Notification.requestPermission();
    }
  }, [myUserId, deleteRoom, updateLastActivity, onRoomDeleted]);

  // ── Join Room Realtime with High-Speed Parallel Hydration ───────────────
  const joinRoomRealtime = useCallback(async (
    id: string,
    customKey?: string,
    initialKeep24h?: boolean,
    isCreate = false
  ) => {
    const cleanId = extractRoomCode(id);
    if (!cleanId) {
      toast.error('Invalid room code');
      return;
    }

    // If user is already active in this room, prevent duplicate join execution
    if (isJoinedRef.current && roomIdRef.current === cleanId) {
      return;
    }

    setIsJoining(true);

    // 1. Resolve encryption key & URL path
    const hashKey = getRoomKeyFromHash();
    const resolvedKey = customKey || hashKey || undefined;
    const urlPath = `?room=${cleanId}${resolvedKey ? `#k=${resolvedKey}` : ''}`;

    // 2. Identify if current user is the room creator
    try {
      const creatorId = localStorage.getItem('syncpad_creator_' + cleanId);
      setIsCreator(creatorId === myDeviceId || creatorId === myUserId);
    } catch {
      setIsCreator(false);
    }

    // Check if room is locked via Biometric Passkey on this device
    if (hasRoomPasskey(cleanId) && isRoomLocked(cleanId)) {
      setIsLocked(true);
    }

    // 3. FAST PATH: Instant 0ms Room Creation (Optimistic UI Switch)
    if (isCreate) {
      setRoomId(cleanId);
      setEncryptionKey(resolvedKey);
      if (resolvedKey) setRoomKeyToHash(resolvedKey);
      setSnippets([]);
      setFiles([]);
      setKeepAlive24h(Boolean(initialKeep24h));
      window.history.replaceState({}, '', urlPath);
      setIsJoined(true);
      setIsJoining(false);

      // Background persistence & realtime setup (completely non-blocking)
      const now = Date.now();
      saveRoomOffline(cleanId, resolvedKey).catch(() => {});

      const initialStatus = initialKeep24h ? 'keep-24h' : 'active';
      const persistRoom = async (): Promise<boolean> => {
        if (isAuthRlsV3Enabled) {
          await ensureAnonymousAuth();
          for (let attempt = 0; attempt < 2; attempt++) {
            // Use INSERT (not UPSERT) so RLS does not fire the creator-only UPDATE policy before room_members exists
            const { error } = await supabase.from('rooms').insert({
              id: cleanId,
              created_at: now,
              last_activity: now,
              status: initialStatus,
            });
            if (!error || error.code === '23505') {
              const joined = await ensureRoomMembership(cleanId, error?.code === '23505' ? 'member' : 'creator');
              if (joined) return true;
            }
            if (attempt === 0) {
              await new Promise((r) => setTimeout(r, 400));
            } else {
              if (import.meta.env.DEV) console.warn('[Room Create Notice V3]', error);
              return false;
            }
          }
          return false;
        }
        for (let attempt = 0; attempt < 2; attempt++) {
          const { error } = await supabase.from('rooms').upsert({
            id: cleanId,
            created_at: now,
            last_activity: now,
            status: initialStatus,
          }, { onConflict: 'id' });
          if (!error) return true;
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 600));
          } else {
            console.warn('[Room Create Notice]', error);
          }
        }
        toast.error('Could not sync new room to cloud — check connection');
        return false;
      };
      roomCreatePromiseRef.current = persistRoom();

      setupRealtimeChannel(cleanId, Boolean(initialKeep24h));
      return;
    }

    // 4. JOIN PATH: Parallelized Dual-Tier Hydration (Cache + Cloud)
    const cachedPromise = Promise.all([
      getCachedSnippets(cleanId),
      getCachedFiles(cleanId)
    ]);

    // Offline Fast Exit
    if (!navigator.onLine) {
      const [cachedSnips, cachedFls] = await cachedPromise;
      if (!cachedSnips.length && !cachedFls.length) {
        toast.error('You are offline and room was not cached on this device.');
        setIsJoining(false);
        return;
      }
      setSnippets(cachedSnips);
      setFiles(cachedFls);
      setRoomId(cleanId);
      setEncryptionKey(resolvedKey);
      if (resolvedKey) setRoomKeyToHash(resolvedKey);
      saveRoomOffline(cleanId, resolvedKey).catch(() => {});
      setConnStatus('offline');
      setIsJoined(true);
      setIsJoining(false);
      return;
    }

    // ONLINE: Launch parallel network queries (with opt-in Anonymous Auth + RLS V3 membership)
    if (isAuthRlsV3Enabled) {
      await ensureAnonymousAuth();
      const existsV3 = await checkRoomExistsV3(cleanId);
      if (existsV3 === false) {
        toast.error(`Room "${cleanId}" not found. Check code or create a session.`);
        setIsJoining(false);
        return;
      }
      await ensureRoomMembership(cleanId, 'member');
    }

    const roomCheckPromise = supabase
      .from('rooms')
      .select('id, last_activity, status')
      .eq('id', cleanId)
      .maybeSingle();

    const snippetPromise = supabase
      .from('snippets')
      .select('*')
      .eq('room_id', cleanId)
      .order('timestamp');

    const filePromise = supabase
      .from('files')
      .select('*')
      .eq('room_id', cleanId)
      .order('timestamp');

    // Optimistic cache preview: If previously visited, render instantly in ~5ms
    cachedPromise.then(([cachedSnips, cachedFls]) => {
      if (cachedSnips.length > 0 || cachedFls.length > 0) {
        setSnippets(cachedSnips);
        setFiles(cachedFls);
        setRoomId(cleanId);
        setEncryptionKey(resolvedKey);
        if (resolvedKey) setRoomKeyToHash(resolvedKey);
        setIsJoined(true);
      }
    });

    try {
      let { data: existingRoom, error: fetchErr } = await roomCheckPromise;

      // Single quick retry on transient 5xx/proxy reset before giving up
      if (fetchErr && navigator.onLine) {
        await new Promise((r) => setTimeout(r, 350));
        const retryRes = await supabase
          .from('rooms')
          .select('id, last_activity, status')
          .eq('id', cleanId)
          .maybeSingle();
        existingRoom = retryRes.data;
        fetchErr = retryRes.error;
      }

      if (fetchErr) {
        if (import.meta.env.DEV) {
          console.warn('Room check notice:', fetchErr);
        }
        toast.error(`Unable to verify room "${cleanId}". Please retry.`);
        setIsJoined(false);
        setRoomId('');
        setSnippets([]);
        setFiles([]);
        setIsJoining(false);
        return;
      }

      if (!existingRoom) {
        toast.error(`Room "${cleanId}" not found. Check code or create a session.`);
        setIsJoined(false);
        setRoomId('');
        setSnippets([]);
        setFiles([]);
        if (window.location.search.includes('room=')) {
          window.history.replaceState({}, '', window.location.pathname);
        }
        setIsJoining(false);
        return;
      }

      const now = Date.now();
      const is24h = existingRoom.status === 'keep-24h';
      const ttlCutoff = is24h ? TWENTY_FOUR_HOURS_MS : DEFAULT_EPHEMERAL_TIMEOUT_MS;
      const isExpired = Boolean(existingRoom.last_activity && (now - existingRoom.last_activity > ttlCutoff));

      if (isExpired) {
        deleteRoom();
        toast.error(`Session "${cleanId}" has expired.`);
        setIsJoined(false);
        setRoomId('');
        setSnippets([]);
        setFiles([]);
        if (window.location.search.includes('room=')) {
          window.history.replaceState({}, '', window.location.pathname);
        }
        setIsJoining(false);
        return;
      }

      // Room validated! Switch to room view immediately!
      setKeepAlive24h(is24h);
      setRoomId(cleanId);
      setEncryptionKey(resolvedKey);
      if (resolvedKey) setRoomKeyToHash(resolvedKey);
      window.history.replaceState({}, '', urlPath);
      setIsJoined(true);
      setIsJoining(false);

      // Non-blocking background heartbeat & local caching
      supabase.from('rooms').update({ last_activity: now }).eq('id', cleanId).then(() => {}, () => {});
      saveRoomOffline(cleanId, resolvedKey).catch(() => {});

      // Await parallel data payloads (already fetched concurrently!)
      const [snippetRes, fileRes] = await Promise.all([snippetPromise, filePromise]);

      if (snippetRes.data) {
        const freshSnippets = snippetRes.data as Snippet[];
        setSnippets(freshSnippets);
        saveSnippetsOffline(cleanId, freshSnippets).catch(() => {});
      }
      if (fileRes.data) {
        const freshFiles = fileRes.data as FileData[];
        setFiles(freshFiles);
        saveFilesOffline(cleanId, freshFiles).catch(() => {});
      }

      // Flush offline drafts in background
      flushPendingOfflineSnippets(cleanId);

      // Connect Realtime Channel
      setupRealtimeChannel(cleanId, is24h);
    } catch (err) {
      if (!navigator.onLine) {
        setConnStatus('offline');
        setIsJoined(true);
      } else {
        toast.error('Network error entering session');
      }
    } finally {
      setIsJoining(false);
    }
  }, [myUserId, myDeviceId, deleteRoom, flushPendingOfflineSnippets, setupRealtimeChannel]);

  // ── Cold-Start OPFS Cleanup Sweep ───────────────────────────────────────
  useEffect(() => {
    sweepOrphanedOPFSFiles().catch(() => {});
  }, []);

  // ── URL Parameter Auto-Join, PWA Share Target & Shortcuts ───────────────
  const hasAutoJoinedRef = useRef(false);

  useEffect(() => {
    if (hasAutoJoinedRef.current) return;
    const params = new URLSearchParams(window.location.search);

    if (params.get('tab') === 'p2p') {
      setActiveTab('files');
      setInitialFileMode('p2p');
    }

    if (params.get('share-target') === 'true') {
      const parts = [params.get('title'), params.get('text'), params.get('url')]
        .map((v) => (v || '').trim())
        .filter(Boolean);
      const sharedText = parts.join('\n');
      if (sharedText) {
        setPendingShareDraft(sharedText);
        setActiveTab('text');
        toast.success('Shared content ready — create or join a room to paste it');
      }
      window.history.replaceState({}, '', window.location.pathname + window.location.hash);
    }

    const roomParam = params.get('room');
    if (roomParam) {
      const clean = extractRoomCode(roomParam);
      if (clean) {
        hasAutoJoinedRef.current = true;
        if (!userName.trim()) {
          const fallbackGuest = 'Guest-' + Math.random().toString(36).slice(2, 6).toUpperCase();
          handleUpdateUserName(fallbackGuest);
        }
        joinRoomRealtime(clean, undefined, undefined, false);
      }
    }
  }, [joinRoomRealtime, userName]);

  // ── Session Creation Handlers (Default Zero-Knowledge #k= Key) ──────────
  const handleCreateNewSession = async (keep24h = false) => {
    if (!userName.trim()) {
      handleUpdateUserName('Host-' + Math.random().toString(36).slice(2, 6).toUpperCase());
    }
    const newRoomId = generateRoomId();
    const e2eeKey = await generateRoomKey();
    setRoomKeyToHash(e2eeKey);
    try { localStorage.setItem('syncpad_creator_' + newRoomId, myDeviceId); } catch { /* ignore */ }
    setIsCreator(true);
    joinRoomRealtime(newRoomId, e2eeKey, keep24h, true);
  };

  const handleCreateCustomSession = async (customCode: string, keep24h = false) => {
    if (!userName.trim()) {
      handleUpdateUserName('Host-' + Math.random().toString(36).slice(2, 6).toUpperCase());
    }
    const e2eeKey = await generateRoomKey();
    setRoomKeyToHash(e2eeKey);
    try { localStorage.setItem('syncpad_creator_' + customCode, myDeviceId); } catch { /* ignore */ }
    setIsCreator(true);
    joinRoomRealtime(customCode, e2eeKey, keep24h, true);
  };

  const handleToggle24hRetention = async (enabled: boolean) => {
    if (!roomId) return;
    setKeepAlive24h(enabled);
    try {
      await supabase.from('rooms').update({ status: enabled ? 'keep-24h' : 'active' }).eq('id', roomId);
      toast.success(enabled ? 'Room set to 24-hour persistence' : 'Room set to ephemeral (expires when empty)');
    } catch (e) {
      console.warn('Failed to update room retention:', e);
    }
  };

  const handleLeaveRoom = async () => {
    if (desertionTimerRef.current) {
      clearTimeout(desertionTimerRef.current);
      desertionTimerRef.current = null;
    }
    if (httpFallbackCleanupRef.current) {
      httpFallbackCleanupRef.current();
      httpFallbackCleanupRef.current = null;
    }
    if (channelRef.current) {
      await supabase.removeChannel(channelRef.current);
      channelRef.current = null;
    }
    if (p2pServiceRef.current) {
      p2pServiceRef.current.resetSession();
    }
    setIsLocked(false);
    setIsCreator(false);
    setKeepAlive24h(false);
    if (roomId) {
      clearRoomOffline(roomId);
      try { localStorage.removeItem('syncpad_ydoc_' + roomId.toUpperCase()); } catch { /* ignore */ }
    }
    setIsJoined(false);
    setRoomId('');
    setEncryptionKey(undefined);
    setSnippets([]);
    setFiles([]);
    setP2pTransfers([]);
    setParticipants([]);
    setConnStatus('connecting');
    window.history.replaceState({}, '', window.location.pathname);
    toast('Left session', { icon: '👋' });
  };

  // ── Snippet Actions (With Offline-First Outbox Queuing) ──────────────────
  const handleAddSnippet = async (text: string, encrypt: boolean) => {
    if (!text.trim() || !isJoined) return;
    const raw = text.trim();
    const now = Date.now();
    const body = encrypt ? await encryptText(raw, roomId, encryptionKey) : raw;

    // 1. If currently offline or disconnected, queue locally in IndexedDB
    if (!navigator.onLine || connStatus === 'offline') {
      const offlineSnippet: Snippet = {
        id: `offline-${now}`,
        room_id: roomId,
        text: body,
        sender_id: myUserId,
        timestamp: now,
        sender_name: userName || 'Anonymous',
        sync_status: 'pending',
      };

      await savePendingSnippetOffline(offlineSnippet);
      setSnippets(prev => [...prev, offlineSnippet]);
      toast('Draft saved offline — will sync when online', { icon: '📝' });
      return;
    }

    // 2. Online flow: optimistic UI + write to Supabase
    const optimistic: Snippet = {
      id: `opt-${now}`,
      room_id: roomId,
      text: body,
      sender_id: myUserId,
      timestamp: now,
      sender_name: userName || 'Anonymous',
      sync_status: 'synced',
    };

    setSnippets(prev => [...prev, optimistic]);

    try {
      await roomCreatePromiseRef.current;
      const { data, error } = await supabase.from('snippets')
        .insert({
          room_id: roomId,
          text: body,
          sender_id: myUserId,
          timestamp: now,
          sender_name: userName || 'Anonymous'
        })
        .select().single();

      if (error) {
        throw error;
      } else if (data) {
        const verified = data as Snippet;
        setSnippets(prev => prev.map(s => s.id === optimistic.id ? verified : s));
        saveSnippetsOffline(roomId, [...snippets.filter(s => s.id !== optimistic.id), verified]);

        if (document.hidden && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          new Notification('SyncPadIO', { body: 'New snippet received', icon: '/icon.svg' });
        }
      }
    } catch (err: any) {
      // Fallback: if network unexpectedly dropped mid-request, save as pending offline
      console.warn('Network send failed, queuing offline:', err);
      const pending: Snippet = { ...optimistic, sync_status: 'pending' };
      await savePendingSnippetOffline(pending);
      setSnippets(prev => prev.map(s => s.id === optimistic.id ? pending : s));
      toast('Offline draft queued for sync', { icon: '📝' });
    }

    updateLastActivity(true);
  };

  const handleDeleteSnippet = async (id: string) => {
    setSnippets(prev => prev.filter(s => s.id !== id));
    if (navigator.onLine) {
      await supabase.from('snippets').delete().eq('id', id);
    }
    updateLastActivity(true);
  };

  // ── File Actions ────────────────────────────────────────────────────────
  const handleUploadFile = async (file: File) => {
    if (!navigator.onLine) {
      toast.error('File uploads require an active internet connection');
      return;
    }

    const uid = `${Date.now()}-${file.name}`;
    setUploads(prev => [...prev, { id: uid, name: file.name, progress: 0, done: false }]);

    await roomCreatePromiseRef.current;

    const { promise, abort } = uploadFileToRoom({
      roomId,
      file,
      uploaderName: userName,
      encryptionKey,
      onProgress: (p) => setUploads(prev => prev.map(u => u.id === uid ? { ...u, progress: p } : u))
    });

    abortMapRef.current.set(uid, abort);

    try {
      const record = await promise;
      abortMapRef.current.delete(uid);
      setUploads(prev => prev.map(u => u.id === uid ? { ...u, progress: 100, done: true } : u));
      const fd = record as unknown as FileData;
      setFiles(prev => {
        const updated = prev.find(f => f.id === fd.id) ? prev : [...prev, fd];
        saveFilesOffline(roomId, updated);
        return updated;
      });
      toast.success(`${file.name} uploaded`);
      setTimeout(() => setUploads(prev => prev.filter(u => u.id !== uid)), 2000);
    } catch (err: unknown) {
      abortMapRef.current.delete(uid);
      const msg = err instanceof Error ? err.message : 'Upload failed';
      const isCancelled = msg === 'Upload cancelled';
      if (!isCancelled) toast.error(msg);
      setUploads(prev => prev.map(u => u.id === uid ? { ...u, error: isCancelled ? undefined : msg, cancelled: isCancelled } : u));
      setTimeout(() => setUploads(prev => prev.filter(u => u.id !== uid)), isCancelled ? 500 : 4000);
    }
    updateLastActivity(true);
  };

  const handleUploadFiles = (fileList: FileList | null) => {
    if (!fileList) return;
    Array.from(fileList).forEach(handleUploadFile);
  };

  const handleCancelUpload = (uid: string) => {
    abortMapRef.current.get(uid)?.();
    abortMapRef.current.delete(uid);
  };

  const handleDeleteFile = async (id: string, url: string) => {
    setFiles(prev => {
      const updated = prev.filter(f => f.id !== id);
      saveFilesOffline(roomId, updated);
      return updated;
    });

    const path = url.split('/uploads/')[1];
    if (path && navigator.onLine) {
      try { await deleteFileFromRoom(id, path); } catch { /* ignore */ }
    }
    updateLastActivity(true);
    toast.success('File deleted');
  };

  const primaryRemotePeerId = participants.find((p) => !p.isMe)?.userId;

  const handleBroadcastLiveDoc = useCallback((signal: LiveDocSignal) => {
    const ch = channelRef.current;
    if (ch && ch.state === 'joined') {
      ch.send({ type: 'broadcast', event: 'yjs-update', payload: signal }).catch(() => {});
    } else if (roomIdRef.current && isProxyFallbackActive()) {
      sendRealtimeHttpBroadcast(roomIdRef.current, 'yjs-update', signal).catch(() => {});
    }
  }, []);

  const registerLiveDocHandler = useCallback((handler: (signal: LiveDocSignal) => void) => {
    liveDocHandlerRef.current = handler;
    return () => {
      if (liveDocHandlerRef.current === handler) {
        liveDocHandlerRef.current = null;
      }
    };
  }, []);

  const handleSendP2PFile = async (file: File) => {
    if (!p2pServiceRef.current) return;
    if (userCount <= 1 && !primaryRemotePeerId) {
      toast('Connect another peer in this room to stream directly', { icon: '⚡' });
      return;
    }
    toast(`Streaming ${file.name} directly via P2P…`, { icon: '⚡' });
    // Ensure all known remote peers have a mesh session before fan-out
    participants.filter((p) => !p.isMe).forEach((p) => p2pServiceRef.current?.prewarm(p.userId));
    await p2pServiceRef.current.sendFile(file);
    updateLastActivity(true);
  };

  const handleSendP2PFiles = async (fileList: FileList | File[]) => {
    if (!p2pServiceRef.current) return;
    if (userCount <= 1 && !primaryRemotePeerId) {
      toast('Connect another peer in this room to stream directly', { icon: '⚡' });
      return;
    }
    const files = Array.from(fileList);
    if (files.length === 0) return;
    if (files.length === 1) {
      toast(`Streaming ${files[0].name} directly via P2P…`, { icon: '⚡' });
    } else {
      toast(`Streaming ${files.length} files directly via P2P…`, { icon: '⚡' });
    }
    participants.filter((p) => !p.isMe).forEach((p) => p2pServiceRef.current?.prewarm(p.userId));
    await p2pServiceRef.current.sendFiles(files);
    updateLastActivity(true);
  };

  const handleReconnectP2P = () => {
    if (!p2pServiceRef.current) return;
    if (userCount <= 1 && !primaryRemotePeerId) {
      toast('Connect another peer in this room first', { icon: '⚡' });
      return;
    }
    toast('Establishing direct P2P tunnel…', { icon: '⚡' });
    const remotes = participants.filter((p) => !p.isMe);
    if (remotes.length > 0) {
      remotes.forEach((p) => p2pServiceRef.current?.reconnect(p.userId));
    } else {
      p2pServiceRef.current.reconnect(primaryRemotePeerId);
    }
  };

  const handleCancelP2PTransfer = (transferId: string) => {
    p2pServiceRef.current?.cancelTransfer(transferId);
    toast.error('P2P transfer cancelled');
  };

  const handleClearP2PTransfer = (transferId: string) => {
    p2pServiceRef.current?.clearTransfer(transferId);
  };

  const handleClearAllCompletedP2P = () => {
    p2pServiceRef.current?.clearAllCompletedTransfers();
  };

  // ══════════════════════════════════════════════════════════════════════════
  // RENDER VIEW
  // ══════════════════════════════════════════════════════════════════════════
  return (
    <ErrorBoundary>
      <Toaster
        position="bottom-right"
        toastOptions={{
          style: {
            background: darkMode ? '#1a1a1a' : '#ffffff',
            color: darkMode ? '#f5f5f5' : '#171717',
            border: `1px solid ${darkMode ? '#262626' : '#e5e5e5'}`
          }
        }}
      />

      {!isJoined ? (
        <HomeScreen
          userName={userName}
          onUpdateUserName={handleUpdateUserName}
          onCreateRoom={handleCreateNewSession}
          onCreateCustomRoom={handleCreateCustomSession}
          onJoinRoom={(code, customKey) => joinRoomRealtime(code, customKey, undefined, false)}
          onOpenInstallModal={() => setShowInstallModal(true)}
          isInstallable={isInstallable && !isInstalled}
          isJoining={isJoining}
        />
      ) : (
        <div className="min-h-screen flex flex-col" style={{ background: 'var(--bg)' }}>
          <RoomHeader
            roomId={roomId}
            userName={userName}
            userCount={userCount}
            participants={participants}
            connStatus={connStatus}
            darkMode={darkMode}
            hasEncryptionKey={Boolean(encryptionKey)}
            hasPasskey={hasRoomPasskey(roomId)}
            keepAlive24h={keepAlive24h}
            onToggleDarkMode={() => setDarkMode(v => !v)}
            onOpenNameModal={() => setShowNameModal(true)}
            onOpenShareModal={() => setShowShare(true)}
            onOpenBiometricModal={() => setShowBiometricModal(true)}
            onOpenLifetimeModal={() => setShowLifetimeModal(true)}
            onOpenInstallModal={() => setShowInstallModal(true)}
            isInstallable={isInstallable && !isInstalled}
            onLeaveRoom={handleLeaveRoom}
          />

          {/* Mobile Navigation Segmented Control */}
          <div className="p-2 md:hidden" style={{ borderBottom: '1px solid var(--border)' }}>
            <div className="grid grid-cols-3 p-1 rounded-xl bg-surface-2 border border-border gap-0.5">
              <button
                className={`py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center justify-center gap-1 ${
                  activeTab === 'text'
                    ? 'bg-surface text-accent shadow-sm'
                    : 'text-text-muted hover:text-text'
                }`}
                onClick={() => setActiveTab('text')}
                aria-label="View Snippets tab"
              >
                <span>✏️ Snippets</span>
                {snippets.length > 0 && (
                  <span className="text-[10px] px-1 py-0.2 rounded-full font-mono bg-accent/15 text-accent">
                    {snippets.length}
                  </span>
                )}
              </button>
              <button
                className={`py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center justify-center gap-1 ${
                  activeTab === 'doc'
                    ? 'bg-surface text-accent shadow-sm'
                    : 'text-text-muted hover:text-text'
                }`}
                onClick={() => { setActiveTab('doc'); setDesktopLeftTab('doc'); }}
                aria-label="View Live Doc tab"
              >
                <span>📝 Live Doc</span>
              </button>
              <button
                className={`py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center justify-center gap-1 ${
                  activeTab === 'files'
                    ? 'bg-surface text-accent shadow-sm'
                    : 'text-text-muted hover:text-text'
                }`}
                onClick={() => setActiveTab('files')}
                aria-label="View Files tab"
              >
                <span>📁 Files</span>
                {(files.length > 0 || p2pTransfers.length > 0) && (
                  <span className="text-[10px] px-1 py-0.2 rounded-full font-mono bg-accent/15 text-accent">
                    {files.length + p2pTransfers.filter(t => t.status === 'completed' || t.downloadUrl).length}
                  </span>
                )}
              </button>
            </div>
          </div>

          {/* Main workspace container */}
          <div className="flex-1 flex flex-col md:flex-row overflow-hidden">
            <Suspense
              fallback={
                <div className="flex-1 flex items-center justify-center p-8 text-xs" style={{ color: 'var(--text-muted)' }}>
                  Loading workspace…
                </div>
              }
            >
              <div className={`${activeTab === 'text' || activeTab === 'doc' ? 'flex' : 'hidden'} md:flex flex-col flex-1 overflow-hidden`}>
                {/* Desktop left-pane switcher: Snippets | Live Doc (CRDT) */}
                <div className="hidden md:flex items-center gap-1 px-2.5 py-2 border-b border-border" style={{ background: 'var(--surface-2)', borderRight: '1px solid var(--border)' }}>
                  <button
                    onClick={() => { setDesktopLeftTab('text'); setActiveTab('text'); }}
                    className={`px-3 py-1 rounded-lg text-xs font-medium transition-all flex items-center gap-1.5 ${
                      desktopLeftTab === 'text'
                        ? 'bg-accent/15 text-accent border border-accent/30 font-semibold'
                        : 'text-text-muted hover:text-text border border-transparent'
                    }`}
                  >
                    <span>✏️ Snippets</span>
                    <span className="text-[10px] px-1 rounded font-mono" style={{ background: 'rgba(255,255,255,0.08)' }}>
                      {snippets.length}
                    </span>
                  </button>
                  <button
                    onClick={() => { setDesktopLeftTab('doc'); setActiveTab('doc'); }}
                    className={`px-3 py-1 rounded-lg text-xs font-medium transition-all flex items-center gap-1.5 ${
                      desktopLeftTab === 'doc'
                        ? 'bg-accent/15 text-accent border border-accent/30 font-semibold'
                        : 'text-text-muted hover:text-text border border-transparent'
                    }`}
                  >
                    <span>📝 Live Doc</span>
                    <span className="text-[9px] uppercase font-bold px-1 rounded" style={{ background: 'rgba(34,197,94,0.15)', color: '#22c55e' }}>
                      CRDT
                    </span>
                  </button>
                </div>

                <div className={`${activeTab === 'doc' ? 'hidden' : 'flex'} ${desktopLeftTab === 'text' ? 'md:flex' : 'md:hidden'} flex-col flex-1 overflow-hidden`}>
                  <SnippetFeed
                    snippets={snippets}
                    myUserId={myUserId}
                    roomId={roomId}
                    encryptionKey={encryptionKey}
                    participantMap={participantMap}
                    initialDraft={pendingShareDraft}
                    onConsumeInitialDraft={() => setPendingShareDraft(undefined)}
                    onAddSnippet={handleAddSnippet}
                    onDeleteSnippet={handleDeleteSnippet}
                  />
                </div>

                <div className={`${activeTab === 'doc' ? 'flex' : 'hidden'} ${desktopLeftTab === 'doc' ? 'md:flex' : 'md:hidden'} flex-col flex-1 overflow-hidden`} style={{ borderRight: '1px solid var(--border)' }}>
                  <LiveDocPanel
                    roomId={roomId}
                    myUserId={myUserId}
                    encryptionKey={encryptionKey}
                    userCount={userCount}
                    onBroadcastSignal={handleBroadcastLiveDoc}
                    registerSignalHandler={registerLiveDocHandler}
                    onSaveAsSnippet={(content) => handleAddSnippet(content, Boolean(encryptionKey))}
                  />
                </div>
              </div>

              <div className={`${activeTab === 'files' ? 'flex' : 'hidden'} md:flex flex-col flex-1 overflow-hidden`}>
                <FileManager
                  files={files}
                  uploads={uploads}
                  p2pTransfers={p2pTransfers}
                  p2pTunnelState={p2pTunnelState}
                  onOpenShare={() => setShowShare(true)}
                  userCount={userCount}
                  roomId={roomId}
                  encryptionKey={encryptionKey}
                  currentUserName={userName}
                  initialMode={initialFileMode}
                  onUploadFiles={handleUploadFiles}
                  onSendP2PFile={handleSendP2PFile}
                  onSendP2PFiles={handleSendP2PFiles}
                  onCancelP2PTransfer={handleCancelP2PTransfer}
                  onClearP2PTransfer={handleClearP2PTransfer}
                  onClearAllCompletedP2P={handleClearAllCompletedP2P}
                  onReconnectP2P={handleReconnectP2P}
                  onCancelUpload={handleCancelUpload}
                  onDeleteFile={handleDeleteFile}
                  onPreviewFile={setPreviewFile}
                  onActivity={() => updateLastActivity(false)}
                />
              </div>
            </Suspense>
          </div>

          {/* Modals */}
          {showShare && (
            <ShareModal
              roomId={roomId}
              userCount={userCount}
              encryptionKey={encryptionKey}
              isCreator={isCreator}
              keepAlive24h={keepAlive24h}
              onToggle24h={handleToggle24hRetention}
              onClose={() => setShowShare(false)}
            />
          )}

          {showBiometricModal && (
            <BiometricModal
              roomId={roomId}
              encryptionKey={encryptionKey}
              isOpen={showBiometricModal}
              onClose={() => setShowBiometricModal(false)}
              onLockSession={() => setIsLocked(true)}
            />
          )}

          {showLifetimeModal && (
            <SessionLifetimeModal
              isOpen={showLifetimeModal}
              onClose={() => setShowLifetimeModal(false)}
              isCreator={isCreator}
              keepAlive24h={keepAlive24h}
              onToggle24h={handleToggle24hRetention}
            />
          )}

          {isLocked && (
            <LockScreen
              roomId={roomId}
              onUnlocked={() => setIsLocked(false)}
              onKeyUnwrapped={(key) => {
                setEncryptionKey(key);
                setRoomKeyToHash(key);
              }}
              onLeaveRoom={handleLeaveRoom}
            />
          )}

          {previewFile && (
            <Suspense fallback={null}>
              <PreviewModal
                file={previewFile}
                roomId={roomId}
                encryptionKey={encryptionKey}
                onClose={() => setPreviewFile(null)}
              />
            </Suspense>
          )}

          {showNameModal && (
            <div
              className="modal-backdrop"
              onClick={() => setShowNameModal(false)}
              role="dialog"
              aria-modal="true"
              aria-label="Edit display name"
            >
              <div
                className="modal-box p-6 w-full max-w-sm"
                onClick={e => e.stopPropagation()}
              >
                <h2 className="text-xl font-bold mb-2" style={{ color: 'var(--text)' }}>
                  Set Display Name
                </h2>
                <p className="text-sm mb-4" style={{ color: 'var(--text-muted)' }}>
                  Appears alongside your shared messages and files
                </p>
                <input
                  type="text"
                  className="input-dark w-full px-3 py-2 mb-3 text-sm"
                  placeholder="Your display name"
                  defaultValue={userName}
                  maxLength={30}
                  autoFocus
                  onKeyDown={e => {
                    if (e.key === 'Enter') handleSaveModalUserName((e.target as HTMLInputElement).value);
                  }}
                  id="modal-name-input"
                />
                <div className="flex gap-2">
                  <button
                    onClick={() => setShowNameModal(false)}
                    className="btn-ghost flex-1 py-1.5 text-xs"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={() => {
                      const input = document.getElementById('modal-name-input') as HTMLInputElement;
                      if (input) handleSaveModalUserName(input.value);
                    }}
                    className="btn-accent flex-1 py-1.5 text-xs font-semibold"
                  >
                    Save
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {showInstallModal && (
        <InstallModal
          isOpen={showInstallModal}
          onClose={() => setShowInstallModal(false)}
          isIOS={isIOS}
          hasNativePrompt={hasNativePrompt}
          onInstall={triggerInstall}
        />
      )}
    </ErrorBoundary>
  );
}
