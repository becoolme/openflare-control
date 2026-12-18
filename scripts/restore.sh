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
#   sudo ./scripts/restore.sh /path/to/openflare-backup-....tar.gz --sha256 <artifactSha256>
#   sudo ./scripts/restore.sh /path/to/openflare-backup-....tar.gz.age --sha256 <artifactSha256> --identity /path/to/key.txt
#   ./scripts/restore.sh /path/to/openflare-backup-....tar.gz --verify-only
#
# Integrity: before anything is decrypted or extracted, the archive's sha256
# must match the expected digest. A real restore requires the operator to
# supply that digest explicitly with --sha256 HEX (the `artifactSha256` the
# console/API recorded for the job). The `<archive>.sha256` sidecar lives
# beside the artifact — and offsite copies share the destination credentials
# and prefix — so it is only corruption detection. --verify-only may use it
# for a copy check when the operator explicitly passes
# --trust-adjacent-sidecar, but it never authorizes extraction or a root
# restore. A mismatch always refuses. --skip-verify is retained only for
# --verify-only inspection of archives made before checksums existed; it is
# refused for extraction or restoration. --verify-only stops after the check
# (no root or docker needed).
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

USAGE="usage: $0 <backup-archive.tar.gz[.age]> --sha256 HEX [--identity AGE_IDENTITY_FILE]\n       $0 <backup-archive.tar.gz[.age]> --verify-only [--sha256 HEX | --trust-adjacent-sidecar | --skip-verify]"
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
  # same credentials and prefix — so it is not an independent trust source:
  # a party that replaces the archive in that storage replaces the sidecar to
  # match. Even for --verify-only, require the operator to opt into that
  # corruption-only check explicitly.
  if [ "$TRUST_ADJACENT_SIDECAR" != 1 ]; then
    if [ "$VERIFY_ONLY" != 1 ]; then
      die "root restore requires --sha256 HEX (the console/API artifactSha256).
  The archive-adjacent ${SIDECAR} sidecar is corruption detection only and
  must not be the sole reason a compose file, database dump or secrets are
  trusted as root. Copy the digest from the console/API backup record and retry."
    fi
    die "refusing to trust the adjacent checksum sidecar ${SIDECAR} as the restore integrity gate.
  A sidecar stored next to the archive can be replaced together with the
  archive, so matching it proves only that the two files agree — not that
  this is the backup the plane recorded.
  Pass --sha256 HEX with the artifactSha256 the console/API recorded for
  this backup. Only for --verify-only corruption inspection may you re-run
  with --trust-adjacent-sidecar; it never authorizes extraction or restoration."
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
    info '         This check detects truncation and corruption, not substitution.'
    info '         It never authorizes extraction or restoration; use --sha256 HEX'
    info '         with the console/API artifactSha256 for a real restore.'
  fi
elif [ "$SKIP_VERIFY" = 1 ]; then
  info '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!'
  info "WARNING: NO CHECKSUM VERIFICATION — ${SIDECAR} is missing and --skip-verify is set."
  info '         This is accepted only for --verify-only inspection. Extraction or'
  info '         restoration requires the independent console/API artifactSha256.'
  info '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!'
else
  die "no checksum for ${ARCHIVE} — refusing to restore an unverified archive.
  Pass --sha256 HEX (the artifactSha256 shown for this backup in the
  console/API). The ${SIDECAR} sidecar may be used only for --verify-only
  corruption inspection with --trust-adjacent-sidecar; it never authorizes
  extraction or restoration. Archives made before checksums existed may be
  inspected with --verify-only --skip-verify after checking them by other means."
fi
if [ "$VERIFY_ONLY" = 1 ]; then
  info 'verify-only: archive checksum check finished, nothing restored'
  exit 0
fi
[ "$SKIP_VERIFY" != 1 ] || die '--skip-verify is accepted only with --verify-only — a root restore requires --sha256 HEX (the console/API artifactSha256)'
[ "$CHECKSUM_SOURCE" = '--sha256' ] || die "root restore requires --sha256 HEX (the console/API artifactSha256).
  The archive-adjacent ${SIDECAR} sidecar is corruption detection only and
  must not be the sole reason a compose file, database dump or secrets are
  trusted as root. Copy the digest from the console/API backup record and retry."

[ "$(id -u)" -eq 0 ] || die 'must run as root (writes the config root and drives docker)'
command -v docker >/dev/null || die 'docker is required'
docker info >/dev/null 2>&1 || die 'docker daemon is not reachable'

CONFIG_ROOT="${OPENFLARE_CONFIG_ROOT:-/var/lib/openflare}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
RESTORE_ARCHIVE_LIB="${REPO_ROOT}/scripts/install/lib/restorearchive.sh"
[ -f "$RESTORE_ARCHIVE_LIB" ] || die "restore archive validator missing: ${RESTORE_ARCHIVE_LIB} (run restore.sh from a complete release checkout)"
# shellcheck source=/dev/null
. "$RESTORE_ARCHIVE_LIB"

