// test-production-20261203.mjs
// Tests for scope tracking in Production & Work (2026-12-03):
//   PR1 — production-totals.js source structure
//   PR2 — cleanProduction() logic (inline reimplementation)
//   PR3 — prodLF() logic (inline reimplementation)
//   PR4 — backward compat: legacy columnsInstalled/lfInstalled fields
//   PR5 — PDF + email scope-aware rendering (source analysis)
//   PR6 — auth.js route + field-projects.js scope + fo-projects-data.js scope
//   PR7 — design percent math
//   PR8 — daily-report.html scope UI wiring (source analysis)
//
// Run: node tests/test-production-20261203.mjs

import { readFileSync, existsSync } from 'fs';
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
function assertIncludes(desc, str, sub) {
  assert(desc, String(str).includes(sub), 'expected to find: ' + JSON.stringify(sub));
}
function assertNotIncludes(desc, str, sub) {
  assert(desc, !String(str).includes(sub), 'expected NOT to find: ' + JSON.stringify(sub));
}

// ── Load source files ────────────────────────────────────────────────────────
const totalsApiPath = path.join(root, 'functions/api/production-totals.js');
const drApiPath     = path.join(root, 'functions/api/daily-report.js');
const drDocPath     = path.join(root, 'functions/lib/daily-report-doc.js');
const authPath      = path.join(root, 'functions/lib/auth.js');
const fpApiPath     = path.join(root, 'functions/api/field-projects.js');
const fpDataPath    = path.join(root, 'functions/lib/fo-projects-data.js');
const drHtmlPath    = path.join(root, 'daily-report.html');

const totalsSrc = existsSync(totalsApiPath) ? readFileSync(totalsApiPath, 'utf8') : '';
const drApiSrc  = readFileSync(drApiPath,  'utf8');
const drDocSrc  = readFileSync(drDocPath,  'utf8');
const authSrc   = readFileSync(authPath,   'utf8');
const fpApiSrc  = readFileSync(fpApiPath,  'utf8');
const fpDataSrc = readFileSync(fpDataPath, 'utf8');
const drHtmlSrc = readFileSync(drHtmlPath, 'utf8');

// ── Inline helpers matching server logic (for unit-level coverage) ───────────
// cleanProduction — mirrors daily-report.js (server-side)
const VALID_SCOPES_T = new Set(['ap', 'ri', 'hp']);
function countT(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = parseInt(String(v).replace(/[^0-9]/g, ''), 10);
  return isFinite(n) && n >= 0 ? n : null;
}
function prodLFT(v) {
  if (v == null || String(v).trim() === '') return null;
  const str = String(v).trim();
  if (str.startsWith('-')) return null;
  const n = parseFloat(str.replace(/[^0-9.]/g, ''));
  if (!isFinite(n) || n < 0 || n > 1000000) return null;
  return Math.round(n * 10) / 10;
}
function cleanProductionT(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const out = [];
  for (const r of input.slice(0, 3)) {
    if (!r || typeof r !== 'object') continue;
    const scope = String(r.scope || '').toLowerCase().trim();
    if (!VALID_SCOPES_T.has(scope) || seen.has(scope)) continue;
    seen.add(scope);
    out.push({ scope, qty: countT(r.qty), lf: prodLFT(r.lf) });
  }
  return out;
}
// pctFloor — mirrors client-side percent calc
function pctFloor(n, d) { return Math.round(n / d * 100); }

// ── Inline totals accumulation logic for backward-compat test ────────────────
function accumulateTotals(reports) {
  const totals = { ap: { qty: 0, lf: 0 }, ri: { qty: 0, lf: 0 }, hp: { qty: 0, lf: 0 } };
  for (const r of reports) {
    if (r.status !== 'sent') continue;
    if (Array.isArray(r.production) && r.production.length > 0) {
      for (const p of r.production) {
        const sc = String(p.scope || '').toLowerCase();
        if (!totals[sc]) continue;
        totals[sc].qty += (typeof p.qty === 'number' ? p.qty : 0);
        totals[sc].lf  += (typeof p.lf  === 'number' ? p.lf  : 0);
      }
    } else {
      const qty = (typeof r.columnsInstalled === 'number') ? r.columnsInstalled : 0;
      const lf  = (typeof r.lfInstalled === 'number')      ? r.lfInstalled : 0;
      totals.ap.qty += qty;
      totals.ap.lf  += lf;
    }
  }
  for (const sc of ['ap','ri','hp']) totals[sc].lf = Math.round(totals[sc].lf * 10) / 10;
  return totals;
}

// ============================================================
// PR1 — production-totals.js source structure
// ============================================================
console.log('\n── PR1: production-totals.js source structure ─────────────────');

