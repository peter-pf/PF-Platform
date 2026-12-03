// Cloudflare Pages Function — GET/PATCH /api/drive-time/addresses
//
// DRIVE-TIME BETA: Owner-only address management for route computation.
//
// SECURITY: admin and partner ONLY. field_ops, business_dev, hr: 403.
//   Home addresses are PRIVATE. They are:
//   - Never returned to field_ops sessions (only to admin/partner)
//   - Never included in /api/drive-time responses (only computed miles/minutes)
//   - Never logged
//
// STORAGE (all in KV namespace PF_SCHEDULE):
//   employee_home_addr:name:{displayName}  — private home address + hourly flag
//     value: { address, hourly, updatedBy, updatedAt }
//     Default hourly = true (assumed hourly when key absent or hourly unset).
//
//   project_addresses_v1  — JSON map { projectId: { address, updatedBy, updatedAt } }
//     Overrides for the 2 projects missing from bundled data (26-026, 26-029)
//     and corrections to any incorrect bundled addresses.
//
// GET /api/drive-time/addresses
//   Returns:
//   {
//     ok: true,
//     employees: [ { name, address, hourly } ],  // from D1 user list + KV
//     projectOverrides: { projectId: { address, updatedBy, updatedAt } },
//     bundledCount: 35,   // how many projects resolve without a KV override
//   }
//   Addresses are ONLY included for admin/partner sessions.
//
// PATCH /api/drive-time/addresses
//   Body (one of two modes):
//     Employee home: { type: 'employee', name: string, address: string, hourly?: boolean }
//     Project override: { type: 'project', projectId: string, address: string }
//   Returns { ok: true }.
//
// RBAC: field_ops in auth.js middleware (lets request reach handler).
//       Handler tightens to admin/partner only (home address privacy rule).

import { requireArea } from '../lib/auth.js';
import { bundledProjectAddress, FO_PROJECT_ADDRESSES } from '../lib/fo-project-addresses.js';

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'private, no-store',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function s(v, cap = 300) {
  if (v == null) return '';
  let str = String(v);
  return str.length > cap ? str.slice(0, cap) : str;
}

// Fail closed: only admin and partner may access this endpoint.
// Calling requireArea(session, 'field_ops') in the middleware lets all roles
// reach the handler; this check narrows it to owners only.
function ownerOnly(session) {
  if (!session) return json({ status: 'forbidden', message: 'Not authenticated.' }, 403);
  if (session.role !== 'admin' && session.role !== 'partner') {
    return json({ status: 'forbidden', message: 'Address management is for owners only.' }, 403);
  }
  return null;  // allowed
}

// Count how many active projects resolve to an address from bundled data
// (without needing a KV override).
const BUNDLED_COUNT = FO_PROJECT_ADDRESSES.filter((p) => p.address && p.address.trim()).length;

export async function onRequestGet(context) {
  const { env } = context;
  const session = context.data && context.data.session;

  const denied = requireArea(session, 'field_ops');
  if (denied) return denied;
  const ownerDenied = ownerOnly(session);
  if (ownerDenied) return ownerDenied;

  const kv = env && env.PF_SCHEDULE;
  const db = env && env.DB;

  // Load user list from D1 (names only, for the employee address table)
  let dbUsers = [];
  if (db) {
    try {
      const rows = await db.prepare('SELECT name, email FROM users ORDER BY name').all();
      if (rows && Array.isArray(rows.results)) {
        dbUsers = rows.results.map((r) => ({ name: String(r.name || '').trim(), email: String(r.email || '').trim() }));
      }
    } catch (e) {
      console.warn('[drive-time-addresses GET] D1 read failed:', e && e.message);
    }
  }

  // Merge home addresses from KV into the user list
  const employees = [];
  for (const u of dbUsers) {
    if (!u.name) continue;
    let address = '';
    let hourly  = true;
    if (kv) {
      try {
        const raw = await kv.get('employee_home_addr:name:' + u.name);
        if (raw) {
          const entry = JSON.parse(raw);
          if (entry && entry.address) address = String(entry.address).trim();
          if (entry && entry.hourly === false) hourly = false;
        }
      } catch (e) { /* non-fatal */ }
    }
    employees.push({ name: u.name, address, hourly });
  }

  // Load project address overrides from KV
  let projectOverrides = {};
  if (kv) {
    try {
      const raw = await kv.get('project_addresses_v1');
      if (raw) projectOverrides = JSON.parse(raw) || {};
    } catch (e) {
      console.warn('[drive-time-addresses GET] KV project overrides read failed:', e && e.message);
    }
  }

  return json({ ok: true, employees, projectOverrides, bundledCount: BUNDLED_COUNT });
}

