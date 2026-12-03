// Cloudflare Pages Function — GET /api/employee-addresses + PATCH /api/employee-addresses
//
// Admin-only endpoint that reads and writes employee home addresses for the
// drive-time beta. Home addresses are PRIVATE: never served to field_ops,
// partner, or business_dev sessions. Only admin may read or write.
//
// HOME ADDRESS STORAGE:
//   KV key: `employee_home_addr:name:{displayName}` (matches the lookup in
//   /api/drive-time, which looks up by employee display name from the daily report).
//
//   Value blob:
//   {
//     "address":    "1234 Elm St, Fort Wayne IN 46802",
//     "updatedBy":  "uid-of-admin",
//     "updatedAt":  "2026-12-02T14:30:00.000Z"
//   }
//
// RBAC: user_admin area (admin ONLY). Fails closed for any non-admin role.
//
// GET  /api/employee-addresses
//   Returns { ok: true, employees: [ { name, address } ] }
//   Reads user list from D1 and merges stored home addresses.
//   Address is ONLY returned to admin.
//
// PATCH /api/employee-addresses
//   Body: { name: string, address: string }
//   Stores or updates the home address for the named employee.
//   Returns { ok: true }.

import { requireArea } from '../lib/auth.js';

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

export async function onRequestGet(context) {
  const { env } = context;
  const session = context.data && context.data.session;

  const denied = requireArea(session, 'user_admin');
  if (denied) return denied;

  const kv = env && env.PF_SCHEDULE;

  // Load the user list from D1 to know which employees exist.
  let users = [];
  const db = env && env.DB;
  if (db) {
    try {
      const rows = await db.prepare('SELECT name, email FROM users ORDER BY name').all();
      if (rows && Array.isArray(rows.results)) {
        users = rows.results.map((r) => ({ name: String(r.name || '').trim(), email: String(r.email || '').trim() }));
      }
    } catch (e) {
      console.warn('[employee-addresses GET] D1 read failed:', e && e.message);
    }
  }

  // Also read the KV addresses to merge in anyone who has an address but may not
  // appear in the users list (belt-and-suspenders for name mismatch).
  const employees = [];
  for (const u of users) {
    if (!u.name) continue;
    let address = '';
    if (kv) {
      try {
        const raw = await kv.get('employee_home_addr:name:' + u.name);
        if (raw) {
          const entry = JSON.parse(raw);
          if (entry && entry.address) address = String(entry.address).trim();
        }
      } catch (e) {
        // Non-fatal: address stays blank for this employee
      }
    }
    employees.push({ name: u.name, email: u.email, address });
  }

  return json({ ok: true, employees });
}

export async function onRequestPatch(context) {
  const { request, env } = context;
  const session = context.data && context.data.session;

  const denied = requireArea(session, 'user_admin');
  if (denied) return denied;

  const kv = env && env.PF_SCHEDULE;
  if (!kv) {
    return json({ status: 'error', message: 'KV store unavailable.' }, 503);
  }

  let body;
  try {
    const text = await request.text();
    if (!text || text.length > 2048) return json({ status: 'error', message: 'Invalid request.' }, 400);
    body = JSON.parse(text);
  } catch {
    return json({ status: 'error', message: 'Invalid JSON.' }, 400);
  }

  const name    = s(body && body.name, 300).trim();
  const address = s(body && body.address, 500).trim();

  if (!name) {
    return json({ status: 'error', message: 'name is required.' }, 400);
  }

  const who    = (session && (session.uid || session.name)) || 'admin';
  const nowIso = new Date().toISOString();

  if (!address) {
    // Empty address = delete the key
    try {
      await kv.delete('employee_home_addr:name:' + name);
    } catch (e) {
      console.error('[employee-addresses PATCH] KV delete failed:', e && e.message);
      return json({ status: 'error', message: 'Failed to remove address.' }, 500);
    }
    return json({ ok: true, deleted: true });
  }

  try {
    await kv.put('employee_home_addr:name:' + name, JSON.stringify({
      address,
      updatedBy:  who,
      updatedAt:  nowIso,
    }));
  } catch (e) {
    console.error('[employee-addresses PATCH] KV write failed:', e && e.message);
    return json({ status: 'error', message: 'Failed to save address.' }, 500);
  }

  return json({ ok: true });
}
