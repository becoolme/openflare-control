#!/usr/bin/env bash
# Install the pinned cosign binary for release-workflow signing steps.
#
#   bash scripts/release/install-cosign.sh <target-path>
#
# Downloads cosign-linux-amd64 from the sigstore/cosign GitHub release and
# verifies it byte-for-byte against scripts/release/cosign-pin.env before the
# target path becomes executable. The pin — not the transport — is the
# authenticator, so a replaced or corrupted download fails closed instead of
# signing release evidence with an attacker-controlled binary. The workflow
# identity that later runs the binary is itself part of the verified release
# contract; this script exists so every workflow job installs exactly the same
# toolchain bits.
set -euo pipefail

target=${1:?usage: install-cosign.sh <target-path>}
pin_file=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd -P)/cosign-pin.env

version=''
expected=''
while IFS= read -r line || [[ -n $line ]]; do
  case $line in
    OPENFLARE_COSIGN_VERSION=*) version=${line#*=} ;;
    OPENFLARE_COSIGN_LINUX_AMD64_SHA256=*) expected=${line#*=} ;;
  esac
done <"$pin_file"
version=${version//\'/}
expected=${expected//\'/}
[[ $version =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
  echo "FATAL: cosign pin carries no strict version: $version" >&2
  exit 1
}
[[ $expected =~ ^[0-9a-f]{64}$ ]] || {
  echo "FATAL: cosign pin carries no sha256: $expected" >&2
  exit 1
}

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL --retry 3 --connect-timeout 10 --max-time 300 \
  -o "$tmp/cosign" \
  "https://github.com/sigstore/cosign/releases/download/${version}/cosign-linux-amd64"
actual=$(sha256sum "$tmp/cosign" | awk '{print $1}')
if [[ $actual != "$expected" ]]; then
  echo "FATAL: cosign download sha256 mismatch: got $actual, pin requires $expected" >&2
  exit 1
fi
chmod 0755 "$tmp/cosign"
mv "$tmp/cosign" "$target"
"$target" version 2>/dev/null | grep -i 'GitVersion' || "$target" version >&2
