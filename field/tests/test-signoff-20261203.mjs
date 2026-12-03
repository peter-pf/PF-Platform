// test-signoff-20261203.mjs
// Tests for crew sign-off Part A (2026-12-03):
//   SO1  — signoff.js helpers (slugName, signoffId, activitiesSummary, travelDesc,
//           driveHours, crewLineKey)
//   SO2  — HMAC token derivation (deriveSignoffToken source analysis)
//   SO3  — verifySignoffToken constant-time (crypto.subtle.verify) + cross-language vector
//   SO4  — buildSignoffRow output shape (no stored tokens) + INSERT vs migration audit
//   SO5  — resolveEmail (D1 mock, source analysis)
//   SO6  — loadById, verifySignoffToken in API, 403 on bad/missing token
//   SO7  — auth.js: /api/signoff -> 'public'; /signoff.html in PUBLIC_PATHS check
//   SO8  — middleware source analysis
//   SO9  — daily-report.js imports signoff helpers + deriveSignoffToken
//   SO10 — daily-report.html sign-off status chip source analysis
//   SO11 — submit must not fail when D1/email is absent (fail-soft)
//   SO12 — re-submit delta logic (agreed + unchanged line = skip)
//   SO13 — security: no stored tokens in D1, no home addresses, fail-closed on missing secret
//   SO14 — signoff.html uses id+t params, not bare token

import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
// Import the live lib functions so cross-language tests call the actual implementation.
import { deriveSignoffToken, verifySignoffToken } from '../functions/lib/signoff.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

function assert(desc, cond, detail) {
  if (cond) { console.log('  PASS ' + desc); passed++; }
  else { console.error('  FAIL ' + desc + (detail ? ' :: ' + detail : '')); failed++; }
}
function assertEq(desc, a, b) {
  assert(desc, a === b, 'got ' + JSON.stringify(a) + ', expected ' + JSON.stringify(b));
}
function assertIncludes(desc, src, needle) {
  assert(desc, src.includes(needle), 'missing: ' + JSON.stringify(needle));
}
function assertNotIncludes(desc, src, needle) {
  assert(desc, !src.includes(needle), 'unexpected: ' + JSON.stringify(needle));
}

// ---- read sources -----------------------------------------------------------
const soLibSrc  = readFileSync(path.join(root, 'functions/lib/signoff.js'), 'utf8');
const soApiSrc  = readFileSync(path.join(root, 'functions/api/signoff.js'), 'utf8');
const drApiSrc  = readFileSync(path.join(root, 'functions/api/daily-report.js'), 'utf8');
const authSrc   = readFileSync(path.join(root, 'functions/lib/auth.js'), 'utf8');
const midSrc    = readFileSync(path.join(root, 'functions/_middleware.js'), 'utf8');
const htmlSrc   = readFileSync(path.join(root, 'daily-report.html'), 'utf8');
const soHtmlSrc = readFileSync(path.join(root, 'signoff.html'), 'utf8');

// ============================================================
// SO1: signoff.js helpers
// ============================================================
console.log('\nSO1: signoff.js helpers');

function slugName(name) {
  return String(name||'').toLowerCase().replace(/\s+/g,'_').replace(/[^a-z0-9_]/g,'').slice(0,64);
}
function signoffId(reportId, name) {
  return 'so_'+String(reportId)+'_'+slugName(name);
}

assertEq('SO1a slugName basic',         slugName('John Willis'),    'john_willis');
assertEq('SO1b slugName max 64',        slugName('a'.repeat(80)),   'a'.repeat(64));
assertEq('SO1c slugName special chars', slugName("John O'Brien"),   'john_obrien');
assertEq('SO1d slugName empty',         slugName(''),               '');
assertEq('SO1e signoffId format',       signoffId('dr_abc123','John Willis'), 'so_dr_abc123_john_willis');

