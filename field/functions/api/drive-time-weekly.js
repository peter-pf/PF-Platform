// Cloudflare Pages Function — POST /api/drive-time/weekly
//
// DRIVE-TIME BETA: Per-employee weekly OT summary for owners.
// Visible to admin/partner ONLY. field_ops never sees this endpoint.
//
// BACKGROUND (Brad 2026-12-02):
//   Drive time counts toward the OT threshold as described in DRIVE-TIME-POLICY-DRAFT.md.
//   The LIVE daily OT engine (timesheet-rollup.mjs) uses a daily-8h rule — DO NOT touch it.
//   This endpoint is a SEPARATE beta-only computed view: given a list of daily report
//   records, it sums onsite hours + drive time per employee per week, flagging any
//   employee whose weekly total exceeds 40h. Owners use this to review payroll impact
//   before full go-live.
//
// REQUEST BODY:
//   {
//     reports: [ { date, crew: [...], travel: [...] }, ... ]
//     // date: ISO date string "YYYY-MM-DD"
//     // crew[i]: { name, hours }  — onsite hours from the daily report
//     // travel[i]: { employeeName, totalMinutes }  — computed drive time
//   }
//
// RESPONSE:
//   {
//     ok: true,
//     weeks: [
//       {
//         weekKey: "2026-W48",         // ISO week key
//         startDate: "2026-11-23",     // Monday of the week (MM/DD/YYYY)
//         endDate:   "2026-11-29",     // Sunday of the week (MM/DD/YYYY)
//         employees: [
//           {
//             name: "Tim Miller",
//             onsiteHours: 40.0,
//             driveHours: 1.5,
//             totalHours: 41.5,
//             overThreshold: true,     // totalHours > 40
//             otHours: 1.5,            // max(0, totalHours - 40)
//           },
//           ...
//         ]
//       },
//       ...
//     ]
//   }
//
// RBAC: field_ops area in middleware; requireArea('field_ops') in handler.
//       Beta gate: admin/partner only (drive_time_beta_v1 key).

import { requireArea } from '../lib/auth.js';

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'private, no-store',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

// Format ISO date as MM/DD/YYYY for display.
function fmtDate(iso) {
  if (!iso) return '';
  const [y, m, d] = String(iso).split('-');
  if (!y || !m || !d) return iso;
  return `${m}/${d}/${y}`;
}

// Compute ISO week key (YYYY-Www) and week bounds (Monday..Sunday) for an ISO date.
function weekInfo(isoDate) {
  const d = new Date(isoDate + 'T12:00:00Z');
  if (isNaN(d.getTime())) return null;
  // Find Monday of the week (day 0 = Sun, 1 = Mon, ..., 6 = Sat)
  const dow = d.getUTCDay(); // 0 = Sunday
  const monday = new Date(d);
  monday.setUTCDate(d.getUTCDate() - ((dow + 6) % 7));
  const sunday = new Date(monday);
  sunday.setUTCDate(monday.getUTCDate() + 6);
  // ISO week number
  const startOfYear = new Date(Date.UTC(monday.getUTCFullYear(), 0, 1));
  const weekNum = Math.ceil(((monday - startOfYear) / 86400000 + startOfYear.getUTCDay() + 1) / 7);
  const weekKey = `${monday.getUTCFullYear()}-W${String(weekNum).padStart(2, '0')}`;
  return {
    weekKey,
    startDate: monday.toISOString().slice(0, 10),
    endDate:   sunday.toISOString().slice(0, 10),
  };
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const session = context.data && context.data.session;

  // Auth gate: requireArea returns 403 for non-field_ops roles.
  const denied = requireArea(session, 'field_ops');
  if (denied) return denied;

  // Beta gate: admin/partner only.
  const kv   = env && env.PF_SCHEDULE;
  let flag   = 'admin_partner';
  if (kv) {
    try {
      const v = await kv.get('drive_time_beta_v1');
      if (v && String(v).trim().toLowerCase() === 'all') flag = 'all';
    } catch (e) {
      console.warn('[drive-time-weekly] KV read failed:', e && e.message);
    }
  }
  if (flag !== 'all' && session && session.role === 'field_ops') {
    return json({ status: 'forbidden', message: 'Drive-time weekly summary is not available yet.' }, 403);
  }
  // Also restrict to admin/partner regardless of KV flag: this is an owner-only view.
  if (session && session.role !== 'admin' && session.role !== 'partner') {
    return json({ status: 'forbidden', message: 'Weekly summary is visible to owners only.' }, 403);
  }

  let body;
  try {
    const text = await request.text();
    if (!text || text.length > 500_000) return json({ status: 'error', message: 'Invalid request.' }, 400);
    body = JSON.parse(text);
  } catch {
    return json({ status: 'error', message: 'Invalid JSON.' }, 400);
  }

  const reports = Array.isArray(body && body.reports) ? body.reports : [];

  // { weekKey -> { weekKey, startDate, endDate, employees: { name -> {onsiteHours, driveMinutes} } } }
  const weekMap = {};

  for (const rep of reports) {
    if (!rep || typeof rep !== 'object') continue;
    const isoDate = String(rep.date || '').trim();
    if (!isoDate) continue;
    const wi = weekInfo(isoDate);
    if (!wi) continue;

    if (!weekMap[wi.weekKey]) {
      weekMap[wi.weekKey] = { weekKey: wi.weekKey, startDate: wi.startDate, endDate: wi.endDate, emp: {} };
    }
    const week = weekMap[wi.weekKey];

    // Add onsite hours from crew array
    const crew = Array.isArray(rep.crew) ? rep.crew : [];
    for (const c of crew) {
      if (!c || !c.name) continue;
      const name = String(c.name).trim();
      if (!name) continue;
      const h = typeof c.hours === 'number' && c.hours >= 0 ? c.hours : 0;
      if (!week.emp[name]) week.emp[name] = { onsiteHours: 0, driveMinutes: 0 };
      week.emp[name].onsiteHours += h;
    }

    // Add drive time from travel array (only entries with totalMinutes)
    const travel = Array.isArray(rep.travel) ? rep.travel : [];
    for (const t of travel) {
      if (!t || !t.employeeName) continue;
      const name = String(t.employeeName).trim();
      if (!name) continue;
      const mins = typeof t.totalMinutes === 'number' && t.totalMinutes >= 0 ? t.totalMinutes : 0;
      if (!week.emp[name]) week.emp[name] = { onsiteHours: 0, driveMinutes: 0 };
      week.emp[name].driveMinutes += mins;
    }
  }

  // Compile output — sort by weekKey, then by name.
  const OT_THRESHOLD = 40;
  const weeks = Object.values(weekMap).sort((a, b) => a.weekKey.localeCompare(b.weekKey)).map((w) => {
    const employees = Object.entries(w.emp).sort(([a], [b]) => a.localeCompare(b)).map(([name, { onsiteHours, driveMinutes }]) => {
      const driveHours   = Math.round((driveMinutes / 60) * 100) / 100;
      const totalHours   = Math.round((onsiteHours + driveHours) * 100) / 100;
      const overThreshold = totalHours > OT_THRESHOLD;
      const otHours      = overThreshold ? Math.round((totalHours - OT_THRESHOLD) * 100) / 100 : 0;
      return { name, onsiteHours: Math.round(onsiteHours * 100) / 100, driveHours, totalHours, overThreshold, otHours };
    });
    return { weekKey: w.weekKey, startDate: fmtDate(w.startDate), endDate: fmtDate(w.endDate), employees };
  });

  return json({ ok: true, weeks });
}
