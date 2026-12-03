// Shared helpers for the crew sign-off system.
//
// Two-token design per SIGNOFF-DATA-CONTRACT.md:
//   token_hash     = SHA-256(auth_token) hex -- never stored plain
//   reminder_token = separate 32B random    -- stored plain for daemon use
//
// Storage: D1 table `crew_signoffs` (migration 0015_crew_signoffs.sql).
// D1 binding: env.DB (same as daily_reports).

// ---- ID helpers ---------------------------------------------------------------

// Slugify an employee name for use in IDs: lowercase, spaces -> _, max 64 chars.
export function slugName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, 64);
}

// Build the sign-off record ID per the data contract.
// Format: so_<reportId>_<slugName>
export function signoffId(reportId, name) {
  return 'so_' + String(reportId) + '_' + slugName(name);
}

// ---- Token generation + hashing -----------------------------------------------

// Generate a 32-byte cryptographically random token, base64url encoded.
export async function generateToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

// SHA-256 of a token, returned as a lowercase hex string.
export async function hashToken(token) {
  const enc = new TextEncoder().encode(String(token));
  const buf = await crypto.subtle.digest('SHA-256', enc);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// Constant-time comparison of two ASCII strings (both hex hashes).
// Returns true only if equal; false if different or if either is empty.
export function tokenHashEq(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---- Activities summary -------------------------------------------------------

// Map scope codes to display nouns (count noun, full system name).
const SCOPE_NOUNS = { ap: 'Columns', ri: 'Inclusions', hp: 'Piles' };
const SCOPE_SYSTEM = {
  ap: 'Aggregate Piers',
  ri: 'Rigid Inclusions',
  hp: 'Helical Piles',
};

// Build the activities summary string from a production array.
// e.g. [{scope:'ap', qty:48, lf:480}] -> "48 Columns & 480 LF Aggregate Piers Installed"
// Multiple scopes: joined with "; ".
export function activitiesSummary(production) {
  if (!Array.isArray(production) || !production.length) return '';
  const parts = [];
  for (const row of production) {
    if (!row || !row.scope) continue;
    const noun   = SCOPE_NOUNS[row.scope]  || 'Elements';
    const system = SCOPE_SYSTEM[row.scope] || String(row.scope).toUpperCase();
    const qty = row.qty != null && row.qty !== '' ? Math.round(Number(row.qty)) : null;
    const lf  = row.lf  != null && row.lf  !== '' ? Math.round(Number(row.lf))  : null;
    if (qty != null && !isNaN(qty) && lf != null && !isNaN(lf)) {
      parts.push(`${qty} ${noun} & ${lf} LF ${system} Installed`);
    } else if (qty != null && !isNaN(qty)) {
      parts.push(`${qty} ${noun} ${system} Installed`);
    } else if (lf != null && !isNaN(lf)) {
      parts.push(`${lf} LF ${system} Installed`);
    }
  }
  return parts.join('; ');
}

// ---- Travel helpers -----------------------------------------------------------

// Find this employee's travel entry and build a "From -> To" description.
// Home end shows as "Home"; job end shows as the project number.
export function travelDescForEmployee(travelEntries, employeeName) {
  if (!Array.isArray(travelEntries) || !employeeName) return '';
  const name = String(employeeName).trim();
  const entry = travelEntries.find((e) =>
    String(e && e.employeeName || '').trim() === name
  );
  if (!entry) return '';
  const from = entry.fromType === 'home'
    ? 'Home'
    : String(entry.fromJob || entry.fromProjectId || entry.fromType || '').trim();
  const to = entry.toType === 'home'
    ? 'Home'
    : String(entry.toJob || entry.toProjectId || entry.toType || '').trim();
  if (!from && !to) return '';
  return (from || '') + ' -> ' + (to || '');
}

// Sum totalMinutes across this employee's travel entries and return drive hours.
// Returns null if no travel found.
export function driveHoursForEmployee(travelEntries, employeeName) {
  if (!Array.isArray(travelEntries) || !employeeName) return null;
  const name = String(employeeName).trim();
  const entry = travelEntries.find((e) =>
    String(e && e.employeeName || '').trim() === name
  );
  if (!entry) return null;
  const mins = entry.totalMinutes != null
    ? Number(entry.totalMinutes)
    : (entry.routeMinutes != null ? Number(entry.routeMinutes) : null);
  if (mins == null || isNaN(mins)) return null;
  // Round to 2 decimal places
  return Math.round((mins / 60) * 100) / 100;
}

// ---- Email resolution ---------------------------------------------------------

// Look up the @pierfoundations.com email for a crew member name in D1 users table.
// Returns the email string on success, null if not found or on error.
export async function resolveEmail(db, name) {
  if (!db || !name) return null;
  try {
    const row = await db
      .prepare(
        "SELECT email FROM users WHERE name = ? AND email LIKE '%@pierfoundations.com' LIMIT 1"
      )
      .bind(String(name).trim())
      .first();
    if (row && row.email && String(row.email).includes('@pierfoundations.com')) {
      return String(row.email).trim().toLowerCase();
    }
  } catch (e) {
    console.warn('[signoff] resolveEmail D1 error:', e && e.message);
  }
  return null;
}

// ---- Sign-off record factory --------------------------------------------------

// Build a complete D1 insert row for a crew member.
// auth_token = raw token (goes in the email URL); only token_hash is stored.
// Returns { row, auth_token } where auth_token is the value to embed in the URL.
export async function buildSignoffRow({
  reportId,
  reportDate,
  employeeName,
  employeeEmail,
  crew,          // crew array from rec (to find this person's data)
  travelEntries, // rec.travel array
  production,    // rec.production array
}) {
  const auth_token     = await generateToken();
  const reminder_token = await generateToken();
  const token_hash     = await hashToken(auth_token);
  const id             = signoffId(reportId, employeeName);
  const nowIso         = new Date().toISOString();

  // Find this crew member's row
  const cm = Array.isArray(crew)
    ? crew.find((m) => String(m.name || '').trim() === String(employeeName).trim())
    : null;

  const onsiteHours = cm && cm.hours != null && cm.hours !== '' ? Number(cm.hours) : null;
  const onsiteReg   = onsiteHours != null ? Math.min(8, onsiteHours) : null;
  const onsiteOt    = onsiteHours != null ? Math.max(0, onsiteHours - 8) : null;

  return {
    auth_token,         // NOT stored in D1; caller embeds in email URL
    row: {
      id,
      report_id:      reportId,
      report_date:    reportDate,
      employee_name:  String(employeeName).trim(),
      employee_email: employeeEmail || '',
      token_hash,
      reminder_token,
      status:         'pending',
      note:           '',
      signed_at:      null,
      created_at:     nowIso,
      updated_at:     nowIso,
      onsite_hours:   onsiteHours,
      onsite_reg:     onsiteReg,
      onsite_ot:      onsiteOt,
      drive_hours:    driveHoursForEmployee(travelEntries, employeeName),
      per_diem:       cm && cm.perDiem ? 1 : 0,
      job_number:     '',           // set by caller from rec.projectId
      cost_code:      cm ? String(cm.costCode || '') : '',
      activities:     activitiesSummary(production),
      start_time:     cm ? String(cm.start || '') : '',
      end_time:       cm ? String(cm.end || '') : '',
      travel_desc:    travelDescForEmployee(travelEntries, employeeName),
      exported:       0,
      export_week:    null,
    },
  };
}

// ---- D1 write helpers ---------------------------------------------------------

// Insert or replace a sign-off row in D1.
export async function upsertSignoff(db, row) {
  await db.prepare(`
    INSERT OR REPLACE INTO crew_signoffs (
      id, report_id, report_date, employee_name, employee_email,
      token_hash, reminder_token, status, note, signed_at,
      created_at, updated_at,
      onsite_hours, onsite_reg, onsite_ot, drive_hours,
      per_diem, job_number, cost_code, activities,
      start_time, end_time, travel_desc,
      exported, export_week
    ) VALUES (
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?
    )
  `).bind(
    row.id,            row.report_id,     row.report_date,  row.employee_name, row.employee_email,
    row.token_hash,    row.reminder_token, row.status,      row.note,          row.signed_at,
    row.created_at,    row.updated_at,
    row.onsite_hours,  row.onsite_reg,    row.onsite_ot,    row.drive_hours,
    row.per_diem,      row.job_number,    row.cost_code,    row.activities,
    row.start_time,    row.end_time,      row.travel_desc,
    row.exported,      row.export_week
  ).run();
}

// Load a sign-off row by token: tries SHA-256(token) as token_hash first,
// then tries reminder_token equality. Returns the row or null.
export async function loadByToken(db, token) {
  if (!db || !token) return null;
  const h = await hashToken(token);

  // Try initial link (hashed lookup).
  try {
    const row = await db
      .prepare('SELECT * FROM crew_signoffs WHERE token_hash = ?')
      .bind(h)
      .first();
    if (row) return row;
  } catch (e) {
    console.warn('[signoff] token_hash lookup error:', e && e.message);
  }

  // Try reminder link (plain equality).
  try {
    const row = await db
      .prepare('SELECT * FROM crew_signoffs WHERE reminder_token = ?')
      .bind(String(token))
      .first();
    if (row) return row;
  } catch (e) {
    console.warn('[signoff] reminder_token lookup error:', e && e.message);
  }

  return null;
}

// Update a sign-off row to agreed or disputed.
export async function updateSignoff(db, id, { status, note, signed_at }) {
  await db
    .prepare(
      'UPDATE crew_signoffs SET status = ?, note = ?, signed_at = ?, updated_at = ? WHERE id = ?'
    )
    .bind(status, note || '', signed_at, new Date().toISOString(), id)
    .run();
}

// Load all sign-off rows for a report (used to build re-submit delta).
export async function loadSignoffsByReport(db, reportId) {
  if (!db || !reportId) return [];
  try {
    const result = await db
      .prepare('SELECT * FROM crew_signoffs WHERE report_id = ?')
      .bind(String(reportId))
      .all();
    return result.results || [];
  } catch (e) {
    console.warn('[signoff] loadSignoffsByReport error:', e && e.message);
    return [];
  }
}

// ---- Sign-off key: fingerprint of the crew line that drives re-issue decision -

// Fingerprint the parts of a crew row that matter for sign-off equality.
// If any of these change on re-submit, we re-issue the sign-off.
export function crewLineKey(crewMember) {
  if (!crewMember) return '';
  return JSON.stringify({
    h: String(crewMember.hours ?? ''),
    s: String(crewMember.start || ''),
    e: String(crewMember.end   || ''),
    c: String(crewMember.costCode || ''),
    p: !!crewMember.perDiem,
  });
}
