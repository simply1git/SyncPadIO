import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WebRTCMeshManager } from './webrtcMesh';

describe('WebRTCMeshManager (Multi-Peer Mesh)', () => {
  let mesh: WebRTCMeshManager;

  beforeEach(() => {
    mesh = new WebRTCMeshManager('user_a');
  });

  it('ignores self-originated signals and isolates multiple peer sessions', async () => {
    await mesh.handleSignal({ type: 'cancel', transferId: 't0', fromUserId: 'user_a' });
    expect(mesh.getPeerIds()).toEqual([]);

    await mesh.handleSignal({ type: 'cancel', transferId: 't1', fromUserId: 'user_b' });
    await mesh.handleSignal({ type: 'cancel', transferId: 't2', fromUserId: 'user_c' });
    expect(mesh.getPeerIds().sort()).toEqual(['user_b', 'user_c']);
  });

  it('ignores signals addressed to another peer', async () => {
    await mesh.handleSignal({
      type: 'offer',
      transferId: 't_other',
      fromUserId: 'user_b',
      toUserId: 'user_d',
    });
    expect(mesh.getPeerIds()).toEqual([]);
  });

  it('rejects fan-out sendFile cleanly when no peers are registered', async () => {
    const file = new File(['abc'], 'a.txt', { type: 'text/plain' });
    await expect(mesh.sendFile(file)).rejects.toThrow(/No peer connected/i);
  });

  it('prunes disconnected peers and keeps subscribers across resetSession', async () => {
    const tunnelListener = vi.fn();
    mesh.subscribeTunnel(tunnelListener);
    await mesh.handleSignal({ type: 'cancel', transferId: 't1', fromUserId: 'user_b' });
    await mesh.handleSignal({ type: 'cancel', transferId: 't2', fromUserId: 'user_c' });

    mesh.pruneMissingPeers(new Set(['user_b']));
    expect(mesh.getPeerIds()).toEqual(['user_b']);

    tunnelListener.mockClear();
    mesh.resetSession();
    expect(mesh.getPeerIds()).toEqual([]);
    expect(tunnelListener).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'disconnected', connectedPeers: 0 })
    );
  });
});
