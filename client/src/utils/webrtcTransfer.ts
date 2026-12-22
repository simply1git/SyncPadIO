import { P2PTransfer, WebRTCSignalPayload, P2PTunnelState } from '../types';
import { createP2PStreamWriter, P2PStreamWriter, cleanupOPFSFile } from './opfsStorage';
import { playSuccessChime, triggerHapticSuccess, wakeLock } from './feedback';

// ── WebRTC & SCTP Constants (RFC 8831 / RFC 8832 Gold Standards) ─────────────
export const CHUNK_SIZE = 64 * 1024; // 64 KiB baseline safe SCTP chunk
export const MAX_CHUNK_SIZE = 256 * 1024; // 256 KiB negotiated max SCTP chunk
const BUFFERED_LOW_THRESHOLD = 128 * 1024; // 128 KiB baseline low-water mark
const MAX_BUFFERED_AMOUNT = 384 * 1024; // 384 KiB baseline high-water mark
const MAX_AUTO_HASH_BYTES = 50 * 1024 * 1024; // Cap automatic SHA-256 verification at 50 MiB to keep mobile RAM flat
const CONNECTION_TIMEOUT_MS = 25000; // 25 seconds watchdog for STUN/TURN mobile links
const OFFER_RETRY_DELAYS_MS = [3500, 9000]; // Recover missed broadcast offers automatically
const PING_INTERVAL_MS = 4000; // 4 second latency heartbeat

const SAS_EMOJI_ALPHABET = [
  '🔐', '🚀', '⚡', '🌊', '🔥', '🌈', '⭐', '🌙',
  '🍀', '🎯', '🎨', '🎵', '💎', '🦊', '🐼', '🦋',
  '🐬', '🦅', '🐺', '🦁', '🐙', '🐢', '🐝', '🦉',
  '🌵', '🌻', '🍁', '🍉', '🍋', '🍒', '🥑', '🌶️',
  '🧩', '🧭', '⚓', '🛸', '🛰️', '📡', '🔮', '🎈',
  '🏔️', '🌋', '🏝️', '🌲', '❄️', '☀️', '🌪️', '☄️',
  '🛡️', '🗝️', '🧲', '⚙️', '🔭', '🧪', '🎸', '🏆',
  '🚲', '⛵', '🚂', '✈️', '🎲', '🪁', '🧸', '🪐',
];

export function computeNegotiatedChunkSize(maxMessageSize?: number): number {
  if (!maxMessageSize || !Number.isFinite(maxMessageSize) || maxMessageSize <= 0) {
    return CHUNK_SIZE;
  }
  if (maxMessageSize >= MAX_CHUNK_SIZE) return MAX_CHUNK_SIZE;
  if (maxMessageSize >= 128 * 1024) return 128 * 1024;
  return CHUNK_SIZE;
}

function extractDtlsFingerprints(sdp?: string): string[] {
  if (!sdp) return [];
  return sdp
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.toLowerCase().startsWith('a=fingerprint:'))
    .map((line) => line.toLowerCase());
}

/**
 * Computes a deterministic 4-emoji Short Authentication String (SAS) from both
 * peers' DTLS SDP fingerprints so either side can verify no signaling MITM occurred.
 */
export async function computeSasEmojis(localSdp?: string, remoteSdp?: string): Promise<string | undefined> {
  if (typeof crypto === 'undefined' || !crypto.subtle?.digest) return undefined;
  const combined = [...extractDtlsFingerprints(localSdp), ...extractDtlsFingerprints(remoteSdp)]
    .sort()
    .join('|');
  if (!combined) return undefined;
  try {
    const hash = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(combined))
    );
    return [0, 1, 2, 3].map((i) => SAS_EMOJI_ALPHABET[hash[i] & 0x3f]).join(' ');
  } catch {
    return undefined;
  }
}

async function computeBlobSha256(blob: Blob): Promise<string | undefined> {
  if (typeof crypto === 'undefined' || !crypto.subtle?.digest || blob.size > MAX_AUTO_HASH_BYTES) {
    return undefined;
  }
  try {
    const buf = await blob.arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
    return Array.from(digest)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return undefined;
  }
}

function buildDefaultRtcConfig(): RTCConfiguration {
  const iceServers: RTCIceServer[] = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.relay.metered.ca:80' },
  ];

  // Optional user-supplied TURN server via Vite env (zero external coupling when unset)
  const turnUrl = typeof import.meta !== 'undefined' ? import.meta.env?.VITE_TURN_URL : undefined;
  const turnUser = typeof import.meta !== 'undefined' ? import.meta.env?.VITE_TURN_USERNAME : undefined;
  const turnPass = typeof import.meta !== 'undefined' ? import.meta.env?.VITE_TURN_CREDENTIAL : undefined;
  if (turnUrl && turnUser && turnPass) {
    iceServers.push({
      urls: turnUrl,
      username: turnUser,
      credential: turnPass,
    });
  }

  return {
    iceServers,
    iceCandidatePoolSize: 10,
  };
}

export const DEFAULT_RTC_CONFIG: RTCConfiguration = buildDefaultRtcConfig();

interface QueuedSendItem {
  transferId: string;
  file: File;
  targetUserId?: string;
}

interface IncomingMeta {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  senderName?: string;
  senderId?: string;
  timestamp?: number;
}

export class WebRTCTransferService {
  private myUserId: string;
  private senderName = 'You';
  private signalSender: ((signal: WebRTCSignalPayload) => void) | null = null;

  // Dedicated Dual-Channel Topology (Zero-latency persistent pipe)
  private persistentPC: RTCPeerConnection | null = null;
  private controlDC: RTCDataChannel | null = null; // Label: 'sp_ctrl' (JSON)
  private streamDC: RTCDataChannel | null = null; // Label: 'sp_data' (Raw Binary)