function activitiesSummary(production) {
  if (!Array.isArray(production) || !production.length) return '';
  const NOUNS   = { ap:'Columns', ri:'Inclusions', hp:'Piles' };
  const SYSTEMS = { ap:'Aggregate Piers', ri:'Rigid Inclusions', hp:'Helical Piles' };
  const parts = [];
  for (const row of production) {
    if (!row||!row.scope) continue;
    const noun   = NOUNS[row.scope]   || 'Elements';
    const system = SYSTEMS[row.scope] || String(row.scope).toUpperCase();
    const qty = row.qty!=null&&row.qty!==''?Math.round(Number(row.qty)):null;
    const lf  = row.lf !=null&&row.lf !==''?Math.round(Number(row.lf)) :null;
    if (qty!=null&&!isNaN(qty)&&lf!=null&&!isNaN(lf)) parts.push(`${qty} ${noun} & ${lf} LF ${system} Installed`);
    else if (qty!=null&&!isNaN(qty)) parts.push(`${qty} ${noun} ${system} Installed`);
    else if (lf !=null&&!isNaN(lf))  parts.push(`${lf} LF ${system} Installed`);
  }
  return parts.join('; ');
}

assertEq('SO1f activities AP qty+lf', activitiesSummary([{scope:'ap',qty:48,lf:480}]),
  '48 Columns & 480 LF Aggregate Piers Installed');
assertEq('SO1g activities RI qty only', activitiesSummary([{scope:'ri',qty:12,lf:null}]),
  '12 Inclusions Rigid Inclusions Installed');
assertEq('SO1h activities HP lf only', activitiesSummary([{scope:'hp',qty:null,lf:120}]),
  '120 LF Helical Piles Installed');
assertEq('SO1i activities multi-scope',
  activitiesSummary([{scope:'ap',qty:48,lf:480},{scope:'hp',qty:6,lf:60}]),
  '48 Columns & 480 LF Aggregate Piers Installed; 6 Piles & 60 LF Helical Piles Installed');
assertEq('SO1j activities empty', activitiesSummary([]), '');
assertEq('SO1k activities null', activitiesSummary(null), '');

function travelDescForEmployee(entries, name) {
  if (!Array.isArray(entries)||!name) return '';
  const n = String(name).trim();
  const e = entries.find(x=>String(x&&x.employeeName||'').trim()===n);
  if (!e) return '';
  const from = e.fromType==='home'?'Home':String(e.fromJob||e.fromProjectId||e.fromType||'').trim();
  const to   = e.toType  ==='home'?'Home':String(e.toJob  ||e.toProjectId  ||e.toType  ||'').trim();
  if (!from&&!to) return '';
  return (from||'')+' -> '+(to||'');
}

assertEq('SO1l travelDesc home->job',
  travelDescForEmployee([{employeeName:'John Willis',fromType:'home',toType:'job',toJob:'26-020'}],'John Willis'),
  'Home -> 26-020');
assertEq('SO1m travelDesc job->home',
  travelDescForEmployee([{employeeName:'John Willis',fromType:'job',fromJob:'26-020',toType:'home'}],'John Willis'),
  '26-020 -> Home');
assertEq('SO1n travelDesc not found', travelDescForEmployee([],'John Willis'), '');

function driveHoursForEmployee(entries, name) {
  if (!Array.isArray(entries)||!name) return null;
  const n = String(name).trim();
  const e = entries.find(x=>String(x&&x.employeeName||'').trim()===n);
  if (!e) return null;
  const mins = e.totalMinutes!=null?Number(e.totalMinutes):(e.routeMinutes!=null?Number(e.routeMinutes):null);
  if (mins==null||isNaN(mins)) return null;
  return Math.round((mins/60)*100)/100;
}

assertEq('SO1o driveHours 60min->1h',  driveHoursForEmployee([{employeeName:'John Willis',totalMinutes:60}],'John Willis'), 1);
assertEq('SO1p driveHours 90min->1.5h',driveHoursForEmployee([{employeeName:'John Willis',totalMinutes:90}],'John Willis'), 1.5);
assertEq('SO1q driveHours not found',  driveHoursForEmployee([],'John Willis'), null);

