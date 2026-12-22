import { P2PTransfer, P2PTunnelState, WebRTCSignalPayload } from '../types';
import { WebRTCTransferService } from './webrtcTransfer';

/**
 * Multi-peer WebRTC Mesh Coordinator.
 * Isolates one dedicated WebRTCTransferService (PC + control/data channels + OPFS writer)
 * per remote peer so 3+ devices in the same room can transfer concurrently without clobbering.
 */
export class WebRTCMeshManager {
  private myUserId: string;
  private senderName = 'You';
  private signalSender: ((signal: WebRTCSignalPayload) => void) | null = null;
  private peers: Map<string, WebRTCTransferService> = new Map();
  private peerTransfers: Map<string, P2PTransfer[]> = new Map();
  private peerTunnelStates: Map<string, P2PTunnelState> = new Map();
  private transferListeners: Set<(transfers: P2PTransfer[]) => void> = new Set();
  private tunnelListeners: Set<(state: P2PTunnelState) => void> = new Set();

  constructor(myUserId: string) {
    this.myUserId = myUserId;
  }

  public setSenderName(name: string): void {
    if (!name || !name.trim()) return;
    this.senderName = name.trim();
    this.peers.forEach((svc) => svc.setSenderName(this.senderName));
  }

  public setSignalSender(sender: (signal: WebRTCSignalPayload) => void): void {
    this.signalSender = sender;
    this.peers.forEach((svc) => svc.setSignalSender(sender));
  }

  public getPeerIds(): string[] {
    return Array.from(this.peers.keys());
  }

  private ensurePeer(peerId: string): WebRTCTransferService {
    const existing = this.peers.get(peerId);
    if (existing) return existing;

    const svc = new WebRTCTransferService(this.myUserId);
    svc.setSenderName(this.senderName);
    if (this.signalSender) {
      svc.setSignalSender(this.signalSender);
    }

    svc.subscribe((transfers) => {
      this.peerTransfers.set(peerId, transfers);
      this.emitTransfers();
    });

    svc.subscribeTunnel((state) => {
      this.peerTunnelStates.set(peerId, state);
      this.emitTunnel();
    });

    this.peers.set(peerId, svc);
    return svc;
  }

  private getAggregatedTransfers(): P2PTransfer[] {
    const merged = new Map<string, P2PTransfer>();
    this.peerTransfers.forEach((list) => {
      for (const item of list) {
        merged.set(item.id, item);
      }
    });
    return Array.from(merged.values());
  }

  private getAggregatedTunnelState(): P2PTunnelState {
    let connectedCount = 0;
    let hasConnecting = false;
    let bestLatency: number | null = null;
    let primaryPeerId: string | undefined;
    let primarySas: string | undefined;
    let maxChunk: number | undefined;

    this.peerTunnelStates.forEach((state, peerId) => {
      if (state.status === 'connected') {
        connectedCount++;
        if (state.latencyMs !== null && (bestLatency === null || state.latencyMs < bestLatency)) {
          bestLatency = state.latencyMs;
          primaryPeerId = peerId;
          primarySas = state.sasEmojis;
        }
        if (!primaryPeerId) {
          primaryPeerId = peerId;
          primarySas = state.sasEmojis;
        }
        if (state.chunkSize && (!maxChunk || state.chunkSize > maxChunk)) {
          maxChunk = state.chunkSize;
        }
      } else if (state.status === 'connecting') {
        hasConnecting = true;
        if (!primaryPeerId) primaryPeerId = peerId;
      }
    });

    return {
      status: connectedCount > 0 ? 'connected' : hasConnecting ? 'connecting' : 'disconnected',
      latencyMs: bestLatency,
      remotePeerId: primaryPeerId,
      sasEmojis: connectedCount === 1 ? primarySas : undefined,
      chunkSize: maxChunk,
      connectedPeers: connectedCount,
    };
  }

  private emitTransfers(): void {
    const list = this.getAggregatedTransfers();
    this.transferListeners.forEach((fn) => fn(list));
  }

  private emitTunnel(): void {
    const state = this.getAggregatedTunnelState();
    this.tunnelListeners.forEach((fn) => fn(state));
  }

  public subscribe(listener: (transfers: P2PTransfer[]) => void): () => void {
    this.transferListeners.add(listener);
    listener(this.getAggregatedTransfers());
    return () => {
      this.transferListeners.delete(listener);
    };
  }

  public subscribeTunnel(listener: (state: P2PTunnelState) => void): () => void {
    this.tunnelListeners.add(listener);
    listener(this.getAggregatedTunnelState());
    return () => {
      this.tunnelListeners.delete(listener);
    };
  }

  public prewarm(targetUserId?: string): void {
    if (!targetUserId || targetUserId === this.myUserId) return;
    this.ensurePeer(targetUserId).prewarm(targetUserId);
  }

  public reconnect(targetUserId?: string): void {
    if (targetUserId && targetUserId !== this.myUserId) {
      this.ensurePeer(targetUserId).reconnect(targetUserId);
      return;
    }
    this.peers.forEach((svc, peerId) => svc.reconnect(peerId));
  }

  public pruneMissingPeers(activeRemoteIds: Set<string>): void {
    this.peers.forEach((svc, peerId) => {
      if (!activeRemoteIds.has(peerId)) {
        svc.cleanup();
        this.peers.delete(peerId);
        this.peerTransfers.delete(peerId);
        this.peerTunnelStates.delete(peerId);
      }
    });
    this.emitTransfers();
    this.emitTunnel();
  }

  public async handleSignal(signal: WebRTCSignalPayload): Promise<void> {
    if (signal.fromUserId === this.myUserId) return;
    if (signal.toUserId && signal.toUserId !== this.myUserId) return;
    await this.ensurePeer(signal.fromUserId).handleSignal(signal);
  }

  public async sendFile(file: File, targetUserId?: string): Promise<string> {
    if (targetUserId && targetUserId !== this.myUserId) {
      return this.ensurePeer(targetUserId).sendFile(file, targetUserId);
    }

    const activePeers = Array.from(this.peers.entries());
    if (activePeers.length === 0) {
      throw new Error('No peer connected yet. Share the room link or QR code first.');
    }

    const results = await Promise.all(
      activePeers.map(([peerId, svc]) => svc.sendFile(file, peerId))
    );
    return results[0];
  }

  public async sendFiles(files: FileList | File[], targetUserId?: string): Promise<string[]> {
    const fileArray = Array.from(files);
    const ids: string[] = [];
    for (const file of fileArray) {
      ids.push(await this.sendFile(file, targetUserId));
    }
    return ids;
  }

  public cancelTransfer(transferId: string): void {
    this.peers.forEach((svc) => svc.cancelTransfer(transferId));
  }

  public clearTransfer(transferId: string): void {
    this.peers.forEach((svc) => svc.clearTransfer(transferId));
  }

  public clearAllCompletedTransfers(): void {
    this.peers.forEach((svc) => svc.clearAllCompletedTransfers());
  }

  public getAllTransfers(): P2PTransfer[] {
    return this.getAggregatedTransfers();
  }

  public resetSession(): void {
    this.peers.forEach((svc) => svc.cleanup());
    this.peers.clear();
    this.peerTransfers.clear();
    this.peerTunnelStates.clear();
    this.emitTransfers();
    this.emitTunnel();
  }

  public cleanup(): void {
    this.resetSession();
    this.transferListeners.clear();
    this.tunnelListeners.clear();
  }
}