assert('PR1a: file exists', existsSync(totalsApiPath));
assertIncludes('PR1b: imports listReports', totalsSrc, "from '../lib/daily-report-store.js'");
assertIncludes('PR1c: filters to sent status', totalsSrc, "r.status !== 'sent'");
assertIncludes('PR1d: backward compat: legacy as AP', totalsSrc, 'totals.ap.qty');
assertIncludes('PR1e: reads design_quantities_v1 KV', totalsSrc, 'design_quantities_v1');
assertIncludes('PR1f: returns ok:true', totalsSrc, "ok: true");
assertIncludes('PR1g: rounds LF totals', totalsSrc, 'Math.round(totals[sc].lf * 10) / 10');
assertIncludes('PR1h: requireArea field_ops', totalsSrc, "'field_ops'");
assertIncludes('PR1i: returns totals shape', totalsSrc, '{ ap: { qty: 0, lf: 0 }');
assertIncludes('PR1j: returns design', totalsSrc, 'design');

// ============================================================
// PR2 — cleanProduction() logic (inline)
// ============================================================
console.log('\n── PR2: cleanProduction logic ──────────────────────────────────');

{
  const r = cleanProductionT([]);
  assertEq('PR2a: empty array → []', r.length, 0);
}
{
  const r = cleanProductionT([{ scope: 'ap', qty: 10, lf: 100 }]);
  assertEq('PR2b: valid scope kept', r.length, 1);
  assertEq('PR2b: scope ap', r[0].scope, 'ap');
  assertEq('PR2b: qty=10', r[0].qty, 10);
  assertEq('PR2b: lf=100', r[0].lf, 100);
}
{
  const r = cleanProductionT([{ scope: 'XX', qty: 1, lf: 10 }]);
  assertEq('PR2c: invalid scope filtered', r.length, 0);
}
{
  // Duplicate scopes: only first kept
  const r = cleanProductionT([
    { scope: 'ap', qty: 5, lf: 50 },
    { scope: 'ap', qty: 9, lf: 90 },
  ]);
  assertEq('PR2d: duplicate scope deduped', r.length, 1);
  assertEq('PR2d: first entry kept', r[0].qty, 5);
}
{
  // Max 3 entries
  const r = cleanProductionT([
    { scope: 'ap', qty: 1, lf: 1 },
    { scope: 'ri', qty: 2, lf: 2 },
    { scope: 'hp', qty: 3, lf: 3 },
  ]);
  assertEq('PR2e: all 3 scopes accepted', r.length, 3);
}
{
  // Non-array input → []
  const r = cleanProductionT(null);
  assertEq('PR2f: null → []', r.length, 0);
}

// ============================================================
// PR3 — prodLF() logic (inline)
// ============================================================
console.log('\n── PR3: prodLF logic ───────────────────────────────────────────');

assertEq('PR3a: null → null', prodLFT(null), null);
assertEq('PR3b: empty string → null', prodLFT(''), null);
assertEq('PR3c: integer 100 → 100', prodLFT(100), 100);
assertEq('PR3d: 10.56 → 10.6 (1 d.p.)', prodLFT(10.56), 10.6);
assertEq('PR3e: 10.54 → 10.5', prodLFT(10.54), 10.5);
assertEq('PR3f: negative → null', prodLFT(-1), null);
assertEq('PR3g: "123.4" string → 123.4', prodLFT('123.4'), 123.4);
assertEq('PR3h: over 1M cap → null', prodLFT(1000001), null);

// ============================================================
// PR4 — backward compat: accumulateTotals / buildBody logic
// ============================================================
console.log('\n── PR4: backward compat — totals + buildBody ───────────────────');

