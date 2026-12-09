#!/bin/sh
# OpenFlare one-line bootstrap.
#
#   curl -fsSL <stable-url>/install | sh
#
# Resolve a release tag, download the self-contained `ofctl` asset for that
# tag, verify its published sha256, install it to /usr/local/bin/ofctl and run
# `ofctl install`. The sha256 is a transport/TOFU integrity check, not a
# supply-chain signature; verify `ofctl` with an independently installed
# verifier first if you need signature trust.
#
# Environment:
#   OPENFLARE_VERSION        exact stable tag to install (default: latest)
#   OPENFLARE_RELEASE_BASE_URL
#                            release download base, default
#                            https://github.com/becoolme/openflare-control/releases/download
#   OPENFLARE_OFCTL_INSTALL_DIR
#                            destination directory, default /usr/local/bin
#   OPENFLARE_BOOTSTRAP_DRY_RUN=1
#                            print the resolved tag and URLs, change nothing
set -eu
export LC_ALL=C

REPO_SLUG=${OPENFLARE_RELEASE_REPO:-becoolme/openflare-control}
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
fetch() {
  url=$1
  out=$2
  case $url in
    https://*) proto='=https'; redir='=https'; wget_flags='--https-only' ;;
    http://*) proto='=http'; redir='=http'; wget_flags='' ;;
    file://*) proto='=file'; redir='=file'; wget_flags='' ;;
    *) die "refusing to fetch a non-https release asset: $url" ;;
  esac
  if command -v curl >/dev/null 2>&1; then
    # shellcheck disable=SC2086
    curl -fsSL --proto "$proto" --proto-redir "$redir" --retry 3 --retry-delay 1 -o "$out" "$url"
  elif command -v wget >/dev/null 2>&1; then
    # shellcheck disable=SC2086
    wget -q $wget_flags -O "$out" "$url"
  else
    die 'curl or wget is required'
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
  fetch "https://api.github.com/repos/${REPO_SLUG}/releases/latest" "$TMP/latest.json" || \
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
  info "dry-run: would install $INSTALL_DIR/ofctl and run: ofctl install"
  exit 0
fi

if [ -z "$TMP" ]; then
  TMP=$(mktemp -d "${TMPDIR:-/tmp}/openflare-bootstrap.XXXXXX") || die 'unable to create a temporary directory'
  chmod 700 "$TMP"
fi

info "release $TAG"
fetch "$ASSET_URL" "$TMP/ofctl" || die "unable to download $ASSET_URL"
fetch "$SHA_URL" "$TMP/ofctl.sha256" || die "unable to download $SHA_URL"

expected=$(expected_sha256_or_die "$TMP/ofctl.sha256")
actual=$(sha256_of "$TMP/ofctl") || die 'unable to hash the ofctl download'
[ "$actual" = "$expected" ] || \
  die 'ofctl sha256 verification failed; refusing to execute the download'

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
