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

REPO_SLUG=${OPENFLARE_RELEASE_REPO:-becoolme/openflare-control}
RELEASE_BASE=${OPENFLARE_RELEASE_BASE_URL:-https://github.com/${REPO_SLUG}/releases/download}
INSTALL_DIR=${OPENFLARE_OFCTL_INSTALL_DIR:-/usr/local/bin}
TAG=${OPENFLARE_VERSION:-}
DRY_RUN=${OPENFLARE_BOOTSTRAP_DRY_RUN:-0}
TMP=''

die() {
  printf 'ofctl-bootstrap: error: %s\n' "$*" >&2
  exit 1
}

info() {
  printf 'ofctl-bootstrap: %s\n' "$*" >&2
}

cleanup() {
  [ -z "$TMP" ] || rm -rf -- "$TMP"
}

trap cleanup EXIT HUP INT TERM

case $RELEASE_BASE in
  https://*|http://127.0.0.1:*|http://localhost:*|file://*)
    ;;
  *)
    die "refusing an insecure release base URL: $RELEASE_BASE"
    ;;
esac

fetch() {
  url=$1
  out=$2
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --proto '=https,http,file' --retry 3 --retry-delay 1 -o "$out" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$out" "$url"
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

if command -v sha256sum >/dev/null 2>&1; then
  (cd "$TMP" && sha256sum -c ofctl.sha256) >/dev/null 2>&1 || \
    die 'ofctl sha256 verification failed; refusing to execute the download'
elif command -v shasum >/dev/null 2>&1; then
  (cd "$TMP" && shasum -a 256 -c ofctl.sha256) >/dev/null 2>&1 || \
    die 'ofctl sha256 verification failed; refusing to execute the download'
else
  die 'sha256sum or shasum is required to verify the ofctl download'
fi

if [ ! -d "$INSTALL_DIR" ]; then
  mkdir -p "$INSTALL_DIR" 2>/dev/null || \
    die "cannot create $INSTALL_DIR; rerun as root or set OPENFLARE_OFCTL_INSTALL_DIR"
fi
if [ ! -w "$INSTALL_DIR" ] && [ "$(id -u)" -ne 0 ]; then
  die "$INSTALL_DIR is not writable; rerun as root or set OPENFLARE_OFCTL_INSTALL_DIR"
fi

DEST="$INSTALL_DIR/ofctl"
if command -v install >/dev/null 2>&1; then
  install -m 0755 "$TMP/ofctl" "$DEST" || die "unable to install $DEST"
else
  cp "$TMP/ofctl" "$DEST" || die "unable to install $DEST"
  chmod 0755 "$DEST" || die "unable to chmod $DEST"
fi
info "installed $DEST ($TAG)"

export OPENFLARE_VERSION="$TAG"
exec "$DEST" install "$@"
