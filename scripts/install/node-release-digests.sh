#!/usr/bin/env bash
# Fetch and authenticate the release image digest evidence for one release
# tag, for scripts/install-node.sh.
#
#   bash scripts/install/node-release-digests.sh <release-tag> <output-file>
#
# Reuses the all-in-one installer's evidence path unchanged: the signed
# image-digests.txt release asset is downloaded under the same byte caps,
# verified with the pinned cosign against the release-images.yml@refs/heads/main
# identity, and validated as complete before it is written to <output-file>.
# Any failure exits non-zero and leaves <output-file> untouched, so the caller
# never starts containers from unauthenticated image references.
#
# A node install runs from an arbitrary checkout (the cell compose only
# provides service structure), so the evidence is not bound to the checkout
# commit; the image digests are what the node consumes from it.
#
# Honours the same operator knobs as install.sh: OPENFLARE_COSIGN_BIN,
# OPENFLARE_COSIGN_URL, OPENFLARE_COSIGN_SHA256, OPENFLARE_SIGSTORE_TRUSTED_ROOT
# and the emergency OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1 hatch (signature
# check skipped with a loud warning; the digests are still pinned).

set -Eeuo pipefail
IFS=$'\n\t'
umask 077
export LC_ALL=C

if (($# != 2)); then
  printf 'usage: %s <release-tag> <output-file>\n' "$0" >&2
  exit 64
fi

NODE_DIGESTS_TAG=$1
NODE_DIGESTS_OUT=$2

if [[ ! $NODE_DIGESTS_TAG =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-rc\.(0|[1-9][0-9]*))?$ ]]; then
  printf 'error[E_IMAGE_DIGEST]: %s is not a release tag; node installs only run signed release images\n' \
    "$NODE_DIGESTS_TAG" >&2
  exit 65
fi

NODE_DIGESTS_LIB_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd -P)/lib"
# shellcheck source=lib/core.sh
. "$NODE_DIGESTS_LIB_DIR/core.sh"
# shellcheck source=lib/sigstore.sh
. "$NODE_DIGESTS_LIB_DIR/sigstore.sh"
# shellcheck source=lib/compose.sh
. "$NODE_DIGESTS_LIB_DIR/compose.sh"

installer_init_core

# Consumed by the sourced evidence functions.
# shellcheck disable=SC2034
OPENFLARE_VERSION=$NODE_DIGESTS_TAG
# shellcheck disable=SC2034
INSTALLER_CURL_CA_ARGS=()

compose_fetch_release_image_digests_or_die --skip-commit-binding

# The signature covers the file content, not the URL it was served from:
# the tag header inside the signed evidence is what binds it to this release.
NODE_DIGESTS_FILE="$INSTALLER_TMPDIR/release-image-digests.txt"
NODE_DIGESTS_HEADER_TAGS=$(sed -n 's/^#[[:space:]]*tag:[[:space:]]*\([^[:space:]]*\)[[:space:]]*$/\1/p' "$NODE_DIGESTS_FILE" | sort -u)
if [[ $NODE_DIGESTS_HEADER_TAGS != "$NODE_DIGESTS_TAG" ]]; then
  die_unavailable 'E_IMAGE_DIGEST' \
    "release image digest evidence served for $NODE_DIGESTS_TAG names a different release (${NODE_DIGESTS_HEADER_TAGS:-no tag header}); refusing to pin node images from it"
fi

NODE_DIGESTS_TMP_OUT="${NODE_DIGESTS_OUT}.tmp.$$"
cp -- "$NODE_DIGESTS_FILE" "$NODE_DIGESTS_TMP_OUT" || \
  die_unavailable 'E_CONFIG_WRITE' "unable to write verified release image digest evidence: $NODE_DIGESTS_OUT"
mv -f -- "$NODE_DIGESTS_TMP_OUT" "$NODE_DIGESTS_OUT" || {
  rm -f -- "$NODE_DIGESTS_TMP_OUT" 2>/dev/null || true
  die_unavailable 'E_CONFIG_WRITE' "unable to write verified release image digest evidence: $NODE_DIGESTS_OUT"
}
log_info "release image digest evidence verified for $NODE_DIGESTS_TAG"
