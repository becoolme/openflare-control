#!/usr/bin/env bash
# End-to-end drill of the in-panel update mechanism against real Docker.
#
# Simulates four releases of the all-in-one deployment using tiny nginx-based
# images in a local registry, then drives the REAL updater image through:
#   scenario 1: happy-path upgrade v1.0.0 -> v1.1.0 (external env pinning,
#               required-config manifest preflight, reconcile hook, staged
#               rollout, backup, self-refresh helper, content verification)
#   scenario 2: runtime crash upgrade v1.1.0 -> v1.2.0 (vrt-host image exits
#               immediately) expecting FAILED job + automatic rollback to
#               v1.1.0 with services, env pin and generated config reconciled
#   scenario 3: v1.3.0 declares a new required env key and config file that are
#               intentionally absent, expecting fail-closed preflight with no
#               backup, checkout, env write or service mutation
#
# Everything is namespaced `updater-drill*` — a real deployment on the same
# host is never touched. Usage: bash scripts/updater-drill.sh [--keep]
set -euo pipefail

DRILL_ROOT="${DRILL_ROOT:-/tmp/updater-drill}"
DRILL_AUX="${DRILL_AUX:-/tmp/updater-drill-aux}"
DRILL_CONFIG_ROOT="${DRILL_CONFIG_ROOT:-/tmp/updater-drill-config}"
DRILL_ENV_FILE="$DRILL_CONFIG_ROOT/.env"
REGISTRY_PORT="${DRILL_REGISTRY_PORT:-5555}"
REGISTRY="localhost:${REGISTRY_PORT}"
UPDATER_IMAGE_LOCAL="${UPDATER_IMAGE_LOCAL:-openflare-updater:test}"
KEEP=0
[ "${1:-}" = "--keep" ] && KEEP=1

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() { echo "DRILL FAILED: $*" >&2; exit 1; }

