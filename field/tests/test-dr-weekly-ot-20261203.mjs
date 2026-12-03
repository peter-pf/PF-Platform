#!/usr/bin/env node
// Weekly OT algorithm tests (2026-12-03)
//
// Tests are numbered to match the examples in Brad's 2026-12-03 decision:
//
//  Brad example 1 — daily onsite OT:
//    "onsite 7am to 5pm = 10h = 8 straight + 2 OT"
//
//  Brad example 2 — drive is straight time, doesn't count toward daily 8:
//    "drive 7 to 11 (4h), then onsite 11 to 5 (6h) = 10h straight, 0 OT"
//
//  Brad example 3 — weekly-40 OT from drive:
//    "40h reached by noon Friday (all days 8h onsite or less), then a 2h drive home = 2h OT"
//
//  Brad example 4 — no-double-count:
//    Daily OT hours excluded from the weekly 40h accumulator.
//
//  Additional cases:
//    5. Drive crosses the weekly-40 threshold mid-day
//    6. Mixed: some daily OT days + some clean days + drive pushes over 40
//    7. Zero hours (no work) → all zeros
//    8. Exactly 40h straight → no OT
//    9. weekBounds: Sunday input returns self as start
//   10. weekBounds: Wednesday input returns prior Sunday as start, next Saturday as end
//   11. weekBounds: Saturday input returns previous Sunday, same day as end
//   12. weekBounds: invalid date returns null
//   13. Weekly endpoint: salaried employee excluded from output
//   14. Weekly endpoint: hourly employee included in output
//   15. Weekly endpoint: missing/no KV entry defaults to hourly
//   16. Weekly endpoint: 403 for field_ops role
//   17. Weekly endpoint: 403 for unauthenticated session
//   18. Weekly endpoint: weeks sorted chronologically
//
// Run:  node field/tests/test-dr-weekly-ot-20261203.mjs

import { strict as assert } from 'assert';
import { fileURLToPath } from 'url';

const __dir = new URL('../functions/lib/', import.meta.url).pathname;

// ---------------------------------------------------------------------------
// Import pure OT lib
// ---------------------------------------------------------------------------
const otUrl = new URL('../functions/lib/drive-time-ot.js', import.meta.url);
const { weekBounds, computeWeeklyOt } = await import(otUrl.href);

// ---------------------------------------------------------------------------
// Import weekly endpoint
// ---------------------------------------------------------------------------
const weeklyUrl = new URL('../functions/api/drive-time-weekly.js', import.meta.url);
const { onRequestPost: weeklyPost } = await import(weeklyUrl.href);

// ---------------------------------------------------------------------------
// Mock KV store
// ---------------------------------------------------------------------------
function makeKV(initial = {}) {
  const store = { ...initial };
  return {
    async get(k) { return store[k] !== undefined ? store[k] : null; },
    async put(k, v) { store[k] = v; },
    _store: store,
  };
}

// Make a minimal CF context for the weekly endpoint
function makeCtx({ role, kvStore = {}, body = {} }) {
  const kv      = makeKV(kvStore);
  const session = role ? { uid: 'u1', name: 'Test User', role } : null;
  return {
    request: { text: async () => JSON.stringify(body) },
    env:     { PF_SCHEDULE: kv, GOOGLE_MAPS_API_KEY: 'TEST' },
    data:    { session },
    _kv:     kv,
  };
}

// ---------------------------------------------------------------------------
// Sequential test runner (global.fetch safety)
// ---------------------------------------------------------------------------
let passed = 0, failed = 0;
let _chain = Promise.resolve();

function test(name, fn) {
  _chain = _chain.then(async () => {
    try {
      await fn();
      console.log('  PASS', name);
      passed++;
    } catch (e) {
      console.error('  FAIL', name, '\n      ', (e && e.message) || e);
      failed++;
    }
  });
}

// Helper: round to 2 dp for comparison
const r2 = (n) => Math.round(n * 100) / 100;

// ---------------------------------------------------------------------------
// Brad example 1 — daily onsite OT
// "onsite 7am to 5pm = 10h = 8 straight + 2 OT"
// ---------------------------------------------------------------------------
console.log('\n--- Brad example 1: daily onsite OT ---');

test('10h onsite → 8h straight + 2h daily OT, no weekly OT', () => {
  const result = computeWeeklyOt([{ onsiteHours: 10, driveHours: 0 }]);
  assert.equal(result.onsiteStraight, 8,  'onsiteStraight should be 8');
  assert.equal(result.onsiteDailyOt,  2,  'onsiteDailyOt should be 2');
  assert.equal(result.driveStraight,  0,  'driveStraight should be 0');
  assert.equal(result.weeklyFortyOt,  0,  'weeklyFortyOt should be 0');
  assert.equal(result.totalOt,        2,  'totalOt should be 2');
  assert.equal(result.totalHours,    10,  'totalHours should be 10');
});

