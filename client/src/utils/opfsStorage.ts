/**
 * High-Performance Origin Private File System (OPFS) Storage Adapter
 * Enables direct disk-streaming file transfers without storing multi-gigabyte blobs in RAM
 */

export interface P2PStreamWriter {
  write(chunk: ArrayBuffer): Promise<void>;
  finish(): Promise<Blob | File>;
  abort(): Promise<void>;
}

class OPFSStreamWriter implements P2PStreamWriter {
  private fileHandle: FileSystemFileHandle;
  private writable: FileSystemWritableFileStream;
  private mimeType: string;
  private fileName: string;

  constructor(
    fileHandle: FileSystemFileHandle,
    writable: FileSystemWritableFileStream,
    fileName: string,
    mimeType: string
  ) {
    this.fileHandle = fileHandle;
    this.writable = writable;
    this.fileName = fileName;
    this.mimeType = mimeType;
  }

  public async write(chunk: ArrayBuffer): Promise<void> {
    await this.writable.write(chunk);
  }

  public async finish(): Promise<Blob | File> {
    await this.writable.close();
    const rawFile = await this.fileHandle.getFile();
    // Return a File instance with original name and MIME type
    return new File([rawFile], this.fileName, {
      type: this.mimeType || rawFile.type || 'application/octet-stream',
      lastModified: Date.now(),
    });
  }

  public async abort(): Promise<void> {
    try {
      await this.writable.abort();
    } catch {
      // Ignored
    }
  }
}

class MemoryStreamWriter implements P2PStreamWriter {
  private chunks: ArrayBuffer[] = [];
  private mimeType: string;
  private fileName: string;

  constructor(fileName: string, mimeType: string) {
    this.fileName = fileName;
    this.mimeType = mimeType;
  }

  public async write(chunk: ArrayBuffer): Promise<void> {
    this.chunks.push(chunk);
  }

  public async finish(): Promise<Blob | File> {
    const blob = new Blob(this.chunks, { type: this.mimeType || 'application/octet-stream' });
    this.chunks = [];
    return new File([blob], this.fileName, {
      type: this.mimeType || 'application/octet-stream',
      lastModified: Date.now(),
    });
  }

  public async abort(): Promise<void> {
    this.chunks = [];
  }
}

const OPFS_WORKER_SOURCE = `
let syncHandle = null;
let fileHandle = null;
let writeOffset = 0;

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'init') {
      const root = await navigator.storage.getDirectory();
      fileHandle = await root.getFileHandle(msg.safeId, { create: true });
      if (typeof fileHandle.createSyncAccessHandle !== 'function') {
        self.postMessage({ type: 'unsupported' });
        return;
      }
      syncHandle = await fileHandle.createSyncAccessHandle();
      syncHandle.truncate(0);
      writeOffset = 0;
      self.postMessage({ type: 'ready' });
    } else if (msg.type === 'write') {
      if (!syncHandle) throw new Error('SyncAccessHandle not initialized');
      const view = new Uint8Array(msg.chunk);
      const written = syncHandle.write(view, { at: writeOffset });
      writeOffset += written;
      self.postMessage({ type: 'ack', seq: msg.seq, written });
    } else if (msg.type === 'finish') {
      if (syncHandle) {
        syncHandle.flush();
        syncHandle.close();
        syncHandle = null;
      }
      const file = fileHandle ? await fileHandle.getFile() : null;
      self.postMessage({ type: 'done', file });
    } else if (msg.type === 'abort') {
      if (syncHandle) {
        try { syncHandle.close(); } catch {}
        syncHandle = null;
      }
      self.postMessage({ type: 'aborted' });
    }
  } catch (err) {
    self.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) });
  }
};
`;

class OPFSWorkerStreamWriter implements P2PStreamWriter {
  private worker: Worker;
  private workerUrl: string;
  private fileName: string;
  private mimeType: string;
  private seq = 0;
  private pending = new Map<number, { resolve: () => void; reject: (err: Error) => void }>();
  private finishResolver: { resolve: (file: File) => void; reject: (err: Error) => void } | null = null;
  private disposed = false;

  constructor(worker: Worker, workerUrl: string, fileName: string, mimeType: string) {
    this.worker = worker;
    this.workerUrl = workerUrl;
    this.fileName = fileName;
    this.mimeType = mimeType;

    this.worker.onmessage = (event) => {
      const msg = event.data;
      if (msg.type === 'ack') {
        const entry = this.pending.get(msg.seq);
        if (entry) {
          this.pending.delete(msg.seq);
          entry.resolve();
        }
      } else if (msg.type === 'done') {
        const rawFile: File | null = msg.file;
        this.dispose();
        if (this.finishResolver) {
          if (rawFile) {
            this.finishResolver.resolve(
              new File([rawFile], this.fileName, {
                type: this.mimeType || rawFile.type || 'application/octet-stream',
                lastModified: Date.now(),
              })
            );
          } else {
            this.finishResolver.reject(new Error('OPFS worker finalized without file handle'));
          }
          this.finishResolver = null;
        }
      } else if (msg.type === 'error') {
        const err = new Error(msg.message || 'OPFS worker error');
        this.pending.forEach((p) => p.reject(err));
        this.pending.clear();
        if (this.finishResolver) {
          this.finishResolver.reject(err);
          this.finishResolver = null;
        }
      }
    };
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.worker.terminate();
    } catch {
      // Ignored
    }
    try {
      URL.revokeObjectURL(this.workerUrl);
    } catch {
      // Ignored
    }
  }

  public write(chunk: ArrayBuffer): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('OPFS worker already closed'));
    const seq = ++this.seq;
    return new Promise<void>((resolve, reject) => {
      this.pending.set(seq, { resolve, reject });
      try {
        this.worker.postMessage({ type: 'write', seq, chunk }, [chunk]);
      } catch {
        // Fallback copy if buffer was already detached
        this.worker.postMessage({ type: 'write', seq, chunk: chunk.slice(0) });
      }
    });
  }

  public finish(): Promise<Blob | File> {
    return new Promise<File>((resolve, reject) => {
      if (this.disposed) {
        reject(new Error('OPFS worker already closed'));
        return;
      }
      this.finishResolver = { resolve, reject };
      this.worker.postMessage({ type: 'finish' });
    });
  }

  public async abort(): Promise<void> {
    if (this.disposed) return;
    try {
      this.worker.postMessage({ type: 'abort' });
    } catch {
      // Ignored
    }
    this.pending.forEach((p) => p.reject(new Error('Transfer aborted')));
    this.pending.clear();
    this.dispose();
  }
}

