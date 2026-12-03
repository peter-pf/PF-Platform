// Cloudflare Pages Function -- /api/daily-report
// FIELD OPERATIONS daily reports. This is the FIRST field_ops WRITE surface.
// A foreman/leader submits a daily report per project per day; the crew hours on
// it feed a timesheet view.
//
// NEW SUBMIT FLOW (Derek's spec, 2026-07): the OLD in-platform approval queue
// (submitted -> approved -> sent-to-HR STATUS transitions, NO mail) is REMOVED.
// On SUBMIT the platform now does EXACTLY THREE things and nothing else:
//   1. Render the daily report into a PDF (server-side, see lib/daily-report-doc).
//   2. Auto-email that PDF to a mailing list (Graph sendMail AS peter@).
//   3. Save the same PDF into the SharePoint "Daily Report Output (Test)" folder.
// A lightweight record is STILL written to KV for the portal's own history list,
// but every approval-state machine field is gone. ZERO financials: this endpoint
// stores hours, narrative, production counts, safety - NO dollars, rates, or
// costs are accepted, returned, or printed into the PDF.
//
// WHAT IT STORES
//   daily_reports_v1 -> JSON { reports:[{
//     id, date, projectId, projectName, foreman,
//     crew:[{name, hours, costCode}],        // HOURS only, NO pay rate / $
//     precipitation, temp,                   // weather split: precip dropdown + free-typed temp
//     weather,                               // LEGACY single weather field (old records only, still read)
//     workCompleted, columnsInstalled, lfInstalled, equipment,
//     delays, delayEntries:[{description, downtimeHours}], // R7: delayEntries replaces free-text delays
//     equipmentOwned:[{machine, hours}],      // OWNED machines on site + OPERATING (machine) hours -- NO $
//     equipmentRental:[{category, hours}],    // RENTAL by category + OPERATING (machine) hours -- NO $
//     maintenance:[{category, type, item, hourAtFailure}], // per-category rows: Failure/Maintenance + detail + machine hour -- NO $ (subcategory removed R7)
//     futureIssues:[{equipment, description}],// maintenance to identify later (feeds a Phase 2 compiled view) -- NO $
//     attachments:[{name, itemId, webUrl, bucket}], // SharePoint file refs from /api/field-upload (Hand Logs / GUHM Data) -- refs only, bytes live in SharePoint, NO $
//     travel:[{employeeName, type, fromJob, toJob, routeMiles, routeMinutes, bufferMinutes, totalMinutes, manual, note}],
//                                            // BETA (drive-time) -- omitted on old records, stripped for field_ops
//     status,                                // 'draft'|'sent'  (no approval states anymore)
//     createdBy, createdAt, updatedAt,
//     submittedBy, submittedAt,              // set from session on FIRST submit (never overwritten by an edit)
//     editedBy, editedAt,                    // set from session when a previously-submitted report is re-submitted (edited)
//     pdfName, pdfWebUrl, emailedTo, sentAt  // side-effect audit of the 3-step submit
//   }], meta:{updated} }
//   ALL fields are "v1 default - confirm with Brad".
//
// KV KEY: env.PF_SCHEDULE :: 'daily_reports_v1'.
//
// RBAC (the critical part):
//   - Behind the auth gate (functions/_middleware.js): no session -> 401.
//   - FIELD_OPS area: requireArea(session, 'field_ops') on GET and POST. The
//     field_ops area = admin/partner/business_dev/field_ops, so the CREW can
//     read+write daily reports. /api/daily-report -> 'field_ops' in areaForPath.
//     This area exposes ZERO financials - it is operational only.
//   - SUBMIT is available to any field_ops session (the crew files + distributes
//     their own report). There is NO privileged approval tier anymore.
//   - WRITE hardening (mirrors precon-log/bd-interaction): body cap, strict JSON
//     -> 400, fields rebuilt + length-capped, angle brackets stripped, server-set
//     audit + submittedBy/At from session, no eval. Private no-store.
//   - OUTBOUND: on SUBMIT ONLY, Graph sendMail + a single SharePoint PUT. Both use
//     the app-only token minted server-side (lib/graph.js). Graph creds +
//     SP_DRIVE_ID must all be present or submit FAILS CLOSED (5xx) - a report is
//     NEVER silently dropped.

import { requireArea }  from '../lib/auth.js';
import { travelAllowed } from '../lib/travel-allowed.js';
import { graphConfigured, getGraphToken, fetchAttachmentPhotos } from '../lib/graph.js';
import {
  renderDailyReportPdf, pdfFilename,
  sendReportEmail, buildEmailBody, uploadReportPdf,
  MAIL_FROM,
} from '../lib/daily-report-doc.js';
import {
  upsertReport, loadReportById, listReports, countReports,
} from '../lib/daily-report-store.js';
import { resolveMailingList, resolveMailingListWithNames } from '../lib/mailing-lists.js';
import {
  buildSignoffRow, upsertSignoff, resolveEmail,
  loadSignoffsByReport, crewLineKey, activitiesSummary,
  deriveSignoffToken,
} from '../lib/signoff.js';

// ===========================================================================
// RECIPIENTS -- now read from the mailing_lists D1 table (migration 0011).
// ===========================================================================
// Recipients are managed at runtime via the owner-only /api/mailing-lists
// endpoint and the Mailing Lists settings page. There is ONE source of truth.
//
// The old TEST_RECIPIENTS / PROD_RECIPIENTS / ACTIVE_RECIPIENTS constants and
// the DAILY_REPORT_RECIPIENTS env-var override have been RETIRED.  The env var
// is deliberately not read here.  To change the list, use the Mailing Lists UI.
//
// FAIL-SAFE: if D1 is unreachable or the list is empty, resolveMailingList()
// returns { recipients: [], warning: '...' }.  The submit handler surfaces the
// warning to the user and skips sending email.  The record and SP upload still
// succeed.  We do NOT fall back to any hardcoded address.
//
// Seed (from migration 0011, matching the former ACTIVE_RECIPIENTS exactly):
//   daily_report: pfpeter@agentmail.to

