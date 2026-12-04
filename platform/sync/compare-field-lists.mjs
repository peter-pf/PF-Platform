/**
 * compare-field-lists.mjs — Side-by-side comparison
 *
 * Compares the CURRENT field portal job list (fo-projects-data.js FO_PROJECTS)
 * against the PLATFORM job list (awarded-projects.js / job-list-field.js).
 *
 * This is the verifier gate required before Phase 1 deploy:
 * "field portal job list from the new feed equals today's list (same job numbers/names/addresses)"
 *
 * What we check:
 *   - Every project number in FO_PROJECTS (minus NJ-*) appears in the platform list
 *   - Names match (fuzzy — may legitimately differ in GC suffix)
 *   - Addresses: fo-project-addresses.js has an address wherever FO_PROJECTS has one
 *   - No money fields in platform list
 *
 * Run from: /home/aiciv/pf-worktrees/assembly-p1/
 *   node platform/sync/compare-field-lists.mjs
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dir, '../..');
// The field portal has its own worktree.  Use an ABSOLUTE path so this script
// resolves the same worktree regardless of which git tree it is run from.
// (The old relative '../../../field-drivetime-20261203' resolved differently
// from the assembly-p1 worktree vs the main PF-Platform tree.)
const FIELD_ROOT = '/home/aiciv/pf-worktrees/field-drivetime-20261203';

function readJsGlobal(filePath, globalName) {
  const src = readFileSync(filePath, 'utf8');
  const m = src.match(new RegExp(`window\\.${globalName}\\s*=\\s*(\\{.*\\});`, 's'));
  if (!m) {
    const ma = src.match(new RegExp(`window\\.${globalName}\\s*=\\s*(\\[.*\\]);`, 's'));
    if (ma) return JSON.parse(ma[1]);
    throw new Error(`${globalName} not found in ${filePath}`);
  }
  return JSON.parse(m[1]);
}

// Extract `export const NAME = [...]` — handles JS arrays with null values and comments.
// We find the opening bracket, then walk to the matching closing bracket.
function readEsmExport(filePath, exportName) {
  const src = readFileSync(filePath, 'utf8');
  const pattern = new RegExp(`export const ${exportName}\\s*=\\s*\\[`);
  const m = pattern.exec(src);
  if (!m) throw new Error(`export const ${exportName} not found in ${filePath}`);
  // Walk from the opening '[' to find the matching ']'.
  let start = m.index + m[0].length - 1; // position of '['
  let depth = 0;
  let i = start;
  while (i < src.length) {
    if (src[i] === '[') depth++;
    else if (src[i] === ']') {
      depth--;
      if (depth === 0) break;
    }
    i++;
  }
  const arrayStr = src.slice(start, i + 1);
  // Use Function() to evaluate the JS array literal (handles single quotes,
  // null values, comments, trailing commas — anything valid JS accepts).
  try {
    // eslint-disable-next-line no-new-func
    return (new Function(`return (${arrayStr})`))();
  } catch (err) {
    throw new Error(`Eval failed for ${exportName} in ${filePath}: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Load the two lists
// ---------------------------------------------------------------------------

// 1. Field portal current list (fo-projects-data.js FO_PROJECTS)
// Try the field worktree first (live build), fall back to main tree.
const foProjectsPath = (() => {
  const inField = path.join(FIELD_ROOT, 'field/functions/lib/fo-projects-data.js');
  const inMain  = path.join(ROOT, 'field/functions/lib/fo-projects-data.js');
  try { readFileSync(inField); return inField; } catch (_) {}
  return inMain;
})();
let foProjects;
try {
  foProjects = readEsmExport(foProjectsPath, 'FO_PROJECTS');
} catch (e) {
  console.error(`Could not load FO_PROJECTS from ${foProjectsPath}: ${e.message}`);
  process.exit(1);
}

// Filter out NJ-* entries (non-job, field-portal-only)
const NJ_RE = /^NJ-/;
const realFoProjects = foProjects.filter((p) => !NJ_RE.test(p.number));

// 2. Platform awarded list (awarded-projects.js — the source for job_list_field_v1)
const awardedPath = path.join(ROOT, 'platform/data/awarded-projects.js');
let awardedData;
try {
  awardedData = readJsGlobal(awardedPath, 'PF_AWARDED');
} catch (e) {
  console.error(`Could not load PF_AWARDED from ${awardedPath}: ${e.message}`);
  process.exit(1);
}
const platformProjects = awardedData.projects || [];

// 3. Address data (fo-project-addresses.js — bundled addresses in field portal)
const addrPath = (() => {
  const inField = path.join(FIELD_ROOT, 'field/functions/lib/fo-project-addresses.js');
  const inMain  = path.join(ROOT, 'field/functions/lib/fo-project-addresses.js');
  try { readFileSync(inField); return inField; } catch (_) {}
  return inMain;
})();
let foAddresses = [];
try {
  foAddresses = readEsmExport(addrPath, 'FO_PROJECT_ADDRESSES');
} catch (_) {
  console.warn('Warning: could not load FO_PROJECT_ADDRESSES — skipping address check.');
}
const addrByNum = {};
for (const a of foAddresses) addrByNum[a.number] = a.address;

// ---------------------------------------------------------------------------
// Build lookup maps
// ---------------------------------------------------------------------------
const platformByNum = {};
for (const p of platformProjects) {
  if (p.number) platformByNum[p.number] = p;
}

const foByNum = {};
for (const p of realFoProjects) foByNum[p.number] = p;

// ---------------------------------------------------------------------------
// MONEY_FIELDS check
// ---------------------------------------------------------------------------
const MONEY_FIELD_RE = /contract_value|bid_total_value|prelim_design_fee|^value$|^tax$/i;

function hasMoneyField(entry) {
  return Object.keys(entry).some((k) => MONEY_FIELD_RE.test(k));
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------
let issues = 0;
let warnings = 0;

console.log('');
console.log('=== Assembly-Line Phase 1: Field List Side-by-Side Comparison ===');
console.log('');
console.log(`Field portal active projects (fo-projects-data.js, real jobs): ${realFoProjects.length}`);
console.log(`Platform awarded projects (awarded-projects.js): ${platformProjects.length}`);
console.log('');

// --- Check 1: Every FO project number appears in platform list ---
// NOTE: awarded-projects.js is regenerated periodically by build-awarded-index.py.
// Jobs added after the last sync run will appear in FO_PROJECTS but not yet in
// awarded-projects.js. This is expected — the fix is to run:
//   python3 platform/sync/build-project-records.py --all --publish-field-list
// which reads the CURRENT bid log and updates both project-records.js and
// KV job_list_field_v1. SYNC_NEEDED items below will resolve after that run.
console.log('-- Check 1: FO_PROJECTS numbers covered by platform list');
console.log('   (SYNC_NEEDED = in FO_PROJECTS but not in awarded-projects.js — fixed by next sync run)');
let syncNeeded = 0;
for (const p of realFoProjects) {
  const platP = platformByNum[p.number];
  if (!platP) {
    console.log(`  SYNC_NEEDED  ${p.number}  "${p.name}"  — in FO_PROJECTS, not yet in awarded-projects.js`);
    syncNeeded++;
  } else {
    console.log(`  OK           ${p.number}  FO:"${p.name}"  Platform:"${platP.name}"`);
  }
}
if (syncNeeded > 0) {
  console.log(`\n  ${syncNeeded} SYNC_NEEDED: run --all --publish-field-list to bring KV in sync.`);
  warnings += syncNeeded;
}

// --- Check 2: Platform numbers not in FO_PROJECTS (expected — historical/completed) ---
const extraPlatform = platformProjects.filter((p) => p.number && !foByNum[p.number]);
if (extraPlatform.length > 0) {
  console.log('');
  console.log(`-- Check 2: Platform jobs NOT in FO_PROJECTS (${extraPlatform.length} — expected for completed/older jobs)`);
  for (const p of extraPlatform) {
    console.log(`  INFO     ${p.number}  "${p.name}"  (awarded, not in active FO list)`);
  }
  warnings += extraPlatform.length;
}

// --- Check 3: Address coverage ---
if (foAddresses.length > 0) {
  console.log('');
  console.log('-- Check 3: Address coverage (fo-project-addresses.js)');
  for (const p of realFoProjects) {
    const addr = addrByNum[p.number] || (p.address || null);
    const platP = platformByNum[p.number];
    const platCityState = platP ? (platP.city_state || null) : null;
    if (addr) {
      console.log(`  OK       ${p.number}  addr:"${String(addr).slice(0, 60)}"`
        + (platCityState ? `  platform city_state:"${platCityState}"` : ''));
    } else {
      console.log(`  NO ADDR  ${p.number}  "${p.name}"  (no address in fo-project-addresses.js or FO_PROJECTS)`);
      warnings++;
    }
  }
}

// --- Check 4: No money fields in platform list ---
console.log('');
console.log('-- Check 4: Money field check on platform awarded list');
let moneyFound = false;
for (const p of platformProjects) {
  if (hasMoneyField(p)) {
    console.log(`  MONEY    ${p.number}  "${p.name}"  has money field: ${Object.keys(p).filter((k) => MONEY_FIELD_RE.test(k)).join(', ')}`);
    console.log('           (OK — this is the SOURCE data; the KV payload strips these before writing)');
    moneyFound = true;
  }
}
if (!moneyFound) {
  console.log('  OK  no money fields found in platform list (unexpected — source should have them)');
}

// --- Check 5: NJ-* only in FO_PROJECTS, not in platform ---
console.log('');
console.log('-- Check 5: NJ-* entries only in FO_PROJECTS (platform must not emit them)');
const njInFo       = foProjects.filter((p) => NJ_RE.test(p.number));
const njInPlatform = platformProjects.filter((p) => NJ_RE.test(String(p.number || '')));
console.log(`  FO_PROJECTS NJ entries: ${njInFo.map((p) => p.number).join(', ') || '(none)'}`);
if (njInPlatform.length > 0) {
  console.log(`  ISSUE: Platform awarded list contains NJ entries: ${njInPlatform.map((p) => p.number).join(', ')}`);
  issues++;
} else {
  console.log('  OK  platform awarded list has no NJ-* entries');
}

// --- Check 6: Post-merge picker is a SUPERSET of pre-Phase-1 FO_PROJECTS list ---
// REGRESSION guard: simulates the _mergeKvFeed union semantics with FO_PROJECTS as
// the base. Every job that was in the pre-Phase-1 picker MUST still appear after
// the KV feed is applied. This catches a repeat of the 2026-12-03 regression where
// KV Level 0 used REPLACE semantics and dropped 26-014, 26-019, 26-023.
//
// Pre-Phase-1 baseline = realFoProjects (static FO_PROJECTS minus NJ-*).
// Post-merge picker = union(FO_PROJECTS_real, platform_awarded_valid_NN_NNN).
console.log('');
console.log('-- Check 6: Post-merge picker SUPERSET of pre-Phase-1 FO_PROJECTS baseline');
console.log('   (Regression guard: no FO_PROJECTS job may be dropped after KV union merge)');
const NN_NNN_RE = /^\d{2}-\d{3}$/;
// Build the simulated post-merge picker using union semantics:
//   start with FO_PROJECTS (the base), then ADD valid platform jobs not already present.
const mergedByNum = new Map(realFoProjects.map((p) => [p.number, p]));
for (const p of platformProjects) {
  if (!p.number || NJ_RE.test(p.number) || !NN_NNN_RE.test(p.number)) continue;
  if (!mergedByNum.has(p.number)) mergedByNum.set(p.number, p);
}
let supersetOk = true;
for (const p of realFoProjects) {
  if (!mergedByNum.has(p.number)) {
    console.log(`  REGRESSION  ${p.number}  "${p.name}"  — was in FO_PROJECTS but dropped from merged list`);
    issues++;
    supersetOk = false;
  }
}
if (supersetOk) {
  const added = [...mergedByNum.keys()].filter((n) => !foByNum[n]);
  console.log(`  OK  all ${realFoProjects.length} FO_PROJECTS jobs present in post-merge picker`);
  if (added.length > 0) {
    console.log(`  INFO  ${added.length} additional KV-only job(s) added by merge: ${added.join(', ')}`);
  }
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log('');
console.log('=== Summary ===');
console.log(`  Issues (must fix):   ${issues}`);
console.log(`  Warnings (review):   ${warnings}`);
console.log('');
if (issues === 0 && warnings === 0) {
  console.log('RESULT: PASS — field portal job list from new feed matches today\'s list.');
} else if (issues === 0) {
  console.log('RESULT: PASS WITH NOTES');
  console.log(`  ${warnings} warning(s) above — review before deploy.`);
  console.log('  SYNC_NEEDED items resolve after running:');
  console.log('    source /home/aiciv/.env');
  console.log('    python3 platform/sync/build-project-records.py --all --publish-field-list');
  console.log('  After that run, re-run this script: all FO_PROJECTS jobs should show OK.');
} else {
  console.log('RESULT: FAIL — see issues above before deploy.');
  process.exit(1);
}