test('8h onsite → all straight, 0 OT', () => {
  const result = computeWeeklyOt([{ onsiteHours: 8, driveHours: 0 }]);
  assert.equal(result.onsiteStraight, 8);
  assert.equal(result.onsiteDailyOt, 0);
  assert.equal(result.weeklyFortyOt, 0);
  assert.equal(result.totalOt, 0);
});

// ---------------------------------------------------------------------------
// Brad example 2 — drive is straight time, doesn't count toward daily 8
// "drive 7 to 11 (4h), then onsite 11 to 5 (6h) = 10h straight, 0 OT"
// ---------------------------------------------------------------------------
console.log('\n--- Brad example 2: drive is straight time ---');

test('4h drive + 6h onsite = 10h straight, 0 OT', () => {
  // onsite processed first (rule 5: onsite before drive when order unknown)
  const result = computeWeeklyOt([{ onsiteHours: 6, driveHours: 4 }]);
  assert.equal(result.onsiteStraight, 6,  'onsiteStraight should be 6');
  assert.equal(result.onsiteDailyOt,  0,  'daily OT should be 0 (onsite < 8)');
  assert.equal(result.driveStraight,  4,  'driveStraight should be 4');
  assert.equal(result.weeklyFortyOt,  0,  'no weekly threshold crossed');
  assert.equal(result.totalStraight, 10,  'totalStraight should be 10');
  assert.equal(result.totalOt,        0,  'totalOt should be 0');
  assert.equal(result.totalHours,    10,  'totalHours should be 10');
});

test('daily drive does NOT trigger daily 8h OT rule', () => {
  // 4h drive alone — not onsite, so daily-8 rule doesn't apply
  const result = computeWeeklyOt([{ onsiteHours: 0, driveHours: 4 }]);
  assert.equal(result.onsiteDailyOt, 0, 'drive hours should not create daily OT');
  assert.equal(result.driveStraight, 4);
  assert.equal(result.totalOt,       0);
});

// ---------------------------------------------------------------------------
// Brad example 3 — weekly-40 OT from drive
// "40h reached by noon Friday (all days 8h onsite or less), then a 2h drive home = 2h OT"
// ---------------------------------------------------------------------------
console.log('\n--- Brad example 3: weekly-40 from drive ---');

test('5 × 8h onsite + 2h drive on day 5 = 2h weekly-40 OT', () => {
  const days = [
    { onsiteHours: 8, driveHours: 0 },  // Mon
    { onsiteHours: 8, driveHours: 0 },  // Tue
    { onsiteHours: 8, driveHours: 0 },  // Wed
    { onsiteHours: 8, driveHours: 0 },  // Thu
    { onsiteHours: 8, driveHours: 2 },  // Fri — 8h fills to 40, 2h drive = OT
  ];
  const result = computeWeeklyOt(days);
  assert.equal(result.onsiteStraight, 40, 'onsiteStraight should be 40');
  assert.equal(result.onsiteDailyOt,   0, 'no daily OT (all days ≤ 8h onsite)');
  assert.equal(result.driveStraight,   0, 'drive is entirely over threshold');
  assert.equal(result.weeklyFortyOt,   2, 'weeklyFortyOt should be 2');
  assert.equal(result.totalOt,         2);
  assert.equal(result.totalHours,     42);
});

test('drive that partially crosses 40h threshold', () => {
  // 39h straight accumulated, then 3h drive: 1h straight + 2h weekly OT
  const days = [
    { onsiteHours: 8, driveHours: 0 },
    { onsiteHours: 8, driveHours: 0 },
    { onsiteHours: 8, driveHours: 0 },
    { onsiteHours: 8, driveHours: 0 },
    { onsiteHours: 7, driveHours: 3 },  // 7h onsite = 39h total, then 3h drive
  ];
  const result = computeWeeklyOt(days);
  assert.equal(result.onsiteStraight, 39, 'should be 39h onsite straight');
  assert.equal(result.onsiteDailyOt,   0, 'no daily OT');
  assert.equal(result.driveStraight,   1, '1h of drive before hitting 40');
  assert.equal(result.weeklyFortyOt,   2, '2h of drive after 40h threshold');
  assert.equal(result.totalHours,     42);
});

// ---------------------------------------------------------------------------
// Brad example 4 — no double-count
// Daily OT hours don't count toward weekly 40h accumulator.
// ---------------------------------------------------------------------------
console.log('\n--- Brad example 4: no double-count ---');

