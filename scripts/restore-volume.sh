#!/usr/bin/env bash
# restore-volume.sh — staged restore of one container volume backup.
#
# Container volume backups (console → Backups → Apps) are tar archives of the
# volume's mount path, zstd-compressed and age-encrypted on the cell. A
# one-step overwrite of a live volume is risky, so restoring has two explicit
# phases on the cell host that owns the volume:
#
#   PREPARE (safe, no live data touched)
#     download → verify sha256 → age -d → zstd -d → validate/sanitize tar
#     members → tar -x into a NEW temporary Docker volume → validate the
#     extracted payload → write a plan file.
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
#     labelled `openflare.restore.of=<target docker volume>`;
#   * apply needs a plan written by prepare, the target must exist and have no
#     running container using it, and the staged volume must still exist;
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
TOOL_CONTAINER=''
TOOL_IMAGE=''
cleanup() {
  [ -z "$LOCK_DIR" ] || rmdir "$LOCK_DIR" 2>/dev/null || true
  [ "$CREATED_STAGE" = 0 ] || docker volume rm "$STAGE_VOLUME" >/dev/null 2>&1 || true
  [ -z "$TOOL_CONTAINER" ] || docker rm -f "$TOOL_CONTAINER" >/dev/null 2>&1 || true
  [ -z "$TOOL_IMAGE" ] || docker image rm -f "$TOOL_IMAGE" >/dev/null 2>&1 || true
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
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -- "$1" | awk '{print $1}'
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

build_decrypt_image() {
  if command -v age >/dev/null 2>&1 && command -v zstd >/dev/null 2>&1; then
    return 0
  fi
  [ -z "$TOOL_IMAGE" ] || return 0
  local suffix builder image
  suffix="$(date +%s)-$$-$RANDOM"
  builder="openflare-restore-toolbuild-${suffix}"
  image="openflare-restore-tools:${suffix}"
  TOOL_CONTAINER="$builder"
  info 'preparing age/zstd in a throwaway alpine container; the identity key is not mounted in this networked step'
  docker run --name "$builder" --network bridge "$ALPINE_IMAGE" \
    sh -c 'apk add --quiet --no-cache age zstd >/dev/null' >/dev/null \
    || die 'could not prepare age/zstd in the throwaway alpine container (no network for apk?)'
  docker commit "$builder" "$image" >/dev/null \
    || die 'could not snapshot the throwaway age/zstd container'
  TOOL_IMAGE="$image"
  docker rm "$builder" >/dev/null || die 'could not remove the throwaway age/zstd build container'
  TOOL_CONTAINER=''
}

decrypt_volume_archive() {
  if command -v age >/dev/null 2>&1 && command -v zstd >/dev/null 2>&1; then
    age --decrypt --identity "$IDENTITY" "$ARCHIVE" | zstd -d -q -c
  else
    [ -n "$TOOL_IMAGE" ] || die 'internal error: container decryption tools were not prepared'
    local identity_abs
    identity_abs="$(cd "$(dirname "$IDENTITY")" && pwd)/$(basename "$IDENTITY")"
    case "$identity_abs" in *:*) die "identity path must not contain ':' for the container fallback: $identity_abs" ;; esac
    docker run --rm -i --network none --read-only \
      --cap-drop=ALL --security-opt=no-new-privileges \
      -v "$identity_abs":/identity:ro "$TOOL_IMAGE" \
      sh -c 'age --decrypt --identity /identity | zstd -d -q -c' \
      <"$ARCHIVE"
  fi
}

write_tar_sanitizer() {
  cat >"$WORK/sanitize-volume-tar.py" <<'PY'
import io
import os
import resource
import signal
import sys
import tarfile

MAX_MEMBERS = 100_000
MAX_PAYLOAD_BYTES = 256 * 1024 * 1024 * 1024
MAX_PATH_DEPTH = 128
MAX_COMPONENT_BYTES = 255
MAX_PATH_BYTES = 4096
MAX_EXTENDED_HEADER_BYTES = 1024 * 1024
VALIDATION_MEMORY_LIMIT_BYTES = 1024 * 1024 * 1024


def reject(message):
    print(f"restore-volume: unsafe volume archive: {message}", file=sys.stderr, flush=True)
    sys.exit(65)


def apply_validation_memory_limit():
    try:
        soft, hard = resource.getrlimit(resource.RLIMIT_AS)
        limit = VALIDATION_MEMORY_LIMIT_BYTES
        if hard != resource.RLIM_INFINITY:
            limit = min(limit, hard)
        if soft == resource.RLIM_INFINITY or soft > limit:
            resource.setrlimit(resource.RLIMIT_AS, (limit, hard))
    except (OSError, ValueError) as error:
        if sys.platform != "darwin":
            reject(f"unable to enforce the validation memory limit ({error})")


apply_validation_memory_limit()
if hasattr(signal, "SIGPIPE"):
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)

