// Shared authentication / authorization helpers for the PF Platform.
// Web Crypto ONLY (crypto.subtle) — no external libraries. Runs in the
// Cloudflare Pages Functions (Workers) runtime.
//
// SECURITY MODEL (for the COO security review):
//  - Passwords are stored as PBKDF2-HMAC-SHA256 hashes with a per-user random
//    salt and a high iteration count (see PBKDF2_ITERATIONS). Plaintext is
//    NEVER stored, logged, or returned. Verification is constant-time.
//  - Sessions are STATELESS signed cookies (HMAC-SHA256 with PF_TOKEN_SECRET).
//    The cookie carries {uid, role, exp}; the signature is verified and
//    constant-time compared BEFORE the payload is trusted. This reuses the
//    exact signing pattern already proven in functions/_middleware.js, so the
//    new per-user sessions are interchangeable with the existing gate.
//  - Role checks are SERVER-SIDE. A field_ops session cannot reach financial /
//    contract / preconstruction endpoints even by typing the URL directly —
//    enforcement lives in the Functions, not the UI.
//  - Fails CLOSED: a missing secret / unreadable token -> denied, never
//    "allow by default".

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12h working session
export const PBKDF2_ITERATIONS = 100000;           // Cloudflare Workers Web Crypto caps PBKDF2 at 100000
const PBKDF2_HASH = 'SHA-256';
const PBKDF2_KEYLEN_BYTES = 32;                    // 256-bit derived key
const SALT_BYTES = 16;
export const SESSION_COOKIE = 'pf_session';        // new per-user session cookie

// ---------------------------------------------------------------------------
// base64url helpers
// ---------------------------------------------------------------------------
export function b64urlEncode(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Constant-time comparison of two strings. Avoids timing side-channels on both
// password hashes and HMAC signatures.
export function timingSafeEqual(a, b) {
  a = String(a);
  b = String(b);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------------------------------------------------------------------------
// PBKDF2 password hashing
// ---------------------------------------------------------------------------

// Derive a PBKDF2 hash for `password` against a given salt (Uint8Array) and
// iteration count. Returns a base64url string of the derived key bytes.
async function pbkdf2(password, saltBytes, iterations) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: PBKDF2_HASH },
    keyMaterial,
    PBKDF2_KEYLEN_BYTES * 8
  );
  return b64urlEncode(new Uint8Array(bits));
}

// Hash a NEW password. Generates a fresh random salt and returns the salt +
// hash (both base64url) and the iteration count so the stored record is
// self-describing and verifiable later.
export async function hashPassword(password) {
  const saltBytes = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const salt = b64urlEncode(saltBytes);
  const hash = await pbkdf2(password, saltBytes, PBKDF2_ITERATIONS);
  return { salt, hash, iterations: PBKDF2_ITERATIONS };
}

// Verify a candidate password against a stored {salt, hash, iterations}.
// Constant-time. Returns boolean.
export async function verifyPassword(password, storedHash, storedSalt, iterations) {
  if (!storedHash || !storedSalt) return false;
  const iters = Number(iterations) || PBKDF2_ITERATIONS;
  let saltBytes;
  try { saltBytes = b64urlDecode(storedSalt); } catch { return false; }
  const candidate = await pbkdf2(password, saltBytes, iters);
  return timingSafeEqual(candidate, storedHash);
}

// ---------------------------------------------------------------------------
// Signed stateless session tokens (HMAC-SHA256)
// ---------------------------------------------------------------------------

async function hmac(payloadB64, secret) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  return b64urlEncode(new Uint8Array(sig));
}

// Mint a per-user session token: base64url(JSON{uid,role,name,iat,mr,exp}).signature
// `mustReset` (mr) marks a RESTRICTED session: the user authenticated correctly
// but must change a temporary password. A restricted session may ONLY reach the
// password-reset endpoint/page (enforced in the middleware), never the portal.
// `iat` (issued-at, epoch seconds) supports session revocation after a password
// reset: sessions issued before the revocation time are invalidated by the
// middleware's checkSessionRevoked() check.
export async function mintSession(
  { uid, role, name, mustReset }, secret, ttlMs = SESSION_TTL_MS
) {
  const claims = {
    uid,
    role,
    name: name || '',
    iat: Math.floor(Date.now() / 1000), // issued-at (for revocation check)
    exp: Date.now() + ttlMs,
  };
  if (mustReset) claims.mr = 1; // restricted: reset-only
  const payload = b64urlEncode(new TextEncoder().encode(JSON.stringify(claims)));
  const sig = await hmac(payload, secret);
  return `${payload}.${sig}`;
}

// Restricted sessions get a SHORTER TTL (just long enough to change a password).
export const RESET_SESSION_TTL_MS = 15 * 60 * 1000; // 15 minutes

// Is this a restricted (must_reset) session?
export function isRestrictedSession(session) {
  return !!(session && (session.mr === 1 || session.mr === true));
}

