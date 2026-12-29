#!/usr/bin/env bash
# install-node.sh — provision this server as an OpenFlare worker node.
#
# A node runs only the cell stack (of-host + cell-controller + provider +
# sql + redis + silo) and pulls desired state from the management plane
# over HTTPS. It has no control plane, no database of record, no edge
# proxy — the management node's Traefik/cell-router reach this node's
# of-host ingress for tenant traffic.
#
# Prerequisites (see scripts/enroll-node.sh on the management node):
#   export OF_CELL_ID=...            # cell identity, chosen at enrollment
#   export OF_CELL_TOKEN=...         # scoped pull credential (64 hex)
#   export OF_SIGNING_KEY_ID=...     # snapshot verification key id
#   export OF_SIGNING_PUBLIC_KEY=... # snapshot verification public key
#
# Usage:
#   sudo ./scripts/install-node.sh \
#     --plane-url https://api.example.com \
#     --trusted-cidr 203.0.113.10/32 \
#     --bind 10.8.0.12 \       # optional; see below
#     --plane-ca ./plane-ca.pem \  # optional; private plane CA, see below
#     --with-updater           # opt-in node updater (update profile)
#
# --trusted-cidr is the management node's egress address as this node will
# see it (public IP for NATed docker egress, or the tunnel/LAN address for
# private interconnects). It governs client-IP attribution trust, not
# reachability — but do firewall the ingress port down to it anyway.
#
# --bind is the address of THIS node's interface facing the management
# node; the tenant ingress (of-host :8080) publishes there only. It
# defaults to the source address the kernel routes to --trusted-cidr
# (then the default route), and the installer fails if none can be
# detected — pass --bind <ip> explicitly in that case. A wildcard bind
# (0.0.0.0 / [::]) is never a default: it publishes plaintext tenant
# ingress on every interface, bypassing the management node's Traefik
# edge (TLS termination, path sanitization, host exclusions) entirely,
# so it requires the explicit --allow-wildcard-bind opt-in plus a
# firewall restricting the port to --trusted-cidr.
#
# --plane-ca is for a plane whose TLS certificate chains to a private CA.
# Pass the PEM file holding the issuing CA certificate(s), not the plane's
# own certificate and never a key. The installer copies it to
# <config-root>/config/plane-ca.pem (re-run with a new file to rotate) and
# points of-host and cell-controller at it (OF_TLS_EXTRA_CA_FILE in .env).
# The CA is trusted in addition to the bundled public roots; TLS
# verification is never turned off. The cell images honor it from the
# runtime release that added OF_TLS_EXTRA_CA_FILE (see docs/upgrades.md);
# older images ignore it.
#
# Release images: the cell runs the release named by OPENFLARE_IMAGE_TAG
# (environment, then the persisted .env, then the checkout's compose
# default). Before anything is pulled, the installer downloads that
# release's signed image-digests.txt, verifies it with the pinned cosign
# (scripts/install/node-release-digests.sh, shared with install.sh), and
# writes the compose project with tag@digest references, so the node only
# ever runs the exact artifacts the release recorded. It fails closed when
# the evidence is missing or does not verify. Upgrading a node means
# re-running this script with the new OPENFLARE_IMAGE_TAG. The verifier
# knobs and the emergency OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1 hatch
# behave as documented in docs/image-pinning.md; OPENFLARE_REGISTRY mirrors
# must copy manifests unchanged.
set -euo pipefail

die() { echo "install-node: error: $*" >&2; exit 1; }
info() { echo "install-node: $*" >&2; }

# ---------- arguments ----------
PLANE_URL=''
CONFIG_ROOT='/var/lib/openflare-node'
TRUSTED_CIDR=''
TRAEFIK_IP='172.31.42.250'
EDGE_MODE='dns-only'
CF_CIDRS=''
# Empty means "not chosen yet": resolved below from the persisted .env or
# detected from the route to --trusted-cidr. Never a wildcard default.
OF_BIND=''
ALLOW_WILDCARD_BIND=0
OF_PORT='8080'
WITH_UPDATER=0
PLANE_CA=''

