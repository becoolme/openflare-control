#!/usr/bin/env bash
# Compose regression drill for remote-node upgrades (issue #2472).
#
# Builds tiny per-role cell stand-ins, arranges them in the shipped network
# shape (cell-controller and of-provider share of-host's network namespace;
# the updater is separate), then runs the real updater implementation inside
# the real updater image against the host Docker socket. The three cases are:
#   1. healthy rollout: tenant ingress 404, controller ready -> success
#   2. forced rollback: target controller stays unready -> previous release restored
#   3. false-positive guard: tenant ingress returns 200 while that same target
#      controller stays unready -> the upgrade still rolls back
#
# Everything is namespaced node-upgrade-drill/nodeup-* and removed on exit.
set -euo pipefail

CONTROL_REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DRILL_ROOT="${NODE_UPGRADE_DRILL_ROOT:-/tmp/node-upgrade-drill}"
REGISTRY_PORT="${NODE_UPGRADE_DRILL_REGISTRY_PORT:-5565}"
REGISTRY="localhost:${REGISTRY_PORT}"
UPDATER_IMAGE_LOCAL="${UPDATER_IMAGE_LOCAL:-openflare-updater:node-drill}"
BUILD_UPDATER="${NODE_UPGRADE_DRILL_BUILD_UPDATER:-1}"
KEEP=0
[ "${1:-}" = "--keep" ] && KEEP=1

# The drill deletes and recreates its scratch root before and after every run.
# Require the dedicated name in configurable paths so a mistyped override can
# never broaden that cleanup outside the drill namespace.
if [ -z "$DRILL_ROOT" ] || [ "$DRILL_ROOT" = "/" ] || [[ "$DRILL_ROOT" != *node-upgrade-drill* ]]; then
  echo "NODE UPGRADE DRILL FAILED: NODE_UPGRADE_DRILL_ROOT must stay inside a dedicated node-upgrade-drill directory" >&2
  exit 1
fi

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() { echo "NODE UPGRADE DRILL FAILED: $*" >&2; exit 1; }

# On Linux the updater writes the env pin as root. Use passwordless sudo only
# when it already exists; otherwise leave residue as a warning after the test
# verdict, exactly like the management updater drill.
drill_rm_rf() {
  rm -rf "$@" 2>/dev/null && return 0
  if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
    sudo rm -rf "$@" 2>/dev/null && return 0
  fi
  echo "WARNING: node upgrade drill residue left behind (root-owned): $*" >&2
  return 0
}

node_compose() {
  local project=$1 root=$2
  shift 2
  docker compose \
    -p "$project" \
    --profile update \
    --project-directory "$root" \
    --env-file "$root/.env" \
    -f "$root/docker-compose.yml" \
    "$@"
}

projects=(nodeup-healthy nodeup-rollback nodeup-tenant200)
slugs=(healthy rollback tenant200)

teardown() {
  for i in "${!projects[@]}"; do
    local root="$DRILL_ROOT/${slugs[$i]}"
    if [ -f "$root/.env" ] && [ -f "$root/docker-compose.yml" ]; then
      node_compose "${projects[$i]}" "$root" down -v --remove-orphans >/dev/null 2>&1 || true
    fi
  done
  docker rm -f node-upgrade-drill-registry >/dev/null 2>&1 || true
  drill_rm_rf "$DRILL_ROOT"
  for role in host provider sql cell-controller updater; do
    for version in v1.0.0 v2.0.0 v2.0.1 v2.0.2; do
      docker image rm -f "${REGISTRY}/openflare-${role}:${version}" >/dev/null 2>&1 || true
    done
  done
  # Only remove the updater image when this run built it. With
  # NODE_UPGRADE_DRILL_BUILD_UPDATER=0 the image is an input owned by the
  # caller (CI builds it in an earlier step), not drill residue.
  if [ "$BUILD_UPDATER" = "1" ]; then
    docker image rm -f "$UPDATER_IMAGE_LOCAL" >/dev/null 2>&1 || true
  fi
}
cleanup() {
  if [ "$KEEP" != "1" ]; then
    teardown
  fi
}
trap cleanup EXIT
teardown

say "building fixture and updater images"
if [ "$BUILD_UPDATER" = "1" ]; then
  docker build -f "$CONTROL_REPO_ROOT/apps/updater/Dockerfile" -t "$UPDATER_IMAGE_LOCAL" "$CONTROL_REPO_ROOT" >/dev/null
