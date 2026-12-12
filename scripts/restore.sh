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
#   sudo ./scripts/restore.sh /path/to/openflare-backup-....tar.gz.age --identity /path/to/key.txt
#   ./scripts/restore.sh /path/to/openflare-backup-....tar.gz --verify-only
#
# Integrity: before anything is decrypted or extracted, the archive's sha256
# must match the expected digest. The trusted source is --sha256 HEX (the
# `artifactSha256` the console/API recorded for the job, obtained independently
# of the archive's storage). The `<archive>.sha256` sidecar backup-runner
# writes next to every archive — and uploads to every offsite S3 destination
# under the same credentials and prefix as the archive — is NOT trusted by
# default: anyone who can replace the archive in that storage can replace the
# sidecar too, so a match proves only that the two files agree. Pass
# --trust-adjacent-sidecar to accept that corruption-only check explicitly
# (a loud warning is printed); a mismatch then still refuses. A missing
# digest refuses too, unless --skip-verify (or
# OPENFLARE_RESTORE_SKIP_VERIFY=1) is given for archives produced before
# checksums existed — that path prints a loud warning and does not authorize
# trusting an adjacent sidecar.
# --verify-only stops after the check (no root or docker needed).
#
# Encrypted archives (`.tar.gz.age`, sealed by backup-runner when
# OPENFLARE_BACKUP_AGE_RECIPIENTS is set) need the matching age identity:
# --identity FILE or OPENFLARE_BACKUP_AGE_IDENTITY. Decryption uses the host
# `age` binary when present (required for a passphrase-protected identity,
# which prompts on the terminal); otherwise a throwaway alpine container
# installs age and decrypts, which needs network access to the alpine mirror.
#
# The procedure is deliberately linear and noisy: a restore is a disaster
# event, so every step announces itself and the script stops at the first
# ambiguity instead of guessing.
set -euo pipefail

die() { echo "restore: error: $*" >&2; exit 1; }
info() { echo "restore: $*" >&2; }

USAGE="usage: $0 <backup-archive.tar.gz[.age]> [--identity AGE_IDENTITY_FILE] [--sha256 HEX] [--trust-adjacent-sidecar] [--skip-verify] [--verify-only]"
ARCHIVE=''
IDENTITY="${OPENFLARE_BACKUP_AGE_IDENTITY:-}"
EXPECTED_SHA256=''
TRUST_ADJACENT_SIDECAR=0
SKIP_VERIFY="${OPENFLARE_RESTORE_SKIP_VERIFY:-0}"
VERIFY_ONLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --identity) shift; [ $# -gt 0 ] || die '--identity requires a file'; IDENTITY="$1" ;;
    --identity=*) IDENTITY="${1#*=}" ;;
    --sha256) shift; [ $# -gt 0 ] || die '--sha256 requires a hex digest'; EXPECTED_SHA256="$1" ;;
    --sha256=*) EXPECTED_SHA256="${1#*=}" ;;
    --trust-adjacent-sidecar) TRUST_ADJACENT_SIDECAR=1 ;;
    --skip-verify) SKIP_VERIFY=1 ;;
    --verify-only) VERIFY_ONLY=1 ;;
    -h|--help) echo "$USAGE"; exit 0 ;;
    -*) die "unknown option: $1" ;;
    *) [ -z "$ARCHIVE" ] || die 'only one archive may be given'; ARCHIVE="$1" ;;
  esac
  shift
done
[ -n "$ARCHIVE" ] || die "$USAGE"
[ -f "$ARCHIVE" ] || die "archive not found: $ARCHIVE"

# ---------- integrity ----------
# Runs before root/docker checks and before a single byte is decrypted or
# extracted: a truncated, bit-rotted or swapped archive must never reach
# age, tar or pg_restore.
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -- "$1" | awk '{print $1}'
  else
    die 'sha256sum (or shasum) is required to verify the archive'
  fi
}
SIDECAR="${ARCHIVE}.sha256"
CHECKSUM_SOURCE=''
CHECKSUM_TRUST=''
if [ -n "$EXPECTED_SHA256" ]; then
  CHECKSUM_SOURCE='--sha256'
  CHECKSUM_TRUST='independent'