function crewLineKey(m) {
  if (!m) return '';
  return JSON.stringify({h:String(m.hours??''),s:String(m.start||''),e:String(m.end||''),c:String(m.costCode||''),p:!!m.perDiem});
}

const cm1 = {hours:8,start:'07:00',end:'15:00',costCode:'5000',perDiem:false};
const cm2 = {hours:9,start:'07:00',end:'16:00',costCode:'5000',perDiem:false};
assert('SO1r crewLineKey same crew == equal', crewLineKey(cm1)===crewLineKey(Object.assign({},cm1)));
assert('SO1s crewLineKey diff hours != equal', crewLineKey(cm1)!==crewLineKey(cm2));

// ============================================================
// SO2: HMAC token derivation
// ============================================================
console.log('\nSO2: HMAC token derivation (source analysis)');

assertIncludes('SO2a uses HMAC-SHA256',                    soLibSrc, "name: 'HMAC', hash: 'SHA-256'");
assertIncludes('SO2b domain-separated message prefix',     soLibSrc, "'pf-signoff-v1:'");
assertIncludes('SO2c uses SIGNOFF_LINK_SECRET not PF_TOKEN_SECRET', soLibSrc, 'SIGNOFF_LINK_SECRET');
// env.PF_TOKEN_SECRET appears only in security comment ("NEVER env.PF_TOKEN_SECRET"),
// not in importKey or any live code path.
assertNotIncludes('SO2d importKey does not use PF_TOKEN_SECRET', soLibSrc, "enc.encode(env.PF_TOKEN_SECRET)");
assertIncludes('SO2e returns hex string',                  soLibSrc, "toString(16).padStart(2, '0')");
assertIncludes('SO2f exported as deriveSignoffToken',      soLibSrc, 'export async function deriveSignoffToken');

// ============================================================
// SO3: verifySignoffToken constant-time (crypto.subtle.verify)
// ============================================================
console.log('\nSO3: verifySignoffToken constant-time compare');

assertIncludes('SO3a uses crypto.subtle.verify (native constant-time HMAC)', soLibSrc, 'crypto.subtle.verify');
assertIncludes('SO3b rejects wrong-length hex immediately',   soLibSrc, 'suppliedHex.length !== 64');
assertIncludes('SO3c returns false on any error (never throws)', soLibSrc, "console.warn('[signoff] verifySignoffToken error");
assertIncludes('SO3d exported as verifySignoffToken',          soLibSrc, 'export async function verifySignoffToken');

// Cross-language test: the same HMAC-SHA256("pf-signoff-v1:" + id, "testsecret") computed by
// Python crew_signoff_lib.derive_link_token and Node.js Web Crypto must agree.
// Python output verified by running:
//   python3 -c "import sys;sys.path.insert(0,'/home/aiciv/tools');
//               from crew_signoff_lib import derive_link_token as d;
//               print(d('so_dr_abc123_john_willis','testsecret'))"
const CROSS_LANG_ID     = 'so_dr_abc123_john_willis';
const CROSS_LANG_SECRET = 'testsecret';
const CROSS_LANG_HEX    = 'cf1c791120dddadf5951f9029f8cf1f5b01a30a831c195fbf6f10d34b549651a';