while [ $# -gt 0 ]; do
  case "$1" in
    --plane-url) PLANE_URL="${2:-}"; shift 2 ;;
    --config-root) CONFIG_ROOT="${2:-}"; shift 2 ;;
    --trusted-cidr) TRUSTED_CIDR="${2:-}"; shift 2 ;;
    --traefik-ip) TRAEFIK_IP="${2:-}"; shift 2 ;;
    --edge-mode) EDGE_MODE="${2:-}"; shift 2 ;;
    --cf-cidrs) CF_CIDRS="${2:-}"; shift 2 ;;
    --bind) OF_BIND="${2:-}"; shift 2 ;;
    --allow-wildcard-bind) ALLOW_WILDCARD_BIND=1; shift ;;
    --port) OF_PORT="${2:-}"; shift 2 ;;
    --with-updater) WITH_UPDATER=1; shift ;;
    --plane-ca) PLANE_CA="${2:-}"; shift 2 ;;
    -h|--help)
      sed -n '2,48p' "$0"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

# ---------- input validation ----------
[ -n "$PLANE_URL" ] || die "--plane-url is required (the plane internal API as reachable from this node)"
case "$PLANE_URL" in
  https://*) ;;
  *) die "--plane-url must use https — remote cells refuse plaintext non-loopback control planes" ;;
esac
PLANE_URL="${PLANE_URL%/}"
[ -n "$TRUSTED_CIDR" ] || die "--trusted-cidr is required (management node egress CIDR, e.g. 203.0.113.10/32)"
case "$EDGE_MODE" in
  dns-only|proxied|mixed) ;;
  *) die "--edge-mode must be dns-only, proxied, or mixed" ;;
esac
if [ "$EDGE_MODE" != 'dns-only' ] && [ -z "$CF_CIDRS" ]; then
  die "--cf-cidrs is required when --edge-mode is $EDGE_MODE (copy OPENFLARE_TRAEFIK_TRUSTED_IPS from the management install)"
fi
# A private plane CA only ever adds a trust anchor. Refuse anything that is
# not a plain certificate bundle here, before any probe or host change: the
# runtime would refuse it at startup anyway (fail closed), and a private key
# must never be copied onto a node.
if [ -n "$PLANE_CA" ]; then
  { [ -f "$PLANE_CA" ] && [ -r "$PLANE_CA" ]; } || die "--plane-ca ${PLANE_CA}: not a readable file"
  [ "$(wc -c <"$PLANE_CA")" -le 1048576 ] || die "--plane-ca ${PLANE_CA}: larger than 1 MiB — expected a PEM CA bundle"
  if grep -q 'PRIVATE KEY-----' "$PLANE_CA"; then
    die "--plane-ca ${PLANE_CA}: contains a private key — pass only the CA certificate(s)"
  fi
  grep -q -e '-----BEGIN CERTIFICATE-----' "$PLANE_CA" ||
    die "--plane-ca ${PLANE_CA}: no PEM CERTIFICATE block — expected the CA certificate that issued the plane's TLS certificate"
  if command -v openssl >/dev/null 2>&1; then
    openssl x509 -noout -in "$PLANE_CA" 2>/dev/null || die "--plane-ca ${PLANE_CA}: the first certificate does not parse"
    openssl x509 -noout -text -in "$PLANE_CA" 2>/dev/null | grep -q 'CA:TRUE' ||
      info "WARNING: --plane-ca ${PLANE_CA}: the first certificate is not marked CA:TRUE — pass the issuing CA, not the plane's own certificate"
  fi
fi

# ---------- ingress bind (fail closed, never wildcard by default) ----------
# Publishing of-host on 0.0.0.0 (the old default) exposes tenant ingress on
# every interface of this node: direct plaintext requests with
# attacker-chosen Host/forwarding headers reach tenant workers without
# passing the management node's Traefik TLS termination, path
# sanitization, or host exclusions. The bind must therefore name one
# specific interface — the one facing the management node — and a
# wildcard bind is an explicit, acknowledged opt-in only. This runs
# before any preflight, network probe, or filesystem write so a bad bind
# refuses the install without touching the host.
is_wildcard_bind() {
  case "$1" in
    '0.0.0.0'|'::'|'[::]') return 0 ;;
    *) return 1 ;;
  esac
}