fi
docker image inspect "$UPDATER_IMAGE_LOCAL" >/dev/null 2>&1 \
  || fail "updater image $UPDATER_IMAGE_LOCAL does not exist; build it or set NODE_UPGRADE_DRILL_BUILD_UPDATER=1"

drill_rm_rf "$DRILL_ROOT"
mkdir -p "$DRILL_ROOT/img"
cd "$DRILL_ROOT/img"

cat > fixture-server.js <<'EOF_SERVER'
const { createServer } = require('node:http')
const { readFileSync } = require('node:fs')

process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))

const role = process.env.ROLE || readFileSync('/fixture-role', 'utf8').trim()
const version = readFileSync('/fixture-version', 'utf8').trim()
const controllerMode = readFileSync('/fixture-controller-mode', 'utf8').trim()

function send(response, status, body, type = 'text/plain') {
  response.writeHead(status, { 'content-type': type })
  response.end(body)
}

function listen(port, host, handler) {
  const server = createServer((request, response) => {
    try {
      handler(request, response)
    } catch (error) {
      send(response, 500, `fixture error: ${error.message}`)
    }
  })
  server.listen(port, host)
  return server
}

function health(response) {
  send(response, 200, 'ok')
}

if (role === 'of-host') {
  listen(8080, '0.0.0.0', (_request, response) => {
    const status = Number(process.env.TENANT_STATUS || '404')
    send(response, status, `tenant ${version}`)
  })
  listen(9091, '127.0.0.1', (_request, response) => health(response))
} else if (role === 'cell-controller') {
  listen(9090, '127.0.0.1', (request, response) => {
    const path = new URL(request.url, 'http://fixture').pathname
    if (path === '/healthz') return health(response)
    if (path === '/readyz/converged') {
      const ready = controllerMode === 'ready'
      const body = JSON.stringify({ status: ready ? 'ready' : 'not-ready' })
      const status = ready || controllerMode === 'unready-200' ? 200 : 503
      return send(response, status, body, 'application/json')
    }
    return send(response, 404, 'not found')
  })
} else if (role === 'of-provider') {
  listen(19543, '127.0.0.1', (_request, response) => health(response))
} else if (role === 'of-sql') {
  listen(8082, '0.0.0.0', (_request, response) => health(response))
} else {
  throw new Error(`unknown fixture role: ${role}`)
}
console.log(`node-upgrade fixture ${role} ${version} listening`)
EOF_SERVER

cat > Dockerfile.fixture <<'EOF_DOCKERFILE'
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
ARG VERSION
ARG ROLE
ARG CONTROLLER_MODE=ready
COPY fixture-server.js /fixture/server.js
RUN printf '%s\n' "$VERSION" > /fixture-version \
    && printf '%s\n' "$CONTROLLER_MODE" > /fixture-controller-mode \
    && printf '%s\n' "$ROLE" > /fixture-role
CMD ["node", "/fixture/server.js"]
EOF_DOCKERFILE

FIXTURE_BASE_IMAGE=node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
if ! docker image inspect "$FIXTURE_BASE_IMAGE" >/dev/null 2>&1; then
  docker pull -q "$FIXTURE_BASE_IMAGE" >/dev/null
fi

say "starting local registry on :${REGISTRY_PORT}"
docker run -d --name node-upgrade-drill-registry -p "127.0.0.1:${REGISTRY_PORT}:5000" \
  registry:2@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373 >/dev/null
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
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] \
    || fail "unable to read local registry digest for ${image}:${tag} (got ${digest:-empty})"
  printf '%s' "$digest"
}

# v1 is the healthy previous release. v2.0.0 is the healthy target. v2.0.1
# answers 503, while v2.0.2 answers HTTP 200 with a non-ready controller body:
# accepting status alone must still fail the rollout.
for spec in 'v1.0.0 ready' 'v2.0.0 ready' 'v2.0.1 unready' 'v2.0.2 unready-200'; do
  set -- $spec
  version=$1
  controller_mode=$2
  for role in host provider sql cell-controller; do
    fixture_role="of-$role"
    if [ "$role" = cell-controller ]; then
      fixture_role=cell-controller
    fi
    docker build -q \
      -f Dockerfile.fixture \
      --build-arg "VERSION=$version" \
      --build-arg "ROLE=$fixture_role" \
      --build-arg "CONTROLLER_MODE=$controller_mode" \
      -t "${REGISTRY}/openflare-${role}:${version}" \
      . >/dev/null
    docker push -q "${REGISTRY}/openflare-${role}:${version}" >/dev/null
  done
  docker tag "$UPDATER_IMAGE_LOCAL" "${REGISTRY}/openflare-updater:${version}"
  docker push -q "${REGISTRY}/openflare-updater:${version}" >/dev/null
