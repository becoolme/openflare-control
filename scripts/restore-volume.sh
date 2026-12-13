#!/usr/bin/env bash
# restore-volume.sh — staged restore of one container volume backup.
#
# Container volume backups (console → Backups → Apps) are tar archives of the
# volume's mount path, zstd-compressed and age-encrypted on the cell. A
# one-step overwrite of a live volume is risky, so restoring has two explicit
# phases on the cell host that owns the volume:
#
#   PREPARE (safe, no live data touched)
#     download → verify sha256 → age -d → zstd -d → tar -x into a NEW
#     temporary Docker volume → validate the payload → write a plan file.
#
#   APPLY (explicit, requires --confirm and a stopped container)
#     lock the volume → snapshot the current contents into an automatic
#     pre-restore volume → clear the target → copy the staged volume in →
#     remove the staging volume. Any copy failure restores the snapshot.
#
# Usage:
#   sudo ./scripts/restore-volume.sh <archive.tar.zst.age | https-url> \
#        --sha256 HEX --identity /path/to/key.txt --volume-id vol_… \
#        --prepare [--plan-out restore-plan-vbk_….json]
#   sudo ./scripts/restore-volume.sh --apply --plan restore-plan-vbk_….json --confirm
#   ./scripts/restore-volume.sh <archive> --sha256 HEX --verify-only
#
# The console's backup history shows both commands per successful backup,
# with a short-lived download URL and the recorded sha256.
#
# Safety rules:
#   * the archive checksum must match before a byte is decrypted — an
#     adjacent .sha256 sidecar is not trusted by default (it can be replaced
#     together with the archive) and needs explicit --trust-adjacent-sidecar,
#     which downgrades the check to corruption-only;
#   * the archive must be age-encrypted (volume backups always are);
#   * prepare never writes the target volume — it extracts into a volume
#     labelled `openflare.restore.of=<target>`;
#   * apply needs a plan written by prepare, the target must exist and have no
#     running container using it, and the staged volume must still exist;
#   * apply trusts a plan only when it is a regular (non-symlink) file owned
#     by root or by the invoking user with mode 0600, parses as strict JSON
#     with exactly the keys prepare writes (duplicate keys rejected), and
#     every volume name in it passes a strict name check;
#   * apply verifies the staged volume still carries the labels prepare put
#     on it (`openflare.restore.of` naming the plan volume/target and
#     `openflare.restore.sha256` matching the plan digest, plus a numeric
#     `openflare.restore.created`) before the target is resolved, copied or
#     cleared — and again under the apply lock — so a plan that points an
#     arbitrary volume at an unrelated target is refused;
#   * when the plan names a console volume id, the plan docker volume must be
#     the volume carrying that `openflare.volume` label;
#   * python3 is required to write and parse the plan (no line-based JSON
#     parsing), and the plan is written with a JSON encoder so a crafted
#     archive filename cannot inject fields into it;
#   * only one apply per volume can run at a time (an atomic lock directory);
#   * the previous contents are kept in a labelled pre-restore volume for a
#     grace period (default 7 days) instead of being destroyed.
set -euo pipefail

die() { echo "restore-volume: error: $*" >&2; exit 1; }
info() { echo "restore-volume: $*" >&2; }

USAGE="usage: $0 <archive.tar.zst.age | https-url> --sha256 HEX --identity AGE_IDENTITY_FILE (--volume-id ID | --docker-volume NAME) --prepare [--plan-out FILE]
       $0 --apply --plan FILE --confirm [--grace-days N]
       $0 <archive.tar.zst.age | https-url> --sha256 HEX --verify-only
       (--trust-adjacent-sidecar accepts an adjacent .sha256 sidecar as a corruption-only check instead of --sha256)"