validate_bind_address() {
  local value="$1"
  if [[ "$value" =~ ^\[[0-9A-Fa-f:]+\]$ ]]; then return 0; fi
  if [[ "$value" =~ ^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$ ]]; then return 0; fi
  die "invalid bind address '${value}' (from --bind or a persisted OF_BIND in .env) — expected one IPv4 address, one bracketed IPv6 address ([...]), or one hostname (no CIDR, port, or whitespace)"
}

detect_bind_address() {
  # Prefer the source address the kernel picks toward the trusted CIDR:
  # that is the interface facing the management node (the tunnel/LAN
  # interface for private interconnects, the public one otherwise).
  # Fall back to the default route, then to the first non-loopback IPv4.
  local target="${TRUSTED_CIDR%%/*}"
  local src=''
  if command -v ip >/dev/null 2>&1; then
    case "$target" in
      *:*)
        src="$(ip -6 route get "$target" 2>/dev/null | sed -n 's/.* src \([0-9A-Fa-f:]*\).*/\1/p' | head -1)" || true ;;
      [0-9]*)
        src="$(ip -4 route get "$target" 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -1)" || true ;;
    esac
    if [ -z "$src" ]; then
      src="$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -1)" || true
    fi
    if [ -n "$src" ]; then printf '%s' "$src"; return 0; fi
  fi
  if command -v hostname >/dev/null 2>&1; then
    hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+(\.[0-9]+){3}$' | grep -vE '^(127\.|0\.)' | head -1 || true
  fi
}

# Resolution order: the OF_BIND an earlier install persisted in .env
# (operator edits win over --bind, the same write-once contract
# persist_env applies below), then explicit --bind, then detection. A
# node re-installed after the old wildcard default therefore refuses
# loudly instead of silently keeping 0.0.0.0 from its inherited .env —
# and a persisted specific bind keeps working even where detection
# cannot run.
PERSISTED_BIND=''
if [ -f "${CONFIG_ROOT}/.env" ]; then
  PERSISTED_BIND="$(grep -E '^OF_BIND=' "${CONFIG_ROOT}/.env" 2>/dev/null | head -1 | cut -d= -f2- || true)"
fi
if [ -n "$PERSISTED_BIND" ]; then
  if [ -n "$OF_BIND" ] && [ "$OF_BIND" != "$PERSISTED_BIND" ]; then
    info "keeping OF_BIND=${PERSISTED_BIND} persisted in ${CONFIG_ROOT}/.env (operator edits win over --bind ${OF_BIND}); edit .env to change the ingress bind"
  fi
  OF_BIND="$PERSISTED_BIND"
fi
if [ -z "$OF_BIND" ]; then
  OF_BIND="$(detect_bind_address)"
  case "$OF_BIND" in
    *:*)
      case "$OF_BIND" in
        '['*) ;;
        *) OF_BIND="[${OF_BIND}]" ;;
      esac
      ;;
  esac
  [ -n "$OF_BIND" ] || die "--bind is required: could not detect this node's interface address facing the management node (trusted CIDR ${TRUSTED_CIDR}) — pass --bind <interface-ip> explicitly; a wildcard bind is never assumed"
  info "detected ingress bind ${OF_BIND}; pass --bind to override"
fi
if is_wildcard_bind "$OF_BIND" && [ "$ALLOW_WILDCARD_BIND" != 1 ]; then
  die "refusing wildcard ingress bind OF_BIND=${OF_BIND}: publishing tenant ingress on every interface bypasses the Traefik edge (TLS, path sanitization, host exclusions) — pass --bind <specific-interface-ip-facing-the-management-node>, or explicitly --allow-wildcard-bind if port ${OF_PORT} is firewalled to ${TRUSTED_CIDR}"
