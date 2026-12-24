#!/bin/sh
# OpenFlare one-line bootstrap.
#
#   curl -fsSL https://github.com/becoolme/openflare-control/releases/latest/download/install | sudo -E sh
#
# Run it with sudo -E: the script needs root to install ofctl and ofctl install
# requires root, and -E preserves exported variables. OPENFLARE_OFCTL_INSTALL_DIR
# selects the destination directory (default /usr/local/bin).
#
# Trust-on-first-use (TOFU): the one-liner above executes this script over
# TLS to GitHub before any signature check can run - the verification logic
# below is part of the payload it executes, and `latest` moves as new
# releases publish. The verified alternative pins a release tag, downloads
# this script with its sha256 and sigstore assets, verifies both before
# execution (sha256sum -c for transport integrity; cosign verify-blob with
# the exact release-workflow identity for authenticity, using a cosign
# obtained independently of this script), and only then runs it:
#
#   tag=vX.Y.Z
#   base="https://github.com/becoolme/openflare-control/releases/download/$tag"
#   curl -fsSLO "$base/install" "$base/install.sha256" "$base/install.sigstore.json"
#   sha256sum -c install.sha256
#   cosign verify-blob --bundle install.sigstore.json \
#     --certificate-identity https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main \
#     --certificate-oidc-issuer https://token.actions.githubusercontent.com \
#     install
#   OPENFLARE_VERSION=$tag sudo -E sh install
#
# Once running, this script resolves a release tag, downloads the
# self-contained `ofctl` asset for that tag, verifies its published sha256
# and its sigstore bundle, installs it to /usr/local/bin/ofctl and runs
# `ofctl install`. The sha256 is a transport/TOFU integrity check only; the
# sigstore bundle is verified with a cosign binary whose sha256 must match
# the pin embedded below (the binary never executes before the pin
# comparison passes), requiring the exact release-workflow certificate
# identity for the tag being installed. Every failure is fatal before
# anything is installed or executed. The only escape is the explicit
# OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1 hatch (for air-gap/mirror
# operators), which keeps the sha256 check and warns loudly.
#
# Environment:
#   OPENFLARE_VERSION        exact stable tag to install (default: latest)
#   OPENFLARE_RELEASE_REPO   owner/repo release source. Only the canonical
#                            becoolme/openflare-control is accepted by
#                            default; any other value is refused unless
#                            mirror mode is set explicitly.
#   OPENFLARE_ALLOW_MIRROR_RELEASE_REPO=1
#                            explicit mirror mode: accept a non-canonical
#                            OPENFLARE_RELEASE_REPO and derive the sigstore
#                            certificate identity from it, so the mirror's
#                            own release workflow becomes the trusted
#                            signer. Never inherit this from a leaked
#                            CI/sudo environment.
#   OPENFLARE_RELEASE_BASE_URL
#                            release download base, default
#                            https://github.com/becoolme/openflare-control/releases/download
#   OPENFLARE_OFCTL_INSTALL_DIR
#                            destination directory, default /usr/local/bin
#   OPENFLARE_COSIGN_BIN     pre-staged cosign verifier binary (still
#                            sha256-pin-verified before execution);
#                            mutually exclusive with OPENFLARE_COSIGN_URL
#   OPENFLARE_COSIGN_URL     cosign download mirror URL (pin-verified);
#                            mutually exclusive with OPENFLARE_COSIGN_BIN
#   OPENFLARE_COSIGN_SHA256  expected sha256 (64 lowercase hex characters)
#                            for the cosign binary above; only valid
#                            together with OPENFLARE_COSIGN_URL or
#                            OPENFLARE_COSIGN_BIN, never standalone
#   OPENFLARE_SIGSTORE_TRUSTED_ROOT
#                            sigstore trusted-root JSON for offline bundle
#                            verification
#   OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1
#                            skip sigstore verification (sha256 only)
#   OPENFLARE_BOOTSTRAP_DRY_RUN=1
#                            print the resolved tag and URLs, change nothing
set -eu
export LC_ALL=C

