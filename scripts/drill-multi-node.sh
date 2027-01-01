#!/usr/bin/env bash
# Real multi-node drill: enroll a second machine against a running
# management node and exercise it end to end.
#
# Run as root ON A MANAGEMENT NODE (an existing all-in-one install with a
# public HTTPS plane URL). The "remote node" is an LXD system container (or
# VM with --vm) on the same host: its own kernel namespaces, its own dockerd,
# its own IP on the LXD bridge, reaching the plane over the real public HTTPS
# URL and reached by the management cell-router over the bridge. Unlike the
# compose lanes (scripts/verify-multi-node.mjs), nothing here is mirrored:
# scripts/enroll-node.sh and scripts/install-node.sh run unmodified, the cell
# pulls over TLS, and partitions are real packet drops.
#
# Steps (each PASS/FAIL in the final report; the first failure skips the rest):
#   1  preflight             root, lxc, docker, plane container, admin token
#   2  network               LXD bridge + DOCKER-USER accepts for it
#   3  launch                node instance up with an address
#   4  provision             docker + compose + node + repo checkout on the node
#   5  enroll                enroll-node.sh on the management node, cross-checked
#   6  install               install-node.sh on the node, cell healthy
#   7  heartbeat             the node's reports reach the plane metrics read-path;
#                           the node controller log has no startup defects
#   8  deploy                worker placed on the node cell, ACK APPLIED, serves via the edge
#   9  host-metrics          the node shows up in the Hosts node list
#   10 partition             packets dropped: edge answers 5xx, a deploy stays unacked
#   11 heal                  partition lifted: the pending deploy converges
#   12 revoke                token rotated: old token 401, deploy unacked, last snapshot serves
#   13 reprovision           new token written on the node: the pending deploy converges
#   14 reboot                node instance restarted: cell rejoins without re-enrollment
#   15 cleanup               cell, team, instance, firewall rules removed (skipped by --keep)
#
# Usage:
#   sudo bash scripts/drill-multi-node.sh [--plane-url https://api.example.com]
#        [--repo /opt/openflare] [--vm] [--keep] [--image ubuntu:24.04]
#   sudo bash scripts/drill-multi-node.sh --cleanup     # remove leftovers of a --keep run
#
# --plane-url defaults to https://<OPENFLARE_API_HOST> from the management
# install's .env (--mgmt-env, default /var/lib/openflare/.env): the opt-in
# plane API route; the console host does not serve /api/internal. Its name
# must have no AAAA record (install-node.sh refuses IPv6 plane hosts).
# --repo is the checkout whose scripts/ and deploy/ are copied to the node;
# it defaults to this script's checkout and should match the management
# node's version (templates must match its images).
#
# The drill creates a cell named drill-<random>, a team drill-team-<random>,
# LXD instance of-drill-node and DOCKER-USER rules commented of-drill*; all of
# them are removed at the end unless --keep. Reports go to
# /var/tmp/of-drill/<timestamp>/.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "${SCRIPT_DIR}/.." && pwd)"
MGMT_ENV=/var/lib/openflare/.env
PLANE_URL=''
USE_VM=0
KEEP=0
CLEANUP_ONLY=0
IMAGE='ubuntu:24.04'
NODE=of-drill-node
NODE_ROOT=/var/lib/openflare-node
BRIDGE=lxdbr0

usage() { sed -n '2,48p' "$0" | sed 's/^# \{0,1\}//'; }
while [ $# -gt 0 ]; do
  case "$1" in
    --plane-url) PLANE_URL="${2:-}"; shift 2 ;;
    --repo) REPO="$(cd "${2:?}" && pwd)"; shift 2 ;;
    --mgmt-env) MGMT_ENV="${2:?}"; shift 2 ;;
    --image) IMAGE="${2:?}"; shift 2 ;;
    --vm) USE_VM=1; shift ;;
    --keep) KEEP=1; shift ;;
    --cleanup) CLEANUP_ONLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

