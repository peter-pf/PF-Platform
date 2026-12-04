#!/usr/bin/env bash
# tools/pf_field_deploy.sh — Guarded deployer for the pf-field Cloudflare Pages project.
#
# WHY THIS EXISTS
#   On 2026-12-04 pf-field was accidentally deployed from the worktree ROOT instead
#   of the field/ subdirectory.  That deployment:
#     1. Exposed internal/, meeting-minutes/, docs/, deploy.sh and CHANGELOG with no auth.
#     2. Left functions/ buried at field/functions/ so CF Pages ignored them — every
#        route returned 200 HTML instead of 401.
#   The accidental deployment stayed reachable at its *.pages.dev URL even after a
#   correct redeploy, requiring manual deletion via the CF API.
#
# WHAT THIS SCRIPT DOES
#   1. Verifies the target directory is a real field portal tree (field/functions/_middleware.js
#      must exist — that file is the entire auth layer; its absence means you're in the wrong dir).
#   2. Deploys from <worktree>/field/ only (never from the worktree root or repo root).
#   3. After deploy, checks that both:
#        a. The production domain (field.pierfoundations.com) returns 401 on a protected API.
#        b. The new *.pf-field.pages.dev deployment URL returns 401 on the same API.
#   4. If EITHER check fails: deletes the new deployment via the CF API and exits non-zero.
#      A rogue deployment that exposes unguarded routes is worse than a failed deploy.
#
# USAGE
#   source /home/aiciv/.env           # exports CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID
#   export CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
#
#   # From any directory — pass the worktree root as argument:
#   OMP_NUM_THREADS=1 GOMAXPROCS=1 bash tools/pf_field_deploy.sh /home/aiciv/pf-worktrees/field-drivetime-20261203
#
#   # Dry run (no real deploy, just gate checks):
#   DRY_RUN=1 bash tools/pf_field_deploy.sh /home/aiciv/pf-worktrees/field-drivetime-20261203
#
# REQUIRED ENV
#   CLOUDFLARE_API_TOKEN    — CF API token with Pages:Edit permission
#   CLOUDFLARE_ACCOUNT_ID   — CF account ID
#
# CONSTANTS (edit here if project names change)
PROJECT_NAME="pf-field"
BRANCH="field-portal-20261020"
PROD_DOMAIN="field.pierfoundations.com"
PROBE_PATH="/api/field-projects"       # must return 401 for unauthenticated requests
EXPECTED_STATUS="401"

set -euo pipefail

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
err()  { echo "[pf_field_deploy] ERROR: $*" >&2; }
info() { echo "[pf_field_deploy] $*"; }
die()  { err "$*"; exit 1; }

http_status() {
  curl -s -o /dev/null -w "%{http_code}" --max-time 15 "$1"
}

cf_delete_deployment() {
  local deploy_id="$1"
  info "Deleting rogue deployment ${deploy_id} via CF API ..."
  local url="https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/pages/projects/${PROJECT_NAME}/deployments/${deploy_id}"
  local resp
  resp=$(curl -s -X DELETE "$url" \
    -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
    -H "Content-Type: application/json" \
    --data '{"force":true}')
  local ok
  ok=$(echo "$resp" | python3 -c "import json,sys; d=json.load(sys.stdin); print(d.get('success','false'))" 2>/dev/null || echo "false")
  if [ "$ok" = "True" ] || [ "$ok" = "true" ]; then
    info "Deployment ${deploy_id} deleted."
  else
    err "CF API delete may have failed. Response: ${resp}"
  fi
}

# ---------------------------------------------------------------------------
# Parse arguments
# ---------------------------------------------------------------------------
WORKTREE="${1:-}"
if [ -z "$WORKTREE" ]; then
  die "Usage: $0 <worktree-root>  (e.g. /home/aiciv/pf-worktrees/field-drivetime-20261203)"
fi
WORKTREE="$(realpath "$WORKTREE")"
FIELD_DIR="${WORKTREE}/field"

# ---------------------------------------------------------------------------
# Gate 1: required env vars
# ---------------------------------------------------------------------------
[ -n "${CLOUDFLARE_API_TOKEN:-}"  ] || die "CLOUDFLARE_API_TOKEN is not set. Run: source /home/aiciv/.env && export CLOUDFLARE_API_TOKEN"
[ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ] || die "CLOUDFLARE_ACCOUNT_ID is not set. Run: source /home/aiciv/.env && export CLOUDFLARE_ACCOUNT_ID"

# ---------------------------------------------------------------------------
# Gate 2: worktree structure guard
# ---------------------------------------------------------------------------
info "Gate: checking worktree structure at ${WORKTREE} ..."
[ -d "$FIELD_DIR" ] || die "field/ directory not found under ${WORKTREE}. Is this a valid field portal worktree?"
MIDDLEWARE="${FIELD_DIR}/functions/_middleware.js"
if [ ! -f "$MIDDLEWARE" ]; then
  die "GUARD FAILED: ${MIDDLEWARE} does not exist.
  This file IS the authentication layer — its absence means you are deploying from the wrong
  directory or the auth layer has been accidentally deleted. Refusing to deploy.
  Correct path: deploy from <worktree>/field/ where functions/_middleware.js exists."