# ---------- stage ----------
WORK="$(mktemp -d "${TMPDIR:-/tmp}/openflare-restore.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
chmod 700 "$WORK"

# An age file starts with the literal header line; trust the bytes, not the
# file name — a renamed download must still be recognised.
AGE_HEADER='age-encryption.org/v1'
# Every throwaway container this script runs uses this digest, never a mutable
# tag: the archive supplies the data those containers handle, so the image is
# part of the trust boundary. Matches scripts/restore-volume.sh.
ALPINE_IMAGE='alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f'
if [ "$(head -c ${#AGE_HEADER} "$ARCHIVE" 2>/dev/null)" = "$AGE_HEADER" ]; then
  [ -n "$IDENTITY" ] || die "archive is age-encrypted — pass the identity that matches the backup recipient:
  $0 $ARCHIVE --sha256 <artifactSha256> --identity /path/to/key.txt   (or set OPENFLARE_BACKUP_AGE_IDENTITY)"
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
      "$ALPINE_IMAGE" sh -c 'apk add --quiet --no-cache age >/dev/null && age --decrypt --identity /identity' \
      <"$ARCHIVE" >"$PLAIN" \
      || die 'decryption failed — wrong identity, a passphrase-protected identity (install age on the host), or no network for apk'
  fi
  info "extracting decrypted ${ARCHIVE}"
  restore_archive_extract "$PLAIN" "$WORK" \
    || die 'archive extraction failed after decryption — not a valid or safe backup archive'
  rm -f "$PLAIN"
else
  info "WARNING: ${ARCHIVE} is NOT encrypted. It carries PLANE_SECRETS_KEY and every credential of the install;"
  info '         configure OPENFLARE_BACKUP_AGE_RECIPIENTS after the restore and destroy unencrypted copies.'
  info "extracting ${ARCHIVE}"
  restore_archive_extract "$ARCHIVE" "$WORK" \
    || die 'archive extraction failed — not a valid or safe backup archive'
fi
[ -f "$WORK/manifest.json" ] || die 'manifest.json missing — not an openflare backup archive'
[ -f "$WORK/plane.pgdump" ] || die 'plane.pgdump missing — archive is incomplete'
info "archive manifest: $(tr -d '\n ' <"$WORK/manifest.json" | head -c 200)"

# ---------- installer state ----------
if [ -d "$CONFIG_ROOT" ] && [ -n "$(ls -A "$CONFIG_ROOT" 2>/dev/null)" ]; then
  die "${CONFIG_ROOT} is not empty — refusing to overwrite an existing install.
  Move it aside first if you are certain:  mv ${CONFIG_ROOT} ${CONFIG_ROOT}.old"
fi
# A compose file inside backup state is data supplied by the artifact, never
# executable input to this root process. Older backups may carry one; drop it
# and use the checked-out pinned release template below instead.
if [ -d "$WORK/state/docker-compose.yml" ]; then
  die 'archive state/docker-compose.yml is a directory — not a valid backup state entry'
fi
if [ -e "$WORK/state/docker-compose.yml" ]; then
  info 'ignoring archived state/docker-compose.yml; the trusted release compose template is used instead'
  rm -f "$WORK/state/docker-compose.yml" || die 'unable to remove archived docker-compose.yml from staging'
fi

info "restoring installer state into ${CONFIG_ROOT}"
mkdir -p "$CONFIG_ROOT"
if [ -d "$WORK/state" ]; then
  cp -a "$WORK/state/." "$CONFIG_ROOT/"
else
  die 'archive has no state/ directory — the installer secrets would be lost'
fi

# Archive ownership is intentionally discarded during extraction. Re-derive
# the small ownership/mode contract the compose file depends on instead of
# trusting uid/gid or permission metadata supplied by the artifact. Group
# 10002 is the fixed state group used by the unprivileged updater and
# backup-runner containers.
chmod 770 "$CONFIG_ROOT" 2>/dev/null || true
chgrp 10002 "$CONFIG_ROOT" || die "unable to assign the config root to the fixed state group"
[ ! -f "$CONFIG_ROOT/.env" ] || chmod 640 "$CONFIG_ROOT/.env"
[ ! -f "$CONFIG_ROOT/.env" ] || chgrp 10002 "$CONFIG_ROOT/.env" || die "unable to assign .env to the fixed state group"
if [ -d "$CONFIG_ROOT/secrets" ]; then
  chmod 750 "$CONFIG_ROOT/secrets" 2>/dev/null || true
  chgrp 10002 "$CONFIG_ROOT/secrets" || die "unable to assign secrets/ to the fixed state group"
  find "$CONFIG_ROOT/secrets" -type d -exec chmod 750 {} +
  find "$CONFIG_ROOT/secrets" -type d -exec chgrp 10002 {} +
  find "$CONFIG_ROOT/secrets" -type f -exec chmod 640 {} +
  find "$CONFIG_ROOT/secrets" -type f -exec chgrp 10002 {} +
  # Compose bind-mounts these files with host ownership intact and the plane
  # container runs as uid/gid 1000. The installer has the same ownership rule.
  for plane_secret in database_url postgres_password git_runner_token github_app_private_key github_webhook_secret; do
    if [ -f "$CONFIG_ROOT/secrets/$plane_secret" ]; then
      chown 1000:10002 "$CONFIG_ROOT/secrets/$plane_secret" \
        || die "unable to give secrets/$plane_secret to the plane container user"
    fi
  done
