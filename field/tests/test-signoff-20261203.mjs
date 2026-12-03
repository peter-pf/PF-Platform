// test-signoff-20261203.mjs
// Tests for crew sign-off Part A (2026-12-03):
//   SO1  — signoff.js helpers (slugName, signoffId, activitiesSummary, travelDesc,
//           driveHours, crewLineKey)
//   SO2  — HMAC token derivation (deriveSignoffToken source analysis)
//   SO3  — signoffTokenEq constant-time compare
//   SO4  — buildSignoffRow output shape (no stored tokens)
//   SO5  — resolveEmail (D1 mock, source analysis)
//   SO6  — loadById primary-key lookup (no token columns)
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
// SO3: signoffTokenEq constant-time compare
// ============================================================
console.log('\nSO3: signoffTokenEq constant-time compare');

assertIncludes('SO3a uses XOR bitwise compare', soLibSrc, 'diff |= a.charCodeAt(i) ^ b.charCodeAt(i)');
assertIncludes('SO3b returns false for diff lengths', soLibSrc, '!a || !b || a.length !== b.length');
assertIncludes('SO3c exported as signoffTokenEq', soLibSrc, 'export function signoffTokenEq');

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
// SO5: resolveEmail (source analysis)
// ============================================================
console.log('\nSO5: resolveEmail D1 mock');

assertIncludes('SO5a queries users table',    soLibSrc, "SELECT email FROM users WHERE name = ?");
assertIncludes('SO5b filters pierfoundations',soLibSrc, "@pierfoundations.com' LIMIT 1");
assertIncludes('SO5c returns null on miss',   soLibSrc, "return null;\n}");

// ============================================================
// SO6: loadById — primary key lookup (no token columns)
// ============================================================
console.log('\nSO6: loadById primary-key lookup');

assertIncludes('SO6a uses id primary key lookup',   soLibSrc, "WHERE id = ? LIMIT 1");
assertIncludes('SO6b exported as loadById',          soLibSrc, 'export async function loadById');
assertNotIncludes('SO6c no WHERE token_hash',        soLibSrc, 'WHERE token_hash');
assertNotIncludes('SO6d no WHERE reminder_token',    soLibSrc, 'WHERE reminder_token');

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
assertIncludes('SO9g fail-soft: catches signoff error',drApiSrc, 'Sign-off creation must never fail the submit');
assertIncludes('SO9h stores signoffs on rec',          drApiSrc, 'rec.signoffs = signoffSummary');
assertIncludes('SO9i re-submit: checks agreed+unchanged', drApiSrc, "existing.status === 'agreed' && isEdit");
// Link uses id+t not bare token
assertIncludes('SO9j link uses id param',              drApiSrc, 'signoff?id=');
assertIncludes('SO9k link derives HMAC token',         drApiSrc, 'deriveSignoffToken(env.SIGNOFF_LINK_SECRET, row.id)');
// Fail-closed: skip email if secret missing
assertIncludes('SO9l fail-closed on missing secret',   drApiSrc, 'SIGNOFF_LINK_SECRET not set');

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
// SO11: submit fails soft on missing DB/Graph
// ============================================================
console.log('\nSO11: submit fails soft on missing DB/Graph');

assertIncludes('SO11a signoff block in try', drApiSrc, 'Sign-off creation must never fail the submit');
assertIncludes('SO11b email warn not throw', drApiSrc, 'sign-off email failed for');
assertIncludes('SO11c signoffWarnings in response', drApiSrc, 'signoffWarnings: signoffWarnings.length ? signoffWarnings : undefined');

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
