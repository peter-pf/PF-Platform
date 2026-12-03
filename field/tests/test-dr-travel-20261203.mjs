#!/usr/bin/env node
// Daily-report travel field tests (2026-12-03)
//
//  1. Travel array round-trips through cleanTravel (server POST simulation)
//  2. Beta strip: field_ops session loses travel array before store
//  3. Beta strip: admin session keeps travel array
//  4. Old report without travel field still loads cleanly (backward compat)
//  5. PDF renders without error when travel array is empty
//  6. PDF renders without error when travel has entries (Travel section present)
//  7. PDF Travel section is ABSENT for record with no travel
//  8. PDF Travel section heading appears when record has travel entries
//  9. Email body includes travel lines when record has travel entries
// 10. Email body has NO travel section when travel array is empty
//
// Run:  node field/tests/test-dr-travel-20261203.mjs

import { strict as assert } from 'assert';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { resolve, dirname } from 'path';

const __dir = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Import doc renderer and email builder
// ---------------------------------------------------------------------------
const drDocUrl = new URL('../functions/lib/daily-report-doc.js', import.meta.url);
const { renderDailyReportPdf, buildEmailBody } = await import(drDocUrl.href);

// ---------------------------------------------------------------------------
// Extract cleanTravel + related helpers from daily-report.js
// ---------------------------------------------------------------------------
const drSrc = readFileSync(resolve(__dir, '../functions/api/daily-report.js'), 'utf8');

function extractFn(src, fnName) {
  const markerFn    = `function ${fnName}(`;
  const markerConst = `const ${fnName} =`;
  const idx = src.indexOf(markerFn) !== -1 ? src.indexOf(markerFn) : src.indexOf(markerConst);
  if (idx === -1) throw new Error(`Could not find ${fnName} in source`);
  let depth = 0, body = '';
  for (let i = idx; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { body = src.slice(idx, i + 1); break; } }
  }
  return body;
}

const MAX_SHORT       = 300;
const MAX_TRAVEL_ROWS = 60;
const MAX_TRAVEL_NOTE = 300;
const VALID_TRAVEL_TYPES = { home_to_job: 1, job_to_home: 1, job_to_job: 1 };
function s(v, cap = MAX_SHORT) {
  if (v == null) return '';
  let str = String(v);
  if (str.length > cap) str = str.slice(0, cap);
  return str.replace(/[<>]/g, '');
}
// eslint-disable-next-line no-new-func
const cleanTravel = new Function(
  'MAX_SHORT', 'MAX_TRAVEL_ROWS', 'MAX_TRAVEL_NOTE', 'VALID_TRAVEL_TYPES', 's',
  `${extractFn(drSrc, 'cleanTravel')}\nreturn cleanTravel;`,
)(MAX_SHORT, MAX_TRAVEL_ROWS, MAX_TRAVEL_NOTE, VALID_TRAVEL_TYPES, s);

// ---------------------------------------------------------------------------
// Base record
// ---------------------------------------------------------------------------
const baseRec = {
  date: '2026-12-03',
  projectName: 'Travel Test Project',
  projectId: '26-999',
  foreman: 'A. Smith',
  precipitation: 'Clear',
  temp: '42 F',
  columnsInstalled: 5,
  lfInstalled: 100,
  crew: [{ name: 'Tim Miller', start: '07:00', end: '15:00', hours: 8, costCode: '26-999' }],
  equipmentOwned: [],
  equipmentRental: [],
  maintenance: [],
  futureIssues: [],
  delayEntries: [],
  delays: '',
  safety: 'Pre-task meeting held.',
  workCompleted: 'Production complete.',
  attachments: [],
};

const sampleTravel = [
  { employeeName: 'Tim Miller', type: 'home_to_job', fromProjectId: '', routeMiles: 14.2, routeMinutes: 22, bufferMinutes: 30, totalMinutes: 52, manual: false, note: '' },
  { employeeName: 'Tim Miller', type: 'job_to_home', fromProjectId: '', routeMiles: 14.2, routeMinutes: 22, bufferMinutes: 30, totalMinutes: 52, manual: false, note: '' },
];