{
  // Legacy reports (no production array) count as AP
  const rpts = [
    { status: 'sent', columnsInstalled: 50, lfInstalled: 500 },
    { status: 'sent', columnsInstalled: 30, lfInstalled: 300 },
  ];
  const t = accumulateTotals(rpts);
  assertEq('PR4a: legacy AP qty sum', t.ap.qty, 80);
  assertEq('PR4a: legacy AP lf sum', t.ap.lf, 800);
  assertEq('PR4a: ri stays zero', t.ri.qty, 0);
}
{
  // New format: production array
  const rpts = [
    { status: 'sent', production: [{ scope: 'ap', qty: 20, lf: 200 }, { scope: 'ri', qty: 5, lf: 50 }] },
    { status: 'sent', production: [{ scope: 'ap', qty: 10, lf: 100 }] },
  ];
  const t = accumulateTotals(rpts);
  assertEq('PR4b: new format AP qty', t.ap.qty, 30);
  assertEq('PR4b: new format RI qty', t.ri.qty, 5);
  assertEq('PR4b: AP lf sum', t.ap.lf, 300);
}
{
  // Draft reports (status !== 'sent') excluded
  const rpts = [
    { status: 'draft', columnsInstalled: 999, lfInstalled: 9999 },
    { status: 'sent',  columnsInstalled: 10,  lfInstalled: 100 },
  ];
  const t = accumulateTotals(rpts);
  assertEq('PR4c: draft excluded', t.ap.qty, 10);
}
{
  // Mixed: one legacy + one new
  const rpts = [
    { status: 'sent', columnsInstalled: 40, lfInstalled: 400 },
    { status: 'sent', production: [{ scope: 'ap', qty: 60, lf: 600.3 }] },
  ];
  const t = accumulateTotals(rpts);
  assertEq('PR4d: mixed legacy+new AP qty', t.ap.qty, 100);
  assertEq('PR4d: mixed legacy+new AP lf', t.ap.lf, 1000.3);
}
{
  // LF rounding to 1 decimal
  const rpts = [
    { status: 'sent', production: [{ scope: 'ap', qty: 1, lf: 10.55 }] },
    { status: 'sent', production: [{ scope: 'ap', qty: 1, lf: 10.55 }] },
  ];
  const t = accumulateTotals(rpts);
  // 10.55 + 10.55 = 21.1 (rounded)
  assertEq('PR4e: LF sum rounded to 1 d.p.', t.ap.lf, 21.1);
}

// ============================================================
// PR5 — PDF + email scope-aware rendering (source analysis)
// ============================================================
console.log('\n── PR5: PDF + email scope-aware rendering ──────────────────────');

assertIncludes('PR5a: PDF SCOPE_LABELS defined', drDocSrc, "SCOPE_LABELS");
assertIncludes('PR5b: PDF AP label', drDocSrc, 'Aggregate Piers');
assertIncludes('PR5c: PDF RI label', drDocSrc, 'Rigid Inclusions');
assertIncludes('PR5d: PDF HP label', drDocSrc, 'Helical Piles');
assertIncludes('PR5e: PDF legacy AP fallback', drDocSrc, 'columnsInstalled');
assertIncludes('PR5f: email SCOPE_SHORT defined', drDocSrc, 'SCOPE_SHORT');
assertIncludes('PR5g: email AP short', drDocSrc, "ap: 'AP'");
assertIncludes('PR5h: email legacy fallback', drDocSrc, 'lfInstalled');

// ============================================================
// PR6 — auth.js route + scope in field-projects + fo-projects-data
// ============================================================
console.log('\n── PR6: auth + field-projects + fo-projects-data ───────────────');

assertIncludes('PR6a: auth.js routes /api/production-totals', authSrc, "'/api/production-totals'");
assertIncludes('PR6b: auth.js returns field_ops for it', authSrc, "return 'field_ops'");
assertIncludes('PR6c: field-projects.js scopeMap', fpApiSrc, 'scopeMap');
assertIncludes('PR6d: field-projects.js includes scope in response', fpApiSrc, 'scope:');
assertIncludes('PR6e: fo-projects-data.js has scope field', fpDataSrc, "scope: ['ap']");
assertIncludes('PR6f: NJ-1 scope empty array', fpDataSrc, "scope: []");

// ============================================================
// PR7 — design percent math (inline)
// ============================================================
console.log('\n── PR7: design percent math ────────────────────────────────────');

assertEq('PR7a: 412/520 = 79%', pctFloor(412, 520), 79);
assertEq('PR7b: 0/520 = 0%', pctFloor(0, 520), 0);
assertEq('PR7c: 520/520 = 100%', pctFloor(520, 520), 100);
assertEq('PR7d: 1/3 = 33%', pctFloor(1, 3), 33);
assertEq('PR7e: 260/520 = 50%', pctFloor(260, 520), 50);

// ============================================================
// PR8 — daily-report.html scope UI wiring (source analysis)
// ============================================================
console.log('\n── PR8: daily-report.html scope UI wiring ──────────────────────');