MODE=''
SOURCE=''
IDENTITY="${OPENFLARE_BACKUP_AGE_IDENTITY:-}"
EXPECTED_SHA256=''
TRUST_ADJACENT_SIDECAR=0
VOLUME_ID=''
DOCKER_VOLUME=''
PLAN_IN=''
PLAN_OUT=''
CONFIRM=0
GRACE_DAYS="${OPENFLARE_PRERESTORE_GRACE_DAYS:-7}"
SKIP_VERIFY="${OPENFLARE_RESTORE_SKIP_VERIFY:-0}"
VERIFY_ONLY=0
need_arg() { [ "$2" -gt 1 ] || die "$1 requires a value"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --prepare) MODE=prepare ;;
    --apply) MODE=apply ;;
    --identity) need_arg "$1" $#; shift; IDENTITY="$1" ;;
    --identity=*) IDENTITY="${1#*=}" ;;
    --sha256) need_arg "$1" $#; shift; EXPECTED_SHA256="$1" ;;
    --sha256=*) EXPECTED_SHA256="${1#*=}" ;;
    --trust-adjacent-sidecar) TRUST_ADJACENT_SIDECAR=1 ;;
    --volume-id) need_arg "$1" $#; shift; VOLUME_ID="$1" ;;
    --volume-id=*) VOLUME_ID="${1#*=}" ;;
    --docker-volume) need_arg "$1" $#; shift; DOCKER_VOLUME="$1" ;;
    --docker-volume=*) DOCKER_VOLUME="${1#*=}" ;;
    --plan) need_arg "$1" $#; shift; PLAN_IN="$1" ;;
    --plan=*) PLAN_IN="${1#*=}" ;;
    --plan-out) need_arg "$1" $#; shift; PLAN_OUT="$1" ;;
    --plan-out=*) PLAN_OUT="${1#*=}" ;;
    --confirm) CONFIRM=1 ;;
    --grace-days) need_arg "$1" $#; shift; GRACE_DAYS="$1" ;;
    --grace-days=*) GRACE_DAYS="${1#*=}" ;;
    --skip-verify) SKIP_VERIFY=1 ;;
    --verify-only) VERIFY_ONLY=1 ;;
    -h|--help) echo "$USAGE"; exit 0 ;;
    -*) die "unknown option: $1" ;;
    *) [ -z "$SOURCE" ] || die 'only one archive may be given'; SOURCE="$1" ;;
  esac
  shift
done

ALPINE_IMAGE='alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f'
AGE_HEADER='age-encryption.org/v1'

WORK="$(mktemp -d "${TMPDIR:-/tmp}/openflare-restore-volume.XXXXXX")"
LOCK_DIR=''
STAGE_VOLUME=''
CREATED_STAGE=0
cleanup() {
  [ -z "$LOCK_DIR" ] || rmdir "$LOCK_DIR" 2>/dev/null || true
  [ "$CREATED_STAGE" = 0 ] || docker volume rm "$STAGE_VOLUME" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT
chmod 700 "$WORK"

safe_name() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]' \
    | sed 's/[^a-z0-9_.-]/-/g' | cut -c1-48
}

require_docker() {
  command -v docker >/dev/null || die 'docker is required'
  docker info >/dev/null 2>&1 || die 'docker daemon is not reachable (run as root or a docker group member)'
}

prune_expired_prerestore() {
  require_docker
  local now vol expires
  now="$(date +%s)"
  for vol in $(docker volume ls -q --filter label=openflare.prerestore.expires); do
    expires="$(docker volume inspect -f '{{ index .Labels "openflare.prerestore.expires" }}' "$vol" 2>/dev/null || true)"
    case "$expires" in
      ''|*[!0-9]*) continue ;;
    esac
    if [ "$expires" -le "$now" ]; then
      info "pruning expired pre-restore volume ${vol}"
      docker volume rm "$vol" >/dev/null 2>&1 || true
    fi
  done
}

sha256_of() {
  # Only the first field of the first line is the digest: a crafted archive
  # filename containing newlines must not smuggle extra fields into it.
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- "$1" | awk 'NR == 1 {print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -- "$1" | awk 'NR == 1 {print $1}'
  else
    die 'sha256sum (or shasum) is required to verify the archive'
  fi
}

