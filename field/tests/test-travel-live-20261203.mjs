// test-travel-live-20261203.mjs
// Tests for travel-live-for-crew change (2026-12-03):
//   TL1 — travel-allowed.js source structure
//   TL2 — travelAllowed logic (inline reimplementation)
//   TL3 — drive-time.js uses travelAllowed (source analysis)
//   TL4 — daily-report.js uses travelAllowed (source analysis)
//   TL5 — field-lists.js exposes travelEnabled (source analysis)
//   TL6 — daily-report.html uses state.travelEnabled (source analysis)
//   TL7 — no dead state.loadingReport reference
//   TL8 — no (Beta) label in travel sub-panel
//
// Run: node tests/test-travel-live-20261203.mjs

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
function assertIncludes(desc, src, needle) {
  assert(desc, src.includes(needle), 'missing: ' + JSON.stringify(needle));
}
function assertNotIncludes(desc, src, needle) {
  assert(desc, !src.includes(needle), 'unexpected: ' + JSON.stringify(needle));
}

// ---- read sources -----------------------------------------------------------
const taSrc   = readFileSync(path.join(root, 'functions/lib/travel-allowed.js'), 'utf8');
const dtSrc   = readFileSync(path.join(root, 'functions/api/drive-time.js'),     'utf8');
const drSrc   = readFileSync(path.join(root, 'functions/api/daily-report.js'),   'utf8');
const flSrc   = readFileSync(path.join(root, 'functions/api/field-lists.js'),    'utf8');
const htmlSrc = readFileSync(path.join(root, 'daily-report.html'),               'utf8');

// ============================================================
// TL1: travel-allowed.js — structure
// ============================================================
console.log('\nTL1: travel-allowed.js structure');

assertIncludes('TL1a export travelAllowed', taSrc, 'export async function travelAllowed');
assertIncludes('TL1b admin always true',   taSrc, "role === 'admin' || role === 'partner') return true");
assertIncludes('TL1c reads drive_time_beta_v1', taSrc, 'drive_time_beta_v1');
assertIncludes('TL1d KV missing returns false', taSrc, 'if (!kv) return false');
assertIncludes('TL1e fail-closed on error',     taSrc, 'return false');
assertIncludes('TL1f checks === all',           taSrc, ".toLowerCase() === 'all'");

// ============================================================
// TL2: travelAllowed logic — inline reimplementation
// ============================================================
console.log('\nTL2: travelAllowed logic');

// Inline the function so we can test without Cloudflare KV
async function travelAllowed(env, session) {
  const role = session && session.role;
  if (role === 'admin' || role === 'partner') return true;
  const kv = env && env.PF_SCHEDULE;
  if (!kv) return false;
  try {
    const v = await kv.get('drive_time_beta_v1');
    return !!(v && String(v).trim().toLowerCase() === 'all');
  } catch (e) {
    return false;
  }
}

// flag absent
const noKvEnv = { PF_SCHEDULE: { get: async () => null } };
const kvAbsentEnv = {};
const allKvEnv = { PF_SCHEDULE: { get: async () => 'all' } };
const mixedKvEnv = { PF_SCHEDULE: { get: async () => 'admin_partner' } };
const failKvEnv = { PF_SCHEDULE: { get: async () => { throw new Error('KV down'); } } };

const sessAdmin    = { role: 'admin' };
const sessPartner  = { role: 'partner' };
const sessField    = { role: 'field_ops' };
const sessBizDev   = { role: 'business_dev' };

// Owners always allowed
assert('TL2a admin, flag absent → true',   await travelAllowed(noKvEnv,  sessAdmin));
assert('TL2b partner, flag absent → true', await travelAllowed(noKvEnv,  sessPartner));
assert('TL2c admin, flag all → true',      await travelAllowed(allKvEnv, sessAdmin));
assert('TL2d partner, flag all → true',    await travelAllowed(allKvEnv, sessPartner));

// Crew: flag absent → false
assert('TL2e field_ops, flag absent (null) → false',  !(await travelAllowed(noKvEnv,     sessField)));
assert('TL2f field_ops, no KV binding → false',       !(await travelAllowed(kvAbsentEnv, sessField)));
assert('TL2g field_ops, flag admin_partner → false',  !(await travelAllowed(mixedKvEnv,  sessField)));

// Crew: flag 'all' → true
assert('TL2h field_ops, flag all → true',     await travelAllowed(allKvEnv, sessField));
assert('TL2i business_dev, flag all → true',  await travelAllowed(allKvEnv, sessBizDev));