// The SharePoint "Daily Reports Output (TEST)" folder drive-item id. FIXED on the
// server (never client-supplied). env override so production can point at the real
// folder without a code change; falls back to the known test folder id.
// NOTE: the full driveItem id is 34 chars. The spec quoted the first 20
// (016ISVH6546BCGQXTIBF); the live folder resolves to the full id below (verified
// via a Graph folder listing during the build test). Folder lives in SP_DRIVE_ID
// at /TEST - Write-Back Dev/Daily Reports Output (TEST).
const DAILY_OUTPUT_FOLDER_ID_DEFAULT = '016ISVH6546BCGQXTIBFFKDG4HC7AZI27B';
function outputFolderId(env) {
  const v = env && env.PF_DAILY_OUTPUT_FOLDER_ID;
  return (v && String(v).trim()) ? String(v).trim() : DAILY_OUTPUT_FOLDER_ID_DEFAULT;
}

// KV_KEY is owned by daily-report-store.js (KV_KEY = 'daily_reports_v1').
const MAX_BODY_BYTES = 32 * 1024;
const MAX_REPORTS = 20000;
const MAX_CREW = 60;
const MAX_STR = 4000;        // narrative cap
const MAX_SHORT = 300;       // name/project/date/etc cap
const MAX_EQUIP_ROWS = 50;   // owned / rental equipment rows cap
const MAX_MAINT_ROWS = 60;   // maintenance rows cap (5 categories, each can add rows)
const MAX_FUTURE_ROWS = 50;  // future-issue rows cap
const MAX_ATTACH_ROWS = 50;  // attachment refs cap (SharePoint drive-item refs)
const MAX_DELAY_ROWS = 50;   // delay-entry rows cap
const MAX_TRAVEL_ROWS = 60;  // travel entries cap (drive-time beta)
const MAX_TRAVEL_NOTE = 300; // note per travel entry

// Approval actions ('approve','send-to-hr') are REMOVED. The remaining actions
// are create/update (draft persistence) and submit (the 3-step PDF+email+SP flow).
const VALID_ACTIONS = { create: 1, update: 1, submit: 1 };
const VALID_STATUS = { draft: 1, sent: 1 };

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'private, no-store',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function s(v, cap = MAX_SHORT) {
  if (v == null) return '';
  let str = String(v);
  if (str.length > cap) str = str.slice(0, cap);
  return str.replace(/[<>]/g, ''); // strip angle brackets (UI also escapes)
}

// Crew worked-hours for ONE day: a non-negative number capped at 24. Returns a
// number or null. NEVER money. Use ONLY for crew.hours (a single-day timesheet
// line cannot exceed 24h). Do NOT use for equipment hour-meter readings.
function hours(v) {
  if (v == null || String(v).trim() === '') return null;
  // Parse BEFORE stripping so a negative value is actually rejected (stripping
  // the minus first would silently turn "-5" into 5).
  let n = parseFloat(String(v).replace(/[^0-9.-]/g, ''));
  if (!isFinite(n) || n < 0) return null;
  if (n > 24) n = 24;        // a single-day timesheet line cannot exceed 24h
  return Math.round(n * 100) / 100;
}

// Equipment OPERATING hours / hour-meter reading: a non-negative number with NO
// 24h cap (machine meters routinely read in the hundreds or thousands, e.g.
// 1450). Returns a number or null. NEVER money. A safety cap of 1,000,000 bounds
// abuse. Same parse-before-strip negative rejection as hours().
function meterHours(v) {
  if (v == null || String(v).trim() === '') return null;
  let n = parseFloat(String(v).replace(/[^0-9.-]/g, ''));
  if (!isFinite(n) || n < 0) return null;
  if (n > 1000000) n = 1000000; // bound abuse; real meters never approach this
  return Math.round(n * 10) / 10; // one decimal is plenty for a meter reading
}

// A whole-number production count (columns), or null.
function count(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = parseInt(String(v).replace(/[^0-9]/g, ''), 10);
  return isFinite(n) && n >= 0 ? n : null;
}

// Production LF — accepts decimals (1 d.p. precision), capped at 1,000,000.
// Reject negatives before stripping non-numeric chars (otherwise "-5" → "5").
function prodLF(v) {
  if (v == null || String(v).trim() === '') return null;
  const str = String(v).trim();
  if (str.startsWith('-')) return null;
  const n = parseFloat(str.replace(/[^0-9.]/g, ''));
  if (!isFinite(n) || n < 0 || n > 1000000) return null;
  return Math.round(n * 10) / 10;
}

const VALID_SCOPES = new Set(['ap', 'ri', 'hp']);

// Clean a production array: [{scope, qty, lf}].
// At most one entry per scope, max 3 entries total.
function cleanProduction(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const out = [];
  for (const r of input.slice(0, 3)) {
    if (!r || typeof r !== 'object') continue;
    const scope = String(r.scope || '').toLowerCase().trim();
    if (!VALID_SCOPES.has(scope) || seen.has(scope)) continue;
    seen.add(scope);
    out.push({ scope, qty: count(r.qty), lf: prodLF(r.lf) });
  }
  return out;
}