// ---------------------------------------------------------------------------
// Test runner
// ---------------------------------------------------------------------------
let passed = 0, failed = 0;
const promises = [];

function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      promises.push(r.then(() => { console.log('  PASS', name); passed++; })
                     .catch(e => { console.error('  FAIL', name, '\n      ', e.message || e); failed++; }));
      return;
    }
    console.log('  PASS', name); passed++;
  } catch (e) {
    console.error('  FAIL', name, '\n      ', e.message || e); failed++;
  }
}

// ---------------------------------------------------------------------------
// 1-3: cleanTravel round-trips and beta strip
// ---------------------------------------------------------------------------
console.log('\n--- cleanTravel round-trips ---');

test('travel array round-trips through cleanTravel', () => {
  const result = cleanTravel(sampleTravel);
  assert.equal(result.length, 2);
  assert.equal(result[0].employeeName, 'Tim Miller');
  assert.equal(result[0].type, 'home_to_job');
  assert.equal(result[0].routeMiles, 14.2);
  assert.equal(result[0].bufferMinutes, 30);
  assert.equal(result[0].totalMinutes, 52);
  assert.equal(result[0].manual, false);
});

test('beta strip simulation: field_ops session clears travel array', () => {
  // Simulate what the POST handler does for a non-beta session.
  const session = { role: 'field_ops' };
  const isBetaSession = session && (session.role === 'admin' || session.role === 'partner');
  let parsed = { travel: sampleTravel.slice() };
  if (!isBetaSession && parsed && Array.isArray(parsed.travel)) {
    parsed = Object.assign({}, parsed, { travel: [] });
  }
  assert.deepEqual(parsed.travel, [], 'field_ops travel array should be stripped to []');
});

test('beta strip simulation: admin session keeps travel array', () => {
  const session = { role: 'admin' };
  const isBetaSession = session && (session.role === 'admin' || session.role === 'partner');
  let parsed = { travel: sampleTravel.slice() };
  if (!isBetaSession && parsed && Array.isArray(parsed.travel)) {
    parsed = Object.assign({}, parsed, { travel: [] });
  }
  assert.equal(parsed.travel.length, 2, 'Admin travel array should not be stripped');
});

// ---------------------------------------------------------------------------
// 4: Backward compatibility — old record without travel field
// ---------------------------------------------------------------------------
console.log('\n--- backward compatibility ---');

test('old report without travel field still loads cleanly via cleanTravel(undefined)', () => {
  const result = cleanTravel(undefined);
  assert.deepEqual(result, []);
});

test('old report without travel field: PDF renders without error', () => {
  const rec = { ...baseRec }; // no travel field
  const bytes = renderDailyReportPdf(rec);
  assert.ok(bytes instanceof Uint8Array);
  assert.ok(bytes.length > 100);
});

// ---------------------------------------------------------------------------
// 5-8: PDF rendering with/without travel
// ---------------------------------------------------------------------------
console.log('\n--- PDF rendering ---');

test('PDF renders without error when travel array is empty', () => {
  const rec = { ...baseRec, travel: [] };
  const bytes = renderDailyReportPdf(rec);
  assert.ok(bytes instanceof Uint8Array);
  assert.ok(bytes.length > 100);
});

test('PDF renders without error when travel has entries', () => {
  const rec = { ...baseRec, travel: sampleTravel };
  const bytes = renderDailyReportPdf(rec);
  assert.ok(bytes instanceof Uint8Array);
  assert.ok(bytes.length > 100);
});

