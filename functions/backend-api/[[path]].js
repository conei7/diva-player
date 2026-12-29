const LEGACY_TUNNEL_KEY = 'quick_tunnel_url';
const PRIMARY_TUNNEL_KEY = 'quick_tunnel_primary_url';
const QUICK_TUNNEL_PATTERN = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i;
const ORIGIN_TIMEOUT_MS = 15_000;
// A cold recommendation under load can take the SBC longer than 15 seconds. Waiting for it lets
// the edge keep the answer, so the next listener with the same seed gets it at once.
const RECOMMENDATION_ORIGIN_TIMEOUT_MS = 40_000;

function configurationError(message) {
  return Response.json({ error: message }, { status: 503 });
}

async function readTunnelRecord(kv, key) {
  if (!kv) return { value: null, metadata: null };
  if (typeof kv.getWithMetadata === 'function') {
    const record = await kv.getWithMetadata(key, { cacheTtl: 60 });
    return {
      value: record?.value ?? null,
      metadata: record?.metadata ?? null,
    };
  }
  return {
    value: await kv.get(key, { cacheTtl: 60 }),
    metadata: null,
  };
}

async function resolveOrigin(env) {
  // One read is enough on a normal day: KV reads have a daily limit on the free plan.
  const primary = (await readTunnelRecord(env.TUNNEL_CONFIG, PRIMARY_TUNNEL_KEY)).value
    || (await readTunnelRecord(env.TUNNEL_CONFIG, LEGACY_TUNNEL_KEY)).value;
  if (!primary || !QUICK_TUNNEL_PATTERN.test(primary)) {
    return { error: 'SBC tunnel is not registered' };
  }
  return { origin: primary };
}

function buildTarget(origin, incoming) {
  const target = new URL(origin);
  target.pathname = incoming.pathname;
  target.search = incoming.search;
  return target;
}

// One IPv6 visitor owns a whole /64, so counting single addresses would not limit anybody.
function visitorKey(ip) {
  if (!ip) return 'pages-anonymous';
  if (!ip.includes(':') || ip.includes('.')) return ip;
  const [head, tail] = ip.split('::').map(part => (part ? part.split(':') : []));
  const groups = tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : head;
  return `${groups.slice(0, 4).join(':')}::/64`;
}

function proxyHeaders(request, env) {
  const headers = new Headers(request.headers);
  headers.delete('host');
  headers.delete('x-diva-client-key');
  headers.delete('x-forwarded-for');
  headers.delete('x-real-ip');
  headers.delete('x-forwarded-proto');
  headers.delete('cf-access-client-id');
  headers.delete('cf-access-client-secret');
  headers.delete('x-diva-origin-role');
  headers.delete('x-diva-standby-state');
  headers.set('x-diva-client-key', visitorKey(request.headers.get('cf-connecting-ip')));
  headers.set('x-diva-pages-proxy', '1');
  headers.delete('x-diva-pages-proxy-key');
  headers.set('x-diva-pages-proxy-key', env.PAGES_PROXY_KEY);
  return headers;
}

function observableResponse(response) {
  const headers = new Headers(response.headers);
  // These values describe the routing decision made by this Function. Never
  // trust or forward identically named headers supplied by an upstream.
  headers.set('X-Diva-Origin-Role', 'primary');
  headers.set('X-Diva-Standby-State', 'missing');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function fetchOrigin(target, init, incomingSignal, timeoutMs = ORIGIN_TIMEOUT_MS) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = incomingSignal
    ? AbortSignal.any([incomingSignal, timeoutSignal])
    : timeoutSignal;
  // Keep the composite signal owned by fetch/Response instead of clearing a
  // timer when only the response headers arrive.  Both the caller abort and
  // the 15-second deadline therefore remain effective while the body streams.
  return fetch(target, { ...init, signal });
}