fi
# Docker's short ports syntax needs a bracketed IPv6 host_ip.
case "$OF_BIND" in '::') OF_BIND='[::]' ;; esac
validate_bind_address "$OF_BIND"
if is_wildcard_bind "$OF_BIND"; then
  info "WARNING: wildcard ingress bind explicitly allowed (--allow-wildcard-bind) — port ${OF_PORT} publishes on every interface; firewall it to ${TRUSTED_CIDR} (management egress) or tenant ingress bypasses the Traefik edge"
else
  info "tenant ingress publishes on ${OF_BIND}:${OF_PORT} only"
fi

: "${OF_CELL_ID:?set OF_CELL_ID (enroll-node.sh output)}"
: "${OF_CELL_TOKEN:?set OF_CELL_TOKEN (enroll-node.sh output)}"
: "${OF_SIGNING_KEY_ID:?set OF_SIGNING_KEY_ID (enroll-node.sh output)}"
: "${OF_SIGNING_PUBLIC_KEY:?set OF_SIGNING_PUBLIC_KEY (enroll-node.sh output)}"
case "$OF_CELL_TOKEN" in
  *[!0-9a-fA-F]*|'') die 'OF_CELL_TOKEN must be hex (64 chars)' ;;
esac
[ "${#OF_CELL_TOKEN}" -eq 64 ] || die 'OF_CELL_TOKEN must be exactly 64 hex chars'

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
TEMPLATE_DIR="${REPO_ROOT}/deploy/docker/all-in-one/config"
NODE_COMPOSE="${REPO_ROOT}/deploy/docker/node/docker-compose.yml"
[ -f "${TEMPLATE_DIR}/of-host.toml" ] || die "config templates not found at ${TEMPLATE_DIR} — run from the repository checkout"
[ -f "$NODE_COMPOSE" ] || die "node compose file not found at ${NODE_COMPOSE}"

# ---------- preflight ----------
[ "$(id -u)" -eq 0 ] || die 'must run as root (writes /var/lib and talks to the docker daemon)'
command -v docker >/dev/null || die 'docker is not installed — install Docker first (see install.sh preflight for supported distros)'
docker info >/dev/null 2>&1 || die 'docker daemon is not reachable'
docker compose version >/dev/null 2>&1 || die 'docker compose plugin is required'
command -v node >/dev/null || die 'node >= 20 is required for config rendering'
NODE_MAJOR="$(node -e 'process.stdout.write(String(process.versions.node.split(".")[0]))')"
[ "$NODE_MAJOR" -ge 20 ] || die "node >= 20 is required (found $(node --version))"

# Probe the plane with the cell token before touching anything: a 401 here
# is a wrong/revoked token, a connection failure is a wrong URL or missing
# firewall rule — both are far easier to diagnose now than from a
# crash-looping cell-controller.
# -f must NOT be here: curl -f exits nonzero on HTTP errors, and because -w
# has already printed the status code by then, a trailing `|| echo` fallback
# concatenates onto it ("401" + "000" = "401000") — every outcome used to
# fall through to the success branch, making this probe decoration. Without
# -f, curl exits 0 for any HTTP response and prints exactly the code; on
# transport failure it prints 000 itself (nonzero exit, swallowed by ||true).
info "probing ${PLANE_URL} with the cell token"
# The token reaches curl on stdin (`-H @-`, curl 7.55+), never through argv:
# process arguments are visible to every local user via `ps` and
# /proc/<pid>/cmdline while the probe runs.
# With --plane-ca the probe trusts that CA (curl --cacert replaces curl's
# default store, so a transport failure retries once on the default store:
# the CA is additive, exactly as in the cell services).
probe_plane() { # extra curl args
  printf 'authorization: Bearer %s\n' "$OF_CELL_TOKEN" |
    curl -sS -o /dev/null -w '%{http_code}' --max-time 15 "$@" -H @- \
      "${PLANE_URL}/api/internal/clusters/${OF_CELL_ID}/of/desired" 2>/dev/null || true
}
if [ -n "$PLANE_CA" ]; then
  PROBE="$(probe_plane --cacert "$PLANE_CA")"
  [ "${PROBE:-000}" != 000 ] || PROBE="$(probe_plane)"
