import { createClient } from '@supabase/supabase-js';

// Default public backend credentials (active project)
const DEFAULT_SUPABASE_URL = 'https://fxjmaajktqehnaergnky.supabase.co';
const DEFAULT_SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZ4am1hYWprdHFlaG5hZXJnbmt5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzc3MDU0MTksImV4cCI6MjA5MzI4MTQxOX0.ZQq6ajWmjHTnQRu4347FN_Vy5B0-n5RVsG3ms0W9Nhg';
const PROXY_FALLBACK_KEY = 'syncpad_sb_proxy_active';
const DIRECT_CONNECT_TIMEOUT_MS = 4500;
const FALLBACK_PUBLIC_APP_ORIGIN = 'https://sync-pad-io.vercel.app';

let supabaseUrl = import.meta.env.VITE_SUPABASE_URL || DEFAULT_SUPABASE_URL;

// Auto-fix URL if user accidentally included /rest/v1
if (supabaseUrl.endsWith('/rest/v1')) {
  supabaseUrl = supabaseUrl.replace('/rest/v1', '');
} else if (supabaseUrl.endsWith('/rest/v1/')) {
  supabaseUrl = supabaseUrl.replace('/rest/v1/', '');
}
supabaseUrl = supabaseUrl.replace(/\/+$/, '');

// If placeholder was left in .env, fallback to default active backend
if (!supabaseUrl || supabaseUrl.includes('your-project')) {
  supabaseUrl = DEFAULT_SUPABASE_URL;
}

let supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY;
if (!supabaseAnonKey || supabaseAnonKey.includes('your-anon-key')) {
  supabaseAnonKey = DEFAULT_SUPABASE_ANON_KEY;
}

// Always configured with either custom or default backend
export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

let proxyFallbackActive = false;
try {
  if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem(PROXY_FALLBACK_KEY) === '1') {
    proxyFallbackActive = true;
  }
} catch {
  // Ignored
}

export function isProxyFallbackActive(): boolean {
  return proxyFallbackActive;
}

export function activateProxyFallback(): void {
  if (proxyFallbackActive) return;
  proxyFallbackActive = true;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(PROXY_FALLBACK_KEY, '1');
    }
  } catch {
    // Ignored
  }
  if (import.meta.env.DEV) {
    console.info('[Supabase] Direct access blocked or timed out; routing HTTP requests via /api/sb proxy.');
  }
}

export function getProxyBaseUrl(): string {
  if (typeof window !== 'undefined' && window.location?.protocol?.startsWith('http')) {
    return `${window.location.origin}/api/sb`;
  }
  return `${FALLBACK_PUBLIC_APP_ORIGIN}/api/sb`;
}

export function rewriteSupabaseUrlToProxy(url: string): string {
  if (!url) return url;
  if (url.startsWith(supabaseUrl)) {
    return `${getProxyBaseUrl()}${url.slice(supabaseUrl.length)}`;
  }
  if (url.startsWith(DEFAULT_SUPABASE_URL)) {
    return `${getProxyBaseUrl()}${url.slice(DEFAULT_SUPABASE_URL.length)}`;
  }
  return url;
}

export function getEffectiveSupabaseHttpBase(): string {
  return proxyFallbackActive ? getProxyBaseUrl() : supabaseUrl;
}

function isSupabaseTargetUrl(url: string): boolean {
  return url.startsWith(supabaseUrl) || url.startsWith(DEFAULT_SUPABASE_URL);
}

/**
 * Resilient fetch that detects ISP/DNS blocking (CORS failures, TCP resets,
 * or 4.5s SYN blackholes) on *.supabase.co and transparently fails over
 * to same-origin /api/sb Edge proxy for the remainder of the session.
 */
