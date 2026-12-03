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
//   Returns { ok: true, employees: [ { name, address, hourly } ] }
//   Reads user list from D1 and merges stored home addresses + pay type.
//   Both address and hourly flag are ONLY returned to admin.
//
// PATCH /api/employee-addresses
//   Body: { name: string, address: string, hourly?: boolean }
//   Stores or updates the home address and pay-type flag for the named employee.
//   hourly defaults to true when omitted. Set hourly:false for salaried employees.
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
    let hourly  = true;  // default: hourly employee
    if (kv) {
      try {
        const raw = await kv.get('employee_home_addr:name:' + u.name);
        if (raw) {
          const entry = JSON.parse(raw);
          if (entry && entry.address) address = String(entry.address).trim();
          if (entry && entry.hourly === false) hourly = false;
        }
      } catch (e) {
        // Non-fatal: address/hourly stays at defaults for this employee
      }
    }
    employees.push({ name: u.name, email: u.email, address, hourly });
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
  // hourly: defaults to true when omitted. Only false when explicitly set to false.
  const hourly  = (body && body.hourly === false) ? false : true;

  if (!name) {
    return json({ status: 'error', message: 'name is required.' }, 400);
  }

  const who    = (session && (session.uid || session.name)) || 'admin';
  const nowIso = new Date().toISOString();

  if (!address && hourly === true) {
    // Empty address AND default hourly = effectively clearing the entry.
    // If there was a salaried flag on this employee and admin is clearing address,
    // keep the hourly flag rather than deleting the key so salaried info isn't lost.
    try {
      const existing = kv ? await kv.get('employee_home_addr:name:' + name) : null;
      if (existing) {
        const parsed = JSON.parse(existing);
        if (parsed && parsed.hourly === false) {
          // Keep the salaried flag but clear the address
          await kv.put('employee_home_addr:name:' + name, JSON.stringify({
            address:   '',
            hourly:    false,
            updatedBy: who,
            updatedAt: nowIso,
          }));
          return json({ ok: true, cleared: true });
        }
      }
      // No existing entry or not salaried: safe to delete
      await kv.delete('employee_home_addr:name:' + name);
    } catch (e) {
      console.error('[employee-addresses PATCH] KV delete/clear failed:', e && e.message);
      return json({ status: 'error', message: 'Failed to remove address.' }, 500);
    }
    return json({ ok: true, deleted: true });
  }

  try {
    await kv.put('employee_home_addr:name:' + name, JSON.stringify({
      address,
      hourly,
      updatedBy: who,
      updatedAt: nowIso,
    }));
  } catch (e) {
    console.error('[employee-addresses PATCH] KV write failed:', e && e.message);
    return json({ status: 'error', message: 'Failed to save address.' }, 500);
  }

  return json({ ok: true });
}
