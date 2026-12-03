#!/usr/bin/env node
// Drive-Time Routing Verification tests (2026-12-03)
//
// These tests verify that the CF Pages file-to-route mapping, the auth.js
// area assignments, and the fetch URLs in drive-time-admin.html are all
// consistent with each other.
//
//  1. CF Pages route for drive-time-addresses.js is /api/drive-time-addresses (hyphen)
//  2. areaForPath('/api/drive-time-addresses') returns financials_global
//  3. areaForPath('/api/drive-time') returns field_ops
//  4. areaForPath('/api/drive-time-weekly') returns field_ops
//  5. /api/drive-time-addresses NOT matched by field_ops rule (exact check)
//  6. drive-time-admin.html fetches /api/drive-time-addresses (hyphen, not slash)
//  7. No fetch URL in drive-time-admin.html is missing a matching functions/ file
//  8. /drive-time-admin.html is in PAGE_AREAS as financials_global
//  9. /drive-time-admin (clean URL) is in PAGE_AREAS as financials_global
// 10. areaForPath('/api/drive-time/addresses') does NOT return field_ops
//     (the old slash path must not silently fall under the field_ops rule)
//
// Run:  node field/tests/test-drive-time-routing-20261203.mjs

import { strict as assert } from 'assert';
import { readFileSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { resolve, dirname } from 'path';

const __dir = dirname(fileURLToPath(import.meta.url));
const FIELD_ROOT = resolve(__dir, '..');

// ---------------------------------------------------------------------------
// Import auth functions
// ---------------------------------------------------------------------------
const authUrl = new URL('../functions/lib/auth.js', import.meta.url);
const { areaForPath } = await import(authUrl.href);

// ---------------------------------------------------------------------------
// CF Pages route derivation
// Mirrors what CF Pages does: strip the 'functions/' prefix and the '.js'
// extension from a file path relative to the field/ root to get the URL path.
// Example: functions/api/drive-time-addresses.js  →  /api/drive-time-addresses
// ---------------------------------------------------------------------------
function cfPagesRoute(relPath) {
  // relPath is relative to field root, e.g. 'functions/api/drive-time-addresses.js'
  if (!relPath.startsWith('functions/')) return null;
  const withoutFunctions = relPath.slice('functions'.length); // '/api/drive-time-addresses.js'
  return withoutFunctions.replace(/\.js$/, '');               // '/api/drive-time-addresses'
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
// 1. CF Pages route derivation for drive-time-addresses.js
// ===========================================================================
console.log('\n--- CF Pages route mapping ---');

test('drive-time-addresses.js maps to /api/drive-time-addresses (hyphen)', async () => {
  const relPath = 'functions/api/drive-time-addresses.js';
  const route = cfPagesRoute(relPath);
  assert.equal(route, '/api/drive-time-addresses',
    `Expected /api/drive-time-addresses, got ${route}`);
  // Verify the file actually exists at that path
  const absPath = resolve(FIELD_ROOT, relPath);
  assert.ok(existsSync(absPath), `File not found: ${absPath}`);
});

// ===========================================================================
// 2-5. auth.js area assignments
// ===========================================================================
console.log('\n--- auth.js area assignments ---');

test('areaForPath("/api/drive-time-addresses") returns financials_global', async () => {
  const area = areaForPath('/api/drive-time-addresses');
  assert.equal(area, 'financials_global',
    `Expected financials_global, got ${area}`);
});

test('areaForPath("/api/drive-time") returns field_ops', async () => {
  const area = areaForPath('/api/drive-time');
  assert.equal(area, 'field_ops', `Expected field_ops, got ${area}`);
});

test('areaForPath("/api/drive-time-weekly") returns field_ops', async () => {
  const area = areaForPath('/api/drive-time-weekly');
  assert.equal(area, 'field_ops', `Expected field_ops, got ${area}`);
});

test('/api/drive-time-addresses NOT matched as field_ops (exact field_ops rules)', async () => {
  const area = areaForPath('/api/drive-time-addresses');
  assert.notEqual(area, 'field_ops',
    '/api/drive-time-addresses must not fall under the field_ops rule');
});

// ===========================================================================
// 6-7. drive-time-admin.html fetch URL consistency
// ===========================================================================
console.log('\n--- drive-time-admin.html fetch URL consistency ---');

test('drive-time-admin.html uses /api/drive-time-addresses (hyphen, no slash)', async () => {
  const htmlPath = resolve(FIELD_ROOT, 'drive-time-admin.html');
  const src = readFileSync(htmlPath, 'utf8');
  // Check no slash-path fetch exists
  const slashMatches = src.match(/fetch\(['"]\/api\/drive-time\/addresses['"]/g) || [];
  assert.equal(slashMatches.length, 0,
    `Found ${slashMatches.length} fetch calls using /api/drive-time/addresses (slash) — must use hyphen`);
  // Check hyphen-path fetches exist
  const hyphenMatches = src.match(/fetch\(['"]\/api\/drive-time-addresses['"]/g) || [];
  assert.ok(hyphenMatches.length > 0,
    'Expected at least one fetch("/api/drive-time-addresses") in drive-time-admin.html');
});

test('every /api/ fetch in drive-time-admin.html has a matching functions/ file', async () => {
  const htmlPath = resolve(FIELD_ROOT, 'drive-time-admin.html');
  const src = readFileSync(htmlPath, 'utf8');
  // Extract all /api/... paths from fetch() calls
  const fetchPaths = [];
  const re = /fetch\(['"]([^'"]+)['"]/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (m[1].startsWith('/api/')) fetchPaths.push(m[1]);
  }
  assert.ok(fetchPaths.length > 0, 'Expected at least one /api/ fetch in drive-time-admin.html');
  for (const urlPath of fetchPaths) {
    // CF Pages maps /api/foo  →  functions/api/foo.js
    const relFile = 'functions' + urlPath + '.js';
    const absFile = resolve(FIELD_ROOT, relFile);
    assert.ok(existsSync(absFile),
      `Fetch URL ${urlPath} in drive-time-admin.html has no matching file at field/${relFile}`);
  }
});

// ===========================================================================
// 8-10. PAGE_AREAS and old slash-path safeguard
// ===========================================================================
console.log('\n--- PAGE_AREAS and old slash-path ---');

test('/drive-time-admin.html is financials_global in PAGE_AREAS', async () => {
  const area = areaForPath('/drive-time-admin.html');
  assert.equal(area, 'financials_global',
    `Expected financials_global, got ${area}`);
});

test('/drive-time-admin (clean URL) is financials_global in PAGE_AREAS', async () => {
  const area = areaForPath('/drive-time-admin');
  assert.equal(area, 'financials_global',
    `Expected financials_global, got ${area}`);
});

test('old slash path /api/drive-time/addresses does NOT map to field_ops', async () => {
  // If someone accidentally uses the old path it should NOT silently become
  // accessible to field_ops. It should fall to default-deny (admin-only or
  // user_admin) since it has no explicit mapping after the r3 fix.
  const area = areaForPath('/api/drive-time/addresses');
  assert.notEqual(area, 'field_ops',
    '/api/drive-time/addresses (old slash path) must NOT be field_ops');
});

// ===========================================================================
// Results
// ===========================================================================
_chain.then(() => {
  console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
});
