// Cloudflare Pages Function — POST /api/drive-time/weekly
//
// DRIVE-TIME BETA: Per-employee weekly OT summary for owners.
// Visible to admin/partner ONLY. field_ops never sees this endpoint.
//
// OT RULES (Brad 2026-12-03 — see drive-time-ot.js for authoritative algorithm):
//   - Onsite hours over 8/day → daily OT at 1.5x.
//   - Drive time is straight time, does NOT count toward daily 8h.
//   - Weekly threshold: once straight-time hours (onsite ≤8/day + all drive)
//     reach 40 in a PF week (Sunday–Saturday), further hours are OT.
//   - No double-count: daily onsite OT hours excluded from weekly 40h accumulator.
//   - Hourly only. Salaried employees (hourly=false in KV) are excluded.
//
// PAY-TYPE FLAG:
//   Stored alongside home address in KV key `employee_home_addr:name:{name}`:
//     { address, hourly: true|false, updatedBy, updatedAt }
//   Default: hourly = true (assumed hourly if no KV entry exists).
//   Admin sets it via GET/PATCH /api/drive-time/addresses on the field portal (admin/partner only).
//
// REQUEST BODY:
//   {
//     reports: [
//       {
//         date:   "YYYY-MM-DD",
//         crew:   [ { name: string, hours: number } ],      // onsite hours
//         travel: [ { employeeName: string, totalMinutes: number } ] // drive time
//       }, ...
//     ]
//   }
//
// RESPONSE:
//   {
//     ok: true,
//     weeks: [
//       {
//         weekKey:   "2026-11-22",          // ISO date of Sunday that starts the week
//         startDate: "11/22/2026",          // Sunday (MM/DD/YYYY)
//         endDate:   "11/28/2026",          // Saturday (MM/DD/YYYY)
//         employees: [
//           {
//             name:           "Tim Miller",
//             hourly:         true,
//             onsiteStraight: 40.0,   // onsite hours at straight time
//             onsiteDailyOt:  0.0,    // onsite hours over 8/day (daily OT)
//             driveStraight:  0.0,    // drive hours at straight time
//             weeklyFortyOt:  2.0,    // hours over 40 weekly threshold
//             totalStraight:  40.0,
//             totalOt:        2.0,
//             totalHours:     42.0,
//           },
//           ...
//         ]
//       }, ...
//     ]
//   }
//
// RBAC: field_ops area in auth.js middleware; in-handler beta gate restricts
// further to admin/partner only.

import { requireArea } from '../lib/auth.js';
import { weekBounds, computeWeeklyOt } from '../lib/drive-time-ot.js';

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
  const p = String(iso).split('-');
  return p.length === 3 ? `${p[1]}/${p[2]}/${p[0]}` : iso;
}