if len(sys.argv) != 2 or sys.argv[1] not in {"check", "rewrite"}:
    print("restore-volume: error: internal tar sanitizer usage is check|rewrite", file=sys.stderr)
    sys.exit(69)
MODE = sys.argv[1]


def normalize_member_name(name):
    if name.startswith("/"):
        reject(f"absolute member path {name!r}")
    parts = []
    for part in name.split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            reject(f"member path traversal in {name!r}")
        if "\x00" in part:
            reject(f"member path contains NUL in {name!r}")
        if len(os.fsencode(part)) > MAX_COMPONENT_BYTES:
            reject(f"member path component is too long in {name!r}")
        parts.append(part)
    return parts


def stripped_path(parts, original):
    if len(parts) <= 1:
        return None
    stripped = parts[1:]
    if len(stripped) > MAX_PATH_DEPTH:
        reject(f"member path exceeds the depth bound in {original!r}")
    encoded_parts = [os.fsencode(part) for part in stripped]
    encoded = b"/".join(encoded_parts)
    if len(encoded) > MAX_PATH_BYTES:
        reject(f"member path is too long in {original!r}")
    return "/".join(stripped)


member_count = 0
payload_bytes = 0
file_count = 0
saw_leaf = False
entries = {}


def count_archive_member():
    global member_count
    member_count += 1
    if member_count > MAX_MEMBERS:
        reject(f"archive has more than {MAX_MEMBERS} members")


class BoundedTarInfo(tarfile.TarInfo):
    def guard_extended_header(self, label):
        global payload_bytes
        count_archive_member()
        if self.size < 0 or self.size > MAX_EXTENDED_HEADER_BYTES:
            reject(
                f"{label} metadata is {self.size} bytes, above the "
                f"{MAX_EXTENDED_HEADER_BYTES}-byte limit"
            )
        payload_bytes += self.size
        if payload_bytes > MAX_PAYLOAD_BYTES:
            reject(f"archive expands beyond the {MAX_PAYLOAD_BYTES}-byte restore limit")

    def _proc_pax(self, tarfile_object):
        self.guard_extended_header("pax extended header")
        return super()._proc_pax(tarfile_object)

    def _proc_gnulong(self, tarfile_object):
        self.guard_extended_header("GNU long-name header")
        return super()._proc_gnulong(tarfile_object)

    def reject_sparse_member(self, member=None):
        member = self if member is None else member
        reject(f"sparse archive member {member.name!r} is not restorable")

    def _proc_sparse(self, tarfile_object):
        self.reject_sparse_member()

    def _proc_gnusparse_00(self, next_member, raw_headers):
        self.reject_sparse_member(next_member)

    def _proc_gnusparse_01(self, next_member, pax_headers):
        self.reject_sparse_member(next_member)

    def _proc_gnusparse_10(self, next_member, pax_headers, tarfile_object):
        self.reject_sparse_member(next_member)


def track_output_path(path, kind, original):
    parts = path.split("/")
    for index in range(1, len(parts)):
        parent = "/".join(parts[:index])
        parent_kind = entries.get(parent)
        if parent_kind == "file":
            reject(f"member {original!r} writes through regular file {parent!r}")
        if parent_kind is None:
            entries[parent] = "implicit-dir"
    existing = entries.get(path)
    if existing in {"file", "dir"}:
        reject(f"duplicate member path {original!r}")
    if existing == "implicit-dir":
        if kind == "file":
            reject(f"member {original!r} replaces directory {path!r} with a regular file")
        entries[path] = "dir"
    else:
        entries[path] = kind
    if len(entries) > MAX_MEMBERS:
        reject(f"archive expands to more than {MAX_MEMBERS} filesystem entries")


class ExactReader:
    def __init__(self, source, size, original):
        self.source = source
        self.remaining = size
        self.original = original

    def read(self, size=-1):
        if self.remaining == 0:
            return b""
        if size is None or size < 0 or size > self.remaining:
            size = self.remaining
        data = self.source.read(size)
        if not data:
            raise tarfile.TarError(f"member {self.original!r} file data is truncated")
        self.remaining -= len(data)
        return data


