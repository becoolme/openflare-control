#!/usr/bin/env bash
# restore-volume.sh — restore one container volume backup into a Docker volume.
#
# Container volume backups (console → Backups → Apps) are tar archives of the
# volume's mount path, zstd-compressed and age-encrypted on the cell to the
# public recipients in OPENFLARE_BACKUP_AGE_RECIPIENTS, then uploaded to an
# offsite S3 destination. This script reverses that on the cell host that
# owns the volume:
#
#   download (optional) → verify sha256 → age -d → zstd -d → tar -x into the
#   target volume through a throwaway alpine container that mounts it.
#
# Usage:
#   sudo ./scripts/restore-volume.sh <archive.tar.zst.age | https://presigned-url> \
#        --sha256 HEX --identity /path/to/key.txt --volume-id vol_…
#   sudo ./scripts/restore-volume.sh archive.tar.zst.age --sha256 HEX \
#        --identity key.txt --docker-volume <docker volume name> [--replace]
#   ./scripts/restore-volume.sh archive.tar.zst.age --sha256 HEX --verify-only
#
# The console's backup history shows a ready-made command per backup (with
# a short-lived download URL and the recorded sha256).
#
# Safety rules — a restore overwrites live data, so the script refuses
# rather than guesses:
#   * the archive's sha256 must match --sha256 (or a `<archive>.sha256`
#     sidecar) before a single byte is decrypted; --skip-verify overrides,
#     loudly;
#   * the archive must be age-encrypted (volume backups always are);
#   * the target volume is found by its `openflare.volume=<volumeId>` label
#     (--volume-id) or named explicitly (--docker-volume) and must exist;
#   * no running container may use the volume — stop the app first
#     (console → container → Stop), restore, then start it again;
#   * a non-empty volume is refused unless --replace, which deletes the
#     current contents before extracting.
set -euo pipefail

die() { echo "restore-volume: error: $*" >&2; exit 1; }
info() { echo "restore-volume: $*" >&2; }

USAGE="usage: $0 <archive.tar.zst.age | https-url> [--sha256 HEX] [--identity AGE_IDENTITY_FILE] (--volume-id ID | --docker-volume NAME) [--replace] [--skip-verify] [--verify-only]"
SOURCE=''
IDENTITY="${OPENFLARE_BACKUP_AGE_IDENTITY:-}"
EXPECTED_SHA256=''
VOLUME_ID=''
DOCKER_VOLUME=''
REPLACE=0
SKIP_VERIFY="${OPENFLARE_RESTORE_SKIP_VERIFY:-0}"
VERIFY_ONLY=0
need_arg() { [ "$2" -gt 1 ] || die "$1 requires a value"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --identity) need_arg "$1" $#; shift; IDENTITY="$1" ;;
    --identity=*) IDENTITY="${1#*=}" ;;
    --sha256) need_arg "$1" $#; shift; EXPECTED_SHA256="$1" ;;
    --sha256=*) EXPECTED_SHA256="${1#*=}" ;;
    --volume-id) need_arg "$1" $#; shift; VOLUME_ID="$1" ;;
    --volume-id=*) VOLUME_ID="${1#*=}" ;;
    --docker-volume) need_arg "$1" $#; shift; DOCKER_VOLUME="$1" ;;
    --docker-volume=*) DOCKER_VOLUME="${1#*=}" ;;
    --replace) REPLACE=1 ;;
    --skip-verify) SKIP_VERIFY=1 ;;
    --verify-only) VERIFY_ONLY=1 ;;
    -h|--help) echo "$USAGE"; exit 0 ;;
    -*) die "unknown option: $1" ;;
    *) [ -z "$SOURCE" ] || die 'only one archive may be given'; SOURCE="$1" ;;
  esac
  shift
done
[ -n "$SOURCE" ] || die "$USAGE"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/openflare-restore-volume.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
chmod 700 "$WORK"

# ---------- fetch ----------
case "$SOURCE" in
  http://*|https://*)
    command -v curl >/dev/null || die 'curl is required to download the archive'
    ARCHIVE="$WORK/volume-backup.tar.zst.age"
    # The URL is a presigned GET — print only its host, never the signature.
    HOST="${SOURCE#*://}"; HOST="${HOST%%/*}"
    info "downloading the archive from ${HOST}"
    curl -fsSL --retry 3 -o "$ARCHIVE" -- "$SOURCE" \
      || die 'download failed — presigned URLs expire after an hour; copy a fresh command from the console'
    ;;
  *)
    ARCHIVE="$SOURCE"
    [ -f "$ARCHIVE" ] || die "archive not found: $ARCHIVE"
    ;;
esac

# ---------- integrity ----------
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -- "$1" | awk '{print $1}'
  else
    die 'sha256sum (or shasum) is required to verify the archive'
  fi
}
CHECKSUM_SOURCE=''
if [ -n "$EXPECTED_SHA256" ]; then
  CHECKSUM_SOURCE='--sha256'
elif [ -f "${ARCHIVE}.sha256" ]; then
  EXPECTED_SHA256="$(head -n 1 -- "${ARCHIVE}.sha256" | awk '{print $1}')"
  CHECKSUM_SOURCE="${ARCHIVE}.sha256"