done

# Prove the daemon resolves the same localhost registry the updater's docker
# socket will use; containers never resolve the registry themselves.
docker pull -q "${REGISTRY}/openflare-host:v1.0.0" >/dev/null \
  || fail "daemon cannot pull from localhost:${REGISTRY_PORT}"

mkdir -p "$DRILL_ROOT/evidence"
for spec in 'v1.0.0 ready' 'v2.0.0 ready' 'v2.0.1 unready' 'v2.0.2 unready-200'; do
  set -- $spec
  version=$1
  evidence="$DRILL_ROOT/evidence/${version}.txt"
  {
    echo '# fixture node upgrade drill evidence'
    echo "# tag: ${version}"
    for role in sql provider host cell-controller updater; do
      digest=$(registry_manifest_digest "openflare-${role}" "$version")
      echo "${REGISTRY}/openflare-${role}@${digest}"
    done
  } > "$evidence"
done

write_driver() {
  local root=$1
  cat > "$root/node-upgrade-driver.mjs" <<'EOF_DRIVER'
import { readFile, writeFile } from 'node:fs/promises'
import { performNodeUpgrade } from 'file:///app/lib/nodeUpgrade.mjs'

const target = process.argv[2]
if (!target) throw new Error('target version argument is required')
const evidence = await readFile('/node/evidence.txt', 'utf8')
const fetchImpl = async (url) => {
  if (String(url).endsWith('image-digests.txt')) {
    return { ok: true, status: 200, text: async () => evidence }
  }
  return { ok: false, status: 404, text: async () => '' }
}

let outcome
try {
  const result = await performNodeUpgrade({
    version: target,
    nodeRoot: '/node',
    env: { ...process.env, OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS: '1' },
    fetchImpl,
    sigstore: { allowUnsignedReleaseAssets: true },
    readyTimeoutMs: 4_000,
    readyPollMs: 250,
    log: async (line) => console.log(line),
  })
  outcome = { status: 'success', version: result.version, previousVersion: result.previousVersion }
} catch (error) {
  outcome = {
    status: 'failed',
    step: error?.step ?? 'unknown',
    message: error instanceof Error ? error.message : String(error),
    rolledBack: error?.rolledBack === true,
    rollbackError: error?.rollbackError ?? null,
  }
}
await writeFile('/node/outcome.json', `${JSON.stringify(outcome, null, 2)}\n`)
console.log(`NODE_UPGRADE_OUTCOME ${JSON.stringify(outcome)}`)
EOF_DRIVER
}

