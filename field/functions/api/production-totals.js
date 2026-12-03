// Cloudflare Pages Function -- GET /api/production-totals?job=NN-NNN
//
// Returns cumulative production totals (qty + LF) across all SUBMITTED daily
// reports for a given job, broken down by scope (ap / ri / hp).  Also reads the
// optional design quantities KV key so the client can show percent-complete.
//
// ZERO financials — only operational counts (piers, LF) and design targets.
//
// RBAC: field_ops area (admin/partner/business_dev/field_ops). The handler also
// calls requireArea so a rogue request without the middleware still gets 403.
//
// KV keys read:
//   daily_reports_v1          — submitted daily reports for the job
//   design_quantities_v1      — optional: {"NN-NNN":{"ap":{qty,lf},"ri":{...},...}}
//
// Response shape:
//   { ok:true, job:'NN-NNN',
//     totals: { ap:{qty,lf}, ri:{qty,lf}, hp:{qty,lf} },
//     design: { ap:{qty,lf}, ri:{qty,lf}, hp:{qty,lf} } | null }
//
// Backward compat: legacy reports that have only columnsInstalled/lfInstalled
// (no production array) are counted as AP scope.

import { requireArea } from '../lib/auth.js';
import { listReports } from '../lib/daily-report-store.js';

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'private, no-store',
};

export async function onRequestGet(context) {
  const { env, request } = context;

  const session = context.data && context.data.session;
  const denied = requireArea(session, 'field_ops');
  if (denied) return denied;

  const url = new URL(request.url);
  const job = String(url.searchParams.get('job') || '').trim().slice(0, 20);
  if (!job) {
    return new Response(
      JSON.stringify({ ok: false, error: 'job parameter required' }),
      { status: 400, headers: JSON_HEADERS },
    );
  }

  // ── 1. Sum production across submitted daily reports ────────────────────
  const { reports } = await listReports(env, { projectId: job });

  const SCOPES = ['ap', 'ri', 'hp'];
  const totals = { ap: { qty: 0, lf: 0 }, ri: { qty: 0, lf: 0 }, hp: { qty: 0, lf: 0 } };

  for (const r of reports) {
    // Only submitted (sent) reports count toward job-to-date
    if (r.status !== 'sent') continue;

    if (Array.isArray(r.production) && r.production.length > 0) {
      // New format: production array
      for (const p of r.production) {
        const sc = String(p.scope || '').toLowerCase();
        if (!totals[sc]) continue;
        totals[sc].qty += (typeof p.qty === 'number' ? p.qty : 0);
        totals[sc].lf  += (typeof p.lf  === 'number' ? p.lf  : 0);
      }
    } else {
      // Backward compat: legacy columnsInstalled / lfInstalled → count as AP
      const qty = (typeof r.columnsInstalled === 'number') ? r.columnsInstalled : 0;
      const lf  = (typeof r.lfInstalled === 'number')      ? r.lfInstalled : 0;
      totals.ap.qty += qty;
      totals.ap.lf  += lf;
    }
  }

  // Round LF totals to 1 decimal (matches the storage precision)
  for (const sc of SCOPES) {
    totals[sc].lf = Math.round(totals[sc].lf * 10) / 10;
  }

  // ── 2. Read optional design quantities from KV ───────────────────────────
  let design = null;
  try {
    const raw = await env.PF_SCHEDULE.get('design_quantities_v1');
    if (raw) {
      const all = JSON.parse(raw);
      if (all && typeof all === 'object' && all[job]) {
        design = all[job];
      }
    }
  } catch (_) {
    // KV miss or parse error — design remains null; client shows to-date only
  }

  return new Response(
    JSON.stringify({ ok: true, job, totals, design }),
    { status: 200, headers: JSON_HEADERS },
  );
}