test('5 × 10h onsite + 2h drive on day 5 = 10h daily OT + 2h weekly OT', () => {
  // Each day: 10h onsite = 8 straight + 2 daily OT.
  // Weekly accumulator sees 8h per day (the 2h daily OT is excluded).
  // After 5 days: accumulator = 40h. Then 2h drive → 2h weeklyFortyOt.
  const days = [
    { onsiteHours: 10, driveHours: 0 },
    { onsiteHours: 10, driveHours: 0 },
    { onsiteHours: 10, driveHours: 0 },
    { onsiteHours: 10, driveHours: 0 },
    { onsiteHours: 10, driveHours: 2 },
  ];
  const result = computeWeeklyOt(days);
  assert.equal(result.onsiteStraight, 40, 'onsiteStraight should be 40');
  assert.equal(result.onsiteDailyOt,  10, 'onsiteDailyOt should be 10 (5 days × 2h)');
  assert.equal(result.driveStraight,   0, 'drive after threshold = all OT');
  assert.equal(result.weeklyFortyOt,   2, 'weeklyFortyOt should be 2');
  assert.equal(result.totalOt,        12, 'totalOt should be 12 (10 daily + 2 weekly)');
  assert.equal(result.totalHours,     52, 'totalHours = 40 straight + 12 OT');
});

test('no double-count: 4 × 10h + 1 × 9h + 2h drive = correct split', () => {
  // Days 1-4: 10h onsite = 32 straight + 8 daily OT
  // Day 5: 9h onsite = 8 straight (weekly accum now 40) + 1 daily OT
  // Day 5: 2h drive → all 2h = weekly-40 OT
  const days = [
    { onsiteHours: 10, driveHours: 0 },
    { onsiteHours: 10, driveHours: 0 },
    { onsiteHours: 10, driveHours: 0 },
    { onsiteHours: 10, driveHours: 0 },
    { onsiteHours:  9, driveHours: 2 },
  ];
  const result = computeWeeklyOt(days);
  assert.equal(result.onsiteStraight, 40);
  assert.equal(result.onsiteDailyOt,   9, '8 (4×2) + 1 = 9h daily OT');
  assert.equal(result.driveStraight,   0);
  assert.equal(result.weeklyFortyOt,   2);
});

// ---------------------------------------------------------------------------
// Additional edge cases
// ---------------------------------------------------------------------------
console.log('\n--- Additional edge cases ---');

test('zero hours → all zeros', () => {
  const result = computeWeeklyOt([{ onsiteHours: 0, driveHours: 0 }]);
  assert.equal(result.onsiteStraight, 0);
  assert.equal(result.onsiteDailyOt,  0);
  assert.equal(result.driveStraight,  0);
  assert.equal(result.weeklyFortyOt,  0);
  assert.equal(result.totalHours,     0);
});

test('empty day list → all zeros', () => {
  const result = computeWeeklyOt([]);
  assert.equal(result.totalHours, 0);
});

test('exactly 40h straight → no OT', () => {
  const days = Array.from({ length: 5 }, () => ({ onsiteHours: 8, driveHours: 0 }));
  const result = computeWeeklyOt(days);
  assert.equal(result.onsiteStraight, 40);
  assert.equal(result.weeklyFortyOt,  0);
  assert.equal(result.totalOt,        0);
});

test('fractional hours: 7.5h onsite + 1.5h drive', () => {
  const result = computeWeeklyOt([{ onsiteHours: 7.5, driveHours: 1.5 }]);
  assert.equal(result.onsiteStraight, 7.5);
  assert.equal(result.onsiteDailyOt,  0);
  assert.equal(result.driveStraight,  1.5);
  assert.equal(result.weeklyFortyOt,  0);
  assert.equal(result.totalHours, 9);
});

// ---------------------------------------------------------------------------
// weekBounds
// ---------------------------------------------------------------------------
console.log('\n--- weekBounds ---');

test('Sunday input → start = same day', () => {
  const wb = weekBounds('2026-11-22');  // Sunday
  assert.ok(wb, 'should return a result');
  assert.equal(wb.startDate, '2026-11-22', 'Sunday should be its own week start');
  assert.equal(wb.endDate,   '2026-11-28', 'Week should end on the following Saturday');
  assert.equal(wb.weekKey,   '2026-11-22');
});

test('Wednesday input → prior Sunday as start, next Saturday as end', () => {
  const wb = weekBounds('2026-11-25');  // Wednesday
  assert.ok(wb);
  assert.equal(wb.startDate, '2026-11-22');  // prior Sunday
  assert.equal(wb.endDate,   '2026-11-28');  // next Saturday
});

