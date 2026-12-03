// field/functions/lib/fo-project-addresses.js
//
// DRIVE-TIME BETA: Bundled project (jobsite) addresses for route computation.
//
// SOURCE: Extracted from platform/data/project-master.json (the authoritative
// per-job address maintained by the platform team). Contains 35 of 37 active
// field projects. The two without addresses (26-026 POET, 26-029 Anderson Twp)
// require a KV override — admin sets them via /api/drive-time/addresses.
//
// WHY BUNDLED (not live from API):
//   The drive-time endpoint must resolve an address without round-tripping to
//   the platform. Addresses change rarely (new projects appear on the platform,
//   not day-to-day). KV overrides cover the gaps and corrections without a deploy.
//
// LOOKUP: use projectAddress(projectId) below — checks KV override first, then
// this static table, then returns null (triggers a clear fallback message, not crash).
//
// DATA FRESHNESS: Updated when new projects are added to project-master.json on
// the platform. Run `node tools/extract-project-addresses.js` to regenerate.
// (Tool TBD — for now, update this file manually when new jobs go active.)

// Source: platform/data/project-master.json (extracted 2026-12-03)
// 35 of 37 real projects have a usable address.
export const FO_PROJECT_ADDRESSES = [
  { number: '25-015', address: '536 S Main Street South Bend, IN 46601' },
  { number: '25-022', address: '511 West Town Street, Franklinton, OH 43215' },
  { number: '25-026', address: 'S 8th St & Walnut St, Noblesville, IN 46060' },
  { number: '25-027', address: '1302 Indiana Ave, Indianapolis, IN 46202' },
  { number: '26-001', address: 'Talbott Rd and Locust Street, Wright Patterson AFB, OH 45433' },
  { number: '26-002', address: '2373 W 300 N, Shelbyville, IN 46176' },
  { number: '26-003', address: '6400 Herman Ave, Cleveland, OH 44102' },
  { number: '26-004', address: '28th and Charlevoix St, Grand Rapids, MI 49546' },
  { number: '26-005', address: '401 Kapik Road, Hernando, MS 38632' },
  { number: '26-006', address: '842 East Dickman Road, Battle Creek, MI 49014' },
  { number: '26-007', address: '416 Dr Martin Luther King Jr Blvd, South Bend, IN 46601' },
  { number: '26-008', address: '51 Locust St, Terre Haute, IN 47807' },
  { number: '26-009', address: '4330 N Michigan Rd, Indianapolis, IN 46208' },
  { number: '26-010', address: '550 Riverfront Lane, Columbus, OH 43201' },
  { number: '26-011', address: '1010 E Georgia St, Indianapolis, IN 46202' },
  { number: '26-012', address: '3838 E Washington St, Indianapolis, IN 46204' },
  { number: '26-013', address: 'Westfield Boulevard & Park Street, Westfield, IN 46074' },
  { number: '26-014', address: '125 Sears Street, Dayton, OH 45402' },
  { number: '26-015', address: '250 North Union Street, Westfield, IN 46074' },
  { number: '26-016', address: '4011 Filager Road, Batavia, OH 45103' },
  // 26-017 Molto Canal Point Bldg C: project-master has road name only + city_state "Winchester, OH" (Canal Winchester, OH per geocode). Street number unknown; KV override if routing is off.
  { number: '26-017', address: 'Robinett Way, Canal Winchester, OH 43110' },
  { number: '26-018', address: '535 West Sixth St, Perrysburg, OH 43551' },
  { number: '26-019', address: '9328 Pippin Rd, Cincinnati, OH 45231' },
  { number: '26-020', address: '20 S Red Bank Rd, Evansville, IN 47712' },
  { number: '26-021', address: '5231 Claybrooke Commons Dr, Indianapolis, IN 46237' },
  { number: '26-022', address: '2905 S 33rd St, Oskaloosa, IA 52577' },
  { number: '26-023', address: '1902 McKinnie Ave, Fort Wayne, IN 46808' },
  { number: '26-024', address: '175 CR 1073, Hyden, KY 41749' },
  { number: '26-025', address: '7950 Rockville Rd, Indianapolis, IN 46214' },
  // 26-026: no address in project-master. Use KV override via /api/drive-time/addresses.
  { number: '26-027', address: 'Grand Park Blvd, Westfield, IN 46074' },
  { number: '26-028', address: '2500 Airport Drive, Columbus, OH 43219' },
  // 26-029: no address in project-master. Use KV override via /api/drive-time/addresses.
  { number: '26-030', address: '240 W Front St, Traverse City, MI 49684' },
  { number: '26-031', address: '4330 N Michigan Rd, Indianapolis, IN 46208' },
  { number: '26-032', address: '909 Pratt St, Crown Point, IN 46307' },
  { number: '26-033', address: '2233 N Bank Dr, Columbus, OH 43220' },
];

// Build a lookup map keyed by project number for O(1) access.
const _addrMap = {};
for (const p of FO_PROJECT_ADDRESSES) {
  _addrMap[String(p.number).trim().toLowerCase()] = p.address;
}

// Look up the bundled address for a project number.
// Returns the address string or null.
export function bundledProjectAddress(projectId) {
  if (!projectId) return null;
  return _addrMap[String(projectId).trim().toLowerCase()] || null;
}
