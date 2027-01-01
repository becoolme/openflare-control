#!/usr/bin/env bash
# End-to-end drill of the in-panel update mechanism against real Docker.
#
# Simulates four releases of the all-in-one deployment using tiny node-based
# images in a local registry, then drives the REAL updater image through its
# authenticated HTTP admission API:
#   scenario 1: happy-path upgrade v1.0.0 -> v1.1.0 (HTTP auth/confirmation,
#               release-train admission, external env pinning, required-config
#               manifest preflight, reconcile hook, staged rollout, backup,
#               generated-secret backfill, self-refresh helper, content verification)
#   scenario 2: runtime crash upgrade v1.1.0 -> v1.2.0 (of-host image exits
#               immediately) expecting FAILED job + automatic rollback to
#               v1.1.0 with services, env pin and generated config reconciled
#   scenario 3: a console password rejected by the target plane boot validator
#               fails before backup, checkout, env write or service mutation
#   scenario 4: v1.3.0 declares a new required env key and config file that are
#               intentionally absent, expecting fail-closed preflight with no
#               backup, checkout, env write or service mutation
#
# Everything is namespaced `updater-drill*` — a real deployment on the same
# host is never touched. Usage: bash scripts/updater-drill.sh [--keep]
set -euo pipefail

CONTROL_REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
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
  # The release-check fixture is deliberately outside the compose project but
  # attached to its network; remove it first or compose cannot remove that network.
  docker rm -f updater-drill-release-check >/dev/null 2>&1 || true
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

# The target-plane preflight executes the image's own compiled boot validator.
# Drill images therefore carry the real dependency-free TypeScript validator
# files behind the same dist/auth/consolePasswordBoot.js contract as a
# production plane image. Node's type stripping executes them unmodified apart
# from the .js -> .ts fixture import rewrites below.
sed 's/passwordPolicy\.js/passwordPolicy.ts/' \
  "$CONTROL_REPO_ROOT/apps/plane/src/auth/consolePasswordBoot.ts" > consolePasswordBoot.ts
sed 's/passwordStrength\.js/passwordStrength.ts/' \
  "$CONTROL_REPO_ROOT/apps/plane/src/auth/passwordPolicy.ts" > passwordPolicy.ts
cp "$CONTROL_REPO_ROOT/apps/plane/src/auth/passwordStrength.ts" passwordStrength.ts
cat > server.js <<'EOF'
const { createServer } = require('node:http')
const { readFileSync } = require('node:fs')
createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/plain' })
  response.end(readFileSync('/version.txt', 'utf8'))
}).listen(80)
EOF

cat > Dockerfile.release <<'EOF'
FROM node:26-alpine@sha256:df75aada7d777a1df91caffb68473c444bd6c9704280d878e6d66b4f638a58d3
ARG VERSION
COPY server.js /server.js
COPY consolePasswordBoot.ts passwordPolicy.ts passwordStrength.ts /app/dist/auth/
RUN printf "export { consolePasswordBootProblem } from './consolePasswordBoot.ts'\n" \
      > /app/dist/auth/consolePasswordBoot.js \
    && printf 'drill-version %s\n' "$VERSION" > /version.txt
CMD ["node", "/server.js"]
EOF
cat > Dockerfile.legacy-validator <<'EOF'
FROM drill-app:v1.0.0
# v0.18.x target planes predate the dedicated boot-validator module but still
# export consolePasswordProblem from dist/auth/password.js. The v1.2.0 plane
# deliberately keeps that shape so the drill exercises the updater's fallback
# against the same validation code and boot-length rule.
RUN rm /app/dist/auth/consolePasswordBoot.js \
    && printf "export { consolePasswordProblem } from './passwordPolicy.ts'\n" \
      > /app/dist/auth/password.js
EOF
cat > Dockerfile.crash <<'EOF'
FROM drill-app:v1.0.0
RUN printf 'drill-version v1.2.0-broken\n' > /version.txt
CMD ["sh", "-c", "echo crashing-on-purpose >&2; exit 1"]
EOF
cat > Dockerfile.release-check <<'EOF'
FROM nginx:alpine@sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae
EOF

docker build -q -f Dockerfile.release --build-arg VERSION=v1.0.0 -t drill-app:v1.0.0 . >/dev/null
docker build -q -f Dockerfile.release --build-arg VERSION=v1.1.0 -t drill-app:v1.1.0 . >/dev/null
docker build -q -f Dockerfile.legacy-validator -t drill-app-legacy-validator:v1.2.0 . >/dev/null
docker build -q -f Dockerfile.crash -t drill-app-crash:v1.2.0 . >/dev/null
docker build -q -f Dockerfile.release-check -t drill-release-check . >/dev/null

say "starting local registry on :${REGISTRY_PORT}"
docker run -d --name updater-drill-registry -p "${REGISTRY_PORT}:5000" registry:2@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373 >/dev/null
for i in $(seq 1 30); do
  curl -sf "http://localhost:${REGISTRY_PORT}/v2/" >/dev/null 2>&1 && break
  sleep 0.5
done
curl -sf "http://localhost:${REGISTRY_PORT}/v2/" >/dev/null || fail "registry did not start"

registry_manifest_digest() {
  local image=$1 tag=$2 digest
  digest=$(curl -sf -o /dev/null -D - \
    -H 'Accept: application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json' \
    "http://localhost:${REGISTRY_PORT}/v2/${image}/manifests/${tag}" \
    | tr -d '\r' | awk 'tolower($1) == "docker-content-digest:" {print $2}' | tail -1)
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || \
    fail "unable to read local registry digest for ${image}:${tag} (got ${digest:-empty})"
  printf '%s' "$digest"
}

ROLES="plane console host provider sql cell-controller cell-router backup-runner container-agent git-runner git-builder"
for role in $ROLES; do
  docker tag drill-app:v1.0.0 "${REGISTRY}/openflare-${role}:v1.0.0"
  docker tag drill-app:v1.1.0 "${REGISTRY}/openflare-${role}:v1.1.0"
  if [ "$role" = "host" ]; then
    docker tag drill-app-crash:v1.2.0 "${REGISTRY}/openflare-${role}:v1.2.0"
  elif [ "$role" = "plane" ]; then
    docker tag drill-app-legacy-validator:v1.2.0 "${REGISTRY}/openflare-${role}:v1.2.0"
  else
    docker tag drill-app:v1.1.0 "${REGISTRY}/openflare-${role}:v1.2.0"
  fi
  docker tag drill-app:v1.1.0 "${REGISTRY}/openflare-${role}:v1.3.0"
  docker push -q "${REGISTRY}/openflare-${role}:v1.0.0" >/dev/null
  docker push -q "${REGISTRY}/openflare-${role}:v1.1.0" >/dev/null
  docker push -q "${REGISTRY}/openflare-${role}:v1.2.0" >/dev/null
  docker push -q "${REGISTRY}/openflare-${role}:v1.3.0" >/dev/null
done
# Production-shaped infrastructure services (redis/silo/worker-dns/traefik
# and one-shot silo-init) do not ride the OpenFlare release train. They share
# one immutable local fixture tag instead, still pulled through the registry so
# digest evidence has the same shape as every other compose image.
docker tag drill-app:v1.1.0 "${REGISTRY}/drill-infra:stable"
docker push -q "${REGISTRY}/drill-infra:stable" >/dev/null
DRILL_INFRA_DIGEST=$(registry_manifest_digest drill-infra stable)
for v in v1.0.0 v1.1.0 v1.2.0 v1.3.0; do
  docker tag "$UPDATER_IMAGE_LOCAL" "${REGISTRY}/openflare-updater:${v}"
  docker push -q "${REGISTRY}/openflare-updater:${v}" >/dev/null