// Verify a session token. Returns the decoded session object {uid,role,name,exp}
// on success, or null on any failure (bad signature, expired, malformed).
// The signature is verified and constant-time compared BEFORE the payload is
// parsed/trusted.
export async function verifySession(token, secret) {
  try {
    if (!token || !secret) return null;
    const dot = token.lastIndexOf('.');
    if (dot < 1) return null;
    const payload = token.slice(0, dot);
    const sig = token.slice(dot + 1);

    const expected = await hmac(payload, secret);
    if (!timingSafeEqual(sig, expected)) return null;

    const data = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
    if (typeof data.exp !== 'number' || data.exp <= Date.now()) return null;
    if (!data.uid || !data.role) return null;
    return data;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Session revocation (password-reset invalidation)
// ---------------------------------------------------------------------------
//
// When a user resets their password (either via forgot-password flow or the
// must_reset forced-reset flow), call `revokeOldSessions(uid, kv)` to write
// a KV key recording the revocation epoch. The middleware reads this key and
// rejects sessions whose `iat` is before the revocation epoch.
//
// DESIGN CHOICE: the revocation check fails OPEN on KV error. If PF_SCHEDULE
// is unavailable, outstanding sessions retain their natural 12h expiry rather
// than locking out all users. The risk of a stale session surviving a KV
// outage is accepted as less harmful than a portal-wide outage. This choice is
// intentional and documented — do not change it without owner review.
//
// KV key: `revoked:<uid>` = epoch seconds (string), TTL 12h (matches session TTL).
// Sessions without `iat` are treated as iat=0 (before any revocation → revoked).

// Returns true on success, false on KV failure (best-effort; caller may also log).
export async function revokeOldSessions(uid, kv) {
  if (!kv || !uid) return true; // nothing to do — not a failure
  try {
    const now = Math.floor(Date.now() / 1000);
    await kv.put(`revoked:${uid}`, String(now), { expirationTtl: 12 * 3600 });
    return true;
  } catch (e) {
    // Log error class only — no uid, no email, no token in log output.
    console.error('session_revoke_failed', e?.constructor?.name || 'Error');
    return false; // caller should also log if it checks the return value
  }
}

// Check whether `session` has been revoked. Returns true (revoked) or false
// (valid, check not possible, or KV error).
export async function checkSessionRevoked(session, kv) {
  if (!kv || !session || !session.uid) return false;
  try {
    const raw = await kv.get(`revoked:${session.uid}`);
    if (!raw) return false;
    const revEpoch = parseInt(raw, 10);
    if (!Number.isFinite(revEpoch)) return false;
    // iat missing → treat as epoch 0 (before any revocation → revoked)
    const iat = typeof session.iat === 'number' ? session.iat : 0;
    return iat < revEpoch;
  } catch {
    return false; // KV error → fail open (see DESIGN CHOICE above)
  }
}

// Cookie helpers
// ---------------------------------------------------------------------------
export function getCookie(cookieString, name) {
  const match = (cookieString || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
  return match ? match[1] : null;
}

export function sessionCookie(token, maxAgeSec) {
  const ttl = typeof maxAgeSec === 'number' ? maxAgeSec : Math.floor(SESSION_TTL_MS / 1000);
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${ttl}`;
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

// ---------------------------------------------------------------------------
// Role-based access control (server-side)
// ---------------------------------------------------------------------------
//
// Roles (per docs/portal-rebuild/ARCHITECTURE-EDITABILITY.md, Access control):
//   admin        — Brad. Full access + user management.
//   partner      — Jonathan, Derek. Full view + edit their domains.
//   business_dev — BD staff. Sees PROJECT-level financials (per-job records,
//                  budget-vs-actual for a job, awarded-project contract values,
//                  the precon pipeline, BD's own tools) but NOT company-wide /
//                  global financials (cross-job revenue/AR rollups, company P&L,
//                  the global pricing master, sync-meta, global financial
//                  dashboards). Enforced SERVER-SIDE, even by direct URL.
//   field_ops    — field crew. ONLY Field Operations. NO financials / contracts /
//                  preconstruction, even by direct URL.
//
// We model access as a set of "areas" each role may touch, and tag sensitive
// API endpoints with a required area. The default-deny posture: an endpoint
// tagged with an area that the role does NOT hold returns 403.

export const ROLES = ['admin', 'partner', 'business_dev', 'field_ops', 'hr'];

// Area -> which roles may access it. Anything not listed defaults to admin-only.
//
// FINANCIAL VISIBILITY SPLIT (item E): the single old `financials` area is split
// into TWO tiers so business_dev can see PROJECT-level financials but never
// company-wide/global financials:
//   financials        = PROJECT-level financials (per-job records,
//                       budget-vs-actual for ONE job, awarded contract values).
//                       Allowed: admin, partner, business_dev.
//   financials_global = company-wide / global financials (cross-job revenue/AR
//                       rollups, company P&L, the global pricing master,
//                       sync-meta, company insurance, the estimating template).
//                       Allowed: admin, partner ONLY (business_dev + field_ops
//                       BLOCKED). This is the "fail-safe" bucket: when unsure,
//                       classify here.
const AREA_ROLES = {
  // Field crew areas — field_ops + partner + business_dev + admin
  field_ops:        ['admin', 'partner', 'business_dev', 'field_ops'],
  schedule:         ['admin', 'partner', 'business_dev', 'field_ops'], // crew schedule (operational)
  // PROJECT-level financials — admin + partner + business_dev (field_ops BLOCKED)
  financials:       ['admin', 'partner', 'business_dev'],
  // Company-wide / GLOBAL financials — partner + admin ONLY (BD + field_ops BLOCKED)
  financials_global:['admin', 'partner'],
  // Contracts + subcontracts — BD sees these (Brad 2026-06-23). admin + partner + business_dev.
  contracts:        ['admin', 'partner', 'business_dev'],
  // Preconstruction = the bid/opportunity pipeline — BD domain. BD + partner + admin.
  preconstruction:  ['admin', 'partner', 'business_dev'],
  // Estimating: the COMPANY estimating TEMPLATE is global (financials_global).
  // The estimating AREA (if any per-job estimating page is added) is BD-domain.
  estimating:       ['admin', 'partner', 'business_dev'],
  // BD's own tools/opportunity data — admin + partner + business_dev.
  business_dev:     ['admin', 'partner', 'business_dev'],
  documents:        ['admin', 'partner', 'business_dev'], // /api/doc proxy — BD needs it to view embedded contracts/subcontracts (Brad 2026-06-23)
  general:          ['admin', 'partner', 'business_dev', 'field_ops'], // non-sensitive shared data
  // HR module — TIGHT scope (Melanie confirmed): admin + the dedicated `hr`
  // role ONLY. Partners are NOT included. Employee records, onboarding, time
  // off, performance, and compliance are HR-confidential. Default-deny: any
  // role not listed here is blocked from the /hr/ area by direct URL too.
  hr:               ['admin', 'hr'],
  // CRM module (future) — admin + partner + business_dev. Agreed target scope
  // for the upcoming CRM area. Harmless to pre-declare: no /crm/ path is mapped
  // yet, so this only takes effect once the CRM module is wired. Default-deny
  // still applies to any role not listed.
  crm:              ['admin', 'partner', 'business_dev'],
  // Admin-only
  user_admin:       ['admin'],
  // Opportunity email-bridge (the external email daemon authenticates as admin):
  // GET ?pending=1 + POST {action:'mark-emailed'} are ADMIN ONLY. business_dev
  // is DENIED these (its create/update/decide actions use the business_dev area).
  opp_email_bridge: ['admin'],
  // BD quick-send bridge (a FUTURE send daemon authenticates as admin). GET
  // ?pending=1 + POST {action:'mark-sent'} are ADMIN ONLY. business_dev is
  // DENIED these (its template/queue actions use the business_dev area). NOTE:
  // sending is intentionally OFF for now; the platform only QUEUES a record.
  bd_send_bridge:   ['admin'],
  // Password-reset endpoint: reachable by ANY authenticated role (incl. a
  // restricted must_reset session). The restriction (ONLY this endpoint) is
  // enforced separately via the `restricted` session flag in the middleware,
  // not by role — a restricted session is blocked from every other area.
  reset:            ['admin', 'partner', 'business_dev', 'field_ops'],
  // Public: no session required at all. The middleware exempts these paths before
  // the session gate fires. If roleCanAccess IS called (tests, future code), any
  // authenticated role passes (the endpoint validates its own token or no-auth).
  public:           ['admin', 'partner', 'business_dev', 'field_ops', 'hr'],
};

// Does `role` have access to `area`? Unknown area => admin-only (fail closed).
export function roleCanAccess(role, area) {
  if (!ROLES.includes(role)) return false;
  const allowed = AREA_ROLES[area];
  if (!allowed) return role === 'admin'; // unknown/sensitive => admin only
  return allowed.includes(role);
}

// Guard helper for Functions. Returns null if allowed, or a 403 Response if not.
// Usage in an endpoint:
//   const denied = requireArea(context.data.session, 'financials');
//   if (denied) return denied;
export function requireArea(session, area) {
  if (!session || !roleCanAccess(session.role, area)) {
    return new Response(JSON.stringify({
      status: 'forbidden',
      message: 'You do not have access to this area.',
    }), {
      status: 403,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
    });
  }
  return null;
}

// Map a request pathname to the area it touches, so the middleware can gate
// BOTH static pages (*.html) and API routes — in ADDITION to per-endpoint
// requireArea() calls (defense-in-depth).
//
// POSTURE: DEFAULT-DENY. Anything not explicitly allow-listed below resolves to
// the admin-only `user_admin` area, so an unmapped/new path is BLOCKED for
// field_ops (and partner) until it is deliberately classified. This inverts the
// old fail-OPEN 'general' default that made the static surface security theater.
//
// Static asset directories (css/js/images/fonts/etc.) are non-sensitive and are
// allow-listed as 'general' so the field crew's pages can load their styling.
// The login/reset/public pages are handled by PUBLIC_PATHS / restricted sessions
// in the middleware and never reach a normal area check.

// Static asset path prefixes that are safe for everyone (styling/scripts/media).
//
// NOTE (SEC-09 fix): '/data/' is deliberately NOT in this list. The sensitive
// pages are client-side shells that pull their payload from /data/*.{js,json}
// (bid log, project history, pricing, budgets, contracts, GC financial
// contacts). Allow-listing the whole /data/ prefix here made the page-level
// RBAC security theater: a field_ops user could just GET /data/bid-log.json
// directly. /data/ files are now classified individually by DATA_FILE_AREAS
// below, default-deny.
const STATIC_ASSET_PREFIXES = [
  '/css/', '/js/', '/images/', '/img/', '/assets/', '/fonts/', '/icons/',
  '/media/', '/vendor/', '/static/', '/design-studio/',
];

// Static asset file extensions safe for everyone (no data leakage by themselves;
// the SENSITIVE data lives in the .html pages, the /api routes, and /data/*
// files — all classified below). This lets shared CSS/JS/img load on field_ops
// pages. NOTE: .js/.mjs/.json are EXCLUDED here so that /data/*.{js,json} cannot
// fall through to 'general' by extension; they MUST be classified by
// DATA_FILE_AREAS (default-deny). Real shared scripts live under /js/ /vendor/
// /assets/ /design-studio/ which are prefix-allow-listed above.
const STATIC_ASSET_EXT_RE =
  /\.(css|map|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot|txt|webmanifest)$/i;

// ---------------------------------------------------------------------------
// /data/ payload classification (SEC-09)
// ---------------------------------------------------------------------------
// The /data/ directory holds the ACTUAL sensitive payload that the client-side
// page shells load. Every file is classified by CONTENT here. DEFAULT-DENY:
// any /data/ file NOT explicitly listed as field-safe is treated as sensitive
// (admin/partner only). This is the hard server-side boundary — gating the
// .html shell does nothing because field_ops can fetch the data file directly.
//
// Field-safe files contain ONLY operational data with NO dollar amounts, bid /
// contract values, margins, pricing, budgets, wages, or financial contacts:
//   - production / progress (cols, LF, days, % complete — no $)
//   - crew schedule (crews, equipment, job sequence — no $)
//   - timesheets (employee hours, cost-CODE labels, per-diem night COUNTS — no
//     wages/rates/dollar amounts)
const DATA_FILE_AREAS = {
  // ---- FIELD-SAFE (field_ops + business_dev + partner + admin) ----
  '/data/production-data.js':        'field_ops', // cols/LF/days — no $
  '/data/progress-data.js':          'field_ops', // GUHMA % completion — no $
  '/data/timesheets.js':             'field_ops', // hours/cost-codes/names — no $ wages
  '/data/fo-projects-field.js':      'field_ops', // SEC-09 field-safe project list (no $/GC/contract)
  '/data/fo-detail-index.js':        'field_ops', // Field Ops smart-search detail index (vendors/contacts/materials/schedule/QAQC) — money-scrubbed, no $/contract/gc_name
  '/data/schedule-field.js':         'schedule',  // SEC-12 field-safe schedule derivative (no value/gc_name)
  // Inventory tab seed feed (Derek's Inventory module, v1). EVERYONE-VIEWABLE:
  // 'general' area = admin/partner/business_dev/field_ops so the WHOLE company can
  // READ inventory. Carries ZERO financials (part #s + quantities + supplier NAMES
  // only; no $/pricing/margins). EDITING (Actual Qty) is separately gated OFFICE-only
  // in the /api/inventory POST handler (financials area). Without this explicit
  // entry the file would fall through to default-deny (admin-only) and the crew
  // could not load the tab.
  '/data/inventory.js':              'general',    // Inventory seed: part#s + quantities + supplier names — no $, everyone-viewable

  // ---- PROJECT-LEVEL financials (admin/partner/business_dev — field_ops BLOCKED) ----
  // Item E: per-job financial records. BD needs these to work opportunities &
  // awarded projects. NOT company-wide rollups.
  '/data/project-records.js':      'financials',      // PROJECT: per-job $ values, cost
  '/data/project-record-poet.js':  'financials',      // PROJECT: per-job contract_value (POET)
  '/data/budget-actual-poet.js':   'financials',      // PROJECT: per-job budget/cost/invoice/profit
  '/data/cost-code-template.js':   'financials',      // PROJECT: standard cost-code template (ZEROED money) — seeds per-project Budget vs Actual; office only, field_ops BLOCKED
  '/data/awarded-projects.js':     'financials',      // PROJECT: awarded-project contract values + GC
  '/data/project-master.json':     'financials',      // PROJECT: per-job contract_value/margin/profit
  '/data/project-dashboard.js':    'financials',      // PROJECT: per-project tracked items (Financials section OMITTED) - admin/partner/business_dev, field_ops BLOCKED
  '/data/pm-overlay.js':           'financials',      // PROJECT: KV-mirror placeholder (PM overlay read via /api/pm-project) - reserved
  '/data/shop-dwg-info.js':        'financials',      // PROJECT: 'Shop Dwg Info' SharePoint folder webUrl per project (PF Design Submittal GC-prerequisites checklist link) — no $, office-only (admin/partner/business_dev), field_ops BLOCKED
  '/data/pf-design-submittal.js':  'financials',      // PROJECT: 'Approved Shop Dwgs' SharePoint folder webUrl per project (Engineering & Design folder link; file name/global kept from Stage 1) — no $, office-only (admin/partner/business_dev), field_ops BLOCKED
  '/data/safety-folder.js':        'financials',      // PROJECT: '06 - Safety' SharePoint folder webUrl per project (Site Specific Safety Plan (SSSP) link, Field Ops area) — no $, office-only (admin/partner/business_dev), field_ops BLOCKED
  '/data/pay-apps.js':             'financials',      // PROJECT: per-project 'PA #NN' pay-app FILES (webUrl links) auto-listed from the Invoicing folder (Pay Applications auto-rows) — no $ figures, office-only (admin/partner/business_dev), field_ops BLOCKED
  '/data/project-history.js':      'financials',      // PROJECT: per-job ContractValue/totalContractValue
  // Estimated Stone tonnage per turnover project (Brad 2026-08-14: "Derek can see
  // that as well ... everything I and Jonathan can both see"). PROJECT-level
  // estimating figure -> classified 'financials' = admin + partner + business_dev,
  // so BOTH partners (Jonathan + Derek-as-partner) see the value instead of the
  // amber blank; field_ops STILL BLOCKED (not in the financials area). Previously
  // unclassified -> fell through to default-deny (admin-only), which is why only
  // Brad saw it. This entry matches how the other partner-visible per-job financial
  // feeds (project-records / awarded-projects / bid-log) are gated.
  '/data/turnover-stone.js':       'financials',      // PROJECT: Estimated Stone tonnage per turnover job — partner+BD visible, field_ops BLOCKED
  '/data/precon-pipeline.js':      'preconstruction', // PROJECT/BD: opportunity pipeline ($ per opp) — BD domain
  '/data/feasibility-history.js':  'preconstruction', // PROJECT/BD: completed feasibility studies (verdict/drivers), no $; precon analysis, field_ops BLOCKED
  '/data/project-master.js':       'preconstruction', // PROJECT/BD: PF Project Master (number/name/diameter/true award date) — no $; precon awarded surface
  '/data/precon-dashboard.js':     'preconstruction', // PROJECT/BD: precon PERIOD KPIs (invites/bids/awarded/win rate) — BD domain, field_ops BLOCKED
  '/data/precon-historical.js':    'preconstruction', // PROJECT/BD: historical win/loss bid log by year (read-only) — BD domain, field_ops BLOCKED
  '/data/bd-master.json':          'business_dev',    // BD: EIN/tax id/credit-app, GC contacts — BD's own tool
  '/data/bd-dashboard.js':         'business_dev',    // BD: BD PERIOD KPIs (interactions/companies contacted/totals) — BD's own tool, field_ops BLOCKED
  '/data/bd-records.js':           'business_dev',    // BD CRM base: companies + linked contacts (read-only base) — BD's own tool, field_ops BLOCKED
  '/data/opportunities.js':        'business_dev',    // BD CRM: opportunities base (read-only) — BD's own tool, field_ops BLOCKED
  '/data/gc-targets.js':           'business_dev',    // BD CRM: GC target accounts by sector (read-only) — BD's own tool, field_ops BLOCKED
  '/data/bd-templates.js':         'business_dev',    // BD CRM: email-template + doc-registry seed (read-only) — BD's own tool, field_ops BLOCKED

  // ---- HR DIRECTORY (admin + hr ONLY — everyone else BLOCKED) ----
  // Curated NON-SENSITIVE HR directory roster (name/title/dept/location/startDate/
  // status/workEmail/workPhone ONLY). Contains ZERO comp/tax/SSN/benefits/payment
  // data (those stay document-only in SharePoint). Gated to the `hr` area
  // (admin + hr role) as defense-in-depth: even a direct GET of the raw file is
  // denied to non-hr roles. The portal HR module reads this through /api/hr, not
  // the raw file, but this classification ensures the file itself never leaks.
  '/data/hr-roster.json':          'hr',              // HR directory: safe fields only, admin+hr

  // ---- COMPANY-WIDE / GLOBAL financials (admin/partner ONLY — BD + field_ops BLOCKED) ----
  // Item E: cross-job rollups, company P&L, the global pricing master, company
  // insurance, sync-meta, the company estimating template. BD must NOT see these.
  '/data/projects-data.js':        'financials_global', // GLOBAL: revenue/AR/paid-unpaid across ALL jobs
  '/data/live-data.js':            'financials_global', // GLOBAL: live mirror — bid/contract/cost across jobs
  '/data/pricing-data.js':         'financials_global', // GLOBAL: company pricing master
  '/data/sync-meta.json':          'financials_global', // GLOBAL: cross-job counts + sensitive source URLs
  '/data/pf-coi.js':               'financials_global', // GLOBAL: company insurance policy/broker detail
  '/data/insurance-baseline.js':   'financials_global', // GLOBAL: company policy limits/carriers
  '/data/estimate-template.json':  'financials_global', // GLOBAL: company estimating template (cost/amount basis)
  '/data/pf-dashboard.js':         'financials_global', // GLOBAL: company-wide monthly KPI/financial dashboard (income/expenses/margins/cash) — OWNERS ONLY
  // bid-log.json: BD domain (opportunities) BUT carries per-row margins + GC
  // financial contacts across ALL bids (company-wide bid economics). Classified
  // CONSERVATIVELY as financials_global (BD BLOCKED) per the spec — BD reaches
  // opportunities through precon-pipeline.js, which is the bucketed pipeline view.
  '/data/bid-log.json':            'financials', // BD sees the FULL bid log (Brad 2026-06-23); field_ops still BLOCKED

  // ---- SCHEDULE raw feeds (admin/partner ONLY — field_ops BLOCKED) ----
  // SEC-12: the raw schedule seed/state/data files each carry per-job contract
  // `value` ($) + `gc_name`. These are PROJECT-level financial data; BD legitimately
  // works projects, so they stay 'financials' (BD allowed, field_ops blocked).
  // The crew gets schedule-field.js (above), a $/GC-stripped derivative.
  '/data/schedule-seed.js':          'financials',      // PROJECT: per-job value + gc_name
  '/data/schedule-seed-state.json':  'financials',      // PROJECT: per-job value + gc_name
  '/data/schedule-data.js':          'financials',      // PROJECT: per-job value + gc_name
};

// Sensitive HTML pages -> their area. field_ops is BLOCKED from all of these.
// Anything that surfaces financials, contracts, pricing, or preconstruction.
const PAGE_AREAS = {
  '/project-history.html':   'financials',       // PROJECT: per-job contract values / awards — BD ok
  '/pricing.html':           'financials_global',// GLOBAL: company pricing master — BD blocked
  '/subcontracts.html':      'contracts',        // contracts — partner/admin only (BD blocked)
  '/quickbooks-guide.html':  'financials_global',// GLOBAL: company QB/accounting — BD blocked
  '/next-sprint.html':       'preconstruction',  // BD: precon/opportunity sprint planning — BD ok
  '/3-day-sprint.html':      'preconstruction',  // BD: precon/opportunity sprint planning — BD ok
  '/alpha-review.html':      'financials_global',// GLOBAL: internal company financial/ops review — BD blocked
  '/coo-checklist.html':     'financials_global',// GLOBAL: COO/company oversight — BD blocked
  '/peter-cheatsheet.html':  'financials_global',// GLOBAL: internal company cheatsheet — BD blocked
  // Drive-time admin: home address and project override management. OWNER-ONLY
  // (admin + partner only). Home addresses are PRIVATE. Same area as other owner
  // tools so BD and field_ops are blocked from even loading the page.
  '/drive-time-admin.html':  'financials_global',
  '/drive-time-admin':       'financials_global', // CF Pages clean-URL form (308 from .html)
  '/sop-additions.html':            'preconstruction', // BD: precon SOPs — BD ok
  '/sop-additions-standalone.html': 'preconstruction', // BD: precon SOPs — BD ok
  '/manual.html':            'general',          // platform how-to (non-sensitive)
  '/onboarding.html':        'general',          // onboarding (non-sensitive)
  '/training.html':          'general',          // role training (non-sensitive)
  '/index.html':             'general',          // portal home/landing
  '/denied.html':            'general',          // access-denied notice (any auth user)
  '/reset-password.html':    'general',          // reset UI (restricted-session gated separately)
  // Vendor / parts-supplier directory. VENDORS_GO_LIVE=true (2026-11-19):
  // opened to all field portal users. Classified 'field_ops' so admin/partner/
  // business_dev/field_ops all pass RBAC; hr blocked. ZERO financials.
  // _middleware.js vendorsAllowed() is still enforced (belt+suspenders).
  '/vendors.html':           'field_ops',
  '/vendors':                'field_ops',        // CF Pages clean-URL form (308 from .html)
  // Service Log page (equipment service history, Derek 2026-11-14). Classified
  // 'user_admin' so only admin-role users pass the RBAC check; _middleware.js
  // applies an additional UID preview gate (SERVICELOG_ALLOWED_UIDS). When
  // SERVICELOG_GO_LIVE=true the page reads can be opened to field_ops — change
  // both this entry and the /api/service-log entry and redeploy. Carries cost data.
  '/service-log.html':       'user_admin',
  '/service-log':            'user_admin',       // CF Pages clean-URL form (308 from .html)
};

// HTML pages the FIELD CREW is explicitly allowed to reach (their operational
// surface). Everything here resolves to 'field_ops' or 'general'.
const FIELD_PAGES = {
  '/daily-production.html':  'field_ops',         // daily logs / production
  '/schedule.html':          'schedule',          // crew schedule (operational)
  '/schedule':               'schedule',          // CF Pages clean-URL form (308 from .html)
  // Field Companion (AI field-search) standalone page. field_ops area =
  // admin/partner/business_dev/field_ops so crew, BD, partners AND admins can
  // deep-link straight to the tool. WITHOUT this it fell to the default
  // 'user_admin' (admin-only) -> partners/crew were bounced to /denied.html and
  // never reached the tool (only admins like Brad worked, masking the gap).
  // The /api/field-companion endpoint is separately gated to field_ops + carries
  // the money firewall; this only governs loading the HTML shell.
  '/field-sample.html':      'field_ops',
  '/field-sample':           'field_ops',          // CF Pages clean-URL form (308 from .html)
  // NEW canonical filename for the tool (cache-bust: browsers that cached the old
  // /field-sample.html with the pre-echo-key polling never requested this URL, so
  // they cannot serve it from cache). Same field_ops gate. Old URLs kept working.
  '/field-companion.html':   'field_ops',
  '/field-companion':        'field_ops',          // CF Pages clean-URL form
  // Site Readiness Form standalone page (Derek 2026-10-20). field_ops area so
  // the crew and office can both access it. Operational data only, no financials.
  '/equipment-inspection.html': 'field_ops',
  '/equipment-inspection':     'field_ops',          // CF Pages clean-URL form
  '/site-readiness.html':    'field_ops',
  '/site-readiness':         'field_ops',           // CF Pages clean-URL form
  // Daily Report standalone form (field portal round 2 — split from index.html).
  // field_ops area = admin/partner/business_dev/field_ops. Operational data only.
  '/daily-report.html':      'field_ops',
  '/daily-report':           'field_ops',           // CF Pages clean-URL form
  // Past Reports browse page (field portal round 2). Combined DFR + SR listing.
  // field_ops area — ZERO financials (date/projectName/status/PDF link only).
  '/past-reports.html':      'field_ops',
  '/past-reports':           'field_ops',           // CF Pages clean-URL form
  // Cost Codes reference (field portal round 5 — Derek 2026-10-21).
  // Explicitly classified field_ops so it is NOT caught by the SENSITIVE_NAME_RE
  // heuristic (which matches "cost" and would elevate it to financials_global,
  // blocking every field crew member). The page is a code-lookup tool with ZERO
  // dollar amounts; restricted financial codes are filtered server-side in the
  // /api/cost-codes handler and never appear in the field_ops session's page.
  '/cost-codes.html':        'field_ops',
  '/cost-codes':             'field_ops',           // CF Pages clean-URL form
  // Toolbox Talk safety meeting sign-in form (Derek, 2026-10-28). field_ops area =
  // admin/partner/business_dev/field_ops so the crew can reach the form. ZERO
  // financials (safety meeting content, attendees only). Without this entry the
  // SENSITIVE_NAME_RE heuristic does NOT match "toolbox-talk", so it falls to
  // default-deny (admin-only) — blocking every field crew member. Added explicitly.
  '/toolbox-talk.html':      'field_ops',
  '/toolbox-talk':           'field_ops',           // CF Pages clean-URL form
  // Time Off page — request form and own request history (field_ops area =
  // admin/partner/business_dev/field_ops so the crew can reach the form).
  // ZERO financials.
  '/time-off.html':          'field_ops',
  '/time-off':               'field_ops',           // CF Pages clean-URL form
  // Full schedule page — month-scrollable view of approved team absences.
  // schedule area = admin/partner/business_dev/field_ops. ZERO financials.
  // Note: /schedule.html was pre-declared as 'schedule' earlier in FIELD_PAGES;
  // this entry is here for completeness as the page is new. The schedule area
  // has the same role membership as field_ops, so either area gives the crew
  // access. We keep it as 'field_ops' to group all field crew pages together.
  // (The earlier '/schedule.html': 'schedule' entry wins if it exists — harmless.)
  // Mailing Lists settings page (Derek/Brad/Jonathan, 2026-10-29). Classified
  // field_ops so the middleware passes authenticated requests through; the REAL
  // owner gate is enforced server-side in /api/mailing-lists by the OWNER_EMAILS
  // allowlist.  Any authenticated user who navigates to the page URL directly is
  // redirected by the page script after /api/mailing-lists returns 403.
  '/mailing-lists.html':     'field_ops',
  '/mailing-lists':          'field_ops',           // CF Pages clean-URL form
  // SOPs reference library (Derek 2026-11-12). Read-only index + online copies
  // of field SOPs. field_ops area = admin/partner/business_dev/field_ops so the
  // crew can access the page. The PDF assets under /sops/ are gated separately
  // via the /sops/ prefix check in areaForPath. ZERO financials.
  '/sops.html':              'field_ops',
  '/sops':                   'field_ops',           // CF Pages clean-URL form
};

// Filename keywords that mark a page as financial/contract/precon even if it is
// added later without an explicit entry above. Belt-and-suspenders so a NEW
// budget/financial page does not silently fall through to a permissive default.
const SENSITIVE_NAME_RE =
  /(budget|financ|pricing|cost|invoice|contract|subcontract|quickbook|estimat|precon|sprint|margin|profit|revenue|bid)/i;

export function areaForPath(pathname) {
  // ---- API routes (explicit classification) ----
  if (pathname.startsWith('/api/')) {
    if (pathname.startsWith('/api/doc'))           return 'documents';
    if (pathname.startsWith('/api/schedule'))      return 'schedule';
    // Field Companion (AI field-search): the crew-facing tool. field_ops area =
    // admin/partner/business_dev/field_ops so actual crew members (role field_ops)
    // can use it — WITHOUT this mapping the path fell through to DEFAULT-DENY
    // (admin-only), silently 403-blocking every crew member (admins like Brad still
    // worked, which masked the bug). The endpoint ALSO calls requireArea(session,
    // 'field_ops') on GET+POST and enforces the money firewall. ZERO financials.
    if (pathname.startsWith('/api/field-companion')) return 'field_ops';
    // Field daily reports: the FIRST field_ops WRITE surface. field_ops area =
    // admin/partner/business_dev/field_ops, so the crew can read+write their
    // daily reports. This area exposes ZERO financials. The approve / send-to-hr
    // transitions are further restricted to admin/partner IN the handler.
    if (pathname.startsWith('/api/daily-report'))  return 'field_ops';
    // Field-safe project list for the standalone field portal project dropdown.
    // Returns ONLY {number, name} — ZERO financials, ZERO GC data. field_ops area
    // = admin/partner/business_dev/field_ops so the crew can populate the project
    // dropdown on the daily-report form. The handler also calls requireArea.
    // Without this line the path falls through to default-deny (admin-only),
    // silently 403-blocking field crew who can't select a project.
    if (pathname.startsWith('/api/field-projects')) return 'field_ops';
    // Field reference lists (owned equipment / personnel / foremen + the FIXED
    // rental + maintenance categories) that the daily-report FORM pulls from.
    // field_ops area so the crew can READ the lists to fill the form; EDITING a
    // list (POST) is restricted to admin/partner IN the handler. ZERO financials
    // (names + categories only).
    if (pathname.startsWith('/api/field-lists'))   return 'field_ops';
    // LIVE timesheet roll-up derived from submitted daily reports (/api/timesheets).
    // Same readership as the daily reports it summarizes: field_ops area =
    // admin/partner/business_dev/field_ops. ZERO financials (HOURS only, no wages/$).
    // Read-only GET; the handler also calls requireArea(session,'field_ops').
    if (pathname.startsWith('/api/timesheets'))    return 'field_ops';
    // Field raw-file upload to SharePoint (Hand Logs / GUHM Data) attached to a
    // daily report. field_ops so the crew can upload; the handler also calls
    // requireArea(session, 'field_ops'). ZERO financials (files only). Without
    // this line the default-deny posture would block the crew (admin-only).
    if (pathname.startsWith('/api/field-upload'))  return 'field_ops';
    // Live, READ-ONLY gallery of a project's SharePoint "02 - Project Photos"
    // folder (jobsite pictures) for the office Active-Projects detail view.
    // field_ops area = admin/partner/business_dev/field_ops so the office AND the
    // crew can view project photos. The handler ALSO calls requireArea(session,
    // 'field_ops'). ZERO financials (jobsite images only). Read-only (no writes).
    // Without this line the default-deny posture would fall through to
    // 'user_admin' (admin-only) and the office (partner/BD) could not view photos.
    if (pathname.startsWith('/api/project-photos')) return 'field_ops';
    // Maintenance completion overlay for the compiled Maintenance checklist. Same
    // readership as the daily reports it overlays (field_ops area = admin/partner/
    // business_dev/field_ops). The handler also calls requireArea(session,
    // 'field_ops') on GET + POST. ZERO financials (a boolean + timestamp + name).
    if (pathname.startsWith('/api/maintenance-status')) return 'field_ops';
    // Manual maintenance items (add/remove) for the compiled Maintenance tab.
    // Same readership as the daily reports + the maintenance-status overlay they
    // join (field_ops area = admin/partner/business_dev/field_ops). The handler
    // also calls requireArea(session, 'field_ops') on GET + POST. category is
    // validated against the 5 fixed categories. ZERO financials (category + type
    // + free-text + optional equipment/subcategory only).
    if (pathname.startsWith('/api/maintenance-manual')) return 'field_ops';
    // Site Readiness Form (Derek 2026-10-20). field_ops area = admin/partner/
    // business_dev/field_ops so the crew can submit site readiness forms. The
    // endpoint also calls requireArea(session, 'field_ops'). ZERO financials
    // (checklist answers, notes, and attachment refs only).
    if (pathname.startsWith('/api/site-readiness')) return 'field_ops';
    // Daily Equipment Inspection (Derek, 2026-10-25). field_ops area =
    // admin/partner/business_dev/field_ops so the crew can submit inspections.
    // The endpoint also calls requireArea(session, 'field_ops'). ZERO financials
    // (checklist answers, machine info, and SP ref only).
    if (pathname.startsWith('/api/equipment-inspection')) return 'field_ops';
    // 3-day NWS weather forecast for the crew's active job site. Geocodes the
    // site address server-side (US Census geocoder) then calls NWS. field_ops
    // area = admin/partner/business_dev/field_ops so the crew can see the
    // forecast. ZERO financials (weather data only). KV-cached ~60 min.
    // Without this line it falls to default-deny (admin-only) via the sensitive-
    // name heuristic matching "weather". The handler ALSO calls requireArea.
    if (pathname.startsWith('/api/weather'))        return 'field_ops';
    // Job-to-date production totals across submitted daily reports for a given job.
    // Readable by all field crew (field_ops area). ZERO financials — only qty/LF
    // counts + design quantities. Without this line the path falls to default-deny.
    if (pathname.startsWith('/api/production-totals')) return 'field_ops';
    // Past Reports combined listing (DFR + SR + TT). field_ops area = admin/partner/
    // business_dev/field_ops. Drafts are scoped to the requesting user in the
    // handler. ZERO financials. Without this line the path falls to default-deny
    // (admin-only), blocking every field crew member.
    if (pathname.startsWith('/api/past-reports'))  return 'field_ops';
    // Toolbox Talk safety meeting sign-in form (Derek, 2026-10-28). field_ops area =
    // admin/partner/business_dev/field_ops so the crew can submit safety meetings.
    // The endpoint also calls requireArea(session, 'field_ops'). ZERO financials
    // (safety meeting content, attendees, and SP ref only). Without this line the
    // path falls to default-deny (admin-only) and blocks every field crew member.
    if (pathname.startsWith('/api/toolbox-talk'))  return 'field_ops';
    // Time Off request submission + own request history. field_ops area =
    // admin/partner/business_dev/field_ops so the crew can submit and view their
    // own requests. ZERO financials. Without this line path falls to default-deny
    // (admin-only). Exact match only: /api/time-off with optional trailing slash
    // or query; never matches sub-paths like a future /api/time-off-admin variant.
    if (pathname === '/api/time-off' || pathname.startsWith('/api/time-off/')) return 'field_ops';
    // Mailing Lists settings API (Derek/Brad/Jonathan, 2026-10-29). Classified
    // field_ops so authenticated requests reach the handler; the REAL owner gate
    // is enforced inside the handler via OWNER_EMAILS allowlist.  Non-owners get
    // 403 from the handler, not from the middleware.  Without this line the path
    // would fall to default-deny (admin-only), blocking partner/field_ops callers
    // from even reaching the owner check and getting a meaningful response.
    if (pathname.startsWith('/api/mailing-lists')) return 'field_ops';
    // Crew sign-off (token-only, no session required). The middleware exempts it
    // via PUBLIC_PATHS (/signoff) and AUTH_ENDPOINTS (/api/signoff) so a session
    // is never required. This entry is DELIBERATE and NARROW (exact path only):
    // the 'public' area ensures that IF areaForPath is ever called (e.g. by a
    // test or future code path), the endpoint is not silently default-denied.
    // The signoff.js handler validates its own token; it never trusts a session.
    if (pathname === '/api/signoff') return 'public';
    // Drive-time address management (beta). OWNER-ONLY: home addresses are PRIVATE.
    // CF Pages maps functions/api/drive-time-addresses.js  →  /api/drive-time-addresses
    // (hyphen, not slash). 'financials_global' = admin + partner only;
    // field_ops and business_dev are BLOCKED at the middleware.
    // Exact match + sub-path prefix so future sub-routes inherit the same area.
    if (pathname === '/api/drive-time-addresses' ||
        pathname.startsWith('/api/drive-time-addresses/')) return 'financials_global';
    // Drive-time route estimate (beta). field_ops area = admin/partner/business_dev/
    // field_ops so the middleware passes the request through. The beta gate inside
    // /api/drive-time restricts to admin/partner only by default.
    // ZERO financials (miles + minutes only). Without this entry the path falls to
    // default-deny (admin-only) even during the beta.
    // EXACT paths only — drive-time-addresses must NOT fall through to field_ops.
    if (pathname === '/api/drive-time' ||
        pathname === '/api/drive-time-weekly') return 'field_ops';
    // Weekly drive-time summary for owners (beta). Same area as /api/drive-time.
    // The handler additionally requires admin/partner role (enforced inside the handler).
    // Cost Codes reference (QuickBooks chart of accounts). field_ops area so the
    // crew and office can both look up codes. The handler SERVER-SIDE filters
    // restricted rows (balance sheet / income / management / insurance / interest)
    // for non-privileged callers — restricted data is NEVER serialised for
    // field_ops. ZERO dollar amounts in the output; only code numbers and names.
    // Without this entry the path falls to default-deny (admin-only) because
    // the heuristic SENSITIVE_NAME_RE matches "cost" in "/api/cost-codes".
    if (pathname.startsWith('/api/cost-codes'))    return 'field_ops';
    // Equipment Log (EDITABLE per-rig digital logbook: machine info, HOURS,
    // dated service history). CARRIES DOLLARS (dailyRate per rig, cost per
    // service entry) -> OFFICE-ONLY. financials area = admin/partner/business_dev;
    // field_ops (the crew) is BLOCKED from reading OR writing. The handler ALSO
    // calls requireArea(session, 'financials') on GET + POST. The maintenance
    // completion handoff (append-service) is gated here too, so the crew's
    // field_ops completion click NEVER writes a dollar figure -- the office
    // cross-link does. Without this line it would fall through to the sensitive-
    // name heuristic (which would also block field_ops, but this makes the office
    // gate EXPLICIT rather than accidental). Dollars never reach a field surface.
    if (pathname.startsWith('/api/equipment-log')) return 'financials';
    // Bid-resolution fork + Dead Set (item A): preconstruction action.
    // admin + partner + business_dev allowed; field_ops BLOCKED by direct URL.
    // "Sync Now" trigger (whole-platform live-data refresh + redeploy). OFFICE
    // action -> financials area (admin + partner + business_dev; field_ops BLOCKED
    // by direct URL too). Same office tier as the sibling refresh-actuals button.
    // POST sets the sync_request_v1 KV flag; GET reports request+status. The
    // handler ALSO calls requireArea(session,'financials') on GET + POST. Without
    // this line it would fall through to default-deny (admin-only) and partners /
    // BD could not trigger a sync.
    if (pathname.startsWith('/api/sync-request')) return 'financials';
    // "Pull from Approved Drawings" trigger (Testing section): the office button
    // enqueues an out-of-band extraction of the AP Testing criteria (modulus,
    // diameters, design/max test load) from the project's Approved Shop Dwgs PDF.
    // OFFICE action -> financials area (admin + partner + business_dev; field_ops
    // BLOCKED by direct URL too). POST enqueues a KV request + status; GET reports
    // request+status for the button to poll. The handler ALSO calls
    // requireArea(session,'financials') on GET + POST (defense-in-depth). Without
    // this line it would fall through to default-deny (admin-only) and partners /
    // BD could not trigger a pull. A CF Worker NEVER runs vision — Peter's engine
    // (drawing_extract_daemon) does the extraction + write out-of-band.
    if (pathname.startsWith('/api/request-drawing-extraction')) return 'financials';
    if (pathname.startsWith('/api/pipeline-state')) return 'preconstruction';
    // Per-bid precon activity log (notes/changes/comms/file refs). BD domain:
    // admin + partner + business_dev; field_ops BLOCKED by direct URL too. The
    // handler also calls requireArea(session, 'preconstruction').
    if (pathname.startsWith('/api/precon-log'))     return 'preconstruction';
    // Precon action items (date-based to-dos feeding the bid calendar). BD
    // domain: admin + partner + business_dev; field_ops BLOCKED by direct URL.
    // The handler also calls requireArea(session, 'preconstruction').
    if (pathname.startsWith('/api/precon-action'))  return 'preconstruction';
    // Per-bid precon boolean flags (today: sentToGarbin). BD domain: admin +
    // partner + business_dev; field_ops BLOCKED by direct URL too. The handler
    // also calls requireArea(session, 'preconstruction').
    if (pathname.startsWith('/api/precon-flag'))    return 'preconstruction';
    // Per-bid precon metadata overlay (Actively Pricing): date overrides + bidding
    // GCs list + awarded-GC index. BD domain: admin + partner + business_dev;
    // field_ops BLOCKED by direct URL too. Handler also calls requireArea.
    if (pathname.startsWith('/api/precon-bid-meta')) return 'preconstruction';
    // Manual bid intake (Actively Pricing): add/remove a manually-entered bid that
    // is not yet in the synced feed. BD domain: admin + partner + business_dev;
    // field_ops BLOCKED by direct URL too. Handler also calls requireArea.
    if (pathname.startsWith('/api/precon-manual-bid')) return 'preconstruction';
    // Award -> PM handoff (assign next project number, create PM project carrying
    // BD/precon history). A precon action: admin + partner + business_dev;
    // field_ops BLOCKED by direct URL. Handler also calls requireArea.
    if (pathname.startsWith('/api/pm-project'))     return 'preconstruction';
    // Per-project per-section MANUAL OVERRIDES for the office project-record view
    // (a user hand-enters/edits any field in any section; stored in KV, merged on
    // top of the synced record at render). PROJECT-level financials area:
    // admin + partner + business_dev (the office); field_ops BLOCKED by direct URL
    // too. The handler ALSO calls requireArea(session, 'financials') on GET+POST.
    // Same readership as the project record it overlays (project-records.js is
    // classified 'financials'). Without this line it would fall through to the
    // default 'user_admin' (admin-only) and the office (partner/BD) could not edit.
    // Peter's COO Knowledge Checklist server-persisted state (checkoffs +
    // optional notes; ONE global KV key). COMPANY OVERSIGHT data -> classified
    // 'financials_global' to MATCH the page gate already set for
    // '/coo-checklist.html' (admin + partner ONLY). business_dev AND field_ops
    // are BLOCKED from reading or writing checkoffs by direct URL too. The handler
    // ALSO calls requireArea(session, 'financials_global') on GET + POST. Without
    // this line it would fall through to the default 'user_admin' (admin-only) and
    // a partner (e.g. Jonathan/Derek as partner) could not read the checklist state.
    if (pathname.startsWith('/api/coo-checklist')) return 'financials_global';
    // "Generate Test Sheet" (Testing section): copies the AP Modulus Test template
    // into the project's SharePoint 04 - Testing folder and populates the portal
    // cells. OFFICE / PM setup action -> financials area (admin + partner +
    // business_dev; field_ops BLOCKED by direct URL too). The handler ALSO calls
    // requireArea(session, 'financials') on GET (dry-run) + POST. Without this line
    // it would fall through to the default 'user_admin' (admin-only) and the office
    // (partner/BD) could not trigger it.
    if (pathname.startsWith('/api/generate-test-sheet')) return 'financials';
    if (pathname.startsWith('/api/project-override')) return 'financials';
    // Project lifecycle STATUS overrides for the office summary drag-and-drop
    // (Active -> Completed / Dead, and back). PROJECT-level financials area:
    // admin + partner + business_dev (the office); field_ops BLOCKED by direct
    // URL too. The handler ALSO calls requireArea(session, 'financials') on
    // GET + POST. Same overlay-on-synced-data pattern as /api/project-override.
    // Without this line it would fall through to the default 'user_admin'
    // (admin-only) and the office (partner/BD) could not read or move projects.
    if (pathname.startsWith('/api/project-status')) return 'financials';
    // Per-project Budget vs Actual budgets (Financials Phase 1): the office
    // hand-enters a per-cost-code BUDGET for a project; stored in KV, merged on
    // top of the ZEROED standard cost-code template at render. PROJECT-level
    // financials area: admin + partner + business_dev (the office); field_ops
    // BLOCKED by direct URL too. The handler ALSO calls requireArea(session,
    // 'financials') on GET + POST. Without this line it would fall through to the
    // default 'user_admin' (admin-only) and the office (partner/BD) could not save.
    if (pathname.startsWith('/api/project-budget')) return 'financials';
    // Per-project INVOICING record (Financials Phase 1b): the office enters a
    // subcontract value + ONE retainage % + a list of pay applications; stored in
    // KV, roll-ups computed client-side at render. PROJECT-level financials area:
    // admin + partner + business_dev (the office); field_ops BLOCKED by direct URL
    // too. The handler ALSO calls requireArea(session, 'financials') on GET + POST.
    // Without this line it would fall through to the default 'user_admin'
    // (admin-only) and the office (partner/BD) could not save.
    if (pathname.startsWith('/api/project-invoicing')) return 'financials';
    // Per-(job, group, cost_code) INVOICE LEDGER for the Budget-vs-Actual Actual
    // drill-down: the list of invoices coded to a cost code + PDF links. FINANCIAL
    // data -> financials area (admin + partner + business_dev; field_ops BLOCKED by
    // direct URL too). The handler ALSO calls requireArea(session, 'financials').
    if (pathname.startsWith('/api/invoice-ledger')) return 'financials';
    // GC prerequisites REMINDER email (Engineering & Design > PF Design Submittal
    // checklist). Office action -> financials area (admin + partner + business_dev;
    // field_ops BLOCKED by direct URL too). The handler ALSO calls
    // requireArea(session, 'financials') AND requires a CONFIRM step client-side
    // before it will send (the responsible party is often an EXTERNAL GC).
    if (pathname.startsWith('/api/submittal-reminder')) return 'financials';
    // Staking & Layout "required info" email (Site Readiness > Staking & Layout doc
    // checklist). Office action -> financials area (admin + partner + business_dev;
    // field_ops BLOCKED by direct URL too). The handler ALSO calls requireArea(session,
    // 'financials') AND requires a CONFIRM step client-side before it will send (the
    // recipient is an EXTERNAL surveyor or GC).
    if (pathname.startsWith('/api/email-surveyor-required')) return 'financials';
    // BD CRM write-back (companies/contacts overlay + interactions log). BD's
    // own tool: admin + partner + business_dev allowed; field_ops BLOCKED by
    // direct URL too. Each endpoint ALSO calls requireArea('business_dev').
    if (pathname.startsWith('/api/bd-interaction')) return 'business_dev';
    if (pathname.startsWith('/api/bd-record'))      return 'business_dev';
    // Master contact directory (read + write-back to PF Master Contact List.xlsx).
    // The portal's contact typeahead + "save to directory" surface. CRM area =
    // admin + partner + business_dev; field_ops BLOCKED by direct URL too. The
    // handler ALSO calls requireArea(session, 'crm') on GET + POST. It carries NO
    // financials (names / titles / companies / phones / emails only). Without this
    // line it would fall through to the default 'user_admin' (admin-only) and the
    // office (partner/BD) could not read or save contacts.
    if (pathname.startsWith('/api/contacts'))       return 'crm';
    // Opportunities: the MIDDLEWARE gates the path at business_dev (admin +
    // partner + business_dev pass; field_ops BLOCKED). The admin-only email
    // bridge actions (GET ?pending=1, POST mark-emailed) are enforced IN the
    // handler via requireArea('opp_email_bridge'); the normal UI actions
    // (create/update/decide) via requireArea('business_dev').
    if (pathname.startsWith('/api/opportunity'))    return 'business_dev';
    // BD quick-send: MIDDLEWARE gates the path at business_dev (admin + partner +
    // business_dev pass; field_ops BLOCKED). The admin-only bridge actions (GET
    // ?pending=1, POST mark-sent) are enforced IN the handler via
    // requireArea('bd_send_bridge'); template/queue actions via business_dev.
    if (pathname.startsWith('/api/bd-send'))        return 'business_dev';
    // Hardware diagram viewer API (PRO-DIG MMS3 mast + vibro data). Classified
    // 'user_admin' so only admin-role users pass the RBAC check; an additional
    // UID preview gate (hardware-access.js HARDWARE_ALLOWED_UIDS) is enforced in
    // _middleware.js AFTER this check and directly in the handler. ZERO financials
    // (part numbers, descriptions, and diagram metadata only).
    if (pathname.startsWith('/api/hardware'))      return 'user_admin';
    // Vendor / parts-supplier directory API. Classified 'user_admin' so only
    // Vendor API. VENDORS_GO_LIVE=true (2026-11-19): opened to field portal
    // users. Classified 'field_ops' (admin/partner/business_dev/field_ops).
    // vendorsAllowed() in _middleware.js and handler still enforced. ZERO financials.
    if (pathname.startsWith('/api/vendors'))       return 'field_ops';
    // Service Log API (equipment service history). Classified 'user_admin' so only
    // admin-role users pass the RBAC check; an additional UID preview gate
    // (servicelog-access.js SERVICELOG_ALLOWED_UIDS) is enforced in _middleware.js
    // AFTER this check and directly in the handler. Carries cost/hour_meter data.
    // When SERVICELOG_GO_LIVE=true reads may be opened to field_ops — requires
    // changing this entry and redeploying.
    if (pathname.startsWith('/api/service-log'))   return 'user_admin';
    if (pathname.startsWith('/api/users'))         return 'user_admin';
    // /api/data proxies the live SharePoint data set (bid log + project master).
    // BD sees the full bid log (Brad 2026-06-23) -> classify as financials
    // (project/BD tier). field_ops still BLOCKED (not in the financials area).
    if (pathname.startsWith('/api/data'))          return 'financials';
    // /api/hr serves the curated NON-SENSITIVE HR directory roster (name/title/
    // dept/location/startDate/status/workEmail/workPhone ONLY). Gated to the `hr`
    // area = admin + hr role ONLY. Without this line it would fall through to the
    // default 'user_admin' (admin-only) and the `hr` role could not read it. The
    // handler ALSO calls requireArea(session,'hr') as a defense-in-depth backstop.
    // It NEVER reads or returns comp/tax/SSN/benefits/payment data.
    if (pathname.startsWith('/api/hr'))            return 'hr';
    // /api/me returns ONLY the caller's own {name, role} (no business data).
    // Reachable by any authenticated role so the SPA can tailor its UI.
    // Inventory overlay (Derek's Inventory module, v1): the editable "Actual Qty
    // on Hand" override. The PATH is classified 'general' so the whole company can
    // GET (read) live quantities (SPEC: everyone-viewable). The POST (edit) is
    // TIGHTENED to OFFICE-only IN the handler via requireArea(session,'financials')
    // -- field_ops can read but NOT edit. ZERO financials (a quantity + timestamp +
    // user name). Without this line the path would fall through to default-deny
    // (admin-only) and the crew could not READ live quantities.
    if (pathname.startsWith('/api/inventory'))     return 'general';
    // County + Township resolver for a project address (General Info, Feature 1).
    // 'general' area = admin/partner/business_dev/field_ops (any logged-in user):
    // the lookup is NON-sensitive (a public street address -> a county/township
    // name via the free US Census Geocoder). The WRITE that PERSISTS the result to
    // the project record is separately OFFICE-gated by /api/project-override
    // (financials area). The handler ALSO calls requireArea(session,'general') and
    // FAILS CLOSED (matched:false + empty values) on any error. Without this line it
    // would fall through to default-deny (admin-only) and non-admins could not look
    // up. ZERO KV write, single outbound GET to a FIXED government host.
    if (pathname.startsWith('/api/geocode'))       return 'general';
    if (pathname.startsWith('/api/me'))            return 'general';
    if (pathname.startsWith('/api/reset-password')) return 'reset'; // restricted-session only
    // Any other/new API route is admin-only until deliberately classified.
    return 'user_admin';
  }

  // ---- Root / directory index -> portal home (general) ----
  if (pathname === '/' || pathname === '') return 'general';

  // ---- /data/ payload files (SEC-09): classify by CONTENT, default-deny -----
  // This MUST come BEFORE the static-asset checks so a /data/*.js or *.json
  // file can never fall through to 'general'.
  if (pathname.startsWith('/data/')) {
    if (Object.prototype.hasOwnProperty.call(DATA_FILE_AREAS, pathname)) {
      return DATA_FILE_AREAS[pathname];
    }
    // Heuristic backstop: a NEW /data/ file whose name screams "sensitive"
    // (budget/financ/pricing/contract/bid/...) -> financials_global. We FAIL SAFE
    // to the partner/admin-only tier so an unclassified sensitive file is NEVER
    // BD-visible (item E req #4). A deliberately project-level file must be added
    // to DATA_FILE_AREAS explicitly to grant BD access.
    if (SENSITIVE_NAME_RE.test(pathname)) return 'financials_global';
    // DEFAULT-DENY: any unclassified /data/ file is admin only.
    // (Field-safe / BD-safe data files must be added to DATA_FILE_AREAS explicitly.)
    return 'user_admin';
  }

  // ---- SOPs directory — field_ops gate (Derek 2026-11-12) -----------------
  // The /sops/ directory holds static PDF copies of field SOPs. Field crew
  // must be able to download them, but non-authenticated users must not.
  // PDF is NOT in STATIC_ASSET_EXT_RE by design (to prevent data files from
  // leaking via extension; this means PDF also falls through to default-deny
  // without an explicit prefix entry). Classified field_ops = admin/partner/
  // business_dev/field_ops. ZERO financials (SOP document copies only).
  if (pathname.startsWith('/sops/')) return 'field_ops';

  // ---- Hardware diagram images — admin + UID preview gate -----------------
  // PNG and other image files under /hardware-img/ carry proprietary PRO-DIG
  // manual diagrams. This prefix check MUST come BEFORE STATIC_ASSET_EXT_RE so
  // the .png extension fallback does not grant 'general' (all-authenticated) access.
  // The 'user_admin' area means only admin-role users pass the RBAC check here;
  // _middleware.js then applies an additional UID-level preview gate via
  // hardware-access.js hardwareAllowed(). ZERO financials.
  if (pathname.startsWith('/hardware-img/')) return 'user_admin';

  // ---- HR module (same-origin embed at /hr/) — TIGHT gate -----------------
  // The HR module is served as static files under /hr/. It carries HR-confidential
  // surfaces (employee records, onboarding, time off, performance, compliance),
  // so the ENTIRE /hr/ prefix is gated to the `hr` area (admin + hr role ONLY),
  // NOT the permissive 'general' bucket used for /design-studio/. This branch is
  // placed BEFORE the STATIC_ASSET_PREFIXES / extension checks so no /hr/ path
  // (the index, or any future /hr/ asset) can fall through to 'general' or to the
  // static-extension allow-list. A non-hr, non-admin session hitting /hr/ resolves
  // to 'hr' -> roleCanAccess() false -> middleware deny() (302 /denied for HTML,
  // 403 JSON for fetch). Fails closed.
  if (pathname === '/hr' || pathname.startsWith('/hr/')) return 'hr';

  // ---- Static assets (styling/scripts/media) safe for everyone ----
  if (STATIC_ASSET_PREFIXES.some(p => pathname.startsWith(p))) return 'general';
  if (STATIC_ASSET_EXT_RE.test(pathname) && !pathname.endsWith('.html')) return 'general';

  // ---- Field crew operational pages ----
  if (Object.prototype.hasOwnProperty.call(FIELD_PAGES, pathname)) {
    return FIELD_PAGES[pathname];
  }

  // ---- Explicitly classified HTML pages ----
  if (Object.prototype.hasOwnProperty.call(PAGE_AREAS, pathname)) {
    return PAGE_AREAS[pathname];
  }

  // ---- Heuristic: any *.html whose name screams "sensitive" -> financials_global
  // (fail safe to partner/admin-only so a NEW sensitive page is NEVER BD-visible
  // until deliberately classified — item E req #4). ----
  if (pathname.endsWith('.html') && SENSITIVE_NAME_RE.test(pathname)) {
    return 'financials_global';
  }

  // ---- DEFAULT-DENY: unmapped path => admin-only ----
  return 'user_admin';
}
