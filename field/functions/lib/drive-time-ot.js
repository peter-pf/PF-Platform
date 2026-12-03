// Drive-Time OT Computation Library (drive-time-ot.js)
//
// Pure functions — no Cloudflare runtime deps. Import from weekly endpoint or tests.
//
// OT RULES (Brad 2026-12-03, supersedes earlier spec):
//
//  1. DAILY ONSITE: Onsite hours over 8 in a day are OT at 1.5x.
//     Example: onsite 7am–5pm = 10h → 8h straight + 2h daily OT.
//
//  2. DRIVE TIME: Paid at straight time. Does NOT count toward the daily 8h.
//     Example: drive 4h + onsite 6h = 10h all straight, 0 OT.
//
//  3. WEEKLY 40h THRESHOLD: Once straight-time hours (onsite ≤8/day PLUS all drive)
//     reach 40 in a PF week (Sunday 12am–Saturday 11:59pm), every further hour is OT.
//     Example: 40h of straight time reached on Friday, then 2h drive home = 2h OT.
//
//  4. NO DOUBLE-COUNT: Hours already OT under the daily rule are excluded from the
//     weekly 40h accumulator. Daily OT hours don't count toward the 40.
//
//  5. ORDER WITHIN A DAY: Onsite first, then drive (by convention when order unknown).
//     "If order isn't known, count onsite first, then drive." — Brad 2026-12-03.
//
//  6. HOURLY ONLY: Salaried employees excluded from OT computation entirely.
//
// WEEK BOUNDS:
//   PF week = Sunday 12:00am to Saturday 11:59pm.
//   weekKey = ISO date of the Sunday ("2026-11-22").

// ---------------------------------------------------------------------------
// weekBounds(isoDate)
// Given any ISO date string, return the Sunday–Saturday PF week it falls in.
// Returns: { weekKey, startDate, endDate } all as "YYYY-MM-DD" strings.
// Returns null for invalid input.
// ---------------------------------------------------------------------------
export function weekBounds(isoDate) {
  // Parse as UTC noon to avoid DST boundary issues
  const d = new Date(String(isoDate || '') + 'T12:00:00Z');
  if (isNaN(d.getTime())) return null;

  const dow = d.getUTCDay(); // 0 = Sunday, 1 = Monday, …, 6 = Saturday
  const sunday = new Date(d);
  sunday.setUTCDate(d.getUTCDate() - dow);  // move back to Sunday
  const saturday = new Date(sunday);
  saturday.setUTCDate(sunday.getUTCDate() + 6);

  const weekKey    = sunday.toISOString().slice(0, 10);    // "YYYY-MM-DD" of Sunday
  const startDate  = weekKey;
  const endDate    = saturday.toISOString().slice(0, 10);

  return { weekKey, startDate, endDate };
}

// ---------------------------------------------------------------------------
// computeWeeklyOt(dayList) → OtResult
//
// dayList: Array of { onsiteHours: number, driveHours: number }
//          sorted chronologically (by report date, earliest first).
//          driveHours = sum of all travel entry totalMinutes / 60 for that day.
//
// Returns OtResult:
//   {
//     onsiteStraight: number,  // onsite hours paid straight (capped at 8/day, then ≤40 weekly)
//     onsiteDailyOt:  number,  // onsite hours over 8/day → daily OT
//     driveStraight:  number,  // drive hours paid straight (before weekly-40 threshold)
//     weeklyFortyOt:  number,  // hours over 40 weekly straight-time threshold → weekly OT
//     totalStraight:  number,  // onsiteStraight + driveStraight
//     totalOt:        number,  // onsiteDailyOt + weeklyFortyOt
//     totalHours:     number,  // all hours worked: onsite + drive (straight + OT combined)
//   }
// ---------------------------------------------------------------------------
export function computeWeeklyOt(dayList) {
  // Weekly accumulator: running total of STRAIGHT-TIME hours.
  // Capped at 40 (we stop incrementing once threshold is reached).
  let weeklyAccum    = 0;
  let onsiteStraight = 0;
  let onsiteDailyOt  = 0;
  let driveStraight  = 0;
  let weeklyFortyOt  = 0;

  for (const day of Array.isArray(dayList) ? dayList : []) {
    const onsite = (typeof day.onsiteHours === 'number' && day.onsiteHours >= 0)
      ? day.onsiteHours : 0;
    const drive  = (typeof day.driveHours  === 'number' && day.driveHours  >= 0)
      ? day.driveHours  : 0;

    // --- Daily OT from onsite ---
    // Onsite hours over 8 in a day → daily OT; not entered into the weekly accumulator.
    const dayStraightOnsite = Math.min(onsite, 8);
    const dayDailyOt        = Math.max(0, onsite - 8);
    onsiteDailyOt += dayDailyOt;

    // --- Run onsite straight through the weekly 40h accumulator ---
    // Order: onsite first (rule 5).
    {
      const add = dayStraightOnsite;
      const remaining = Math.max(0, 40 - weeklyAccum);
      const straight  = Math.min(add, remaining);  // portion that stays straight
      const ot        = add - straight;             // portion that crosses 40h
      onsiteStraight += straight;
      weeklyFortyOt  += ot;
      weeklyAccum     = Math.min(weeklyAccum + add, 40);
    }

    // --- Run drive through the weekly 40h accumulator ---
    {
      const add = drive;
      const remaining = Math.max(0, 40 - weeklyAccum);
      const straight  = Math.min(add, remaining);
      const ot        = add - straight;
      driveStraight  += straight;
      weeklyFortyOt  += ot;
      weeklyAccum     = Math.min(weeklyAccum + add, 40);
    }
  }

  // Round to 2 decimal places to avoid floating-point noise
  function r2(n) { return Math.round(n * 100) / 100; }

  const totalStraight = onsiteStraight + driveStraight;
  const totalOt       = onsiteDailyOt  + weeklyFortyOt;
  const totalHours    = totalStraight   + totalOt;

  return {
    onsiteStraight: r2(onsiteStraight),
    onsiteDailyOt:  r2(onsiteDailyOt),
    driveStraight:  r2(driveStraight),
    weeklyFortyOt:  r2(weeklyFortyOt),
    totalStraight:  r2(totalStraight),
    totalOt:        r2(totalOt),
    totalHours:     r2(totalHours),
  };
}