CANONICAL_REPO_SLUG='becoolme/openflare-control'
REPO_SLUG=${OPENFLARE_RELEASE_REPO:-$CANONICAL_REPO_SLUG}
RELEASE_BASE=${OPENFLARE_RELEASE_BASE_URL:-https://github.com/${REPO_SLUG}/releases/download}
INSTALL_DIR=${OPENFLARE_OFCTL_INSTALL_DIR:-/usr/local/bin}
TAG=${OPENFLARE_VERSION:-}
DRY_RUN=${OPENFLARE_BOOTSTRAP_DRY_RUN:-0}
TMP=''
STAGED=''

die() {
  printf 'ofctl-bootstrap: error: %s\n' "$*" >&2
  exit 1
}

info() {
  printf 'ofctl-bootstrap: %s\n' "$*" >&2
}

cleanup() {
  [ -z "$STAGED" ] || rm -f -- "$STAGED" 2>/dev/null || true
  [ -z "$TMP" ] || rm -rf -- "$TMP"
}

trap cleanup EXIT HUP INT TERM

# Trust-root environment invariants, mirroring the installer's
# validate_sigstore_inputs_or_die (scripts/install/lib/validation.sh) and
# the updater's sigstoreConfigFromEnv. This script is usually piped from
# curl into sh and inherits whatever CI/sudo wrapper environment ran it, so
# a leaked variable must not be able to silently substitute the trusted
# signer or the verifier while every check still passes. Validation runs
# before any download, dry-run output, or signature verification - and
# regardless of the unsigned-assets hatch, exactly as in the installer.
validate_bootstrap_trust_env_or_die() {
  case ${OPENFLARE_ALLOW_MIRROR_RELEASE_REPO:-0} in
    0|1) ;;
    *) die 'OPENFLARE_ALLOW_MIRROR_RELEASE_REPO must be 0 or 1' ;;
  esac
  # The shape checks below are whole-string: reject whitespace first so a
  # value whose first line happens to match (an embedded newline) cannot
  # pass a line-anchored grep while smuggling a second line through.
  case $REPO_SLUG in
    *[[:space:]]*) die 'refusing a malformed OPENFLARE_RELEASE_REPO containing whitespace' ;;
    *..*) die "refusing a malformed OPENFLARE_RELEASE_REPO: $REPO_SLUG" ;;
  esac
  printf '%s' "$REPO_SLUG" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$' || \
    die "refusing a malformed OPENFLARE_RELEASE_REPO: $REPO_SLUG (expected owner/repo)"
  if [ "$REPO_SLUG" != "$CANONICAL_REPO_SLUG" ] && [ "${OPENFLARE_ALLOW_MIRROR_RELEASE_REPO:-0}" != '1' ]; then
    die "refusing OPENFLARE_RELEASE_REPO=$REPO_SLUG: the sigstore certificate identity is pinned to $CANONICAL_REPO_SLUG, and a non-canonical repository would re-trust its own release signer instead. If this is a deliberate mirror, set OPENFLARE_ALLOW_MIRROR_RELEASE_REPO=1 explicitly; otherwise unset OPENFLARE_RELEASE_REPO"
  fi
  if [ -n "${OPENFLARE_COSIGN_URL:-}" ] && [ -n "${OPENFLARE_COSIGN_BIN:-}" ]; then
    die 'OPENFLARE_COSIGN_URL and OPENFLARE_COSIGN_BIN are mutually exclusive'
  fi
  if [ -n "${OPENFLARE_COSIGN_SHA256:-}" ]; then
    case ${OPENFLARE_COSIGN_SHA256} in
      *[[:space:]]*) die 'OPENFLARE_COSIGN_SHA256 must be 64 lowercase hex characters' ;;
    esac
    printf '%s' "${OPENFLARE_COSIGN_SHA256}" | grep -Eq '^[0-9a-f]{64}$' || \
      die 'OPENFLARE_COSIGN_SHA256 must be 64 lowercase hex characters'
    if [ -z "${OPENFLARE_COSIGN_URL:-}" ] && [ -z "${OPENFLARE_COSIGN_BIN:-}" ]; then
      die 'OPENFLARE_COSIGN_SHA256 only makes sense together with OPENFLARE_COSIGN_URL or OPENFLARE_COSIGN_BIN'
    fi
  fi
}