done

# Prove the daemon itself can pull from localhost:PORT (everything downstream
# depends on this; Docker Desktop / OrbStack forward it correctly).
docker pull -q "${REGISTRY}/openflare-plane:v1.0.0" >/dev/null \
  || fail "daemon cannot pull from localhost:${REGISTRY_PORT} — drill cannot run on this host"

# The fixture cosign is static content, created before the first compose
# render because the drill compose references its sha256 pin. It lives in the
# same nginx-served fixture root as the digest evidence.
mkdir -p "$DRILL_CONFIG_ROOT/release-check-www"
# Fixture cosign binary served through the same nginx fixture. The updater
# downloads it exactly like the real verifier — through the pinned-download
# path with sha256 verification before execution — so the drill exercises
# acquisition, pin enforcement, exact-argv construction and failure
# classification inside the real updater image.
cat > "$DRILL_CONFIG_ROOT/release-check-www/fixture-cosign" <<'COSFEOF'
#!/bin/sh
if [ "$1" = "version" ]; then
  echo "fixture cosign v0.0.0"
  exit 0
fi
[ "$1" = "verify-blob" ] || { echo "fixture cosign: unexpected subcommand $1" >&2; exit 9; }
[ "$2" = "--bundle" ] || { echo "fixture cosign: unexpected flag $2" >&2; exit 9; }
bundle="$3"
[ "$4" = "--certificate-identity" ] || { echo "fixture cosign: missing identity flag" >&2; exit 9; }
identity="$5"
[ "$6" = "--certificate-oidc-issuer" ] || { echo "fixture cosign: missing issuer flag" >&2; exit 9; }
issuer="$7"
shift 7
if [ "$1" = "--trusted-root" ]; then shift 2; fi
artifact="$1"
[ -n "$artifact" ] || { echo "fixture cosign: missing artifact" >&2; exit 9; }
[ -s "$bundle" ] || { echo "fixture cosign: missing bundle" >&2; exit 9; }
[ -f "$artifact" ] || { echo "fixture cosign: missing artifact file" >&2; exit 9; }
case "$identity" in
https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main) ;;
*) echo "fixture cosign: unexpected identity $identity" >&2; exit 9 ;;
esac
[ "$issuer" = "https://token.actions.githubusercontent.com" ] || { echo "fixture cosign: unexpected issuer" >&2; exit 9; }
if grep -q WRONGIDENTITY "$artifact"; then
echo "error: no matching CertificateIdentity found" >&2
exit 1
fi
if grep -q TAMPERED "$artifact"; then
echo "error: invalid signature when validating ASN.1 encoded signature" >&2
exit 1
fi
echo "Verified OK"
exit 0
COSFEOF
chmod 755 "$DRILL_CONFIG_ROOT/release-check-www/fixture-cosign"

if command -v sha256sum >/dev/null 2>&1; then
  FIXTURE_COSIGN_SHA256=$(sha256sum "$DRILL_CONFIG_ROOT/release-check-www/fixture-cosign" | awk '{print $1}')
else
  FIXTURE_COSIGN_SHA256=$(shasum -a 256 "$DRILL_CONFIG_ROOT/release-check-www/fixture-cosign" | awk '{print $1}')
fi
[ -n "$FIXTURE_COSIGN_SHA256" ] || fail "cannot hash the drill fixture cosign"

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
# Every drill release runs the current storage-init (mounted from this
# checkout), so ship it in each tag like a post-#2000 release does. The
# updater keys the legacy rollback permission helper off this file; without
# it the drill would look like a pre-#2000 release and hand the config root
# to the updater uid on rollback.
mkdir -p deploy/docker/all-in-one
cp "$CONTROL_REPO_ROOT/deploy/docker/all-in-one/storage-init.mjs" deploy/docker/all-in-one/storage-init.mjs

