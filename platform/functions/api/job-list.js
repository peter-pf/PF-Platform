// Cloudflare Pages Function -- GET /api/job-list
//
// Assembly-Line Phase 1: Single-source job list endpoint.
//
// PURPOSE
//   Returns the field-safe, money-stripped job list for all awarded projects.
//   This is the platform side of the single-source job record introduced in
//   Phase 1. The field portal reads the same data directly from the shared KV
//   key (job_list_field_v1) that this endpoint also reads from.
//
// DATA SOURCE (priority order)
//   1. KV  job_list_field_v1  — written by sync/build-project-records.py
//          --publish-field-list. No TTL: persists until the next sync run.
//          Format: JSON array of { number, name, city_state, discipline, scope, stage }.
//   2. Fallback: data/job-list-field.js (window.PF_JOB_LIST_FIELD, bundled at deploy).
//      Used when KV is unavailable (env.PF_SCHEDULE binding missing, etc.).
//
// SECURITY
//   - Behind _middleware.js: no pf_session -> 401 before this handler runs.
//   - Handler calls requireArea(session, 'field_ops') (admin/partner/business_dev).
//     NOTE: platform middleware only admits OFFICE_ROLES, so field_ops portal
//     sessions (which are pf-field domain cookies) never reach this endpoint.
//     This endpoint is for PLATFORM users viewing the job list.
//   - ZERO financials: no contract values, bid prices, GC contact details.
//   - Response is private, no-store (never cached by shared CDN).
//
// FIELD PORTAL
//   The pf-field Workers read job_list_field_v1 KV directly (same namespace).
//   They do not call this endpoint. The pf-field portal has no cross-domain
//   path to the platform. KV is the shared bus between the two deployments.
//
// USAGE
//   GET /api/job-list            -- returns all awarded jobs (field-safe)
//   GET /api/job-list?stage=all  -- (future) return all stages including bidding

import { requireArea } from '../lib/auth.js';

const KV_KEY = 'job_list_field_v1';

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'private, no-store',
};

// Money fields that must never appear in a field-safe response.
// Defensive — these should not be in the KV payload at all; this is a belt-and-
// suspenders strip in case the KV payload was written by a buggy sync version.
//
// GC contact fields (gc_contact, gc_email, gc_phone, gc_name) are intentionally
// NOT in this regex. Brad approved showing GC site contact to the field crew
// starting in Phase 4. The KV payload does not include them yet (Phase 1 strips
// them in CONTACT_DETAIL_FIELDS in build-project-records.py); when Phase 4 adds
// them, this endpoint will pass them through to field_ops without change.
const MONEY_FIELD_RE = /contract_value|bid_total_value|prelim_design_fee|value\b|tax\b/i;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

// Defensive strip: remove any key that looks like a money field.
function stripMoneyFields(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  const out = {};
  for (const [k, v] of Object.entries(entry)) {
    if (MONEY_FIELD_RE.test(k)) continue;
    out[k] = v;
  }
  return out;
}

// Load the job list from KV, falling back to an empty array on any error.
async function loadFromKV(env) {
  if (!env.PF_SCHEDULE) return null;
  try {
    const raw = await env.PF_SCHEDULE.get(KV_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    return null;
  } catch (_err) {
    console.error('[job-list] KV read error:', _err && _err.message);
    return null;
  }
}

export async function onRequestGet(context) {
  const { env } = context;
  const session = context.data && context.data.session;

  // Auth gate: field_ops area (admin, partner, business_dev on this platform).
  const denied = requireArea(session, 'field_ops');
  if (denied) return denied;

  try {
    // 1. KV source (written by sync/build-project-records.py --publish-field-list).
    let jobs = await loadFromKV(env);

    // 2. Bundled fallback: window.PF_JOB_LIST_FIELD from data/job-list-field.js.
    //    That file is a static asset and not importable in CF Pages Functions.
    //    Callers that need a static fallback should read the data file directly.
    //    For this endpoint we serve an honest empty array with a flag so the
    //    caller knows the KV feed is not yet populated.
    const fromKV = jobs !== null;

    if (!jobs) {
      return json({
        ok:      true,
        jobs:    [],
        source:  'empty',
        note:    (
          'KV job_list_field_v1 is empty or not yet populated. ' +
          'Run: python3 platform/sync/build-project-records.py --publish-field-list'
        ),
      });
    }

    // Defensive strip of any money fields that should never be here.
    jobs = jobs.map(stripMoneyFields);

    return json({
      ok:     true,
      jobs,
      count:  jobs.length,
      source: fromKV ? 'kv' : 'static',
    });

  } catch (err) {
    console.error('[job-list] error:', err);
    return json({ ok: false, status: 'error', message: 'Internal error.' }, 500);
  }
}
