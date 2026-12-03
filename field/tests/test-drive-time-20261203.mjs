#!/usr/bin/env node
// Drive-Time Beta tests (2026-12-03)
//
//  1. cacheKey: same origin+dest produces same key
//  2. cacheKey: different destinations produce different keys
//  3. fetchRoute: returns cached value on KV hit (no Google call made)
//  4. fetchRoute: calls Google API on cache miss and stores result
//  5. fetchRoute: returns fallback when no API key (empty string)
//  6. fetchRoute: returns fallback when no API key (null)
//  7. fetchRoute: returns fallback when Google returns error
//  8. fetchRoute: handles empty routes array gracefully
//  9. drive-time handler: returns 403 for unauthenticated request (requireArea)
// 10. drive-time handler: returns 403 for field_ops role (beta gate)
// 11. drive-time handler: home_to_job adds +30 buffer minutes
// 12. drive-time handler: job_to_job adds no buffer (0)
// 13. drive-time handler: missing home address returns fallback, not crash
// 14. drive-time handler: missing project address returns fallback, not crash
// 15. cleanTravel: strips unknown travel types
// 16. cleanTravel: limits to 60 rows
// 17. cleanTravel: handles null input safely
// 18. cleanTravel: handles undefined input safely
// 19. cleanTravel: row with no employeeName is excluded
// 20. cleanTravel: manual flag preserved
// 21. cleanTravel: safeNum clamps negative values to null
// r4 additions:
// 22. drive-time handler: accepts toJob/fromJob (new field names)
// 23. drive-time handler: accepts toProjectId/fromProjectId (backward compat aliases)
// 24. drive-time handler: home_to_job response includes fromAddress="Home", toAddress=job addr
// 25. drive-time handler: job_to_home response includes fromAddress=job addr, toAddress="Home"
// 26. drive-time handler: job_to_job response includes both job addresses (not "Home")
// 27. drive-time handler: home address NEVER returned in fromAddress/toAddress
// 28. cleanTravel: fromJob field preserved
// 29. cleanTravel: toJob field preserved
// 30. cleanTravel: old fromProjectId maps to fromJob (backward compat)
//
// Run:  node field/tests/test-drive-time-20261203.mjs
//
// IMPORTANT: Tests run SEQUENTIALLY (not in parallel) so that global.fetch stubs
// cannot race with each other.

import { strict as assert } from 'assert';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { resolve, dirname } from 'path';

const __dir = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Import drive-time-router.js
// ---------------------------------------------------------------------------
const routerUrl = new URL('../functions/lib/drive-time-router.js', import.meta.url);
const { cacheKey, fetchRoute } = await import(routerUrl.href);

// ---------------------------------------------------------------------------
// Extract cleanTravel from daily-report.js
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
// Mock KV store
// ---------------------------------------------------------------------------
function makeKV(initial = {}) {
  const store = { ...initial };
  return {
    async get(k)              { return store[k] !== undefined ? store[k] : null; },
    async put(k, v)           { store[k] = v; },
    _store: store,
  };
}

// ---------------------------------------------------------------------------
// Sequential test runner.
// Tests are chained so each awaits the previous before starting.
// This prevents global.fetch stubs from racing across concurrent async tests.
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

// ---------------------------------------------------------------------------
// 1-2: cacheKey
// ---------------------------------------------------------------------------
console.log('\n--- cacheKey ---');

test('same origin+dest produces same key', async () => {
  const k1 = await cacheKey('1234 Elm St, Fort Wayne IN', 'Granary Industrial Park, Fort Wayne IN');
  const k2 = await cacheKey('1234 Elm St, Fort Wayne IN', 'Granary Industrial Park, Fort Wayne IN');
  assert.equal(k1, k2);
  assert.ok(typeof k1 === 'string' && k1.startsWith('dtcache:'), 'Key should start with dtcache:');
});

test('different destinations produce different keys', async () => {
  const k1 = await cacheKey('1234 Elm St, Fort Wayne IN', 'Granary Industrial Park');
  const k2 = await cacheKey('1234 Elm St, Fort Wayne IN', 'TPS Dayton, OH');
  assert.notEqual(k1, k2, 'Different destinations must yield different cache keys');
});

// ---------------------------------------------------------------------------
// 3-8: fetchRoute
// ---------------------------------------------------------------------------
console.log('\n--- fetchRoute ---');