render_compose() {
  local version="$1"
  cat > docker-compose.all-in-one.yml <<EOF
# Drill fixture mimicking the all-in-one release structure.
name: updater-drill
services:
  postgres:
    image: postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d
    environment:
      POSTGRES_USER: of
      POSTGRES_DB: of_plane
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD}
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U of -d of_plane']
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

  # Cheap stand-ins for the always-on infrastructure services in the real
  # all-in-one compose file. They deliberately keep the production service
  # names and healthcheck shapes: the updater derives its runtime convergence
  # gate from the compose inventory, so the drill must not present a smaller
  # inventory than production merely because these services are expensive.
  redis:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/drill-infra:stable@${DRILL_INFRA_DIGEST}
    healthcheck:
      test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1/']
      interval: 2s
      timeout: 2s
      retries: 10

  silo:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/drill-infra:stable@${DRILL_INFRA_DIGEST}
    healthcheck:
      test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1/']
      interval: 2s
      timeout: 2s
      retries: 10

  silo-init:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/drill-infra:stable@${DRILL_INFRA_DIGEST}
    restart: 'no'
    depends_on:
      silo:
        condition: service_healthy
    entrypoint: ['sh', '-c']
    command: ['wget -q -O /dev/null http://silo/']

  worker-dns:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/drill-infra:stable@${DRILL_INFRA_DIGEST}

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

  of-sql:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/openflare-sql:\${OPENFLARE_IMAGE_TAG:-${version}}
    depends_on:
      cell-init:
        condition: service_completed_successfully
    healthcheck:
      test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1/']
      interval: 2s
      timeout: 2s
      retries: 10

  of-host:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/openflare-host:\${OPENFLARE_IMAGE_TAG:-${version}}
    depends_on:
      cell-init:
        condition: service_completed_successfully
      of-sql:
        condition: service_started
    healthcheck:
      test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1/']
      interval: 2s
      timeout: 2s
      retries: 10

  of-provider:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/openflare-provider:\${OPENFLARE_IMAGE_TAG:-${version}}
    depends_on:
      cell-init:
        condition: service_completed_successfully
      of-host:
        condition: service_started
    healthcheck:
      test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1/']
      interval: 2s
      timeout: 2s
      retries: 10

  cell-controller:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/openflare-cell-controller:\${OPENFLARE_IMAGE_TAG:-${version}}
    depends_on: [of-host]
    healthcheck:
      test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1/']
      interval: 2s
      timeout: 2s
      retries: 10

  # Production shares of-host's network namespace for this forwarder. The
  # drill only needs the inventory/convergence shape, so the stub is an
  # independent HTTP fixture container with the same service name and no healthcheck.
  plane-loopback:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/drill-infra:stable@${DRILL_INFRA_DIGEST}
    depends_on:
      of-host:
        condition: service_healthy

  cell-router:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/openflare-cell-router:\${OPENFLARE_IMAGE_TAG:-${version}}
    depends_on:
      plane:
        condition: service_healthy
      cell-init:
        condition: service_completed_successfully
    healthcheck:
      test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1/']
      interval: 2s
      timeout: 2s
      retries: 10

  backup-runner:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/openflare-backup-runner:\${OPENFLARE_IMAGE_TAG:-${version}}
    depends_on:
      plane:
        condition: service_healthy
      postgres:
        condition: service_healthy
    healthcheck:
      test: ['CMD-SHELL', 'test -d /proc/1']
      interval: 5s
      timeout: 2s
      retries: 6

  tls-materializer:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/openflare-plane:\${OPENFLARE_IMAGE_TAG:-${version}}
    depends_on:
      plane:
        condition: service_started
    healthcheck:
      test: ['CMD-SHELL', 'test -d /proc/1']
      interval: 5s
      timeout: 2s
      retries: 6

  # The production TLS edge is profile-gated. Enabling the tls profile in the
  # drill keeps optional-profile preservation and profile-scoped convergence
  # inside the tested surface without publishing host ports or ACME material.
  traefik:
    profiles: ['tls']
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/drill-infra:stable@${DRILL_INFRA_DIGEST}
    depends_on:
      console:
        condition: service_started
      of-host:
        condition: service_started

  storage-init:
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/openflare-updater:\${OPENFLARE_IMAGE_TAG:-${version}}
    user: '0:0'
    restart: 'no'
    network_mode: 'none'
    entrypoint: ['node', '/init/storage-init.mjs']
    volumes:
      - ${CONTROL_REPO_ROOT}/deploy/docker/all-in-one:/init:ro
      - ${DRILL_ROOT}:/checkout:rw
      - ${DRILL_CONFIG_ROOT}:/config-root:rw
      - ${DRILL_AUX}/drill-workspace:/workspace:rw
      - ${DRILL_AUX}/drill-backups:/backups:rw
      - ./.updater-state:/state

  updater:
    profiles: ['update']
    image: \${OPENFLARE_REGISTRY:-${REGISTRY}}/openflare-updater:\${OPENFLARE_IMAGE_TAG:-${version}}
    depends_on:
      storage-init:
        condition: service_completed_successfully
    group_add: ['\${OF_DOCKER_SOCKET_GID:?set OF_DOCKER_SOCKET_GID}', '10002']
    environment:
      UPDATER_PORT: '8790'
      # The updater API supports ghcr release-evidence queries only. The drill
      # therefore leaves image pulling on the local registry (compose image
      # interpolation above) while pointing only the server's release-check
      # registry at a TLS-authenticated in-network ghcr.io fixture. That keeps
      # the production HTTP admission path intact without publishing anything
      # to or depending on the real ghcr.io.
      OPENFLARE_REGISTRY: ghcr.io/drill
      OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE: https://ghcr.io/image-digests/{tag}.txt
      # Signature verification stays fully enabled in the drill: the updater
      # downloads the fixture cosign through the genuine pinned-download path
      # (sha256-verified before execution) and runs the real verification
      # orchestration against the fixture bundle assets.
      OPENFLARE_COSIGN_URL: https://ghcr.io/fixture-cosign
      OPENFLARE_COSIGN_SHA256: ${FIXTURE_COSIGN_SHA256}
      NODE_EXTRA_CA_CERTS: \${OPENFLARE_CONFIG_ROOT:?set OPENFLARE_CONFIG_ROOT}/release-check-tls/ca.crt
      OPENFLARE_REPO_DIR: ${DRILL_ROOT}
      OPENFLARE_STATE_DIR: /state
      OPENFLARE_CONFIG_ROOT: \${OPENFLARE_CONFIG_ROOT:?set OPENFLARE_CONFIG_ROOT}
      OPENFLARE_ENV_FILE: \${OPENFLARE_ENV_FILE:?set OPENFLARE_ENV_FILE}
      OPENFLARE_UPDATER_TOKEN: \${OPENFLARE_UPDATER_TOKEN:-drill-token-fixture-fallback-000000000000}
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - .:/openflare:rw
      - ${DRILL_ROOT}:${DRILL_ROOT}:rw
      - \${OPENFLARE_CONFIG_ROOT:?set OPENFLARE_CONFIG_ROOT}:\${OPENFLARE_CONFIG_ROOT:?set OPENFLARE_CONFIG_ROOT}:rw
      - ./.updater-state:/state
    healthcheck:
      test:
        - CMD
        - node
        - -e
        - "fetch('http://127.0.0.1:8790/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
      interval: 2s
      timeout: 2s
      retries: 10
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
  local generated="${2:-}"
  local extra_env=''
  local extra_files=''
  local generated_env=''
  local generated_block=''
  if [ "$missing" = "missing" ]; then
    extra_env=',
    { "key": "DRILL_MISSING_ENV" }'
    extra_files=',
    { "path": "generated/missing-config.yml", "profiles": ["update"] }'
  fi
  if [ "$generated" = "generated" ]; then
    generated_env=',
    { "key": "DRILL_GENERATED_SECRET", "secret": true },
    { "key": "PLANE_BACKUP_TOKEN", "secret": true }'
    generated_block=',
  "generatedSecrets": [
    { "key": "DRILL_GENERATED_SECRET", "length": 64 },
    { "key": "OF_TRAFFIC_ANALYTICS_TOKEN", "length": 64 },
    { "key": "PLANE_BACKUP_TOKEN", "length": 64 }
  ]'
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
    { "key": "OF_CACHE_PURGE_TOKEN", "secret": true },
    { "key": "OF_R2_ACCESS_KEY", "secret": true },
    { "key": "OF_R2_SECRET_KEY", "secret": true },
    { "key": "OF_R2_BINDING_ACCESS_KEY", "secret": true },
    { "key": "OF_R2_BINDING_SECRET_KEY", "secret": true },
    { "key": "PLANE_ADMIN_TOKEN", "secret": true },
    { "key": "PLANE_SIGNING_SECRET", "secret": true },
    { "key": "PLANE_SECRETS_KEY", "secret": true },
    { "key": "CONSOLE_AUTH_PASSWORD", "secret": true },
    { "key": "OPENFLARE_UPDATER_TOKEN", "secret": true, "profiles": ["update"] },
    { "key": "DRILL_UPDATE_CONFIG" }${generated_env}${extra_env}
  ]${generated_block},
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
render_requirements present generated
git add -A
git commit -qm "drill release v1.1.0"
git tag v1.1.0
render_compose v1.2.0
render_reconcile_script
render_requirements present generated
git add -A
git commit -qm "drill release v1.2.0 (broken of-host)"
git tag v1.2.0
render_compose v1.3.0
render_reconcile_script
render_requirements missing generated
git add -A
git commit -qm "drill release v1.3.0 (unsatisfied required config)"
git tag v1.3.0
git push -q "$DRILL_ROOT/origin.git" --tags "refs/heads/*:refs/heads/*"
git checkout -q --detach refs/tags/v1.0.0

# Authoritative deployment state is deliberately outside the git checkout.
mkdir -p "$DRILL_CONFIG_ROOT/generated" "$DRILL_AUX/drill-workspace" "$DRILL_AUX/drill-backups"
# macOS Docker Desktop/OrbStack present /var/run/docker.sock through a
# compatibility layer whose ownership inside the Linux VM does not necessarily
# match the host symlink or target socket. Stat it through a minimal container
# in the same shape the updater uses; on Linux this is the host socket group,
# and on macOS it is the effective group that container processes must join.
DOCKER_SOCKET_GID=$(docker run --rm \
  -v /var/run/docker.sock:/var/run/docker.sock \
  --entrypoint stat drill-app:v1.1.0 -c '%g' /var/run/docker.sock 2>/dev/null || true)
if [[ ! "$DOCKER_SOCKET_GID" =~ ^[0-9]+$ ]]; then
  fail "cannot determine the container-visible docker socket gid"
