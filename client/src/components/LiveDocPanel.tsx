import { useState, useEffect, useRef, useCallback } from 'react';
import * as Y from 'yjs';
import { Copy, Check, Save, Trash2, Radio, ShieldCheck } from 'lucide-react';
import toast from 'react-hot-toast';
import { encryptText, decryptText, bytesToBase64, base64ToBytes } from '../utils/crypto';

export interface LiveDocSignal {
  type: 'update' | 'sync-request';
  fromUserId: string;
  data?: string;
}

interface Props {
  roomId: string;
  myUserId: string;
  encryptionKey?: string;
  userCount: number;
  onBroadcastSignal: (signal: LiveDocSignal) => void;
  registerSignalHandler: (handler: (signal: LiveDocSignal) => void) => () => void;
  onSaveAsSnippet: (text: string) => Promise<void>;
}

const STORAGE_PREFIX = 'syncpad_ydoc_';

function applyStringDiff(yText: Y.Text, oldStr: string, newStr: string): void {
  if (oldStr === newStr) return;
  let prefix = 0;
  const minLen = Math.min(oldStr.length, newStr.length);
  while (prefix < minLen && oldStr.charCodeAt(prefix) === newStr.charCodeAt(prefix)) {
    prefix++;
  }
  let oldSuffix = oldStr.length;
  let newSuffix = newStr.length;
  while (
    oldSuffix > prefix &&
    newSuffix > prefix &&
    oldStr.charCodeAt(oldSuffix - 1) === newStr.charCodeAt(newSuffix - 1)
  ) {
    oldSuffix--;
    newSuffix--;
  }
  if (oldSuffix > prefix) {
    yText.delete(prefix, oldSuffix - prefix);
  }
  if (newSuffix > prefix) {
    yText.insert(prefix, newStr.slice(prefix, newSuffix));
  }
}