def clean_header(member, path, kind):
    header = tarfile.TarInfo(path)
    header.type = tarfile.REGTYPE if kind == "file" else tarfile.DIRTYPE
    header.mode = int(member.mode) & 0o1777
    try:
        header.mtime = max(0, int(member.mtime))
    except (OverflowError, TypeError, ValueError):
        header.mtime = 0
    header.uid = 0
    header.gid = 0
    header.uname = ""
    header.gname = ""
    header.size = int(member.size) if kind == "file" else 0
    return header


def validate_and_maybe_rewrite(source, target):
    global member_count, payload_bytes, file_count, saw_leaf
    for member in source:
        count_archive_member()
        if member.size < 0:
            reject(f"member {member.name!r} has a negative size")
        payload_bytes += member.size
        if payload_bytes > MAX_PAYLOAD_BYTES:
            reject(f"archive expands beyond the {MAX_PAYLOAD_BYTES}-byte restore limit")
        if member.isreg():
            kind = "file"
        elif member.isdir():
            kind = "dir"
        else:
            reject(
                f"member {member.name!r} is not a regular file or directory; "
                "symlinks, hard links, devices and FIFOs are not restorable"
            )
        parts = normalize_member_name(member.name)
        path = stripped_path(parts, member.name)
        if path is None:
            continue
        saw_leaf = True
        track_output_path(path, kind, member.name)
        if kind == "file":
            file_count += 1
            if file_count > MAX_MEMBERS:
                reject(f"archive has more than {MAX_MEMBERS} files")
        if target is not None:
            header = clean_header(member, path, kind)
            if kind == "file":
                data = source.extractfile(member)
                if data is None:
                    reject(f"member {member.name!r} has no readable file data")
                target.addfile(header, ExactReader(data, int(member.size), member.name))
            else:
                target.addfile(header, io.BytesIO(b""))
    if not saw_leaf or file_count == 0:
        reject("volume payload has no restorable regular files")


try:
    with tarfile.open(
        fileobj=sys.stdin.buffer,
        mode="r|",
        encoding="utf-8",
        errors="surrogateescape",
        tarinfo=BoundedTarInfo,
    ) as source:
        if MODE == "rewrite":
            with tarfile.open(
                fileobj=sys.stdout.buffer,
                mode="w|",
                format=tarfile.GNU_FORMAT,
                encoding="utf-8",
                errors="surrogateescape",
            ) as target:
                validate_and_maybe_rewrite(source, target)
        else:
            validate_and_maybe_rewrite(source, None)
except MemoryError:
    reject("validation exceeded the 1 GiB memory limit")
except (EOFError, OSError, tarfile.TarError) as error:
    reject(f"not a readable tar stream ({error})")
PY
  chmod 600 "$WORK/sanitize-volume-tar.py"
}

validate_volume_archive() {
  command -v python3 >/dev/null 2>&1 \
    || die 'python3 is required to validate a volume backup archive before extraction'
  write_tar_sanitizer
  build_decrypt_image
  info 'validating the decrypted tar member table before extraction'
  decrypt_volume_archive | python3 "$WORK/sanitize-volume-tar.py" check \
    || die 'volume backup validation failed — wrong identity for this backup, a damaged archive, or an unsafe tar member; the target volume was not modified'
}

extract_into_volume() {
  local volume="$1"
  local extract='umask 022; tar --no-same-owner --no-same-permissions -x -f - -C /restore'
  if command -v age >/dev/null 2>&1 && command -v zstd >/dev/null 2>&1; then
    info "extracting into staging volume ${volume} (host age + zstd)"
  else
    info "extracting into staging volume ${volume} (host lacks age/zstd — decryption uses a networkless throwaway tool container)"
  fi
  decrypt_volume_archive \
    | python3 "$WORK/sanitize-volume-tar.py" rewrite \
    | docker run --rm -i --network none --read-only \
      --cap-drop=ALL --cap-add=DAC_OVERRIDE --security-opt=no-new-privileges \
      -v "${volume}:/restore" "$ALPINE_IMAGE" sh -c "$extract" \
    || die 'restore failed — a damaged archive or the extraction failed; the staged volume was discarded'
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
  local unsafe detected
  unsafe="$(docker run --rm --network none -v "${volume}:/restore:ro" "$ALPINE_IMAGE" \
    sh -c 'find /restore -mindepth 1 ! -type f ! -type d -print -quit')" \
    || die 'staged payload validation failed (unable to inspect entry types); the target volume was not modified'
  [ -z "$unsafe" ] \
    || die 'staged payload validation failed (non-regular entry); the target volume was not modified'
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
    sh -c 'find /restore -type f | wc -l')"
  size_kb="$(docker run --rm --network none -v "${volume}:/restore:ro" "$ALPINE_IMAGE" \
    sh -c 'du -sk /restore | awk "{print \$1}"')"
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

