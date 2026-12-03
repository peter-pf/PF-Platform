// Render a daily-report record into a PDF (Uint8Array) and provide the Graph
// helpers that (a) email that PDF to the mailing list and (b) upload it into the
// "Daily Report Output (Test)" SharePoint folder.
//
// ZERO FINANCIALS: this renderer NEVER prints a dollar amount, rate, or cost. It
// only reads the operational fields daily-report.js already stores (hours,
// counts, weather, narrative, maintenance). No pay/$ field is ever referenced.
//
// The three side effects (PDF, email, SharePoint) live here so the endpoint stays
// small and each concern is independently testable.

import { PdfDoc, bytesToBase64, PF, PHOTO_THUMB_W, PHOTO_THUMB_GAP_X, PHOTO_MAX_THUMB_H } from './pdf.js';
import { GRAPH } from './graph.js';

// Convert an ISO date string (YYYY-MM-DD) to the MM/DD/YYYY display format
// required by the PF portal date rule. Storage values and filenames are
// untouched — only displayed dates (PDF header, email narrative) use this.
function fmtDate(s) {
  if (!s) return '';
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return String(s);
  return `${m[2]}/${m[3]}/${m[1]}`;
}

// ---------------------------------------------------------------------------
// 1) RENDER: record -> PDF bytes  (PF-branded: azure header band, azure section
//    chips, Eurostile display font, PF text palette. Layout/aesthetics only --
//    identical fields, identical data contract, ZERO financials.)
// ---------------------------------------------------------------------------
export function renderDailyReportPdf(rec) {
  const doc = new PdfDoc();
  const weather = [rec.precipitation, rec.temp]
    .map((v) => (v != null ? String(v).trim() : ''))
    .filter(Boolean)
    .join(' ');
  // Azure masthead: LEFT = wordmark/tagline/title, RIGHT = labeled job-info block.
  // Derek: put the categories (with text labels) in the header, project number
  // AMONG them (after the named fields). This block replaces the old duplicate
  // Project/Date/Foreman/Weather list that used to sit in the body.
  doc.brandHeader('Daily Field Report', [
    { label: 'Project',    value: rec.projectName || '-' },
    { label: 'Date',       value: fmtDate(rec.date) || '-' },
    { label: 'Superintendent / Foreman', value: rec.foreman || '-' },
    { label: 'Weather',    value: weather || rec.weather || '-' },
    { label: 'Project No', value: rec.projectId || '-' },
  ]);
  doc.spacer(2);

  // ---- production (per-scope table; backward compat: legacy reports render as AP) ----
  doc.heading('Production');
  {
    const SCOPE_LABELS = { ap: 'Aggregate Piers', ri: 'Rigid Inclusions', hp: 'Helical Piles' };
    // Build rows from production array, or fall back to legacy fields as AP
    const prod = Array.isArray(rec.production) && rec.production.length > 0
      ? rec.production
      : (rec.columnsInstalled != null || rec.lfInstalled != null)
        ? [{ scope: 'ap', qty: rec.columnsInstalled, lf: rec.lfInstalled }]
        : [];
    if (prod.length > 0) {
      doc.table(prod.map((p) => ({
        label: SCOPE_LABELS[p.scope] || p.scope,
        value: [
          p.qty != null ? `${p.qty} qty` : null,
          p.lf  != null ? `${p.lf} LF`   : null,
        ].filter(Boolean).join('  |  ') || '-',
      })), { valueW: 180 });
    } else {
      doc.table([{ label: 'Production', value: '-' }], { valueW: 130 });
    }
  }

  // ---- crew (name + cost code + PD marker; hours/time-in/out removed from PDF per Derek 10/28)
  //      perDiem (Beta) PD marker added 11/24; costCode added to PDF 2026-12-03 (Brad) ----
  doc.heading('Crew');
  const crew = Array.isArray(rec.crew) ? rec.crew.filter((c) => c && c.name) : [];
  if (crew.length) {
    doc.table(crew.map((c) => {
      const parts = [];
      if (c.costCode) parts.push(c.costCode);
      if (c.perDiem)  parts.push('PD');
      return { label: c.name, value: parts.join(' · ') };
    }));
  } else {
    doc.text('No crew recorded.', { size: 10 });
  }

  // ---- equipment owned + rental (machine + operating hours, no $) ----
  const owned = Array.isArray(rec.equipmentOwned) ? rec.equipmentOwned.filter((e) => e && (e.machine || e.hours != null)) : [];
  const rental = Array.isArray(rec.equipmentRental) ? rec.equipmentRental.filter((e) => e && (e.category || e.hours != null)) : [];
  if (owned.length || rental.length) {
    doc.heading('Equipment');
    const eqRows = [];
    if (owned.length) {
      eqRows.push({ label: 'Owned', value: '' }); // sub-heading row
      for (const e of owned) {
        eqRows.push({ label: e.machine || '-', indent: 12,
          value: (e.hours != null && e.hours !== '') ? `${e.hours} hr` : '' });
      }
    }
    if (rental.length) {
      eqRows.push({ label: 'Rental', value: '' }); // sub-heading row
      for (const e of rental) {
        eqRows.push({ label: e.category || '-', indent: 12,
          value: (e.hours != null && e.hours !== '') ? `${e.hours} hr` : '' });
      }
    }
    doc.table(eqRows, { valueW: 110, subLabels: new Set(['Owned', 'Rental']) });
  }

  // ---- maintenance (category / type / detail; hourAtFailure removed from display R6 per Derek 2026-10-30) --
  // hourAtFailure may exist in old stored records but is omitted from PDF output for all records.
  const maint = Array.isArray(rec.maintenance)
    ? rec.maintenance.filter((m) => m && (m.type || m.item || m.category))
    : [];
  if (maint.length) {
    doc.heading('Maintenance');
    doc.table(maint.map((m) => {
      const bits = [m.type, m.item].filter(Boolean).join(' - ');
      return {
        label: `${m.category || 'General'}: ${bits || '-'}`,
        value: '',
      };
    }));
  }

  // ---- future issues (equipment + description, no $) ----
  const future = Array.isArray(rec.futureIssues)
    ? rec.futureIssues.filter((f) => f && (f.equipment || f.description))
    : [];
  if (future.length) {
    doc.heading('Future Maintenance / Issues');
    for (const f of future) {
      const line = f.equipment ? `${f.equipment} - ${f.description || ''}` : (f.description || '-');
      doc.text('- ' + line, { size: 10 });
    }
  }

  // ---- delays (R7: per-entry rows with optional downtimeHours) ----
  doc.heading('Delays');
  // Use delayEntries (new format) if present; fall back to the old plain-text
  // `delays` string for records saved before R7.
  const delayEntries = Array.isArray(rec.delayEntries) && rec.delayEntries.length
    ? rec.delayEntries
    : (rec.delays && rec.delays.trim() ? [{ description: rec.delays.trim(), downtimeHours: null }] : []);
  if (delayEntries.length) {
    let totalDowntime = 0;
    let hasDowntime = false;
    const delayRows = delayEntries.map((d) => {
      const dh = (d.downtimeHours != null && d.downtimeHours !== '') ? Number(d.downtimeHours) : null;
      if (dh != null && isFinite(dh)) { totalDowntime += dh; hasDowntime = true; }
      return {
        label: d.description || '-',
        value: (dh != null && isFinite(dh)) ? `${dh} hr downtime` : '',
      };
    });
    if (hasDowntime) {
      // Round to 2dp (same precision as per-entry lines) so 0.75+0.75=1.5, not 1 or 1.50.
      const totalRounded = Math.round(totalDowntime * 100) / 100;
      delayRows.push({ label: 'Total downtime', value: `${totalRounded} hr` });
    }
    doc.table(delayRows, { valueW: 110 });
  } else {
    doc.text('None reported.', { size: 10 });
  }

  // ---- general site observations (new section 6, between Delays and Safety) ----
  // Backward-compatible: only rendered when the record has the field (old records omit it).
  const obsText = rec.siteObservations && String(rec.siteObservations).trim();
  const sectionPhotos = rec.sectionPhotos && typeof rec.sectionPhotos === 'object'
    ? rec.sectionPhotos : {};
  const obsPhotos = Array.isArray(sectionPhotos['obs_photos']) ? sectionPhotos['obs_photos'] : [];
  if (obsText || obsPhotos.length) {
    doc.heading('General Site Observations');
    if (obsText) doc.text(obsText, { size: 10 });
    if (obsPhotos.length) doc.embedPhotos(obsPhotos);
  }

  // ---- travel (drive-time beta) ----
  // Only rendered when the submitted record contains a non-empty travel array.
  // During beta only admin/partner can submit with travel, so only their reports
  // generate this section. Old records (no travel field) silently skip it.
  // PAYROLL NOTE: OT treatment confirmed as weekly-40 basis (Brad 2026-12-02).
  const travelEntries = Array.isArray(rec.travel) ? rec.travel.filter((t) => t && t.employeeName) : [];
  if (travelEntries.length) {
    const typeLabelMap = { home_to_job: 'Home to Job', job_to_home: 'Job to Home', job_to_job: 'Job to Job' };
    // Build from/to labels — NEVER expose home address; use "Home" for home-end trips.
    // Supports r5 shape (fromType/toType) and r4 shape (type).
    function tripLabels(t) {
      if (t.fromType || t.toType) {
        return {
          from: t.fromType === 'home' ? 'Home' : (t.fromJob || t.fromProjectId || '-'),
          to:   t.toType   === 'home' ? 'Home' : (t.toJob || '-'),
        };
      }
      // r4 fallback
      if (t.type === 'job_to_job')  return { from: t.fromJob || t.fromProjectId || '-', to: t.toJob || '-' };
      if (t.type === 'job_to_home') return { from: t.fromJob || t.fromProjectId || '-', to: 'Home' };
      return { from: 'Home', to: t.toJob || '-' }; // home_to_job
    }
    function tripTypeLabel(t) {
      if (t.fromType || t.toType) {
        if (t.fromType === 'home' && t.toType === 'job')  return 'Home to Job';
        if (t.fromType === 'job'  && t.toType === 'home') return 'Job to Home';
        if (t.fromType === 'job'  && t.toType === 'job')  return 'Job to Job';
      }
      return typeLabelMap[t.type] || t.type || '-';
    }
    doc.heading('Travel (Beta)');
    for (const t of travelEntries) {
      const tl = tripTypeLabel(t);
      const { from: fromLabel, to: toLabel } = tripLabels(t);
      const milesStr = t.routeMiles != null ? `${t.routeMiles} mi` : '?';
      const rawMin   = t.routeMinutes != null ? t.routeMinutes : 0;
      const bufMin   = t.bufferMinutes != null ? t.bufferMinutes : 0;
      const totMin   = t.totalMinutes  != null ? t.totalMinutes  : rawMin + bufMin;
      const totH     = Math.floor(totMin / 60);
      const totM     = totMin % 60;
      const totLabel = `${totH > 0 ? totH + 'h ' : ''}${totM}m`;
      const manualFlag = t.manual ? ' [manual entry]' : '';
      const noteStr    = t.note ? `  Note: ${t.note}` : '';
      const routeStr = (fromLabel !== '-' || toLabel !== '-')
        ? ` (${fromLabel} to ${toLabel})`
        : '';
      doc.table([{
        label: `${t.employeeName} - ${tl}${routeStr}`,
        value: `${milesStr} / ${totLabel}${manualFlag}`,
      }], { valueW: 180 });
      if (noteStr) doc.text(noteStr, { size: 9 });
    }
  }

  // ---- safety ----
  doc.heading('Safety');
  doc.text(rec.safety && rec.safety.trim() ? rec.safety : 'None reported.', { size: 10 });

  // ---- work completed narrative ----
  doc.heading('Work Completed');
  doc.text(rec.workCompleted && rec.workCompleted.trim() ? rec.workCompleted : 'No narrative provided.', { size: 10 });

  // ---- site photos: embedded grid when sectionPhotos present, else name list ----
  // sectionPhotos['photos'] (or ['bottom']) holds [{data, w, h}] entries where
  // data is a JPEG or RGB-PNG data URL.  Records without sectionPhotos fall back
  // to the legacy name-only listing so existing saved reports still render fine.
  // NOTE: sectionPhotos was already resolved above for the observations block.
  const attach = Array.isArray(rec.attachments) ? rec.attachments.filter((a) => a && (a.name || a.itemId)) : [];
  const embeddedPhotos = Array.isArray(sectionPhotos['photos'] || sectionPhotos['bottom'])
    ? (sectionPhotos['photos'] || sectionPhotos['bottom'])
    : [];

  if (embeddedPhotos.length) {
    doc.heading('Site Photos');
    doc.embedPhotos(embeddedPhotos);
  }

  // Non-photo attachments (GUHMA, hand logs, predrill markup, etc.) always listed
  // by name since their bytes are in SharePoint, not in the record.
  // Exclude 'photos' and 'obs_photos' from the text list when they are embedded.
  const otherAttach = attach.filter((a) => a.bucket !== 'photos' && a.bucket !== 'obs_photos');
  // For site photo attachments without embedded data (legacy records): list by name.
  const unembeddedPhotoAttach = embeddedPhotos.length
    ? []
    : attach.filter((a) => a.bucket === 'photos');

  if (otherAttach.length || unembeddedPhotoAttach.length) {
    doc.heading('Attachments (in SharePoint)');
    for (const a of [...unembeddedPhotoAttach, ...otherAttach]) {
      const bkt = a.bucket === 'guhma'      ? 'GUHMA Data'
                : a.bucket === 'handlogs'   ? 'Hand Logs'
                : a.bucket === 'photos'     ? 'Site Photo'
                : a.bucket === 'predrill'   ? 'Predrill Markup'
                : a.bucket === 'obs_photos' ? 'Observation Photo'
                : '';
      doc.text('- ' + (a.name || a.itemId) + (bkt ? `  [${bkt}]` : ''), { size: 10 });
    }
  }

  // ---- footer note ----
  doc.spacer(12);
  doc.rule(0.8, PF.border);
  const gen = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
  doc.text(`Generated by the PF Platform on submit - ${gen}. Field operations record - no financial data.`,
    { size: 8, color: PF.muted });

  return doc.toBytes();
}