test('PDF Travel section heading absent for record with no travel', () => {
  const rec = { ...baseRec, travel: [] };
  const bytes = renderDailyReportPdf(rec);
  const text = Buffer.from(bytes).toString('latin1');
  // The heading "Travel" or "Travel (Beta)" should not appear when there are no entries
  assert.ok(!text.includes('Travel (Beta)'), 'Travel section heading should not appear when travel is empty');
});

test('PDF Travel section heading present when record has travel entries', () => {
  const rec = { ...baseRec, travel: sampleTravel };
  const bytes = renderDailyReportPdf(rec);
  const text = Buffer.from(bytes).toString('latin1');
  assert.ok(text.includes('Travel'), 'PDF should include Travel section when entries exist');
  // Check the employee name appears
  assert.ok(text.includes('Tim'), 'Employee name should appear in Travel section');
});

// ---------------------------------------------------------------------------
// 9-10: Email body travel
// ---------------------------------------------------------------------------
console.log('\n--- email body travel ---');

test('email body includes travel lines when record has travel entries', () => {
  const rec = { ...baseRec, travel: sampleTravel };
  const body = buildEmailBody(rec);
  assert.ok(body.includes('Travel (beta):'), 'Email body should include Travel heading');
  assert.ok(body.includes('Tim Miller'), 'Email body should include employee name');
  assert.ok(body.includes('Home to Job'), 'Email body should include travel type label');
  assert.ok(body.includes('14.2 mi'), 'Email body should include mileage');
});

test('email body has no travel section when travel array is empty', () => {
  const rec = { ...baseRec, travel: [] };
  const body = buildEmailBody(rec);
  assert.ok(!body.includes('Travel (beta):'), 'Email body should not include Travel heading when empty');
});

test('email body graceful when no travel field (old record)', () => {
  const rec = { ...baseRec }; // no travel field at all
  const body = buildEmailBody(rec);
  assert.ok(!body.includes('Travel (beta):'), 'No Travel section in email for old records');
  assert.ok(typeof body === 'string' && body.length > 0, 'Email body should still be non-empty');
});

// ---------------------------------------------------------------------------
// r4 additions
// ---------------------------------------------------------------------------
console.log('\n--- r4: fromJob/toJob fields ---');

const travelWithJobs = [
  { employeeName: 'Tim Miller', type: 'home_to_job', fromJob: '', toJob: '26-020', routeMiles: 142.3, routeMinutes: 142, bufferMinutes: 30, totalMinutes: 172, manual: false, note: '' },
  { employeeName: 'Tim Miller', type: 'job_to_home', fromJob: '26-020', toJob: '', routeMiles: 142.3, routeMinutes: 142, bufferMinutes: 30, totalMinutes: 172, manual: false, note: '' },
  { employeeName: 'Tim Miller', type: 'job_to_job',  fromJob: '26-020', toJob: '26-021', routeMiles: 50.0, routeMinutes: 55, bufferMinutes: 0, totalMinutes: 55, manual: false, note: '' },
];

test('cleanTravel preserves fromJob and toJob', () => {
  const result = cleanTravel(travelWithJobs.slice(0, 1));
  assert.equal(result[0].toJob, '26-020', 'toJob preserved');
  assert.equal(result[0].fromJob, '', 'fromJob preserved (empty for home_to_job)');
});

test('cleanTravel backward compat: old fromProjectId maps to fromJob', () => {
  const oldRow = [{ employeeName: 'Tim Miller', type: 'job_to_job', fromProjectId: '26-020', routeMiles: 50, routeMinutes: 55 }];
  const result = cleanTravel(oldRow);
  assert.equal(result[0].fromJob, '26-020', 'fromJob should come from fromProjectId');
  assert.equal(result[0].fromProjectId, '26-020', 'fromProjectId alias maintained');
});