async function tryCreateOPFSWorkerWriter(
  safeId: string,
  fileName: string,
  mimeType: string
): Promise<P2PStreamWriter | null> {
  if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
    return null;
  }
  let workerUrl = '';
  let worker: Worker | null = null;
  try {
    const blob = new Blob([OPFS_WORKER_SOURCE], { type: 'application/javascript' });
    workerUrl = URL.createObjectURL(blob);
    worker = new Worker(workerUrl);

    const ready = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 1500);
      worker!.onmessage = (e) => {
        clearTimeout(timer);
        resolve(e.data?.type === 'ready');
      };
      worker!.onerror = () => {
        clearTimeout(timer);
        resolve(false);
      };
      worker!.postMessage({ type: 'init', safeId });
    });

    if (!ready) {
      worker.terminate();
      URL.revokeObjectURL(workerUrl);
      return null;
    }

    return new OPFSWorkerStreamWriter(worker, workerUrl, fileName, mimeType);
  } catch {
    if (worker) {
      try { worker.terminate(); } catch { /* ignore */ }
    }
    if (workerUrl) {
      try { URL.revokeObjectURL(workerUrl); } catch { /* ignore */ }
    }
    return null;
  }
}

/**
 * Creates an optimal stream writer:
 * 1. Dedicated Web Worker + OPFS createSyncAccessHandle() (zero main-thread jank, flat O(1) RAM)
 * 2. Main-thread OPFS createWritable()
 * 3. Memory-buffer fallback
 */
export async function createP2PStreamWriter(
  transferId: string,
  fileName: string,
  mimeType: string
): Promise<P2PStreamWriter> {
  if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.getDirectory === 'function') {
    const safeId = `sp_${transferId.replace(/[^a-zA-Z0-9_-]/g, '_')}.tmp`;

    // Tier 1: Off-main-thread Worker SyncAccessHandle
    const workerWriter = await tryCreateOPFSWorkerWriter(safeId, fileName, mimeType);
    if (workerWriter) return workerWriter;

    // Tier 2: Async OPFS WritableStream
    try {
      const root = await navigator.storage.getDirectory();
      const fileHandle = await root.getFileHandle(safeId, { create: true });
      if (typeof fileHandle.createWritable === 'function') {
        const writable = await fileHandle.createWritable();
        return new OPFSStreamWriter(fileHandle, writable, fileName, mimeType);
      }
    } catch (e) {
      console.warn('[OPFS Storage Fallback to RAM]', e);
    }
  }

  // Tier 3: Memory buffer fallback
  return new MemoryStreamWriter(fileName, mimeType);
}

/**
 * Sweeps orphaned temporary OPFS files left behind by interrupted/crashed transfers.
 */
export async function sweepOrphanedOPFSFiles(activeTransferIds: Set<string> = new Set()): Promise<number> {
  if (typeof navigator === 'undefined' || !navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
    return 0;
  }
  const activeSafeNames = new Set(
    Array.from(activeTransferIds).map((id) => `sp_${id.replace(/[^a-zA-Z0-9_-]/g, '_')}.tmp`)
  );
  let removed = 0;
  try {
    const root = await navigator.storage.getDirectory();
    const dirEntries = (root as unknown as { entries?: () => AsyncIterable<[string, FileSystemHandle]> }).entries;
    if (typeof dirEntries !== 'function') return 0;

    const toDelete: string[] = [];
    for await (const [name, handle] of dirEntries.call(root)) {
      if (handle.kind === 'file' && name.startsWith('sp_') && name.endsWith('.tmp') && !activeSafeNames.has(name)) {
        toDelete.push(name);
      }
    }
    for (const name of toDelete) {
      try {
        await root.removeEntry(name);
        removed++;
      } catch {
        // File may still be locked by another tab
      }
    }
  } catch {
    // OPFS unavailable in private browsing or restricted contexts
  }
  return removed;
}

/**
 * Removes temporary OPFS file when a transfer is cleared
 */
export async function cleanupOPFSFile(transferId: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.getDirectory === 'function') {
    try {
      const root = await navigator.storage.getDirectory();
      const safeId = `sp_${transferId.replace(/[^a-zA-Z0-9_-]/g, '_')}.tmp`;
      await root.removeEntry(safeId);
    } catch {
      // Ignored if file doesn't exist
    }
  }
}