test('Saturday input → prior Sunday as start, same day as end', () => {
  const wb = weekBounds('2026-11-28');  // Saturday
  assert.ok(wb);
  assert.equal(wb.startDate, '2026-11-22');  // prior Sunday
  assert.equal(wb.endDate,   '2026-11-28');  // same Saturday
});

test('invalid date → null', () => {
  assert.equal(weekBounds('not-a-date'), null);
  assert.equal(weekBounds(''), null);
  assert.equal(weekBounds(null), null);
});

// ---------------------------------------------------------------------------
// Weekly endpoint integration tests
// ---------------------------------------------------------------------------
console.log('\n--- weekly endpoint ---');

test('returns 403 for unauthenticated session', async () => {
  const ctx  = makeCtx({ role: null, body: { reports: [] } });
  const resp = await weeklyPost(ctx);
  assert.equal(resp.status, 403);
});

test('returns 403 for field_ops role', async () => {
  const ctx  = makeCtx({ role: 'field_ops', body: { reports: [] } });
  const resp = await weeklyPost(ctx);
  assert.equal(resp.status, 403);
});

test('salaried employee excluded from OT output', async () => {
  // Set employee as salaried in KV
  const ctx = makeCtx({
    role: 'admin',
    kvStore: {
      'drive_time_beta_v1':              'all',
      'employee_home_addr:name:SalaryBoss': JSON.stringify({ address: '', hourly: false, updatedBy: 'admin', updatedAt: '' }),
    },
    body: {
      reports: [{
        date:   '2026-12-01',  // Monday
        crew:   [{ name: 'SalaryBoss', hours: 10 }],
        travel: [{ employeeName: 'SalaryBoss', totalMinutes: 120 }],
      }],
    },
  });
  const resp = await weeklyPost(ctx);
  const data = await resp.json();
  assert.equal(data.ok, true, `Expected ok:true, got ${JSON.stringify(data)}`);
  const empNames = (data.weeks[0] && data.weeks[0].employees) ? data.weeks[0].employees.map((e) => e.name) : [];
  assert.ok(!empNames.includes('SalaryBoss'), 'Salaried employee should be excluded');
});

test('hourly employee included in OT output', async () => {
  const ctx = makeCtx({
    role: 'admin',
    kvStore: {
      'drive_time_beta_v1':             'all',
      'employee_home_addr:name:HourlyEmp': JSON.stringify({ address: '1 Main', hourly: true, updatedBy: 'admin', updatedAt: '' }),
    },
    body: {
      reports: [{
        date:   '2026-12-01',
        crew:   [{ name: 'HourlyEmp', hours: 10 }],
        travel: [],
      }],
    },
  });
  const resp = await weeklyPost(ctx);
  const data = await resp.json();
  assert.equal(data.ok, true);
  const emp = data.weeks[0] && data.weeks[0].employees && data.weeks[0].employees.find((e) => e.name === 'HourlyEmp');
  assert.ok(emp, 'Hourly employee should appear in output');
  assert.equal(emp.onsiteDailyOt, 2, 'Should compute 2h daily OT for 10h onsite');
});

test('no KV entry → assumed hourly, included in output', async () => {
  // No KV entry for this employee — default is hourly
  const ctx = makeCtx({
    role: 'admin',
    kvStore: { 'drive_time_beta_v1': 'all' },
    body: {
      reports: [{
        date:   '2026-12-01',
        crew:   [{ name: 'NewEmployee', hours: 9 }],
        travel: [],
      }],
    },
  });
  const resp = await weeklyPost(ctx);
  const data = await resp.json();
  assert.equal(data.ok, true);
  const emp = data.weeks[0] && data.weeks[0].employees && data.weeks[0].employees.find((e) => e.name === 'NewEmployee');
  assert.ok(emp, 'Employee with no KV entry should default to hourly and be included');
  assert.equal(emp.onsiteDailyOt, 1, '9h onsite should yield 1h daily OT');
});

test('weeks sorted chronologically in response', async () => {
  const ctx = makeCtx({
    role: 'admin',
    kvStore: { 'drive_time_beta_v1': 'all' },
    body: {
      reports: [
        { date: '2026-12-07', crew: [{ name: 'Tim', hours: 8 }], travel: [] },  // later week
        { date: '2026-11-30', crew: [{ name: 'Tim', hours: 8 }], travel: [] },  // earlier week
      ],
    },
  });
  const resp = await weeklyPost(ctx);
  const data = await resp.json();
  assert.equal(data.ok, true);
  assert.equal(data.weeks.length, 2, 'Should have 2 weeks');
  assert.ok(data.weeks[0].weekKey < data.weeks[1].weekKey, 'Weeks should be in ascending order');
});

// ---------------------------------------------------------------------------
// Wait and summarize
// ---------------------------------------------------------------------------
await _chain;
console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