  // Perfect Negotiation State
  private isMakingOffer = false;
  private ignoreIncomingOffer = false;
  private activeRemotePeerId: string | undefined = undefined;
  private activeOfferTransferId: string | undefined = undefined;
  private offerRetryTimers: ReturnType<typeof setTimeout>[] = [];

  // Tunnel state and observability
  private tunnelState: P2PTunnelState = {
    status: 'disconnected',
    latencyMs: null,
  };
  private tunnelListeners: Set<(state: P2PTunnelState) => void> = new Set();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  // Active transfers and OPFS streaming disk writer
  private transfers: Map<string, P2PTransfer> = new Map();
  private activeIncomingTransferId: string | null = null;
  private activeIncomingMeta: IncomingMeta | null = null;
  private activeIncomingWriter: P2PStreamWriter | null = null;
  private incomingWriteChain: Promise<void> = Promise.resolve();
  private activeIncomingBytes = 0;
  private activeIncomingLastTime = 0;
  private activeIncomingBytesSinceLast = 0;

  private listeners: Set<(transfers: P2PTransfer[]) => void> = new Set();
  private abortedTransfers: Set<string> = new Set();
  private pendingCandidates: Map<string, RTCIceCandidateInit[]> = new Map();
  private connectionTimeouts: Map<string, ReturnType<typeof setTimeout>> = new Map();

  // Send queue
  private sendQueue: QueuedSendItem[] = [];
  private activeSenderTransferId: string | null = null;
  private isConnectingPipe = false;
  private activeResumeOffsets: Map<string, number> = new Map();
  private sentFilesByTransferId: Map<string, File> = new Map();

  constructor(myUserId: string) {
    this.myUserId = myUserId;
  }

  public setSenderName(name: string): void {
    if (name && name.trim()) {
      this.senderName = name.trim();
    }
  }

  public setSignalSender(sender: (signal: WebRTCSignalPayload) => void): void {
    this.signalSender = sender;
  }

  // ── Tunnel State & Ping Heartbeat ──────────────────────────────────────────
  public getTunnelState(): P2PTunnelState {
    return { ...this.tunnelState };
  }

  public subscribeTunnel(listener: (state: P2PTunnelState) => void): () => void {
    this.tunnelListeners.add(listener);
    listener(this.getTunnelState());
    return () => {
      this.tunnelListeners.delete(listener);
    };
  }