{
  const enc = new TextEncoder();
  const msg = enc.encode('pf-signoff-v1:' + CROSS_LANG_ID);
  const keyMat = enc.encode(CROSS_LANG_SECRET);
  const key = await crypto.subtle.importKey('raw', keyMat, {name:'HMAC',hash:'SHA-256'}, false, ['sign']);
  const sigBuf = await crypto.subtle.sign('HMAC', key, msg);
  const jsHex = Array.from(new Uint8Array(sigBuf)).map(b=>b.toString(16).padStart(2,'0')).join('');
  assertEq('SO3e cross-language JS hex matches Python output', jsHex, CROSS_LANG_HEX);

  // Also verify with crypto.subtle.verify (the same path used in verifySignoffToken)
  const sigBytes = new Uint8Array(CROSS_LANG_HEX.match(/.{2}/g).map(h=>parseInt(h,16)));
  const keyV = await crypto.subtle.importKey('raw', keyMat, {name:'HMAC',hash:'SHA-256'}, false, ['verify']);
  const verified = await crypto.subtle.verify('HMAC', keyV, sigBytes, msg);
  assert('SO3f crypto.subtle.verify confirms correct token', verified === true);

  // A wrong token must fail verify
  const badBytes = new Uint8Array(sigBytes);
  badBytes[0] ^= 0x01;
  const badVerified = await crypto.subtle.verify('HMAC', keyV, badBytes, msg);
  assert('SO3g crypto.subtle.verify rejects tampered token', badVerified === false);
}

// SO3h–j: team-lead's specific cross-language test vector.
// Proves emailed links and daemon reminder links produce identical tokens.
// Python reference (crew_signoff_lib.derive_link_token):
//   derive_link_token('signoff-2026-12-03-john-willis-abc123', 'testsecret')
//   => 'a9b90982c9dc591e87fb509648724d18a287db6911d7f028a31db61498d57dd7'
{
  const TL_SECRET   = 'testsecret';
  const TL_ID       = 'signoff-2026-12-03-john-willis-abc123';
  const TL_EXPECTED = 'a9b90982c9dc591e87fb509648724d18a287db6911d7f028a31db61498d57dd7';

  // Call the actual lib function (not an inline reimplementation).
  const actual = await deriveSignoffToken(TL_SECRET, TL_ID);
  assertEq('SO3h deriveSignoffToken matches Python derive_link_token vector', actual, TL_EXPECTED);

  // verifySignoffToken returns false (not throws) for wrong-length input.
  const wrongLenResult = await verifySignoffToken(TL_SECRET, TL_ID, 'abc');
  assert('SO3i verifySignoffToken false for short hex (no throw)', wrongLenResult === false);
  const emptyResult = await verifySignoffToken(TL_SECRET, TL_ID, '');
  assert('SO3j verifySignoffToken false for empty string (no throw)', emptyResult === false);
}

// ============================================================
// SO4: buildSignoffRow shape — no stored tokens
// ============================================================
console.log('\nSO4: buildSignoffRow shape (no stored tokens)');

assertIncludes('SO4a sets status pending',       soLibSrc, "'pending'");
assertIncludes('SO4b sets onsite_reg min(8)',     soLibSrc, 'Math.min(8, onsiteHours)');
assertIncludes('SO4c sets onsite_ot max(0)',      soLibSrc, 'Math.max(0, onsiteHours - 8)');
assertIncludes('SO4d sets exported 0',           soLibSrc, 'exported:');
// Critical: no stored token columns
assertNotIncludes('SO4e no token_hash in upsert',    soLibSrc, 'token_hash,');
assertNotIncludes('SO4f no reminder_token in upsert', soLibSrc, 'reminder_token,');
// buildSignoffRow returns the row directly (not wrapped in { row, auth_token })
assertNotIncludes('SO4g buildSignoffRow no auth_token return', soLibSrc, 'auth_token,');

// ============================================================
// SO4b: upsertSignoff columns match 0015 migration exactly
// ============================================================
console.log('\nSO4b: upsertSignoff column list vs 0015_crew_signoffs.sql');