verify_checksum() {
  local source_name="$1" archive="$2"
  local sidecar="${archive}.sha256"
  local checksum_source=''
  local checksum_trust=''
  if [ -n "$EXPECTED_SHA256" ]; then
    checksum_source='--sha256'
    checksum_trust='independent'
  elif [ -f "$sidecar" ]; then
    # An adjacent sidecar travels with the archive (offsite copies share the
    # same storage credentials and prefix), so it is not an independent trust
    # source: whoever replaces the archive can replace the sidecar to match.
    # Accept it only on the operator's explicit --trust-adjacent-sidecar, as
    # a corruption-only check, before anything is decrypted or extracted.
    [ "$TRUST_ADJACENT_SIDECAR" = 1 ] \
      || die "refusing to trust the adjacent checksum sidecar ${sidecar} as the restore integrity gate.
  A sidecar stored next to the archive can be replaced together with the
  archive, so matching it proves only that the two files agree — not that
  this is the backup the plane recorded.
  Pass --sha256 HEX with the sha256 the console/API recorded for this
  backup, obtained independently of the archive's storage. Only if that
  digest is genuinely unavailable, re-run with --trust-adjacent-sidecar
  to accept a corruption-only check."
    EXPECTED_SHA256="$(head -n 1 -- "$sidecar" | awk '{print $1}')"
    checksum_source="$sidecar"
    checksum_trust='adjacent-sidecar'
  fi
  if [ -n "$checksum_source" ]; then
    EXPECTED_SHA256="$(printf '%s' "$EXPECTED_SHA256" | tr 'A-F' 'a-f')"
    printf '%s' "$EXPECTED_SHA256" | grep -Eq '^[0-9a-f]{64}$' \
      || die "expected sha256 from ${checksum_source} is not a 64-character hex digest"
    local actual
    actual="$(sha256_of "$archive")"
    [ "$actual" = "$EXPECTED_SHA256" ] || die "archive checksum MISMATCH — refusing to restore.
  expected ${EXPECTED_SHA256} (from ${checksum_source})
  actual   ${actual}
  The archive is truncated, corrupted or not the backup you think it is."
    if [ "$checksum_trust" = 'independent' ]; then
      info "archive sha256 verified (${actual}, from ${checksum_source} — independently supplied digest)"
    else
      info "archive sha256 matches the adjacent sidecar only (${actual}, from ${checksum_source})"
      info 'WARNING: CORRUPTION-ONLY CHECK — authenticity NOT established.'
      info '         The sidecar travels with the archive, so anyone able to replace'
      info '         the archive could replace the sidecar to match. This check detects'
      info '         truncation and corruption, not substitution. Prefer --sha256 HEX'
      info '         with the sha256 the console/API recorded for this backup.'
    fi
  elif [ "$SKIP_VERIFY" = 1 ]; then
    info 'WARNING: NO CHECKSUM VERIFICATION (--skip-verify) — the archive integrity is UNPROVEN.'
  else
    die "no checksum for ${source_name} — refusing to restore an unverified archive.
  Pass --sha256 HEX (the sha256 the console/API recorded for this backup,
  obtained independently of the archive's storage). A ${source_name}.sha256
  sidecar next to the archive is accepted only with the explicit
  --trust-adjacent-sidecar flag, and then only as a corruption check."
  fi
}

fetch_archive() {
  case "$SOURCE" in
    http://*|https://*)
      command -v curl >/dev/null || die 'curl is required to download the archive'
      ARCHIVE="$WORK/volume-backup.tar.zst.age"
      # The URL is a presigned GET — print only its host, never the signature.
      local host="${SOURCE#*://}"; host="${host%%/*}"
      info "downloading the archive from ${host}"
      curl -fsSL --retry 3 -o "$ARCHIVE" -- "$SOURCE" \
        || die 'download failed — presigned URLs expire after an hour; copy a fresh command from the console'
      ARCHIVE_LABEL="$host"
      ;;
    *)
      ARCHIVE="$SOURCE"
      [ -f "$ARCHIVE" ] || die "archive not found: $ARCHIVE"
      ARCHIVE_LABEL="$(basename "$ARCHIVE")"
      ;;
  esac
  [ "$(head -c ${#AGE_HEADER} "$ARCHIVE" 2>/dev/null)" = "$AGE_HEADER" ] \
    || die 'not an age-encrypted archive — container volume backups are always encrypted'
}

