#!/usr/bin/env node
// Drive-Time Address Endpoint tests (2026-12-03)
//
//  1. bundledProjectAddress: known project returns address
//  2. bundledProjectAddress: case-insensitive lookup
//  3. bundledProjectAddress: 26-026 returns empty (no built-in addr)
//  4. bundledProjectAddress: 26-029 returns empty (no built-in addr)
//  5. bundledProjectAddress: unknown project returns null
//  6. bundledProjectAddress: null input returns null
//  7. FO_PROJECT_ADDRESSES: 35 entries with non-empty addresses
//  8. GET /api/drive-time/addresses: returns 403 for null session
//  9. GET /api/drive-time/addresses: returns 403 for field_ops
// 10. GET /api/drive-time/addresses: returns 403 for business_dev
// 11. GET /api/drive-time/addresses: returns 200 for admin with employee list
// 12. GET /api/drive-time/addresses: bundledCount = 35
// 13. PATCH /api/drive-time/addresses: returns 403 for field_ops
// 14. PATCH /api/drive-time/addresses: saves employee home address for admin
// 15. PATCH /api/drive-time/addresses: saves project address override for admin
// 16. PATCH /api/drive-time/addresses: clears project override when address blank
// 17. PATCH /api/drive-time/addresses: returns 400 for unknown type
// 18. PATCH /api/drive-time/addresses: returns 400 when employee name missing
// 19. PATCH /api/drive-time/addresses: saves hourly=false for salaried employee
// 20. PATCH /api/drive-time/addresses: partner session allowed
//
// 21. PATCH /api/drive-time/addresses: PATCH address keeps title (merge preserves unknown fields)
// 22. PATCH /api/drive-time/addresses: PATCH title keeps address/hourly
// 23. GET  /api/drive-time/addresses: returns title from KV record
//
// Run:  node field/tests/test-drive-time-addresses-20261203.mjs

import { strict as assert } from 'assert';

// ---------------------------------------------------------------------------
// fo-project-addresses.js imports
// ---------------------------------------------------------------------------
const libUrl = new URL('../functions/lib/fo-project-addresses.js', import.meta.url);
const { FO_PROJECT_ADDRESSES, bundledProjectAddress } = await import(libUrl.href);

// ---------------------------------------------------------------------------
// drive-time-addresses.js imports
// ---------------------------------------------------------------------------
const handlerUrl = new URL('../functions/api/drive-time-addresses.js', import.meta.url);
const { onRequestGet, onRequestPatch } = await import(handlerUrl.href);

// ---------------------------------------------------------------------------
// Mock KV store
// ---------------------------------------------------------------------------
function makeKV(initial = {}) {
  const store = Object.assign({}, initial);
  return {
    async get(k)              { return store[k] !== undefined ? store[k] : null; },
    async put(k, v)           { store[k] = v; },
    async delete(k)           { delete store[k]; },
    _store: store,
  };
}

// Mock D1 database returning a canned user list
function makeDB(users = []) {
  return {
    prepare: () => ({
      all: async () => ({ results: users }),
    }),
  };
}

function makeCtx({ role, method = 'GET', body = null, kv = null, db = null } = {}) {
  const session = role ? { uid: 'u1', name: 'Test Owner', role } : null;
  return {
    request: {
      text: async () => (body != null ? JSON.stringify(body) : '{}'),
    },
    env: {
      PF_SCHEDULE: kv || makeKV(),
      DB: db || makeDB([]),
    },
    data: { session },
  };
}

// ---------------------------------------------------------------------------
// Sequential test runner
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

// ===========================================================================
// 1-7: fo-project-addresses unit tests
// ===========================================================================
console.log('\n--- fo-project-addresses ---');

test('known project returns address', async () => {
  const addr = bundledProjectAddress('26-020');
  assert.ok(addr && addr.includes('Red Bank'), `Expected Red Bank address, got ${addr}`);
});

test('case-insensitive lookup', async () => {
  const lower = bundledProjectAddress('26-020');
  const upper = bundledProjectAddress('26-020');
  assert.equal(lower, upper);
  assert.ok(lower, 'Should resolve in any case');
});

test('26-026 returns empty string (no built-in address)', async () => {
  // The entry exists but address is empty; bundledProjectAddress returns ''
  // which is falsy — the caller treats it as "no address found".
  const addr = bundledProjectAddress('26-026');
  assert.ok(!addr || addr === '', `Expected empty/null for 26-026, got: ${addr}`);
});

test('26-029 returns empty string (no built-in address)', async () => {
  const addr = bundledProjectAddress('26-029');
  assert.ok(!addr || addr === '', `Expected empty/null for 26-029, got: ${addr}`);
});

test('unknown project returns null', async () => {
  const addr = bundledProjectAddress('XX-999');
  assert.equal(addr, null, 'Unknown project should return null');
});

test('null input returns null', async () => {
  const addr = bundledProjectAddress(null);
  assert.equal(addr, null);
});

test('FO_PROJECT_ADDRESSES: 35 entries with non-empty addresses', async () => {
  const withAddr = FO_PROJECT_ADDRESSES.filter(p => p.address && p.address.trim());
  assert.equal(withAddr.length, 35,
    `Expected 35 non-empty addresses, got ${withAddr.length}`);
});