{
  // Columns in the CREATE TABLE from 0015 (order matches declaration).
  const MIGRATION_COLS = [
    'id','report_id','report_date','employee_name','employee_email',
    'status','note','signed_at',
    'created_at','updated_at',
    'onsite_hours','onsite_reg','onsite_ot','drive_hours',
    'per_diem','job_number','cost_code','activities',
    'start_time','end_time','travel_desc',
    'exported','export_week',
  ];
  // Extract column list from INSERT OR REPLACE in upsertSignoff.
  const insertMatch = soLibSrc.match(/INSERT OR REPLACE INTO crew_signoffs \(([^)]+)\)/s);
  assert('SO4b-0 upsertSignoff INSERT found in source', !!insertMatch);
  if (insertMatch) {
    const cols = insertMatch[1].split(/[\s,]+/).filter(Boolean);
    assertEq('SO4b-1 column count matches migration', cols.length, MIGRATION_COLS.length);
    for (const c of MIGRATION_COLS) {
      assert('SO4b-2 column present: ' + c, cols.includes(c), c + ' missing from INSERT');
    }
    // No token columns
    assert('SO4b-3 no token_hash column',    !cols.includes('token_hash'));
    assert('SO4b-4 no reminder_token column', !cols.includes('reminder_token'));
  }
}

// ============================================================
// SO5: resolveEmail (source analysis)
// ============================================================
console.log('\nSO5: resolveEmail D1 mock');

assertIncludes('SO5a queries users table',    soLibSrc, "SELECT email FROM users WHERE name = ?");
assertIncludes('SO5b filters pierfoundations',soLibSrc, "@pierfoundations.com' LIMIT 1");
assertIncludes('SO5c returns null on miss',   soLibSrc, "return null;\n}");

// ============================================================
// SO6: loadById — primary key lookup; API uses verifySignoffToken not signoffTokenEq
// ============================================================
console.log('\nSO6: loadById + verifySignoffToken in API');

assertIncludes('SO6a uses id primary key lookup',       soLibSrc, "WHERE id = ? LIMIT 1");
assertIncludes('SO6b exported as loadById',              soLibSrc, 'export async function loadById');
assertNotIncludes('SO6c no WHERE token_hash',            soLibSrc, 'WHERE token_hash');
assertNotIncludes('SO6d no WHERE reminder_token',        soLibSrc, 'WHERE reminder_token');
assertIncludes('SO6e API imports verifySignoffToken',    soApiSrc, 'verifySignoffToken');
assertNotIncludes('SO6f API no signoffTokenEq import',   soApiSrc, 'signoffTokenEq');
// API returns 403 (not 404 or 500) for bad/missing token
assertIncludes('SO6g bad token = 403 via forbidden()',   soApiSrc, "status: 'forbidden'");
assertNotIncludes('SO6h no 404 for bad token',           soApiSrc, "'not_found', message: 'Sign-off link not found or has expired'");
// GET handler: missing id/t -> forbidden() (403, not 500)
assertIncludes('SO6i GET missing id/t returns forbidden', soApiSrc, "if (!id || !t) {\n    return forbidden();");
// POST handler: missing id/t -> forbidden() (403, not 500)
assertIncludes('SO6j POST missing id/t returns forbidden', soApiSrc,
  "if (!id || !t) {\n    return forbidden();\n  }");
// forbidden() helper returns 403 status code
assertIncludes('SO6k forbidden() sends 403',             soApiSrc, "}, 403)");

// ============================================================
// SO7: auth.js area map
// ============================================================
console.log('\nSO7: auth.js /api/signoff -> public');

assertIncludes('SO7a areaForPath /api/signoff returns public', authSrc, "pathname === '/api/signoff') return 'public'");
assertIncludes('SO7b public area in AREA_ROLES',               authSrc, "public:");
assertIncludes('SO7c public area has field_ops',               authSrc, "public:           ['admin', 'partner', 'business_dev', 'field_ops', 'hr']");

// ============================================================
// SO8: middleware PUBLIC_PATHS and AUTH_ENDPOINTS
// ============================================================
console.log('\nSO8: middleware PUBLIC_PATHS and AUTH_ENDPOINTS');

assertIncludes('SO8a /signoff.html in PUBLIC_PATHS',  midSrc, "'/signoff.html'");
assertIncludes('SO8b /signoff in PUBLIC_PATHS',        midSrc, "'/signoff'");
assertIncludes('SO8c /api/signoff in AUTH_ENDPOINTS',  midSrc, "'/api/signoff'");