elif [ -f "$SIDECAR" ]; then
  # The sidecar is stored next to the archive — for offsite copies, under the
  # same S3 credentials and prefix — so it is not an independent trust source:
  # a party that replaces the archive in that storage replaces the sidecar to
  # match. Refuse to treat it as the integrity gate unless the operator
  # explicitly opted into the corruption-only check. This runs before the
  # root/docker checks and before anything is decrypted or extracted.
  if [ "$TRUST_ADJACENT_SIDECAR" != 1 ]; then
    die "refusing to trust the adjacent checksum sidecar ${SIDECAR} as the restore integrity gate.
  A sidecar stored next to the archive (including offsite S3 copies uploaded
  with the same credentials and prefix) can be replaced together with the
  archive, so matching it proves only that the two files agree — not that
  this is the backup the plane recorded.
  Pass --sha256 HEX with the artifactSha256 the console/API recorded for
  this backup, obtained independently of the archive's storage. Only if
  that digest is genuinely unavailable, re-run with
  --trust-adjacent-sidecar to accept a corruption-only check."
  fi
  # sha256sum format: "<hex>  <file name>". Only the digest is used — the
  # name may legitimately differ after a rename or download.
  EXPECTED_SHA256="$(head -n 1 -- "$SIDECAR" | awk '{print $1}')"
  CHECKSUM_SOURCE="$SIDECAR"
  CHECKSUM_TRUST='adjacent-sidecar'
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
  if [ "$CHECKSUM_TRUST" = 'independent' ]; then
    info "archive sha256 verified (${ACTUAL_SHA256}, from ${CHECKSUM_SOURCE} — independently supplied digest)"
  else
    info "archive sha256 matches the adjacent sidecar only (${ACTUAL_SHA256}, from ${CHECKSUM_SOURCE})"
    info 'WARNING: CORRUPTION-ONLY CHECK — authenticity NOT established.'
    info '         The sidecar travels with the archive (offsite copies share the same'
    info '         S3 credentials and prefix), so anyone able to replace the archive'
    info '         could replace the sidecar to match. This check detects truncation'
    info '         and corruption, not substitution. Prefer --sha256 HEX with the'
    info '         artifactSha256 the console/API recorded for this backup.'
  fi
elif [ "$SKIP_VERIFY" = 1 ]; then
  info '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!'
  info "WARNING: NO CHECKSUM VERIFICATION — ${SIDECAR} is missing and --skip-verify is set."
  info '         The archive integrity is UNPROVEN: a truncated or tampered archive'
  info '         will be decrypted, extracted and restored as root.'
  info '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!'