else
  PROBE="$(probe_plane)"
fi
PROBE="${PROBE:-000}"
case "$PROBE" in
  000) die "plane is unreachable at ${PLANE_URL} — check the URL, DNS, and the management node's firewall" ;;
  401|403) die "plane rejected the cell token (HTTP ${PROBE}) — re-run enroll-node.sh; tokens are mint-once" ;;
  2*|404) info "plane answered HTTP ${PROBE} — credentials accepted" ;;
  *) die "plane answered HTTP ${PROBE} — neither an auth failure nor a healthy answer; check the plane before installing" ;;
esac

# ---------- release image evidence ----------
# The cell images are pinned to the exact digests recorded in the signed
# release evidence before anything is pulled: a tag is a mutable pointer, a
# digest is the artifact. The tag is resolved exactly as compose would
# interpolate it (environment, then the persisted .env, then the checkout's
# compose default), the evidence is sigstore-verified by the same code the
# all-in-one installer uses, and the compose project is written with
# tag@digest references. Any failure stops here, before the node is touched.
IMAGE_TAG="${OPENFLARE_IMAGE_TAG:-}"
if [ -z "$IMAGE_TAG" ] && [ -f "${CONFIG_ROOT}/.env" ]; then
  IMAGE_TAG="$(sed -n 's/^OPENFLARE_IMAGE_TAG=//p' "${CONFIG_ROOT}/.env" | tail -1 | tr -d "\"'")"
fi
if [ -z "$IMAGE_TAG" ]; then
  IMAGE_TAG="$(sed -n 's/.*openflare-host:${OPENFLARE_IMAGE_TAG:-\([^}]*\)}.*/\1/p' "$NODE_COMPOSE" | head -1)"
fi
[ -n "$IMAGE_TAG" ] || die "unable to determine the release image tag from ${NODE_COMPOSE}"
NODE_WORK="$(mktemp -d "${TMPDIR:-/tmp}/openflare-node.XXXXXX")"
trap 'rm -rf -- "$NODE_WORK"' EXIT
info "verifying the signed release image digests for ${IMAGE_TAG}"
bash "${SCRIPT_DIR}/install/node-release-digests.sh" "$IMAGE_TAG" "${NODE_WORK}/image-digests.txt" ||
  die "release image digests for ${IMAGE_TAG} could not be verified — refusing to pull unpinned images (see docs/image-pinning.md)"
node "${SCRIPT_DIR}/install-node-pin-images.mjs" \
  --digests "${NODE_WORK}/image-digests.txt" --tag "$IMAGE_TAG" \
  --compose "$NODE_COMPOSE" --out "${NODE_WORK}/docker-compose.yml" ||
  die "unable to pin the cell images to the ${IMAGE_TAG} release digests"

# ---------- layout ----------
info "preparing ${CONFIG_ROOT}"
mkdir -p "${CONFIG_ROOT}"/{run,config,data,cc-data,sql-data,kv-data,r2-data}
mkdir -p "${CONFIG_ROOT}/run/secrets" "${CONFIG_ROOT}/run/pod-delivery" \
  "${CONFIG_ROOT}/run/render-inputs" "${CONFIG_ROOT}/run/listeners" \
  "${CONFIG_ROOT}/vectorize-data/store" "${CONFIG_ROOT}/updater-state"
chmod 700 "${CONFIG_ROOT}/vectorize-data/store" "${CONFIG_ROOT}/updater-state"
# Same 0700 shared run dirs as the all-in-one init-cell: cell-controller
# refuses to start on a [[pods]].dir that is not 0700 (pod-delivery), and the
# other two carry tenant render inputs and listener state.
chmod 700 "${CONFIG_ROOT}/run/pod-delivery" "${CONFIG_ROOT}/run/render-inputs" \
  "${CONFIG_ROOT}/run/listeners"