extract_into_volume() {
  local volume="$1"
  local extract='tar -x -f - -C /restore --strip-components=1'
  if command -v age >/dev/null 2>&1 && command -v zstd >/dev/null 2>&1; then
    info "extracting into staging volume ${volume} (host age + zstd)"
    age --decrypt --identity "$IDENTITY" "$ARCHIVE" | zstd -d -q -c \
      | docker run --rm -i --network none -v "${volume}:/restore" "$ALPINE_IMAGE" sh -c "$extract" \
      || die 'restore failed — wrong identity for this backup, a damaged archive, or the extraction failed'
  else
    local identity_abs
    identity_abs="$(cd "$(dirname "$IDENTITY")" && pwd)/$(basename "$IDENTITY")"
    case "$identity_abs" in *:*) die "identity path must not contain ':' for the container fallback: $identity_abs" ;; esac
    info "extracting into staging volume ${volume} (host lacks age/zstd — decrypting in a throwaway alpine container, needs the alpine mirror)"
    docker run --rm -i --network bridge \
      -v "$identity_abs":/identity:ro -v "${volume}:/restore" "$ALPINE_IMAGE" \
      sh -c "apk add --quiet --no-cache age zstd >/dev/null && age --decrypt --identity /identity | zstd -d -q -c | $extract" \
      <"$ARCHIVE" \
      || die 'restore failed — wrong identity, a passphrase-protected identity (install age on the host), or no network for apk'
  fi
}

COPY_SCRIPT='cp -a /src/. /dst/'
CLEAR_SCRIPT='find /dst -mindepth 1 -maxdepth 1 -exec rm -rf {} +'

copy_volume() {
  docker run --rm --network none -v "$1:/src:ro" -v "$2:/dst" "$ALPINE_IMAGE" sh -c "$COPY_SCRIPT"
}

clear_volume() {
  docker run --rm --network none -v "$1:/dst" "$ALPINE_IMAGE" sh -c "$CLEAR_SCRIPT"
}

volume_has_data() {
  [ -n "$(docker run --rm --network none -v "$1:/check:ro" "$ALPINE_IMAGE" \
    sh -c 'ls -A /check 2>/dev/null | head -n 1')" ]
}

validate_stage_volume() {
  local volume="$1"
  local detected
  detected="$(docker run --rm --network none -v "${volume}:/restore:ro" "$ALPINE_IMAGE" sh -c '
    set -e
    [ -n "$(ls -A /restore 2>/dev/null)" ] || { echo empty; exit 10; }
    if [ -f /restore/PG_VERSION ]; then
      grep -Eq "^[0-9]+" /restore/PG_VERSION || { echo bad-pg-version; exit 11; }
      [ -d /restore/global ] || { echo missing-global; exit 12; }
      echo postgres
    else
      echo volume
    fi
  ')" || die "staged payload validation failed (${detected:-unknown}); the target volume was not modified"
  local files size_kb
  files="$(docker run --rm --network none -v "${volume}:/restore:ro" "$ALPINE_IMAGE" \
    sh -c 'find /restore -type f | wc -l' | tr -d '[:space:]')"
  size_kb="$(docker run --rm --network none -v "${volume}:/restore:ro" "$ALPINE_IMAGE" \
    sh -c 'du -sk /restore | awk "{print \$1}"' | tr -d '[:space:]')"
  VALIDATION="$detected"
  STAGE_FILES="$files"
  STAGE_SIZE_KB="$size_kb"
}

resolve_target_volume() {
  if [ -n "$DOCKER_VOLUME" ]; then
    docker volume inspect "$DOCKER_VOLUME" >/dev/null 2>&1 \
      || die "docker volume not found: $DOCKER_VOLUME"
    TARGET_VOLUME="$DOCKER_VOLUME"
  else
    [ -n "$VOLUME_ID" ] || die 'name the target: --volume-id ID (the console volume id) or --docker-volume NAME'
    printf '%s' "$VOLUME_ID" | grep -Eq '^[A-Za-z0-9_.-]{1,128}$' || die "invalid volume id: $VOLUME_ID"
    local matches count
    matches="$(docker volume ls -q --filter "label=openflare.volume=${VOLUME_ID}")" || die 'docker volume ls failed'
    count="$(printf '%s' "$matches" | grep -c . || true)"
    [ "$count" -ge 1 ] || die "no docker volume labelled openflare.volume=${VOLUME_ID} on this host — run this on the cell host that owns it, or pass --docker-volume NAME"
    [ "$count" -eq 1 ] || die "several docker volumes carry openflare.volume=${VOLUME_ID}; pass --docker-volume NAME"
    TARGET_VOLUME="$matches"
  fi
}