fi
cat > "$DRILL_ENV_FILE" <<EOF
# authoritative external drill env
OPENFLARE_IMAGE_TAG=v1.0.0
OPENFLARE_INSTALL_DIR=$DRILL_ROOT
OPENFLARE_CONFIG_ROOT=$DRILL_CONFIG_ROOT
OPENFLARE_ENV_FILE=$DRILL_ENV_FILE
OF_DOCKER_SOCKET_GID=$DOCKER_SOCKET_GID
OPENFLARE_REGISTRY=$REGISTRY
POSTGRES_PASSWORD=drillpw
REDIS_PASSWORD=drill-redis-secret
OF_CACHE_PURGE_TOKEN=drill-cache-purge-secret
OF_R2_ACCESS_KEY=drill-r2-access-key
OF_R2_SECRET_KEY=drill-r2-secret-key
OF_R2_BINDING_ACCESS_KEY=drill-r2-binding-access-key
OF_R2_BINDING_SECRET_KEY=drill-r2-binding-secret-key
PLANE_ADMIN_TOKEN=drill-plane-admin-token
PLANE_SIGNING_SECRET=drill-plane-signing-secret
PLANE_SECRETS_KEY=drill-plane-secrets-key
CONSOLE_AUTH_PASSWORD=drill-console-password
OPENFLARE_UPDATER_TOKEN=$(openssl rand -hex 32)
COMPOSE_PROFILES=update,tls
DRILL_UPDATE_CONFIG=preserve-this-nonsecret-value
UNRELATED_OPERATOR_KEY=preserve-me
# The drill has no backup identity but waits for backup-runner to become
# healthy, so it explicitly accepts plaintext artifacts.
OPENFLARE_BACKUP_ALLOW_PLAINTEXT=1
EOF
chmod 600 "$DRILL_ENV_FILE"
printf 'rendered drill config — must survive upgrades\n' > "$DRILL_CONFIG_ROOT/generated/drill-config.yml"
chmod 600 "$DRILL_CONFIG_ROOT/generated/drill-config.yml"

# ------------------------------------------------------- release-check fixture
# The production updater refuses non-ghcr release registries and queries the
# ghcr token/tags HTTP API before admitting any target. Rather than weakening
# that production rule for the drill, impersonate ghcr.io inside the drill
# network with a TLS endpoint whose CA is trusted only by the updater drill
# container. Image pulling still uses the local registry above; this fixture
# is strictly the release-metadata evidence source for HTTP admission.
say "preparing ghcr release-check fixture"
mkdir -p "$DRILL_CONFIG_ROOT/release-check-tls" "$DRILL_CONFIG_ROOT/release-check-www"
cat > "$DRILL_CONFIG_ROOT/release-check-tls/openssl.cnf" <<'EOF'
[req]
distinguished_name=dn
req_extensions=v3_req
[dn]
[v3_req]
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:ghcr.io
EOF
openssl req -x509 -newkey rsa:2048 -sha256 -days 2 -nodes \
  -subj '/CN=updater-drill-release-check-ca' \
  -keyout "$DRILL_CONFIG_ROOT/release-check-tls/ca.key" \
  -out "$DRILL_CONFIG_ROOT/release-check-tls/ca.crt" >/dev/null 2>&1
openssl req -new -newkey rsa:2048 -sha256 -nodes \
  -subj '/CN=ghcr.io' \
  -config "$DRILL_CONFIG_ROOT/release-check-tls/openssl.cnf" \
  -keyout "$DRILL_CONFIG_ROOT/release-check-tls/server.key" \
  -out "$DRILL_CONFIG_ROOT/release-check-tls/server.csr" >/dev/null 2>&1
openssl x509 -req -sha256 -days 2 \
  -in "$DRILL_CONFIG_ROOT/release-check-tls/server.csr" \
  -CA "$DRILL_CONFIG_ROOT/release-check-tls/ca.crt" \
  -CAkey "$DRILL_CONFIG_ROOT/release-check-tls/ca.key" \
  -CAcreateserial \
  -extensions v3_req -extfile "$DRILL_CONFIG_ROOT/release-check-tls/openssl.cnf" \
  -out "$DRILL_CONFIG_ROOT/release-check-tls/server.crt" >/dev/null 2>&1
chmod 600 "$DRILL_CONFIG_ROOT/release-check-tls/ca.key" "$DRILL_CONFIG_ROOT/release-check-tls/server.key"
chmod 644 "$DRILL_CONFIG_ROOT/release-check-tls/ca.crt" "$DRILL_CONFIG_ROOT/release-check-tls/server.crt"

cat > "$DRILL_CONFIG_ROOT/release-check-nginx.conf" <<'EOF'
server {
  listen 443 ssl;
  server_name ghcr.io;
  ssl_certificate /tls/server.crt;
  ssl_certificate_key /tls/server.key;
  root /usr/share/nginx/html;
  location / {
    try_files $uri =404;
  }
}
EOF

render_release_fixture() {
  local latest="$1" image version tags fixture_dir
  case "$latest" in
    v1.1.0|v1.2.0|v1.3.0) ;;
    *) fail "unsupported release-check fixture latest version: $latest" ;;
  esac
  fixture_dir="$DRILL_CONFIG_ROOT/release-check-www"
  mkdir -p "$fixture_dir"
  printf '{"token":"drill-release-check-token"}\n' > "$fixture_dir/token"
  # Cover the update-check image intersection plus every optional/newest train
  # member represented in the local registry. An incomplete fixture would fail
  # closed in exactly the way the production admission logic is meant to behave.
  for image in plane console host provider sql cell-controller updater git-runner git-builder container-agent cell-router backup-runner; do
    mkdir -p "$fixture_dir/v2/drill/openflare-${image}/tags"
    tags=''
    for version in v1.0.0 v1.1.0 v1.2.0 v1.3.0; do
      [ -n "$tags" ] && tags="$tags,"
      tags="$tags\"$version\""
      [ "$version" = "$latest" ] && break
    done
    printf '{"name":"drill/openflare-%s","tags":[%s]}\n' "$image" "$tags" \
      > "$fixture_dir/v2/drill/openflare-${image}/tags/list"
  done

  # Digest evidence fixture mirroring the release asset contract. The updater
  # must verify post-pull daemon digests against release-published build
  # evidence, so derive these values from the local registry manifests rather
  # than hand-authoring digests that could drift from what was pushed. Every
  # record carries the signed commit binding of the matching drill tag —
  # resolved from the real drill git objects, exactly like the release
  # workflow binds GITHUB_SHA — because the updater enforces that binding
  # against the tag resolution in the checked-out repository.
  mkdir -p "$fixture_dir/image-digests"
  local digest tag_name evidence_image tag_commit
  for tag_name in v1.0.0 v1.1.0 v1.2.0 v1.3.0; do
    tag_commit=$(git -C "$DRILL_ROOT/origin.git" rev-parse "refs/tags/${tag_name}^{commit}") \
      || fail "cannot resolve drill tag $tag_name for the evidence commit binding"
    printf '# commit: %s\n' "$tag_commit" > "$fixture_dir/image-digests/${tag_name}.txt"
    for evidence_image in host provider sql cell-controller container-agent plane console updater git-builder git-runner cell-router backup-runner; do
      digest=$(registry_manifest_digest "openflare-${evidence_image}" "$tag_name")
      printf 'ghcr.io/drill/openflare-%s@%s\n' "$evidence_image" "$digest" \
        >> "$fixture_dir/image-digests/${tag_name}.txt"
    done
    # Sigstore bundle fixture: shape-valid bundle JSON. The drill cannot
    # produce real keyless signatures (no OIDC), so the cryptographic
    # boundary is honestly faked at the cosign execution seam below — the
    # same seam scripts/test/sigstore-verification.test.mjs covers with the
    # real binary and a real keyless bundle.
    printf '%s\n' '{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json","verificationMaterial":{},"dsseEnvelope":{}}' \
      > "$fixture_dir/image-digests/${tag_name}.txt.sigstore.json"
  done

}
render_release_fixture v1.1.0


# Tiny JSON-over-HTTP client executed inside the updater container. Keeping
# it as a file avoids brittle nested shell quoting and makes every drill
# request go through the server's real listener, bearer check and JSON shape.
cat > "$DRILL_CONFIG_ROOT/updater-api.mjs" <<'EOF'
import { randomBytes } from 'node:crypto'