case "$DRILL_CONFIG_ROOT" in
  "$DRILL_ROOT"|"$DRILL_ROOT"/*)
    fail "DRILL_CONFIG_ROOT must be outside DRILL_ROOT"
    ;;
esac

# Container-written state (job files, git refs, backups) is root-owned on
# Linux because the updater runs as root; macOS Docker Desktop maps ownership
# onto the host user and never needs escalation. Escalate only when the host
# offers passwordless sudo (CI runners); residue elsewhere is a loud warning,
# never a drill failure — the scenarios have already been judged by then.
drill_rm_rf() {
  rm -rf "$@" 2>/dev/null && return 0
  if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
    sudo rm -rf "$@" 2>/dev/null && return 0
  fi
  echo "WARNING: drill residue left behind (root-owned): $*" >&2
  return 0
}

teardown() {
  if [ -f "$DRILL_ENV_FILE" ] && [ -f "$DRILL_ROOT/docker-compose.all-in-one.yml" ]; then
    docker compose --project-directory "$DRILL_ROOT" --env-file "$DRILL_ENV_FILE" -f "$DRILL_ROOT/docker-compose.all-in-one.yml" down -v --remove-orphans >/dev/null 2>&1 || true
  fi
  docker rm -f updater-drill-registry >/dev/null 2>&1 || true
  drill_rm_rf "$DRILL_ROOT" "$DRILL_AUX" "$DRILL_CONFIG_ROOT"
}
cleanup() {
  if [ "$KEEP" != "1" ]; then
    teardown
  fi
}
trap cleanup EXIT
teardown  # always start from a clean slate

# ---------------------------------------------------------------- images
say "building drill images"
drill_rm_rf "$DRILL_ROOT" "$DRILL_AUX" "$DRILL_CONFIG_ROOT"
mkdir -p "$DRILL_AUX/img"
cd "$DRILL_AUX/img"

cat > Dockerfile.v100 <<'EOF'
FROM nginx:alpine
RUN printf 'drill-version v1.0.0\n' > /usr/share/nginx/html/index.html
EOF
cat > Dockerfile.v110 <<'EOF'
FROM nginx:alpine
RUN printf 'drill-version v1.1.0\n' > /usr/share/nginx/html/index.html
EOF
cat > Dockerfile.v110crash <<'EOF'
FROM nginx:alpine
RUN printf 'drill-version v1.2.0-broken\n' > /usr/share/nginx/html/index.html
CMD ["sh", "-c", "echo crashing-on-purpose >&2; exit 1"]
EOF

docker build -q -f Dockerfile.v100 -t drill-app:v1.0.0 . >/dev/null
docker build -q -f Dockerfile.v110 -t drill-app:v1.1.0 . >/dev/null
docker build -q -f Dockerfile.v110crash -t drill-app-crash:v1.2.0 . >/dev/null

say "starting local registry on :${REGISTRY_PORT}"
docker run -d --name updater-drill-registry -p "${REGISTRY_PORT}:5000" registry:2 >/dev/null
for i in $(seq 1 30); do
  curl -sf "http://localhost:${REGISTRY_PORT}/v2/" >/dev/null 2>&1 && break
  sleep 0.5
done
curl -sf "http://localhost:${REGISTRY_PORT}/v2/" >/dev/null || fail "registry did not start"

ROLES="plane console host provider sql cell-controller"
for role in $ROLES; do
  docker tag drill-app:v1.0.0 "${REGISTRY}/openflare-${role}:v1.0.0"
  docker tag drill-app:v1.1.0 "${REGISTRY}/openflare-${role}:v1.1.0"
  if [ "$role" = "host" ]; then
    docker tag drill-app-crash:v1.2.0 "${REGISTRY}/openflare-${role}:v1.2.0"
  else
    docker tag drill-app:v1.1.0 "${REGISTRY}/openflare-${role}:v1.2.0"
  fi
  docker tag drill-app:v1.1.0 "${REGISTRY}/openflare-${role}:v1.3.0"
  docker push -q "${REGISTRY}/openflare-${role}:v1.0.0" >/dev/null
  docker push -q "${REGISTRY}/openflare-${role}:v1.1.0" >/dev/null
  docker push -q "${REGISTRY}/openflare-${role}:v1.2.0" >/dev/null
  docker push -q "${REGISTRY}/openflare-${role}:v1.3.0" >/dev/null
done
for v in v1.0.0 v1.1.0 v1.2.0 v1.3.0; do
  docker tag "$UPDATER_IMAGE_LOCAL" "${REGISTRY}/openflare-updater:${v}"
  docker push -q "${REGISTRY}/openflare-updater:${v}" >/dev/null
done

# Prove the daemon itself can pull from localhost:PORT (everything downstream
# depends on this; Docker Desktop / OrbStack forward it correctly).
docker pull -q "${REGISTRY}/openflare-plane:v1.0.0" >/dev/null \
  || fail "daemon cannot pull from localhost:${REGISTRY_PORT} — drill cannot run on this host"

# ---------------------------------------------------------------- drill repo
say "creating drill git repo with four release tags"
mkdir -p "$DRILL_ROOT"
git init -q --bare "$DRILL_ROOT/origin.git"
cd "$DRILL_ROOT"
git init -q
git config user.name drill
git config user.email drill@example.com
# fetch runs inside the updater container, where this path exists
# through the standard /openflare mount; the host never fetches.
git remote add origin /openflare/origin.git
printf '.env\n.updater-state/\norigin.git/\n' > .gitignore

render_compose() {
  local version="$1"
  cat > docker-compose.all-in-one.yml <<EOF
# Drill fixture mimicking the all-in-one release structure.
name: updater-drill
services:
  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: vrt
      POSTGRES_DB: vrt_plane
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD}
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U vrt -d vrt_plane']
      interval: 2s
      timeout: 2s
      retries: 15

  plane:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/openflare-plane:\${OPENFLARE_IMAGE_TAG:-${version}}
    depends_on: [postgres]
    healthcheck:
      test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1/']
      interval: 2s
      timeout: 2s
      retries: 10

  console:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/openflare-console:\${OPENFLARE_IMAGE_TAG:-${version}}
    depends_on: [plane]
    healthcheck:
      test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1/']
      interval: 2s
      timeout: 2s
      retries: 10

  # Mirrors the real release's one-shot init contract: it uses an OpenFlare
  # image, runs once, and runtime services depend on successful completion.
  cell-init:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/openflare-plane:\${OPENFLARE_IMAGE_TAG:-${version}}
    restart: 'no'
    depends_on:
      plane:
        condition: service_healthy
    entrypoint: ['sh', '-c']
    command: ['wget -q -O /dev/null http://plane/']

  vrt-sql:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/openflare-sql:\${OPENFLARE_IMAGE_TAG:-${version}}
    depends_on:
      cell-init:
        condition: service_completed_successfully
    healthcheck:
      test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1/']
      interval: 2s
      timeout: 2s
      retries: 10

  vrt-host:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/openflare-host:\${OPENFLARE_IMAGE_TAG:-${version}}
    depends_on:
      cell-init:
        condition: service_completed_successfully
      vrt-sql:
        condition: service_started
    healthcheck:
      test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1/']
      interval: 2s
      timeout: 2s
      retries: 10

  vrt-provider:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/openflare-provider:\${OPENFLARE_IMAGE_TAG:-${version}}
    depends_on:
      cell-init:
        condition: service_completed_successfully
      vrt-host:
        condition: service_started
    healthcheck:
      test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1/']
      interval: 2s
      timeout: 2s
      retries: 10

  cell-controller:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/openflare-cell-controller:\${OPENFLARE_IMAGE_TAG:-${version}}
    depends_on: [vrt-host]
    healthcheck:
      test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1/']
      interval: 2s
      timeout: 2s
      retries: 10

  updater:
    profiles: ['update']
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/openflare-updater:\${OPENFLARE_IMAGE_TAG:-${version}}
    environment:
      UPDATER_PORT: '8790'
      OPENFLARE_REGISTRY: \${OPENFLARE_REGISTRY:-${REGISTRY}}
      OPENFLARE_REPO_DIR: /openflare
      OPENFLARE_STATE_DIR: /state
      OPENFLARE_CONFIG_ROOT: \${OPENFLARE_CONFIG_ROOT:?set OPENFLARE_CONFIG_ROOT}
      OPENFLARE_ENV_FILE: \${OPENFLARE_ENV_FILE:?set OPENFLARE_ENV_FILE}
      OPENFLARE_UPDATER_TOKEN: \${OPENFLARE_UPDATER_TOKEN:-drill-token-not-used-in-direct-mode-000000}
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - .:/openflare:rw
      - \${OPENFLARE_CONFIG_ROOT:?set OPENFLARE_CONFIG_ROOT}:\${OPENFLARE_CONFIG_ROOT:?set OPENFLARE_CONFIG_ROOT}:rw
      - ./.updater-state:/state
EOF
}

render_reconcile_script() {
  mkdir -p scripts
  cat > scripts/all-in-one-reconcile.mjs <<'EOF'
// Drill reconcile hook: writes only non-secret generated state. The updater
// passes exact locations as flags; secrets are never read or rewritten.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function flagValue(name) {
  const index = process.argv.indexOf(name)
  return index === -1 ? null : process.argv[index + 1]
}
const configRoot = flagValue('--config-root') ?? process.env.OPENFLARE_CONFIG_ROOT
const target = flagValue('--target-version') ?? process.env.OPENFLARE_TARGET_VERSION
if (!configRoot || !target) throw new Error('drill reconcile requires config root and target')
mkdirSync(join(configRoot, 'generated'), { recursive: true })
writeFileSync(join(configRoot, 'generated', 'reconcile-ran'), `${target}\n`, { mode: 0o600 })
EOF
}

render_requirements() {
  local missing="$1"
  local extra_env=''
  local extra_files=''
  if [ "$missing" = "missing" ]; then
    extra_env=',
    { "key": "DRILL_MISSING_ENV" }'
    extra_files=',
    { "path": "generated/missing-config.yml", "profiles": ["update"] }'
  fi
  mkdir -p apps/updater
  cat > apps/updater/release-requirements.json <<EOF
{
  "schemaVersion": 1,
  "requiredEnv": [
    { "key": "OPENFLARE_IMAGE_TAG" },
    { "key": "OPENFLARE_CONFIG_ROOT" },
    { "key": "OPENFLARE_ENV_FILE" },
    { "key": "POSTGRES_PASSWORD", "secret": true },
    { "key": "REDIS_PASSWORD", "secret": true },
    { "key": "PLANE_ADMIN_TOKEN", "secret": true },
    { "key": "PLANE_SIGNING_SECRET", "secret": true },
    { "key": "PLANE_SECRETS_KEY", "secret": true },
    { "key": "CONSOLE_AUTH_PASSWORD", "secret": true },
    { "key": "OPENFLARE_UPDATER_TOKEN", "secret": true, "profiles": ["update"] },
    { "key": "DRILL_UPDATE_CONFIG" }${extra_env}
  ],
  "requiredFiles": [
    { "path": "generated/drill-config.yml", "profiles": ["update"] }${extra_files}
  ],
  "reconcile": {
    "script": "scripts/all-in-one-reconcile.mjs",
    "required": true
  }
}
EOF
}

render_compose v1.0.0
render_reconcile_script
render_requirements present
git add -A
git commit -qm "drill release v1.0.0"
git tag v1.0.0
render_compose v1.1.0
render_reconcile_script
render_requirements present
git add -A
git commit -qm "drill release v1.1.0"
git tag v1.1.0
render_compose v1.2.0
render_reconcile_script
render_requirements present
git add -A
git commit -qm "drill release v1.2.0 (broken vrt-host)"
git tag v1.2.0
render_compose v1.3.0
render_reconcile_script
render_requirements missing
git add -A
git commit -qm "drill release v1.3.0 (unsatisfied required config)"
git tag v1.3.0
git push -q "$DRILL_ROOT/origin.git" --tags "refs/heads/*:refs/heads/*"
git checkout -q --detach refs/tags/v1.0.0

# Authoritative deployment state is deliberately outside the git checkout.
mkdir -p "$DRILL_CONFIG_ROOT/generated"
cat > "$DRILL_ENV_FILE" <<EOF
# authoritative external drill env
OPENFLARE_IMAGE_TAG=v1.0.0
OPENFLARE_CONFIG_ROOT=$DRILL_CONFIG_ROOT
OPENFLARE_ENV_FILE=$DRILL_ENV_FILE
OPENFLARE_REGISTRY=$REGISTRY
POSTGRES_PASSWORD=drillpw
REDIS_PASSWORD=drill-redis-secret
PLANE_ADMIN_TOKEN=drill-plane-admin-token
PLANE_SIGNING_SECRET=drill-plane-signing-secret
PLANE_SECRETS_KEY=drill-plane-secrets-key
CONSOLE_AUTH_PASSWORD=drill-console-password
OPENFLARE_UPDATER_TOKEN=$(openssl rand -hex 32)
COMPOSE_PROFILES=update
DRILL_UPDATE_CONFIG=preserve-this-nonsecret-value
UNRELATED_OPERATOR_KEY=preserve-me
EOF
chmod 600 "$DRILL_ENV_FILE"
printf 'rendered drill config — must survive upgrades\n' > "$DRILL_CONFIG_ROOT/generated/drill-config.yml"
chmod 600 "$DRILL_CONFIG_ROOT/generated/drill-config.yml"

# ---------------------------------------------------------------- start v1.0.0
say "starting drill project at v1.0.0"
COMPOSE_PROJECT_NAME=updater-drill docker compose --project-directory "$DRILL_ROOT" --env-file "$DRILL_ENV_FILE" -f docker-compose.all-in-one.yml --profile update up -d --wait >/dev/null 2>&1 \
  || COMPOSE_PROJECT_NAME=updater-drill docker compose --project-directory "$DRILL_ROOT" --env-file "$DRILL_ENV_FILE" -f docker-compose.all-in-one.yml --profile update up -d
sleep 8

version_of() {
  docker exec "updater-drill-$1-1" wget -q -O - http://127.0.0.1/ 2>/dev/null | awk '{print $2}'
}
[ "$(version_of plane)" = "v1.0.0" ] || fail "baseline plane is not v1.0.0 (got $(version_of plane))"
[ "$(version_of vrt-host)" = "v1.0.0" ] || fail "baseline vrt-host is not v1.0.0"
echo "baseline ok: plane=$(version_of plane) vrt-host=$(version_of vrt-host)"

# marker row that must land in the pre-upgrade pg_dump backup
for i in $(seq 1 30); do
  docker exec updater-drill-postgres-1 pg_isready -U vrt -d vrt_plane >/dev/null 2>&1 && break
  sleep 1
done
docker exec updater-drill-postgres-1 psql -U vrt -d vrt_plane -q \
  -c 'create table if not exists drill_marker(id int); insert into drill_marker values (42);' >/dev/null

run_update() {
  local target="$1"
  docker exec "updater-drill-updater-1" node --input-type=module -e "
    const { JobStore } = await import('file:///app/lib/jobs.mjs');
    const { performUpdate } = await import('file:///app/lib/update.mjs');
    const store = new JobStore('/state');
    await store.init();
    const job = await store.create('${target}');
    console.log('JOBID=' + job.id);
    await performUpdate(job, store, { repoDir: '/openflare' });
    console.log('FINISHED status=' + job.status);
  " > "$DRILL_ROOT/update-run.log" 2>&1 &
  echo $!
}

# The updater writes jobs, backups, the env file and generated config as
# root-owned mode 600/700 inside the bind mounts (production hardening). On
# Linux the host user cannot read those files directly — Docker Desktop on
# macOS masks this — so every assertion below interrogates state through the
# container, where access is uniform across platforms. The config root is an
# identity bind mount, so host paths are valid inside the container.
UPDATER_CTR=updater-drill-updater-1
cexec() { docker exec "$UPDATER_CTR" "$@" 2>/dev/null; }

wait_job() {
  # CI runners are cold and slow: pulling even small drill images, pg_dump,
  # converge-and-verify and the self-refresh handshake can stretch far beyond
  # what a warm workstation needs, so the budget here is generous and every
  # poll surfaces the live status for postmortem visibility.
  local timeout="$1" id="" status=""
  for i in $(seq 1 "$timeout"); do
    id=$(cexec ls /state/jobs/ | sort | tail -1 | sed 's/\.json//' | tr -d '\r')
    if [ -n "$id" ]; then
      status=$(cexec node -e "console.log(JSON.parse(require('fs').readFileSync('/state/jobs/$id.json','utf8')).status)" || echo "")
      case "$status" in
        SUCCEEDED|FAILED|INTERRUPTED) echo "$id"; return 0;;
      esac
      if [ $((i % 15)) -eq 0 ]; then
        echo "wait_job: poll $i/$timeout job=$id status=${status:-none}" >&2
      fi
    fi
    sleep 2
  done
  echo "wait_job: last observed job=${id:-none} status=${status:-none}" >&2
  return 1
}

assert_file_mode_600() {
  local mode
  mode=$(stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1" 2>/dev/null || echo unknown)
  [ "$mode" = "600" ] || fail "$1 mode is $mode, expected 600"
}

UPDATER_BEFORE=$(docker inspect -f '{{.Id}}' updater-drill-updater-1 2>/dev/null || echo none)

# ============================================================ scenario 1
say "scenario 1: happy-path upgrade v1.0.0 -> v1.1.0"
run_update v1.1.0
JOB=$(wait_job 270) || { cat "$DRILL_ROOT/update-run.log"; fail "job did not reach a terminal state"; }
JOBJSON="$DRILL_ROOT/jobcopy-${JOB}.json"
cexec cat "/state/jobs/${JOB}.json" > "$JOBJSON" || fail "cannot read job state for $JOB"
STATUS=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$JOBJSON','utf8')).status)")
[ "$STATUS" = "SUCCEEDED" ] || { node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));console.log(j.error);console.log((j.log||[]).join('\n'))"; fail "scenario 1 job status $STATUS"; }

# Wait for the self-refresh BEFORE any cexec assertion: the helper recreates
# the updater container asynchronously, and a `docker exec` racing that
# recreate fails silently (stderr is dropped), turning random checks below
# into false failures. The container id must change (helper recreate) and the
# new container must accept exec; the helper runs detached after the job is
# already recorded as succeeded.
UPDATER_AFTER=""
for i in $(seq 1 45); do
  UPDATER_AFTER=$(docker inspect -f '{{.Id}}' updater-drill-updater-1 2>/dev/null || echo gone)
  if [ -n "$UPDATER_AFTER" ] && [ "$UPDATER_AFTER" != "gone" ] && [ "$UPDATER_AFTER" != "$UPDATER_BEFORE" ] \
    && docker exec "$UPDATER_CTR" true >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
echo "updater ids: before=${UPDATER_BEFORE:0:12} after=${UPDATER_AFTER:0:12}"
[ -n "$UPDATER_AFTER" ] && [ "$UPDATER_AFTER" != "gone" ] || fail "updater container missing after self-refresh"
[ "$UPDATER_AFTER" != "$UPDATER_BEFORE" ] || fail "updater container was not recreated by the self-refresh helper"
echo "updater self-refresh ok: ${UPDATER_BEFORE:0:12} -> ${UPDATER_AFTER:0:12}"

# content proves the rollout actually happened
sleep 5
[ "$(version_of plane)" = "v1.1.0" ] || fail "plane did not roll to v1.1.0 (got $(version_of plane))"
[ "$(version_of vrt-host)" = "v1.1.0" ] || fail "vrt-host did not roll to v1.1.0"
[ "$(version_of console)" = "v1.1.0" ] || fail "console did not roll to v1.1.0"
echo "content ok: plane=$(version_of plane) vrt-host=$(version_of vrt-host) console=$(version_of console)"
[ "$(docker inspect -f '{{.State.ExitCode}}' updater-drill-cell-init-1 2>/dev/null)" = "0" ] \
  || fail "cell-init did not complete successfully after the upgrade"

cexec grep -q '^OPENFLARE_IMAGE_TAG=v1\.1\.0$' "$DRILL_ENV_FILE" || fail "external .env not pinned to v1.1.0"
cexec grep -q '^UNRELATED_OPERATOR_KEY=preserve-me$' "$DRILL_ENV_FILE" || fail "unrelated env key was not preserved"
cexec grep -q '^DRILL_UPDATE_CONFIG=preserve-this-nonsecret-value$' "$DRILL_ENV_FILE" || fail "nonsecret upgrade config was not preserved"
assert_file_mode_600 "$DRILL_ENV_FILE"
[ ! -e "$DRILL_ROOT/.env" ] || fail "updater created or used a checkout-local .env"
[ "$(cexec cat "$DRILL_CONFIG_ROOT/generated/reconcile-ran")" = "v1.1.0" ] || fail "target reconcile hook did not run for v1.1.0"
cexec grep -q 'rendered drill config' "$DRILL_CONFIG_ROOT/generated/drill-config.yml" || fail "required generated config was modified"
echo "external env pin/preservation and reconcile hook ok"

cexec test -s "$DRILL_CONFIG_ROOT/image-digests.txt" || fail "config-root image digest record was not written"
cexec grep -q "openflare-plane:v1\.1\.0 .*@sha256:[a-f0-9]\{64\}" "$DRILL_CONFIG_ROOT/image-digests.txt" \
  || fail "config-root digest record does not contain the v1.1.0 plane digest"
cexec grep -q "openflare-updater:v1\.1\.0 .*@sha256:[a-f0-9]\{64\}" "$DRILL_CONFIG_ROOT/image-digests.txt" \
  || fail "config-root digest record does not contain the v1.1.0 updater digest"
if cexec grep -q 'openflare-plane:v1\.0\.0' "$DRILL_CONFIG_ROOT/image-digests.txt"; then
  fail "config-root digest record still contains the pre-upgrade plane image"
fi
node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));const entries=j.imageDigests?.target?.entries??[];if(!entries.some(e=>e.image.includes('openflare-plane:v1.1.0')&&/^sha256:[a-f0-9]{64}$/.test(e.digest)))process.exit(1)" \
  || fail "job state does not include exact target image digest evidence"
[ "$(cexec find /state/image-digests -type f | wc -l | tr -d ' ')" = "3" ] \
  || fail "expected previous/target/converged durable digest evidence files"
echo "image digest evidence ok: job state, durable files, and post-convergence config-root record"

BACKUP=$(cexec sh -c 'ls /state/backups/*-postgres.sql 2>/dev/null' | head -1 | tr -d '\r')
[ -n "$BACKUP" ] || fail "no postgres backup written"
cexec cat "$BACKUP" | grep -q "drill_marker" || fail "backup does not contain the drill marker table"
echo "backup ok: $(cexec cat "$BACKUP" | wc -c | tr -d ' ') bytes, contains drill_marker"

# ============================================================ scenario 2
say "scenario 2: broken runtime upgrade v1.1.0 -> v1.2.0 (expect rollback)"
cexec sh -c 'rm -rf /state/jobs && mkdir -p /state/jobs' || fail "cannot reset drill job state"
run_update v1.2.0
JOB=$(wait_job 360) || { cat "$DRILL_ROOT/update-run.log"; fail "job did not reach a terminal state"; }
JOBJSON="$DRILL_ROOT/jobcopy-${JOB}.json"
cexec cat "/state/jobs/${JOB}.json" > "$JOBJSON" || fail "cannot read job state for $JOB"
STATUS=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$JOBJSON','utf8')).status)")
[ "$STATUS" = "FAILED" ] || { node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));console.log(j.error,(j.log||[]).join('\n'))"; fail "scenario 2 expected FAILED, got $STATUS"; }
node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));console.log('job error:',j.error)"
node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));if(!/rollback to v1\.1\.0 verified healthy/.test(j.error))process.exit(1)" \
  || fail "job error does not report a health-verified rollback to v1.1.0"
node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));if(j.rollback?.verified!==true||!(j.rollback.verifiedServices??[]).includes('cell-init'))process.exit(1)" \
  || fail "job state does not record verified rollback convergence including cell-init"

# rollback restored the previous release content, health, env pin and
# generated configuration. The last point matters: generated config is outside
# git, so the rollback path must re-run the checked-out release reconcile hook.
sleep 8
[ "$(version_of vrt-host)" = "v1.1.0" ] || fail "rollback did not restore vrt-host v1.1.0 (got $(version_of vrt-host))"
[ "$(version_of plane)" = "v1.1.0" ] || fail "rollback did not restore plane v1.1.0"
cexec grep -q '^OPENFLARE_IMAGE_TAG=v1\.1\.0$' "$DRILL_ENV_FILE" || fail "external .env not rolled back to v1.1.0"
[ "$(cexec cat "$DRILL_CONFIG_ROOT/generated/reconcile-ran")" = "v1.1.0" ] || fail "rollback reconcile hook did not restore v1.1.0 generated state"
[ "$(docker inspect -f '{{.State.ExitCode}}' updater-drill-cell-init-1 2>/dev/null)" = "0" ] \
  || fail "rollback cell-init did not complete successfully"
cexec grep -q "openflare-plane:v1\.1\.0 .*@sha256:[a-f0-9]\{64\}" "$DRILL_CONFIG_ROOT/image-digests.txt" \
  || fail "rollback did not restore the v1.1.0 digest record"
if cexec grep -q 'openflare-plane:v1\.2\.0' "$DRILL_CONFIG_ROOT/image-digests.txt"; then
  fail "rollback digest record contains the failed v1.2.0 plane image"
fi
echo "rollback ok: vrt-host=$(version_of vrt-host) plane=$(version_of plane), env/generated config/digests reverted"

# ============================================================ scenario 3
say "scenario 3: missing required env/config in v1.3.0 fails closed before mutation"
BACKUP_COUNT_BEFORE=$(cexec find /state/backups -type f | wc -l | tr -d ' ')
cexec sh -c 'rm -rf /state/jobs && mkdir -p /state/jobs' || fail "cannot reset drill job state"
run_update v1.3.0
JOB=$(wait_job 135) || { cat "$DRILL_ROOT/update-run.log"; fail "preflight job did not reach a terminal state"; }
JOBJSON="$DRILL_ROOT/jobcopy-${JOB}.json"
cexec cat "/state/jobs/${JOB}.json" > "$JOBJSON" || fail "cannot read job state for $JOB"
STATUS=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$JOBJSON','utf8')).status)")
[ "$STATUS" = "FAILED" ] || { node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));console.log(j.error,(j.log||[]).join('\n'))"; fail "scenario 3 expected FAILED, got $STATUS"; }
node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));if(j.step!=='preflight')process.exit(1)" \
  || fail "scenario 3 did not fail at preflight"
node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));if(!j.error.includes('DRILL_MISSING_ENV'))process.exit(1)" \
  || fail "preflight error does not name the missing env key"
node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));if(!j.error.includes('missing-config.yml'))process.exit(1)" \
  || fail "preflight error does not name the missing config file"
BACKUP_COUNT_AFTER=$(cexec find /state/backups -type f | wc -l | tr -d ' ')
[ "$BACKUP_COUNT_BEFORE" = "$BACKUP_COUNT_AFTER" ] || fail "fail-closed preflight created a backup"
[ "$(git -C "$DRILL_ROOT" describe --tags --exact-match HEAD 2>/dev/null)" = "v1.1.0" ] || fail "fail-closed preflight changed the git checkout"
cexec grep -q '^OPENFLARE_IMAGE_TAG=v1\.1\.0$' "$DRILL_ENV_FILE" || fail "fail-closed preflight changed the env pin"
if cexec grep -q '^DRILL_MISSING_ENV=' "$DRILL_ENV_FILE"; then
  fail "preflight or reconcile added the missing env key automatically"
fi
! cexec test -e "$DRILL_CONFIG_ROOT/generated/missing-config.yml" || fail "preflight created the missing config file"
[ "$(version_of plane)" = "v1.1.0" ] || fail "fail-closed preflight mutated running services"
echo "fail-closed preflight ok: no backup, checkout, env, generated-config or service mutation"

say "DRILL PASSED"
echo "scenario 1: v1.0.0 -> v1.1.0 external-env upgrade, reconcile, backup and self-refresh verified"
echo "scenario 2: v1.1.0 -> v1.2.0 broken runtime detected, rollback restored services/env/generated config"
echo "scenario 3: v1.3.0 missing required env/config was refused before any mutation"