test('returns cached value on KV hit (no Google call made)', async () => {
  const kv = makeKV();
  const key = await cacheKey('123 Home St', '456 Job Rd');
  const cached = JSON.stringify({ routeMiles: 12.5, routeMinutes: 20 });
  kv._store[key] = cached;

  const result = await fetchRoute('123 Home St', '456 Job Rd', 'FAKE_KEY', kv);
  assert.equal(result.ok, true);
  assert.equal(result.cached, true);
  assert.equal(result.routeMiles, 12.5);
  assert.equal(result.routeMinutes, 20);
});

test('calls Google API on cache miss and stores result', async () => {
  const kv = makeKV(); // empty cache
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ routes: [{ duration: '1200s', distanceMeters: 16093 }] }),
  });
  try {
    const result = await fetchRoute('Start Addr', 'End Addr', 'REAL_KEY', kv);
    assert.equal(result.ok, true);
    assert.equal(result.cached, false);
    assert.equal(result.routeMinutes, 20);  // ceil(1200/60) = 20
    assert.ok(result.routeMiles > 9 && result.routeMiles < 11, `Expected ~10 mi, got ${result.routeMiles}`);
    // Verify it was cached
    const ck = await cacheKey('Start Addr', 'End Addr');
    const stored = kv._store[ck];
    assert.ok(stored, 'Result should have been stored in KV');
    const parsed = JSON.parse(stored);
    assert.equal(parsed.routeMinutes, 20);
  } finally {
    global.fetch = originalFetch;
  }
});

test('returns fallback when no API key (empty string)', async () => {
  const kv = makeKV();
  const result = await fetchRoute('123 Home St', '456 Job Rd', '', kv);
  assert.equal(result.ok, false);
  assert.equal(result.fallback, true);
  assert.equal(result.reason, 'no_api_key');
});

test('returns fallback when no API key (null)', async () => {
  const kv = makeKV();
  const result = await fetchRoute('123 Home St', '456 Job Rd', null, kv);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no_api_key');
});

test('returns fallback when Google returns error', async () => {
  const kv = makeKV();
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: { message: 'bad request' } }) });
  try {
    const result = await fetchRoute('123 Home St', '456 Job Rd', 'BAD_KEY', kv);
    assert.equal(result.ok, false);
    assert.equal(result.fallback, true);
    assert.equal(result.reason, 'google_error');
  } finally {
    global.fetch = originalFetch;
  }
});

test('handles empty routes array gracefully', async () => {
  const kv = makeKV();
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ routes: [] }) });
  try {
    const result = await fetchRoute('123 Home St', '456 Job Rd', 'KEY', kv);
    assert.equal(result.ok, false);
    assert.equal(result.fallback, true);
    assert.equal(result.reason, 'no_route');
  } finally {
    global.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// 9-14: drive-time handler
// ---------------------------------------------------------------------------
console.log('\n--- drive-time handler ---');

const dtHandlerUrl = new URL('../functions/api/drive-time.js', import.meta.url);
const { onRequestPost } = await import(dtHandlerUrl.href);

function makeContext({ role, envOverrides = {}, body = {}, kvStore = {} } = {}) {
  const kv = makeKV(kvStore);
  const session = role ? { uid: 'u1', name: 'Test User', role } : null;
  return {
    request: { text: async () => JSON.stringify(body) },
    env: {
      PF_SCHEDULE: kv,
      GOOGLE_MAPS_API_KEY: 'TEST_KEY',
      ...envOverrides,
    },
    data: { session },
    _kv: kv,
  };
}

test('returns 403 for unauthenticated request (requireArea returns 403 for null session)', async () => {
  const ctx = makeContext({ role: null });
  const resp = await onRequestPost(ctx);
  assert.equal(resp.status, 403, `Expected 403, got ${resp.status}`);
});

test('returns 403 for field_ops role (beta gate)', async () => {
  // drive_time_beta_v1 key absent = admin/partner only
  const ctx = makeContext({ role: 'field_ops', body: { travelType: 'home_to_job', employeeName: 'Tim', toProjectId: '25-026' } });
  const resp = await onRequestPost(ctx);
  assert.equal(resp.status, 403, `Expected 403, got ${resp.status}`);
});

test('returns 403 for business_dev role (beta gate)', async () => {
  // beta gate blocks all non-owner roles, not just field_ops
  const ctx = makeContext({ role: 'business_dev', body: { travelType: 'home_to_job', employeeName: 'Tim', toProjectId: '25-026' } });
  const resp = await onRequestPost(ctx);
  assert.equal(resp.status, 403, `Expected 403, got ${resp.status}`);
});

test('home_to_job adds +30 buffer minutes', async () => {
  const homeAddr  = JSON.stringify({ address: '1234 Elm St, Fort Wayne IN 46802', updatedBy: 'admin', updatedAt: '' });
  const projAddrs = JSON.stringify({ '25-026': { address: '1200 Granary Dr, Fort Wayne IN 46801' } });
  const ctx = makeContext({
    role: 'admin',
    body: { travelType: 'home_to_job', employeeName: 'Tim', toProjectId: '25-026' },
    kvStore: {
      'drive_time_beta_v1':          'all',
      'employee_home_addr:name:Tim': homeAddr,
      'project_addresses_v1':        projAddrs,
    },
  });
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ routes: [{ duration: '900s', distanceMeters: 10000 }] }),
  });
  try {
    const resp = await onRequestPost(ctx);
    const data = await resp.json();
    assert.equal(data.ok, true, `Expected ok:true, got: ${JSON.stringify(data)}`);
    assert.equal(data.bufferMinutes, 30, 'home_to_job buffer should be 30');
    assert.equal(data.routeMinutes, 15, 'route minutes should be 15 (900s / 60)');
    assert.equal(data.totalMinutes, 45, 'total should be 15 + 30 = 45');
  } finally {
    global.fetch = originalFetch;
  }
});

