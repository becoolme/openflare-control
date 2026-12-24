#!/usr/bin/env bash
# enroll-node.sh — run on the MANAGEMENT node to provision a new cell.
# Prints the exact environment the node installer consumes. Nothing here
# is magic: it is a thin wrapper over the plane admin API so the operator
# does not hand-assemble curl calls, and its output is meant to be copied
# onto the new server verbatim.
#
#   ./scripts/enroll-node.sh <cell-id> <endpoint>...
#
# Example:
#   ./scripts/enroll-node.sh cell-east 10.8.0.12:8080
#   OPENFLARE_CELL_CELL_EAST_TOKEN=... ./scripts/install-node.sh ...  (on the node)
#
# Requires: PLANE_ADMIN_TOKEN (or PLANE_ADMIN_TOKEN_FILE) and either
# PLANE_URL or the default management-plane URL.
set -euo pipefail

die() { echo "enroll-node: $*" >&2; exit 1; }
[ $# -ge 2 ] || die "usage: $0 <cell-id> <endpoint> [<endpoint>...]"
CELL="$1"; shift
ENDPOINTS=("$@")

secret() {
  local name="$1"
  local file_var="${name}_FILE"
  if [ -n "${!file_var:-}" ]; then
    tr -d '[:space:]' <"${!file_var}"
    return
  fi
  printf '%s' "${!name:-}"
}
ADMIN="$(secret PLANE_ADMIN_TOKEN)"
[ -n "$ADMIN" ] || die "PLANE_ADMIN_TOKEN(_FILE) is required"
PLANE_URL="${PLANE_URL:-http://127.0.0.1:8787}"
command -v curl >/dev/null || die "curl is required"
command -v python3 >/dev/null || die "python3 is required for JSON assembly and URL validation"

validate_plane_url() {
  python3 - "$1" <<'PY'
import re
import sys
from urllib.parse import urlsplit

raw = sys.argv[1]
if any(ord(c) <= 0x20 or ord(c) == 0x7F for c in raw):
    raise SystemExit(1)
try:
    parsed = urlsplit(raw)
    parsed.port
except ValueError:
    raise SystemExit(1)

if raw.startswith("https://"):
    raise SystemExit(0 if parsed.hostname else 1)
if not raw.startswith("http://"):
    raise SystemExit(1)
if parsed.username is not None or parsed.password is not None:
    raise SystemExit(1)
# Older Python releases ignore text between "[::1]" and the port, so check that
# nothing else follows the host before comparing it.
if not re.fullmatch(r"(\[[^\[\]]*\]|[^\[\]:]*)(:[0-9]*)?", parsed.netloc):
    raise SystemExit(1)
raise SystemExit(0 if parsed.hostname in {"127.0.0.1", "::1", "localhost"} else 1)
PY
}

PLANE_URL_REQUIREMENTS='PLANE_URL must use https, or use http only with an exact loopback host (127.0.0.1, [::1], localhost) and no userinfo'
validate_plane_url "$PLANE_URL" || die "$PLANE_URL_REQUIREMENTS"
case "$PLANE_URL" in
  https://*) PLANE_PROTO='=https' ;;
  http://*) PLANE_PROTO='=http' ;;
  *) die "$PLANE_URL_REQUIREMENTS" ;;
esac

api() {
  local method="$1" path="$2" body="${3:-}"
  # The bearer token goes to curl on stdin (`-H @-`, curl 7.55+), never in
  # argv: process arguments are readable by every local user through `ps`
  # and /proc/<pid>/cmdline.
  local args=(
    -fsS -X "$method" -H @- -H 'content-type: application/json'
    --proto "$PLANE_PROTO" --proto-redir "$PLANE_PROTO"
  )
  [ -n "$body" ] && args+=(-d "$body")
  printf 'authorization: Bearer %s\n' "$ADMIN" | curl "${args[@]}" "${PLANE_URL}${path}"
}

json_endpoints="$(python3 - "$@" <<'PY'
import json, sys
print(json.dumps(sys.argv[1:]))
PY
)"

echo "enroll-node: creating cell ${CELL}" >&2
# 200/201 both fine — cell creation is idempotent upsert.
api POST /api/v1/cells "{\"cellId\":\"${CELL}\"}" >/dev/null

echo "enroll-node: registering endpoint(s): ${ENDPOINTS[*]}" >&2
api PUT "/api/v1/cells/${CELL}/endpoint" "{\"endpoints\":${json_endpoints}}" >/dev/null

echo "enroll-node: minting cell token" >&2
echo "enroll-node: WARNING — minting ROTATES the credential: any node already" >&2
echo "enroll-node: installed with a previous token for cell ${CELL} loses plane" >&2
echo "enroll-node: access on its next poll. Re-run only before first install," >&2
echo "enroll-node: or update the node's run/secrets/cell-token afterwards." >&2
TOKEN_JSON="$(api POST "/api/v1/cells/${CELL}/token")"
TOKEN="$(printf '%s' "$TOKEN_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["token"])')"

echo "enroll-node: reading enrollment-info" >&2
INFO_JSON="$(api GET /api/v1/enrollment-info)"
KEY_ID="$(printf '%s' "$INFO_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["signingKeyId"])')"
PUBKEY="$(printf '%s' "$INFO_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["signingPublicKey"])')"

cat <<OUT
# ---- copy everything below onto the new server --------------------------
# Provisioned cell ${CELL} with endpoint(s): ${ENDPOINTS[*]}
# The token is shown exactly once; the plane stores only its hash.
export OF_CELL_ID='${CELL}'
export OF_CELL_TOKEN='${TOKEN}'
export OF_SIGNING_KEY_ID='${KEY_ID}'
export OF_SIGNING_PUBLIC_KEY='${PUBKEY}'
# Then run the node installer with the plane's INTERNAL API URL as the
# nodes reach it (https via OPENFLARE_API_HOST, or a private-network URL):
#   ./scripts/install-node.sh --plane-url https://api.example.com
# The tenant ingress publishes only on the node's interface facing the
# management node: pass --bind <that-interface-ip> (the host part of the
# endpoint(s) registered above) or let the installer detect it from the
# route to --trusted-cidr. There is no wildcard-bind default.
OUT
