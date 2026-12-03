// Cloudflare Pages Function — GET /api/project-addresses + PATCH /api/project-addresses
//
// Admin-only endpoint that reads and writes project (jobsite) address overrides
// for the drive-time beta. The spec correction notes that 35 of 37 projects in
// LIVE_PROJECTS already carry a full address in fo-projects-data.js. This endpoint
// lets admins fill gaps and correct addresses without a code deploy.
//
// STORAGE:
//   KV key: `project_addresses_v1`
//   Value: JSON map { projectId: { address, updatedBy, updatedAt } }
//   This is a SINGLE KV blob (all project overrides in one object) because:
//   - There are at most ~40 active projects at any time
//   - Concurrent writes are rare (admin-only, one admin at a time)
//   - A single get/put is simpler and cheaper than per-project keys
//
// RBAC: user_admin area (admin ONLY).
//
// GET  /api/project-addresses
//   Returns { ok: true, overrides: { projectId: { address, updatedBy, updatedAt } } }
//
// PATCH /api/project-addresses
//   Body: { projectId: string, address: string }
//   Sets or clears the override address for the named project.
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

const KV_KEY = 'project_addresses_v1';

export async function onRequestGet(context) {
  const { env } = context;
  const session = context.data && context.data.session;

  const denied = requireArea(session, 'user_admin');
  if (denied) return denied;

  const kv = env && env.PF_SCHEDULE;
  let overrides = {};
  if (kv) {
    try {
      const raw = await kv.get(KV_KEY);
      if (raw) overrides = JSON.parse(raw) || {};
    } catch (e) {
      console.warn('[project-addresses GET] KV read failed:', e && e.message);
    }
  }

  return json({ ok: true, overrides });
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

  const projectId = s(body && body.projectId, 50).trim();
  const address   = s(body && body.address, 500).trim();

  if (!projectId) {
    return json({ status: 'error', message: 'projectId is required.' }, 400);
  }

  const who    = (session && (session.uid || session.name)) || 'admin';
  const nowIso = new Date().toISOString();

  // Read-modify-write (single blob). Admin-only write, low concurrency risk.
  let overrides = {};
  try {
    const raw = await kv.get(KV_KEY);
    if (raw) overrides = JSON.parse(raw) || {};
  } catch (e) {
    console.warn('[project-addresses PATCH] KV read failed:', e && e.message);
    // Continue with an empty map — the write will create a fresh one
  }

  if (!address) {
    // Clear the override for this project
    delete overrides[projectId];
  } else {
    overrides[projectId] = { address, updatedBy: who, updatedAt: nowIso };
  }

  try {
    await kv.put(KV_KEY, JSON.stringify(overrides));
  } catch (e) {
    console.error('[project-addresses PATCH] KV write failed:', e && e.message);
    return json({ status: 'error', message: 'Failed to save address.' }, 500);
  }

  return json({ ok: true });
}