// The API marks responses that depend only on their URL (recommendations, rankings, search,
// song cards) with a public s-maxage. Keeping them at the edge answers repeated requests
// without the tunnel round trip to the SBC. Everything else is never stored.
const EDGE_CACHEABLE = /(?:^|,)\s*public\s*(?:,|$)/i;
const EDGE_MAX_AGE = /(?:^|,)\s*s-maxage=(\d+)/i;

// Read-only GET endpoints whose answer depends only on the URL, never on the caller. They are
// kept for EDGE_DEFAULT_SECONDS even when an older API sends no cache headers. Personal or
// policy answers (discovery-eligibility, health, playlists) are not listed and never stored.
const EDGE_DEFAULT_SECONDS = 120;
// Recommendations change only when the pipeline publishes a new generation (about daily), and a
// cold one costs the SBC seconds, so they stay longer than the API's own s-maxage asks for.
// Home rechecks every candidate's eligibility itself.
const EDGE_RECOMMENDATION_SECONDS = 600;
const EDGE_RECOMMENDATION_PATHS = /^\/backend-api\/api\/recommend(?:\/(?:audio|similar|producer|metadata))?$/;
const EDGE_SHARED_PATHS = /^\/backend-api\/api\/(?:songs\/(?:search|trending|batch|details|views)|search\/tags)$/;
const EDGE_REFUSED = /(?:^|,)\s*(?:no-store|private|no-cache)\s*(?:,|$)/i;

function edgeLifetime(pathname, response) {
  if (response.status !== 200 || response.headers.has('set-cookie')) return 0;
  const cacheControl = response.headers.get('cache-control') ?? '';
  if (EDGE_REFUSED.test(cacheControl)) return 0;
  if (EDGE_RECOMMENDATION_PATHS.test(pathname)) return EDGE_RECOMMENDATION_SECONDS;
  const maxAge = Number(cacheControl.match(EDGE_MAX_AGE)?.[1] ?? 0);
  if (EDGE_CACHEABLE.test(cacheControl) && maxAge > 0) return Math.min(maxAge, 600);
  return EDGE_SHARED_PATHS.test(pathname) ? EDGE_DEFAULT_SECONDS : 0;
}

function storedCopy(response, seconds) {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', `public, max-age=0, s-maxage=${seconds}`);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function edgeCache() {
  return typeof caches === 'undefined' ? null : caches.default;
}

function withEdgeStatus(response, status) {
  const result = observableResponse(response);
  result.headers.set('X-Diva-Edge-Cache', status);
  return result;
}

export async function onRequest({ request, env, waitUntil }) {
  const incoming = new URL(request.url);
  if (!env.PAGES_PROXY_KEY) return configurationError('Pages proxy authentication is not configured');

  const cache = request.method === 'GET' ? edgeCache() : null;
  // URL-only key: cached responses never depend on the caller's headers.
  const cacheKey = cache ? new Request(incoming.toString(), { method: 'GET' }) : null;
  if (cache) {
    const cached = await cache.match(cacheKey).catch(() => undefined);
    if (cached) return withEdgeStatus(cached, 'hit');
  }

  const resolved = await resolveOrigin(env);
  if (resolved.error) return configurationError(resolved.error);

  const headers = proxyHeaders(request, env);
  const response = await fetchOrigin(buildTarget(resolved.origin, incoming), {
    method: request.method,
    headers,
    body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
    redirect: 'manual',
  }, request.signal, request.method === 'GET' && EDGE_RECOMMENDATION_PATHS.test(incoming.pathname)
    ? RECOMMENDATION_ORIGIN_TIMEOUT_MS
    : ORIGIN_TIMEOUT_MS).catch(() => null);
  if (!response) {
    return observableResponse(Response.json({ error: 'API origin unavailable' }, { status: 502 }));
  }
  const lifetime = cache ? edgeLifetime(incoming.pathname, response) : 0;
  if (lifetime > 0) {
    const stored = cache.put(cacheKey, storedCopy(response.clone(), lifetime)).catch(() => undefined);
    if (typeof waitUntil === 'function') waitUntil(stored);
    return withEdgeStatus(response, 'miss');
  }
  return observableResponse(response);
}