STAMP="$(date +%Y%m%d-%H%M%S)"
OUT="/var/tmp/of-drill/${STAMP}"
mkdir -p "$OUT"
chmod 700 /var/tmp/of-drill "$OUT"
STATE="${OUT}/state.json"   # holds the cell token: 0600, removed at the end
ADMIN_TOKEN_FILE="${OUT}/admin-token"
umask 077

say() { printf '\n\033[1m== %s\033[0m\n' "$*" >&2; }
info() { printf '  %s\n' "$*" >&2; }

# ---------- result bookkeeping ----------
RESULTS=()
FAILED=''
record() { RESULTS+=("$1|$2|$3|$4"); }
run_step() { # name description fn
  local name="$1" desc="$2" fn="$3" t0 rc
  if [ -n "$FAILED" ]; then record "$name" SKIP 0 "$desc"; return 0; fi
  say "${name}: ${desc}"
  t0=$(date +%s)
  set +e
  ( set -eE; trap 'echo "  failed: ${BASH_COMMAND} (line ${LINENO})" >&2' ERR; "$fn" ) 2>&1 | tee -a "${OUT}/drill.log" >&2
  rc=${PIPESTATUS[0]}
  set -e
  if [ "$rc" -eq 0 ]; then
    record "$name" PASS $(( $(date +%s) - t0 )) "$desc"
  else
    record "$name" FAIL $(( $(date +%s) - t0 )) "$desc"
    FAILED="$name"
  fi
}

print_report() {
  local line name status secs desc pass=0 fail=0 skip=0
  {
    printf '\nmulti-node drill report (%s)\n' "$STAMP"
    printf '  management plane URL: %s\n  node instance: %s (%s)\n\n' \
      "$PLANE_URL" "$NODE" "$([ "$USE_VM" = 1 ] && echo vm || echo container)"
    printf '  %-14s %-5s %6s  %s\n' STEP RESULT SECS DESCRIPTION
    for line in "${RESULTS[@]}"; do
      IFS='|' read -r name status secs desc <<<"$line"
      printf '  %-14s %-5s %6s  %s\n' "$name" "$status" "$secs" "$desc"
      case "$status" in PASS) pass=$((pass+1)) ;; FAIL) fail=$((fail+1)) ;; *) skip=$((skip+1)) ;; esac
    done
    printf '\n  %d passed, %d failed, %d skipped. Full log: %s/drill.log\n' "$pass" "$fail" "$skip" "$OUT"
  } | tee "${OUT}/report.txt"
}

# ---------- helpers ----------
plane_container() {
  docker ps --filter label=com.docker.compose.service=plane --format '{{.Names}}' | head -1
}
router_container() {
  docker ps --filter label=com.docker.compose.service=cell-router --format '{{.Names}}' | head -1
}
on_node() { lxc exec "$NODE" -- "$@"; }
node_compose() {
  on_node docker compose --project-directory "$NODE_ROOT" -f "${NODE_ROOT}/docker-compose.yml" "$@"
}
state_get() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get(sys.argv[2],""))' "$STATE" "$1"; }
state_set() { # key value
  python3 - "$STATE" "$1" "$2" <<'PY'
import json, sys
path, key, value = sys.argv[1:4]
try:
    data = json.load(open(path))
except FileNotFoundError:
    data = {}
data[key] = value
json.dump(data, open(path, 'w'))
PY
}

# The cell-router's upgrade hold (EDGE_UPSTREAM_HOLD_MS, default 60s): a
# black-holed cell is answered 503 only once the hold runs out, so the
# partition step must wait at least that long for the edge's answer.
router_hold_ms() {
  docker inspect "$(router_container)" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null |
    sed -n 's/^EDGE_UPSTREAM_HOLD_MS=\([0-9]*\)$/\1/p' | head -1 || true
}

