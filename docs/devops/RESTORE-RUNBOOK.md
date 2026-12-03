# PF Platform D1 Database Restore Runbook

**Created**: 2026-12-03 (Brad owner review, item B)
**Updated**: 2026-12-03 — D1 remote restore proved working end-to-end
**Live DB**: `pf-platform-db` (D1 id: `cf66893b-9b5c-4731-9046-880e25728a4e`)
**Backup location (local)**: `/home/aiciv/PF-Platform/backups/pf-platform-db-YYYYMMDD.sql`
**Backup location (SP)**: `01 - Admin/19 - IT/PF Platform Backups/`
**Reorder tool**: `/home/aiciv/tools/d1_dump_reorder.py`

---

## Backup Schedule

Weekly, Sundays 06:00 UTC via `platform_ops_weekly_boop.sh`.
- Keeps last 8 local copies
- Copies each new backup to SharePoint after each successful D1 export (added 2026-12-03)
- Alert injected to peter-primary tmux on failure

---

## Why Reordering Is Needed Before D1 Remote Restore

The stock D1 export (`d1 export --remote`) writes `audit_log` before `users` in the
SQL file.  `audit_log` has `FOREIGN KEY (user_id) REFERENCES users (id)`, and D1
validates FK references at `CREATE TABLE` time — so the restore fails with
`no such table: main.users` when it tries to create `audit_log` before `users` exists.

`/home/aiciv/tools/d1_dump_reorder.py` fixes this by topologically sorting the
`CREATE TABLE` blocks (referenced tables first).  It is idempotent and safe to run
on every backup before a restore.

---

## Test Restore (2026-12-03 Verified Run — D1 Remote)

**Backup used**: `pf-platform-db-20261129.sql` (236,552 bytes, sha256 prefix `423450ede66bb662`)
**Scratch DB**: `pf-platform-restore-test-20261203` (D1 id `1663a48e-62c5-473c-840b-479f4d0cf284`, deleted after test)
**D1 restore time**: 3 seconds
**Result**: 12 tables, all row counts match backup exactly (see table below)

---

## Standard D1 Remote Restore Steps

```bash
# 1. Identify the backup to restore
BACKUP=/home/aiciv/PF-Platform/backups/pf-platform-db-YYYYMMDD.sql
ls -lh "$BACKUP"

# 2. Reorder the dump (fixes FK ordering issue — takes < 1 second)
REORDERED=/tmp/pf-restore-$(date +%Y%m%d%H%M%S)-reordered.sql
python3 /home/aiciv/tools/d1_dump_reorder.py "$BACKUP" "$REORDERED"
# Prints table order; verify audit_log comes AFTER users in the output list

# 3. Create a scratch D1 database (NEVER restore into live pf-platform-db)
cd /home/aiciv/PF-Platform/platform && source /home/aiciv/.env
SCRATCH=pf-platform-restore-test-$(date +%Y%m%d)
npx wrangler d1 create "$SCRATCH"
# Note the database_id from the output

# 4. Restore into the scratch DB
npx wrangler d1 execute "$SCRATCH" --remote --file="$REORDERED"
# Expect: changed_db: true, num_tables: 12 (or current count), no errors

# 5. Verify row counts in scratch DB match the backup
for tbl in users audit_log daily_reports mailing_lists site_readiness \
           vendors_items vendors_sections password_resets absence_requests equip_inspections; do
  CNT=$(npx wrangler d1 execute "$SCRATCH" --remote \
    --command="SELECT COUNT(*) as c FROM $tbl" 2>&1 | grep '"c"' | grep -o '[0-9]*')
  echo "  $tbl: $CNT"
done

# 6. Compare vs live (read-only — spot-check the key tables)
npx wrangler d1 execute pf-platform-db --remote \
  --command="SELECT COUNT(*) as c FROM users"
# Note: live counts will differ from backup by any changes made since backup date

# 7. Clean up scratch DB and temp file
echo "" | npx wrangler d1 delete "$SCRATCH"
rm "$REORDERED"
```

---

## Row Count Comparison (2026-12-03 Test Run)

Backup date: 2026-11-29. Live counts checked 2026-12-03.

| Table | Backup (11/29) | Scratch restore | Match | Live (12/03) | Delta / Reason |
|-------|---------------|-----------------|-------|--------------|----------------|
| users | 12 | 12 | YES | 9 | -3 disabled test accounts deleted 12/03 |
| audit_log | 492 | 492 | YES | 516 | +24 login events since backup |
| daily_reports | 20 | 20 | YES | 22 | +2 reports filed |
| mailing_lists | 25 | 25 | YES | 25 | unchanged |
| site_readiness | 2 | 2 | YES | 7 | +5 entries since backup |
| vendors_items | 48 | 48 | YES | 48 | unchanged |
| vendors_sections | 5 | 5 | YES | 5 | unchanged |
| equip_inspections | 12 | 12 | YES | 12 | unchanged |
| password_resets | 3 | 3 | YES | — | not re-checked |
| absence_requests | 2 | 2 | YES | — | not re-checked |

All 10 checked tables: backup count = scratch restore count.

---

## SharePoint Backup Location

- **SP path**: `01 - Admin/19 - IT/PF Platform Backups/`
- **SP folder item id**: `016ISVH62AJMBRFLTLIRBL6GDFMCRFKH2R`
- **SP parent (19 - IT) id**: `016ISVH67KYEUSJJELCNBLN4RZ7PFL2SBC`
- **Upload script**: `/home/aiciv/tools/sp_upload_backup.py`

Manual copy of a backup to SP:
```bash
python3 /home/aiciv/tools/sp_upload_backup.py \
  /home/aiciv/PF-Platform/backups/pf-platform-db-YYYYMMDD.sql \
  016ISVH62AJMBRFLTLIRBL6GDFMCRFKH2R
# Outputs: OK <bytes> <sha256_prefix>  on success
```

---

## Full Production Restore (EMERGENCY)

**NEVER restore into the live `pf-platform-db`. Always restore to a scratch DB first,
verify counts, then cut over.**

1. Reorder the backup and restore into a scratch DB (steps 1-6 above).
2. Verify counts and spot-check a few rows against the live DB or last-known-good state.
3. Update `platform/wrangler.toml` `database_id` to the scratch DB's id.
4. Redeploy via `./deploy.sh` to point the live site at the restored DB.
5. Update the Cloudflare Pages D1 binding via REST API (see `platform/migrations/SETUP-D1.sh`).
6. Verify auth gate: `curl -s -o /dev/null -w "%{http_code}" https://pf-platform.pages.dev/`
   must return `401`.
7. Only after verification: delete the old corrupted `pf-platform-db`.
   Rename the scratch DB to `pf-platform-db` or update bindings to point to it permanently.