function isoDateOrToday(v) {
  const str = String(v == null ? '' : v).slice(0, 40);
  const dt = new Date(str);
  if (!Number.isNaN(dt.getTime())) return dt.toISOString().slice(0, 10);
  return new Date().toISOString().slice(0, 10);
}

function rid() {
  return 'dr_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// Rebuild a clean crew array (HOURS ONLY - no pay rate / $ accepted).
// perDiem: boolean yes/no flag per crew member. No dollar amounts -- just records
// whether the person received per diem for this day. Backward compatible: old
// records without this field load fine (treated as false).
function cleanCrew(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const m of input.slice(0, MAX_CREW)) {
    if (!m || typeof m !== 'object') continue;
    const name = s(m.name, MAX_SHORT);
    if (!name) continue;
    out.push({ name, start: s(m.start, MAX_SHORT), end: s(m.end, MAX_SHORT), hours: hours(m.hours), costCode: s(m.costCode, MAX_SHORT), perDiem: !!m.perDiem });
  }
  return out;
}

// Rebuild a clean OWNED-equipment array: [{machine, hours}]. `hours` here is the
// machine's OPERATING hours (hour-meter reading, NOT capped at 24), NOT money.
function cleanEquipmentOwned(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const r of input.slice(0, MAX_EQUIP_ROWS)) {
    if (!r || typeof r !== 'object') continue;
    const machine = s(r.machine, MAX_SHORT);
    const h = meterHours(r.hours);
    if (!machine && h == null) continue; // skip wholly empty rows
    out.push({ machine, hours: h });
  }
  return out;
}

// Rebuild a clean RENTAL-equipment array: [{category, hours}]. `hours` = machine
// OPERATING hours (hour-meter reading, NOT capped at 24), NOT money. category is
// one of the rental categories (a label).
function cleanEquipmentRental(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const r of input.slice(0, MAX_EQUIP_ROWS)) {
    if (!r || typeof r !== 'object') continue;
    const category = s(r.category, MAX_SHORT);
    const h = meterHours(r.hours);
    if (!category && h == null) continue;
    out.push({ category, hours: h });
  }
  return out;
}

// Rebuild a clean MAINTENANCE array: [{category, type, item, hourAtFailure}].
// The UI sends one or more rows per FIXED maintenance category (each category is
// a header that can hold several rows). `type` = 'Failure'|'Maintenance' (a
// label), `item` = free-text detail, `hourAtFailure` = the machine hour-meter
// reading (NOT capped at 24), NOT money.
// BACKWARD COMPATIBLE: old rows with `subcategory` are accepted in input but
// subcategory is NOT persisted (R7: Derek removed the subcategory field).
// Old rows without type are fine (type becomes '').
function cleanMaintenance(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const r of input.slice(0, MAX_MAINT_ROWS)) {
    if (!r || typeof r !== 'object') continue;
    const category = s(r.category, MAX_SHORT);
    const type = s(r.type, MAX_SHORT);
    // subcategory is intentionally NOT read (R7 removal). Accepted in input for
    // backward compat (old offline drafts) but never stored or emitted.
    const it = s(r.item, MAX_STR);
    const h = meterHours(r.hourAtFailure);
    if (!category && !type && !it && h == null) continue;
    out.push({ category, type, item: it, hourAtFailure: h });
  }
  return out;
}

// Rebuild a clean DELAY-ENTRIES array: [{description, downtimeHours}].
// R7: the old single `delays` text field is replaced by per-entry rows. Each
// entry has a free-text description and an optional numeric downtime hours value.
// `downtimeHours` uses meterHours() semantics (non-negative, no 24h cap, one
// decimal -- a delay can span multiple shifts).
// BACKWARD COMPAT: callers that pass the old `delays` string in the top-level
// body map it to a single entry with blank downtimeHours (done in buildBody).
function cleanDelayEntries(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const r of input.slice(0, MAX_DELAY_ROWS)) {
    if (!r || typeof r !== 'object') continue;
    const description = s(r.description, MAX_STR);
    const dh = meterHours(r.downtimeHours);
    if (!description && dh == null) continue;
    out.push({ description, downtimeHours: dh });
  }
  return out;
}

