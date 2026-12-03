#!/bin/sh
# Build and prove the artifact-capable `of` binary from one exact upstream
# commit. This script runs only inside the Docker build stage. There is no release-asset
# fallback: if the pinned commit is not fetchable or the
# resulting binary cannot exercise the artifact contract, the image build fails.
set -eu

if [ -z "${OPENFLARE_CLI_COMMIT:-}" ]; then
  echo 'FATAL: OPENFLARE_CLI_COMMIT is required' >&2
  exit 2
fi
if ! printf '%s' "$OPENFLARE_CLI_COMMIT" | grep -Eq '^[0-9a-f]{40}$'; then
  echo 'FATAL: OPENFLARE_CLI_COMMIT must be a lowercase 40-character commit SHA' >&2
  exit 2
fi
if [ "${OPENFLARE_CLI_REPOSITORY:-}" != 'https://github.com/becoolme/openflare.git' ]; then
  echo 'FATAL: OPENFLARE_CLI_REPOSITORY must be exactly https://github.com/becoolme/openflare.git' >&2
  exit 2
fi
command -v git >/dev/null 2>&1 || { echo 'FATAL: git is required in the CLI build image' >&2; exit 2; }
command -v cargo >/dev/null 2>&1 || { echo 'FATAL: cargo is required in the CLI build image' >&2; exit 2; }

rm -rf /src/openflare-cli
mkdir -p /src/openflare-cli
cd /src/openflare-cli
git init -q
git remote add origin "$OPENFLARE_CLI_REPOSITORY"
git fetch --depth=1 origin "$OPENFLARE_CLI_COMMIT"
git checkout -q FETCH_HEAD
actual=$(git rev-parse HEAD)
if [ "$actual" != "$OPENFLARE_CLI_COMMIT" ]; then
  echo "FATAL: fetched CLI revision $actual does not match pin $OPENFLARE_CLI_COMMIT" >&2
  exit 1
fi

# Keep the bundler in its own workspace exactly like the upstream release
# workflow, then embed it so the shipped `of` remains one self-contained binary.
cargo build --release --locked --manifest-path of-bundler/Cargo.toml
OF_EMBED_BUNDLER="$PWD/of-bundler/target/release/of-bundler" \
  cargo build --release --locked -p vrt-local --bin of
install -D -m 0755 target/release/of /out/of
# Co-install the bundler next to `of` in the runtime image: the hardened
# build container mounts /tmp noexec, so the embedded-extract-and-spawn
# path can never execute there. OF_BUNDLER (set in the image) resolves
# the helper before the embedded fallback is even consulted.
install -D -m 0755 of-bundler/target/release/of-bundler /out/of-bundler

# Contract proof, not merely presence of an executable: build a minimal worker
# into an openflare artifact and require the trusted verifier's JSON summary.
rm -rf /tmp/of-contract-smoke /out/contract-smoke
mkdir -p /tmp/of-contract-smoke/worker /out/contract-smoke/artifact
cat > /tmp/of-contract-smoke/worker/vrt.toml <<'EOF'
name = "of-contract-smoke"
mainModule = "index.js"
compatibilityDate = "2026-01-01"
EOF
cat > /tmp/of-contract-smoke/worker/index.js <<'EOF'
export default { fetch() { return new Response("ok") } }
EOF
/out/of build \
  --format openflare-artifact \
  --output /out/contract-smoke/artifact \
  /tmp/of-contract-smoke/worker \
  > /tmp/of-contract-smoke/build.json
/out/of artifact verify --json -- /out/contract-smoke/artifact \
  > /tmp/of-contract-smoke/verify.json \
  2> /tmp/of-contract-smoke/verify.stderr
if [ -s /tmp/of-contract-smoke/verify.stderr ]; then
  echo 'FATAL: of artifact verify wrote to stderr during the contract smoke test' >&2
  exit 1
fi
grep -q '"format"[[:space:]]*:[[:space:]]*"openflare-artifact"' /tmp/of-contract-smoke/verify.json
grep -q '"artifactDigest"[[:space:]]*:[[:space:]]*"[0-9a-f]\{64\}"' /tmp/of-contract-smoke/verify.json
printf '%s\n' "$OPENFLARE_CLI_COMMIT" > /out/OPENFLARE_CLI_COMMIT
sha256sum /out/of | awk '{print $1}' > /out/of.sha256
printf 'artifact-capable of built and verified at %s (sha256 %s)\n' \
  "$OPENFLARE_CLI_COMMIT" "$(cat /out/of.sha256)"