validate_bootstrap_trust_env_or_die

# Only https, a local file source for offline fixtures, and loopback http with
# an explicit numeric port are accepted. The loopback exception is anchored to
# the whole authority so `http://127.0.0.1.example` cannot use it, and no URL
# may embed userinfo.
validate_release_base_or_die() {
  base=$1
  case $base in
    *@*) die "refusing a release base URL that embeds userinfo: $base" ;;
    *[[:space:]]*) die "refusing a release base URL containing whitespace: $base" ;;
  esac
  case $base in
    https://*)
      printf '%s' "$base" | grep -Eq '^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[^[:space:]@]*)?$' || \
        die "refusing a malformed release base URL: $base"
      ;;
    file://*)
      printf '%s' "$base" | grep -Eq '^file://[^[:space:]@]+$' || \
        die "refusing a malformed release base URL: $base"
      ;;
    http://*)
      printf '%s' "$base" | grep -Eq '^http://(127\.0\.0\.1|localhost):[0-9]+/' || \
        die "refusing an insecure release base URL: $base (only http://127.0.0.1:<port>/ and http://localhost:<port>/ are allowed)"
      port=${base#http://}
      port=${port#*:}
      port=${port%%/*}
      case $port in
        ''|*[!0-9]*) die "refusing a malformed loopback port in release base URL: $base" ;;
      esac
      if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
        die "refusing a loopback port outside 1-65535 in release base URL: $base"
      fi
      ;;
    *)
      die "refusing an insecure release base URL: $base"
      ;;
  esac
}

validate_release_base_or_die "$RELEASE_BASE"

# curl and wget are pinned to the scheme the base URL itself uses; a redirect
# can never move an https download to plain http (or a loopback exception to
# another host).
# Per-asset download ceilings and transfer timeouts: every asset is verified
# only after the transfer completes, so an unbounded stream can fill the
# bootstrap tempdir before sha256/sigstore ever rejects it. The body therefore
# streams through a byte-capped sink that accepts at most max_bytes + 1 bytes
# and then closes the pipe, cutting the downloader off while the transfer is
# still in flight. curl's --max-filesize remains only as cheap early evidence
# for responses honest enough to declare a length; it does not apply to
# chunked bodies. --max-time bounds the transfer duration for curl. wget has
# no total-transfer deadline, so its idle timeout and the same streaming byte
# cap are the available transfer bounds.
FETCH_LATEST_MAX_BYTES=1048576
FETCH_SHA256_MAX_BYTES=65536
FETCH_BUNDLE_MAX_BYTES=1048576
FETCH_OFCTL_MAX_BYTES=268435456
FETCH_COSIGN_MAX_BYTES=536870912

fetch() {
  url=$1
  out=$2
  max_bytes=$3
  max_time=$4
  case $url in
    https://*) proto='=https'; redir='=https'; wget_flags='--https-only' ;;
    http://*) proto='=http'; redir='=http'; wget_flags='' ;;
    file://*) proto='=file'; redir='=file'; wget_flags='' ;;
    *) die "refusing to fetch a non-https release asset: $url" ;;
  esac
  status_file="$out.downloader-status"
  capped_bytes=$((max_bytes + 1))
  sink_rc=0
  rm -f -- "$status_file"
  if command -v curl >/dev/null 2>&1; then
    # POSIX sh reports only the sink's status for a pipeline, so curl records
    # its own status in a side file. The byte-capped sink closes its input as
    # soon as it has max_bytes + 1 bytes; an oversized stream therefore stops
    # at the cap instead of being written until completion.
    # shellcheck disable=SC2086
    (
      curl -fsSL --proto "$proto" --proto-redir "$redir" --retry 3 --retry-delay 1 \
        --max-time "$max_time" --max-filesize "$max_bytes" -o - "$url" ||
        printf '%s' "$?" >"$status_file"
    ) | head -c "$capped_bytes" >"$out" || sink_rc=$?
  elif command -v wget >/dev/null 2>&1; then
    # wget has neither a response-size cap nor a total-transfer deadline, so
    # the same byte-capped pipe is the enforcement point here as well.
    # shellcheck disable=SC2086
    (
      wget -q $wget_flags --timeout="$max_time" -O - "$url" ||
        printf '%s' "$?" >"$status_file"
    ) | head -c "$capped_bytes" >"$out" || sink_rc=$?
  else
    die 'curl or wget is required'
  fi
  downloader_rc=0
  if [ -s "$status_file" ]; then
    downloader_rc=$(cat "$status_file" 2>/dev/null || printf '1')
  fi
  rm -f -- "$status_file"
  size=$(stat -c %s "$out" 2>/dev/null || stat -f %z "$out" 2>/dev/null || echo 0)
  if [ "$size" -gt "$max_bytes" ]; then
    rm -f -- "$out"
    printf 'ofctl-bootstrap: error: download of %s exceeded the %s-byte asset bound; refusing to use it\n' "$url" "$max_bytes" >&2
    return 1
  fi
  if [ "$downloader_rc" -ne 0 ] || [ "$sink_rc" -ne 0 ]; then
    return 1
  fi
}

resolve_latest_tag() {
  body=$1
  # The GitHub releases API returns one JSON object; avoid a jq dependency.
  printf '%s' "$body" | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1
}

is_stable_tag() {
  printf '%s' "$1" | grep -Eq '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
}

sha256_of() {
  file=$1
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    die 'sha256sum or shasum is required to verify the ofctl download'
  fi
}

# Parse the published checksum file instead of handing it to `sha256sum -c`:
# the listed filename is attacker-controlled, and `-c` would happily verify a
# different file it names. Accept exactly one line holding a 64-hex digest,
# optionally followed by `ofctl` in sha256sum's text or binary form. Anything
# else is malformed and fails closed.
expected_sha256_or_die() {
  sha_file=$1
  [ -f "$sha_file" ] || die "checksum file is missing: $sha_file"
  line=$(sed -n '1p' "$sha_file" | tr -d '\r')
  extra=$(sed -n '2,$p' "$sha_file" | tr -d '[:space:]\r')
  [ -z "$extra" ] || die 'checksum file has more than one entry; refusing to guess which one applies'
  line=$(printf '%s' "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
  [ -n "$line" ] || die 'checksum file is empty'
  hash=${line%%[[:space:]]*}
  rest=${line#"$hash"}
  rest=$(printf '%s' "$rest" | sed 's/^[[:space:]]*//')
  name=${rest#\*}
  printf '%s' "$hash" | grep -Eq '^[0-9ABCDEFabcdef]{64}$' || \
    die 'checksum file is malformed: expected a 64-character sha256 digest'
  case $name in
    ''|ofctl) ;;
    *) die "checksum file names '$name', not the ofctl asset; refusing to verify a different file" ;;
  esac
  printf '%s' "$hash" | tr 'ABCDEF' 'abcdef'
}

if [ -z "$TAG" ]; then
  TMP=$(mktemp -d "${TMPDIR:-/tmp}/openflare-bootstrap.XXXXXX") || die 'unable to create a temporary directory'
  chmod 700 "$TMP"
  fetch "https://api.github.com/repos/${REPO_SLUG}/releases/latest" "$TMP/latest.json" "$FETCH_LATEST_MAX_BYTES" 30 || \
    die 'unable to resolve the latest release; set OPENFLARE_VERSION to pin one'
  TAG=$(resolve_latest_tag "$(cat "$TMP/latest.json")")
fi

[ -n "$TAG" ] || die 'could not resolve a release tag; set OPENFLARE_VERSION'
is_stable_tag "$TAG" || die "not a strict stable release tag: $TAG"

ASSET_URL="${RELEASE_BASE}/${TAG}/ofctl"
SHA_URL="${ASSET_URL}.sha256"

if [ "$DRY_RUN" = 1 ]; then
  info "dry-run: release $TAG"
  info "dry-run: would download $ASSET_URL"
  info "dry-run: would verify $SHA_URL"
  info "dry-run: would download ${ASSET_URL}.sigstore.json and verify it with the pinned cosign verifier (identity https://github.com/${REPO_SLUG}/.github/workflows/release-images.yml@refs/heads/main)"
  info "dry-run: would install $INSTALL_DIR/ofctl and run: ofctl install"
  exit 0
fi

if [ -z "$TMP" ]; then
  TMP=$(mktemp -d "${TMPDIR:-/tmp}/openflare-bootstrap.XXXXXX") || die 'unable to create a temporary directory'
  chmod 700 "$TMP"
fi

info "release $TAG"
fetch "$ASSET_URL" "$TMP/ofctl" "$FETCH_OFCTL_MAX_BYTES" 600 || die "unable to download $ASSET_URL"
fetch "$SHA_URL" "$TMP/ofctl.sha256" "$FETCH_SHA256_MAX_BYTES" 30 || die "unable to download $SHA_URL"

expected=$(expected_sha256_or_die "$TMP/ofctl.sha256")
actual=$(sha256_of "$TMP/ofctl") || die 'unable to hash the ofctl download'
[ "$actual" = "$expected" ] || \
  die 'ofctl sha256 verification failed; refusing to execute the download'

# --- sigstore verification of the ofctl asset ------------------------------
# The cosign pin is byte-identical to scripts/release/cosign-pin.env,
# scripts/install/lib/sigstore.sh and apps/updater/lib/sigstorePin.mjs -
# scripts/test/sigstore-verification.test.mjs fails on drift.
COSIGN_VERSION='v3.1.6'
COSIGN_LINUX_AMD64_SHA256='318a99ade4156a0c4113aa983b46c0a0830fa7896a096c63121ee47b610a94c6'
COSIGN_LINUX_ARM64_SHA256='bbb2ebc765f483cf9fac42da8763dddc2b55b350ee12ea0c44a520a6d6d52334'
SIGSTORE_ISSUER='https://token.actions.githubusercontent.com'
# REPO_SLUG is the canonical slug here unless mirror mode was validated
# above (validate_bootstrap_trust_env_or_die), so the trusted signer can
# never silently follow a leaked OPENFLARE_RELEASE_REPO.
SIGSTORE_IDENTITY="https://github.com/${REPO_SLUG}/.github/workflows/release-images.yml@refs/heads/main"

cosign_arch_or_die() {
  case $(uname -m 2>/dev/null || printf unknown) in
    x86_64|amd64) printf 'amd64' ;;
    aarch64|arm64) printf 'arm64' ;;
    *) die "unsupported cosign host architecture: $(uname -m 2>/dev/null || printf unknown)" ;;
  esac
}

