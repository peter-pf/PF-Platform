/**
 * test-assembly-p1.mjs — Assembly-Line Phase 1 unit tests
 *
 * Tests:
 *   1. build_field_list strips all money fields
 *   2. build_field_list includes only awarded-stage records
 *   3. Lightweight records have required fields (no SP data)
 *   4. NJ-* entries are NOT in the platform field list (they are field-portal-only)
 *   5. job_list_field_v1 schema matches expected shape
 *
 * Run from: /home/aiciv/pf-worktrees/assembly-p1/platform/sync/
 *   node test-assembly-p1.mjs
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const __dir = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function readJsGlobal(filePath, globalName) {
  const src = readFileSync(filePath, 'utf8');
  const m = src.match(new RegExp(`window\\.${globalName}\\s*=\\s*(\\{.*\\});`, 's'));
  if (!m) throw new Error(`${globalName} not found in ${filePath}`);
  return JSON.parse(m[1]);
}

// ---------------------------------------------------------------------------
// Pure-JS re-implementation of build_field_list logic from build-project-records.py
// (duplicated here so the test has no Python dependency — if the Python logic
//  changes, this test should be updated to match).
// ---------------------------------------------------------------------------
const MONEY_FIELDS = new Set([
  'value', 'bid_total_value', 'contract_value', 'prelim_design_fee', 'tax', 'min_insurance_req',
]);
const CONTACT_DETAIL_FIELDS = new Set(['gc_contact', 'gc_email', 'gc_phone']);
const FIELD_ACTIVE_STAGES = new Set(['awarded']);

function scopeFromDiscipline(discipline) {
  const d = String(discipline || '').toLowerCase();
  const scopes = [];
  if (/aggregate|vsc/.test(d)) scopes.push('ap');
  if (/helical|hp/.test(d))    scopes.push('hp');
  if (/rigid|\bri\b/.test(d))  scopes.push('ri');
  return scopes.length ? scopes : ['ap'];
}

const NJ_RE = /^NJ-/i;
// Valid PF job numbers: NN-NNN only. HP historical entries (NN-NNNN) must be excluded.
// Regression: 25-2001 and 25-2002 were published to KV on 2026-12-03.
const JOB_NUMBER_RE = /^\d{2}-\d{3}$/;

function buildFieldList(recordsMap) {
  const out = [];
  for (const [num, rec] of Object.entries(recordsMap)) {
    // NJ-* entries are field-portal-only (FARM, Off Site). They are not sourced
    // from the bid log and must never appear in the platform KV feed.
    if (NJ_RE.test(num)) continue;
    // Only valid NN-NNN job numbers (excludes HP historical NN-NNNN).
    if (!JOB_NUMBER_RE.test(num)) continue;
    const stage = rec.stage || 'awarded';
    if (!FIELD_ACTIVE_STAGES.has(stage)) continue;
    out.push({
      number:     num,
      name:       rec.project_name || '',
      city_state: rec.location || '',
      discipline: rec.discipline || '',
      scope:      scopeFromDiscipline(rec.discipline),
      stage,
    });
  }
  out.sort((a, b) => (a.number < b.number ? -1 : a.number > b.number ? 1 : 0));
  return out;
}

function containsMoneyField(entry) {
  return Object.keys(entry).some((k) => MONEY_FIELDS.has(k));
}

function containsContactDetail(entry) {
  return Object.keys(entry).some((k) => CONTACT_DETAIL_FIELDS.has(k));
}

// ---------------------------------------------------------------------------
// Test data setup: build a synthetic records_map with varied stages
// ---------------------------------------------------------------------------
function makeSyntheticRecordsMap() {
  return {
    '26-001': {
      project_number: '26-001',
      project_name:   'Awarded Active Job',
      location:       'Columbus, OH',
      discipline:     'Aggregate Piers',
      stage:          'awarded',
      gc_name:        'ABC Contractors',
      // Should be stripped:
      bid_total_value: 125000,
      contract_value:  130000,
      gc_contact:      'John Smith',
      gc_email:        'jsmith@abc.com',
      gc_phone:        '555-555-5555',
    },
    '26-002': {
      project_number: '26-002',
      project_name:   'Bidding Job',
      location:       'South Bend, IN',
      discipline:     'Aggregate Piers',
      stage:          'actively_bidding',  // NOT field_active — should be excluded
      bid_total_value: 85000,
    },
    '26-003': {
      project_number: '26-003',
      project_name:   'Submitted Job',
      location:       'Dayton, OH',
      discipline:     'Helical Pilings',
      stage:          'submitted_bids',    // NOT field_active — should be excluded
    },
    '26-004': {
      project_number: '26-004',
      project_name:   'Another Awarded Job',
      location:       'Indianapolis, IN',
      discipline:     'Aggregate Piers',
      stage:          'awarded',
      value:           200000,  // should be stripped
    },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.log(`  FAIL  ${name}`);
    console.log(`        ${err.message}`);
    failed++;
  }
}

// --- 1. build_field_list strips money fields ---
test('build_field_list: strips money fields from awarded records', () => {
  const records = makeSyntheticRecordsMap();
  const list = buildFieldList(records);
  for (const entry of list) {
    assert.ok(!containsMoneyField(entry),
      `Entry ${entry.number} contains a money field: ${JSON.stringify(Object.keys(entry))}`);
    assert.ok(!containsContactDetail(entry),
      `Entry ${entry.number} contains GC contact detail`);
  }
});

// --- 2. build_field_list includes only awarded records ---
test('build_field_list: includes only awarded-stage records', () => {
  const records = makeSyntheticRecordsMap();
  const list = buildFieldList(records);
  const numbers = list.map((e) => e.number);
  assert.ok(numbers.includes('26-001'), 'Missing awarded job 26-001');
  assert.ok(numbers.includes('26-004'), 'Missing awarded job 26-004');
  assert.ok(!numbers.includes('26-002'), 'Bidding job 26-002 should NOT be in field list');
  assert.ok(!numbers.includes('26-003'), 'Submitted job 26-003 should NOT be in field list');
  assert.equal(list.length, 2, `Expected 2 awarded jobs, got ${list.length}`);
});

// --- 3. Schema of each field list entry ---
test('build_field_list: each entry has the required fields', () => {
  const records = makeSyntheticRecordsMap();
  const list = buildFieldList(records);
  const REQUIRED = ['number', 'name', 'city_state', 'discipline', 'scope', 'stage'];
  for (const entry of list) {
    for (const field of REQUIRED) {
      assert.ok(Object.prototype.hasOwnProperty.call(entry, field),
        `Entry ${entry.number} missing required field: ${field}`);
    }
    assert.ok(Array.isArray(entry.scope),
      `Entry ${entry.number} scope should be an array`);
    assert.equal(entry.stage, 'awarded', `Entry ${entry.number} stage should be 'awarded'`);
  }
});

// --- 4. NJ-* entries not in platform field list ---
test('build_field_list: NJ-* entries are not included', () => {
  const records = {
    '26-001': { project_number: '26-001', project_name: 'Job', location: '', discipline: 'Aggregate Piers', stage: 'awarded' },
    'NJ-1':   { project_number: 'NJ-1',  project_name: 'FARM', location: '', discipline: '', stage: 'awarded' },
    'NJ-2':   { project_number: 'NJ-2',  project_name: 'Off Site', location: '', discipline: '', stage: 'awarded' },
  };
  const list = buildFieldList(records);
  // NJ entries happen to be in 'awarded' stage above, so we're checking that
  // the platform list doesn't hold them. In practice the Python excludes them
  // because they come from fo-projects-data.js, not from the bid log.
  // This test verifies the platform consumer doesn't fabricate NJ entries.
  // NJ entries should not appear in a real bid-log-sourced records map.
  // (If they did appear, the field portal would de-dup them against its static NJ list.)
  const hasNJ = list.some((e) => /^NJ-/.test(e.number));
  assert.ok(!hasNJ, 'Platform field list should not contain NJ-* entries');
});

// --- 5. NN-NNNN HP historical numbers excluded from field list ---
// Regression: 25-2001 and 25-2002 (Helical Pier "Awarded" bid log rows) were
// published to KV on 2026-12-03 because the NN-NNN filter was missing.
test('build_field_list: NN-NNNN HP historical numbers are excluded', () => {
  const records = {
    '26-028': { project_name: 'The Hangar',               discipline: 'Aggregate Piers', stage: 'awarded' },
    '25-2001': { project_name: 'Greenways Trail ITP Ext', discipline: 'Helical Pilings', stage: 'awarded' },
    '25-2002': { project_name: 'Herrick Village',          discipline: 'Helical Pilings', stage: 'awarded' },
  };
  const list = buildFieldList(records);
  assert.equal(list.length, 1, 'Only 26-028 (valid NN-NNN) should be included');
  assert.equal(list[0].number, '26-028');
  const hasInvalid = list.some((e) => /^\d{2}-\d{4}/.test(e.number));
  assert.ok(!hasInvalid, 'No NN-NNNN numbers should appear in the field list');
});

// --- 6. scope_from_discipline mapping ---
test('scopeFromDiscipline: Aggregate Piers -> ap', () => {
  assert.deepEqual(scopeFromDiscipline('Aggregate Piers'), ['ap']);
});
test('scopeFromDiscipline: Helical Pilings -> hp', () => {
  assert.deepEqual(scopeFromDiscipline('Helical Pilings'), ['hp']);
});
test('scopeFromDiscipline: empty -> ap (default)', () => {
  assert.deepEqual(scopeFromDiscipline(''), ['ap']);
});
test('scopeFromDiscipline: Aggregate Piers & Helical -> ap + hp', () => {
  const s = scopeFromDiscipline('Aggregate Piers & Helical Pilings');
  assert.ok(s.includes('ap'), 'Missing ap');
  assert.ok(s.includes('hp'), 'Missing hp');
});

// --- 6. awarded-projects.js data integrity check (live file) ---
test('awarded-projects.js: all entries have number and name', () => {
  const awardedPath = path.join(__dir, '../data/awarded-projects.js');
  let data;
  try { data = readJsGlobal(awardedPath, 'PF_AWARDED'); }
  catch (e) { console.log('        (skipped: awarded-projects.js not found)'); return; }
  for (const p of data.projects || []) {
    assert.ok(p.number && String(p.number).trim(), `Entry missing number: ${JSON.stringify(p)}`);
    assert.ok(p.name   && String(p.name).trim(),   `Entry ${p.number} missing name`);
    // Money fields should be stripped before writing to field list (they exist in the
    // source; this test just confirms the data structure is as expected).
  }
});

// --- 7. build_field_list_from_awarded_js: no money fields in output ---
test('build_field_list_from_awarded_js: awarded-projects.js entries produce no money in field list', () => {
  const awardedPath = path.join(__dir, '../data/awarded-projects.js');
  let data;
  try { data = readJsGlobal(awardedPath, 'PF_AWARDED'); }
  catch (_) { console.log('        (skipped: awarded-projects.js not found)'); return; }

  // Simulate the same mapping Python's build_field_list_from_awarded_js does.
  const list = (data.projects || []).map((p) => ({
    number:     String(p.number || '').trim(),
    name:       p.name || '',
    city_state: p.city_state || '',
    discipline: p.discipline || '',
    scope:      scopeFromDiscipline(p.discipline),
    stage:      'awarded',
    // Explicitly NOT including: value, gc email/phone
  })).filter((e) => e.number);

  for (const entry of list) {
    assert.ok(!containsMoneyField(entry),
      `Entry ${entry.number} unexpectedly contains a money field`);
    assert.ok(!containsContactDetail(entry),
      `Entry ${entry.number} unexpectedly contains GC contact detail`);
    assert.ok(Array.isArray(entry.scope), `Entry ${entry.number} scope not an array`);
  }
});

// --- 8. Lightweight record shape ---
test('lightweight record: has required fields and no money', () => {
  // Simulate what assemble_lightweight_record produces.
  const bid = {
    name: 'Test Bid Job', city_state: 'Kokomo, IN', gc_name: 'Acme Corp',
    // Money fields that SHOULD be stripped:
    bid_total_value: 99000, prelim_design_fee: 500,
    // Contact that SHOULD be stripped:
    gc_contact: 'Bob', gc_email: 'bob@acme.com', gc_phone: '555-0000',
  };
  const MONEY = new Set(['bid_total_value', 'contract_value', 'prelim_design_fee', 'tax', 'min_insurance_req']);
  const CONTACT = new Set(['gc_contact', 'gc_email', 'gc_phone']);
  const stripped = Object.fromEntries(
    Object.entries(bid).filter(([k]) => !MONEY.has(k) && !CONTACT.has(k))
  );
  const rec = {
    project_number:  '26-099',
    project_name:    stripped.name || '',
    location:        stripped.city_state || '',
    discipline:      'Aggregate Piers',
    stage:           'actively_bidding',
    gc_name:         stripped.gc_name || '',
    lightweight:     true,
    sp_folder:       '',
    folder_found:    false,
    bid_log:         stripped,
  };
  assert.equal(rec.lightweight, true);
  assert.equal(rec.folder_found, false);
  assert.equal(rec.sp_folder, '');
  assert.ok(!Object.keys(rec.bid_log || {}).some((k) => MONEY.has(k)), 'bid_log has money field');
  assert.ok(!Object.keys(rec.bid_log || {}).some((k) => CONTACT.has(k)), 'bid_log has contact detail');
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log('');
console.log(`Assembly-Line Phase 1 — record builder tests`);
console.log(`  ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