// Crew: KV error → fail-closed
assert('TL2j field_ops, KV error → false',   !(await travelAllowed(failKvEnv, sessField)));

// ============================================================
// TL3: drive-time.js — uses shared travelAllowed
// ============================================================
console.log('\nTL3: drive-time.js source analysis');

assertIncludes('TL3a imports travelAllowed',       dtSrc, "import { travelAllowed }");
assertIncludes('TL3b calls travelAllowed',          dtSrc, 'await travelAllowed(env, session)');
assertIncludes('TL3c returns 403 when not allowed', dtSrc, 'Drive-time is not yet enabled');
assertNotIncludes('TL3d no betaFlag() function',    dtSrc, 'async function betaFlag');
assertNotIncludes('TL3e no old error message',      dtSrc, 'Drive-time beta is not yet enabled');

// ============================================================
// TL4: daily-report.js — uses shared travelAllowed
// ============================================================
console.log('\nTL4: daily-report.js source analysis');

assertIncludes('TL4a imports travelAllowed',    drSrc, "import { travelAllowed }");
assertIncludes('TL4b calls travelAllowed',       drSrc, 'await travelAllowed(env, session)');
assertIncludes('TL4c uses travelOk',             drSrc, 'const travelOk = await travelAllowed');
assertIncludes('TL4d strips when !travelOk',     drSrc, 'if (!travelOk && parsed && Array.isArray(parsed.travel))');
assertNotIncludes('TL4e no isBetaSession',       drSrc, 'isBetaSession');
assertNotIncludes('TL4f no inline role check',   drSrc, "role === 'admin' || role === 'partner'");

// ============================================================
// TL5: field-lists.js — exposes travelEnabled
// ============================================================
console.log('\nTL5: field-lists.js source analysis');

assertIncludes('TL5a imports travelAllowed',        flSrc, "import { travelAllowed }");
assertIncludes('TL5b sets r.travelEnabled',          flSrc, 'r.travelEnabled = await travelAllowed(env, session)');
assertIncludes('TL5c sets session from context.data', flSrc, 'const session = context.data && context.data.session');

// ============================================================
// TL6: daily-report.html — state.travelEnabled controls travel column
// ============================================================
console.log('\nTL6: daily-report.html source analysis');

assertIncludes('TL6a state initialised with travelEnabled', htmlSrc, 'travelEnabled: false');
assertIncludes('TL6b populates from lr.body.travelEnabled', htmlSrc, 'state.travelEnabled=!!(lr.body.travelEnabled)');
assertIncludes('TL6c renderCrew uses travelEnabled for Yes/No', htmlSrc, 'if(state.travelEnabled){');
assertIncludes('TL6d renderCrew uses travelEnabled for sub-panel', htmlSrc, 'if(state.travelEnabled&&m.travelEnabled){');
assertIncludes('TL6e collectBody uses travelEnabled',         htmlSrc, 'travel:(state.travelEnabled?state.crew.filter(function(m){');
// state.priv still present (assigned, may be used elsewhere) but NOT driving travel column
assertIncludes('TL6f state.priv still assigned',    htmlSrc, 'state.priv=(me.role');
// travel column not gated on state.priv
assertNotIncludes('TL6g travel not gated on state.priv', htmlSrc, 'if(state.priv){');

// ============================================================
// TL7: no dead state.loadingReport
// ============================================================
console.log('\nTL7: dead state.loadingReport removed');

assertNotIncludes('TL7a no loadingReport in HTML', htmlSrc, 'state.loadingReport');

// ============================================================
// TL8: no (Beta) label in travel sub-panel
// ============================================================
console.log('\nTL8: no (Beta) label in travel sub-panel');

assertNotIncludes('TL8a no dr-travel-beta-note in panel', htmlSrc, 'dr-travel-beta-note');
// CSS class can still exist in the CSS block but should not be used in the HTML panel
// (If the class is removed from CSS too that is fine; this test only checks usage in JS/HTML render code)
// Actually let us check the renderCrew / panel building section is clean:
// The simplest proxy: the string "Beta. Drive time" is gone
assertNotIncludes('TL8b no "Beta. Drive time" text', htmlSrc, 'Beta. Drive time');

// ============================================================
// Summary
// ============================================================
console.log('\n--- TL summary ---');
console.log('Passed: ' + passed);
console.log('Failed: ' + failed);
if (failed > 0) process.exit(1);