// Rebuild a clean TRAVEL array for the drive-time beta. Each entry:
//   {employeeName, fromType, toType, fromJob, toJob, type (derived),
//    fromProjectId (alias), routeMiles, routeMinutes, bufferMinutes,
//    totalMinutes, manual, note}
// NO $. Travel minutes are hours-worked data for payroll, not a dollar amount.
// BACKWARD COMPAT:
//   r4 shape: {type:'home_to_job'|'job_to_home'|'job_to_job', fromJob, toJob} —
//   mapped to fromType/toType on read.
//   r5 shape: {fromType:'home'|'job', fromJob, toType:'home'|'job', toJob} —
//   deriveType stored for PDF/email readers that use the old 'type' field.
// BETA: accepted from admin/partner; stripped for field_ops by buildBody caller.
// PAYROLL NOTE: CONFIRM OT treatment with OneDigital before go-live.
function cleanTravel(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const r of input.slice(0, MAX_TRAVEL_ROWS)) {
    if (!r || typeof r !== 'object') continue;
    const employeeName = s(r.employeeName, MAX_SHORT);
    if (!employeeName) continue; // nameless travel entry can't be used for OT

    // Normalize to fromType/toType shape.
    // Accept r5 shape (fromType/toType) or r4 shape (type=home_to_job etc.).
    let fromType = s(r.fromType, 20).toLowerCase();
    let toType   = s(r.toType,   20).toLowerCase();
    if ((!fromType || !toType) && r.type) {
      const t = s(r.type, MAX_SHORT);
      if (t === 'home_to_job')  { fromType = 'home'; toType = 'job'; }
      else if (t === 'job_to_home') { fromType = 'job'; toType = 'home'; }
      else if (t === 'job_to_job')  { fromType = 'job'; toType = 'job'; }
    }
    if (fromType !== 'home' && fromType !== 'job') fromType = '';
    if (toType   !== 'home' && toType   !== 'job') toType = '';
    // Skip rows with no recognizable trip type
    if (!fromType || !toType) continue;

    // Derive old 'type' field for backward-compat readers (PDF, email)
    let derivedType = '';
    if (fromType === 'home' && toType === 'job')  derivedType = 'home_to_job';
    else if (fromType === 'job' && toType === 'home') derivedType = 'job_to_home';
    else if (fromType === 'job' && toType === 'job')  derivedType = 'job_to_job';

    // fromJob/toJob — project numbers for the 'job' ends.
    const fromJob = s(r.fromJob || r.fromProjectId, MAX_SHORT);
    const toJob   = s(r.toJob, MAX_SHORT);

    // Server-computed numeric fields — accept only finite numbers or null.
    function safeNum(v) {
      if (v == null) return null;
      const n = parseFloat(String(v).replace(/[^0-9.-]/g, ''));
      return isFinite(n) && n >= 0 ? Math.round(n * 10) / 10 : null;
    }
    const routeMiles    = safeNum(r.routeMiles);
    const routeMinutes  = safeNum(r.routeMinutes);
    const bufferMinutes = safeNum(r.bufferMinutes);
    const totalMinutes  = safeNum(r.totalMinutes);
    const manual        = !!r.manual;
    const note          = s(r.note, MAX_TRAVEL_NOTE);
    out.push({
      employeeName,
      fromType, toType,         // r5 shape
      fromJob, toJob,
      type: derivedType,         // backward compat (PDF, old readers)
      fromProjectId: fromJob,    // backward compat alias
      routeMiles, routeMinutes, bufferMinutes, totalMinutes,
      manual, note,
    });
  }
  return out;
}

// Rebuild a clean FUTURE-ISSUES array: [{equipment, description}]. Names + free
// text only -- NO $. These persist so a Phase 2 view can compile them.
function cleanFutureIssues(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const r of input.slice(0, MAX_FUTURE_ROWS)) {
    if (!r || typeof r !== 'object') continue;
    const equipment = s(r.equipment, MAX_SHORT);
    const description = s(r.description, MAX_STR);
    if (!equipment && !description) continue;
    out.push({ equipment, description });
  }
  return out;
}

// Rebuild a clean ATTACHMENTS array: [{name, itemId, webUrl, bucket}]. These are
// SharePoint drive-item references produced by /api/field-upload (the raw bytes
// already live in SharePoint; we store only the refs here). NO $ -- file metadata
// only. bucket is constrained to the known upload buckets. Same angle-bracket
// strip + length caps as every other field; webUrl is bounded to MAX_STR.
// predrill added R9 (Derek 10/23/2026): predrill highlighted markup photos/PDFs.
//
// [SEC MED-02] itemId is validated against GRAPH_ID_RE (same as site-readiness.js)
// to reject any path-traversal characters ('/', '?', etc.) before the id could
// be used in a Graph URL. Invalid ids are blanked (ref still stored if name is
// present, but the id cannot be used for a Graph fetch).
const VALID_ATTACH_BUCKETS = { handlogs: 1, guhma: 1, photos: 1, predrill: 1, obs_photos: 1 };
const GRAPH_ID_RE = /^[A-Za-z0-9!._\-]{1,300}$/;
function cleanAttachments(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const a of input.slice(0, MAX_ATTACH_ROWS)) {
    if (!a || typeof a !== 'object') continue;
    const name   = s(a.name, MAX_SHORT);
    const rawId  = s(a.itemId, MAX_SHORT);
    const itemId = GRAPH_ID_RE.test(rawId) ? rawId : '';
    if (!name && !itemId) continue;       // skip wholly empty refs
    const bucketRaw = s(a.bucket, MAX_SHORT);
    const bucket = VALID_ATTACH_BUCKETS[bucketRaw] ? bucketRaw : '';
    // [SEC MED-01] webUrl is later rendered into an href. Only persist an https://
    // URL so a crafted javascript:/data: scheme can never be stored and replayed.
    // Anything that does not start with https:// is blanked (the ref still keeps
    // its name/itemId, just no clickable link).
    const wu = s(a.webUrl, MAX_STR);
    const webUrl = /^https:\/\//i.test(wu) ? wu : '';
    out.push({ name, itemId, webUrl, bucket });
  }
  return out;
}