const [method, path, bodyText = '', authMode = 'correct'] = process.argv.slice(2)
if (!method || !path) throw new Error('usage: updater-api.mjs METHOD PATH [BODY] [correct|wrong|absent]')
const token = process.env.OPENFLARE_UPDATER_TOKEN
if (!token) throw new Error('OPENFLARE_UPDATER_TOKEN is not present in the updater container')
const headers = {}
if (authMode === 'correct') {
  headers.authorization = `Bearer ${token}`
} else if (authMode === 'wrong') {
  headers.authorization = `Bearer ${randomBytes(32).toString('hex')}`
} else if (authMode !== 'absent') {
  throw new Error(`unknown auth mode: ${authMode}`)
}
if (bodyText) headers['content-type'] = 'application/json'
const response = await fetch(`http://127.0.0.1:8790${path}`, {
  method,
  headers,
  body: bodyText || undefined,
})
const text = await response.text()
let body
try {
  body = JSON.parse(text)
} catch {
  body = { raw: text }
}
process.stdout.write(`${JSON.stringify({ status: response.status, body })}\n`)
EOF
chmod 600 "$DRILL_CONFIG_ROOT/updater-api.mjs"

# ---------------------------------------------------------------- start v1.0.0
say "starting drill project at v1.0.0"
COMPOSE_PROJECT_NAME=updater-drill docker compose --project-directory "$DRILL_ROOT" --env-file "$DRILL_ENV_FILE" -f docker-compose.all-in-one.yml --profile update --profile tls up -d --wait >/dev/null 2>&1 \
  || COMPOSE_PROJECT_NAME=updater-drill docker compose --project-directory "$DRILL_ROOT" --env-file "$DRILL_ENV_FILE" -f docker-compose.all-in-one.yml --profile update --profile tls up -d

version_of() {
  docker exec "updater-drill-$1-1" wget -q -O - http://127.0.0.1/ 2>/dev/null | awk '{print $2}'
}

# `compose up --wait` does not treat successful one-shot init containers as a
# healthy end state on all Compose versions, so use it only as a fast path and
# then wait for the production-shaped baseline inventory explicitly.
wait_initial_inventory() {
  local healthy_services='postgres plane console redis silo of-sql of-host of-provider cell-controller cell-router backup-runner tls-materializer updater'
  local running_services='worker-dns plane-loopback traefik'
  local oneshot_services='cell-init silo-init storage-init'
  local service state bad
  for i in $(seq 1 120); do
    bad=''
    for service in $healthy_services; do
      state=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "updater-drill-${service}-1" 2>/dev/null || echo missing)
      [ "$state" = "healthy" ] || bad="$bad $service(health=${state:-missing})"
    done
    for service in $running_services; do
      state=$(docker inspect -f '{{.State.Status}}' "updater-drill-${service}-1" 2>/dev/null || echo missing)
      [ "$state" = "running" ] || bad="$bad $service(state=${state:-missing})"
    done
    for service in $oneshot_services; do
      state=$(docker inspect -f '{{.State.Status}}/{{.State.ExitCode}}' "updater-drill-${service}-1" 2>/dev/null || echo missing)
      [ "$state" = "exited/0" ] || bad="$bad $service(state=${state:-missing})"
    done
    [ -z "$bad" ] && return 0
    sleep 1
  done
  echo "initial inventory did not converge:$bad" >&2
  return 1
}
wait_initial_inventory || { docker ps -a --filter name=updater-drill >&2; fail "baseline service inventory did not converge"; }
[ "$(version_of plane)" = "v1.0.0" ] || fail "baseline plane is not v1.0.0 (got $(version_of plane))"
[ "$(version_of of-host)" = "v1.0.0" ] || fail "baseline of-host is not v1.0.0"
echo "baseline ok: plane=$(version_of plane) of-host=$(version_of of-host); production-shaped inventory converged"

# The updater writes jobs, backups, the env file and generated config as
# root-owned mode 600/700 inside the bind mounts (production hardening). On
# Linux the host user cannot read those files directly — Docker Desktop on
# macOS masks this — so assertions interrogate state through the container,
# where access is uniform across platforms. The config root is an identity
# bind mount, so host paths are valid inside the container.
UPDATER_CTR=updater-drill-updater-1
cexec() { docker exec "$UPDATER_CTR" "$@" 2>/dev/null; }
api_call() { docker exec "$UPDATER_CTR" node "$DRILL_CONFIG_ROOT/updater-api.mjs" "$@" 2>/dev/null; }

json_field() {
  node -e '
    const fs = require("fs")
    try {
      const input = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
      const value = process.argv[2].split(".").reduce((current, key) => current?.[key], input)
      if (value !== undefined && value !== null) console.log(value)
    } catch {}
  ' "$1" "$2"
}

post_update() {
  local target="$1" output="$2" auth="${3:-correct}"
  local confirm="${4:-$target}"
  api_call POST /v1/update \
    "$(printf '{"targetVersion":"%s","confirmTarget":"%s"}' "$target" "$confirm")" \
    "$auth" > "$output"
}

expect_api_error() {
  local file="$1" expected_status="$2" expected_code="$3" label="$4"
  local actual_status actual_code
  actual_status=$(json_field "$file" status)
  actual_code=$(json_field "$file" body.error.code)
  [ "$actual_status" = "$expected_status" ] || { cat "$file"; fail "$label: expected HTTP $expected_status, got ${actual_status:-no response}"; }
  [ "$actual_code" = "$expected_code" ] || { cat "$file"; fail "$label: expected error $expected_code, got ${actual_code:-none}"; }
  echo "$label ok: HTTP $expected_status $expected_code"
}

wait_job_http() {
  # CI runners are cold and slow: pulling even small drill images, pg_dump,
  # converge-and-verify and the self-refresh handshake can stretch far beyond
  # what a warm workstation needs. Poll only the authenticated job API here;
  # direct job-file inspection is reserved for assertions after terminal state.
  local timeout="$1" id="$2" status="" step="" response="$DRILL_ROOT/jobpoll-$2.json"
  for i in $(seq 1 "$timeout"); do
    if api_call GET "/v1/jobs/$id" "" correct > "$response"; then
      status=$(json_field "$response" body.data.job.status)
      step=$(json_field "$response" body.data.job.step)
      case "$status" in
        SUCCEEDED|FAILED|INTERRUPTED) echo "$id"; return 0;;
      esac
      if [ $((i % 15)) -eq 0 ]; then
        echo "wait_job_http: poll $i/$timeout job=$id status=${status:-none} step=${step:-none}" >&2
      fi
    fi
    sleep 2
  done
  echo "wait_job_http: last observed job=$id status=${status:-none} step=${step:-none}" >&2
  [ -f "$response" ] && cat "$response" >&2
  return 1
}

# Attach the release-metadata fixture after compose has created the project
# network. It is deliberately not a compose service: the fixture must not
# become part of the service inventory whose convergence is under test.
DRILL_NETWORK=$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$UPDATER_CTR" 2>/dev/null | tr -d '\r')
[ -n "$DRILL_NETWORK" ] || fail "cannot determine the updater drill compose network"
docker run -d --name updater-drill-release-check \
  --pull never \
  --network "$DRILL_NETWORK" --network-alias ghcr.io \
  -v "$DRILL_CONFIG_ROOT/release-check-www:/usr/share/nginx/html:ro" \
  -v "$DRILL_CONFIG_ROOT/release-check-tls:/tls:ro" \
  -v "$DRILL_CONFIG_ROOT/release-check-nginx.conf:/etc/nginx/conf.d/default.conf:ro" \
  drill-release-check >/dev/null