export async function fetchWithSupabaseFallback(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

  if (!isSupabaseTargetUrl(urlStr)) {
    return fetch(input, init);
  }

  // If failover already active for this session, go straight through Edge proxy (0ms wasted)
  if (proxyFallbackActive) {
    const proxiedUrl = rewriteSupabaseUrlToProxy(urlStr);
    return fetch(proxiedUrl, init);
  }

  const callerSignal = init?.signal;
  if (callerSignal?.aborted) {
    return fetch(input, init);
  }

  const timeoutController = new AbortController();
  const onCallerAbort = () => timeoutController.abort();
  if (callerSignal) {
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  // Large binary storage uploads/downloads may legitimately take longer than 4.5s; only apply quick race to REST/API or initial probe
  const isStorageTransfer = urlStr.includes('/storage/v1/object/');
  const timer = !isStorageTransfer
    ? setTimeout(() => timeoutController.abort(), DIRECT_CONNECT_TIMEOUT_MS)
    : null;

  try {
    const res = await fetch(input, { ...init, signal: timeoutController.signal });
    return res;
  } catch (err) {
    if (callerSignal?.aborted) {
      throw err;
    }

    // Activate same-origin Edge proxy and immediately retry
    activateProxyFallback();
    const proxiedUrl = rewriteSupabaseUrlToProxy(urlStr);
    return fetch(proxiedUrl, init);
  } finally {
    if (timer) clearTimeout(timer);
    if (callerSignal) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }
}

export const isAuthRlsV3Enabled = import.meta.env.VITE_AUTH_RLS_V3 !== 'false';

// Create client with validation (disable auth persistence unless RLS V3 anonymous auth is enabled)
const dummyStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {}
};

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    persistSession: isAuthRlsV3Enabled,
    autoRefreshToken: isAuthRlsV3Enabled,
    ...(isAuthRlsV3Enabled ? {} : { storage: dummyStorage }),
  },
  global: {
    fetch: fetchWithSupabaseFallback,
  }
});

/**
 * Ensures an anonymous Supabase Auth JWT exists when VITE_AUTH_RLS_V3=true.
 * No-op under legacy V2 open-anon RLS.
 */
export async function ensureAnonymousAuth(): Promise<string | null> {
  if (!isAuthRlsV3Enabled) return null;
  try {
    const { data: sessionData } = await supabase.auth.getSession();
    if (sessionData.session?.user?.id) return sessionData.session.user.id;
    const { data, error } = await supabase.auth.signInAnonymously();
    if (error || !data.user) return null;
    return data.user.id;
  } catch {
    return null;
  }
}

export async function getActiveAuthBearerToken(): Promise<string> {
  if (isAuthRlsV3Enabled) {
    try {
      const { data } = await supabase.auth.getSession();
      if (data.session?.access_token) return data.session.access_token;
      await ensureAnonymousAuth();
      const { data: refreshed } = await supabase.auth.getSession();
      if (refreshed.session?.access_token) return refreshed.session.access_token;
    } catch {
      // Fall back to anon key if auth session unavailable
    }
  }
  return supabaseAnonKey;
}

export async function ensureRoomMembership(
  roomId: string,
  role: 'creator' | 'member'
): Promise<boolean> {
  if (!isAuthRlsV3Enabled) return true;
  const uid = await ensureAnonymousAuth();
  if (!uid) return false;
  // ignoreDuplicates avoids triggering an UPDATE policy that room_members intentionally omits
  const { error } = await supabase.from('room_members').upsert(
    { room_id: roomId.toUpperCase(), user_id: uid, role },
    { onConflict: 'room_id,user_id', ignoreDuplicates: true }
  );
  return !error;
}

export async function checkRoomExistsV3(roomId: string): Promise<boolean | null> {
  if (!isAuthRlsV3Enabled) return null;
  const { data, error } = await supabase.rpc('room_exists', {
    target_room_id: roomId.toUpperCase(),
  });
  if (error) return null;
  return Boolean(data);
}

// Export raw config for XHR-based uploads (progress tracking)
export { supabaseUrl, supabaseAnonKey };