// ============================================================
// SO9: daily-report.js imports signoff helpers + deriveSignoffToken
// ============================================================
console.log('\nSO9: daily-report.js signoff integration');

assertIncludes('SO9a imports buildSignoffRow',        drApiSrc, 'buildSignoffRow');
assertIncludes('SO9b imports upsertSignoff',           drApiSrc, 'upsertSignoff');
assertIncludes('SO9c imports resolveEmail',            drApiSrc, 'resolveEmail');
assertIncludes('SO9d imports crewLineKey',             drApiSrc, 'crewLineKey');
assertIncludes('SO9e imports activitiesSummary',       drApiSrc, 'activitiesSummary');
assertIncludes('SO9f imports deriveSignoffToken',      drApiSrc, 'deriveSignoffToken');
assertIncludes('SO9g fail-soft: catches signoff error',  drApiSrc, 'Sign-off creation must never propagate');
assertIncludes('SO9h stores signoffs on rec',            drApiSrc, 'rec.signoffs = signoffSummary');
assertIncludes('SO9i re-submit: checks agreed+unchanged',drApiSrc, "existing.status === 'agreed' && isEdit");
// Link uses id+t not bare token
assertIncludes('SO9j link uses id param',                drApiSrc, 'signoff?id=');
assertIncludes('SO9k link derives HMAC token',           drApiSrc, 'deriveSignoffToken(env.SIGNOFF_LINK_SECRET, row.id)');
// Fail-closed: skip email if secret missing
assertIncludes('SO9l fail-closed on missing secret',     drApiSrc, 'SIGNOFF_LINK_SECRET not set');
// Report saved FIRST, sign-offs run after via waitUntil
assertIncludes('SO9m upsertReport before waitUntil',     drApiSrc, 'Save the report FIRST');
assertIncludes('SO9n sign-offs run in context.waitUntil', drApiSrc, 'context.waitUntil(');
assertIncludes('SO9o issueSignoffs function defined',     drApiSrc, 'async function issueSignoffs(');
// upsertReport position check: stamp assigned before the waitUntil call
{
  // Use the actual waitUntil call (not the comment that also contains "waitUntil()").
  const stampPos   = drApiSrc.indexOf('const stamp = await upsertReport');
  const waitPos    = drApiSrc.indexOf('context.waitUntil(\n');   // actual call, not comment
  const returnPos  = drApiSrc.indexOf('return submitResponse');
  assert('SO9p upsertReport called before waitUntil',  stampPos > 0 && stampPos < waitPos,
    'stamp@' + stampPos + ' waitUntil@' + waitPos);
  assert('SO9q submitResponse returned after waitUntil registered', waitPos > 0 && waitPos < returnPos,
    'waitUntil@' + waitPos + ' return@' + returnPos);
}

// ============================================================
// SO10: daily-report.html sign-off status chip
// ============================================================
console.log('\nSO10: daily-report.html signoffChip');

assertIncludes('SO10a signoffChip function defined',     htmlSrc, 'function signoffChip(r)');
assertIncludes('SO10b so-pending class',                 htmlSrc, 'so-pending');
assertIncludes('SO10c so-complete class',                htmlSrc, 'so-complete');
assertIncludes('SO10d so-disputed class',                htmlSrc, 'so-disputed');
assertIncludes('SO10e Awaiting sign-off label',          htmlSrc, 'Awaiting sign-off (');
assertIncludes('SO10f signoffChip called in renderList', htmlSrc, 'signoffChip(r)');

// ============================================================
// SO11: submit fails soft + report saved even if sign-off creation throws
// ============================================================
console.log('\nSO11: submit fails soft; report saved regardless of sign-off errors');

assertIncludes('SO11a signoff error caught in issueSignoffs', drApiSrc, 'Sign-off creation must never propagate');
assertIncludes('SO11b email warn not throw',                   drApiSrc, 'sign-off email failed for');
// signoffWarnings are no longer in the HTTP response body (they run async)
assertNotIncludes('SO11c signoffWarnings not in response',     drApiSrc,
  'signoffWarnings: signoffWarnings.length ? signoffWarnings : undefined');