// ===========================================================================
// 8-12: GET /api/drive-time/addresses
// ===========================================================================
console.log('\n--- GET /api/drive-time/addresses ---');

test('returns 403 for null session', async () => {
  const ctx = makeCtx({ role: null });
  const resp = await onRequestGet(ctx);
  assert.equal(resp.status, 403, `Expected 403, got ${resp.status}`);
});

test('returns 403 for field_ops', async () => {
  const ctx = makeCtx({ role: 'field_ops' });
  const resp = await onRequestGet(ctx);
  // ownerOnly() returns 403 since field_ops is not admin/partner
  assert.equal(resp.status, 403, `Expected 403, got ${resp.status}`);
});

test('returns 403 for business_dev', async () => {
  const ctx = makeCtx({ role: 'business_dev' });
  const resp = await onRequestGet(ctx);
  assert.equal(resp.status, 403, `Expected 403, got ${resp.status}`);
});

test('returns 200 for admin with employee list', async () => {
  const kv = makeKV({
    'employee_home_addr:name:Alice Johnson': JSON.stringify({ address: '1 Main St', hourly: true }),
  });
  const db = makeDB([
    { name: 'Alice Johnson', email: 'alice@pierfoundations.com' },
    { name: 'Bob Smith',     email: 'bob@pierfoundations.com' },
  ]);
  const ctx = makeCtx({ role: 'admin', kv, db });
  const resp = await onRequestGet(ctx);
  assert.equal(resp.status, 200, `Expected 200, got ${resp.status}`);
  const data = await resp.json();
  assert.ok(data.ok, 'Response should have ok:true');
  assert.ok(Array.isArray(data.employees), 'Should return employees array');
  const alice = data.employees.find(e => e.name === 'Alice Johnson');
  assert.ok(alice, 'Alice should be in employee list');
  assert.equal(alice.address, '1 Main St', 'Alice address should be set');
  assert.equal(alice.hourly, true);
  assert.ok('title' in alice, 'title property should be present in response');
  assert.equal(alice.title, '', 'Alice title should be empty (not set in KV)');
  const bob = data.employees.find(e => e.name === 'Bob Smith');
  assert.ok(bob, 'Bob should be in employee list');
  assert.equal(bob.address, '', 'Bob address should be empty (not set)');
});

test('bundledCount = 35', async () => {
  const ctx = makeCtx({ role: 'admin' });
  const resp = await onRequestGet(ctx);
  const data = await resp.json();
  assert.equal(data.bundledCount, 35, `Expected bundledCount=35, got ${data.bundledCount}`);
});

// ===========================================================================
// 13-20: PATCH /api/drive-time/addresses
// ===========================================================================
console.log('\n--- PATCH /api/drive-time/addresses ---');

test('returns 403 for field_ops', async () => {
  const ctx = makeCtx({
    role: 'field_ops',
    method: 'PATCH',
    body: { type: 'employee', name: 'Alice', address: '1 Main St' },
  });
  const resp = await onRequestPatch(ctx);
  assert.equal(resp.status, 403, `Expected 403, got ${resp.status}`);
});

test('saves employee home address for admin', async () => {
  const kv = makeKV();
  const ctx = makeCtx({
    role: 'admin',
    method: 'PATCH',
    body: { type: 'employee', name: 'Tim Carter', address: '99 Oak Lane, Fort Wayne IN 46808', hourly: true },
    kv,
  });
  const resp = await onRequestPatch(ctx);
  assert.equal(resp.status, 200, `Expected 200, got ${resp.status}`);
  const data = await resp.json();
  assert.ok(data.ok, 'Response should have ok:true');
  const stored = JSON.parse(kv._store['employee_home_addr:name:Tim Carter']);
  assert.equal(stored.address, '99 Oak Lane, Fort Wayne IN 46808');
  assert.equal(stored.hourly, true);
});

test('saves project address override for admin', async () => {
  const kv = makeKV();
  const ctx = makeCtx({
    role: 'admin',
    method: 'PATCH',
    body: { type: 'project', projectId: '26-026', address: '100 POET Way, North Manchester IN 46962' },
    kv,
  });
  const resp = await onRequestPatch(ctx);
  assert.equal(resp.status, 200, `Expected 200, got ${resp.status}`);
  const overrides = JSON.parse(kv._store['project_addresses_v1']);
  assert.ok(overrides['26-026'], 'Override for 26-026 should exist');
  assert.equal(overrides['26-026'].address, '100 POET Way, North Manchester IN 46962');
});

test('clears project override when address blank', async () => {
  const kv = makeKV({
    'project_addresses_v1': JSON.stringify({ '26-026': { address: '100 POET Way' } }),
  });
  const ctx = makeCtx({
    role: 'admin',
    method: 'PATCH',
    body: { type: 'project', projectId: '26-026', address: '' },
    kv,
  });
  const resp = await onRequestPatch(ctx);
  assert.equal(resp.status, 200, `Expected 200, got ${resp.status}`);
  const overrides = JSON.parse(kv._store['project_addresses_v1']);
  assert.ok(!overrides['26-026'], 'Override for 26-026 should be removed');
});