test('job_to_job adds no buffer (0)', async () => {
  const projAddrs = JSON.stringify({
    '25-026': { address: '1200 Granary Dr, Fort Wayne IN 46801' },
    '26-007': { address: '900 Madison Lifestyle Dr, Fort Wayne IN 46815' },
  });
  const ctx = makeContext({
    role: 'admin',
    body: { travelType: 'job_to_job', employeeName: 'Tim', toProjectId: '26-007', fromProjectId: '25-026' },
    kvStore: {
      'drive_time_beta_v1': 'all',
      'project_addresses_v1': projAddrs,
    },
  });
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ routes: [{ duration: '1200s', distanceMeters: 20000 }] }),
  });
  try {
    const resp = await onRequestPost(ctx);
    const data = await resp.json();
    assert.equal(data.ok, true, `Expected ok:true, got: ${JSON.stringify(data)}`);
    assert.equal(data.bufferMinutes, 0, 'job_to_job buffer should be 0');
    assert.equal(data.routeMinutes, 20, 'route minutes should be 20 (1200s / 60)');
    assert.equal(data.totalMinutes, 20, 'total should equal route time for job_to_job');
  } finally {
    global.fetch = originalFetch;
  }
});

test('missing home address returns fallback, not crash', async () => {
  const ctx = makeContext({
    role: 'admin',
    body: { travelType: 'home_to_job', employeeName: 'UnknownPerson', toProjectId: '25-026' },
    kvStore: {
      'drive_time_beta_v1':  'all',
      'project_addresses_v1': JSON.stringify({ '25-026': { address: '1200 Granary Dr' } }),
    },
  });
  const resp = await onRequestPost(ctx);
  const data = await resp.json();
  assert.equal(data.ok, false, 'Should return ok:false when home addr missing');
  assert.equal(data.fallback, true);
  assert.equal(data.reason, 'no_home_address');
});

test('missing project address returns fallback, not crash', async () => {
  const homeAddr = JSON.stringify({ address: '1234 Elm St', updatedBy: 'admin', updatedAt: '' });
  const ctx = makeContext({
    role: 'admin',
    body: { travelType: 'home_to_job', employeeName: 'Tim', toProjectId: 'NO-ADDR-PROJECT' },
    kvStore: {
      'drive_time_beta_v1':          'all',
      'employee_home_addr:name:Tim': homeAddr,
      // project_addresses_v1 absent; NO-ADDR-PROJECT not in fo-project-addresses.js bundled data
    },
  });
  const resp = await onRequestPost(ctx);
  const data = await resp.json();
  assert.equal(data.ok, false, 'Should return ok:false when project addr missing');
  assert.equal(data.fallback, true);
  assert.equal(data.reason, 'no_job_address');
});

// ---------------------------------------------------------------------------
// 15-21: cleanTravel unit tests (synchronous, no fetch involved)
// ---------------------------------------------------------------------------
console.log('\n--- cleanTravel ---');

test('strips unknown travel types', () => {
  // r5: rows with no recognizable type (old or new interface) are excluded entirely.
  const result = cleanTravel([{ employeeName: 'John', type: 'invalid_type', fromProjectId: '' }]);
  assert.equal(result.length, 0, 'Row with unrecognized type should be excluded entirely');
});

test('limits to 60 rows', () => {
  const rows = Array.from({ length: 70 }, (_, i) => ({ employeeName: `Crew${i}`, type: 'home_to_job' }));
  const result = cleanTravel(rows);
  assert.equal(result.length, 60, 'Should cap at MAX_TRAVEL_ROWS = 60');
});

