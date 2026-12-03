// Cloudflare Pages Function — POST /api/drive-time
//
// Computes a drive-time estimate between two points (home-to-job, job-to-home,
// or job-to-job) using the Google Maps Routes API. All route computation happens
// SERVER-SIDE; the API key NEVER reaches the client.
//
// BETA GATE:
//   The KV key `drive_time_beta_v1` controls who can call this endpoint.
//   - absent / 'admin_partner': ONLY admin and partner may call it. All other
//     roles (business_dev, field_ops, hr) get 403 regardless of URL knowledge.
//   - 'all': all authenticated roles may call it (post-Brad go-live).
//   The gate is enforced here IN ADDITION to the middleware RBAC gate so the
//   endpoint fails closed even if the middleware area map changes.
//
// RBAC: field_ops area in auth.js (all authenticated roles pass the middleware).
//       The beta gate restricts to admin/partner only by default.
//
// REQUEST BODY (new interface — preferred):
//   {
//     fromType:     'home' | 'job',  // starting point type
//     fromJob:      string,          // project number when fromType='job'
//     toType:       'home' | 'job',  // ending point type
//     toJob:        string,          // project number when toType='job'
//     employeeName: string,          // used to look up home address in KV
//   }
// REQUEST BODY (legacy interface — still accepted):
//   {
//     travelType:   'home_to_job' | 'job_to_home' | 'job_to_job',
//     employeeName: string,
//     toJob:        string,      // job for home_to_job and (old) job_to_home
//     fromJob:      string,      // origin project (job_to_home new + job_to_job)
//     toProjectId:  string,      // alias for toJob
//     fromProjectId: string,     // alias for fromJob
//   }
//
// RESPONSE (success):
//   {
//     ok: true,
//     routeMiles: number,       // e.g. 42.3
//     routeMinutes: number,     // raw Google drive time (no buffer)
//     bufferMinutes: number,    // 30 for home trips, 0 for job_to_job
//     totalMinutes: number,     // routeMinutes + bufferMinutes
//     fromAddress: string,      // address used for origin ("Home" for home-end trips)
//     toAddress: string,        // address used for destination ("Home" for home-end trips)
//     cached: boolean,
//   }
//
// RESPONSE (fallback):
//   {
//     ok: false,
//     fallback: true,
//     reason: 'no_api_key' | 'no_home_address' | 'no_job_address' | 'google_error' | 'no_route',
//   }
//
// KV KEYS CONSUMED:
//   drive_time_beta_v1               — beta gate flag ('admin_partner' | 'all' | absent)
//   employee_home_addr:name:{name}   — private home address (set via field/drive-time-admin.html)
//   project_addresses_v1             — JSON {projectId: {address, ...}} admin overrides
//                                      for the 2 projects missing from bundled data, and
//                                      corrections to incorrect bundled addresses
// Home addresses are NEVER returned. fromAddress/toAddress use "Home" for the
// employee-home end of a trip; job addresses are returned as resolved strings.

import { requireArea }          from '../lib/auth.js';
import { fetchRoute }            from '../lib/drive-time-router.js';
import { bundledProjectAddress } from '../lib/fo-project-addresses.js';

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

const VALID_TYPES = { home_to_job: 1, job_to_home: 1, job_to_job: 1 };

// Look up the KV beta flag. Returns 'admin_partner' (default) or 'all'.
async function betaFlag(kv) {
  if (!kv) return 'admin_partner';
  try {
    const v = await kv.get('drive_time_beta_v1');
    if (v && String(v).trim().toLowerCase() === 'all') return 'all';
  } catch (e) {
    // KV unavailable — fail safe to restricted mode
    console.warn('[drive-time] KV read of beta flag failed:', e && e.message);
  }
  return 'admin_partner';
}

// Look up a project address. Checks the KV override first, then fo-projects-data.js.
// Returns the address string or null.
async function projectAddress(projectId, kv) {
  if (!projectId) return null;

  // 1) KV override
  if (kv) {
    try {
      const raw = await kv.get('project_addresses_v1');
      if (raw) {
        const map = JSON.parse(raw);
        if (map && typeof map === 'object') {
          const entry = map[String(projectId).trim()];
          if (entry && entry.address && String(entry.address).trim()) {
            return String(entry.address).trim();
          }
        }
      }
    } catch (e) {
      console.warn('[drive-time] KV project_addresses read failed:', e && e.message);
    }
  }

  // 2) Bundled fo-project-addresses.js (35 of 37 real projects, sourced from
  //    platform/data/project-master.json). KV overrides cover the remaining 2.
  const bundled = bundledProjectAddress(projectId);
  if (bundled && bundled.trim()) return bundled.trim();

  return null;
}