# One plane-side step (scripts/drill-multi-node.mjs) inside the plane
# container. State flows in as DRILL_STATE and back from the last stdout line.
plane_step() { # step [timeout-ms]
  local out rc
  set +e
  out="$(docker exec -i -w /app -e DRILL_STEP="$1" -e DRILL_TIMEOUT_MS="${2:-}" \
    -e DRILL_ROUTER_HOLD_MS="$(router_hold_ms)" -e DRILL_STATE="$(cat "$STATE")" "$PLANE" \
    node --input-type=module - <"${SCRIPT_DIR}/drill-multi-node.mjs")"
  rc=$?
  set -e
  local next
  next="$(printf '%s\n' "$out" | sed -n 's/^DRILL_STATE=//p' | tail -1)"
  [ -n "$next" ] && printf '%s' "$next" >"$STATE"
  return "$rc"
}

firewall_clear() { # comment-prefix
  # Parse each `iptables -S` line with shlex and invoke iptables with an argv
  # array: the line can contain quoted comment text, and it must never be
  # re-evaluated by a shell.
  iptables -S DOCKER-USER 2>/dev/null | python3 -c '
import shlex
import subprocess
import sys

prefix = sys.argv[1]
for line in sys.stdin:
    line = line.rstrip("\n")
    if not line.startswith("-A "):
        continue
    try:
        argv = shlex.split(line)
    except ValueError:
        continue
    if "--comment" not in argv:
        continue
    at = argv.index("--comment")
    if at + 1 >= len(argv) or not argv[at + 1].startswith(prefix):
        continue
    argv[0] = "-D"
    subprocess.run(["iptables", *argv], check=False)
' "$1" || true
}

node_logs() {
  lxc info "$NODE" >/dev/null 2>&1 || return 0
  on_node test -f "${NODE_ROOT}/docker-compose.yml" 2>/dev/null || return 0
  node_compose ps -a >"${OUT}/node-ps.txt" 2>&1 || true
  node_compose logs --no-color --tail 200 of-host cell-controller >"${OUT}/node-logs.txt" 2>&1 || true
  info "node compose state and logs saved under ${OUT}"
}

# ---------- steps ----------
step_preflight() {
  [ "$(id -u)" -eq 0 ] || { echo 'must run as root'; return 1; }
  for c in lxc docker python3 iptables curl tar; do
    command -v "$c" >/dev/null || { echo "$c is required"; return 1; }
  done
  PLANE="$(plane_container)"
  [ -n "$PLANE" ] || { echo 'no running plane container (compose service "plane") on this host'; return 1; }
  [ -n "$(router_container)" ] || { echo 'no running cell-router container on this host'; return 1; }
  docker exec "$PLANE" sh -c 'cat "${PLANE_ADMIN_TOKEN_FILE:-/run/secrets/plane_admin_token}"' >"$ADMIN_TOKEN_FILE"
  [ -s "$ADMIN_TOKEN_FILE" ] || { echo 'could not read the plane admin token'; return 1; }
  curl -fsS -o /dev/null http://127.0.0.1:8787/healthz || { echo 'plane is not answering on 127.0.0.1:8787'; return 1; }
  for f in scripts/enroll-node.sh scripts/install-node.sh scripts/install-node-render.mjs \
    scripts/install-node-pin-images.mjs scripts/install/node-release-digests.sh \
    deploy/docker/node/docker-compose.yml deploy/docker/all-in-one/config/of-host.toml; do
    [ -f "${REPO}/${f}" ] || { echo "--repo ${REPO} lacks ${f}"; return 1; }
  done
  [ -n "$PLANE_URL" ] || {
    echo "no plane URL: set OPENFLARE_API_HOST on the management node (ofctl config set OPENFLARE_API_HOST <host>) or pass --plane-url"
    return 1
  }
  # The pull path must reach the plane itself: compare the unauthenticated
  # answer through the public URL with the loopback plane's. The console host
  # also answers 401 (OF_SESSION_REQUIRED), so a bare status check is not enough.
  local want got pull=/api/internal/clusters/local/of/desired
  pull_answer() { curl -s -w ' %{http_code}' "$1" | sed 's/.*"code":"\([A-Z_]*\)".* \([0-9]*\)$/\1 \2/' || true; }
  want="$(pull_answer "http://127.0.0.1:8787${pull}")"
  got="$(pull_answer "${PLANE_URL}${pull}")"
  [ "$got" = "$want" ] || {
    echo "${PLANE_URL} does not reach the plane: pull path answered '${got}', loopback plane answers '${want}'"
    case "$got" in *OF_SESSION_REQUIRED*) echo 'that is the console host; remote nodes need the plane API host (OPENFLARE_API_HOST)' ;; esac
    return 1
  }
  info "plane container ${PLANE}, plane URL ${PLANE_URL}, images ${IMAGE_TAG}, repo ${REPO}"
}