assert_target_not_in_use() {
  local in_use
  in_use="$(docker ps -q --filter "volume=${TARGET_VOLUME}")" || die 'docker ps failed'
  [ -z "$in_use" ] || die "volume ${TARGET_VOLUME} is used by a running container — stop the app first, then apply the restore, then start it again"
}

acquire_apply_lock() {
  # Root runs keep locks out of world-writable /tmp so another local user
  # cannot pre-create (or plant) the lock directory.
  local default_root="${TMPDIR:-/tmp}/openflare-restore-locks"
  [ "$(id -u)" != 0 ] || default_root='/run/openflare-restore-locks'
  local root="${OPENFLARE_RESTORE_LOCK_DIR:-$default_root}"
  mkdir -p -m 700 "$root"
  [ -d "$root" ] && [ ! -L "$root" ] || die "lock root is not a directory: ${root}"
  local candidate="${root}/$(safe_name "$TARGET_VOLUME").lock"
  if ! mkdir "$candidate" 2>/dev/null; then
    die "another apply is already running for ${TARGET_VOLUME} (lock: ${candidate}); if no restore is running, remove the stale lock directory"
  fi
  LOCK_DIR="$candidate"
}

require_python3() {
  command -v python3 >/dev/null 2>&1 \
    || die 'python3 is required to write and parse restore plans safely (install python3 on this host)'
}

parse_restore_plan() {
  # Strictly parse the plan with a real JSON parser and print the validated
  # fields as key=value lines (every printed value has passed a charset or
  # enum check in the parser, so it is safe to consume in the shell).
  require_python3
  python3 - "$1" "$(id -u)" <<'PY'
import json
import os
import re
import stat
import sys
from datetime import datetime

path = sys.argv[1]
euid = int(sys.argv[2])


def fail(message):
    print(f"restore-volume: error: invalid restore plan: {message}", file=sys.stderr)
    sys.exit(1)


try:
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
except OSError as error:
    fail(f"cannot open plan safely ({error.strerror or error})")
try:
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        fail("plan is not a regular file")
    if stat.S_IMODE(info.st_mode) != 0o600:
        fail("plan permissions must be 0600 (owner read/write only); do not loosen the plan file written by prepare")
    if info.st_uid not in (0, euid):
        fail("plan must be owned by root or by the invoking user; a plan supplied by another local user is not trusted for a privileged apply")
    chunks = []
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        chunks.append(chunk)
except OSError as error:
    fail(f"cannot read plan safely ({error.strerror or error})")
finally:
    os.close(fd)

try:
    text = b"".join(chunks).decode("utf-8")
except UnicodeDecodeError:
    fail("plan is not valid UTF-8")


def object_without_duplicates(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate key {key!r}")
        result[key] = value
    return result


try:
    doc = json.loads(text, object_pairs_hook=object_without_duplicates)
except (json.JSONDecodeError, ValueError) as error:
    fail(str(error))

expected_keys = {
    "version", "createdAt", "sha256", "source", "volumeId",
    "dockerVolume", "stageVolume", "validation", "files", "sizeKiB",
}
if not isinstance(doc, dict) or set(doc) != expected_keys:
    fail(f"plan keys must be exactly {sorted(expected_keys)}")
if type(doc["version"]) is not int or doc["version"] != 1:
    fail("unsupported restore plan version")


def require_string(key):
    value = doc[key]
    if not isinstance(value, str):
        fail(f"{key} must be a string")
    return value


created_at = require_string("createdAt")
if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z", created_at):
    fail("createdAt must be a UTC timestamp (YYYY-MM-DDTHH:MM:SSZ)")
try:
    datetime.strptime(created_at, "%Y-%m-%dT%H:%M:%SZ")
except ValueError:
    fail("createdAt must be a UTC timestamp (YYYY-MM-DDTHH:MM:SSZ)")

sha = require_string("sha256")
if not re.fullmatch(r"[0-9a-f]{64}", sha):
    fail("sha256 is not a 64-character lowercase hex digest")

source = require_string("source")
if not 1 <= len(source) <= 1024 or "\x00" in source:
    fail("source must be a non-empty string of at most 1024 characters")

volume_id = require_string("volumeId")
if volume_id and not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", volume_id):
    fail("volumeId is not a valid volume id")

volume_name = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,254}")
docker_volume = require_string("dockerVolume")
if not volume_name.fullmatch(docker_volume):
    fail("dockerVolume is not a valid docker volume name")

stage_volume = require_string("stageVolume")
if not volume_name.fullmatch(stage_volume) or not stage_volume.startswith("openflare-restore-"):
    fail("stageVolume is not a staging volume name written by prepare")
if stage_volume == docker_volume:
    fail("stageVolume must differ from dockerVolume")

validation = require_string("validation")
if validation not in ("postgres", "volume"):
    fail("validation must be 'postgres' or 'volume'")

for key in ("files", "sizeKiB"):
    if type(doc[key]) is not int or doc[key] < 0:
        fail(f"{key} must be a non-negative integer")

for key, value in (
    ("sha256", sha),
    ("volumeId", volume_id),
    ("dockerVolume", docker_volume),
    ("stageVolume", stage_volume),
    ("validation", validation),
):
    print(f"{key}={value}")
PY
}