verify_ofctl_signature() {
  if [ "${OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS:-0}" = '1' ]; then
    info 'warning: OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1 - sigstore verification of ofctl is DISABLED; the download is authenticated by its sha256 transport check only. Never set this on a stock installation'
    return 0
  fi

  bundle_url="${ASSET_URL}.sigstore.json"
  bundle_file="$TMP/ofctl.sigstore.json"
  fetch "$bundle_url" "$bundle_file" "$FETCH_BUNDLE_MAX_BYTES" 60 || \
    die "unable to download the ofctl sigstore bundle ($bundle_url); refusing to execute unverifiable code. Releases predate signature evidence or mirrors that do not carry the bundle need the explicit OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1 hatch (see docs/image-pinning.md)"

  expected_cosign_sha=${OPENFLARE_COSIGN_SHA256:-}
  if [ -z "$expected_cosign_sha" ]; then
    case $(cosign_arch_or_die) in
      amd64) expected_cosign_sha=$COSIGN_LINUX_AMD64_SHA256 ;;
      arm64) expected_cosign_sha=$COSIGN_LINUX_ARM64_SHA256 ;;
    esac
  fi
  cosign_bin="$TMP/cosign"
  if [ -n "${OPENFLARE_COSIGN_BIN:-}" ]; then
    [ -f "$OPENFLARE_COSIGN_BIN" ] && [ ! -L "$OPENFLARE_COSIGN_BIN" ] || \
      die "OPENFLARE_COSIGN_BIN is not a regular file: $OPENFLARE_COSIGN_BIN"
    cp -- "$OPENFLARE_COSIGN_BIN" "$cosign_bin" || \
      die "unable to copy OPENFLARE_COSIGN_BIN into the bootstrap workspace: $OPENFLARE_COSIGN_BIN"
    cosign_source="pre-staged binary $OPENFLARE_COSIGN_BIN"
  else
    cosign_url=${OPENFLARE_COSIGN_URL:-https://github.com/sigstore/cosign/releases/download/${COSIGN_VERSION}/cosign-linux-$(cosign_arch_or_die)}
    fetch "$cosign_url" "$cosign_bin" "$FETCH_COSIGN_MAX_BYTES" 600 || \
      die "unable to download the pinned cosign verifier ($cosign_url); the ofctl signature cannot be verified without it, so the bootstrap fails closed. Air-gap operators: pre-stage the exact pinned binary and set OPENFLARE_COSIGN_BIN, or mirror it and set OPENFLARE_COSIGN_URL - see docs/image-pinning.md"
    cosign_source="download $cosign_url"
  fi

  actual_cosign_sha=$(sha256_of "$cosign_bin") || die 'unable to hash the cosign verifier'
  if [ "$actual_cosign_sha" != "$expected_cosign_sha" ]; then
    rm -f -- "$cosign_bin" 2>/dev/null || true
    die "cosign verifier sha256 mismatch: $cosign_source produced sha256:$actual_cosign_sha but the pin requires sha256:$expected_cosign_sha; refusing to execute an unauthenticated verifier"
  fi
  chmod 0755 "$cosign_bin" || die "unable to mark the cosign verifier executable: $cosign_bin"
  "$cosign_bin" version >/dev/null 2>&1 || \
    die "the pin-verified cosign binary does not execute on this host; refusing to verify the ofctl signature with it"

  if [ -n "${OPENFLARE_SIGSTORE_TRUSTED_ROOT:-}" ]; then
    "$cosign_bin" verify-blob --bundle "$bundle_file" \
      --certificate-identity "$SIGSTORE_IDENTITY" \
      --certificate-oidc-issuer "$SIGSTORE_ISSUER" \
      --trusted-root "$OPENFLARE_SIGSTORE_TRUSTED_ROOT" "$TMP/ofctl" || \
      die "ofctl sigstore verification failed: the bundle does not verify for identity $SIGSTORE_IDENTITY; refusing to execute the download"
  else
    "$cosign_bin" verify-blob --bundle "$bundle_file" \
      --certificate-identity "$SIGSTORE_IDENTITY" \
      --certificate-oidc-issuer "$SIGSTORE_ISSUER" "$TMP/ofctl" || \
      die "ofctl sigstore verification failed: the bundle does not verify for identity $SIGSTORE_IDENTITY; refusing to execute the download"
  fi
  info "verified ofctl sigstore bundle for $TAG (signer: release-images.yml@refs/heads/main)"
}

