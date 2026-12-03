/**
 * job-list.test.mjs — Unit tests for /api/job-list endpoint
 *
 * Tests:
 *   1. Auth gate: returns 403 when no session
 *   2. Auth gate: returns 403 for wrong area (financials_global role-only)
 *   3. Money fields are stripped from KV data (belt-and-suspenders)
 *   4. Valid field_ops session: returns job list
 *   5. KV empty: returns {ok:true, jobs:[], source:'empty'} with helpful note
 *   6. KV malformed: returns empty gracefully
 *
 * Run from: /home/aiciv/pf-worktrees/assembly-p1/platform/functions/api/
 *   node --experimental-vm-modules job-list.test.mjs
 *
 * Note: this test does NOT import the endpoint directly (CF Workers module
 * format is not Node-runnable). Instead it re-tests the pure logic inline,
 * using the same function signatures as the endpoint.
 */

import assert from 'node:assert/strict';

// ---------------------------------------------------------------------------
// Re-implement the endpoint pure logic for testability
// ---------------------------------------------------------------------------

const MONEY_FIELD_RE = /contract_value|bid_total_value|prelim_design_fee|value\b|tax\b/i;

function stripMoneyFields(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  const out = {};
  for (const [k, v] of Object.entries(entry)) {
    if (MONEY_FIELD_RE.test(k)) continue;
    out[k] = v;
  }
  return out;
}

// Mimic requireArea — allow field_ops area (admin, partner, business_dev, field_ops)
function requireArea(session, area) {
  const AREA_ROLES = {
    field_ops: ['admin', 'partner', 'business_dev', 'field_ops'],
  };
  const allowed = AREA_ROLES[area] || [];
  if (!session || !allowed.includes(session.role)) {
    return { status: 403, body: { status: 'forbidden' } };
  }
  return null;
}

// Mimic endpoint GET handler
async function handleGet({ session, kvData }) {
  const denied = requireArea(session, 'field_ops');
  if (denied) return denied;

  let jobs = kvData;
  if (!jobs || !Array.isArray(jobs) || jobs.length === 0) {
    return {
      status: 200,
      body: {
        ok:     true,
        jobs:   [],
        source: 'empty',
        note:   'KV job_list_field_v1 is empty or not yet populated.',
      },
    };
  }

  jobs = jobs.map(stripMoneyFields);
  return { status: 200, body: { ok: true, jobs, count: jobs.length, source: 'kv' } };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.log(`  FAIL  ${name}`);
    console.log(`        ${err.message}`);
    failed++;
  }
}

// --- 1. Auth gate: no session -> 403 ---
await test('no session -> 403', async () => {
  const res = await handleGet({ session: null, kvData: [] });
  assert.equal(res.status, 403);
  assert.equal(res.body.status, 'forbidden');
});

// --- 2. Auth gate: wrong role -> 403 ---
await test('hr role (not in field_ops area) -> 403', async () => {
  const res = await handleGet({ session: { role: 'hr' }, kvData: [] });
  assert.equal(res.status, 403);
});

// --- 3. field_ops role -> allowed ---
await test('field_ops role -> 200', async () => {
  const res = await handleGet({
    session: { role: 'field_ops' },
    kvData:  [{ number: '26-001', name: 'Test Job', city_state: 'Columbus, OH', discipline: 'Aggregate Piers', scope: ['ap'], stage: 'awarded' }],
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.jobs.length, 1);
});

// --- 4. admin role -> allowed ---
await test('admin role -> 200', async () => {
  const res = await handleGet({
    session: { role: 'admin' },
    kvData:  [{ number: '26-001', name: 'Test Job', scope: ['ap'], stage: 'awarded' }],
  });
  assert.equal(res.status, 200);
});

// --- 5. Money fields stripped from KV data (belt-and-suspenders) ---
await test('money fields stripped from KV payload', async () => {
  const dirtyKvData = [
    {
      number:          '26-001',
      name:            'Test Job',
      city_state:      'Columbus, OH',
      discipline:      'Aggregate Piers',
      scope:           ['ap'],
      stage:           'awarded',
      // Money fields that should NEVER appear in KV but are stripped defensively:
      contract_value:  150000,
      bid_total_value: 148000,
      value:           148000,
      prelim_design_fee: 500,
    },
  ];
  const res = await handleGet({ session: { role: 'admin' }, kvData: dirtyKvData });
  assert.equal(res.status, 200);
  const job = res.body.jobs[0];
  assert.ok(!Object.prototype.hasOwnProperty.call(job, 'contract_value'),
    'contract_value must be stripped');
  assert.ok(!Object.prototype.hasOwnProperty.call(job, 'bid_total_value'),
    'bid_total_value must be stripped');
  assert.ok(!Object.prototype.hasOwnProperty.call(job, 'value'),
    'value must be stripped');
  assert.ok(!Object.prototype.hasOwnProperty.call(job, 'prelim_design_fee'),
    'prelim_design_fee must be stripped');
  // Non-money fields preserved:
  assert.equal(job.number, '26-001');
  assert.equal(job.name, 'Test Job');
  assert.equal(job.city_state, 'Columbus, OH');
});

// --- 6. KV empty -> source:'empty' with note ---
await test('KV empty -> ok:true, jobs:[], source:empty', async () => {
  const res = await handleGet({ session: { role: 'admin' }, kvData: null });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.jobs, []);
  assert.equal(res.body.source, 'empty');
  assert.ok(typeof res.body.note === 'string' && res.body.note.length > 0,
    'Should include a note explaining how to populate KV');
});

// --- 7. KV malformed (empty array) -> source:'empty' ---
await test('KV empty array -> source:empty', async () => {
  const res = await handleGet({ session: { role: 'admin' }, kvData: [] });
  assert.equal(res.body.source, 'empty');
  assert.deepEqual(res.body.jobs, []);
});

// --- 8. Response has count field ---
await test('response includes count matching jobs length', async () => {
  const kvData = [
    { number: '26-001', name: 'Job 1', scope: ['ap'], stage: 'awarded' },
    { number: '26-002', name: 'Job 2', scope: ['ap'], stage: 'awarded' },
  ];
  const res = await handleGet({ session: { role: 'partner' }, kvData });
  assert.equal(res.body.count, 2);
  assert.equal(res.body.jobs.length, 2);
});

// --- 9. stripMoneyFields: preserves non-money fields ---
await test('stripMoneyFields: preserves number, name, city_state, discipline, scope, stage', () => {
  const entry = {
    number: '26-001', name: 'Test', city_state: 'Kokomo, IN',
    discipline: 'Aggregate Piers', scope: ['ap'], stage: 'awarded',
    contract_value: 99999, value: 99999,
  };
  const out = stripMoneyFields(entry);
  assert.equal(out.number, '26-001');
  assert.equal(out.name, 'Test');
  assert.equal(out.city_state, 'Kokomo, IN');
  assert.deepEqual(out.scope, ['ap']);
  assert.ok(!Object.prototype.hasOwnProperty.call(out, 'contract_value'));
  assert.ok(!Object.prototype.hasOwnProperty.call(out, 'value'));
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log('');
console.log('job-list endpoint tests');
console.log(`  ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