# The controller opens of-host's object store through the read-only
# /host-data mount: create its root (and keep of-host's data private, as
# init-cell does) before the first boot, or the controller can win the race
# against of-host, fail on a read-only mkdir and disable AE_QUERY.
mkdir -p "${CONFIG_ROOT}/data/objstore"
chmod 700 "${CONFIG_ROOT}/data" "${CONFIG_ROOT}/data/objstore"
# The secrets directory itself must never be listable or traversable by
# other local users, even before the first secret lands in it.
chmod 700 "${CONFIG_ROOT}/run/secrets"

ENV_FILE="${CONFIG_ROOT}/.env"
touch "$ENV_FILE"
chmod 600 "$ENV_FILE"

# get-or-generate: .env is the persistent secret store for container-level
# credentials, same model as the all-in-one installer. Re-running the
# installer never rotates — rotation is an explicit operator act.
env_or_generate() {
  local name="$1"
  local existing
  existing="$(grep -E "^${name}=" "$ENV_FILE" 2>/dev/null | head -1 | cut -d= -f2- || true)"
  if [ -n "$existing" ]; then
    printf '%s' "$existing"
    return
  fi
  local value
  value="$(openssl rand -hex 32)"
  printf '%s=%s\n' "$name" "$value" >>"$ENV_FILE"
  printf '%s' "$value"
}

# The compose file interpolates OPENFLARE_NODE_ROOT/OF_BIND/OF_PORT into
# every bind mount and the published port. These must live in .env — not
# just inline env of the installer's own `up` invocation — because the
# project is operator-managed afterwards: a bare `docker compose up` in the
# state root resolves variables from .env, and without them a custom
# --config-root silently mounts the DEFAULT /var/lib/openflare-node paths
# (an empty, unprovisioned tree) instead of the real state.
persist_env() { # key value — write once; later operator edits win
  grep -qE "^$1=" "$ENV_FILE" || printf '%s=%s\n' "$1" "$2" >>"$ENV_FILE"
}
persist_env OPENFLARE_NODE_ROOT "$CONFIG_ROOT"
persist_env OF_BIND "$OF_BIND"
persist_env OF_PORT "$OF_PORT"

# Private plane CA: the file lives in the read-only config mount the cell
# services already have (/etc/of) and its in-container path rides in .env,
# so an operator re-up and the node updater's service recreate (which only
# re-pins images) keep the anchor. The file is replaced on every run that
# passes --plane-ca (CA rotation); the .env keys are write-once like the
# rest (an operator who blanks them turns the anchor off).
if [ -n "$PLANE_CA" ]; then
  PLANE_CA_DEST="${CONFIG_ROOT}/config/plane-ca.pem"
  cp "$PLANE_CA" "${PLANE_CA_DEST}.tmp.$$"
  chmod 644 "${PLANE_CA_DEST}.tmp.$$"
  mv "${PLANE_CA_DEST}.tmp.$$" "$PLANE_CA_DEST"
  persist_env OF_TLS_EXTRA_CA_FILE /etc/of/plane-ca.pem
  info "plane CA installed at ${PLANE_CA_DEST} (trusted in addition to the public roots)"
fi

# Compose project name, pinned in .env so every later compose call (this
# installer, an operator re-up, and the node updater, which runs compose
# with `-p` from inside a container that mounts the state root at /node)
# targets the same stack. Precedence keeps existing stacks in place: the
# persisted .env value, then the caller's COMPOSE_PROJECT_NAME, then the name
# compose itself derives from the state root (basename lowercased,
# characters outside [a-z0-9_-] dropped, leading - and _ trimmed).
NODE_COMPOSE_PROJECT="$(grep -E '^COMPOSE_PROJECT_NAME=' "$ENV_FILE" 2>/dev/null | head -1 | cut -d= -f2- || true)"
if [ -z "$NODE_COMPOSE_PROJECT" ]; then
  NODE_COMPOSE_PROJECT="${COMPOSE_PROJECT_NAME:-}"
fi
if [ -z "$NODE_COMPOSE_PROJECT" ]; then
  NODE_COMPOSE_PROJECT="$(basename "$CONFIG_ROOT" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-' | sed 's/^[-_]*//')"