verify_stage_labels() {
  local stage_v="$1" expected_of="$2" sha_v="$3"
  local label_of label_sha label_created
  docker volume inspect "$stage_v" >/dev/null 2>&1 \
    || die "staging volume ${stage_v} no longer exists — run prepare again"
  label_of="$(docker volume inspect -f '{{ index .Labels "openflare.restore.of" }}' "$stage_v" 2>/dev/null || true)"
  label_sha="$(docker volume inspect -f '{{ index .Labels "openflare.restore.sha256" }}' "$stage_v" 2>/dev/null || true)"
  label_created="$(docker volume inspect -f '{{ index .Labels "openflare.restore.created" }}' "$stage_v" 2>/dev/null || true)"
  [ "$label_of" = "$expected_of" ] \
    || die "staging volume ${stage_v} is not the volume prepare staged for this plan: label openflare.restore.of='${label_of}' does not match the plan target '${expected_of}' — refusing to apply (run prepare again and apply its plan)"
  [ "$label_sha" = "$sha_v" ] \
    || die "staging volume ${stage_v} does not match this plan: label openflare.restore.sha256='${label_sha}' does not match the plan sha256 — refusing to apply (run prepare again and apply its plan)"
  case "$label_created" in
    ''|*[!0-9]*) die "staging volume ${stage_v} has no valid openflare.restore.created label — refusing to apply (run prepare again and apply its plan)" ;;
  esac
}

# ----------------------------------------------------------------- prepare
prepare() {
  require_python3
  [ -n "$SOURCE" ] || die "$USAGE"
  fetch_archive
  verify_checksum "$ARCHIVE_LABEL" "$ARCHIVE"
  require_docker
  prune_expired_prerestore
  [ -n "$IDENTITY" ] || die 'pass the age identity that matches the backup recipient: --identity /path/to/key.txt (or OPENFLARE_BACKUP_AGE_IDENTITY)'
  [ -f "$IDENTITY" ] && [ -r "$IDENTITY" ] || die "identity file not readable: $IDENTITY"
  resolve_target_volume

  local target_key="${VOLUME_ID:-$TARGET_VOLUME}"
  local stage="openflare-restore-$(safe_name "$target_key")-$(date +%s)-$$"
  docker volume create \
    --label "openflare.restore.of=${target_key}" \
    --label "openflare.restore.created=$(date +%s)" \
    --label "openflare.restore.sha256=${EXPECTED_SHA256}" \
    "$stage" >/dev/null
  STAGE_VOLUME="$stage"
  CREATED_STAGE=1
  extract_into_volume "$stage"
  validate_stage_volume "$stage"

  case "$STAGE_FILES" in ''|*[!0-9]*) die "staged payload file count is not a number: ${STAGE_FILES}" ;; esac
  case "$STAGE_SIZE_KB" in ''|*[!0-9]*) die "staged payload size is not a number: ${STAGE_SIZE_KB}" ;; esac
  local plan="${PLAN_OUT:-restore-plan-$(date +%s).json}"
  if [ -e "$plan" ] || [ -L "$plan" ]; then
    die "plan file already exists: ${plan} (remove it or choose another --plan-out)"
  fi
  # Write the plan with a real JSON encoder, created 0600 with O_EXCL: the
  # archive label reaches this file, so no field may be interpolated into
  # JSON text (a crafted filename must not be able to inject plan fields).
  PLAN_CREATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  PLAN_SHA256="$EXPECTED_SHA256" \
  PLAN_SOURCE="$ARCHIVE_LABEL" \
  PLAN_VOLUME_ID="$VOLUME_ID" \
  PLAN_DOCKER_VOLUME="$TARGET_VOLUME" \
  PLAN_STAGE_VOLUME="$stage" \
  PLAN_VALIDATION="$VALIDATION" \
  PLAN_FILES="$STAGE_FILES" \
  PLAN_SIZE_KIB="$STAGE_SIZE_KB" \
  python3 - "$plan" <<'PY' || die "could not write restore plan ${plan}"
