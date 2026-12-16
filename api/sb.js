/**
 * Vercel Edge Proxy for Supabase REST, Storage & Realtime HTTP Broadcast
 * Automatically bypasses regional ISP DNS/TLS blocks on *.supabase.co domains
 * while preserving headers, query params, HTTP methods, and streaming bodies.
 */
export const config = {
  runtime: 'edge',
};

const TARGET_ORIGIN = (
  process.env.VITE_SUPABASE_URL || 'https://fxjmaajktqehnaergnky.supabase.co'
).replace(/\/+$/, '');

const ALLOWED_PREFIXES = [
  'rest/v1/',
  'storage/v1/',
  'realtime/v1/',
  'auth/v1/',
  'functions/v1/',
];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Max-Age': '86400',
};

const STRIPPED_REQ_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'origin',
  'referer',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
]);

export default async function handler(req) {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const incomingUrl = new URL(req.url);
  const rawSbPathParam = incomingUrl.searchParams.get('__sb_path');
  const rawLegacyPathParam = incomingUrl.searchParams.get('path');

  let targetPath = rawSbPathParam || '';
  if (!targetPath && incomingUrl.pathname.startsWith('/api/sb')) {
    targetPath = incomingUrl.pathname.slice('/api/sb'.length);
  }
  if (!targetPath && rawLegacyPathParam) {
    targetPath = rawLegacyPathParam;
  }
  targetPath = targetPath.replace(/^\/+/, '');

  const isAllowed = ALLOWED_PREFIXES.some((prefix) => targetPath.startsWith(prefix));
  if (!isAllowed) {
    return new Response(JSON.stringify({ error: 'Invalid Supabase proxy path' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
    });
  }

  // Strip Vercel's internal rewrite route params so PostgREST never mistakes them for table filters
  const forwardedParams = new URLSearchParams(incomingUrl.searchParams);
  forwardedParams.delete('__sb_path');
  if (rawLegacyPathParam !== null && (rawLegacyPathParam === targetPath || rawLegacyPathParam === `/${targetPath}`)) {
    forwardedParams.delete('path');
  }

  const encodedPath = targetPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const queryString = forwardedParams.toString();
  const targetUrl = `${TARGET_ORIGIN}/${encodedPath}${queryString ? `?${queryString}` : ''}`;

  const headers = new Headers();
  req.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (!STRIPPED_REQ_HEADERS.has(lower) && !lower.startsWith('x-vercel-')) {
      headers.set(key, value);
    }
  });

  try {
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const upstreamResponse = await fetch(targetUrl, {
      method: req.method,
      headers,
      body: hasBody ? req.body : undefined,
      redirect: 'follow',
    });

    const responseHeaders = new Headers(upstreamResponse.headers);
    responseHeaders.set('Access-Control-Allow-Origin', '*');
    responseHeaders.set('Access-Control-Expose-Headers', '*');

    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Upstream request failed';
    return new Response(JSON.stringify({ error: 'Proxy upstream error', message }), {
      status: 502,
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
    });
  }
}