FIXTURE_OK=0
for i in $(seq 1 30); do
  if cexec node -e "fetch('https://ghcr.io/token').then(async r=>{const j=await r.json();process.exit(r.ok&&j.token==='drill-release-check-token'?0:1)}).catch(()=>process.exit(1))"; then
    FIXTURE_OK=1
    break
  fi
  sleep 1
done
[ "$FIXTURE_OK" = "1" ] || { docker logs updater-drill-release-check 2>&1 | tail -50 >&2 || true; fail "updater cannot reach the TLS ghcr release-check fixture"; }

for i in $(seq 1 30); do
  if api_call GET /v1/status "" correct > "$DRILL_ROOT/api-status.json"; then
    break
  fi
  sleep 1
done
[ "$(json_field "$DRILL_ROOT/api-status.json" status)" = "200" ] \
  || { cat "$DRILL_ROOT/api-status.json" 2>/dev/null || true; fail "updater HTTP API did not become ready"; }
echo "updater HTTP API and ghcr release-check fixture ok"

# marker row that must land in the pre-upgrade pg_dump backup
for i in $(seq 1 30); do
  docker exec updater-drill-postgres-1 pg_isready -U of -d of_plane >/dev/null 2>&1 && break
  sleep 1
done
docker exec updater-drill-postgres-1 psql -U of -d of_plane -q \
  -c 'create table if not exists drill_marker(id int); insert into drill_marker values (42);' >/dev/null

assert_file_mode_640() {
  local mode
  mode=$(stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1" 2>/dev/null || echo unknown)
  [ "$mode" = "640" ] || fail "$1 mode is $mode, expected 640"
}

UPDATER_BEFORE=$(docker inspect -f '{{.Id}}' updater-drill-updater-1 2>/dev/null || echo none)

# ============================================================ scenario 1
say "scenario 1: happy-path upgrade v1.0.0 -> v1.1.0 over the updater HTTP API"

# HTTP admission negatives run before the real mutation. First seed an
# already-acknowledgeable interrupted job as durable state: the mutating API
# must refuse to stack another update onto it, and the real acknowledgment
# endpoint must be what clears the block. The fixture target deliberately does
# not match the deployment pin, so it cannot influence later target admission.
SEED_INTERRUPTED_JOB=$(cexec node --input-type=module -e "
  const { JobStore } = await import('file:///app/lib/jobs.mjs');
  const store = new JobStore('/state');
  await store.init();
  const job = await store.create('v9.9.9');
  job.status = 'INTERRUPTED';
  job.step = 'runtime';
  job.error = 'drill-seeded interrupted job';
  job.finishedAt = new Date().toISOString();
  await store.save(job);
  console.log(job.id);
" | tail -1 | tr -d '\r')
[ -n "$SEED_INTERRUPTED_JOB" ] || fail "could not seed the interrupted-job admission fixture"
post_update v1.1.0 "$DRILL_ROOT/api-interrupted.json" correct v1.1.0 || fail "interrupted-job update probe did not return a response"
expect_api_error "$DRILL_ROOT/api-interrupted.json" 409 INTERRUPTED_JOB_UNRESOLVED "unresolved interrupted-job rejection"
api_call POST "/v1/jobs/$SEED_INTERRUPTED_JOB/acknowledge-interrupted" \
  "$(printf '{"confirmJobId":"%s"}' "$SEED_INTERRUPTED_JOB")" correct \
  > "$DRILL_ROOT/api-ack-interrupted.json" || fail "interrupted-job acknowledgment did not return a response"
[ "$(json_field "$DRILL_ROOT/api-ack-interrupted.json" status)" = "200" ] \
  || { cat "$DRILL_ROOT/api-ack-interrupted.json"; fail "interrupted-job acknowledgment was not accepted"; }
[ -n "$(json_field "$DRILL_ROOT/api-ack-interrupted.json" body.data.job.interruptionAcknowledgedAt)" ] \
  || fail "interrupted-job acknowledgment did not persist acknowledgment evidence"
echo "interrupted-job blocking and acknowledgment ok: $SEED_INTERRUPTED_JOB"

# Bearer auth is mandatory, exact target confirmation is mandatory, and a
# newer-but-not-newest complete-train target is refused before a job exists.
post_update v1.1.0 "$DRILL_ROOT/api-no-token.json" absent || fail "unauthenticated update probe did not return a response"
expect_api_error "$DRILL_ROOT/api-no-token.json" 401 UNAUTHORIZED "absent bearer token rejection"
post_update v1.1.0 "$DRILL_ROOT/api-wrong-token.json" wrong || fail "wrong-token update probe did not return a response"
expect_api_error "$DRILL_ROOT/api-wrong-token.json" 401 UNAUTHORIZED "wrong bearer token rejection"
post_update v1.1.0 "$DRILL_ROOT/api-wrong-confirm.json" correct v1.0.0 || fail "wrong-confirm update probe did not return a response"
expect_api_error "$DRILL_ROOT/api-wrong-confirm.json" 400 CONFIRMATION_REQUIRED "wrong confirmTarget rejection"
post_update v1.2.0 "$DRILL_ROOT/api-not-newest.json" correct v1.2.0 || fail "not-newest update probe did not return a response"
expect_api_error "$DRILL_ROOT/api-not-newest.json" 409 TARGET_NOT_COMPLETE_RELEASE "non-newest release-train target rejection"

post_update v1.1.0 "$DRILL_ROOT/api-update-v110.json" correct v1.1.0 || fail "could not start the v1.1.0 update over HTTP"
[ "$(json_field "$DRILL_ROOT/api-update-v110.json" status)" = "202" ] \
  || { cat "$DRILL_ROOT/api-update-v110.json"; fail "v1.1.0 update was not accepted with HTTP 202"; }
JOB=$(json_field "$DRILL_ROOT/api-update-v110.json" body.data.job.id)
[ -n "$JOB" ] || { cat "$DRILL_ROOT/api-update-v110.json"; fail "accepted update response did not include a job id"; }

# A second mutating request must hit the server's single-active-job mutex even
# though the first request was accepted only moments earlier.
post_update v1.1.0 "$DRILL_ROOT/api-concurrent.json" correct v1.1.0 || fail "concurrent update probe did not return a response"
expect_api_error "$DRILL_ROOT/api-concurrent.json" 409 UPDATE_ALREADY_RUNNING "concurrent update rejection"
echo "scenario 1 HTTP admission ok: job $JOB accepted; auth, confirmTarget, release-train and concurrency gates verified"

JOB=$(wait_job_http 270 "$JOB") || fail "job $JOB did not reach a terminal state"
JOBJSON="$DRILL_ROOT/jobcopy-${JOB}.json"
cexec cat "/state/jobs/${JOB}.json" > "$JOBJSON" || fail "cannot read job state for $JOB"
STATUS=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$JOBJSON','utf8')).status)")
[ "$STATUS" = "SUCCEEDED" ] || { node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));console.log(j.error);console.log((j.log||[]).join('\n'))"; fail "scenario 1 job status $STATUS"; }
node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));const required=['plane','console','postgres','redis','silo','silo-init','worker-dns','cell-init','of-sql','of-host','of-provider','cell-controller','plane-loopback','cell-router','backup-runner','tls-materializer','traefik'];const verified=new Set(j.result?.verifiedServices??[]);const missing=required.filter(s=>!verified.has(s));if(missing.length){console.error('missing verified services:',missing.join(','));process.exit(1)}" \
  || fail "scenario 1 did not convergence-gate the production-shaped service inventory"