  private updateTunnelState(updates: Partial<P2PTunnelState>): void {
    this.tunnelState = { ...this.tunnelState, ...updates };
    const state = this.getTunnelState();
    this.tunnelListeners.forEach((fn) => fn(state));
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.controlDC && this.controlDC.readyState === 'open') {
        try {
          this.controlDC.send(JSON.stringify({ type: 'ping', t: Date.now() }));
        } catch {
          // Ignored
        }
      }
    }, PING_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private isPolitePeer(remotePeerId?: string): boolean {
    if (!remotePeerId) return true;
    return this.myUserId > remotePeerId;
  }

  // ── Pre-Warming & Explicit Reconnect ───────────────────────────────────────
  /**
   * Pre-warms the WebRTC direct tunnel when peers enter a room.
   * Uses deterministic initiator resolution to avoid glare collisions.
   */
  public prewarm(targetUserId?: string): void {
    if (
      this.persistentPC &&
      this.persistentPC.connectionState === 'connected' &&
      this.controlDC?.readyState === 'open' &&
      this.streamDC?.readyState === 'open' &&
      (!targetUserId || this.activeRemotePeerId === targetUserId)
    ) {
      return;
    }
    if (this.isConnectingPipe) return;

    // Deterministic Initiator Rule: lexicographically lower userId initiates prewarm offer
    if (targetUserId && this.myUserId > targetUserId) {
      return;
    }

    const dummyTransferId = 'prewarm_' + Date.now();
    this.isConnectingPipe = true;
    this.activeRemotePeerId = targetUserId;
    this.updateTunnelState({ status: 'connecting', remotePeerId: targetUserId });
    this.establishDualChannelPipe(dummyTransferId, targetUserId);
  }

  /**
   * Manually forces a fresh P2P handshake (e.g. after switching WiFi/mobile networks).
   */
  public reconnect(targetUserId?: string): void {
    this.clearAllConnectionTimeouts();
    this.clearOfferRetries();
    this.isConnectingPipe = false;
    this.isMakingOffer = false;
    this.closeActivePipe();

    const transferId = 'prewarm_' + Date.now();
    this.isConnectingPipe = true;
    this.activeRemotePeerId = targetUserId;
    this.updateTunnelState({ status: 'connecting', remotePeerId: targetUserId, latencyMs: null });
    this.establishDualChannelPipe(transferId, targetUserId);
  }

  // ── Transfers Subscription ────────────────────────────────────────────────
  public subscribe(listener: (transfers: P2PTransfer[]) => void): () => void {
    this.listeners.add(listener);
    listener(this.getAllTransfers());
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getAllTransfers(): P2PTransfer[] {
    return Array.from(this.transfers.values());
  }

  private notify(): void {
    const list = this.getAllTransfers();
    this.listeners.forEach((fn) => fn(list));
  }

  private updateTransfer(id: string, updates: Partial<P2PTransfer>): void {
    const existing = this.transfers.get(id);
    if (!existing) return;
    // Guard against completing transfers being overwritten by channel drops
    if (existing.status === 'completed' && (updates.status === 'failed' || updates.status === 'cancelled')) {
      return;
    }
    this.transfers.set(id, { ...existing, ...updates });
    this.notify();
  }

  private clearConnectionTimeout(key: string): void {
    const t = this.connectionTimeouts.get(key);
    if (t) {
      clearTimeout(t);
      this.connectionTimeouts.delete(key);
    }
  }

  private clearAllConnectionTimeouts(): void {
    this.connectionTimeouts.forEach((t) => clearTimeout(t));
    this.connectionTimeouts.clear();
  }

  private clearOfferRetries(): void {
    this.offerRetryTimers.forEach((t) => clearTimeout(t));
    this.offerRetryTimers = [];
  }

  private closeActivePipe(): void {
    this.clearOfferRetries();
    this.stopHeartbeat();
    this.activeOfferTransferId = undefined;

    if (this.controlDC) {
      try {
        this.controlDC.onopen = null;
        this.controlDC.onmessage = null;
        this.controlDC.onclose = null;
        this.controlDC.close();
      } catch {
        // Ignored
      }
      this.controlDC = null;
    }
    if (this.streamDC) {
      try {
        this.streamDC.onopen = null;
        this.streamDC.onmessage = null;
        this.streamDC.onclose = null;
        this.streamDC.close();
      } catch {
        // Ignored
      }
      this.streamDC = null;
    }
    if (this.persistentPC) {
      try {
        this.persistentPC.onicecandidate = null;
        this.persistentPC.onconnectionstatechange = null;
        this.persistentPC.oniceconnectionstatechange = null;
        this.persistentPC.ondatachannel = null;
        this.persistentPC.close();
      } catch {
        // Ignored
      }
      this.persistentPC = null;
    }
  }

  private async flushPendingCandidates(transferId: string, pc: RTCPeerConnection, fromUserId?: string): Promise<void> {
    const keysToCheck = [transferId];
    if (fromUserId) {
      keysToCheck.push(`peer_${fromUserId}`);
    }

    for (const key of keysToCheck) {
      const buffered = this.pendingCandidates.get(key);
      if (buffered && buffered.length > 0) {
        for (const cand of buffered) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(cand));
          } catch (e) {
            if (!this.ignoreIncomingOffer) {
              console.warn('[WebRTC Candidate Notice]', e);
            }
          }
        }
        this.pendingCandidates.delete(key);
      }
    }
  }

  // ── Sending Public API ────────────────────────────────────────────────────
  public async sendFile(file: File, targetUserId?: string): Promise<string> {
    const transferId = 'p2p_' + Math.random().toString(36).substring(2, 9) + '_' + Date.now();

    const initialTransfer: P2PTransfer = {
      id: transferId,
      fileName: file.name,
      fileSize: file.size,
      fileType: file.type || 'application/octet-stream',
      transferredBytes: 0,
      progress: 0,
      speed: 0,
      status: 'queued',
      direction: 'send',
      senderName: this.senderName,
      senderId: this.myUserId,
      timestamp: Date.now(),
    };

    this.transfers.set(transferId, initialTransfer);
    this.notify();

    this.sendQueue.push({ transferId, file, targetUserId });
    this.processNextInSendQueue();

    return transferId;
  }

  public async sendFiles(files: File[] | FileList, targetUserId?: string): Promise<string[]> {
    const list = Array.from(files);
    const ids: string[] = [];
    for (const file of list) {
      const id = await this.sendFile(file, targetUserId);
      ids.push(id);
    }
    return ids;
  }

  private async processNextInSendQueue(): Promise<void> {
    if (this.activeSenderTransferId) return; // Currently streaming
    if (this.sendQueue.length === 0) return;

    const nextItem = this.sendQueue[0];
    if (!nextItem) return;

    if (this.abortedTransfers.has(nextItem.transferId)) {
      this.sendQueue.shift();
      this.processNextInSendQueue();
      return;
    }

    // If Dual-Channels are already open, stream INSTANTLY (0 ms delay)
    if (
      this.controlDC &&
      this.controlDC.readyState === 'open' &&
      this.streamDC &&
      this.streamDC.readyState === 'open'
    ) {
      this.sendQueue.shift();
      this.activeSenderTransferId = nextItem.transferId;
      this.updateTransfer(nextItem.transferId, { status: 'transferring' });
      await this.streamFileOverDualChannel(nextItem.transferId, nextItem.file);
      return;
    }

    // Otherwise establish dual-channel pipe if not connecting
    if (!this.isConnectingPipe) {
      this.isConnectingPipe = true;
      const targetPeer = nextItem.targetUserId || this.activeRemotePeerId;
      this.activeRemotePeerId = targetPeer;
      this.updateTransfer(nextItem.transferId, { status: 'connecting' });
      this.updateTunnelState({ status: 'connecting', remotePeerId: targetPeer });
      await this.establishDualChannelPipe(nextItem.transferId, targetPeer);
    }
  }

  // ── Dual-Channel Connection Establishment ─────────────────────────────────
  private async establishDualChannelPipe(transferId: string, targetUserId?: string): Promise<void> {
    if (typeof window === 'undefined' || !('RTCPeerConnection' in window)) {
      this.updateTransfer(transferId, {
        status: 'failed',
        error: 'WebRTC is not supported in this browser environment',
      });
      this.isConnectingPipe = false;
      this.updateTunnelState({ status: 'disconnected' });
      this.sendQueue.shift();
      this.processNextInSendQueue();
      return;
    }

    this.clearAllConnectionTimeouts();
    this.clearOfferRetries();
    this.activeOfferTransferId = transferId;

    const timeout = setTimeout(() => {
      if (this.isConnectingPipe && this.activeOfferTransferId === transferId) {
        this.clearAllConnectionTimeouts();
        this.clearOfferRetries();
        this.isConnectingPipe = false;
        this.isMakingOffer = false;
        this.closeActivePipe();
        this.updateTunnelState({ status: 'disconnected', latencyMs: null });

        console.warn('[WebRTC Tunnel] Peer connection handshake timed out');
        if (!transferId.startsWith('prewarm_')) {
          this.updateTransfer(transferId, {
            status: 'failed',
            error: 'Connection timed out. Tap Retry or ensure peer has this room open.',
          });
          if (this.sendQueue[0]?.transferId === transferId) {
            this.sendQueue.shift();
          }
        }
        // Kick sendQueue regardless of whether prewarm or real transfer timed out
        this.processNextInSendQueue();
      }
    }, CONNECTION_TIMEOUT_MS);
    this.connectionTimeouts.set(transferId, timeout);

    try {
      this.isMakingOffer = true;
      const pc = new RTCPeerConnection(DEFAULT_RTC_CONFIG);
      this.persistentPC = pc;

      pc.onicecandidate = (event) => {
        if (event.candidate && this.signalSender && this.persistentPC === pc) {
          this.signalSender({
            type: 'candidate',
            transferId,
            fromUserId: this.myUserId,
            toUserId: targetUserId,
            candidate: event.candidate.toJSON(),
          });
        }
      };

      pc.onconnectionstatechange = () => {
        if (this.persistentPC !== pc) return;
        if (pc.connectionState === 'connected') {
          this.isConnectingPipe = false;
          this.clearAllConnectionTimeouts();
          this.clearOfferRetries();
          const negotiatedChunk = computeNegotiatedChunkSize(pc.sctp?.maxMessageSize);
          this.updateTunnelState({
            status: 'connected',
            remotePeerId: targetUserId,
            chunkSize: negotiatedChunk,
          });
          computeSasEmojis(pc.localDescription?.sdp, pc.remoteDescription?.sdp).then((sasEmojis) => {
            if (sasEmojis && this.persistentPC === pc) {
              this.updateTunnelState({ sasEmojis });
            }
          });
        } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          const wasConnecting = this.isConnectingPipe;
          this.isConnectingPipe = false;
          this.clearAllConnectionTimeouts();
          this.clearOfferRetries();
          this.updateTunnelState({ status: 'disconnected', latencyMs: null });
          this.stopHeartbeat();
          if (wasConnecting && !transferId.startsWith('prewarm_')) {
            this.updateTransfer(transferId, {
              status: 'failed',
              error: 'NAT traversal failed. Ensure peers are reachable.',
            });
            if (this.sendQueue[0]?.transferId === transferId) {
              this.sendQueue.shift();
            }
          }
          this.processNextInSendQueue();
        } else if (pc.connectionState === 'disconnected') {
          this.updateTunnelState({ status: 'disconnected', latencyMs: null });
          this.stopHeartbeat();
        }
      };

      // 1. Channel A: Control & Metadata
      const ctrlDC = pc.createDataChannel('sp_ctrl', { ordered: true });
      this.controlDC = ctrlDC;
      this.wireControlChannel(ctrlDC, transferId);

      // 2. Channel B: Dedicated Raw Binary Stream
      const streamDC = pc.createDataChannel('sp_data', { ordered: true });
      streamDC.binaryType = 'arraybuffer';
      streamDC.bufferedAmountLowThreshold = BUFFERED_LOW_THRESHOLD;
      this.streamDC = streamDC;
      this.wireStreamChannel(streamDC, transferId);

      const offer = await pc.createOffer();
      // Abort if glare/cleanup happened mid-await
      if (this.persistentPC !== pc) return;
      await pc.setLocalDescription(offer);

      const sendOfferBroadcast = () => {
        if (!this.signalSender || this.persistentPC !== pc) return;
        const currentSdp = pc.localDescription || offer;
        this.signalSender({
          type: 'offer',
          transferId,
          fromUserId: this.myUserId,
          toUserId: targetUserId,
          sdp: { type: currentSdp.type, sdp: currentSdp.sdp },
          fileMeta: {
            id: transferId,
            name: this.sendQueue[0]?.file.name || 'stream',
            size: this.sendQueue[0]?.file.size || 0,
            type: this.sendQueue[0]?.file.type || 'application/octet-stream',
            totalChunks: 0,
          },
        });
      };

      sendOfferBroadcast();

      // Auto-retry offer with gathered ICE candidates baked into SDP if answer hasn't arrived
      for (const delayMs of OFFER_RETRY_DELAYS_MS) {
        const retryTimer = setTimeout(() => {
          if (this.persistentPC === pc && pc.signalingState === 'have-local-offer') {
            sendOfferBroadcast();
          }
        }, delayMs);
        this.offerRetryTimers.push(retryTimer);
      }
    } catch (err) {
      this.clearAllConnectionTimeouts();
      this.clearOfferRetries();
      this.isConnectingPipe = false;
      this.closeActivePipe();
      this.updateTunnelState({ status: 'disconnected' });
      if (!transferId.startsWith('prewarm_')) {
        const msg = err instanceof Error ? err.message : 'WebRTC initialization failed';
        this.updateTransfer(transferId, { status: 'failed', error: msg });
        if (this.sendQueue[0]?.transferId === transferId) {
          this.sendQueue.shift();
        }
      }
      this.processNextInSendQueue();
    } finally {
      this.isMakingOffer = false;
    }
  }

  // ── Channel Event Handlers ────────────────────────────────────────────────
  private wireControlChannel(dc: RTCDataChannel, transferId: string): void {
    dc.onopen = () => {
      if (this.controlDC !== dc) return;
      this.clearConnectionTimeout(transferId);
      this.clearOfferRetries();
      this.updateTunnelState({ status: 'connected', remotePeerId: this.activeRemotePeerId });
      this.startHeartbeat();

      // If stream channel is also ready, release connecting lock & start queued transfers
      if (this.streamDC && this.streamDC.readyState === 'open') {
        this.clearAllConnectionTimeouts();
        this.isConnectingPipe = false;
        this.processNextInSendQueue();
      }
    };

    dc.onmessage = (event) => {
      if (typeof event.data === 'string') {
        this.handleIncomingControlMessage(event.data);
      }
    };

    dc.onclose = () => {
      if (this.controlDC === dc) {
        this.controlDC = null;
        this.isConnectingPipe = false;
        this.updateTunnelState({ status: 'disconnected', latencyMs: null });
        this.stopHeartbeat();
      }
    };
  }

  private wireStreamChannel(dc: RTCDataChannel, transferId: string): void {
    dc.onopen = () => {
      if (this.streamDC !== dc) return;
      this.clearConnectionTimeout(transferId);
      this.clearOfferRetries();

      if (this.controlDC && this.controlDC.readyState === 'open') {
        this.clearAllConnectionTimeouts();
        this.isConnectingPipe = false;
        this.updateTunnelState({ status: 'connected', remotePeerId: this.activeRemotePeerId });
        this.processNextInSendQueue();
      }
    };

    dc.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        this.handleIncomingBinaryChunk(event.data);
      }
    };

    dc.onclose = () => {
      if (this.streamDC === dc) {
        this.streamDC = null;
      }
    };
  }

  // ── Signaling Handler (Perfect Negotiation + Fallback Discovery) ──────────
  public async handleSignal(signal: WebRTCSignalPayload): Promise<void> {
    if (signal.fromUserId === this.myUserId) return;
    if (signal.toUserId && signal.toUserId !== this.myUserId) return;

    const { type, transferId, sdp, candidate } = signal;

    if (type === 'peer-ready') {
      const isAlreadyConnectedToPeer =
        this.persistentPC?.connectionState === 'connected' &&
        this.controlDC?.readyState === 'open' &&
        this.streamDC?.readyState === 'open' &&
        this.activeRemotePeerId === signal.fromUserId;

      if (this.myUserId < signal.fromUserId) {
        if (!isAlreadyConnectedToPeer && !this.isConnectingPipe) {
          this.prewarm(signal.fromUserId);
        }
      } else if (!isAlreadyConnectedToPeer && this.signalSender) {
        // Polite/higher-ID peer acknowledges presence so lower-ID peer knows broadcast channel is subscribed
        this.signalSender({
          type: 'peer-ack',
          fromUserId: this.myUserId,
          toUserId: signal.fromUserId,
          userName: this.senderName,
        });
      }
      return;
    }

    if (type === 'peer-ack') {
      if (this.myUserId < signal.fromUserId && this.tunnelState.status !== 'connected' && !this.isConnectingPipe) {
        this.prewarm(signal.fromUserId);
      }
      return;
    }

    if (type === 'cancel' && transferId) {
      this.cancelTransfer(transferId, false);
      return;
    }

    if (type === 'offer' && sdp) {
      await this.handleIncomingOffer(signal);
      return;
    }

    if (type === 'answer' && sdp) {
      const pc = this.persistentPC;
      if (pc && pc.signalingState === 'have-local-offer') {
        try {
          await pc.setRemoteDescription(new RTCSessionDescription(sdp));
          this.clearOfferRetries();
          await this.flushPendingCandidates(transferId || this.activeOfferTransferId || '', pc, signal.fromUserId);
        } catch (err) {
          console.warn('[WebRTC Answer Notice]', err);
        }
      }
      return;
    }

    if (type === 'candidate' && candidate) {
      if (this.ignoreIncomingOffer) return;
      const pc = this.persistentPC;
      if (pc && pc.remoteDescription) {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch (e) {
          console.warn('[WebRTC Candidate Notice]', e);
        }
      } else {
        const bufferKey = transferId || `peer_${signal.fromUserId}`;
        const list = this.pendingCandidates.get(bufferKey) || [];
        list.push(candidate);
        this.pendingCandidates.set(bufferKey, list);
      }
    }
  }

  private async handleIncomingOffer(signal: WebRTCSignalPayload): Promise<void> {
    const transferId = signal.transferId || 'conn_' + Date.now();
    const { sdp, fromUserId } = signal;
    if (!sdp) return;

    // Duplicate retry guard: if we already answered this exact active offer transferId cleanly, skip tearing down live/connecting pipe unless failed
    if (
      this.activeOfferTransferId === transferId &&
      this.activeRemotePeerId === fromUserId &&
      this.persistentPC &&
      (this.persistentPC.connectionState === 'connected' || this.persistentPC.connectionState === 'connecting')
    ) {
      return;
    }

    const existingPC = this.persistentPC;
    const offerCollision =
      this.isMakingOffer ||
      Boolean(
        existingPC &&
          existingPC.signalingState === 'have-local-offer' &&
          existingPC.connectionState !== 'failed' &&
          existingPC.connectionState !== 'closed'
      );

    const polite = this.isPolitePeer(fromUserId);
    this.ignoreIncomingOffer = !polite && offerCollision;

    if (this.ignoreIncomingOffer) {
      // Impolite peer retains its active offer; polite remote peer yields cleanly
      return;
    }

    // Clear all competing timers cleanly before accepting the incoming offer
    this.clearAllConnectionTimeouts();
    this.clearOfferRetries();
    this.isConnectingPipe = false;
    this.isMakingOffer = false;
    this.closeActivePipe();

    this.activeRemotePeerId = fromUserId;
    this.activeOfferTransferId = transferId;
    this.updateTunnelState({ status: 'connecting', remotePeerId: fromUserId });

    const responderTimeout = setTimeout(() => {
      if (
        this.activeOfferTransferId === transferId &&
        this.tunnelState.status === 'connecting' &&
        (!this.controlDC || this.controlDC.readyState !== 'open')
      ) {
        this.clearConnectionTimeout(transferId);
        this.closeActivePipe();
        this.updateTunnelState({ status: 'disconnected', latencyMs: null });
        this.processNextInSendQueue();
      }
    }, CONNECTION_TIMEOUT_MS);
    this.connectionTimeouts.set(transferId, responderTimeout);

    try {
      const pc = new RTCPeerConnection(DEFAULT_RTC_CONFIG);
      this.persistentPC = pc;

      pc.onicecandidate = (event) => {
        if (event.candidate && this.signalSender && this.persistentPC === pc) {
          this.signalSender({
            type: 'candidate',
            transferId,
            fromUserId: this.myUserId,
            toUserId: fromUserId,
            candidate: event.candidate.toJSON(),
          });
        }
      };

      pc.onconnectionstatechange = () => {
        if (this.persistentPC !== pc) return;
        if (pc.connectionState === 'connected') {
          this.clearConnectionTimeout(transferId);
          this.updateTunnelState({ status: 'connected', remotePeerId: fromUserId });
        } else if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          this.clearConnectionTimeout(transferId);
          this.updateTunnelState({ status: 'disconnected', latencyMs: null });
          this.stopHeartbeat();
        }
      };

      pc.ondatachannel = (event) => {
        const channel = event.channel;
        if (channel.label === 'sp_ctrl') {
          this.controlDC = channel;
          this.wireControlChannel(channel, transferId);
        } else if (channel.label === 'sp_data') {
          channel.binaryType = 'arraybuffer';
          channel.bufferedAmountLowThreshold = BUFFERED_LOW_THRESHOLD;
          this.streamDC = channel;
          this.wireStreamChannel(channel, transferId);
        }
      };

      await pc.setRemoteDescription(new RTCSessionDescription(sdp));
      if (this.persistentPC !== pc) return;
      await this.flushPendingCandidates(transferId, pc, fromUserId);

      const answer = await pc.createAnswer();
      if (this.persistentPC !== pc) return;
      await pc.setLocalDescription(answer);

      if (this.signalSender) {
        const localDesc = pc.localDescription || answer;
        this.signalSender({
          type: 'answer',
          transferId,
          fromUserId: this.myUserId,
          toUserId: fromUserId,
          sdp: { type: localDesc.type, sdp: localDesc.sdp },
        });
      }
    } catch (err) {
      this.clearConnectionTimeout(transferId);
      console.warn('[WebRTC Receiver Offer Error]', err);
      this.updateTunnelState({ status: 'disconnected', latencyMs: null });
    }
  }

  // ── Inbound Message Handlers (Control & Binary) ───────────────────────────
  private async handleIncomingControlMessage(raw: string): Promise<void> {
    try {
      const msg = JSON.parse(raw);

      // Latency Measurement
      if (msg.type === 'ping') {
        if (this.controlDC && this.controlDC.readyState === 'open') {
          this.controlDC.send(JSON.stringify({ type: 'pong', t: msg.t }));
        }
        return;
      }

      if (msg.type === 'pong') {
        const latency = Math.max(1, Math.round(Date.now() - msg.t));
        this.updateTunnelState({ latencyMs: latency });
        return;
      }

      // File Header: Start OPFS Disk Stream synchronously chained so leading chunks never drop
      if (msg.type === 'file-header') {
        const { id, name, size, mimeType, senderName, senderId, timestamp } = msg;
        this.activeIncomingTransferId = id;
        this.activeIncomingMeta = { id, name, size, mimeType, senderName, senderId, timestamp };
        this.activeIncomingBytes = 0;
        this.activeIncomingLastTime = Date.now();
        this.activeIncomingBytesSinceLast = 0;
        this.activeIncomingWriter = null;

        wakeLock.retain();

        // Synchronously anchor the sequential write chain while OPFS handle initializes
        this.incomingWriteChain = Promise.resolve().then(async () => {
          this.activeIncomingWriter = await createP2PStreamWriter(
            id,
            name,
            mimeType || 'application/octet-stream'
          );
        });

        const incomingTransfer: P2PTransfer = {
          id,
          fileName: name,
          fileSize: size,
          fileType: mimeType || 'application/octet-stream',
          transferredBytes: 0,
          progress: size === 0 ? 100 : 0,
          speed: 0,
          status: 'transferring',
          direction: 'receive',
          senderName: senderName || 'Peer',
          senderId: senderId,
          timestamp: timestamp || Date.now(),
        };

        this.transfers.set(id, incomingTransfer);
        this.notify();
        return;
      }

      // File Complete: Await pending disk writes, then finalize & verify SHA-256 if supplied
      if (msg.type === 'file-complete') {
        await this.finalizeIncomingTransfer(msg.id, typeof msg.sha256 === 'string' ? msg.sha256 : undefined);
        return;
      }

      // Remote Cancel
      if (msg.type === 'cancel') {
        this.cancelTransfer(msg.id, false);
        return;
      }

      // Resumable offset request after transient network drop
      if (msg.type === 'resume-request' && typeof msg.id === 'string' && typeof msg.offset === 'number') {
        const cachedFile = this.sentFilesByTransferId.get(msg.id);
        if (cachedFile && msg.offset > 0 && msg.offset < cachedFile.size) {
          this.activeResumeOffsets.set(msg.id, msg.offset);
          this.streamFileOverDualChannel(msg.id, cachedFile, msg.offset);
        }
        return;
      }
    } catch (e) {
      console.warn('[WebRTC Control Frame Error]', e);
    }
  }

  private handleIncomingBinaryChunk(chunk: ArrayBuffer): void {
    if (!this.activeIncomingMeta) return;
    // Capture byteLength BEFORE posting to the OPFS worker, which detaches transferable buffers
    const chunkByteLength = chunk.byteLength;

    this.incomingWriteChain = this.incomingWriteChain.then(async () => {
      if (!this.activeIncomingWriter || !this.activeIncomingMeta) return;

      await this.activeIncomingWriter.write(chunk);

      this.activeIncomingBytes += chunkByteLength;
      this.activeIncomingBytesSinceLast += chunkByteLength;

      const now = Date.now();
      const elapsed = (now - this.activeIncomingLastTime) / 1000;
      let speed = 0;
      if (elapsed > 0.25) {
        speed = Math.round(this.activeIncomingBytesSinceLast / elapsed);
        this.activeIncomingLastTime = now;
        this.activeIncomingBytesSinceLast = 0;
      }

      const { id, size } = this.activeIncomingMeta;
      const progress = size > 0 ? Math.min(100, Math.round((this.activeIncomingBytes / size) * 100)) : 100;
      const etaSeconds = speed > 0 ? Math.ceil((size - this.activeIncomingBytes) / speed) : undefined;

      this.updateTransfer(id, {
        transferredBytes: this.activeIncomingBytes,
        progress,
        speed,
        etaSeconds,
      });
    });
  }

  private async finalizeIncomingTransfer(_expectedId?: string, expectedSha256?: string): Promise<void> {
    try {
      await this.incomingWriteChain;
    } catch {
      // Handled below if writer missing
    }

    if (!this.activeIncomingWriter || !this.activeIncomingMeta) return;

    const { id, size, mimeType, senderName, senderId, timestamp } = this.activeIncomingMeta;

    try {
      const file = await this.activeIncomingWriter.finish();
      let verified: boolean | undefined;

      if (expectedSha256) {
        const actualSha256 = await computeBlobSha256(file);
        if (actualSha256) {
          if (actualSha256 !== expectedSha256) {
            this.updateTransfer(id, {
              status: 'failed',
              verified: false,
              error: 'Integrity check failed (SHA-256 mismatch)',
            });
            cleanupOPFSFile(id).catch(() => {});
            return;
          }
          verified = true;
        }
      }

      const downloadUrl = URL.createObjectURL(file);

      this.updateTransfer(id, {
        status: 'completed',
        transferredBytes: size,
        fileType: mimeType || 'application/octet-stream',
        progress: 100,
        speed: 0,
        etaSeconds: 0,
        blob: file,
        downloadUrl,
        timestamp: timestamp || Date.now(),
        senderName: senderName || 'Peer',
        senderId: senderId,
        verified,
        sha256: expectedSha256,
      });

      playSuccessChime();
      triggerHapticSuccess();
    } catch (err) {
      console.error('[WebRTC Disk Finalization Error]', err);
      this.updateTransfer(id, { status: 'failed', error: 'Failed to write file to local disk' });
    } finally {
      wakeLock.release();
      this.activeIncomingWriter = null;
      this.activeIncomingMeta = null;
      this.activeIncomingTransferId = null;
    }
  }

  // ── High-Speed Dual-Channel Streaming Loop ────────────────────────────────
  private async waitForBufferDrain(
    stream: RTCDataChannel,
    transferId: string,
    highWater = MAX_BUFFERED_AMOUNT,
    lowWater = BUFFERED_LOW_THRESHOLD
  ): Promise<boolean> {
    if (stream.bufferedAmount <= highWater) return true;

    return new Promise<boolean>((resolve) => {
      let resolved = false;
      const finish = (ok: boolean) => {
        if (resolved) return;
        resolved = true;
        clearInterval(pollTimer);
        stream.onbufferedamountlow = null;
        resolve(ok);
      };

      stream.onbufferedamountlow = () => finish(true);

      // Guard against dropped onbufferedamountlow events or channel closes on mobile Safari/Chrome
      const pollTimer = setInterval(() => {
        if (this.abortedTransfers.has(transferId) || stream.readyState !== 'open') {
          finish(false);
        } else if (stream.bufferedAmount <= lowWater) {
          finish(true);
        }
      }, 120);
    });
  }

  public requestResume(transferId: string, byteOffset: number): boolean {
    if (!this.controlDC || this.controlDC.readyState !== 'open' || byteOffset <= 0) return false;
    try {
      this.controlDC.send(JSON.stringify({ type: 'resume-request', id: transferId, offset: byteOffset }));
      return true;
    } catch {
      return false;
    }
  }

  private async streamFileOverDualChannel(transferId: string, file: File, startOffset = 0): Promise<void> {
    const ctrl = this.controlDC;
    const stream = this.streamDC;

    if (!ctrl || ctrl.readyState !== 'open' || !stream || stream.readyState !== 'open') {
      this.updateTransfer(transferId, { status: 'failed', error: 'DataChannel stream not ready' });
      this.activeSenderTransferId = null;
      this.processNextInSendQueue();
      return;
    }

    this.sentFilesByTransferId.set(transferId, file);
    wakeLock.retain();
    // Compute SHA-256 asynchronously alongside streaming (<= 50 MiB) so zero start latency is added
    const sha256Promise = computeBlobSha256(file);
    const negotiatedChunkSize = computeNegotiatedChunkSize(this.persistentPC?.sctp?.maxMessageSize);
    const highWater = Math.max(MAX_BUFFERED_AMOUNT, negotiatedChunkSize * 6);
    const lowWater = Math.max(BUFFERED_LOW_THRESHOLD, negotiatedChunkSize * 2);
    try {
      stream.bufferedAmountLowThreshold = lowWater;
    } catch {
      // Ignored on environments without writable threshold
    }

    // 1. Send Header Frame over Control Channel (skip when resuming an existing partial transfer)
    if (startOffset === 0) {
      try {
        ctrl.send(
          JSON.stringify({
            type: 'file-header',
            id: transferId,
            name: file.name,
            size: file.size,
            mimeType: file.type || 'application/octet-stream',
            senderName: this.senderName,
            senderId: this.myUserId,
            timestamp: Date.now(),
            startOffset: 0,
          })
        );
      } catch (e) {
        console.warn('[WebRTC Stream Header Error]', e);
        wakeLock.release();
        this.updateTransfer(transferId, { status: 'failed', error: 'Failed to dispatch file header' });
        this.activeSenderTransferId = null;
        this.processNextInSendQueue();
        return;
      }
    }

    let offset = Math.max(0, Math.min(startOffset, file.size));
    let lastTime = Date.now();
    let bytesSinceLast = 0;

    // 2. Stream binary data in 64 KiB chunks with safe backpressure
    try {
      while (offset < file.size) {
        if (this.abortedTransfers.has(transferId)) {
          return;
        }
        if (stream.readyState !== 'open') {
          throw new Error('P2P connection closed during transfer');
        }

        if (stream.bufferedAmount > highWater) {
          const ok = await this.waitForBufferDrain(stream, transferId, highWater, lowWater);
          if (!ok || this.abortedTransfers.has(transferId)) {
            if (this.abortedTransfers.has(transferId)) return;
            throw new Error('Peer disconnected during transfer');
          }
        }

        const chunkEnd = Math.min(offset + negotiatedChunkSize, file.size);
        const chunkSlice = file.slice(offset, chunkEnd);
        const chunkBuffer = await chunkSlice.arrayBuffer();

        if (stream.readyState !== 'open') {
          throw new Error('P2P stream closed while sending');
        }
        stream.send(chunkBuffer);

        offset += chunkBuffer.byteLength;
        bytesSinceLast += chunkBuffer.byteLength;

        const now = Date.now();
        const elapsed = (now - lastTime) / 1000;
        let speed = 0;
        if (elapsed > 0.25) {
          speed = Math.round(bytesSinceLast / elapsed);
          lastTime = now;
          bytesSinceLast = 0;
        }

        const progress = file.size > 0 ? Math.min(100, Math.round((offset / file.size) * 100)) : 100;
        const etaSeconds = speed > 0 ? Math.ceil((file.size - offset) / speed) : undefined;

        this.updateTransfer(transferId, {
          transferredBytes: offset,
          progress,
          speed,
          etaSeconds,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Stream interrupted';
      this.updateTransfer(transferId, { status: 'failed', error: msg });
      this.activeSenderTransferId = null;
      wakeLock.release();
      setTimeout(() => this.processNextInSendQueue(), 15);
      return;
    }

    // 3. Send Complete Control Frame (with SHA-256 integrity digest when computed)
    const sha256 = await sha256Promise;
    if (ctrl.readyState === 'open') {
      try {
        ctrl.send(JSON.stringify({ type: 'file-complete', id: transferId, sha256 }));
      } catch {
        // Ignored
      }
    }

    let senderBlobUrl: string | undefined;
    try {
      if (typeof URL !== 'undefined' && URL.createObjectURL) {
        senderBlobUrl = URL.createObjectURL(file);
      }
    } catch {
      // Ignored
    }

    this.updateTransfer(transferId, {
      status: 'completed',
      transferredBytes: file.size,
      progress: 100,
      speed: 0,
      etaSeconds: 0,
      blob: file,
      downloadUrl: senderBlobUrl,
    });

    playSuccessChime();
    triggerHapticSuccess();
    wakeLock.release();

    // Advance queue immediately over the persistent channel
    this.activeSenderTransferId = null;
    setTimeout(() => this.processNextInSendQueue(), 15);
  }

  // ── Cancel & Cleanup ──────────────────────────────────────────────────────
  public cancelTransfer(transferId: string, notifyRemote = true): void {
    this.abortedTransfers.add(transferId);
    this.clearConnectionTimeout(transferId);

    this.sendQueue = this.sendQueue.filter((item) => item.transferId !== transferId);

    if (notifyRemote && this.controlDC && this.controlDC.readyState === 'open') {
      try {
        this.controlDC.send(JSON.stringify({ type: 'cancel', id: transferId }));
      } catch {
        // Ignored
      }
    }

    if (this.activeIncomingTransferId === transferId) {
      if (this.activeIncomingWriter) {
        this.activeIncomingWriter.abort().catch(() => {});
        this.activeIncomingWriter = null;
      }
      this.activeIncomingMeta = null;
      this.activeIncomingTransferId = null;
      cleanupOPFSFile(transferId).catch(() => {});
      wakeLock.release();
    }

    this.updateTransfer(transferId, { status: 'cancelled' });

    if (this.activeSenderTransferId === transferId) {
      this.activeSenderTransferId = null;
      wakeLock.release();
      setTimeout(() => this.processNextInSendQueue(), 15);
    }
  }

  public clearTransfer(transferId: string): void {
    this.clearConnectionTimeout(transferId);
    this.pendingCandidates.delete(transferId);
    this.sendQueue = this.sendQueue.filter((item) => item.transferId !== transferId);

    const existing = this.transfers.get(transferId);
    if (existing?.downloadUrl) {
      try {
        URL.revokeObjectURL(existing.downloadUrl);
      } catch {
        // Ignored
      }
    }

    cleanupOPFSFile(transferId).catch(() => {});
    this.transfers.delete(transferId);
    this.notify();
  }

  public clearAllCompletedTransfers(): void {
    const toClear: string[] = [];
    this.transfers.forEach((t, id) => {
      if (t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled') {
        toClear.push(id);
      }
    });
    toClear.forEach((id) => this.clearTransfer(id));
  }

  /**
   * Resets active pipe and transfers when leaving a room, keeping UI subscribers attached.
   */
  public resetSession(): void {
    this.stopHeartbeat();
    this.clearAllConnectionTimeouts();
    this.clearOfferRetries();
    this.sendQueue = [];
    this.activeSenderTransferId = null;
    this.isConnectingPipe = false;
    this.isMakingOffer = false;
    this.activeRemotePeerId = undefined;
    this.pendingCandidates.clear();
    this.abortedTransfers.clear();
    this.activeResumeOffsets.clear();
    this.sentFilesByTransferId.clear();
    this.activeIncomingWriter = null;
    this.activeIncomingMeta = null;
    this.activeIncomingTransferId = null;
    this.incomingWriteChain = Promise.resolve();
    this.closeActivePipe();

    this.transfers.forEach((t) => {
      if (t.downloadUrl) {
        try {
          URL.revokeObjectURL(t.downloadUrl);
        } catch {
          // Ignored
        }
      }
    });

    this.transfers.clear();
    this.updateTunnelState({
      status: 'disconnected',
      latencyMs: null,
      remotePeerId: undefined,
      sasEmojis: undefined,
      chunkSize: undefined,
    });
    this.notify();
  }

  public cleanup(): void {
    this.resetSession();
    this.tunnelListeners.clear();
    this.listeners.clear();
  }
}