write_compose() {
  local root=$1
  cat > "$root/docker-compose.yml" <<'EOF_COMPOSE'
services:
  of-host:
    image: ${OPENFLARE_REGISTRY}/openflare-host:${OPENFLARE_IMAGE_TAG:-v1.0.0}
    stop_grace_period: 2s
    environment:
      ROLE: of-host
      TENANT_STATUS: ${TENANT_STATUS:-404}
    ports:
      - '127.0.0.1::8080'
    healthcheck:
      test:
        [
          'CMD-SHELL',
          "node -e \"fetch('http://127.0.0.1:9091/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"",
        ]
      interval: 1s
      timeout: 2s
      retries: 20
      start_period: 1s

  cell-controller:
    image: ${OPENFLARE_REGISTRY}/openflare-cell-controller:${OPENFLARE_IMAGE_TAG:-v1.0.0}
    stop_grace_period: 2s
    network_mode: 'service:of-host'
    environment:
      ROLE: cell-controller
    depends_on:
      of-host:
        condition: service_healthy
    healthcheck:
      test:
        [
          'CMD-SHELL',
          "node -e \"fetch('http://127.0.0.1:9090/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"",
        ]
      interval: 1s
      timeout: 2s
      retries: 20
      start_period: 1s

  of-provider:
    image: ${OPENFLARE_REGISTRY}/openflare-provider:${OPENFLARE_IMAGE_TAG:-v1.0.0}
    stop_grace_period: 2s
    network_mode: 'service:of-host'
    environment:
      ROLE: of-provider
    depends_on:
      of-host:
        condition: service_healthy
    healthcheck:
      test:
        [
          'CMD-SHELL',
          "node -e \"fetch('http://127.0.0.1:19543/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"",
        ]
      interval: 1s
      timeout: 2s
      retries: 20
      start_period: 1s

  of-sql:
    image: ${OPENFLARE_REGISTRY}/openflare-sql:${OPENFLARE_IMAGE_TAG:-v1.0.0}
    stop_grace_period: 2s
    environment:
      ROLE: of-sql
    healthcheck:
      test:
        [
          'CMD-SHELL',
          "node -e \"fetch('http://127.0.0.1:8082/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"",
        ]
      interval: 1s
      timeout: 2s
      retries: 20
      start_period: 1s

  updater:
    profiles: ['update']
    image: ${OPENFLARE_REGISTRY}/openflare-updater:${OPENFLARE_IMAGE_TAG:-v1.0.0}
    user: '0:0'
    command: ['node', '-e', 'setInterval(() => {}, 1000)']
    environment:
      OF_NODE_COMPOSE_PROJECT: ${COMPOSE_PROJECT_NAME:-}
      OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS: '1'
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ${OPENFLARE_NODE_ROOT}:/node
    # A trivial passing check instead of `disable: true`: older Compose
    # releases (the CI runner's) reject `up --wait` for a container whose
    # image healthcheck was disabled ("has no healthcheck configured").
    healthcheck:
      test: ['CMD', 'node', '-e', '']
      interval: 1s
      timeout: 2s
      retries: 20
      start_period: 1s
EOF_COMPOSE
}

write_case() {
  local slug=$1 project=$2 target=$3 tenant_status=$4
  local root="$DRILL_ROOT/$slug"
  mkdir -p "$root"
  write_compose "$root"
  write_driver "$root"
  cp "$DRILL_ROOT/evidence/${target}.txt" "$root/evidence.txt"
  cat > "$root/.env" <<EOF_ENV
COMPOSE_PROJECT_NAME=${project}
OPENFLARE_NODE_ROOT=${root}
OPENFLARE_REGISTRY=${REGISTRY}
OPENFLARE_IMAGE_TAG=v1.0.0
TENANT_STATUS=${tenant_status}
EOF_ENV
  node_compose "$project" "$root" up -d --wait >/dev/null \
    || fail "initial ${slug} fixture did not become healthy"
}

json_field() {
  local file=$1 field=$2
  node -e 'const j=require(process.argv[1]); const v=j[process.argv[2]]; console.log(v === undefined || v === null ? "" : String(v))' "$file" "$field"
}

assert_service_image() {
  local project=$1 root=$2 service=$3 role=$4 version=$5
  local container running expected
  container=$(node_compose "$project" "$root" ps -q "$service") \
    || fail "cannot resolve ${service} in ${project}"
  running=$(docker inspect -f '{{.Image}}' "$container" 2>/dev/null || true)
  expected=$(docker image inspect -f '{{.Id}}' "${REGISTRY}/openflare-${role}:${version}" 2>/dev/null || true)
  [ -n "$running" ] && [ -n "$expected" ] && [ "$running" = "$expected" ] \
    || fail "${project}/${service} does not run openflare-${role}:${version} (container ${running:-missing}, image ${expected:-missing})"
}

run_upgrade() {
  local project=$1 root=$2 target=$3
  if ! node_compose "$project" "$root" exec -T updater node /node/node-upgrade-driver.mjs "$target" \
    > "$root/driver.log" 2>&1; then
    cat "$root/driver.log" >&2
    fail "node upgrade driver crashed in ${project}"
  fi
  [ -f "$root/outcome.json" ] || { cat "$root/driver.log" >&2; fail "driver wrote no outcome in ${project}"; }
}

tenant_probe_status() {
  local project=$1 root=$2
  node_compose "$project" "$root" exec -T updater node -e \
    "fetch('http://of-host:8080/readyz/converged').then(r=>console.log(r.status)).catch(e=>{console.error(e.message);process.exit(1)})" \
    2>/dev/null | tail -1
}

say "scenario 1: healthy rollout probes the controller namespace"
write_case healthy nodeup-healthy v2.0.0 404
run_upgrade nodeup-healthy "$DRILL_ROOT/healthy" v2.0.0
[ "$(json_field "$DRILL_ROOT/healthy/outcome.json" status)" = success ] \
  || { cat "$DRILL_ROOT/healthy/driver.log" >&2; fail "healthy rollout did not succeed"; }