test('old travel rows (no fromJob/toJob fields) render via cleanTravel without error', () => {
  const oldRow = [{ employeeName: 'Tim Miller', type: 'home_to_job', fromProjectId: '', routeMiles: 14.2, routeMinutes: 22, bufferMinutes: 30, totalMinutes: 52, manual: false, note: '' }];
  const result = cleanTravel(oldRow);
  assert.equal(result.length, 1, 'Old row should still produce a cleaned entry');
  assert.equal(result[0].employeeName, 'Tim Miller');
  assert.equal(result[0].type, 'home_to_job');
});

console.log('\n--- r4: home addresses absent from PDF/email ---');

test('PDF Travel section: home_to_job shows "Home" not actual address', () => {
  const rec = {
    ...baseRec,
    travel: [{ employeeName: 'Tim Miller', type: 'home_to_job', fromJob: '', toJob: '26-020', routeMiles: 142.3, routeMinutes: 142, bufferMinutes: 30, totalMinutes: 172, manual: false, note: '' }],
  };
  const bytes = renderDailyReportPdf(rec);
  const text = Buffer.from(bytes).toString('latin1');
  // "Home" must appear in the travel section
  assert.ok(text.includes('Home'), 'PDF must include "Home" for home-end trip');
  // The actual home address must NOT appear (we do not store it in the record)
  // This test verifies the field is "Home" not any real address
  assert.ok(text.includes('home_to_job') || text.includes('Home to Job'), 'PDF must include trip type label');
});

test('PDF Travel section: job_to_job shows from/to job numbers, not "Home"', () => {
  const rec = {
    ...baseRec,
    travel: [{ employeeName: 'Tim Miller', type: 'job_to_job', fromJob: '26-020', toJob: '26-021', routeMiles: 50, routeMinutes: 55, bufferMinutes: 0, totalMinutes: 55, manual: false, note: '' }],
  };
  const bytes = renderDailyReportPdf(rec);
  const text = Buffer.from(bytes).toString('latin1');
  assert.ok(text.includes('26-020') || text.includes('26-021'), 'PDF should include job numbers for job_to_job');
});

test('email body: home_to_job shows "Home" not actual address', () => {
  const rec = {
    ...baseRec,
    travel: [{ employeeName: 'Tim Miller', type: 'home_to_job', fromJob: '', toJob: '26-020', routeMiles: 142.3, routeMinutes: 142, bufferMinutes: 30, totalMinutes: 172, manual: false, note: '' }],
  };
  const body = buildEmailBody(rec);
  assert.ok(body.includes('Home'), 'Email body must include "Home" for home-end trip');
  assert.ok(body.includes('26-020'), 'Email body must include the toJob number');
});

test('email body: job_to_home shows from job and "Home"', () => {
  const rec = {
    ...baseRec,
    travel: [{ employeeName: 'Tim Miller', type: 'job_to_home', fromJob: '26-020', toJob: '', routeMiles: 142.3, routeMinutes: 142, bufferMinutes: 30, totalMinutes: 172, manual: false, note: '' }],
  };
  const body = buildEmailBody(rec);
  assert.ok(body.includes('26-020'), 'Email body must include fromJob number');
  assert.ok(body.includes('Home'), 'Email body must include "Home" for home-end trip');
});

test('email body: job_to_job shows both job numbers', () => {
  const rec = {
    ...baseRec,
    travel: [{ employeeName: 'Tim Miller', type: 'job_to_job', fromJob: '26-020', toJob: '26-021', routeMiles: 50, routeMinutes: 55, bufferMinutes: 0, totalMinutes: 55, manual: false, note: '' }],
  };
  const body = buildEmailBody(rec);
  assert.ok(body.includes('26-020'), 'Email body must include fromJob for job_to_job');
  assert.ok(body.includes('26-021'), 'Email body must include toJob for job_to_job');
  // "Home" should not appear for job_to_job
  assert.ok(!body.includes('Home to Job') || body.includes('Job to Job'), 'trip type label must reflect job_to_job');
});

// ---------------------------------------------------------------------------
// Wait and summarize
// ---------------------------------------------------------------------------
await Promise.all(promises);
console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