step_network() {
  if [ -z "$(lxc storage list -f csv 2>/dev/null)" ]; then
    info 'initializing LXD (lxd init --auto)'
    lxd init --auto
  fi
  lxc network show "$BRIDGE" >/dev/null 2>&1 || lxc network create "$BRIDGE"
  GW="$(lxc network get "$BRIDGE" ipv4.address)"
  GW="${GW%%/*}"
  [ -n "$GW" ] || { echo "${BRIDGE} has no IPv4 address"; return 1; }
  # Docker sets FORWARD to DROP; without these the instance has no egress and
  # the cell-router cannot reach the node. The router's compose network is
  # the only one allowed into the bridge, so tenant networks stay isolated.
  local router_net subnet
  router_net="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$(router_container)" | awk '{print $1}')"
  subnet="$(docker network inspect -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' "$router_net" | awk '{print $1}')"
  firewall_clear of-drill
  if iptables -S DOCKER-USER >/dev/null 2>&1; then
    iptables -I DOCKER-USER 1 -i "$BRIDGE" -m comment --comment of-drill -j ACCEPT
    iptables -I DOCKER-USER 1 -o "$BRIDGE" -m conntrack --ctstate RELATED,ESTABLISHED -m comment --comment of-drill -j ACCEPT
    iptables -I DOCKER-USER 1 -s "$subnet" -o "$BRIDGE" -m comment --comment of-drill -j ACCEPT
  fi
  info "bridge ${BRIDGE} gateway ${GW}; ${router_net} (${subnet}) may reach it"
}

step_launch() {
  if lxc info "$NODE" >/dev/null 2>&1; then
    info "removing a previous ${NODE}"
    lxc delete -f "$NODE"
  fi
  local args=(-c security.nesting=true)
  if [ "$USE_VM" = 1 ]; then
    args=(--vm -c limits.cpu=2 -c limits.memory=3GiB -d root,size=20GiB)
  else
    args+=(-c security.syscalls.intercept.mknod=true -c security.syscalls.intercept.setxattr=true)
  fi
  lxc launch "$IMAGE" "$NODE" "${args[@]}"
  local i
  for i in $(seq 1 90); do
    NODE_IP="$(lxc list "$NODE" -c 4 -f csv | grep -oE '([0-9]+\.){3}[0-9]+' | head -1 || true)"
    [ -n "$NODE_IP" ] && break
    sleep 2
  done
  [ -n "$NODE_IP" ] || { echo "${NODE} got no IPv4 address"; return 1; }
  on_node cloud-init status --wait >/dev/null 2>&1 || true
  info "${NODE} up at ${NODE_IP}"
}

step_provision() {
  on_node bash -c 'export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y -qq docker.io docker-compose-v2 curl openssl ca-certificates iproute2 >/dev/null
    systemctl enable --now docker >/dev/null 2>&1 || true
    docker info >/dev/null'
  # The node renderer needs node >= 20; the plane image ships one (glibc).
  local node_bin
  node_bin="$(docker exec "$PLANE" sh -c 'command -v node')"
  docker cp "${PLANE}:${node_bin}" "${OUT}/node-bin"
  lxc file push --mode 0755 "${OUT}/node-bin" "${NODE}/usr/local/bin/node"
  rm -f "${OUT}/node-bin"
  tar -C "$REPO" -czf "${OUT}/repo.tgz" scripts deploy
  lxc file push "${OUT}/repo.tgz" "${NODE}/root/repo.tgz"
  rm -f "${OUT}/repo.tgz"
  on_node bash -c 'rm -rf /opt/openflare && mkdir -p /opt/openflare && tar -C /opt/openflare -xzf /root/repo.tgz && rm /root/repo.tgz'
  info "$(on_node docker compose version), node $(on_node node --version)"
}