test('handles null input safely', () => {
  assert.deepEqual(cleanTravel(null), []);
});

test('handles undefined input safely', () => {
  assert.deepEqual(cleanTravel(undefined), []);
});

test('row with no employeeName is excluded', () => {
  const result = cleanTravel([
    { employeeName: '', type: 'home_to_job' },
    { employeeName: 'Alice', type: 'home_to_job' },
  ]);
  assert.equal(result.length, 1, 'Only row with employeeName should be kept');
  assert.equal(result[0].employeeName, 'Alice');
});

test('manual flag preserved', () => {
  const result = cleanTravel([{ employeeName: 'Bob', type: 'job_to_home', manual: true }]);
  assert.equal(result[0].manual, true);
});

test('safeNum clamps negative routeMiles to null', () => {
  const result = cleanTravel([{ employeeName: 'Dave', type: 'job_to_home', routeMiles: -5, routeMinutes: 10 }]);
  assert.equal(result[0].routeMiles, null, 'Negative routeMiles should become null');
  assert.equal(result[0].routeMinutes, 10);
});

// ---------------------------------------------------------------------------
// 22-27: r4 — fromJob/toJob field names and fromAddress/toAddress in response
// ---------------------------------------------------------------------------
console.log('\n--- r4: fromJob/toJob + fromAddress/toAddress ---');

test('accepts toJob/fromJob (new field names) for job_to_job', async () => {
  const projAddrs = JSON.stringify({
    '25-026': { address: '1200 Granary Dr, Fort Wayne IN 46801' },
    '26-007': { address: '900 Madison Lifestyle Dr, Fort Wayne IN 46815' },
  });
  const ctx = makeContext({
    role: 'admin',
    body: { travelType: 'job_to_job', employeeName: 'Tim', toJob: '26-007', fromJob: '25-026' },
    kvStore: {
      'drive_time_beta_v1': 'all',
      'project_addresses_v1': projAddrs,
    },
  });
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ routes: [{ duration: '900s', distanceMeters: 20000 }] }),
  });
  try {
    const resp = await onRequestPost(ctx);
    const data = await resp.json();
    assert.equal(data.ok, true, `Expected ok:true, got: ${JSON.stringify(data)}`);
    assert.equal(data.bufferMinutes, 0, 'job_to_job buffer should be 0');
  } finally {
    global.fetch = originalFetch;
  }
});

test('accepts toProjectId/fromProjectId (backward compat aliases)', async () => {
  const projAddrs = JSON.stringify({
    '25-026': { address: '1200 Granary Dr, Fort Wayne IN 46801' },
    '26-007': { address: '900 Madison Lifestyle Dr, Fort Wayne IN 46815' },
  });
  const ctx = makeContext({
    role: 'admin',
    body: { travelType: 'job_to_job', employeeName: 'Tim', toProjectId: '26-007', fromProjectId: '25-026' },
    kvStore: {
      'drive_time_beta_v1': 'all',
      'project_addresses_v1': projAddrs,
    },
  });
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ routes: [{ duration: '900s', distanceMeters: 20000 }] }),
  });
  try {
    const resp = await onRequestPost(ctx);
    const data = await resp.json();
    assert.equal(data.ok, true, `Expected ok:true with backward-compat aliases, got: ${JSON.stringify(data)}`);
  } finally {
    global.fetch = originalFetch;
  }
});

test('home_to_job: fromAddress="Home", toAddress=job address', async () => {
  const jobAddr   = '1200 Granary Dr, Fort Wayne IN 46801';
  const homeAddr  = JSON.stringify({ address: '1234 Elm St, Fort Wayne IN 46802', updatedBy: 'admin', updatedAt: '' });
  const projAddrs = JSON.stringify({ '25-026': { address: jobAddr } });
  const ctx = makeContext({
    role: 'admin',
    body: { travelType: 'home_to_job', employeeName: 'Tim', toJob: '25-026' },
    kvStore: {
      'drive_time_beta_v1':          'all',
      'employee_home_addr:name:Tim': homeAddr,
      'project_addresses_v1':        projAddrs,
    },
  });
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ routes: [{ duration: '900s', distanceMeters: 10000 }] }),
  });
  try {
    const resp = await onRequestPost(ctx);
    const data = await resp.json();
    assert.equal(data.ok, true, `Expected ok:true, got: ${JSON.stringify(data)}`);
    assert.equal(data.fromAddress, 'Home', 'home_to_job fromAddress must be "Home"');
    assert.equal(data.toAddress, jobAddr, 'home_to_job toAddress must be the job address');
    // Verify actual home address is NOT in the response
    const rawBody = JSON.stringify(data);
    assert.ok(!rawBody.includes('1234 Elm St'), 'actual home address must not appear in response');
  } finally {
    global.fetch = originalFetch;
  }
});