# ----------------------------------------------------------------- prepare
prepare() {
  [ -n "$SOURCE" ] || die "$USAGE"
  fetch_archive
  verify_checksum "$ARCHIVE_LABEL" "$ARCHIVE"
  require_docker
  prune_expired_prerestore
  [ -n "$IDENTITY" ] || die 'pass the age identity that matches the backup recipient: --identity /path/to/key.txt (or OPENFLARE_BACKUP_AGE_IDENTITY)'
  [ -f "$IDENTITY" ] && [ -r "$IDENTITY" ] || die "identity file not readable: $IDENTITY"
  resolve_target_volume

  local stage_key="${VOLUME_ID:-$TARGET_VOLUME}"
  local stage="openflare-restore-$(safe_name "$stage_key")-$(date +%s)-$$"
  validate_volume_archive
  docker volume create \
    --label "openflare.restore.of=${TARGET_VOLUME}" \
    --label "openflare.restore.created=$(date +%s)" \
    --label "openflare.restore.sha256=${EXPECTED_SHA256}" \
    "$stage" >/dev/null
  STAGE_VOLUME="$stage"
  CREATED_STAGE=1
  extract_into_volume "$stage"
  validate_stage_volume "$stage"

  local plan="${PLAN_OUT:-restore-plan-$(date +%s).json}"
  [ ! -e "$plan" ] || die "plan file already exists: ${plan} (remove it or choose another --plan-out)"
  cat >"$plan" <<PLAN
{
  "version": 1,
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "sha256": "${EXPECTED_SHA256}",
  "source": "${ARCHIVE_LABEL//\"/}",
  "volumeId": "${VOLUME_ID}",
  "dockerVolume": "${TARGET_VOLUME}",
  "stageVolume": "${stage}",
  "validation": "${VALIDATION}",
  "files": ${STAGE_FILES},
  "sizeKiB": ${STAGE_SIZE_KB}
}
PLAN
  chmod 600 "$plan" 2>/dev/null || true
  CREATED_STAGE=0
  info "prepared ${plan}: ${VALIDATION} payload, ${STAGE_FILES} files, ${STAGE_SIZE_KB} KiB staged in ${stage}"
  info "the target volume ${TARGET_VOLUME} was NOT modified"
  info "apply with: sudo $0 --apply --plan ${plan} --confirm"
}

# ------------------------------------------------------------------- apply
# Parse one scalar string/int field of a restore plan with a strict JSON
# parser. Line-based sed cannot tell a scalar from crafted text with embedded
# quotes or duplicate keys, and the plan decides which live volume gets
# cleared. python3 is required: the same dependency the installer already
# takes for backup archive validation.
plan_field() {
  python3 - "$PLAN_IN" "$1" <<'PLANJSON'
import json
import re
import sys

path, key = sys.argv[1], sys.argv[2]
try:
    with open(path, "r", encoding="utf-8") as handle:
        plan = json.load(handle)
except (OSError, ValueError) as error:
    sys.stderr.write(f"restore-volume: error: plan is not valid JSON: {error}\n")
    sys.exit(1)
if not isinstance(plan, dict):
    sys.stderr.write("restore-volume: error: plan is not a JSON object\n")
    sys.exit(1)
value = plan.get(key)
if key == "version":
    if not isinstance(value, int) or isinstance(value, bool):
        sys.stderr.write("restore-volume: error: plan version is not an integer\n")
        sys.exit(1)
else:
    if value is not None and not isinstance(value, str):
        sys.stderr.write(f"restore-volume: error: plan field {key} is not a string\n")
        sys.exit(1)
    if key in ("dockerVolume", "stageVolume") and value is not None:
        if not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", value):
            sys.stderr.write(f"restore-volume: error: plan field {key} is not a valid volume name\n")
            sys.exit(1)
if value is None:
    sys.exit(2)
sys.stdout.write(str(value))
PLANJSON
}

