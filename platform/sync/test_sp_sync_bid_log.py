#!/usr/bin/env python3
"""
Unit test for extract_bid_log section-header filtering in sp-sync.py.
Runs OFFLINE — no Graph calls, no SharePoint download.

Verifies that section-divider rows with "Project Information" / "Project Name"
in the name column (C) or "Bidding Information" / "Invite Date" in the
invite-date column (P) are skipped and never appear in the output.

Run: python3 sync/test_sp_sync_bid_log.py   (cwd = platform/ or anywhere)
"""
import os
import sys
import io
import datetime

HERE = os.path.dirname(os.path.abspath(__file__))

# ---- Build a minimal in-memory XLSX that mimics the bid log structure --------
# Columns used by extract_bid_log (1-indexed):
#   col 2  = number
#   col 3  = name  (the gating field)
#   col 16 = invite_date
#   col 27 = gc_name
# Row 7 is the first row the extractor reads.

try:
    import openpyxl
except ImportError:
    print("SKIP: openpyxl not installed")
    sys.exit(0)


def _make_workbook():
    """Return bytes of an xlsx workbook with the 'Agg Pier Bid Log' sheet."""
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Agg Pier Bid Log"

    # Rows 1-6: ignored by extractor (it starts at row 7)
    ws.cell(row=1, column=1, value="Bid Log")

    # Row 7: first real bid — should be INCLUDED
    ws.cell(row=7, column=2, value="25-001")
    ws.cell(row=7, column=3, value="Acme Warehouse")
    ws.cell(row=7, column=16, value=datetime.datetime(2026, 1, 15))
    ws.cell(row=7, column=27, value="Ajax Construction")

    # Row 8: section header pair row 1 — name == "Project Information" — EXCLUDED
    ws.cell(row=8, column=3, value="Project Information")
    ws.cell(row=8, column=16, value="Bidding Information")
    ws.cell(row=8, column=27, value="General Contractor Contact Information")

    # Row 9: section header pair row 2 — name == "Project Name" — EXCLUDED
    ws.cell(row=9, column=3, value="Project Name")
    ws.cell(row=9, column=16, value="Invite Date")
    ws.cell(row=9, column=27, value="General Contractor")

    # Row 10: another real bid — should be INCLUDED
    ws.cell(row=10, column=2, value="26-002")
    ws.cell(row=10, column=3, value="Beta Apartments")
    ws.cell(row=10, column=16, value=datetime.datetime(2026, 6, 1))
    ws.cell(row=10, column=27, value="Beta GC")

    # Row 11: invite_date == "Bidding Information" but name != section header — EXCLUDED
    # (edge-case: catches a row that only has the invite-date sentinel)
    ws.cell(row=11, column=3, value="Some Other Text")
    ws.cell(row=11, column=16, value="Bidding Information")

    # Row 12: second real bid section — should be INCLUDED
    ws.cell(row=12, column=2, value="26-003")
    ws.cell(row=12, column=3, value="Gamma Senior Living")
    ws.cell(row=12, column=16, value=datetime.datetime(2026, 9, 10))
    ws.cell(row=12, column=27, value="Gamma GC")

    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _run_extract(xlsx_bytes):
    """Run extract_bid_log via a temporary file (matches what sp-sync.py does)."""
    import tempfile

    # Dynamically load extract_bid_log from sp-sync.py without running main()
    import importlib.util
    spec = importlib.util.spec_from_file_location(
        "sp_sync", os.path.join(HERE, "sp-sync.py"))
    mod = importlib.util.module_from_spec(spec)
    # Patch out side-effect imports that need environment variables
    # (extract_bid_log only needs openpyxl, which is available)
    spec.loader.exec_module(mod)

    with tempfile.NamedTemporaryFile(suffix=".xlsx", delete=False) as tmp:
        tmp.write(xlsx_bytes)
        tmp_path = tmp.name
    try:
        result = mod.extract_bid_log(tmp_path)
    finally:
        os.unlink(tmp_path)
    return result


passed = 0
failed = 0
fails = []


def check(label, condition, detail=""):
    global passed, failed, fails
    if condition:
        passed += 1
        print(f"  PASS  {label}")
    else:
        failed += 1
        fails.append(label)
        print(f"  FAIL  {label}" + (f" — {detail}" if detail else ""))


print("Building test workbook...")
xlsx = _make_workbook()
print("Running extract_bid_log on test workbook...")
result = _run_extract(xlsx)
bids = result["bids"]

bid_names = [b["name"] for b in bids]
print(f"  Extracted {len(bids)} bid(s): {bid_names}")
print()

# --- assertions ---------------------------------------------------------------
check("Exactly 3 real bids extracted",
      len(bids) == 3,
      f"got {len(bids)}: {bid_names}")

check("'Acme Warehouse' present (row 7, first real bid)",
      "Acme Warehouse" in bid_names)

check("'Beta Apartments' present (row 10, second real bid)",
      "Beta Apartments" in bid_names)

check("'Gamma Senior Living' present (row 12, third real bid)",
      "Gamma Senior Living" in bid_names)

check("'Project Information' NOT in output (name-match filter)",
      "Project Information" not in bid_names)

check("'Project Name' NOT in output (name-match filter)",
      "Project Name" not in bid_names)

check("'Some Other Text' NOT in output (invite_date sentinel filter)",
      "Some Other Text" not in bid_names)

check("No bid has invite_date == 'Bidding Information'",
      not any(b.get("invite_date") == "Bidding Information" for b in bids))

check("No bid has invite_date == 'Invite Date'",
      not any(b.get("invite_date") == "Invite Date" for b in bids))

check("result contains expected keys",
      {"bids", "stone_costs", "fy_goals", "sync_time", "source"} <= set(result.keys()))

# ---- summary -----------------------------------------------------------------
print()
print(f"Results: {passed} passed, {failed} failed")
if fails:
    print("Failed checks:", fails)
    sys.exit(1)
else:
    print("All checks passed.")
    sys.exit(0)