import json
import os
import sys

path = sys.argv[1]
doc = {
    "version": 1,
    "createdAt": os.environ["PLAN_CREATED_AT"],
    "sha256": os.environ["PLAN_SHA256"],
    "source": os.environ["PLAN_SOURCE"],
    "volumeId": os.environ["PLAN_VOLUME_ID"],
    "dockerVolume": os.environ["PLAN_DOCKER_VOLUME"],
    "stageVolume": os.environ["PLAN_STAGE_VOLUME"],
    "validation": os.environ["PLAN_VALIDATION"],
    "files": int(os.environ["PLAN_FILES"]),
    "sizeKiB": int(os.environ["PLAN_SIZE_KIB"]),
}
try:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
except OSError as error:
    print(f"restore-volume: error: cannot create plan file: {error.strerror or error}", file=sys.stderr)
    sys.exit(1)
try:
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(doc, handle, indent=2)
        handle.write("\n")
except OSError as error:
    print(f"restore-volume: error: cannot write plan file: {error.strerror or error}", file=sys.stderr)
    sys.exit(1)
PY
  chmod 600 "$plan" 2>/dev/null || true
  CREATED_STAGE=0
  info "prepared ${plan}: ${VALIDATION} payload, ${STAGE_FILES} files, ${STAGE_SIZE_KB} KiB staged in ${stage}"
  info "the target volume ${TARGET_VOLUME} was NOT modified"
  info "apply with: sudo $0 --apply --plan ${plan} --confirm"
}