fi
printf '%s' "$NODE_COMPOSE_PROJECT" | grep -qE '^[a-z0-9][a-z0-9_-]*$' ||
  die "compose project name '${NODE_COMPOSE_PROJECT}' is invalid: set COMPOSE_PROJECT_NAME (in ${ENV_FILE} or the environment) to match ^[a-z0-9][a-z0-9_-]*\$"
persist_env COMPOSE_PROJECT_NAME "$NODE_COMPOSE_PROJECT"

if [ "$WITH_UPDATER" = 1 ]; then
  persist_env COMPOSE_PROFILES update
fi

COMPOSE_PROFILE_ARGS=()
if [ "$WITH_UPDATER" = 1 ] || grep -qE '^COMPOSE_PROFILES=([^#]*[ ,])?update([ ,]|$)' "$ENV_FILE"; then
  COMPOSE_PROFILE_ARGS=(--profile update)
fi

command -v openssl >/dev/null || die 'openssl is required for secret generation'
REDIS_PASSWORD="$(env_or_generate REDIS_PASSWORD)"
OF_R2_ACCESS_KEY="$(env_or_generate OF_R2_ACCESS_KEY)"
OF_R2_SECRET_KEY="$(env_or_generate OF_R2_SECRET_KEY)"
OF_R2_BINDING_ACCESS_KEY="$(env_or_generate OF_R2_BINDING_ACCESS_KEY)"
OF_R2_BINDING_SECRET_KEY="$(env_or_generate OF_R2_BINDING_SECRET_KEY)"
OF_CACHE_PURGE_TOKEN="$(env_or_generate OF_CACHE_PURGE_TOKEN)"
OF_TRAFFIC_ANALYTICS_TOKEN="$(env_or_generate OF_TRAFFIC_ANALYTICS_TOKEN)"
# shellcheck disable=SC2034 # consumed through .env, not this shell
OF_R2_BUCKET="${OF_R2_BUCKET:-of-r2}"
grep -qE '^OF_R2_BUCKET=' "$ENV_FILE" || printf 'OF_R2_BUCKET=%s\n' "$OF_R2_BUCKET" >>"$ENV_FILE"

# ---------- container-facing secrets (write-once, uid 10001) ----------
write_once_file() { # path content
  local path="$1"
  if [ -s "$path" ]; then return 0; fi
  local tmp="${path}.tmp.$$"
  # Create the temp file under a restrictive umask so the secret content
  # never sits in a world-readable file between printf and chmod: the
  # tmp name is predictable (.tmp.<pid>) and a local user polling the
  # directory could otherwise copy the cell token in that window. The
  # umask is scoped to the redirection only — a global umask would
  # silently tighten the data directories the containers rely on.
  ( umask 077; printf '%s' "$2" >"$tmp" )
  chmod 600 "$tmp"
  chown 10001:10001 "$tmp" 2>/dev/null || true
  mv "$tmp" "$path"
}

write_once_file "${CONFIG_ROOT}/run/secrets/cell-token" "${OF_CELL_TOKEN}
"
write_once_file "${CONFIG_ROOT}/run/secrets/of-sql-auth-secret" "$(openssl rand -hex 32)
"
write_once_file "${CONFIG_ROOT}/run/secrets/of-sql-bookmark-secret" "$(openssl rand -hex 32)
"
write_once_file "${CONFIG_ROOT}/run/secrets/cursor-secret" "$(openssl rand -hex 32)
"
write_once_file "${CONFIG_ROOT}/run/render-inputs/render-inputs.json" '{"vars":{},"secrets":{}}'
write_once_file "${CONFIG_ROOT}/run/render-inputs/pg-credentials.json" '{"vars":{},"secrets":{}}'

# ---------- render configs ----------
info 'rendering cell configs'
NODE_PLANE_URL="$PLANE_URL" \
NODE_TRUSTED_CIDRS="${TRUSTED_CIDR},${TRAEFIK_IP}/32" \
NODE_TEMPLATE_DIR="$TEMPLATE_DIR" \
NODE_OUT_DIR="${CONFIG_ROOT}/config" \
OPENFLARE_CLOUDFLARE_EDGE_MODE="$EDGE_MODE" \
OPENFLARE_TRAEFIK_TRUSTED_IPS="$CF_CIDRS" \
OF_R2_BUCKET="${OF_R2_BUCKET:-of-r2}" \
node "${SCRIPT_DIR}/install-node-render.mjs"