fi
if [ -d "$CONFIG_ROOT/config" ]; then
  find "$CONFIG_ROOT/config" -type d -exec chmod 775 {} +
  find "$CONFIG_ROOT/config" -type d -exec chgrp 10002 {} +
  find "$CONFIG_ROOT/config" -type f -exec chmod 644 {} +
  find "$CONFIG_ROOT/config" -type f -exec chgrp 10002 {} +
  find "$CONFIG_ROOT/config" -type f -name '*.key' -exec chmod 640 {} +
fi
if [ -d "$CONFIG_ROOT/acme-ca" ]; then
  chmod 750 "$CONFIG_ROOT/acme-ca" 2>/dev/null || true
  chgrp 10002 "$CONFIG_ROOT/acme-ca" || die "unable to assign acme-ca/ to the fixed state group"
  find "$CONFIG_ROOT/acme-ca" -type f -exec chmod 640 {} +
  find "$CONFIG_ROOT/acme-ca" -type f -exec chgrp 10002 {} +
fi

# ---------- boot postgres only ----------
info 'starting postgres (only) for the database restore'
cd "$CONFIG_ROOT" 2>/dev/null || cd "$REPO_ROOT"
# Never execute a compose file carried by the archive. This checkout is the
# operator-selected pinned release template; the archive supplies state and
# secrets only. Keeping this distinction is what prevents backup storage or a
# handed-over artifact from defining privileged containers or host mounts.
COMPOSE_FILE="${REPO_ROOT}/docker-compose.all-in-one.yml"
{ [ -f "$COMPOSE_FILE" ] && [ ! -L "$COMPOSE_FILE" ]; } \
  || die "trusted release compose template missing or not a regular file: ${COMPOSE_FILE}"

# The .env comes out of the archive, so it is data, never code: compose reads
# it through --env-file (its own dotenv parser), and this root shell never
# sources it. Sourcing would run any $(...) a tampered archive carried.
ENV_FILE="${CONFIG_ROOT}/.env"
[ -f "$ENV_FILE" ] || die "no .env in restored state — cannot boot"
COMPOSE=(docker compose --project-name openflare --project-directory "$REPO_ROOT" --env-file "$ENV_FILE" -f "$COMPOSE_FILE")
# Optional compose overlays are part of the release template set, selected by
# installer-persisted booleans rather than by any file in the archive.
if grep -Eq '^[[:space:]]*OPENFLARE_ENABLE_CONTAINERS=1[[:space:]]*$' "$ENV_FILE"; then
  CONTAINERS_OVERLAY="${REPO_ROOT}/docker-compose.all-in-one.containers.yml"
  [ -f "$CONTAINERS_OVERLAY" ] || die "Containers is enabled in the restored env but the release overlay is missing: ${CONTAINERS_OVERLAY}"
  COMPOSE+=(-f "$CONTAINERS_OVERLAY")
  if grep -Eq '^[[:space:]]*OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1[[:space:]]*$' "$ENV_FILE"; then
    STANDALONE_OVERLAY="${REPO_ROOT}/docker-compose.all-in-one.standalone-containers.yml"
    [ -f "$STANDALONE_OVERLAY" ] || die "Standalone containers is enabled in the restored env but the release overlay is missing: ${STANDALONE_OVERLAY}"
    COMPOSE+=(-f "$STANDALONE_OVERLAY")
  fi
fi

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
    # These volumes are written by the plane container (uid/gid 1000 in the
    # pinned image). Ownership and permission bits in the archive are not
    # trusted, so derive the store contract after copying.
    # The copy sees attacker-controlled archive bytes, so it gets no network
    # and a read-only root; only the destination volume is writable.
    docker run --rm --network none --read-only \
      -v "$vol":/dest -v "$WORK/$src_name":/src:ro "$ALPINE_IMAGE" \
      sh -c 'cp -a /src/. /dest/ && chown -R 1000:1000 /dest && find /dest -type d -exec chmod 755 {} + && find /dest -type f -exec chmod 644 {} +' \
      || die "failed to restore $src_name volume"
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