# ------------------------------------------------------------------- apply
apply() {
  [ "$CONFIRM" = 1 ] || die 'apply requires --confirm: it writes the target volume'
  [ -n "$PLAN_IN" ] || die '--apply requires --plan FILE (written by --prepare)'
  [ -f "$PLAN_IN" ] || die "plan not found: $PLAN_IN"
  # Strictly parse and ownership-check the plan before any docker lookup,
  # allocation or deletion: a plan another local user supplied, a loose or
  # symlinked plan file, malformed/duplicate-key JSON, unexpected keys or
  # an invalid volume name never reaches the volume code below.
  local plan_fields sha target stage validation volume_id
  plan_fields="$(parse_restore_plan "$PLAN_IN")" \
    || die 'refusing to apply an invalid or untrusted restore plan (see above)'
  sha="$(printf '%s\n' "$plan_fields" | sed -n 's/^sha256=//p')"
  volume_id="$(printf '%s\n' "$plan_fields" | sed -n 's/^volumeId=//p')"
  target="$(printf '%s\n' "$plan_fields" | sed -n 's/^dockerVolume=//p')"
  stage="$(printf '%s\n' "$plan_fields" | sed -n 's/^stageVolume=//p')"
  validation="$(printf '%s\n' "$plan_fields" | sed -n 's/^validation=//p')"
  printf '%s' "$sha" | grep -Eq '^[0-9a-f]{64}$' || die 'plan has no valid archive sha256'
  printf '%s' "$target" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$' \
    || die 'plan dockerVolume is not a valid docker volume name'
  printf '%s' "$stage" | grep -Eq '^openflare-restore-[A-Za-z0-9_.-]+$' \
    || die 'plan stageVolume is not a staging volume name written by prepare'
  [ "$stage" != "$target" ] || die 'plan staging volume must differ from the target volume'
  case "$GRACE_DAYS" in ''|*[!0-9]*) die '--grace-days must be a non-negative integer' ;; esac
  # Prepare labels the stage volume with the volume id when one was given,
  # otherwise with the docker volume name.
  local expected_of
  if [ -n "$volume_id" ]; then expected_of="$volume_id"; else expected_of="$target"; fi

  require_docker
  # Bind the plan to the staged volume before resolving, snapshotting or
  # clearing any target.
  verify_stage_labels "$stage" "$expected_of" "$sha"
  prune_expired_prerestore
  if [ -n "$volume_id" ]; then
    VOLUME_ID="$volume_id"
    DOCKER_VOLUME=''
    resolve_target_volume
    [ "$TARGET_VOLUME" = "$target" ] \
      || die "plan dockerVolume ${target} does not match the volume labelled openflare.volume=${volume_id} (${TARGET_VOLUME}) — refusing to apply a plan that names a different target"
  else
    VOLUME_ID=''
    DOCKER_VOLUME="$target"
    resolve_target_volume
  fi
  assert_target_not_in_use
  acquire_apply_lock
  # Re-check the binding under the lock, immediately before the target is
  # snapshotted and cleared.
  verify_stage_labels "$stage" "$expected_of" "$sha"
  volume_has_data "$stage" || die "staging volume ${stage} is empty — run prepare again"
  info "applying restore plan ${PLAN_IN} to ${target} (validation: ${validation})"

  local pre_volume created_pre=0
  pre_volume="openflare-prerestore-$(safe_name "$target")-$(date +%s)"
  if volume_has_data "$target"; then
    local expires=$(( $(date +%s) + GRACE_DAYS * 86400 ))
    docker volume create \
      --label "openflare.prerestore.of=${target}" \
      --label "openflare.prerestore.expires=${expires}" \
      --label "openflare.prerestore.sha256=${sha}" \
      "$pre_volume" >/dev/null
    created_pre=1
    info "snapshotting the current contents of ${target} into ${pre_volume}"
    copy_volume "$target" "$pre_volume" \
      || die "could not snapshot ${target}; the target was not modified"
  else
    info "target volume ${target} is empty; no pre-restore snapshot needed"
  fi

  info "clearing ${target}"
  clear_volume "$target" || die 'could not clear the target volume; the pre-restore snapshot is intact'
  if ! copy_volume "$stage" "$target"; then
    info 'copy failed — rolling back to the pre-restore snapshot'
    clear_volume "$target" || true
    if [ "$created_pre" = 1 ]; then
      copy_volume "$pre_volume" "$target" \
        || die "ROLLBACK FAILED — the pre-restore contents are kept in ${pre_volume}; do not delete it"
      info "rollback complete: ${target} holds its previous contents"
    else
      info 'the target was empty before the restore and is empty again'
    fi
    die 'restore failed; the previous contents were restored'
  fi
  docker volume rm "$stage" >/dev/null 2>&1 || info "note: could not remove staging volume ${stage}"
  if [ "$created_pre" = 1 ]; then
    info "restored ${target}; previous contents are kept in ${pre_volume} for ${GRACE_DAYS} day(s)"
    info "expired pre-restore volumes are pruned automatically by the next prepare/apply"
  else
    info "restored ${target}"
  fi
  info 'start the container again from the console'
}

# -------------------------------------------------------------------- main
if [ "$VERIFY_ONLY" = 1 ]; then
  [ -n "$SOURCE" ] || die "$USAGE"
  fetch_archive
  verify_checksum "$ARCHIVE_LABEL" "$ARCHIVE"
  info 'verify-only: archive checksum check finished, nothing restored'
elif [ "$MODE" = apply ]; then
  apply
elif [ "$MODE" = prepare ]; then
  prepare
else
  die "restore is staged: pass --prepare or --apply. $USAGE"
fi