verify_ofctl_signature

if [ ! -d "$INSTALL_DIR" ]; then
  mkdir -p "$INSTALL_DIR" 2>/dev/null || \
    die "cannot create $INSTALL_DIR; rerun as root or set OPENFLARE_OFCTL_INSTALL_DIR"
fi
if [ ! -w "$INSTALL_DIR" ] && [ "$(id -u)" -ne 0 ]; then
  die "$INSTALL_DIR is not writable; rerun as root or set OPENFLARE_OFCTL_INSTALL_DIR"
fi

DEST="$INSTALL_DIR/ofctl"
STAGED="$DEST.new.$$"
if command -v install >/dev/null 2>&1; then
  install -m 0755 "$TMP/ofctl" "$STAGED" || die "unable to install $DEST"
else
  cp "$TMP/ofctl" "$STAGED" || die "unable to install $DEST"
  chmod 0755 "$STAGED" || die "unable to chmod $DEST"
fi
mv -f -- "$STAGED" "$DEST" || die "unable to install $DEST"
STAGED=''
info "installed $DEST ($TAG)"

# The updater replaces exactly this file after a verified upgrade. The
# installer persists the path into the deployment env so a custom install
# directory keeps working across upgrades.
OPENFLARE_OFCTL_PATH="$DEST"
export OPENFLARE_OFCTL_PATH

export OPENFLARE_VERSION="$TAG"
status=0
"$DEST" install "$@" || status=$?
exit "$status"