// ---- issueSignoffs: runs in context.waitUntil() after the report is saved ----
// Creates / re-issues D1 crew_signoffs records and emails sign-off links.
// On re-submit: skips employees whose line is unchanged AND already agreed.
// Fail-soft throughout: logs warnings and emails owners on issues but never throws.
async function issueSignoffs(env, rec, graphToken, isEdit) {
  const warnings = [];
  try {
    const existingSignoffs = isEdit
      ? await loadSignoffsByReport(env.DB, rec.id)
      : [];
    const existingMap = Object.create(null);
    for (const so of existingSignoffs) {
      existingMap[so.employee_name] = { status: so.status, id: so.id };
    }

    const FIELD_HOST = 'https://field.pierfoundations.com';
    const GRAPH      = 'https://graph.microsoft.com/v1.0';
    const activities = activitiesSummary(rec.production || []);
    const signoffSummary = []; // [{name, status, id}]

    for (const cm of (rec.crew || [])) {
      const name  = String(cm.name || '').trim();
      if (!name) continue;
      const hours = cm.hours != null && cm.hours !== '' ? Number(cm.hours) : null;
      if (hours == null || hours <= 0) continue;

      const lineKey  = crewLineKey(cm);
      const existing = existingMap[name];

      // On re-submit: preserve agreed records if the crew line did not change.
      if (existing && existing.status === 'agreed' && isEdit) {
        const exRow = existingSignoffs.find((r) => r.employee_name === name);
        if (exRow) {
          const exLineKey = JSON.stringify({
            h: String(exRow.onsite_hours ?? ''),
            s: String(exRow.start_time  || ''),
            e: String(exRow.end_time    || ''),
            c: String(exRow.cost_code   || ''),
            p: exRow.per_diem === 1,
          });
          if (exLineKey === lineKey) {
            signoffSummary.push({ name, status: 'agreed', id: exRow.id });
            continue; // skip re-issue for unchanged agreed lines
          }
        }
      }

      // Resolve email from D1 users table.
      const email = await resolveEmail(env.DB, name);
      if (!email) {
        warnings.push(`No @pierfoundations.com email found for "${name}" — sign-off skipped.`);
        console.warn('[daily-report] sign-off: no email for', name);
        continue;
      }

      // Build the sign-off record.
      const row = await buildSignoffRow({
        reportId:      rec.id,
        reportDate:    rec.date,
        employeeName:  name,
        employeeEmail: email,
        crew:          rec.crew,
        travelEntries: rec.travel || [],
        production:    rec.production || [],
      });
      row.job_number = rec.projectId || '';
      row.activities = activities;

      await upsertSignoff(env.DB, row);
      signoffSummary.push({ name, status: 'pending', id: row.id });

      // Email the employee their sign-off link (fail-soft).
      if (graphConfigured(env) && graphToken) {
        try {
          const dateDisplay = (function(d) {
            const m = d ? String(d).match(/^(\d{4})-(\d{2})-(\d{2})$/) : null;
            return m ? m[2] + '/' + m[3] + '/' + m[1] : (d || '');
          })(rec.date);
          const jobDisplay = rec.projectName || rec.projectId || '';
          const subject    = `Please confirm your hours - ${dateDisplay} ${jobDisplay}`.trim();
          const linkToken  = env.SIGNOFF_LINK_SECRET
            ? await deriveSignoffToken(env.SIGNOFF_LINK_SECRET, row.id)
            : null;
          if (!linkToken) {
            console.warn('[daily-report] SIGNOFF_LINK_SECRET not set — sign-off email skipped for', name);
            warnings.push(`Sign-off email to "${name}" skipped: SIGNOFF_LINK_SECRET not configured.`);
            continue;
          }
          const link = `${FIELD_HOST}/signoff?id=${encodeURIComponent(row.id)}&t=${encodeURIComponent(linkToken)}`;
          const body = [
            `Hi ${name},`,
            '',
            `Please review and confirm your hours for ${dateDisplay} on job ${jobDisplay}.`,
            '',
            `Your sign-off link: ${link}`,
            '',
            "If anything looks wrong, click \"Something's wrong\" and add a note.",
            '',
            'Peter',
          ].join('\n');
          const url = `${GRAPH}/users/${encodeURIComponent(MAIL_FROM)}/sendMail`;
          await fetch(url, {
            method:  'POST',
            headers: { Authorization: `Bearer ${graphToken}`, 'Content-Type': 'application/json' },
            body:    JSON.stringify({
              message: {
                subject,
                body: { contentType: 'Text', content: body },
                toRecipients: [{ emailAddress: { address: email } }],
              },
              saveToSentItems: true,
            }),
          });
        } catch (eEmail) {
          console.warn('[daily-report] sign-off email failed for', name, eEmail && eEmail.message);
          warnings.push(`Sign-off email to "${name}" could not be sent.`);
        }
      }
    }

    // Notify owners of any issues (fail-soft).
    if (warnings.length && graphConfigured(env) && graphToken) {
      const OWNERS = [
        'breinking@pierfoundations.com',
        'jreinking@pierfoundations.com',
        'dfranke@pierfoundations.com',
      ];
      try {
        const url = `${GRAPH}/users/${encodeURIComponent(MAIL_FROM)}/sendMail`;
        await fetch(url, {
          method:  'POST',
          headers: { Authorization: `Bearer ${graphToken}`, 'Content-Type': 'application/json' },
          body:    JSON.stringify({
            message: {
              subject: `Sign-off issue: ${rec.projectName || rec.projectId} ${rec.date}`,
              body: { contentType: 'Text', content: 'Sign-off warnings:\n\n' + warnings.join('\n') },
              toRecipients: OWNERS.map((a) => ({ emailAddress: { address: a } })),
            },
            saveToSentItems: false,
          }),
        });
      } catch (eOwner) {
        console.warn('[daily-report] owner signoff-warning email failed:', eOwner && eOwner.message);
      }
    }

    // Persist sign-off summary on the report record for portal display.
    if (signoffSummary.length) {
      rec.signoffs = signoffSummary;
      try { await upsertReport(env, rec); } catch (eUp) {
        console.warn('[daily-report] sign-off summary upsert failed:', eUp && eUp.message);
      }
    }
  } catch (eSignoff) {
    // Sign-off creation must never propagate — the report is already saved.
    console.error('[daily-report] sign-off creation error:', eSignoff && eSignoff.message);
  }
}