// Look up an employee's hourly flag and address entry from KV.
// Returns true (hourly) unless the KV entry explicitly sets hourly: false.
// Default is true — when no KV entry exists the employee is assumed hourly.
async function isHourly(name, kv) {
  if (!kv || !name) return true;  // default: hourly
  try {
    const raw = await kv.get('employee_home_addr:name:' + String(name).trim());
    if (raw) {
      const entry = JSON.parse(raw);
      if (entry && entry.hourly === false) return false;
    }
  } catch (e) {
    console.warn('[drive-time-weekly] KV hourly lookup failed:', e && e.message);
  }
  return true;  // default hourly
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const session = context.data && context.data.session;

  // Middleware RBAC gate
  const denied = requireArea(session, 'field_ops');
  if (denied) return denied;

  // Beta gate + owner-only restriction (admin/partner)
  const kv  = env && env.PF_SCHEDULE;
  let flag  = 'admin_partner';
  if (kv) {
    try {
      const v = await kv.get('drive_time_beta_v1');
      if (v && String(v).trim().toLowerCase() === 'all') flag = 'all';
    } catch (e) {
      console.warn('[drive-time-weekly] KV flag read failed:', e && e.message);
    }
  }
  if (flag !== 'all' && session && session.role === 'field_ops') {
    return json({ status: 'forbidden', message: 'Drive-time weekly summary not available yet.' }, 403);
  }
  if (session && session.role !== 'admin' && session.role !== 'partner') {
    return json({ status: 'forbidden', message: 'Weekly summary is visible to owners only.' }, 403);
  }

  // Parse body
  let body;
  try {
    const text = await request.text();
    if (!text || text.length > 500_000) return json({ status: 'error', message: 'Invalid request.' }, 400);
    body = JSON.parse(text);
  } catch {
    return json({ status: 'error', message: 'Invalid JSON.' }, 400);
  }

  const reports = Array.isArray(body && body.reports) ? body.reports : [];

  // ---------------------------------------------------------------------------
  // Build per-week, per-employee, per-day buckets.
  //
  // Structure:
  //   weekMap[weekKey] = {
  //     weekKey, startDate, endDate,
  //     empDays: { employeeName: { [isoDate]: { onsiteHours, driveHours } } }
  //   }
  // ---------------------------------------------------------------------------
  const weekMap = {};

  for (const rep of reports) {
    if (!rep || typeof rep !== 'object') continue;
    const isoDate = String(rep.date || '').trim();
    if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) continue;

    const wb = weekBounds(isoDate);
    if (!wb) continue;

    if (!weekMap[wb.weekKey]) {
      weekMap[wb.weekKey] = { weekKey: wb.weekKey, startDate: wb.startDate, endDate: wb.endDate, empDays: {} };
    }
    const week = weekMap[wb.weekKey];

    // Accrue onsite hours for each crew member
    const crew = Array.isArray(rep.crew) ? rep.crew : [];
    for (const c of crew) {
      if (!c || !c.name) continue;
      const name = String(c.name).trim();
      if (!name) continue;
      const h = typeof c.hours === 'number' && c.hours >= 0 ? c.hours : 0;
      if (!week.empDays[name]) week.empDays[name] = {};
      if (!week.empDays[name][isoDate]) week.empDays[name][isoDate] = { onsiteHours: 0, driveHours: 0 };
      week.empDays[name][isoDate].onsiteHours += h;
    }

    // Accrue drive hours (totalMinutes → hours) for each travel entry
    const travel = Array.isArray(rep.travel) ? rep.travel : [];
    for (const t of travel) {
      if (!t || !t.employeeName) continue;
      const name = String(t.employeeName).trim();
      if (!name) continue;
      const mins = typeof t.totalMinutes === 'number' && t.totalMinutes >= 0 ? t.totalMinutes : 0;
      const hrs  = mins / 60;
      if (!week.empDays[name]) week.empDays[name] = {};
      if (!week.empDays[name][isoDate]) week.empDays[name][isoDate] = { onsiteHours: 0, driveHours: 0 };
      week.empDays[name][isoDate].driveHours += hrs;
    }
  }

  // ---------------------------------------------------------------------------
  // Build the response weeks, applying the OT algorithm per employee.
  // Skip salaried employees (hourly=false in KV). Parallel KV lookups per week.
  // ---------------------------------------------------------------------------
  const sortedWeekKeys = Object.keys(weekMap).sort();
  const weeks = [];

  for (const wk of sortedWeekKeys) {
    const w = weekMap[wk];
    const empNames = Object.keys(w.empDays).sort();

    // Parallel KV lookups for all employees in this week
    const hourlyFlags = await Promise.all(empNames.map((name) => isHourly(name, kv)));

    const employees = [];
    for (let i = 0; i < empNames.length; i++) {
      const name    = empNames[i];
      const hourly  = hourlyFlags[i];
      if (!hourly) continue;  // skip salaried employees

      // Build sorted day list for the OT algorithm
      const dayList = Object.keys(w.empDays[name]).sort().map((d) => ({
        date:        d,
        onsiteHours: w.empDays[name][d].onsiteHours,
        driveHours:  w.empDays[name][d].driveHours,
      }));

      const ot = computeWeeklyOt(dayList);

      employees.push({
        name,
        hourly,
        onsiteStraight: ot.onsiteStraight,
        onsiteDailyOt:  ot.onsiteDailyOt,
        driveStraight:  ot.driveStraight,
        weeklyFortyOt:  ot.weeklyFortyOt,
        totalStraight:  ot.totalStraight,
        totalOt:        ot.totalOt,
        totalHours:     ot.totalHours,
      });
    }

    weeks.push({
      weekKey:   w.weekKey,
      startDate: fmtDate(w.startDate),  // MM/DD/YYYY
      endDate:   fmtDate(w.endDate),
      employees,
    });
  }

  return json({ ok: true, weeks });
}