grep -q '^OPENFLARE_IMAGE_TAG=v2\.0\.0$' "$DRILL_ROOT/healthy/.env" \
  || fail "healthy rollout did not persist the target env pin"
assert_service_image nodeup-healthy "$DRILL_ROOT/healthy" of-sql sql v2.0.0
assert_service_image nodeup-healthy "$DRILL_ROOT/healthy" of-host host v2.0.0
assert_service_image nodeup-healthy "$DRILL_ROOT/healthy" of-provider provider v2.0.0
assert_service_image nodeup-healthy "$DRILL_ROOT/healthy" cell-controller cell-controller v2.0.0
echo "healthy rollout ok: tenant 404 did not masquerade as controller convergence"

say "scenario 2: unready target controller forces a verified rollback"
write_case rollback nodeup-rollback v2.0.1 404
run_upgrade nodeup-rollback "$DRILL_ROOT/rollback" v2.0.1
[ "$(json_field "$DRILL_ROOT/rollback/outcome.json" status)" = failed ] \
  || { cat "$DRILL_ROOT/rollback/driver.log" >&2; fail "unready target unexpectedly succeeded"; }
[ "$(json_field "$DRILL_ROOT/rollback/outcome.json" step)" = readyz ] \
  || { cat "$DRILL_ROOT/rollback/outcome.json"; fail "unready target did not fail at readyz"; }
[ "$(json_field "$DRILL_ROOT/rollback/outcome.json" rolledBack)" = true ] \
  || { cat "$DRILL_ROOT/rollback/outcome.json"; fail "unready target did not roll back"; }
grep -q '^OPENFLARE_IMAGE_TAG=v1\.0\.0$' "$DRILL_ROOT/rollback/.env" \
  || fail "forced rollback did not restore the previous env pin"
assert_service_image nodeup-rollback "$DRILL_ROOT/rollback" of-sql sql v1.0.0
assert_service_image nodeup-rollback "$DRILL_ROOT/rollback" of-host host v1.0.0
assert_service_image nodeup-rollback "$DRILL_ROOT/rollback" of-provider provider v1.0.0
assert_service_image nodeup-rollback "$DRILL_ROOT/rollback" cell-controller cell-controller v1.0.0
echo "forced rollback ok: previous images and controller convergence verified"

say "scenario 3: tenant HTTP 200 is not controller convergence"
write_case tenant200 nodeup-tenant200 v2.0.2 200
[ "$(tenant_probe_status nodeup-tenant200 "$DRILL_ROOT/tenant200")" = 200 ] \
  || fail "fixture tenant handler did not return 200 from the updater namespace"
run_upgrade nodeup-tenant200 "$DRILL_ROOT/tenant200" v2.0.2
[ "$(json_field "$DRILL_ROOT/tenant200/outcome.json" status)" = failed ] \
  || { cat "$DRILL_ROOT/tenant200/driver.log" >&2; fail "tenant HTTP 200 was accepted as convergence"; }
[ "$(json_field "$DRILL_ROOT/tenant200/outcome.json" rolledBack)" = true ] \
  || { cat "$DRILL_ROOT/tenant200/outcome.json"; fail "tenant HTTP 200 case did not roll back"; }
grep -q '^OPENFLARE_IMAGE_TAG=v1\.0\.0$' "$DRILL_ROOT/tenant200/.env" \
  || fail "tenant HTTP 200 case did not restore the previous env pin"
assert_service_image nodeup-tenant200 "$DRILL_ROOT/tenant200" of-sql sql v1.0.0
assert_service_image nodeup-tenant200 "$DRILL_ROOT/tenant200" of-host host v1.0.0
assert_service_image nodeup-tenant200 "$DRILL_ROOT/tenant200" of-provider provider v1.0.0
assert_service_image nodeup-tenant200 "$DRILL_ROOT/tenant200" cell-controller cell-controller v1.0.0
echo "false-positive guard ok: tenant 200 never substitutes for the loopback controller"

say "NODE UPGRADE DRILL PASSED"
echo "scenario 1: healthy rollout succeeded through the shared network namespace probe"
echo "scenario 2: unready target controller rolled back to the verified previous release"
echo "scenario 3: tenant HTTP 200 and a non-ready controller body still failed and rolled back"