fi
if [ -n "$CHECKSUM_SOURCE" ]; then
  EXPECTED_SHA256="$(printf '%s' "$EXPECTED_SHA256" | tr 'A-F' 'a-f')"
  printf '%s' "$EXPECTED_SHA256" | grep -Eq '^[0-9a-f]{64}$' \
    || die "expected sha256 from ${CHECKSUM_SOURCE} is not a 64-character hex digest"
  ACTUAL_SHA256="$(sha256_of "$ARCHIVE")"
  [ "$ACTUAL_SHA256" = "$EXPECTED_SHA256" ] || die "archive checksum MISMATCH — refusing to restore.
  expected ${EXPECTED_SHA256} (from ${CHECKSUM_SOURCE})
  actual   ${ACTUAL_SHA256}
  The archive is truncated, corrupted or not the backup you think it is."
  info "archive sha256 verified (${ACTUAL_SHA256})"
elif [ "$SKIP_VERIFY" = 1 ]; then
  info 'WARNING: NO CHECKSUM VERIFICATION (--skip-verify) — the archive integrity is UNPROVEN.'
else
  die 'no checksum — pass --sha256 HEX (the sha256 shown for this backup in the console/API).'
fi

AGE_HEADER='age-encryption.org/v1'
[ "$(head -c ${#AGE_HEADER} "$ARCHIVE" 2>/dev/null)" = "$AGE_HEADER" ] \
  || die 'not an age-encrypted archive — container volume backups are always encrypted'
if [ "$VERIFY_ONLY" = 1 ]; then
  info 'verify-only: archive checksum check finished, nothing restored'
  exit 0
fi

# ---------- target ----------
[ -n "$IDENTITY" ] || die 'pass the age identity that matches the backup recipient: --identity /path/to/key.txt (or OPENFLARE_BACKUP_AGE_IDENTITY)'
[ -f "$IDENTITY" ] && [ -r "$IDENTITY" ] || die "identity file not readable: $IDENTITY"
command -v docker >/dev/null || die 'docker is required'
docker info >/dev/null 2>&1 || die 'docker daemon is not reachable (run as root or a docker group member)'

if [ -z "$DOCKER_VOLUME" ]; then
  [ -n "$VOLUME_ID" ] || die "name the target: --volume-id ID (the console's volume id) or --docker-volume NAME"
  printf '%s' "$VOLUME_ID" | grep -Eq '^[A-Za-z0-9_.-]{1,128}$' || die "invalid volume id: $VOLUME_ID"
  MATCHES="$(docker volume ls -q --filter "label=openflare.volume=${VOLUME_ID}")" || die 'docker volume ls failed'
  COUNT="$(printf '%s' "$MATCHES" | grep -c . || true)"
  [ "$COUNT" -ge 1 ] || die "no docker volume labelled openflare.volume=${VOLUME_ID} on this host — run this on the cell host that owns it, or pass --docker-volume NAME"
  [ "$COUNT" -eq 1 ] || die "several docker volumes carry openflare.volume=${VOLUME_ID}; pass --docker-volume NAME"
  DOCKER_VOLUME="$MATCHES"
fi
docker volume inspect "$DOCKER_VOLUME" >/dev/null 2>&1 || die "docker volume not found: $DOCKER_VOLUME"
IN_USE="$(docker ps -q --filter "volume=${DOCKER_VOLUME}")" || die 'docker ps failed'
[ -z "$IN_USE" ] || die "volume ${DOCKER_VOLUME} is used by a running container — stop the app first, restore, then start it again"

ALPINE_IMAGE='alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f'
NOT_EMPTY="$(docker run --rm --network none -v "${DOCKER_VOLUME}:/restore" "$ALPINE_IMAGE" \
  sh -c 'ls -A /restore | head -n 1')"
if [ -n "$NOT_EMPTY" ]; then
  [ "$REPLACE" = 1 ] || die "volume ${DOCKER_VOLUME} is not empty — re-run with --replace to delete its current contents and restore"
  info "--replace: deleting the current contents of ${DOCKER_VOLUME}"
  docker run --rm --network none -v "${DOCKER_VOLUME}:/restore" "$ALPINE_IMAGE" \
    sh -c 'find /restore -mindepth 1 -maxdepth 1 -exec rm -rf {} +' \
    || die 'could not clear the volume'
fi

# ---------- restore ----------
# The archive's root entry is the mount path's base name (Docker's archive
# API), so one leading component is stripped.
EXTRACT='tar -x -f - -C /restore --strip-components=1'
if command -v age >/dev/null 2>&1 && command -v zstd >/dev/null 2>&1; then
  info "restoring into ${DOCKER_VOLUME} (host age + zstd)"
  age --decrypt --identity "$IDENTITY" "$ARCHIVE" | zstd -d -q -c \
    | docker run --rm -i --network none -v "${DOCKER_VOLUME}:/restore" "$ALPINE_IMAGE" sh -c "$EXTRACT" \
    || die 'restore failed — wrong identity for this backup, a damaged archive, or the extraction failed'
else
  IDENTITY_ABS="$(cd "$(dirname "$IDENTITY")" && pwd)/$(basename "$IDENTITY")"
  case "$IDENTITY_ABS" in *:*) die "identity path must not contain ':' for the container fallback: $IDENTITY_ABS" ;; esac
  info "restoring into ${DOCKER_VOLUME} (host lacks age/zstd — decrypting in a throwaway alpine container, needs the alpine mirror)"
  docker run --rm -i --network bridge \
    -v "$IDENTITY_ABS":/identity:ro -v "${DOCKER_VOLUME}:/restore" "$ALPINE_IMAGE" \
    sh -c "apk add --quiet --no-cache age zstd >/dev/null && age --decrypt --identity /identity | zstd -d -q -c | $EXTRACT" \
    <"$ARCHIVE" \
    || die 'restore failed — wrong identity, a passphrase-protected identity (install age on the host), or no network for apk'
fi
info "restored into docker volume ${DOCKER_VOLUME}. Start the container again from the console."