echo "production-shaped service inventory convergence ok"
node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));const v=j.imageDigests?.releaseVerification;if(!v||v.version!=='v1.1.0'||v.verifiedImages<1||!String(v.url).includes('/image-digests/v1.1.0.txt')){console.error('missing release digest verification evidence',v);process.exit(1)}" \
  || fail "scenario 1 did not verify target images against release digest evidence before rollout"
echo "release digest admission evidence ok"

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
[ "$(version_of of-host)" = "v1.1.0" ] || fail "of-host did not roll to v1.1.0"
[ "$(version_of console)" = "v1.1.0" ] || fail "console did not roll to v1.1.0"
echo "content ok: plane=$(version_of plane) of-host=$(version_of of-host) console=$(version_of console)"
[ "$(docker inspect -f '{{.State.ExitCode}}' updater-drill-cell-init-1 2>/dev/null)" = "0" ] \
  || fail "cell-init did not complete successfully after the upgrade"

cexec grep -q '^OPENFLARE_IMAGE_TAG=v1\.1\.0$' "$DRILL_ENV_FILE" || fail "external .env not pinned to v1.1.0"
cexec grep -q '^UNRELATED_OPERATOR_KEY=preserve-me$' "$DRILL_ENV_FILE" || fail "unrelated env key was not preserved"
cexec grep -q '^DRILL_UPDATE_CONFIG=preserve-this-nonsecret-value$' "$DRILL_ENV_FILE" || fail "nonsecret upgrade config was not preserved"
DRILL_GENERATED_SECRET_VALUE=''
OF_TRAFFIC_ANALYTICS_TOKEN_VALUE=''
PLANE_BACKUP_TOKEN_VALUE=''
for generated_key in DRILL_GENERATED_SECRET OF_TRAFFIC_ANALYTICS_TOKEN PLANE_BACKUP_TOKEN; do
  generated_value=$(cexec sed -n "s/^${generated_key}=//p" "$DRILL_ENV_FILE" | tail -1 | tr -d '\r')
  [ "${#generated_value}" = "64" ] || fail "generated shared secret $generated_key is absent or not 64 hex characters"
  case "$generated_value" in
    *[!0-9a-f]*) fail "generated shared secret $generated_key is not lowercase hex" ;;
  esac
  node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));const log=(j.log||[]).join('\n');if(!log.includes(process.argv[1]+' (64 hex chars)'))process.exit(1)" "$generated_key" \
    || fail "update log does not record generated shared-secret key $generated_key"
  node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));if(JSON.stringify(j).includes(process.argv[1]))process.exit(1)" "$generated_value" \
    || fail "generated shared-secret value for $generated_key leaked into durable job state"
  case "$generated_key" in
    DRILL_GENERATED_SECRET) DRILL_GENERATED_SECRET_VALUE=$generated_value ;;
    OF_TRAFFIC_ANALYTICS_TOKEN) OF_TRAFFIC_ANALYTICS_TOKEN_VALUE=$generated_value ;;
    PLANE_BACKUP_TOKEN) PLANE_BACKUP_TOKEN_VALUE=$generated_value ;;
  esac
done
assert_file_mode_640 "$DRILL_ENV_FILE"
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
# The self-refresh check above proves only that the replacement container
# accepts docker exec. Make the next mutation wait for the authenticated HTTP
# listener too, instead of depending on assertion runtime as implicit startup slack.
for i in $(seq 1 30); do
  if api_call GET /v1/status "" correct > "$DRILL_ROOT/api-status-after-refresh.json"; then
    break
  fi
  sleep 1
done
[ "$(json_field "$DRILL_ROOT/api-status-after-refresh.json" status)" = "200" ]   || { cat "$DRILL_ROOT/api-status-after-refresh.json" 2>/dev/null || true; fail "updater HTTP API did not become ready after self-refresh"; }
render_release_fixture v1.2.0
post_update v1.2.0 "$DRILL_ROOT/api-update-v120.json" correct v1.2.0 || fail "could not start the v1.2.0 update over HTTP"
[ "$(json_field "$DRILL_ROOT/api-update-v120.json" status)" = "202" ] \
  || { cat "$DRILL_ROOT/api-update-v120.json"; fail "v1.2.0 update was not accepted with HTTP 202"; }
JOB=$(json_field "$DRILL_ROOT/api-update-v120.json" body.data.job.id)
[ -n "$JOB" ] || { cat "$DRILL_ROOT/api-update-v120.json"; fail "accepted v1.2.0 response did not include a job id"; }
JOB=$(wait_job_http 360 "$JOB") || fail "job $JOB did not reach a terminal state"
JOBJSON="$DRILL_ROOT/jobcopy-${JOB}.json"
cexec cat "/state/jobs/${JOB}.json" > "$JOBJSON" || fail "cannot read job state for $JOB"
STATUS=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$JOBJSON','utf8')).status)")
[ "$STATUS" = "FAILED" ] || { node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));console.log(j.error,(j.log||[]).join('\n'))"; fail "scenario 2 expected FAILED, got $STATUS"; }
node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));console.log('job error:',j.error)"
node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));if(!/rollback to v1\.1\.0 verified healthy/.test(j.error))process.exit(1)" \
  || fail "job error does not report a health-verified rollback to v1.1.0"
node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));const required=['plane','console','postgres','redis','silo','silo-init','worker-dns','cell-init','of-sql','of-host','of-provider','cell-controller','plane-loopback','cell-router','backup-runner','tls-materializer','traefik'];const verified=new Set(j.rollback?.verifiedServices??[]);const missing=required.filter(s=>!verified.has(s));if(j.rollback?.verified!==true||missing.length){console.error('missing rollback verified services:',missing.join(','));process.exit(1)}" \
  || fail "job state does not record verified rollback convergence across the production-shaped inventory"
node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));const log=j.log||[];if(!log.some(l=>l.includes('ships storage-init; legacy config permission restore not needed'))||log.some(l=>l.includes('rollback-permissions:')))process.exit(1)" \
  || fail "rollback to a storage-init release ran the legacy config permission helper"