assertIncludes('PR8a: scope checkboxes in HTML', drHtmlSrc, 'data-scope="ap"');
assertIncludes('PR8b: RI scope checkbox', drHtmlSrc, 'data-scope="ri"');
assertIncludes('PR8c: HP scope checkbox', drHtmlSrc, 'data-scope="hp"');
assertIncludes('PR8d: renderProductionLines fn', drHtmlSrc, 'function renderProductionLines()');
assertIncludes('PR8e: fetchProductionTotals fn', drHtmlSrc, 'function fetchProductionTotals(');
assertIncludes('PR8f: wireScopeChecks fn', drHtmlSrc, 'function wireScopeChecks()');
assertIncludes('PR8g: setScopeChecks fn', drHtmlSrc, 'function setScopeChecks(');
assertIncludes('PR8h: state.production initialized', drHtmlSrc, 'production: []');
assertIncludes('PR8i: state.productionTotals initialized', drHtmlSrc, 'productionTotals: null');
assertIncludes('PR8j: drProdLines div', drHtmlSrc, 'id="drProdLines"');
assertIncludes('PR8k: drScopeRow div', drHtmlSrc, 'id="drScopeRow"');
assertIncludes('PR8l: wireForm calls wireScopeChecks', drHtmlSrc, 'wireScopeChecks()');
assertIncludes('PR8m: fetchProductionTotals called on project select', drHtmlSrc, 'fetchProductionTotals(id)');
assertIncludes('PR8n: production array sent in collectBody', drHtmlSrc, 'state.production.filter(');
assertNotIncludes('PR8o: drCols not in collectBody', drHtmlSrc, "getElementById('drCols').value");
assertNotIncludes('PR8p: drLf not in collectBody', drHtmlSrc, "getElementById('drLf').value");
assertIncludes('PR8q: backward-compat columnsInstalled written', drHtmlSrc, 'columnsInstalled:(function()');
assertIncludes('PR8r: loadReportIntoForm uses production array', drHtmlSrc, "Array.isArray(r.production)");
assertIncludes('PR8s: restoreOfflineDraft uses production array', drHtmlSrc, "Array.isArray(b.production)");
assertIncludes('PR8t: updateProgress uses hasProd', drHtmlSrc, 'hasProd');
// scope pre-check from project data
assertIncludes('PR8u: proj.scope used for pre-check', drHtmlSrc, 'proj&&proj.scope');
// loadProjects stores scope
assertIncludes('PR8v: loadProjects stores scope', drHtmlSrc, 'scope:Array.isArray(p.scope)');

// ── daily-report.html verifier fixes (source analysis) ──────────────────────
console.log('\n── PR10: verifier fixes source analysis ────────────────────────');

// Fix 1: cost code required check only blocks drafts, not already-sent reports
assertIncludes('PR10a: alreadySent defined', drHtmlSrc, 'var alreadySent=');
assertIncludes('PR10b: check status===sent', drHtmlSrc, "r.status==='sent'");
assertIncludes('PR10c: check submittedAt', drHtmlSrc, 'r.submittedAt');
assertIncludes('PR10d: code check guarded by !alreadySent', drHtmlSrc, 'if(!alreadySent)');

// Fix 2: em dash replaced in crew-on-site email line
assertNotIncludes('PR10e: no em dash in email crew line', drDocSrc, '— ${crewDetail}');
assertIncludes('PR10f: hyphen used in email crew line', drDocSrc, '` - ${crewDetail}`');

// Fix 3: 7511 data-full uses hyphen not en dash
assertNotIncludes('PR10g: no en dash in 7511 data-full', drHtmlSrc, 'Equipment Repair – Labor');
assertIncludes('PR10h: 7511 data-full hyphen', drHtmlSrc, '"7511 Equipment Repair - Labor (non job)"');

// Fix 4: resetForm and copyPreviousReport crew shapes include travelEnabled/travel
assertIncludes('PR10i: resetForm crew includes travelEnabled', drHtmlSrc, 'auto:true,travelEnabled:false,travel:null');
assertIncludes('PR10j: copyPreviousReport crew includes travelEnabled', drHtmlSrc, 'auto:false,travelEnabled:false,travel:null');

// Fix 5: cost-codes.js header comment says total 52
{
  const ccSrc = readFileSync(path.join(root, 'functions/api/cost-codes.js'), 'utf8');
  assertIncludes('PR10k: cost-codes.js total=52 in header', ccSrc, 'total: 52');
  assertNotIncludes('PR10k: total: 50 gone', ccSrc, 'total: 50');
}

// ── daily-report.js buildBody source analysis (cleanProduction + legacy compat) ──
console.log('\n── PR9: daily-report.js buildBody source analysis ──────────────');

assertIncludes('PR9a: cleanProduction fn defined', drApiSrc, 'function cleanProduction(');
assertIncludes('PR9b: prodLF fn defined', drApiSrc, 'function prodLF(');
assertIncludes('PR9c: VALID_SCOPES set', drApiSrc, 'VALID_SCOPES');
assertIncludes('PR9d: production field in buildBody', drApiSrc, 'production: (()');
assertIncludes('PR9e: columnsInstalled derived from AP line', drApiSrc, "find((r) => r.scope === 'ap')");
assertIncludes('PR9f: legacy migration in buildBody', drApiSrc, "scope: 'ap', qty: legCols");

// ============================================================
console.log('\n────────────────────────────────────────────────────────────────');
console.log(`Result: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