test('job_to_home: fromAddress=job address, toAddress="Home"', async () => {
  const jobAddr   = '1200 Granary Dr, Fort Wayne IN 46801';
  const homeAddr  = JSON.stringify({ address: '1234 Elm St, Fort Wayne IN 46802', updatedBy: 'admin', updatedAt: '' });
  const projAddrs = JSON.stringify({ '25-026': { address: jobAddr } });
  const ctx = makeContext({
    role: 'admin',
    body: { travelType: 'job_to_home', employeeName: 'Tim', toJob: '25-026' },
    kvStore: {
      'drive_time_beta_v1':          'all',
      'employee_home_addr:name:Tim': homeAddr,
      'project_addresses_v1':        projAddrs,
    },
  });
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ routes: [{ duration: '900s', distanceMeters: 10000 }] }),
  });
  try {
    const resp = await onRequestPost(ctx);
    const data = await resp.json();
    assert.equal(data.ok, true, `Expected ok:true, got: ${JSON.stringify(data)}`);
    assert.equal(data.fromAddress, jobAddr, 'job_to_home fromAddress must be the job address');
    assert.equal(data.toAddress, 'Home', 'job_to_home toAddress must be "Home"');
    // Verify actual home address is NOT in the response
    const rawBody = JSON.stringify(data);
    assert.ok(!rawBody.includes('1234 Elm St'), 'actual home address must not appear in response');
  } finally {
    global.fetch = originalFetch;
  }
});

test('job_to_job: both fromAddress and toAddress are job addresses (never "Home")', async () => {
  const addr1     = '1200 Granary Dr, Fort Wayne IN 46801';
  const addr2     = '900 Madison Lifestyle Dr, Fort Wayne IN 46815';
  const projAddrs = JSON.stringify({ '25-026': { address: addr1 }, '26-007': { address: addr2 } });
  const ctx = makeContext({
    role: 'admin',
    body: { travelType: 'job_to_job', employeeName: 'Tim', toJob: '26-007', fromJob: '25-026' },
    kvStore: {
      'drive_time_beta_v1': 'all',
      'project_addresses_v1': projAddrs,
    },
  });
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ routes: [{ duration: '1200s', distanceMeters: 25000 }] }),
  });
  try {
    const resp = await onRequestPost(ctx);
    const data = await resp.json();
    assert.equal(data.ok, true, `Expected ok:true, got: ${JSON.stringify(data)}`);
    assert.notEqual(data.fromAddress, 'Home', 'job_to_job fromAddress must not be "Home"');
    assert.notEqual(data.toAddress, 'Home', 'job_to_job toAddress must not be "Home"');
    assert.equal(data.fromAddress, addr1, 'job_to_job fromAddress should be from-project address');
    assert.equal(data.toAddress,   addr2, 'job_to_job toAddress should be to-project address');
  } finally {
    global.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// 28-30: r4 — cleanTravel fromJob/toJob fields
// ---------------------------------------------------------------------------
console.log('\n--- r4: cleanTravel fromJob/toJob ---');

test('cleanTravel: fromJob field preserved', () => {
  const result = cleanTravel([{ employeeName: 'Alice', type: 'job_to_home', fromJob: '25-026' }]);
  assert.equal(result.length, 1);
  assert.equal(result[0].fromJob, '25-026', 'fromJob should be preserved');
});

test('cleanTravel: toJob field preserved', () => {
  const result = cleanTravel([{ employeeName: 'Alice', type: 'home_to_job', toJob: '26-007' }]);
  assert.equal(result.length, 1);
  assert.equal(result[0].toJob, '26-007', 'toJob should be preserved');
});

test('cleanTravel: old fromProjectId maps to fromJob (backward compat)', () => {
  const result = cleanTravel([{ employeeName: 'Bob', type: 'job_to_job', fromProjectId: '25-026' }]);
  assert.equal(result.length, 1);
  assert.equal(result[0].fromJob, '25-026', 'fromJob should come from fromProjectId when fromJob absent');
  assert.equal(result[0].fromProjectId, '25-026', 'fromProjectId backward compat alias should still be set');
});

// ---------------------------------------------------------------------------
// Wait for all sequential tests to finish
// ---------------------------------------------------------------------------
await _chain;
console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