# rollback restored the previous release content, health, env pin and
# generated configuration. The last point matters: generated config is outside
# git, so the rollback path must re-run the checked-out release reconcile hook.
sleep 8
[ "$(version_of of-host)" = "v1.1.0" ] || fail "rollback did not restore of-host v1.1.0 (got $(version_of of-host))"
[ "$(version_of plane)" = "v1.1.0" ] || fail "rollback did not restore plane v1.1.0"
cexec grep -q '^OPENFLARE_IMAGE_TAG=v1\.1\.0$' "$DRILL_ENV_FILE" || fail "external .env not rolled back to v1.1.0"
for generated_key in DRILL_GENERATED_SECRET OF_TRAFFIC_ANALYTICS_TOKEN PLANE_BACKUP_TOKEN; do
  case "$generated_key" in
    DRILL_GENERATED_SECRET) expected_generated_value=$DRILL_GENERATED_SECRET_VALUE ;;
    OF_TRAFFIC_ANALYTICS_TOKEN) expected_generated_value=$OF_TRAFFIC_ANALYTICS_TOKEN_VALUE ;;
    PLANE_BACKUP_TOKEN) expected_generated_value=$PLANE_BACKUP_TOKEN_VALUE ;;
  esac
  [ "$(cexec sed -n "s/^${generated_key}=//p" "$DRILL_ENV_FILE" | tail -1 | tr -d '\r')" = "$expected_generated_value" ] \
    || fail "upgrade/rollback rotated generated shared secret $generated_key"
done
[ "$(cexec cat "$DRILL_CONFIG_ROOT/generated/reconcile-ran")" = "v1.1.0" ] || fail "rollback reconcile hook did not restore v1.1.0 generated state"
[ "$(docker inspect -f '{{.State.ExitCode}}' updater-drill-cell-init-1 2>/dev/null)" = "0" ] \
  || fail "rollback cell-init did not complete successfully"
cexec grep -q "openflare-plane:v1\.1\.0 .*@sha256:[a-f0-9]\{64\}" "$DRILL_CONFIG_ROOT/image-digests.txt" \
  || fail "rollback did not restore the v1.1.0 digest record"
if cexec grep -q 'openflare-plane:v1\.2\.0' "$DRILL_CONFIG_ROOT/image-digests.txt"; then
  fail "rollback digest record contains the failed v1.2.0 plane image"
fi
echo "rollback ok: of-host=$(version_of of-host) plane=$(version_of plane), env/generated config/digests reverted"

# ============================================================ scenario 3
say "scenario 3: target-rejected console password fails before mutation"
BACKUP_COUNT_BEFORE=$(cexec find /state/backups -type f | wc -l | tr -d ' ')
WEAK_CONSOLE_PASSWORD='openflare-console-2025'
cexec sh -c "sed -i 's|^CONSOLE_AUTH_PASSWORD=.*|CONSOLE_AUTH_PASSWORD=$WEAK_CONSOLE_PASSWORD|' '$DRILL_ENV_FILE'" \
  || fail "could not write the scenario 3 console password fixture"
ENV_HASH_BEFORE=$(cexec sh -c "sha256sum '$DRILL_ENV_FILE' | cut -d' ' -f1" | tr -d '\r')
[ -n "$ENV_HASH_BEFORE" ] || fail "cannot hash the scenario 3 env fixture"
PLANE_CONTAINER_BEFORE=$(docker inspect -f '{{.Id}}' updater-drill-plane-1 2>/dev/null || echo missing)
[ "$PLANE_CONTAINER_BEFORE" != "missing" ] || fail "cannot inspect the scenario 3 plane container"
post_update v1.2.0 "$DRILL_ROOT/api-update-v120-weak-password.json" correct v1.2.0 \
  || fail "could not start the weak-password v1.2.0 update over HTTP"
[ "$(json_field "$DRILL_ROOT/api-update-v120-weak-password.json" status)" = "202" ] \
  || { cat "$DRILL_ROOT/api-update-v120-weak-password.json"; fail "weak-password v1.2.0 update was not accepted with HTTP 202"; }
JOB=$(json_field "$DRILL_ROOT/api-update-v120-weak-password.json" body.data.job.id)
[ -n "$JOB" ] || { cat "$DRILL_ROOT/api-update-v120-weak-password.json"; fail "accepted weak-password response did not include a job id"; }
JOB=$(wait_job_http 135 "$JOB") || fail "weak-password preflight job $JOB did not reach a terminal state"
JOBJSON="$DRILL_ROOT/jobcopy-${JOB}.json"
cexec cat "/state/jobs/${JOB}.json" > "$JOBJSON" || fail "cannot read job state for $JOB"
STATUS=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$JOBJSON','utf8')).status)")
[ "$STATUS" = "FAILED" ] || { node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));console.log(j.error,(j.log||[]).join('\n'))"; fail "scenario 3 expected FAILED, got $STATUS"; }
node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));if(j.step!=='preflight')process.exit(1)" \
  || fail "weak-password refusal did not fail at preflight"
node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));if(!j.error.includes('CONSOLE_AUTH_PASSWORD is not accepted by the target plane v1.2.0'))process.exit(1)" \
  || fail "weak-password preflight error does not name the setting and target plane"
node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));if(!j.error.includes('openssl rand -hex 16'))process.exit(1)" \
  || fail "weak-password preflight error does not explain how to replace it"
node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));if(JSON.stringify(j).includes(process.argv[1]))process.exit(1)" "$WEAK_CONSOLE_PASSWORD" \
  || fail "weak console password leaked into durable job state"
BACKUP_COUNT_AFTER=$(cexec find /state/backups -type f | wc -l | tr -d ' ')
[ "$BACKUP_COUNT_BEFORE" = "$BACKUP_COUNT_AFTER" ] || fail "weak-password preflight created a backup"
[ "$(git -C "$DRILL_ROOT" describe --tags --exact-match HEAD 2>/dev/null)" = "v1.1.0" ] \
  || fail "weak-password preflight changed the git checkout"
cexec grep -q '^OPENFLARE_IMAGE_TAG=v1\.1\.0$' "$DRILL_ENV_FILE" \
  || fail "weak-password preflight changed the env pin"
[ "$(cexec sh -c "sha256sum '$DRILL_ENV_FILE' | cut -d' ' -f1" | tr -d '\r')" = "$ENV_HASH_BEFORE" ] \
  || fail "weak-password preflight rewrote the authoritative env file"
[ "$(docker inspect -f '{{.Id}}' updater-drill-plane-1 2>/dev/null)" = "$PLANE_CONTAINER_BEFORE" ] \
  || fail "weak-password preflight recreated the plane container"
[ "$(version_of plane)" = "v1.1.0" ] || fail "weak-password preflight mutated running services"
cexec sh -c "sed -i 's|^CONSOLE_AUTH_PASSWORD=.*|CONSOLE_AUTH_PASSWORD=drill-console-password|' '$DRILL_ENV_FILE'" \
  || fail "could not restore the drill console password"
echo "target console-password preflight ok: rejection named, remediation shown, secret withheld, no backup/checkout/env/service mutation"

# ============================================================ scenario 4
say "scenario 4: missing required env/config in v1.3.0 fails closed before mutation"
BACKUP_COUNT_BEFORE=$(cexec find /state/backups -type f | wc -l | tr -d ' ')
render_release_fixture v1.3.0
post_update v1.3.0 "$DRILL_ROOT/api-update-v130.json" correct v1.3.0 || fail "could not start the v1.3.0 update over HTTP"
[ "$(json_field "$DRILL_ROOT/api-update-v130.json" status)" = "202" ] \
  || { cat "$DRILL_ROOT/api-update-v130.json"; fail "v1.3.0 update was not accepted with HTTP 202"; }
JOB=$(json_field "$DRILL_ROOT/api-update-v130.json" body.data.job.id)
[ -n "$JOB" ] || { cat "$DRILL_ROOT/api-update-v130.json"; fail "accepted v1.3.0 response did not include a job id"; }
JOB=$(wait_job_http 135 "$JOB") || fail "preflight job $JOB did not reach a terminal state"
JOBJSON="$DRILL_ROOT/jobcopy-${JOB}.json"
cexec cat "/state/jobs/${JOB}.json" > "$JOBJSON" || fail "cannot read job state for $JOB"
STATUS=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$JOBJSON','utf8')).status)")
[ "$STATUS" = "FAILED" ] || { node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));console.log(j.error,(j.log||[]).join('\n'))"; fail "scenario 4 expected FAILED, got $STATUS"; }
node -e "const j=JSON.parse(require('fs').readFileSync('$JOBJSON','utf8'));if(j.step!=='preflight')process.exit(1)" \
  || fail "scenario 4 did not fail at preflight"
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
echo "scenario 1: v1.0.0 -> v1.1.0 HTTP-admitted external-env upgrade, reconcile, backup and self-refresh verified"
echo "scenario 2: v1.1.0 -> v1.2.0 broken runtime detected, rollback restored services/env/generated config"
echo "scenario 3: v1.2.0 target plane rejected CONSOLE_AUTH_PASSWORD before any mutation"
echo "scenario 4: v1.3.0 missing required env/config was refused before any mutation"