step_enroll() {
  local cell enroll
  cell="drill-$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  enroll="${OUT}/enroll.env"
  PLANE_URL=http://127.0.0.1:8787 PLANE_ADMIN_TOKEN_FILE="$ADMIN_TOKEN_FILE" \
    bash "${REPO}/scripts/enroll-node.sh" "$cell" "${NODE_IP}:8080" >"$enroll"
  # shellcheck disable=SC1090
  ( set -a; . "$enroll"; set +a
    [ "$OF_CELL_ID" = "$cell" ] && [ ${#OF_CELL_TOKEN} -eq 64 ] && [ -n "$OF_SIGNING_PUBLIC_KEY" ] ) ||
    { echo 'enroll-node.sh output is incomplete'; return 1; }
  printf '{}' >"$STATE"
  state_set cell "$cell"
  state_set endpoint "${NODE_IP}:8080"
  state_set token "$(sed -n "s/^export OF_CELL_TOKEN='\(.*\)'$/\1/p" "$enroll")"
  state_set nodeName "$NODE"
  plane_step enrolled
}

step_install() {
  lxc file push --mode 0600 "${OUT}/enroll.env" "${NODE}/root/enroll.env"
  rm -f "${OUT}/enroll.env"
  # Pin the node's images to the management node's release: install-node.sh
  # keeps an existing .env key, so seeding it here persists the pin.
  on_node bash -c "mkdir -p ${NODE_ROOT} && printf 'OPENFLARE_IMAGE_TAG=%s\n' '${IMAGE_TAG}' >${NODE_ROOT}/.env && chmod 600 ${NODE_ROOT}/.env"
  on_node bash -c "set -a; . /root/enroll.env; set +a; rm -f /root/enroll.env
    cd /opt/openflare && bash scripts/install-node.sh \
      --plane-url '${PLANE_URL}' --trusted-cidr '${GW}/32' --bind '${NODE_IP}'"
  node_compose ps
}

# A controller that boots but quietly disables a subsystem still passes the
# health checks, so its startup log is part of the verdict: these lines are
# real first-boot defects the drill found on remote nodes.
controller_defects() {
  node_compose logs --no-color cell-controller 2>&1 |
    grep -E 'objstore init failed|dir: mode [0-7]+ != 0700' | sort -u | head -5 || true
}

step_heartbeat() {
  plane_step heartbeat
  local defects
  defects="$(controller_defects)"
  [ -z "$defects" ] || { printf 'node cell-controller startup defects:\n%s\n' "$defects"; return 1; }
  info 'node cell-controller log has no startup defects'
}
step_deploy() { plane_step deploy; }
step_host_metrics() { plane_step hostMetrics; }

step_partition() {
  iptables -I DOCKER-USER 1 -s "$NODE_IP" -m comment --comment of-drill-partition -j DROP
  iptables -I DOCKER-USER 1 -d "$NODE_IP" -m comment --comment of-drill-partition -j DROP
  info "all forwarded traffic to/from ${NODE_IP} dropped"
  plane_step partitioned
}

step_heal() {
  firewall_clear of-drill-partition
  info 'partition lifted'
  plane_step converged 300000
}

step_revoke() { plane_step revoked; }

step_reprovision() {
  # The operator path after a rotation: write the new credential on the node
  # and restart the cell. No re-enrollment, no reinstall.
  state_get token | on_node bash -c "umask 077
    tmp=${NODE_ROOT}/run/secrets/cell-token.new
    cat >\"\$tmp\" && chown 10001:10001 \"\$tmp\" && mv \"\$tmp\" ${NODE_ROOT}/run/secrets/cell-token"
  node_compose restart of-host cell-controller
  plane_step converged 300000
}

step_reboot() {
  lxc restart "$NODE"
  info "${NODE} restarted; waiting for the cell to serve again"
  plane_step serving 300000
}

step_cleanup() {
  if [ -s "$STATE" ] && [ -n "${PLANE:-}" ]; then plane_step cleanup || true; fi
  lxc info "$NODE" >/dev/null 2>&1 && lxc delete -f "$NODE"
  firewall_clear of-drill
  rm -f "$STATE" "$ADMIN_TOKEN_FILE" "${OUT}/enroll.env"
  info 'drill resources removed'
}

# ---------- main ----------
if [ -z "$PLANE_URL" ] && [ -f "$MGMT_ENV" ]; then
  host="$(sed -n 's/^OPENFLARE_API_HOST=//p' "$MGMT_ENV" | tail -1)"
  [ -n "$host" ] && PLANE_URL="https://${host}"
fi
PLANE_URL="${PLANE_URL%/}"
IMAGE_TAG="$( [ -f "$MGMT_ENV" ] && sed -n 's/^OPENFLARE_IMAGE_TAG=//p' "$MGMT_ENV" | tail -1 || true)"
IMAGE_TAG="${IMAGE_TAG:-v0.17.0}"
PLANE="$(plane_container || true)"

if [ "$CLEANUP_ONLY" = 1 ]; then
  # A --keep run leaves its state under /var/tmp/of-drill/<ts>/state.json.
  last="$(ls -1d /var/tmp/of-drill/*/state.json 2>/dev/null | tail -1 || true)"
  if [ -n "$last" ]; then
    STATE="$last"
    docker exec "$PLANE" sh -c 'cat "${PLANE_ADMIN_TOKEN_FILE:-/run/secrets/plane_admin_token}"' >"$ADMIN_TOKEN_FILE"
  fi
  step_cleanup
  rm -rf "$OUT"
  exit 0
fi
[ -n "$PLANE_URL" ] || { echo "--plane-url is required (no API/console host in ${MGMT_ENV})" >&2; exit 2; }
case "$PLANE_URL" in https://*) ;; *) echo '--plane-url must be https' >&2; exit 2 ;; esac

GW=''
NODE_IP=''
trap 'firewall_clear of-drill-partition' EXIT

# Steps run in subshells for isolation; values later steps need are re-derived
# here from durable state after the step that establishes them.
run_step preflight 'root, lxc, docker, plane container, admin token' step_preflight
run_step network 'LXD bridge and DOCKER-USER accepts' step_network
if [ -z "$FAILED" ]; then
  GW="$(lxc network get "$BRIDGE" ipv4.address)"; GW="${GW%%/*}"
fi
run_step launch "node instance ${NODE} with an address" step_launch
if [ -z "$FAILED" ]; then
  NODE_IP="$(lxc list "$NODE" -c 4 -f csv | grep -oE '([0-9]+\.){3}[0-9]+' | head -1)"
fi
run_step provision 'docker, compose, node and repo checkout on the node' step_provision
run_step enroll 'enroll-node.sh on the management node, cross-checked' step_enroll
run_step install 'install-node.sh on the node over the public HTTPS plane URL' step_install
run_step heartbeat 'node reports reach the plane metrics read-path' step_heartbeat
run_step deploy 'worker on the node cell: ACK APPLIED, serves via the edge router' step_deploy
run_step host-metrics 'node appears in the Hosts node list' step_host_metrics
run_step partition 'packets dropped: edge answers 5xx, deploy stays unacked' step_partition
run_step heal 'partition lifted: pending deploy converges' step_heal
run_step revoke 'token rotated: old token 401, deploy unacked, last snapshot serves' step_revoke
run_step reprovision 'new token written on the node: pending deploy converges' step_reprovision
run_step reboot 'node restarted: cell rejoins without re-enrollment' step_reboot

[ -n "$FAILED" ] && node_logs
if [ "$KEEP" = 1 ]; then
  record cleanup SKIP 0 "--keep: run again with --cleanup to remove the drill resources"
else
  FAILED_BEFORE="$FAILED"; FAILED=''
  run_step cleanup 'cell, team, instance and firewall rules removed' step_cleanup
  [ -z "$FAILED" ] && FAILED="$FAILED_BEFORE"
fi
print_report
[ -z "$FAILED" ]
