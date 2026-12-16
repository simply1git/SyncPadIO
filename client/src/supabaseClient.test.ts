import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  supabaseUrl,
  rewriteSupabaseUrlToProxy,
  fetchWithSupabaseFallback,
  activateProxyFallback,
  isProxyFallbackActive,
} from './supabaseClient';

describe('Supabase Client ISP-Block Failover', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rewrites direct supabase.co URLs cleanly to same-origin /api/sb proxy', () => {
    const target = `${supabaseUrl}/rest/v1/rooms?select=id&limit=1`;
    const rewritten = rewriteSupabaseUrlToProxy(target);
    expect(rewritten).toContain('/api/sb/rest/v1/rooms?select=id&limit=1');
    expect(rewritten.startsWith('http')).toBe(true);
  });

  it('leaves non-supabase external URLs untouched', () => {
    const externalUrl = 'https://example.com/data.json';
    expect(rewriteSupabaseUrlToProxy(externalUrl)).toBe(externalUrl);
  });

  it('automatically fails over to /api/sb proxy when direct supabase.co fetch throws network/CORS error', async () => {
    const targetUrl = `${supabaseUrl}/rest/v1/snippets?select=*`;
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response(JSON.stringify([{ id: '1' }]), { status: 200 }));

    const res = await fetchWithSupabaseFallback(targetUrl);
    expect(res.status).toBe(200);
    expect(isProxyFallbackActive()).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(String(fetchSpy.mock.calls[1][0])).toContain('/api/sb/rest/v1/snippets?select=*');
  });

  it('routes directly through /api/sb once proxy fallback is active', async () => {
    activateProxyFallback();
    const targetUrl = `${supabaseUrl}/rest/v1/rooms?id=eq.TEST99`;
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('[]', { status: 200 }));

    const res = await fetchWithSupabaseFallback(targetUrl);
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0][0])).toContain('/api/sb/rest/v1/rooms?id=eq.TEST99');
  });

  it('Vercel Edge proxy strips __sb_path and path rewrite params before forwarding to Supabase', async () => {
    // @ts-expect-error importing JS edge handler directly for regression coverage
    const { default: edgeHandler } = await import('../../api/sb.js');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('[]', { status: 200 }));

    const incoming = new Request(
      'https://sync-pad-io.vercel.app/api/sb?__sb_path=rest/v1/rooms&path=rest/v1/rooms&select=id,last_activity,status&id=eq.LBMH99'
    );
    const res = await edgeHandler(incoming);
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const forwardedUrl = String(fetchSpy.mock.calls[0][0]);
    expect(forwardedUrl).toBe(
      `${supabaseUrl}/rest/v1/rooms?select=id%2Clast_activity%2Cstatus&id=eq.LBMH99`
    );
    expect(forwardedUrl).not.toContain('__sb_path');
    expect(forwardedUrl).not.toContain('&path=');
  });
});