fi
info "Gate: found ${MIDDLEWARE} — correct deploy directory confirmed."

# ---------------------------------------------------------------------------
# Dry-run shortcircuit
# ---------------------------------------------------------------------------
if [ "${DRY_RUN:-0}" = "1" ]; then
  info "DRY_RUN=1 — skipping actual wrangler deploy."
  info "Would run: (cd ${FIELD_DIR} && npx wrangler pages deploy . --project-name ${PROJECT_NAME} --branch ${BRANCH})"
  info "Would check: ${PROD_DOMAIN}${PROBE_PATH} → ${EXPECTED_STATUS}"
  info "Would check: <new-deploy-url>${PROBE_PATH} → ${EXPECTED_STATUS}"
  info "Dry run complete — all gates passed."
  exit 0
fi

# ---------------------------------------------------------------------------
# Deploy (always from FIELD_DIR, never from worktree root)
# ---------------------------------------------------------------------------
info "Deploying from ${FIELD_DIR} to ${PROJECT_NAME} branch ${BRANCH} ..."
DEPLOY_OUTPUT=$(
  cd "$FIELD_DIR"
  npx wrangler pages deploy . \
    --project-name "$PROJECT_NAME" \
    --branch "$BRANCH" \
    --commit-dirty=true \
    2>&1
)
echo "$DEPLOY_OUTPUT"

# Extract the *.pages.dev URL from wrangler output
PREVIEW_URL=$(echo "$DEPLOY_OUTPUT" | grep -oP 'https://[a-f0-9]+\.pf-field\.pages\.dev' | tail -1)
if [ -z "$PREVIEW_URL" ]; then
  die "Could not extract deployment preview URL from wrangler output. Manual verification required."
fi
DEPLOY_SHORT_ID=$(echo "$PREVIEW_URL" | grep -oP '[a-f0-9]+(?=\.pf-field\.pages\.dev)')
info "New deployment: ${DEPLOY_SHORT_ID} — ${PREVIEW_URL}"

# ---------------------------------------------------------------------------
# Gate 3: 401 check on BOTH production domain and new deployment URL
# ---------------------------------------------------------------------------
info "Gate: checking 401 on production domain ${PROD_DOMAIN}${PROBE_PATH} ..."
PROD_STATUS=$(http_status "https://${PROD_DOMAIN}${PROBE_PATH}")
info "  ${PROD_DOMAIN}${PROBE_PATH} → HTTP ${PROD_STATUS}"

info "Gate: checking 401 on new deployment ${PREVIEW_URL}${PROBE_PATH} ..."
PREVIEW_STATUS=$(http_status "${PREVIEW_URL}${PROBE_PATH}")
info "  ${PREVIEW_URL}${PROBE_PATH} → HTTP ${PREVIEW_STATUS}"

# Fetch full deployment ID (not just the short URL prefix) for deletion if needed
FULL_DEPLOY_ID=$(
  curl -s "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/pages/projects/${PROJECT_NAME}/deployments?per_page=1" \
    -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" | \
  python3 -c "import json,sys; d=json.load(sys.stdin)['result'][0]; print(d['id'])" 2>/dev/null || echo ""
)

AUTH_OK=1
if [ "$PROD_STATUS" != "$EXPECTED_STATUS" ]; then
  err "Production domain ${PROD_DOMAIN}${PROBE_PATH} returned HTTP ${PROD_STATUS}, expected ${EXPECTED_STATUS}."
  AUTH_OK=0
fi
if [ "$PREVIEW_STATUS" != "$EXPECTED_STATUS" ]; then
  err "New deployment ${PREVIEW_URL}${PROBE_PATH} returned HTTP ${PREVIEW_STATUS}, expected ${EXPECTED_STATUS}."
  err "This likely means the deploy was from the wrong directory and functions/ was not found by CF Pages."
  AUTH_OK=0
fi

if [ "$AUTH_OK" = "0" ]; then
  err "Auth gate FAILED. Deleting the rogue deployment to prevent unauthenticated exposure."
  if [ -n "$FULL_DEPLOY_ID" ]; then
    cf_delete_deployment "$FULL_DEPLOY_ID"
  else
    err "Could not resolve full deployment ID — delete manually via CF dashboard."
  fi
  die "Deploy aborted and deployment deleted. Investigate the auth failure before retrying."
fi

info "Auth gate PASSED — both production and preview URLs return 401 for unauthenticated requests."
info "Deployment ${DEPLOY_SHORT_ID} is live and secure."
