// Cloudflare Pages Function -- /api/signoff
//
// PUBLIC endpoint (no session required). Authenticated by a per-employee,
// per-day token that was emailed to the employee when their report was submitted.
//
// Two-token design (see SIGNOFF-DATA-CONTRACT.md):
//   Initial link token  -> SHA-256 stored as token_hash in crew_signoffs
//   Reminder link token -> stored plain as reminder_token (daemon reads it)
//
// GET  /api/signoff?t=<token>
//   Returns the employee's day data (onsite hours, travel, per diem, activities).
//   Shows ONLY that employee's own day. Never exposes another employee's data,
//   home addresses, or financial information.
//   Responses: 200 (pending), 200 (already actioned), 404 (token not found).
//
// POST /api/signoff
//   Body: { token, action: 'agreed'|'disputed', note: '' }
//   Updates D1 and the daily report KV record.
//   Dispute: emails the report submitter + cc all 3 owners.
//   Rate-limiting: D1 handles natural rate-limiting via unique tokens.
//
// RBAC: exempt from session auth (see _middleware.js PUBLIC_PATHS / AUTH_ENDPOINTS
//       and areaForPath '/api/signoff' -> 'public').

import { graphConfigured, getGraphToken } from '../lib/graph.js';
import { loadReportById, upsertReport }   from '../lib/daily-report-store.js';
import {
  loadByToken, updateSignoff,
} from '../lib/signoff.js';

const OWNERS = [
  'breinking@pierfoundations.com',
  'jreinking@pierfoundations.com',
  'dfranke@pierfoundations.com',
];

const FIELD_HOST = 'https://field.pierfoundations.com';
const MAIL_FROM  = 'peter@pierfoundations.com';
const GRAPH      = 'https://graph.microsoft.com/v1.0';

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'private, no-store',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function s(v, cap = 500) {
  if (v == null) return '';
  const str = String(v);
  return str.length > cap ? str.slice(0, cap) : str;
}

// Format a date string as MM/DD/YYYY for display.
function fmtDate(d) {
  if (!d) return '';
  const m = String(d).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return d;
  return `${m[2]}/${m[3]}/${m[1]}`;
}

// Build the public day-data payload (safe subset of the sign-off row).
// Never includes token_hash, reminder_token, or any financial data.
function dayPayload(row) {
  return {
    employeeName: row.employee_name,
    reportDate:   row.report_date,
    jobNumber:    row.job_number,
    costCode:     row.cost_code,
    startTime:    row.start_time,
    endTime:      row.end_time,
    onsiteHours:  row.onsite_hours,
    onsiteReg:    row.onsite_reg,
    onsiteOt:     row.onsite_ot,
    driveHours:   row.drive_hours,
    perDiem:      row.per_diem === 1,
    activities:   row.activities,
    travelDesc:   row.travel_desc,
  };
}

// Send a plain-text email via Graph sendMail AS peter@.
async function sendEmail(token, { to, cc, subject, body }) {
  const toRecipients = (Array.isArray(to) ? to : [to]).map((a) => ({
    emailAddress: { address: a },
  }));
  const ccRecipients = (cc || []).map((a) => ({
    emailAddress: { address: a },
  }));
  const message = {
    subject,
    body: { contentType: 'Text', content: body },
    toRecipients,
    ...(ccRecipients.length ? { ccRecipients } : {}),
  };
  const url  = `${GRAPH}/users/${encodeURIComponent(MAIL_FROM)}/sendMail`;
  const resp = await fetch(url, {
    method:  'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body:    JSON.stringify({ message, saveToSentItems: true }),
  });
  if (resp.status !== 202) {
    let detail = '';
    try { detail = (await resp.text()).slice(0, 200); } catch (e) { /* ignore */ }
    throw new Error('sendMail ' + resp.status + (detail ? ' ' + detail : ''));
  }
  return true;
}

// Update the daily report KV/D1 record's signoff summary entry for this employee.
// Fail-soft: a failure here never affects the sign-off action itself.
async function patchReportSignoffSummary(env, reportId, employeeName, newStatus) {
  try {
    const rec = await loadReportById(env, reportId);
    if (!rec) return;
    if (!Array.isArray(rec.signoffs)) return;
    const idx = rec.signoffs.findIndex(
      (s) => String(s.name || '').trim() === String(employeeName).trim()
    );
    if (idx < 0) return;
    rec.signoffs[idx] = Object.assign({}, rec.signoffs[idx], { status: newStatus });
    rec.updatedAt = new Date().toISOString();
    await upsertReport(env, rec);
  } catch (e) {
    console.warn('[signoff] patchReportSignoffSummary error:', e && e.message);
  }
}