// Look up an employee's home address from KV. Tries uid first, then name.
// Returns the address string or null.
async function homeAddress(employeeName, kv) {
  if (!kv || !employeeName) return null;
  const name = String(employeeName).trim();
  try {
    // Try by name (the admin screen stores by display name key)
    const raw = await kv.get('employee_home_addr:name:' + name);
    if (raw) {
      const entry = JSON.parse(raw);
      if (entry && entry.address && String(entry.address).trim()) {
        return String(entry.address).trim();
      }
    }
  } catch (e) {
    console.warn('[drive-time] KV home address read failed:', e && e.message);
  }
  return null;
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const session = context.data && context.data.session;

  // Middleware RBAC gate (field_ops area = admin/partner/business_dev/field_ops).
  const denied = requireArea(session, 'field_ops');
  if (denied) return denied;

  const kv = env && env.PF_SCHEDULE;

  // Beta gate: only admin/partner may call this endpoint unless the KV flag
  // is 'all' (post-go-live). business_dev, field_ops, hr all get 403 by default.
  const flag = await betaFlag(kv);
  if (flag !== 'all') {
    const role = session && session.role;
    if (role !== 'admin' && role !== 'partner') {
      return json({ status: 'forbidden', message: 'Drive-time beta is not yet enabled.' }, 403);
    }
  }

  // Parse and validate request body.
  let body;
  try {
    const text = await request.text();
    if (!text || text.length > 4096) return json({ status: 'error', message: 'Invalid request.' }, 400);
    body = JSON.parse(text);
  } catch {
    return json({ status: 'error', message: 'Invalid JSON.' }, 400);
  }

  const employeeName   = s(body && body.employeeName, 300);
  // Accept new interface (fromType/toType) or legacy (travelType).
  const rawFromType    = s(body && body.fromType, 20).toLowerCase();
  const rawToType      = s(body && body.toType,   20).toLowerCase();
  let   travelType     = s(body && body.travelType, 50);
  // Derive travelType from fromType/toType when not provided directly.
  let usingNewInterface = false;
  if (!VALID_TYPES[travelType] && rawFromType && rawToType) {
    if (rawFromType === 'home' && rawToType === 'job')  { travelType = 'home_to_job'; usingNewInterface = true; }
    else if (rawFromType === 'job' && rawToType === 'home') { travelType = 'job_to_home'; usingNewInterface = true; }
    else if (rawFromType === 'job' && rawToType === 'job')  { travelType = 'job_to_job';  usingNewInterface = true; }
  }
  // Accept toJob/fromJob with backward-compat aliases.
  const toProjectId   = s((body && body.toJob) || (body && body.toProjectId), 50);
  const fromProjectId = s((body && body.fromJob) || (body && body.fromProjectId), 50);

  if (!VALID_TYPES[travelType]) {
    return json({ status: 'error', message: 'travelType must be home_to_job, job_to_home, or job_to_job.' }, 400);
  }
  // Validate required project fields per travel type.
  if (travelType === 'job_to_job') {
    if (!fromProjectId) return json({ status: 'error', message: 'fromJob is required for job_to_job.' }, 400);
    if (!toProjectId)   return json({ status: 'error', message: 'toJob is required for job_to_job.' }, 400);
  } else if (travelType === 'home_to_job') {
    if (!toProjectId) return json({ status: 'error', message: 'toJob is required for home_to_job.' }, 400);
  } else {
    // job_to_home: new interface uses fromJob; old interface uses toJob (convention).
    const jobPid = usingNewInterface ? fromProjectId : toProjectId;
    if (!jobPid) return json({ status: 'error', message: 'fromJob is required for job_to_home.' }, 400);
  }

  const apiKey = (env && env.GOOGLE_MAPS_API_KEY) || null;

  // Resolve addresses based on travel type.
  let origin, destination;
  // fromAddress/toAddress are what we return to the client. For home-end trips
  // we return the string "Home" so the actual home address never leaves the server.
  let fromAddress, toAddress;

  if (travelType === 'job_to_job') {
    if (!fromProjectId) {
      return json({ status: 'error', message: 'fromJob is required for job_to_job.' }, 400);
    }
    origin      = await projectAddress(fromProjectId, kv);
    destination = await projectAddress(toProjectId, kv);

    if (!origin) {
      return json({ ok: false, fallback: true, reason: 'no_job_address',
        missingProject: fromProjectId });
    }
    if (!destination) {
      return json({ ok: false, fallback: true, reason: 'no_job_address',
        missingProject: toProjectId });
    }
    fromAddress = origin;
    toAddress   = destination;
  } else {
    // home_to_job or job_to_home: one end is the employee's home address.
    // For home_to_job: job is destination = toProjectId.
    // For job_to_home with new interface: job is origin = fromProjectId.
    // For job_to_home with old interface: job is in toProjectId (old convention).
    const jobProjectId = (travelType === 'job_to_home' && usingNewInterface) ? fromProjectId : toProjectId;
    const jobAddr  = await projectAddress(jobProjectId, kv);
    const homeAddr = await homeAddress(employeeName, kv);

    if (!homeAddr) {
      return json({ ok: false, fallback: true, reason: 'no_home_address' });
    }
    if (!jobAddr) {
      return json({ ok: false, fallback: true, reason: 'no_job_address',
        missingProject: jobProjectId });
    }

    if (travelType === 'home_to_job') {
      origin      = homeAddr;
      destination = jobAddr;
      fromAddress = 'Home';   // never expose home address to client
      toAddress   = jobAddr;
    } else {
      // job_to_home
      origin      = jobAddr;
      destination = homeAddr;
      fromAddress = jobAddr;
      toAddress   = 'Home';   // never expose home address to client
    }
  }

  // Call the router (Google Maps API + KV cache).
  const result = await fetchRoute(origin, destination, apiKey, kv);

  if (!result.ok) {
    // Surface fallback reason; never surface the Google error details.
    return json({ ok: false, fallback: true, reason: result.reason });
  }

  // Apply buffer: +30 min for home trips, 0 for job_to_job.
  const bufferMinutes = (travelType === 'job_to_job') ? 0 : 30;
  const totalMinutes  = result.routeMinutes + bufferMinutes;

  return json({
    ok: true,
    routeMiles:    result.routeMiles,
    routeMinutes:  result.routeMinutes,
    bufferMinutes,
    totalMinutes,
    fromAddress,
    toAddress,
    cached: result.cached,
  });
}