# ---------- compose project ----------
# The digest-pinned copy, never the checkout file: a bare `docker compose
# up` in the state root later must resolve the same verified artifacts.
cp "${NODE_WORK}/docker-compose.yml" "${CONFIG_ROOT}/docker-compose.yml"
chmod 644 "${CONFIG_ROOT}/docker-compose.yml"
chown -R 10001:10001 "${CONFIG_ROOT}/run" "${CONFIG_ROOT}/data" "${CONFIG_ROOT}/cc-data" "${CONFIG_ROOT}/sql-data" "${CONFIG_ROOT}/vectorize-data" 2>/dev/null || true

info 'starting the cell stack'
docker compose -p "$NODE_COMPOSE_PROJECT" "${COMPOSE_PROFILE_ARGS[@]}" --project-directory "$CONFIG_ROOT" --env-file "$ENV_FILE" \
  -f "${CONFIG_ROOT}/docker-compose.yml" pull --quiet
OF_BIND="$OF_BIND" OF_PORT="$OF_PORT" \
  docker compose -p "$NODE_COMPOSE_PROJECT" "${COMPOSE_PROFILE_ARGS[@]}" --project-directory "$CONFIG_ROOT" --env-file "$ENV_FILE" \
  -f "${CONFIG_ROOT}/docker-compose.yml" up -d

# ---------- verification ----------
info 'waiting for of-host to become healthy (first snapshot pull can take a minute)'
PROJECT="$(docker compose -p "$NODE_COMPOSE_PROJECT" --project-directory "$CONFIG_ROOT" -f "${CONFIG_ROOT}/docker-compose.yml" ps -q of-host 2>/dev/null || true)"
[ -n "$PROJECT" ] || die 'of-host container did not start — check: docker compose -p '"${NODE_COMPOSE_PROJECT}"' -f '"${CONFIG_ROOT}"'/docker-compose.yml ps'
HEALTH=''
for _ in $(seq 1 60); do
  HEALTH="$(docker inspect -f '{{.State.Health.Status}}' "$PROJECT" 2>/dev/null || echo missing)"
  [ "$HEALTH" = 'healthy' ] && break
  [ "$HEALTH" = 'missing' ] && die 'of-host container disappeared during startup'
  sleep 2
done
if [ "$HEALTH" != 'healthy' ]; then
  docker compose -p "$NODE_COMPOSE_PROJECT" --project-directory "$CONFIG_ROOT" -f "${CONFIG_ROOT}/docker-compose.yml" logs --tail 30 of-host cell-controller >&2 || true
  die "of-host did not become healthy (last: ${HEALTH}) — logs above"
fi

if is_wildcard_bind "$OF_BIND"; then
  BIND_NOTE="on every interface (wildcard opt-in) — the firewall / cloud security group restricting port ${OF_PORT} to ${TRUSTED_CIDR} is the only gate in front of the Traefik edge"
else
  BIND_NOTE="on ${OF_BIND}:${OF_PORT} only"
fi

cat <<EOF

install-node: cell '${OF_CELL_ID}' is up and pulling from ${PLANE_URL}

Next steps on the MANAGEMENT node:
  1. Register/refresh this node's ingress endpoint so the edge router can
     reach it (enroll-node.sh already did this if you passed endpoints):
       PUT /api/v1/cells/${OF_CELL_ID}/endpoint  ["<this-node-ip>:${OF_PORT}"]
  2. Firewall port ${OF_PORT} down to the management egress (${TRUSTED_CIDR}) —
     the cell-router is the only legitimate client of the ingress listener.
     Ingress publishes ${BIND_NOTE}.
  3. Create a worker with placement in this cell and watch it route:
       POST /api/v1/cells/${OF_CELL_ID}/teams/<team>/workers

Node state root: ${CONFIG_ROOT} (configs, secrets, .env, compose project)
EOF