export async function onRequestPatch(context) {
  const { request, env } = context;
  const session = context.data && context.data.session;

  const denied = requireArea(session, 'field_ops');
  if (denied) return denied;
  const ownerDenied = ownerOnly(session);
  if (ownerDenied) return ownerDenied;

  const kv = env && env.PF_SCHEDULE;
  if (!kv) return json({ status: 'error', message: 'KV store unavailable.' }, 503);

  let body;
  try {
    const text = await request.text();
    if (!text || text.length > 4096) return json({ status: 'error', message: 'Invalid request.' }, 400);
    body = JSON.parse(text);
  } catch {
    return json({ status: 'error', message: 'Invalid JSON.' }, 400);
  }

  const type    = s(body && body.type, 50).trim();
  const who     = (session && (session.uid || session.name)) || 'owner';
  const nowIso  = new Date().toISOString();

  // --- Employee home address ---
  if (type === 'employee') {
    const name    = s(body.name, 300).trim();
    const address = s(body.address, 500).trim();
    const hourly  = (body.hourly === false) ? false : true;
    if (!name) return json({ status: 'error', message: 'name is required.' }, 400);

    const kvKey = 'employee_home_addr:name:' + name;
    if (!address && hourly === true) {
      // Clearing: check if we need to preserve a salaried flag
      try {
        const existing = await kv.get(kvKey);
        if (existing) {
          const parsed = JSON.parse(existing);
          if (parsed && parsed.hourly === false) {
            await kv.put(kvKey, JSON.stringify({ address: '', hourly: false, updatedBy: who, updatedAt: nowIso }));
            return json({ ok: true, cleared: true });
          }
        }
        await kv.delete(kvKey);
      } catch (e) {
        console.error('[drive-time-addresses PATCH emp] KV op failed:', e && e.message);
        return json({ status: 'error', message: 'Failed to update address.' }, 500);
      }
      return json({ ok: true, deleted: true });
    }
    try {
      await kv.put(kvKey, JSON.stringify({ address, hourly, updatedBy: who, updatedAt: nowIso }));
    } catch (e) {
      console.error('[drive-time-addresses PATCH emp] KV write failed:', e && e.message);
      return json({ status: 'error', message: 'Failed to save address.' }, 500);
    }
    return json({ ok: true });
  }

  // --- Project address override ---
  if (type === 'project') {
    const projectId = s(body.projectId, 50).trim();
    const address   = s(body.address, 500).trim();
    if (!projectId) return json({ status: 'error', message: 'projectId is required.' }, 400);

    // Read-modify-write the single overrides blob
    let overrides = {};
    try {
      const raw = await kv.get('project_addresses_v1');
      if (raw) overrides = JSON.parse(raw) || {};
    } catch (e) {
      console.warn('[drive-time-addresses PATCH proj] KV read failed:', e && e.message);
    }

    if (!address) {
      delete overrides[projectId];
    } else {
      overrides[projectId] = { address, updatedBy: who, updatedAt: nowIso };
    }

    try {
      await kv.put('project_addresses_v1', JSON.stringify(overrides));
    } catch (e) {
      console.error('[drive-time-addresses PATCH proj] KV write failed:', e && e.message);
      return json({ status: 'error', message: 'Failed to save project address.' }, 500);
    }
    return json({ ok: true });
  }

  return json({ status: 'error', message: 'type must be "employee" or "project".' }, 400);
}