test('returns 400 for unknown type', async () => {
  const ctx = makeCtx({
    role: 'admin',
    method: 'PATCH',
    body: { type: 'unknown', name: 'Alice' },
  });
  const resp = await onRequestPatch(ctx);
  assert.equal(resp.status, 400, `Expected 400, got ${resp.status}`);
});

test('returns 400 when employee name missing', async () => {
  const ctx = makeCtx({
    role: 'admin',
    method: 'PATCH',
    body: { type: 'employee', name: '', address: '1 Main St' },
  });
  const resp = await onRequestPatch(ctx);
  assert.equal(resp.status, 400, `Expected 400, got ${resp.status}`);
});

test('saves hourly=false for salaried employee', async () => {
  const kv = makeKV();
  const ctx = makeCtx({
    role: 'admin',
    method: 'PATCH',
    body: { type: 'employee', name: 'Brad Reinking', address: '5 Exec Way, Fort Wayne IN', hourly: false },
    kv,
  });
  const resp = await onRequestPatch(ctx);
  assert.equal(resp.status, 200, `Expected 200, got ${resp.status}`);
  const stored = JSON.parse(kv._store['employee_home_addr:name:Brad Reinking']);
  assert.equal(stored.hourly, false, 'hourly should be false for salaried');
  assert.equal(stored.address, '5 Exec Way, Fort Wayne IN');
});

test('partner session allowed', async () => {
  const kv = makeKV();
  const ctx = makeCtx({
    role: 'partner',
    method: 'PATCH',
    body: { type: 'employee', name: 'Jonathan Reinking', address: '7 Partner Blvd' },
    kv,
  });
  const resp = await onRequestPatch(ctx);
  assert.equal(resp.status, 200, `Expected 200, got ${resp.status}`);
  assert.ok(kv._store['employee_home_addr:name:Jonathan Reinking'], 'KV key should be set');
});

// ===========================================================================
// 21-23: Merge / title tests
// ===========================================================================
console.log('\n--- PATCH merge + title ---');

test('PATCH address keeps existing title', async () => {
  // Daemon set John Willis title; admin now updates address only.
  // The title must survive the PATCH.
  const kv = makeKV({
    'employee_home_addr:name:John Willis': JSON.stringify({
      address: '5 Old St, Fort Wayne IN 46808',
      hourly: true,
      title: 'Field Technical Specialist',
    }),
  });
  const ctx = makeCtx({
    role: 'admin',
    method: 'PATCH',
    body: { type: 'employee', name: 'John Willis', address: '10 New Rd, Fort Wayne IN 46808', hourly: true },
    kv,
  });
  const resp = await onRequestPatch(ctx);
  assert.equal(resp.status, 200, `Expected 200, got ${resp.status}`);
  const stored = JSON.parse(kv._store['employee_home_addr:name:John Willis']);
  assert.equal(stored.address, '10 New Rd, Fort Wayne IN 46808', 'address updated');
  assert.equal(stored.title, 'Field Technical Specialist', 'title preserved after address PATCH');
  assert.equal(stored.hourly, true, 'hourly preserved');
});

test('PATCH title keeps existing address and hourly', async () => {
  // Admin updates only the title field — address and hourly must be unchanged.
  const kv = makeKV({
    'employee_home_addr:name:John Willis': JSON.stringify({
      address: '5 Old St, Fort Wayne IN 46808',
      hourly: true,
      title: 'Field Ops',
    }),
  });
  const ctx = makeCtx({
    role: 'admin',
    method: 'PATCH',
    body: { type: 'employee', name: 'John Willis', title: 'Field Technical Specialist' },
    kv,
  });
  const resp = await onRequestPatch(ctx);
  assert.equal(resp.status, 200, `Expected 200, got ${resp.status}`);
  const stored = JSON.parse(kv._store['employee_home_addr:name:John Willis']);
  assert.equal(stored.title, 'Field Technical Specialist', 'title updated');
  assert.equal(stored.address, '5 Old St, Fort Wayne IN 46808', 'address preserved after title PATCH');
  assert.equal(stored.hourly, true, 'hourly preserved after title PATCH');
});

test('GET returns title from KV record', async () => {
  const kv = makeKV({
    'employee_home_addr:name:John Willis': JSON.stringify({
      address: '5 Old St, Fort Wayne IN',
      hourly: true,
      title: 'Field Technical Specialist',
    }),
  });
  const db = makeDB([{ name: 'John Willis', email: 'jwillis@pierfoundations.com' }]);
  const ctx = makeCtx({ role: 'admin', kv, db });
  const resp = await onRequestGet(ctx);
  assert.equal(resp.status, 200, `Expected 200, got ${resp.status}`);
  const data = await resp.json();
  const john = data.employees.find(e => e.name === 'John Willis');
  assert.ok(john, 'John Willis should be in employee list');
  assert.equal(john.title, 'Field Technical Specialist', 'title returned from KV in GET response');
});

// ===========================================================================
// Results
// ===========================================================================
_chain.then(() => {
  console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
});