export function LiveDocPanel({
  roomId,
  myUserId,
  encryptionKey,
  userCount,
  onBroadcastSignal,
  registerSignalHandler,
  onSaveAsSnippet,
}: Props) {
  const docRef = useRef<Y.Doc | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [content, setContent] = useState('');
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);

  const storageKey = `${STORAGE_PREFIX}${roomId.toUpperCase()}`;

  const persistLocal = useCallback(
    (doc: Y.Doc) => {
      try {
        const encoded = bytesToBase64(Y.encodeStateAsUpdate(doc));
        localStorage.setItem(storageKey, encoded);
      } catch {
        // Ignore quota errors
      }
    },
    [storageKey]
  );

  // Initialize Y.Doc per room and wire encrypted broadcast updates
  useEffect(() => {
    const doc = new Y.Doc();
    docRef.current = doc;
    const yText = doc.getText('content');

    try {
      const saved = localStorage.getItem(storageKey);
      if (saved) {
        Y.applyUpdate(doc, base64ToBytes(saved), 'local-restore');
      }
    } catch {
      // Ignore corrupt cache
    }
    setContent(yText.toString());

    const handleTextObserve = () => {
      setContent(yText.toString());
    };
    yText.observe(handleTextObserve);

    const handleDocUpdate = (update: Uint8Array, origin: unknown) => {
      persistLocal(doc);
      if (origin === 'remote' || origin === 'local-restore') return;
      const rawB64 = bytesToBase64(update);
      encryptText(rawB64, roomId, encryptionKey)
        .then((cipher) => {
          onBroadcastSignal({ type: 'update', fromUserId: myUserId, data: cipher });
        })
        .catch(() => {
          // Ignore transient encryption error
        });
    };
    doc.on('update', handleDocUpdate);

    const unregister = registerSignalHandler(async (signal) => {
      if (signal.fromUserId === myUserId) return;
      if (signal.type === 'sync-request') {
        const fullState = Y.encodeStateAsUpdate(doc);
        if (fullState.byteLength <= 2) return;
        const cipher = await encryptText(bytesToBase64(fullState), roomId, encryptionKey);
        onBroadcastSignal({ type: 'update', fromUserId: myUserId, data: cipher });
        return;
      }
      if (signal.type === 'update' && signal.data) {
        const decryptedB64 = await decryptText(signal.data, roomId, encryptionKey);
        if (!decryptedB64) return;
        try {
          Y.applyUpdate(doc, base64ToBytes(decryptedB64), 'remote');
        } catch {
          // Ignore malformed CRDT update
        }
      }
    });

    // Request current document snapshot from online peers
    onBroadcastSignal({ type: 'sync-request', fromUserId: myUserId });

    return () => {
      unregister();
      yText.unobserve(handleTextObserve);
      doc.off('update', handleDocUpdate);
      doc.destroy();
      docRef.current = null;
    };
  }, [roomId, myUserId, encryptionKey, storageKey, persistLocal, onBroadcastSignal, registerSignalHandler]);

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const nextValue = e.target.value;
    const doc = docRef.current;
    if (!doc) return;
    const yText = doc.getText('content');
    doc.transact(() => {
      applyStringDiff(yText, yText.toString(), nextValue);
    }, 'local');
  };

  const handleCopy = async () => {
    if (!content) return;
    await navigator.clipboard.writeText(content);
    setCopied(true);
    toast.success('Live doc copied!');
    setTimeout(() => setCopied(false), 1800);
  };

  const handleSave = async () => {
    if (!content.trim() || saving) return;
    setSaving(true);
    try {
      await onSaveAsSnippet(content);
      toast.success('Saved snapshot to Snippets');
    } finally {
      setSaving(false);
    }
  };

  const handleClear = () => {
    const doc = docRef.current;
    if (!doc || !content) return;
    const yText = doc.getText('content');
    doc.transact(() => {
      yText.delete(0, yText.length);
    }, 'local');
  };

  const wordCount = content.trim() ? content.trim().split(/\s+/).length : 0;

  return (
    <div className="flex flex-col flex-1 overflow-hidden">
      {/* Toolbar */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
        style={{ borderBottom: '1px solid var(--border)', background: 'var(--surface-2)' }}
      >
        <div className="flex items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1 font-semibold" style={{ color: 'var(--accent)' }}>
            <Radio size={13} className={userCount > 1 ? 'animate-pulse text-emerald-400' : ''} />
            Live Doc (CRDT)
          </span>
          <span
            className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded font-medium"
            style={{
              background: encryptionKey ? 'rgba(34,197,94,0.15)' : 'rgba(245,158,11,0.12)',
              color: encryptionKey ? '#22c55e' : '#f59e0b',
            }}
            title={encryptionKey ? 'CRDT updates encrypted with #k= key' : 'CRDT updates encrypted with room code key'}
          >
            <ShieldCheck size={10} /> {encryptionKey ? 'E2EE' : 'Code Key'}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            onClick={handleCopy}
            disabled={!content}
            className="btn-ghost px-2 py-1 text-xs flex items-center gap-1 disabled:opacity-40"
            title="Copy document"
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span className="hidden sm:inline">{copied ? 'Copied' : 'Copy'}</span>
          </button>
          <button
            onClick={handleSave}
            disabled={!content.trim() || saving}
            className="btn-accent px-2.5 py-1 text-xs flex items-center gap-1 disabled:opacity-40"
            title="Save snapshot as a Snippet"
          >
            <Save size={12} />
            <span className="hidden sm:inline">Save Snapshot</span>
          </button>
          <button
            onClick={handleClear}
            disabled={!content}
            className="btn-ghost px-2 py-1 text-xs text-red-400 hover:bg-red-500/10 disabled:opacity-40"
            title="Clear shared document"
            aria-label="Clear shared document"
          >
            <Trash2 size={12} />
          </button>
        </div>
      </div>

      {/* Editor */}
      <textarea
        ref={textareaRef}
        value={content}
        onChange={handleChange}
        placeholder="Type or paste here — edits merge in real time across everyone in the room (Yjs CRDT + AES-256-GCM)…"
        className="flex-1 w-full p-4 resize-none font-mono text-sm leading-relaxed outline-none"
        style={{
          background: 'var(--bg)',
          color: 'var(--text)',
        }}
        spellCheck={false}
        aria-label="Collaborative live scratchpad"
      />

      {/* Footer status bar */}
      <div
        className="flex items-center justify-between px-3 py-1.5 text-[11px]"
        style={{ borderTop: '1px solid var(--border)', color: 'var(--text-faint)', background: 'var(--surface)' }}
      >
        <span>{wordCount} words · {content.length} chars</span>
        <span>{userCount > 1 ? `Syncing live with ${userCount - 1} peer(s)` : 'Local CRDT ready — peers auto-sync on join'}</span>
      </div>
    </div>
  );
}