# The plan file is the authority for which live volume is cleared. A plan
# another local user could have written or modified must never reach apply:
# require the file owned by the invoking user (or root) with no group or
# other access, or the trust chain from prepare's checksum verification is
# broken by whoever can write in between.
assert_plan_file_trusted() {
  local owner mode euid
  euid=$(id -u)
  owner=$(stat -c %u "$PLAN_IN" 2>/dev/null || stat -f %u "$PLAN_IN" 2>/dev/null) \
    || die "cannot inspect plan ownership: $PLAN_IN"
  if [ "$owner" != "$euid" ] && [ "$owner" != 0 ]; then
    die "plan is owned by uid ${owner}, not by the invoking user or root — refusing to trust it: ${PLAN_IN}"
  fi
  mode=$(stat -c %a "$PLAN_IN" 2>/dev/null || stat -f %Lp "$PLAN_IN" 2>/dev/null) \
    || die "cannot inspect plan permissions: $PLAN_IN"
  # strip leading zeros; reject any group/other permission bit
  mode=$((8#$mode))
  if [ $((mode & 077)) -ne 0 ]; then
    die "plan permissions $(printf '%o' "$mode") grant group/other access — chmod 600 the plan or discard it: ${PLAN_IN}"
  fi
  [ ! -L "$PLAN_IN" ] || die "plan is a symlink — refusing to trust it: ${PLAN_IN}"
}

apply() {
  [ "$CONFIRM" = 1 ] || die 'apply requires --confirm: it writes the target volume'
  [ -n "$PLAN_IN" ] || die '--apply requires --plan FILE (written by --prepare)'
  [ -f "$PLAN_IN" ] || die "plan not found: $PLAN_IN"
  command -v python3 >/dev/null 2>&1 \
    || die 'python3 is required to parse a restore plan before modifying a live volume'
  assert_plan_file_trusted
  [ "$(plan_field version)" = 1 ] || die 'unsupported restore plan version'
  local sha target stage validation volume_id volume_id_status
  sha="$(plan_field sha256)"
  target="$(plan_field dockerVolume)"
  stage="$(plan_field stageVolume)"
  validation="$(plan_field validation)"
  volume_id_status=0
  volume_id="$(plan_field volumeId)" || volume_id_status=$?
  [ "$volume_id_status" -ne 1 ] || die 'refusing to apply a plan with an invalid volumeId'
  printf '%s' "$sha" | grep -Eq '^[0-9a-f]{64}$' || die 'plan has no valid archive sha256'
  [ -n "$target" ] || die 'plan names no target docker volume'
  [ -n "$stage" ] || die 'plan names no staging volume'
  case "$GRACE_DAYS" in ''|*[!0-9]*) die '--grace-days must be a non-negative integer' ;; esac

  require_docker
  prune_expired_prerestore
  if [ -n "$volume_id" ]; then
    VOLUME_ID="$volume_id"
    DOCKER_VOLUME=''
    resolve_target_volume
    [ "$TARGET_VOLUME" = "$target" ] \
      || die "plan dockerVolume ${target} does not match the volume labelled openflare.volume=${volume_id} (${TARGET_VOLUME}) — refusing to apply a mismatched plan"
  else
    VOLUME_ID=''
    DOCKER_VOLUME="$target"
    resolve_target_volume
  fi
  assert_target_not_in_use
  acquire_apply_lock
  docker volume inspect "$stage" >/dev/null 2>&1 \
    || die "staging volume ${stage} no longer exists — run prepare again"
  # Bind the plan to prepare's own attestation: prepare labels the staging
  # volume with the archive sha256 and the target identity at creation time.
  # Without this check a hand-written plan could pair any staged payload with
  # any live target volume and apply would clear it.
  local stage_sha stage_of expect_of
  stage_sha=$(docker volume inspect -f '{{index .Labels "openflare.restore.sha256"}}' "$stage" 2>/dev/null || true)
  stage_of=$(docker volume inspect -f '{{index .Labels "openflare.restore.of"}}' "$stage" 2>/dev/null || true)
  expect_of="$target"
  [ "$stage_sha" = "$sha" ] \
    || die "staging volume ${stage} does not carry the plan's archive sha256 label — it was not staged by prepare for this plan; refusing to apply"
  [ "$stage_of" = "$expect_of" ] \
    || die "staging volume ${stage} is labelled for '${stage_of}', not '${expect_of}' — refusing to apply a mismatched plan"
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