// A safe, short filename component (letters/digits/-/_ only).
export function safeComponent(v, fallback) {
  const s = String(v == null ? '' : v).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 60);
  return s || fallback;
}

// Sanitize a project NAME for a SharePoint filename: strip only the characters
// SharePoint/OneDrive forbid ( \ / : * ? " < > | ) plus control chars; KEEP
// spaces and hyphens (Derek wants the readable project name). Collapse repeat
// whitespace, trim, and drop any leading/trailing dots (SharePoint dislikes
// leading/trailing dots + spaces). Bounded length. Never empty.
export function safeProjectName(v, fallback) {
  let s = String(v == null ? '' : v)
    .replace(/[\\/:*?"<>|]/g, '')     // SharePoint-illegal characters
    .replace(/[\x00-\x1f]/g, '')       // control chars
    .replace(/\s+/g, ' ')              // collapse whitespace
    .trim()
    .replace(/^\.+/, '').replace(/\.+$/, '') // no leading/trailing dots
    .trim()
    .slice(0, 80)
    .trim();
  return s || (fallback || 'Project');
}

// Derek's filename convention: "YY-MMDD-<Project Name>-Daily Report.pdf".
//   YY-MMDD is derived from the report DATE (e.g. 2026-10-21 -> 26-1021).
//   <Project Name> is the readable, SharePoint-safe project name (spaces/hyphens kept).
//   "-Daily Report" suffix distinguishes from Site Readiness PDFs in the same folder.
// conflictBehavior 'rename' on upload gives same-day duplicates a numeric suffix.
export function pdfFilename(rec) {
  const iso = /^\d{4}-\d{2}-\d{2}/.test(String(rec.date || ''))
    ? String(rec.date).slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const [yyyy, mm, dd] = iso.split('-');
  const datePart = `${yyyy.slice(2)}-${mm}${dd}`;               // YY-MMDD
  const name = safeProjectName(rec.projectName || rec.projectId, 'Project');
  return `${datePart}-${name}-Daily Report.pdf`;
}

// ---------------------------------------------------------------------------
// 2) EMAIL: Graph sendMail as peter@ with the PDF as a base64 attachment
// ---------------------------------------------------------------------------
// The app-only Graph token (client_credentials) carries the Mail.Send APPLICATION
// role, so we may send AS a specific mailbox via /users/{upn}/sendMail.
export const MAIL_FROM = 'peter@pierfoundations.com';

export async function sendReportEmail(env, token, { recipients, subject, bodyText, pdfBytes, filename }) {
  const toRecipients = recipients.map((addr) => ({ emailAddress: { address: addr } }));
  const message = {
    subject,
    body: { contentType: 'Text', content: bodyText },
    toRecipients,
    attachments: [{
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: filename,
      contentType: 'application/pdf',
      contentBytes: bytesToBase64(pdfBytes),
    }],
  };
  const url = `${GRAPH}/users/${encodeURIComponent(MAIL_FROM)}/sendMail`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, saveToSentItems: true }),
  });
  // Graph sendMail returns 202 Accepted with an empty body on success.
  if (resp.status !== 202) {
    let detail = '';
    try { detail = (await resp.text()).slice(0, 300); } catch (e) { /* ignore */ }
    throw new Error('sendMail failed ' + resp.status + (detail ? ' ' + detail : ''));
  }
  return true;
}