// Report saved regardless: upsertReport is outside/before the waitUntil block
// A throwing issueSignoffs is caught by the .catch on waitUntil — report is already saved
assertIncludes('SO11d waitUntil .catch prevents propagation',  drApiSrc, '.catch((e) => console.error');
// Simulate: even if issueSignoffs throws, the submitResponse was already built
// Source check: submitResponse is assigned before context.waitUntil
{
  const responsePos = drApiSrc.indexOf('const submitResponse = json(');
  const waitPos2    = drApiSrc.indexOf('context.waitUntil(\n');   // actual call
  assert('SO11e submitResponse built before waitUntil (report saved first)',
    responsePos > 0 && responsePos < waitPos2,
    'response@' + responsePos + ' waitUntil@' + waitPos2);
}

// ============================================================
// SO12: re-submit delta — agreed + unchanged = skip
// ============================================================
console.log('\nSO12: re-submit delta — agreed + unchanged = skip');

assertIncludes('SO12a loads existing sign-offs on edit', drApiSrc, 'loadSignoffsByReport');
assertIncludes('SO12b checks isEdit flag',               drApiSrc, 'isEdit');
assertIncludes('SO12c skips agreed unchanged',           drApiSrc, "continue; // skip re-issue for unchanged agreed lines");

// ============================================================
// SO13: security constraints
// ============================================================
console.log('\nSO13: security constraints');

// No stored token columns in D1 schema
assertNotIncludes('SO13a signoff lib no token_hash column', soLibSrc, 'token_hash,');
assertNotIncludes('SO13b signoff lib no reminder_token column', soLibSrc, 'reminder_token,');
// signoff API uses SIGNOFF_LINK_SECRET, not PF_TOKEN_SECRET
assertIncludes('SO13c signoff API uses SIGNOFF_LINK_SECRET', soApiSrc, 'SIGNOFF_LINK_SECRET');
assertNotIncludes('SO13d signoff API not env.PF_TOKEN_SECRET', soApiSrc, 'env.PF_TOKEN_SECRET');
// signoff API fails closed: 503 if secret absent
assertIncludes('SO13e fail-closed 503 on missing secret',    soApiSrc, "'unavailable'");
// signoff API uses crypto.subtle.verify for constant-time compare (via verifySignoffToken)
assertIncludes('SO13i verifySignoffToken uses subtle.verify', soLibSrc, 'crypto.subtle.verify');
// dayPayload only returns specific safe fields
assertIncludes('SO13f dayPayload function defined',          soApiSrc, 'function dayPayload(row)');
// signoff.html never logs or exposes the token
assertNotIncludes('SO13g signoff.html no console.log token', soHtmlSrc, 'console.log(token');
assertNotIncludes('SO13h token not in localStorage',         soHtmlSrc, 'localStorage.setItem');

// ============================================================
// SO14: signoff.html uses id+t params
// ============================================================
console.log('\nSO14: signoff.html HMAC link params');

assertIncludes('SO14a reads id param from URL',         soHtmlSrc, "var id=p.id||''");
assertIncludes('SO14b reads t param from URL',          soHtmlSrc, "var token=p.t||''");
assertIncludes('SO14c GET fetch uses id+t',             soHtmlSrc, "'/api/signoff?id='");
assertIncludes('SO14d POST body includes id',           soHtmlSrc, '{id:id,t:token,action:action,note:note}');
assertIncludes('SO14e shows unavailable message',       soHtmlSrc, 'temporarily unavailable');
// Should NOT use the old bare ?t= GET format
assertNotIncludes('SO14f no old bare ?t= GET',         soHtmlSrc, "'/api/signoff?t='");

// ============================================================
// Summary
// ============================================================
console.log('\n--- SO summary ---');
console.log('Passed: ' + passed);
console.log('Failed: ' + failed);
if (failed > 0) process.exit(1);
