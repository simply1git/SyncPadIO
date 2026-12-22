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

const STRIPPED_REQ_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'expect',
  'origin',
  'referer',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
]);

const STATIC_ALLOWED_ORIGINS = new Set([
  'https://sync-pad-io.vercel.app',
  'capacitor://localhost',
  'https://localhost',
  ...(process.env.ALLOWED_ORIGIN
    ? process.env.ALLOWED_ORIGIN.split(',').map((o) => o.trim()).filter(Boolean)
    : []),
]);

function resolveAllowedOrigin(req) {
  const origin = req.headers.get('origin');
  if (!origin) return { origin: null, allowed: true };
  if (STATIC_ALLOWED_ORIGINS.has(origin)) return { origin, allowed: true };
  if (/^https:\/\/sync-pad-io-[a-z0-9-]+\.vercel\.app$/i.test(origin)) {
    return { origin, allowed: true };
  }
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
    return { origin, allowed: true };
  }
  return { origin, allowed: false };
}

function buildCorsHeaders(allowedOrigin) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Expose-Headers': '*',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (allowedOrigin) {
    headers['Access-Control-Allow-Origin'] = allowedOrigin;
  }
  return headers;
}

export default async function handler(req) {
  const { origin: reqOrigin, allowed } = resolveAllowedOrigin(req);
  if (!allowed) {
    return new Response(JSON.stringify({ error: 'Origin not allowed' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json', Vary: 'Origin' },
    });
  }
  const corsHeaders = buildCorsHeaders(reqOrigin);

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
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
      headers: { 'Content-Type': 'application/json', ...corsHeaders },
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
    responseHeaders.delete('access-control-allow-origin');
    responseHeaders.delete('access-control-expose-headers');
    Object.entries(corsHeaders).forEach(([key, value]) => {
      responseHeaders.set(key, value);
    });

    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Upstream request failed';
    return new Response(JSON.stringify({ error: 'Proxy upstream error', message }), {
      status: 502,
      headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  }
}