// A short plain-text email body summarizing the report (NO $).
export function buildEmailBody(rec) {
  const lines = [];
  lines.push(`Daily field report for ${rec.projectName || rec.projectId || 'project'} on ${fmtDate(rec.date) || rec.date || ''}.`);
  lines.push('');
  lines.push(`Superintendent / Foreman: ${rec.foreman || '-'}`);
  const weather = [rec.precipitation, rec.temp].filter(Boolean).join('  ') || rec.weather || '-';
  lines.push(`Weather: ${weather}`);
  // Production — per-scope; backward compat: legacy reports read as AP
  {
    const SCOPE_SHORT = { ap: 'AP', ri: 'RI', hp: 'HP' };
    const pArr = Array.isArray(rec.production) && rec.production.length > 0
      ? rec.production
      : (rec.columnsInstalled != null || rec.lfInstalled != null)
        ? [{ scope: 'ap', qty: rec.columnsInstalled, lf: rec.lfInstalled }]
        : [];
    const pStr = pArr.map((p) => {
      const parts = [];
      if (p.qty != null) parts.push(`${p.qty} qty`);
      if (p.lf  != null) parts.push(`${p.lf} LF`);
      return `${SCOPE_SHORT[p.scope] || p.scope}: ${parts.join(', ') || '-'}`;
    }).join('; ');
    lines.push(`Production: ${pStr || '-'}`);
  }
  const crewAll = Array.isArray(rec.crew) ? rec.crew.filter((c) => c && c.name) : [];
  const crewN = crewAll.length;
  const pdCrew = crewAll.filter((c) => c.perDiem);
  // Build per-crew detail line with cost code when present
  const crewDetail = crewAll.map((c) => c.costCode ? `${c.name} (${c.costCode})` : c.name).join(', ');
  lines.push(`Crew on site: ${crewN}${pdCrew.length ? ` (${pdCrew.length} per diem: ${pdCrew.map((c) => c.name).join(', ')})` : ''}${crewN ? ` — ${crewDetail}` : ''}`);
  // R7: delayEntries replaces the plain delays string; fall back to legacy field.
  const emailDelays = Array.isArray(rec.delayEntries) && rec.delayEntries.length
    ? rec.delayEntries
    : (rec.delays && rec.delays.trim() ? [{ description: rec.delays.trim(), downtimeHours: null }] : []);
  if (emailDelays.length) {
    let totalDowntime = 0;
    let hasDowntime = false;
    const parts = emailDelays.map((d) => {
      const dh = (d.downtimeHours != null && d.downtimeHours !== '') ? Number(d.downtimeHours) : null;
      if (dh != null && isFinite(dh)) { totalDowntime += dh; hasDowntime = true; }
      const suffix = (dh != null && isFinite(dh)) ? ` (${dh} hr downtime)` : '';
      return (d.description || '').trim().slice(0, 200) + suffix;
    });
    lines.push('Delays:');
    parts.forEach((p) => lines.push('  - ' + p));
    if (hasDowntime) {
      const totalRounded = Math.round(totalDowntime * 100) / 100;
      lines.push(`  Total downtime: ${totalRounded} hr`);
    }
  }
  if (rec.safety && rec.safety.trim()) lines.push(`Safety: ${rec.safety.trim().slice(0, 200)}`);
  // Travel (drive-time beta) — only included when the record has travel entries.
  // NEVER expose home addresses — use "Home" for home-end trips.
  // Supports r5 shape (fromType/toType) and r4 shape (type).
  const emailTravel = Array.isArray(rec.travel) ? rec.travel.filter((t) => t && t.employeeName) : [];
  if (emailTravel.length) {
    const typeLabelMap2 = { home_to_job: 'Home to Job', job_to_home: 'Job to Home', job_to_job: 'Job to Job' };
    function emailTripLabels(t) {
      if (t.fromType || t.toType) {
        return {
          from: t.fromType === 'home' ? 'Home' : (t.fromJob || t.fromProjectId || '-'),
          to:   t.toType   === 'home' ? 'Home' : (t.toJob || '-'),
          tl:   t.fromType === 'home' ? 'Home to Job' : (t.toType === 'home' ? 'Job to Home' : 'Job to Job'),
        };
      }
      return {
        from: t.type === 'job_to_job' || t.type === 'job_to_home' ? (t.fromJob || t.fromProjectId || '-') : 'Home',
        to:   t.type === 'job_to_job' || t.type === 'home_to_job' ? (t.toJob || '-') : 'Home',
        tl:   typeLabelMap2[t.type] || t.type || '-',
      };
    }
    lines.push('Travel (beta):');
    for (const t of emailTravel) {
      const { from: fromLabel, to: toLabel, tl } = emailTripLabels(t);
      const totMin = t.totalMinutes != null ? t.totalMinutes : ((t.routeMinutes || 0) + (t.bufferMinutes || 0));
      const totH   = Math.floor(totMin / 60);
      const totM   = totMin % 60;
      const dur    = `${totH > 0 ? totH + 'h ' : ''}${totM}m`;
      lines.push(`  - ${t.employeeName}: ${tl} (${fromLabel} to ${toLabel}) - ${t.routeMiles != null ? t.routeMiles + ' mi' : '?'}, ${dur}${t.manual ? ' [manual]' : ''}`);
    }
  }
  lines.push('');
  lines.push('The full report is attached as a PDF. This is an automated message from the PF Platform.');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 3) SHAREPOINT: upload the PDF into the fixed "Daily Report Output (Test)" folder
// ---------------------------------------------------------------------------
// The target folder drive-item id is FIXED on the server (env or the known test
// id). The client NEVER supplies a drive id, path, or item id — same "not an open
// proxy" posture as field-upload.js. A daily-report PDF is well under 4MB so a
// simple PUT ...:/content upload is sufficient (no upload session needed).
export async function uploadReportPdf(env, token, folderId, filename, pdfBytes) {
  const driveId = encodeURIComponent(env.SP_DRIVE_ID);
  const url = `${GRAPH}/drives/${driveId}/items/${encodeURIComponent(folderId)}:/${encodeURIComponent(filename)}:/content?@microsoft.graph.conflictBehavior=rename`;
  const resp = await fetch(url, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/pdf' },
    body: pdfBytes,
  });
  if (resp.status !== 200 && resp.status !== 201) {
    let detail = '';
    try { detail = (await resp.text()).slice(0, 300); } catch (e) { /* ignore */ }
    throw new Error('SharePoint upload failed ' + resp.status + (detail ? ' ' + detail : ''));
  }
  const item = await resp.json();
  return { id: item.id, name: item.name, webUrl: item.webUrl, size: item.size };
}