else
  die "no checksum for ${ARCHIVE} — refusing to restore an unverified archive.
  Pass --sha256 HEX (the artifactSha256 the console/API recorded for this
  backup, obtained independently of the archive's storage). A
  ${SIDECAR} sidecar next to the archive is accepted only with the explicit
  --trust-adjacent-sidecar flag, and then only as a corruption check.
  Archives made before checksums existed: re-run with --skip-verify
  (or OPENFLARE_RESTORE_SKIP_VERIFY=1) after checking the archive by other means."
fi
if [ "$VERIFY_ONLY" = 1 ]; then
  info 'verify-only: archive checksum check finished, nothing restored'
  exit 0
fi

[ "$(id -u)" -eq 0 ] || die 'must run as root (writes the config root and drives docker)'
command -v docker >/dev/null || die 'docker is required'
docker info >/dev/null 2>&1 || die 'docker daemon is not reachable'

CONFIG_ROOT="${OPENFLARE_CONFIG_ROOT:-/var/lib/openflare}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

# ---------- stage ----------
WORK="$(mktemp -d "${TMPDIR:-/tmp}/openflare-restore.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
chmod 700 "$WORK"

# An age file starts with the literal header line; trust the bytes, not the
# file name — a renamed download must still be recognised.
AGE_HEADER='age-encryption.org/v1'
AGE_FALLBACK_IMAGE='alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f'
if [ "$(head -c ${#AGE_HEADER} "$ARCHIVE" 2>/dev/null)" = "$AGE_HEADER" ]; then
  [ -n "$IDENTITY" ] || die "archive is age-encrypted — pass the identity that matches the backup recipient:
  $0 $ARCHIVE --identity /path/to/key.txt   (or set OPENFLARE_BACKUP_AGE_IDENTITY)"
  [ -f "$IDENTITY" ] && [ -r "$IDENTITY" ] || die "identity file not readable: $IDENTITY"
  IDENTITY_ABS="$(cd "$(dirname "$IDENTITY")" && pwd)/$(basename "$IDENTITY")"
  PLAIN="$WORK/.archive.tar.gz"
  # The decrypted archive holds every secret of the install: keep it inside
  # the 0700 work dir, owner-only, and gone with the EXIT trap.
  ( umask 077; : >"$PLAIN" )
  if command -v age >/dev/null 2>&1; then
    info "decrypting with host age ($(age --version 2>/dev/null || echo unknown version))"
    age --decrypt --identity "$IDENTITY" --output "$PLAIN" "$ARCHIVE" \
      || die 'decryption failed — wrong identity for this backup, or the archive is damaged'
  else
    # A ':' would split the -v spec and mount the wrong path.
    case "$IDENTITY_ABS" in *:*) die "identity path must not contain ':' for the container fallback (install age on the host or move the file): $IDENTITY_ABS" ;; esac
    info 'host has no age binary — decrypting in a throwaway alpine container (needs the alpine mirror)'
    # Pinned by digest: this container sees the private identity.
    docker run --rm -i --network bridge \
      -v "$IDENTITY_ABS":/identity:ro \
      "$AGE_FALLBACK_IMAGE" sh -c 'apk add --quiet --no-cache age >/dev/null && age --decrypt --identity /identity' \
      <"$ARCHIVE" >"$PLAIN" \
      || die 'decryption failed — wrong identity, a passphrase-protected identity (install age on the host), or no network for apk'
  fi
  info "extracting decrypted ${ARCHIVE}"
  tar -xzf "$PLAIN" -C "$WORK" || die 'archive extraction failed after decryption — not a valid backup archive'
  rm -f "$PLAIN"
else
  info "WARNING: ${ARCHIVE} is NOT encrypted. It carries PLANE_SECRETS_KEY and every credential of the install;"
  info '         configure OPENFLARE_BACKUP_AGE_RECIPIENTS after the restore and destroy unencrypted copies.'
  info "extracting ${ARCHIVE}"
  tar -xzf "$ARCHIVE" -C "$WORK" || die 'archive extraction failed — not a valid backup archive'
fi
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

# The .env comes out of the archive, so it is data, never code: compose reads
# it through --env-file (its own dotenv parser), and this root shell never
# sources it. Sourcing would run any $(...) a tampered archive carried.
ENV_FILE="${CONFIG_ROOT}/.env"
[ -f "$ENV_FILE" ] || die "no .env in restored state — cannot boot"
COMPOSE=(docker compose --project-name openflare --env-file "$ENV_FILE" -f "$COMPOSE_FILE")

"${COMPOSE[@]}" up -d postgres
info 'waiting for postgres to accept connections'
for i in $(seq 1 30); do
  if "${COMPOSE[@]}" exec -T postgres pg_isready -U of >/dev/null 2>&1; then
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
cat "$WORK/plane.pgdump" | "${COMPOSE[@]}" exec -T postgres \
  pg_restore -U of -d of_plane --no-owner --no-privileges --exit-on-error \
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
"${COMPOSE[@]}" up -d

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
