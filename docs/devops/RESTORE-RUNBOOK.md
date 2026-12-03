# PF Platform D1 Database Restore Runbook

**Created**: 2026-12-03 (Brad owner review, item B — "Sure lets practice one")
**Live DB**: `pf-platform-db` (D1 id: `cf66893b-9b5c-4731-9046-880e25728a4e`)
**Backup location (local)**: `/home/aiciv/PF-Platform/backups/pf-platform-db-YYYYMMDD.sql`
**Backup location (SP)**: `01 - Admin/19 - IT/PF Platform Backups/`

---

## Backup Schedule

Weekly, Sundays 06:00 UTC via `platform_ops_weekly_boop.sh`.
- Keeps last 8 local copies
- Copies each new backup to SharePoint (added 2026-12-03)
- Alert injected to peter-primary tmux on failure

---

## Test Restore (2026-12-03 Verified Run)

**Backup used**: `pf-platform-db-20261129.sql` (236,552 bytes, sha256 prefix `423450ede66bb662`)
**Scratch DB name**: `pf-platform-restore-test-20261203`
**Method**: Local SQLite (Python `sqlite3` module) — D1 remote blocked on FK ordering in backup

**Timing**: 0.2 seconds for full restore to local SQLite

**Step-by-step**:

```bash
# 1. Identify latest backup
ls -lt /home/aiciv/PF-Platform/backups/pf-platform-db-*.sql | head -1

# 2. Restore to local SQLite (fast, no FK ordering issues)
python3 - <<'PYEOF'
import sqlite3, os
BACKUP = "/home/aiciv/PF-Platform/backups/pf-platform-db-YYYYMMDD.sql"
LOCAL_DB = "/tmp/pf-platform-restore-test-YYYYMMDD.db"
if os.path.exists(LOCAL_DB): os.unlink(LOCAL_DB)
con = sqlite3.connect(LOCAL_DB)
with open(BACKUP) as f: con.executescript(f.read())
con.commit()
# Verify counts
cur = con.cursor()
cur.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
for (t,) in cur.fetchall():
    if not t.startswith('_'):
        cur.execute(f"SELECT COUNT(*) FROM {t}")
        print(f"{t}: {cur.fetchone()[0]}")
con.close()
PYEOF

# 3. Compare counts vs live (read-only)
cd /home/aiciv/PF-Platform/platform && source /home/aiciv/.env
npx wrangler d1 execute pf-platform-db --remote --command="
  SELECT 'users' as t, COUNT(*) FROM users
  UNION ALL SELECT 'audit_log', COUNT(*) FROM audit_log
  UNION ALL SELECT 'daily_reports', COUNT(*) FROM daily_reports"

# 4. Clean up local file
rm /tmp/pf-platform-restore-test-YYYYMMDD.db
```

**Note on D1 remote restore**: The D1 `--file` restore fails with FK ordering errors
because the backup exports `audit_log` before `users` (audit_log has FK to users).
Local SQLite handles this correctly via `executescript()` which defers FK checks.
If D1 remote restore is ever needed, reverse the CREATE TABLE order in the SQL first.

---

## Row Count Comparison (2026-12-03 Test)

| Table | Backup (11/29) | Live (12/03) | Delta / Reason |
|-------|---------------|--------------|----------------|
| users | 12 | 9 | -3 disabled test accounts deleted (12/03 owner review) |
| audit_log | 492 | 516 | +24 login/session events since backup |
| daily_reports | 20 | 22 | +2 reports filed since backup |
| mailing_lists | 25 | 25 | unchanged |
| site_readiness | 2 | 7 | +5 new site readiness entries |
| vendors_items | 48 | 48 | unchanged |
| vendors_sections | 5 | 5 | unchanged |
| equip_inspections | 12 | 12 | unchanged |
| absence_requests | 2 | (not checked) | — |

---

## SharePoint Backup Location

- **SP path**: `01 - Admin/19 - IT/PF Platform Backups/`
- **SP folder item id**: `016ISVH62AJMBRFLTLIRBL6GDFMCRFKH2R`
- **SP parent (19 - IT) id**: `016ISVH67KYEUSJJELCNBLN4RZ7PFL2SBC`
- **Upload script**: `/home/aiciv/tools/sp_upload_backup.py`

Manual copy of a specific backup:
```bash
python3 /home/aiciv/tools/sp_upload_backup.py \
  /home/aiciv/PF-Platform/backups/pf-platform-db-YYYYMMDD.sql \
  016ISVH62AJMBRFLTLIRBL6GDFMCRFKH2R
# Outputs: OK <bytes> <sha256_prefix>  on success
```

---

## Full Production Restore (EMERGENCY)

**NEVER restore to the live `pf-platform-db`. Always restore to a scratch DB first.**

If the live database is corrupted and production restore is required:
1. Create a new D1 database:
   ```bash
   cd /home/aiciv/PF-Platform/platform && source /home/aiciv/.env
   npx wrangler d1 create pf-platform-db-restored-YYYYMMDD
   ```
2. Restore using local SQLite to verify first (see above)
3. For D1 remote: fix FK ordering in the SQL by moving all CREATE TABLE statements
   to precede their referencing tables (users before audit_log)
4. Update `wrangler.toml` `database_id` to point to the new DB
5. Redeploy via `./deploy.sh`
6. Update the Cloudflare Pages binding via REST API (see `platform/migrations/SETUP-D1.sh`)
7. Verify auth gate returns 401
8. Only after verification: delete the old corrupted DB