// ---- GET handler --------------------------------------------------------------
export async function onRequestGet(context) {
  const { request, env } = context;
  const url   = new URL(request.url);
  const token = url.searchParams.get('t') || '';

  if (!token || token.length > 256) {
    return json({ status: 'invalid', message: 'Missing or invalid token.' }, 400);
  }

  if (!env.DB) {
    return json({ status: 'error', message: 'Sign-off service not available.' }, 503);
  }

  const row = await loadByToken(env.DB, token);
  if (!row) {
    return json({ status: 'not_found', message: 'Sign-off link not found or already used.' }, 404);
  }

  if (row.status !== 'pending') {
    return json({
      ok:     true,
      status: row.status,       // 'agreed' or 'disputed'
      note:   row.note || '',
      signedAt: row.signed_at,
      day:    dayPayload(row),
    });
  }

  return json({ ok: true, status: 'pending', day: dayPayload(row) });
}

// ---- POST handler -------------------------------------------------------------
export async function onRequestPost(context) {
  const { request, env } = context;

  const text = await request.text().catch(() => '');
  if (!text || text.length > 4096) {
    return json({ status: 'error', message: 'Invalid request.' }, 400);
  }

  let body;
  try { body = JSON.parse(text); }
  catch { return json({ status: 'error', message: 'Invalid JSON.' }, 400); }

  const token  = s(body && body.token, 256);
  const action = s(body && body.action, 20);
  const note   = s(body && body.note, 2000);

  if (!token) {
    return json({ status: 'error', message: 'token is required.' }, 400);
  }
  if (action !== 'agreed' && action !== 'disputed') {
    return json({ status: 'error', message: "action must be 'agreed' or 'disputed'." }, 400);
  }
  if (action === 'disputed' && !note.trim()) {
    return json({ status: 'error', message: 'A note is required when disputing.' }, 400);
  }

  if (!env.DB) {
    return json({ status: 'error', message: 'Sign-off service not available.' }, 503);
  }

  const row = await loadByToken(env.DB, token);
  if (!row) {
    return json({ status: 'not_found', message: 'Sign-off link not found.' }, 404);
  }
  if (row.status !== 'pending') {
    return json({
      status: 'already_actioned',
      message: 'This sign-off has already been completed.',
      existingStatus: row.status,
    }, 409);
  }

  const signedAt = new Date().toISOString();
  await updateSignoff(env.DB, row.id, { status: action, note, signed_at: signedAt });

  // Update the report's signoff summary in KV/D1 (fail-soft).
  await patchReportSignoffSummary(env, row.report_id, row.employee_name, action);

  // If disputed: email the report submitter + cc all 3 owners.
  if (action === 'disputed' && graphConfigured(env)) {
    try {
      const graphToken = await getGraphToken(env);
      // Load the report to find the submitter.
      const rec = await loadReportById(env, row.report_id);
      const submittedBy = rec && (rec.submittedBy || rec.foreman || '');
      // Look up submitter email from D1 users table if available.
      let submitterEmail = '';
      if (submittedBy && env.DB) {
        try {
          const userRow = await env.DB
            .prepare("SELECT email FROM users WHERE (name = ? OR uid = ?) AND email LIKE '%@pierfoundations.com' LIMIT 1")
            .bind(submittedBy, submittedBy)
            .first();
          if (userRow && userRow.email) submitterEmail = String(userRow.email).trim();
        } catch (e) {
          console.warn('[signoff] submitter email lookup failed:', e && e.message);
        }
      }

      const dateDisplay = fmtDate(row.report_date);
      const jobDisplay  = row.job_number || rec && rec.projectName || 'Unknown Job';
      const toList      = submitterEmail
        ? [submitterEmail]
        : OWNERS.slice(); // if submitter not found, send to owners
      const ccList      = submitterEmail
        ? OWNERS.filter((o) => o !== submitterEmail)
        : [];

      const subject = `Sign-off dispute: ${row.employee_name} - ${dateDisplay} ${jobDisplay}`;
      const bodyText = [
        `${row.employee_name} has flagged an issue with their hours for ${dateDisplay} on job ${jobDisplay}.`,
        '',
        `Their note:`,
        note,
        '',
        `To review the report, log in to the portal.`,
      ].join('\n');

      await sendEmail(graphToken, { to: toList, cc: ccList, subject, body: bodyText });
    } catch (e) {
      // Email failure does not roll back the sign-off action.
      console.warn('[signoff] dispute email failed:', e && e.message);
    }
  }

  return json({ ok: true, status: action, signedAt });
}
