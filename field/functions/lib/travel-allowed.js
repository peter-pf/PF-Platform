// Shared travel-enabled predicate.
//
// travelAllowed(env, session) -> Promise<boolean>
//   admin / partner -> always true (owners may always use drive-time).
//   all other authenticated roles -> true only when KV key
//   'drive_time_beta_v1' is exactly 'all'.
//
// Fail-safe: KV unavailable -> false for non-owners (fail-closed, not fail-open).
//
// Used by:
//   api/drive-time.js        — gate on the POST endpoint
//   api/daily-report.js      — strip / keep travel on save
//   api/field-lists.js       — expose travelEnabled flag to the client form
//
// Never returns undefined — always a boolean so callers can rely on !travelAllowed.

export async function travelAllowed(env, session) {
  const role = session && session.role;

  // Owners always have travel enabled.
  if (role === 'admin' || role === 'partner') return true;

  // All other roles: consult the KV flag.
  const kv = env && env.PF_SCHEDULE;
  if (!kv) return false;
  try {
    const v = await kv.get('drive_time_beta_v1');
    return !!(v && String(v).trim().toLowerCase() === 'all');
  } catch (e) {
    // KV unavailable — fail safe to restricted mode.
    console.warn('[travel-allowed] KV read failed:', e && e.message);
    return false;
  }
}