// ---- GET: list reports (optional ?projectId= / ?date= filters) -------------
export async function onRequestGet(context) {
  const { request, env } = context;
  const denied = requireArea(context.data && context.data.session, 'field_ops');
  if (denied) return denied;
  try {
    if (!env.PF_SCHEDULE && !env.DB) {
      return json({ ok: true, reports: [], meta: { updated: null }, fallback: true,
        note: 'No data store (KV + D1) available on this deployment.' });
    }
    const url = new URL(request.url);
    const projectId = s(url.searchParams.get('projectId'), MAX_SHORT);
    const date = s(url.searchParams.get('date'), MAX_SHORT);
    const result = await listReports(env, { projectId: projectId || undefined, date: date || undefined });
    return json({ ok: true, reports: result.reports, meta: result.meta });
  } catch (err) {
    console.error('api/daily-report GET error:', err);
    return json({ status: 'error', message: 'An internal error occurred.' }, 500);
  }
}

// ---- POST: create / update / submit ----------------------------------------
export async function onRequestPost(context) {
  const { request, env } = context;
  const session = context.data && context.data.session;
  const denied = requireArea(session, 'field_ops');   // crew can read+write here
  if (denied) return denied;
  try {
    const len = Number(request.headers.get('Content-Length') || '0');
    if (len > MAX_BODY_BYTES) return json({ status: 'error', message: 'Payload too large.' }, 413);
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return json({ status: 'error', message: 'Payload too large.' }, 413);

    let parsed;
    try { parsed = JSON.parse(text); }
    catch { return json({ status: 'error', message: 'Invalid JSON.' }, 400); }

    const action = String((parsed && parsed.action) || '');
    if (!VALID_ACTIONS[action]) {
      return json({ status: 'error',
        message: "action must be 'create', 'update' or 'submit'." }, 400);
    }

    if (!env.PF_SCHEDULE && !env.DB) {
      return json({ status: 'error',
        message: 'Persistence unavailable: neither KV (PF_SCHEDULE) nor D1 (DB) is configured on this deployment.' }, 503);
    }

    // Prefer uid (stable, set at account creation) over display name for
    // ownership comparisons. Display names can be edited; uid cannot.
    const who = (session && (session.uid || session.name)) ? s(session.uid || session.name) : 'unknown';
    const nowIso = new Date().toISOString();

    // ---- build a clean report body from the (operational, non-financial) input
    function buildBody(src, base) {
      base = base || {};
      return {
        date: isoDateOrToday(src.date != null ? src.date : base.date),
        projectId: s(src.projectId != null ? src.projectId : base.projectId, MAX_SHORT),
        projectName: s(src.projectName != null ? src.projectName : base.projectName, MAX_SHORT),
        foreman: s(src.foreman != null ? src.foreman : base.foreman, MAX_SHORT),
        crew: (src.crew != null) ? cleanCrew(src.crew) : (base.crew || []),
        // Weather split into precipitation (dropdown) + temp (free text). The
        // legacy single 'weather' field is preserved for OLD records (read-through
        // from base) but the form no longer writes it.
        precipitation: s(src.precipitation != null ? src.precipitation : base.precipitation, MAX_SHORT),
        temp: s(src.temp != null ? src.temp : base.temp, MAX_SHORT),
        weather: s(base.weather, MAX_SHORT),
        workCompleted: s(src.workCompleted != null ? src.workCompleted : base.workCompleted, MAX_STR),
        // ── Multi-scope production tracking (AP / RI / HP) ──────────────────
        // production array is the source of truth from new clients. Legacy
        // columnsInstalled/lfInstalled are still written so existing consumers
        // (PDF, platform copy, rollups) continue to work without change.
        //
        // Backward compat (old records / old clients that don't send production):
        //   if no production array, synthesize an AP row from legacy fields so
        //   loadReportIntoForm() always finds a usable production value.
        production: (() => {
          if (src.production != null) return cleanProduction(src.production);
          if (base.production != null) return base.production;
          // Migrate legacy fields → AP row (read path only; write path sends production[])
          const legCols = base.columnsInstalled != null ? base.columnsInstalled
            : (src.columnsInstalled != null ? count(src.columnsInstalled) : null);
          const legLf = base.lfInstalled != null ? base.lfInstalled
            : (src.lfInstalled != null ? count(src.lfInstalled) : null);
          if (legCols != null || legLf != null) return [{ scope: 'ap', qty: legCols, lf: legLf }];
          return [];
        })(),
        // Legacy backward-compat fields: always written as the AP line.
        // New clients send production[]; server derives these from it.
        // Old code that reads columnsInstalled/lfInstalled continues to work.
        columnsInstalled: (() => {
          const prod = src.production != null ? cleanProduction(src.production)
            : (base.production || []);
          const ap = prod.find((r) => r.scope === 'ap');
          if (ap) return ap.qty;
          if (src.columnsInstalled != null) return count(src.columnsInstalled);
          return base.columnsInstalled != null ? base.columnsInstalled : null;
        })(),
        lfInstalled: (() => {
          const prod = src.production != null ? cleanProduction(src.production)
            : (base.production || []);
          const ap = prod.find((r) => r.scope === 'ap');
          if (ap) return ap.lf;
          if (src.lfInstalled != null) return count(src.lfInstalled);
          return base.lfInstalled != null ? base.lfInstalled : null;
        })(),
        equipment: s(src.equipment != null ? src.equipment : base.equipment, MAX_STR),
        // R7: new per-entry delays. If the client sends delayEntries, clean it.
        // If the client sends the old `delays` string (or we're reading a base
        // record that only has delays), convert to a single delayEntries entry
        // so the output is always the new format. We ALSO preserve the legacy
        // `delays` string on the record so old code that reads it still works.
        delays: s(src.delays != null ? src.delays : base.delays, MAX_STR),
        delayEntries: (() => {
          if (src.delayEntries != null) return cleanDelayEntries(src.delayEntries);
          if (base.delayEntries != null) return cleanDelayEntries(base.delayEntries);
          // Backward compat: old record has only `delays` string -- surface it as
          // a single entry so the PDF/email renderers have a unified array.
          const legacyStr = s(src.delays != null ? src.delays : base.delays, MAX_STR);
          if (legacyStr.trim()) return [{ description: legacyStr, downtimeHours: null }];
          return [];
        })(),
        // R_OBS: general site observations (new section 6, between Delays and Safety).
        // Backward-compatible: old records that lack this field have it set to ''.
        siteObservations: s(src.siteObservations != null ? src.siteObservations : (base.siteObservations || ''), MAX_STR),
        safety: s(src.safety != null ? src.safety : base.safety, MAX_STR),
        // ---- structured fleet/maintenance fields (HOURS = operating hours, NO $) ----
        equipmentOwned: (src.equipmentOwned != null) ? cleanEquipmentOwned(src.equipmentOwned) : (base.equipmentOwned || []),
        equipmentRental: (src.equipmentRental != null) ? cleanEquipmentRental(src.equipmentRental) : (base.equipmentRental || []),
        maintenance: (src.maintenance != null) ? cleanMaintenance(src.maintenance) : (base.maintenance || []),
        futureIssues: (src.futureIssues != null) ? cleanFutureIssues(src.futureIssues) : (base.futureIssues || []),
        // SharePoint file refs uploaded via /api/field-upload (Hand Logs / GUHM
        // Data). Refs only (name/itemId/webUrl/bucket) -- the bytes live in
        // SharePoint, NOT in KV. NO $.
        attachments: (src.attachments != null) ? cleanAttachments(src.attachments) : (base.attachments || []),
        // Drive-time travel entries. Stripped server-side when travelAllowed()
        // returns false (see travelOk gate below buildBody). Old records without
        // this field return [] so backward compat is preserved. No $ -- hours only.
        travel: (src.travel != null) ? cleanTravel(src.travel) : (base.travel || []),
      };
    }

    // Travel gate: strip travel from sessions that are not travel-enabled.
    // Server is authoritative — travelAllowed(env, session) is the single source
    // of truth (same function used by /api/drive-time and /api/field-lists).
    const travelOk = await travelAllowed(env, session);
    if (!travelOk && parsed && Array.isArray(parsed.travel)) {
      parsed = Object.assign({}, parsed, { travel: [] });
    }

    if (action === 'create') {
      const total = await countReports(env);
      if (total >= MAX_REPORTS) {
        return json({ status: 'error', message: 'Daily report storage is full.' }, 413);
      }
      const body = buildBody(parsed, {});
      if (!body.projectId && !body.projectName) {
        return json({ status: 'error', message: 'A project is required.' }, 400);
      }
      const rec = Object.assign({
        id: rid(),
        status: 'draft',
        createdBy: who,
        createdAt: nowIso,
        updatedAt: nowIso,
        submittedBy: null, submittedAt: null,
        editedBy: null, editedAt: null,
        // side-effect audit (populated on submit): PDF name + SharePoint url,
        // who it was emailed to, and when the 3-step submit completed.
        pdfName: null, pdfWebUrl: null, emailedTo: null, sentAt: null,
      }, body);
      // D1 upsert: atomic per-row INSERT OR REPLACE — no read-modify-write on the
      // full list, so two portals writing concurrently cannot drop each other's record.
      const stamp = await upsertReport(env, rec);
      return json({ ok: true, saved: true, action, record: rec, meta: { updated: stamp } });
    }

    // all other actions need an id
    const id = s(parsed.id, MAX_SHORT);
    const rec = await loadReportById(env, id);
    if (!rec) return json({ status: 'error', message: 'Daily report not found.' }, 404);

    // ---- OWNERSHIP CHECK (update + submit) ----------------------------------
    // Only the record's creator or an admin may modify it.
    // A record with status 'sent' may NOT be edited via 'update' by anyone except
    // admin (it has been emailed and filed; admins may still re-send via 'submit').
    {
      const isAdmin = session && session.role === 'admin';
      // Legacy records were written with createdBy = session.name (display name).
      // New records are written with createdBy = session.uid (stable id).
      // Accept either so existing reports remain editable by their creator.
      const isOwner = rec.createdBy && (
        rec.createdBy === who ||
        (session && session.name && rec.createdBy === session.name)
      );
      if (!isAdmin && !isOwner) {
        return json({ status: 'forbidden', message: 'You may only edit your own reports.' }, 403);
      }
      if (action === 'update' && !isAdmin && rec.status === 'sent') {
        return json({ status: 'forbidden', message: 'A submitted report cannot be edited. Only admins may update sent records.' }, 403);
      }
    }

    if (action === 'update') {
      Object.assign(rec, buildBody(parsed, rec));
      rec.updatedAt = nowIso;
      const stamp = await upsertReport(env, rec);
      return json({ ok: true, saved: true, action, record: rec, meta: { updated: stamp } });
    }

    // ---- SUBMIT: the 3-step flow (PDF -> email -> SharePoint) ---------------
    // NO approval queue. On submit we render the PDF, email it, and save it to
    // SharePoint. FAIL CLOSED: if Graph/SharePoint are not configured we do NOT
    // flip the record to 'sent' and we do NOT silently drop the report - the
    // caller gets a 5xx and the draft is preserved so they can retry.
    // action === 'submit'
    if (!graphConfigured(env)) {
      // Graph creds / SP_DRIVE_ID missing -> cannot email or upload. Fail closed.
      return json({ status: 'error',
        message: 'Submit is unavailable: the server email/SharePoint integration is not configured. Your draft is saved.' }, 503);
    }

    // Read recipients from D1 mailing_lists table (migration 0011).
    // FAIL-SAFE: if D1 is unreachable or the list is empty, surface a warning
    // and skip email.  The record and SP upload still succeed.
    const { recipients, warning: mailingListWarning } = await resolveMailingListWithNames(env.DB, 'daily_report');

    // Stamp submit audit onto the record used to render (so the PDF footer and
    // email reflect the submit), but only persist 'sent' AFTER both side effects
    // succeed. EDIT SEMANTICS: if this report was ALREADY submitted once
    // (submittedAt set OR status already 'sent'), this submit is an EDIT/re-send:
    // preserve the ORIGINAL submittedBy/submittedAt and record editedBy/editedAt
    // from the session instead. A first-time submit sets submittedBy/submittedAt
    // as before and leaves editedBy/editedAt null.
    const isEdit = !!(rec.submittedAt || rec.status === 'sent');
    if (isEdit) {
      rec.editedBy = who;
      rec.editedAt = nowIso;
      // keep rec.submittedBy / rec.submittedAt exactly as originally recorded
    } else {
      rec.submittedBy = who;
      rec.submittedAt = nowIso;
    }

    let token;
    try {
      token = await getGraphToken(env);
    } catch (e) {
      console.error('api/daily-report submit: token mint failed:', e && e.message);
      return json({ status: 'error', message: 'Submit failed: could not reach the mail/SharePoint service. Your draft is saved.' }, 502);
    }

    // Fetch SharePoint photo bytes for 'photos' bucket attachments so the PDF
    // renderer can embed them.  Fail-soft: never blocks submit.
    // IMPORTANT: photos are kept in a LOCAL variable and passed only to the
    // renderer.  They are NEVER written onto rec, stored in D1, or returned
    // in the response — each photo is a base64 blob (up to 4 MB per photo).
    // DR photo bucket map: 'photos' attachment bucket -> sectionPhotos key 'photos'.
    let drSectionPhotos = {};
    try {
      drSectionPhotos = await fetchAttachmentPhotos(
        token, env.SP_DRIVE_ID, rec.attachments,
        { photos: 'photos', obs_photos: 'obs_photos' },
        { maxPhotos: 24, timeoutMs: 4000 }
      );
    } catch {
      // fail-soft: drSectionPhotos stays {} -> PDF renders without embedded photos
    }

    // 1) Render the PDF (pure computation; ZERO $).
    // Pass photos in a spread so rec itself is never mutated.
    let pdfBytes, filename;
    try {
      pdfBytes = renderDailyReportPdf({ ...rec, sectionPhotos: drSectionPhotos });
      filename = pdfFilename(rec);
    } catch (e) {
      console.error('api/daily-report submit: pdf render failed:', e && e.message);
      return json({ status: 'error', message: 'Submit failed while building the PDF. Your draft is saved.' }, 500);
    }

    // 2) Email the PDF to the mailing list (AS peter@). 3) Upload to SharePoint.
    //    If the mailing list is empty/unreachable (mailingListWarning set), skip
    //    email but still upload to SP and finalize the record.
    let uploaded;
    let emailWarning = mailingListWarning || null;
    if (!emailWarning && recipients.length) {
      try {
        // Subject == generated filename without the .pdf extension so they can never drift.
        const subject = filename.replace(/\.pdf$/i, '');
        const bodyText = buildEmailBody(rec);
        await sendReportEmail(env, token, { recipients: recipients.map((r) => r.email), subject, bodyText, pdfBytes, filename });
      } catch (e) {
        console.error('api/daily-report submit: email failed:', e && e.message);
        return json({ status: 'error', message: 'Submit failed while sending the email. Your draft is saved; please retry.' }, 502);
      }
    }
    try {
      uploaded = await uploadReportPdf(env, token, outputFolderId(env), filename, pdfBytes);
    } catch (e) {
      console.error('api/daily-report submit: SharePoint upload failed:', e && e.message);
      // Email already went out (or was skipped), but SharePoint failed.
      return json({ status: 'error',
        message: 'The report' + (emailWarning ? '' : ' was emailed but') + ' could NOT be saved to SharePoint. Please retry or notify an admin.' }, 502);
    }

    // Finalize the record.
    rec.status = 'sent';
    rec.pdfName = filename;
    rec.pdfWebUrl = (uploaded && uploaded.webUrl) || null;
    rec.emailedTo = emailWarning ? [] : recipients.slice(); // [{name,email}]
    rec.sentAt = new Date().toISOString();
    rec.updatedAt = rec.sentAt;

    // Save the report FIRST so it is committed before any sign-off work begins.
    // A failure in sign-off creation must never prevent the report from saving.
    const stamp = await upsertReport(env, rec);
    const submitResponse = json({
      ok: true, saved: true, action, record: rec, meta: { updated: stamp },
      distribution: { emailedTo: rec.emailedTo, pdf: filename, sharepoint: uploaded },
      emailWarning: emailWarning || undefined,
    });

    // ---- Crew sign-offs (after report saved; non-blocking via waitUntil) ------
    // issueSignoffs runs AFTER the response is returned. A large crew cannot hit
    // the 30 s worker limit before the submit saves. Fail-soft: any error only
    // logs / emails owners; it never affects the saved report or the response.
    if (env.DB) {
      context.waitUntil(
        issueSignoffs(env, rec, token, isEdit)
          .catch((e) => console.error('[daily-report] sign-off waitUntil error:', e && e.message))
      );
    }
    // ---------------------------------------------------------------------------

    return submitResponse;
  } catch (err) {
    console.error('api/daily-report POST error:', err);
    return json({ status: 'error', message: 'An internal error occurred.' }, 500);
  }
}
