// Drive-Time Router — thin provider wrapper around the Google Maps Routes API.
//
// WHY THIS FILE EXISTS:
//   The business logic for fetching a route lives here, isolated from the HTTP
//   handler. This makes it easy to swap providers (e.g. HERE Maps, Mapbox) in
//   the future, and makes the cache layer independently testable.
//
// SECURITY:
//   The API key is consumed from env.GOOGLE_MAPS_API_KEY SERVER-SIDE ONLY.
//   It is NEVER serialised into a response body, logged, or sent to the client.
//
// CACHING:
//   Routes are cached in Cloudflare KV (env.PF_SCHEDULE) with a 30-day TTL.
//   Cache key: dtcache:{first-16-chars-of-sha256-hex(lower(origin)+"||"+lower(dest))}
//   Same route with minor address formatting differences hits the same key.
//   Cache hit: returns {ok:true, cached:true, routeMiles, routeMinutes}
//   Cache miss: calls Google, stores result, returns {ok:true, cached:false, ...}
//
// BUFFER (applied by the CALLER, not here):
//   home_to_job / job_to_home: +30 min buffer
//   job_to_job: no buffer
//   The router returns raw routeMinutes; the caller adds the buffer and sets
//   bufferMinutes + totalMinutes in the payload it stores on the report.

const GOOGLE_ROUTES_URL =
  'https://routes.googleapis.com/directions/v2:computeRoutes';

const KV_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

// Normalise an address string for cache-key hashing.
function normalise(addr) {
  return String(addr || '').trim().toLowerCase();
}

// Compute a short hex string from a cache-key string using SHA-256.
// Returns the first 16 hex chars of the digest.
// Uses crypto.subtle (available in CF Workers and modern Node.js).
async function shortHash(s) {
  const encoded = new TextEncoder().encode(s);
  const buf = await crypto.subtle.digest('SHA-256', encoded);
  const bytes = new Uint8Array(buf);
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return hex.slice(0, 16);
}

// Build the KV cache key for a (origin, destination) pair.
export async function cacheKey(origin, destination) {
  const s = normalise(origin) + '||' + normalise(destination);
  const h = await shortHash(s);
  return 'dtcache:' + h;
}

// Fetch a route. Returns one of:
//   {ok:true, routeMiles, routeMinutes, cached, cacheKey}  — success
//   {ok:false, fallback:true, reason:'no_api_key'}          — key missing
//   {ok:false, fallback:true, reason:'google_error'}        — Google returned non-2xx
//   {ok:false, fallback:true, reason:'no_route'}            — Google returned no routes
//
// Arguments:
//   origin      — full street address string
//   destination — full street address string
//   apiKey      — env.GOOGLE_MAPS_API_KEY
//   kv          — env.PF_SCHEDULE (optional; skip cache if null)
export async function fetchRoute(origin, destination, apiKey, kv) {
  if (!apiKey) {
    console.warn('[drive-time-router] GOOGLE_MAPS_API_KEY not set');
    return { ok: false, fallback: true, reason: 'no_api_key' };
  }

  const ck = await cacheKey(origin, destination);

  // --- cache hit ---
  if (kv) {
    try {
      const cached = await kv.get(ck);
      if (cached) {
        const hit = JSON.parse(cached);
        if (hit && typeof hit.routeMinutes === 'number' && typeof hit.routeMiles === 'number') {
          return { ok: true, routeMiles: hit.routeMiles, routeMinutes: hit.routeMinutes, cached: true, cacheKey: ck };
        }
      }
    } catch (e) {
      // KV read failure — log and fall through to a live fetch
      console.warn('[drive-time-router] KV read failed:', e && e.message);
    }
  }

  // --- live Google call ---
  let res;
  try {
    res = await fetch(GOOGLE_ROUTES_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters',
      },
      body: JSON.stringify({
        origin:      { address: origin },
        destination: { address: destination },
        travelMode:  'DRIVE',
        computeAlternativeRoutes: false,
        routingPreference: 'TRAFFIC_UNAWARE',
      }),
    });
  } catch (e) {
    // Network failure (e.g. CF Worker can't reach Google)
    console.error('[drive-time-router] fetch failed:', e && e.message);
    return { ok: false, fallback: true, reason: 'google_error' };
  }

  if (!res.ok) {
    // Log status code only — no key in log
    console.error('[drive-time-router] Google returned', res.status);
    return { ok: false, fallback: true, reason: 'google_error' };
  }

  let data;
  try {
    data = await res.json();
  } catch (e) {
    console.error('[drive-time-router] JSON parse failed');
    return { ok: false, fallback: true, reason: 'google_error' };
  }

  if (!data || !Array.isArray(data.routes) || !data.routes[0]) {
    console.warn('[drive-time-router] no routes in response');
    return { ok: false, fallback: true, reason: 'no_route' };
  }

  const route = data.routes[0];
  const distanceMeters = route.distanceMeters;
  const durationStr    = route.duration; // e.g. "1230s"

  // Duration comes back as a string like "1230s"
  const durationSeconds = typeof durationStr === 'string'
    ? parseInt(durationStr.replace(/[^0-9]/g, ''), 10)
    : (typeof durationStr === 'number' ? durationStr : NaN);

  if (!isFinite(distanceMeters) || !isFinite(durationSeconds)) {
    console.warn('[drive-time-router] unexpected fields in route:', JSON.stringify(route).slice(0, 200));
    return { ok: false, fallback: true, reason: 'no_route' };
  }

  const routeMiles   = Math.round((distanceMeters / 1609.344) * 10) / 10;
  const routeMinutes = Math.ceil(durationSeconds / 60);

  // --- cache miss: store result ---
  if (kv) {
    try {
      await kv.put(ck, JSON.stringify({ routeMiles, routeMinutes }), { expirationTtl: KV_TTL_SECONDS });
    } catch (e) {
      // Non-fatal: we have the answer; failing to cache it just means we'll
      // call Google again next time.
      console.warn('[drive-time-router] KV write failed:', e && e.message);
    }
  }

  return { ok: true, routeMiles, routeMinutes, cached: false, cacheKey: ck };
}
