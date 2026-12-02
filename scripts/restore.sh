#!/usr/bin/env bash
# restore.sh — rebuild the OpenFlare control plane from a backup archive.
#
# What this restores: the postgres control-plane database, the worker
# bundle/asset stores, and the installer state (env file, secrets, rendered
# configs). What it does NOT restore: cell-local data (KV/D1/R2/queues) —
# that layer is outside the backup scope by design; workers re-publish
# their desired state but their cell-side state starts empty.
#
# Usage:
#   sudo ./scripts/restore.sh /path/to/openflare-backup-....tar.gz
#
# The procedure is deliberately linear and noisy: a restore is a disaster
# event, so every step announces itself and the script stops at the first
# ambiguity instead of guessing.
set -euo pipefail

die() { echo "restore: error: $*" >&2; exit 1; }
info() { echo "restore: $*" >&2; }

ARCHIVE="${1:-}"
[ -n "$ARCHIVE" ] || die "usage: $0 <backup-archive.tar.gz>"
[ -f "$ARCHIVE" ] || die "archive not found: $ARCHIVE"
[ "$(id -u)" -eq 0 ] || die 'must run as root (writes the config root and drives docker)'
command -v docker >/dev/null || die 'docker is required'
docker info >/dev/null 2>&1 || die 'docker daemon is not reachable'

CONFIG_ROOT="${OPENFLARE_CONFIG_ROOT:-/var/lib/openflare}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

# ---------- stage ----------
WORK="$(mktemp -d /tmp/openflare-restore.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT
info "extracting ${ARCHIVE}"
tar -xzf "$ARCHIVE" -C "$WORK" || die 'archive extraction failed — not a valid backup archive'
[ -f "$WORK/manifest.json" ] || die 'manifest.json missing — not an openflare backup archive'
[ -f "$WORK/plane.pgdump" ] || die 'plane.pgdump missing — archive is incomplete'
info "archive manifest: $(tr -d '\n ' <"$WORK/manifest.json" | head -c 200)"

# ---------- installer state ----------
if [ -d "$CONFIG_ROOT" ] && [ -n "$(ls -A "$CONFIG_ROOT" 2>/dev/null)" ]; then
  die "${CONFIG_ROOT} is not empty — refusing to overwrite an existing install.
  Move it aside first if you are certain:  mv ${CONFIG_ROOT} ${CONFIG_ROOT}.old"
fi
info "restoring installer state into ${CONFIG_ROOT}"
mkdir -p "$CONFIG_ROOT"
if [ -d "$WORK/state" ]; then
  cp -a "$WORK/state/." "$CONFIG_ROOT/"
else
  die 'archive has no state/ directory — the installer secrets would be lost'
fi
chmod 700 "$CONFIG_ROOT" 2>/dev/null || true

# ---------- boot postgres only ----------
info 'starting postgres (only) for the database restore'
cd "$CONFIG_ROOT" 2>/dev/null || cd "$REPO_ROOT"
COMPOSE_FILE="${CONFIG_ROOT}/docker-compose.yml"
[ -f "$COMPOSE_FILE" ] || COMPOSE_FILE="${REPO_ROOT}/docker-compose.all-in-one.yml"
[ -f "$COMPOSE_FILE" ] || die 'no compose file found in the restored state or the checkout'

# shellcheck disable=SC1091
set -a; . "${CONFIG_ROOT}/.env" 2>/dev/null || die "no .env in restored state — cannot boot"; set +a

docker compose --project-name openflare -f "$COMPOSE_FILE" up -d postgres
info 'waiting for postgres to accept connections'
for i in $(seq 1 30); do
  if docker compose --project-name openflare -f "$COMPOSE_FILE" exec -T postgres pg_isready -U vrt >/dev/null 2>&1; then
    break
  fi
  [ "$i" = 30 ] && die 'postgres did not become ready'
  sleep 2
done

# ---------- database restore ----------
# The dump carries every plane table. Restore into the empty database the
# postgres container created on first boot; --clean is NOT used because the
# target is already empty and a clean pass would fight the schema bootstrap
# ordering for zero benefit.
info 'restoring the control-plane database (this can take minutes for large installs)'
cat "$WORK/plane.pgdump" | docker compose --project-name openflare -f "$COMPOSE_FILE" exec -T postgres \
  pg_restore -U vrt -d vrt_plane --no-owner --no-privileges --exit-on-error \
  || die 'pg_restore failed — the database is in an unknown state; inspect before retrying'

# ---------- content-addressed stores ----------
info 'restoring bundle/asset volumes'
for pair in bundles:plane-bundles assets:plane-assets; do
  src_name="${pair%%:*}"
  vol="openflare_${pair##*:}"
  if [ -d "$WORK/$src_name" ] && [ -n "$(ls -A "$WORK/$src_name" 2>/dev/null)" ]; then
    docker volume create "$vol" >/dev/null
    docker run --rm -v "$vol":/dest -v "$WORK/$src_name":/src:ro alpine:3 \
      sh -c 'cp -a /src/. /dest/' || die "failed to restore $src_name volume"
    info "  $src_name volume restored"
  else
    info "  $src_name empty in archive — skipping (fresh-install shape)"
  fi
done

# ---------- full stack ----------
info 'starting the full stack'
docker compose --project-name openflare -f "$COMPOSE_FILE" up -d

cat <<OUT

restore: control plane restored from $(basename "$ARCHIVE")

Verify before opening traffic:
  1. console login works and workers/cells are listed
  2. cells reconnect: watch 'docker logs openflare-cell-controller-1' for a
     successful snapshot pull (the signing secret inside the backup is the
     same one cells trust — that is why it had to be in the archive)
  3. cell endpoints re-register: the all-in-one cell-init does this on boot;
     REMOTE cells keep their registry rows from the database restore
  4. run one manual backup now: the restore is the beginning of a new
     backup chain, not part of the old one

Remember what was NOT restored: cell-local KV/D1/R2/queue state is empty.
Workers redeploy their configuration but their data starts fresh.
OUT
