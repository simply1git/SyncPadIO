/**
 * Resilient HTTP Fallback Sync & Ephemeral WebRTC Signaling Mailbox
 * Activated automatically ONLY when Supabase WebSockets (wss://) are blocked or offline,
 * or when a remote peer advertises `httpFallback: true`.
 *
 * Uses existing `uploads` storage RLS (SELECT / INSERT / DELETE) + proxied REST API
 * so rooms stay live, synced, and P2P-connectable even behind strict ISP/firewall blocks.
 */
import {
  supabase,
  supabaseAnonKey,
  getEffectiveSupabaseHttpBase,
  fetchWithSupabaseFallback,
  rewriteSupabaseUrlToProxy,
  isProxyFallbackActive,
} from '../supabaseClient';
import { WebRTCSignalPayload } from '../types';
import { RawParticipant } from './helpers';

const SIGNAL_TTL_MS = 90_000;
const BEACON_TTL_MS = 30_000;

export async function sendRealtimeHttpBroadcast(
  roomId: string,
  event: string,
  payload: unknown
): Promise<boolean> {
  try {
    const endpoint = `${getEffectiveSupabaseHttpBase()}/realtime/v1/api/broadcast`;
    const res = await fetchWithSupabaseFallback(endpoint, {
      method: 'POST',
      headers: {
        apikey: supabaseAnonKey,
        Authorization: `Bearer ${supabaseAnonKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messages: [
          {
            topic: `room:${roomId}`,
            event,
            payload,
            private: false,
          },
        ],
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function publishPresenceBeacon(
  roomId: string,
  userId: string,
  userName: string,
  joinedAt: number,
  previousBeaconPath?: string | null
): Promise<string | null> {
  if (!roomId || !userId) return null;
  const now = Date.now();
  const safeId = userId.replace(/[^a-zA-Z0-9_-]/g, '');
  const path = `_sig/${roomId}/p--${safeId}--${now}.json`;
  const body = JSON.stringify({ userId, userName: userName || 'Anonymous', joined: joinedAt, ts: now });

  try {
    const blob = new Blob([body], { type: 'application/json' });
    const { error } = await supabase.storage.from('uploads').upload(path, blob, {
      contentType: 'application/json',
      upsert: false,
    });
    if (error) return null;

    if (previousBeaconPath && previousBeaconPath !== path) {
      supabase.storage.from('uploads').remove([previousBeaconPath]).catch(() => {});
    }
    return path;
  } catch {
    return null;
  }
}

export async function publishSignalMailbox(
  roomId: string,
  signal: WebRTCSignalPayload
): Promise<void> {
  if (!roomId || !signal.fromUserId) return;
  const targetTag = signal.toUserId ? signal.toUserId.replace(/[^a-zA-Z0-9_-]/g, '') : 'ALL';
  const safeFrom = signal.fromUserId.replace(/[^a-zA-Z0-9_-]/g, '');
  const rand = Math.random().toString(36).slice(2, 6);
  const path = `_sig/${roomId}/m--${targetTag}--${safeFrom}--${Date.now()}--${rand}.json`;

  try {
    const blob = new Blob([JSON.stringify(signal)], { type: 'application/json' });
    await supabase.storage.from('uploads').upload(path, blob, {
      contentType: 'application/json',
      upsert: false,
    });
  } catch {
    // Non-fatal
  }
}

export async function pollFallbackMailbox(
  roomId: string,
  myUserId: string,
  seenPaths: Set<string>
): Promise<{
  signals: WebRTCSignalPayload[];
  peers: RawParticipant[];
}> {
  const signals: WebRTCSignalPayload[] = [];
  const latestBeacons = new Map<string, RawParticipant>();

  try {
    const folder = `_sig/${roomId}`;
    const { data: items, error } = await supabase.storage.from('uploads').list(folder, {
      limit: 60,
      sortBy: { column: 'name', order: 'asc' },
    });

    if (error || !items || items.length === 0) {
      return { signals, peers: [] };
    }

    const now = Date.now();
    const expiredPaths: string[] = [];
    const beaconsToFetch: string[] = [];
    const signalsToFetch: { path: string; isDirectedToMe: boolean }[] = [];

    // Keep only the newest beacon per userId
    const newestBeaconByUser = new Map<string, { path: string; ts: number }>();

    for (const item of items) {
      const name = item.name;
      if (!name || !name.endsWith('.json')) continue;
      const fullPath = `${folder}/${name}`;

      if (name.startsWith('p--')) {
        // Format: p--<userId>--<ts>.json
        const parts = name.slice(0, -5).split('--');
        if (parts.length < 3) continue;
        const beaconUserId = parts[1];
        const ts = Number(parts[2]);
        if (now - ts > BEACON_TTL_MS) {
          expiredPaths.push(fullPath);
          continue;
        }
        const existing = newestBeaconByUser.get(beaconUserId);
        if (!existing || ts > existing.ts) {
          if (existing) expiredPaths.push(existing.path);
          newestBeaconByUser.set(beaconUserId, { path: fullPath, ts });
        } else {
          expiredPaths.push(fullPath);
        }
      } else if (name.startsWith('m--')) {
        // Format: m--<targetTag>--<fromUserId>--<ts>--<rand>.json
        const parts = name.slice(0, -5).split('--');
        if (parts.length < 5) continue;
        const targetTag = parts[1];
        const fromUser = parts[2];
        const ts = Number(parts[3]);

        if (now - ts > SIGNAL_TTL_MS) {
          expiredPaths.push(fullPath);
          continue;
        }
        if (fromUser === myUserId) continue;
        if (targetTag !== 'ALL' && targetTag !== myUserId) continue;
        if (seenPaths.has(fullPath)) continue;

        seenPaths.add(fullPath);
        signalsToFetch.push({
          path: fullPath,
          isDirectedToMe: targetTag === myUserId,
        });
      }
    }

    newestBeaconByUser.forEach((info, uid) => {
      if (uid !== myUserId) {
        beaconsToFetch.push(info.path);
      }
    });

    // Fetch remote peer beacons
    await Promise.all(
      beaconsToFetch.map(async (path) => {
        try {
          const { data } = supabase.storage.from('uploads').getPublicUrl(path);
          const url = isProxyFallbackActive()
            ? rewriteSupabaseUrlToProxy(data.publicUrl)
            : data.publicUrl;
          const res = await fetchWithSupabaseFallback(url);
          if (!res.ok) return;
          const json = (await res.json()) as { userId?: string; userName?: string; joined?: number };
          if (json.userId) {
            latestBeacons.set(json.userId, {
              userId: json.userId,
              userName: json.userName || 'Anonymous',
              joined: json.joined || Date.now(),
            });
          }
        } catch {
          // Ignore single fetch failure
        }
      })
    );

    // Fetch unseen signaling payloads
    const consumedDirectedPaths: string[] = [];
    await Promise.all(
      signalsToFetch.map(async ({ path, isDirectedToMe }) => {
        try {
          const { data } = supabase.storage.from('uploads').getPublicUrl(path);
          const url = isProxyFallbackActive()
            ? rewriteSupabaseUrlToProxy(data.publicUrl)
            : data.publicUrl;
          const res = await fetchWithSupabaseFallback(url);
          if (!res.ok) return;
          const sig = (await res.json()) as WebRTCSignalPayload;
          if (sig && sig.type) {
            signals.push(sig);
          }
          if (isDirectedToMe) {
            consumedDirectedPaths.push(path);
          }
        } catch {
          // Ignore single signal fetch failure
        }
      })
    );

    // Clean up expired or consumed mailbox files in background
    const toRemove = [...expiredPaths, ...consumedDirectedPaths];
    if (toRemove.length > 0) {
      supabase.storage.from('uploads').remove(toRemove).catch(() => {});
    }
  } catch {
    // Non-fatal
  }

  return {
    signals,
    peers: Array.from(latestBeacons.values()),
  };
}

export async function cleanupRoomSignals(roomId: string): Promise<void> {
  if (!roomId) return;
  try {
    const folder = `_sig/${roomId}`;
    const { data } = await supabase.storage.from('uploads').list(folder, { limit: 100 });
    if (data && data.length > 0) {
      await supabase.storage
        .from('uploads')
        .remove(data.map((item) => `${folder}/${item.name}`));
    }
  } catch {
    // Ignored
  }
}
