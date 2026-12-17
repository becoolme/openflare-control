#!/usr/bin/env bash
# Builds (and optionally pushes) the five OF images (four cell images +
# the opt-in container-agent supervisor). Repo prefix is
# parameterized; push emits `IMAGE <ref>@sha256:<digest> CONFIG sha256:<id>`
# lines for release evidence and overlay use.
#
# Usage:
#   OF_REGISTRY=<registry> ./scripts/of-build-images.sh
#       [--push] [--push-by-digest] [--workerd-sha256 <hex>]
#       [--tag <tag>] [--allow-dirty]
#
# --push-by-digest pushes a single-platform image by digest only, without
# writing a tag. The release workflow uses it on native per-platform runners
# and assembles the multi-arch manifest list afterwards, so no single-platform
# build can overwrite the canonical tag.
#
# Requires: docker buildx, git, node; run from the repo root.
# WORKERD_SHA256 is mandatory when of-host is built with the `file`
# workerd source (default). Never builds with :latest.
#
# RV-R83 provenance rules (fail closed):
#   - the build context ($OPENFLARE_DIR, default ../openflare) must be a clean
#     git tree; --allow-dirty is the only override and forces a
#     `-dirty` tag suffix so such an image can never pass for a commit.
#   - no git HEAD and no explicit tag => refuse (no `dev` fallback).
#   - the pushed digest comes from this build's --metadata-file, never
#     from re-reading a mutable tag after the push.
#   - OF_PLATFORM must be linux/amd64 or linux/arm64; the Dockerfile
#     verifies the workerd ELF architecture against it.
#
# RV-R25 supply-chain pins (fail closed; ALLOW_UNPINNED=1 is the only
# override and is meant for local, never-pushed builds):
#   - OF_RUST_IMAGE / OF_DEBIAN_IMAGE (build-arg RUST_IMAGE /
#     DEBIAN_IMAGE) must be pinned `name@sha256:<64 hex>`.
#   - the Dockerfile frontend passed as BUILDKIT_SYNTAX is fixed to a pinned
#     `name@sha256:<64 hex>` reference for every bake target.
#   - WORKERD_SOURCE=image requires WORKERD_IMAGE pinned by digest.
#   - WORKERD_SOURCE=file: the caller-supplied --workerd-sha256 must equal
#     the in-repo per-arch `binarySha256` in deploy/docker/workerd.lock;
#     a missing lock entry is refused (a caller-supplied checksum alone
#     proves nothing).
set -euo pipefail

# H2: no default registry — this repo does not own one. Operators
# must pass OF_REGISTRY explicitly; a silent default would push to
# (or reference) a registry we do not control.
if [ -z "${OF_REGISTRY:-}" ]; then
  echo "ERROR: OF_REGISTRY is required (e.g. OF_REGISTRY=registry.example.com/openflare)." >&2
  exit 2
fi
REGISTRY="$OF_REGISTRY"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PUSH=0
PUSH_BY_DIGEST="${OF_PUSH_BY_DIGEST:-0}"
ALLOW_DIRTY=0
TAG="${OF_IMAGE_TAG:-}"
WORKERD_SHA256="${WORKERD_SHA256:-}"
CTX="${OPENFLARE_DIR:-../openflare}"

while [ $# -gt 0 ]; do
  case "$1" in
    --push) PUSH=1 ;;
    --push-by-digest) PUSH=1; PUSH_BY_DIGEST=1 ;;
    --tag) TAG="$2"; shift ;;
    --workerd-sha256) WORKERD_SHA256="$2"; shift ;;
    --registry) REGISTRY="$2"; shift ;;
    --allow-dirty) ALLOW_DIRTY=1 ;;
    *) echo "FATAL: unknown arg $1" >&2; exit 2 ;;
  esac
  shift
done

# Provenance: refuse an unverifiable or dirty source tree.
if ! HEAD_SHA="$(git -C "$REPO_ROOT" rev-parse --short=12 HEAD 2>/dev/null)"; then
  if [ -z "$TAG" ]; then
    echo "FATAL: cannot resolve git HEAD and no --tag/OF_IMAGE_TAG given (no 'dev' fallback)" >&2
    exit 2
  fi
  HEAD_SHA=""
fi
if ! DIRTY="$(git -C "$CTX" status --porcelain --untracked-files=all 2>/dev/null)"; then
  echo "FATAL: cannot determine git working-tree state of ${CTX}" >&2
  exit 2
fi
if ! SOURCE_SHA="$(git -C "$CTX" rev-parse HEAD 2>/dev/null)"; then
  echo "FATAL: cannot resolve git HEAD of ${CTX}" >&2
  exit 2
fi
if [ -n "${CONTRACT_REV:-}" ] && [ "$SOURCE_SHA" != "$CONTRACT_REV" ]; then
  echo "FATAL: ${CTX} HEAD ${SOURCE_SHA} does not match CONTRACT_REV ${CONTRACT_REV}" >&2
  exit 2
fi
DIRTY_SUFFIX=""
if [ -n "$DIRTY" ]; then
  if [ "$ALLOW_DIRTY" -ne 1 ]; then
    echo "FATAL: ${CTX} has uncommitted changes; commit them or pass --allow-dirty (adds -dirty tag suffix)" >&2
    exit 2
  fi
  DIRTY_SUFFIX="-dirty"
fi
if [ -z "$TAG" ]; then TAG="of-${HEAD_SHA}"; fi
case "$TAG" in *-dirty) ;; *) TAG="${TAG}${DIRTY_SUFFIX}" ;; esac

case "$TAG" in latest|*:*|"")
  echo "FATAL: tag must be a plain name, never latest" >&2; exit 2 ;;
esac
PLATFORM="${OF_PLATFORM:-linux/amd64}"
case "$PLATFORM" in linux/amd64|linux/arm64) ;; *)
  echo "FATAL: OF_PLATFORM must be linux/amd64 or linux/arm64 (got ${PLATFORM})" >&2; exit 2 ;;
esac
if [ "${WORKERD_SOURCE:-file}" = "file" ] && [ -z "$WORKERD_SHA256" ]; then
  echo "FATAL: --workerd-sha256 required (run scripts/of-fetch-workerd.mjs first)" >&2
  exit 2
fi

PIN_RE='^[^[:space:]@]+@sha256:[0-9a-f]{64}$'
# The runtime Dockerfiles live in the pinned openflare repository, outside
# this repository's syntax-directive inventory. Force the same digest-pinned
# frontend for the whole bake so those release builds never re-resolve
# docker/dockerfile:1 at build time.
DOCKERFILE_FRONTEND='docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183'
RUST_IMAGE_ARG="${OF_RUST_IMAGE:-}"
DEBIAN_IMAGE_ARG="${OF_DEBIAN_IMAGE:-}"
WORKERD_IMAGE_ARG="${WORKERD_IMAGE:-}"
ALLOW_UNPINNED="${ALLOW_UNPINNED:-0}"
require_pin() {
  local label="$1" value="$2"
  if printf '%s' "$value" | grep -Eq "$PIN_RE"; then return 0; fi
  if [ "$ALLOW_UNPINNED" = "1" ]; then
    echo "WARN: ${label} is not digest-pinned (ALLOW_UNPINNED=1); image is not reproducible" >&2
    return 0
  fi
  echo "FATAL: ${label} must be pinned as name@sha256:<64 hex> (got '${value}'); set ALLOW_UNPINNED=1 only for local builds" >&2
  exit 2
}
require_pin OF_DOCKERFILE_FRONTEND "$DOCKERFILE_FRONTEND"
require_pin OF_RUST_IMAGE "$RUST_IMAGE_ARG"
require_pin OF_DEBIAN_IMAGE "$DEBIAN_IMAGE_ARG"
if [ "${WORKERD_SOURCE:-file}" = "image" ]; then
  require_pin WORKERD_IMAGE "$WORKERD_IMAGE_ARG"
fi
if [ "${WORKERD_SOURCE:-file}" = "file" ]; then
  LOCK="${REPO_ROOT}/${CTX}/deploy/docker/workerd.lock"
  LOCK_ARCH="${PLATFORM#linux/}"
  [ "$LOCK_ARCH" = "amd64" ] && LOCK_ARCH="x64"
  LOCK_SHA="$(node -e '
    try {
      const l = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      process.stdout.write(String(l.artifacts?.["linux-" + process.argv[2]]?.binarySha256 ?? ""));
    } catch { process.stdout.write(""); }
  ' "$LOCK" "$LOCK_ARCH")"
  # RV-R199: the fetched binary's ELF e_machine must match OF_PLATFORM
  # (fetch with --arch linux-x64 <-> linux/amd64, linux-arm64 <-> linux/arm64).
  if ! node "${REPO_ROOT}/scripts/of-check-elf-arch.mjs" "${REPO_ROOT}/${CTX}/deploy/docker/workerd" "$PLATFORM"; then
    echo "FATAL: re-run scripts/of-fetch-workerd.mjs with the --arch matching ${PLATFORM}" >&2
    exit 2
  fi
  if printf '%s' "$LOCK_SHA" | grep -Eq '^[0-9a-f]{64}$'; then
    if [ "$WORKERD_SHA256" != "$LOCK_SHA" ]; then
      echo "FATAL: --workerd-sha256 does not match the in-repo pin for linux-${LOCK_ARCH} in workerd.lock" >&2
      exit 2
    fi
  elif [ "$ALLOW_UNPINNED" = "1" ]; then
    echo "WARN: workerd.lock has no binarySha256 for linux-${LOCK_ARCH}; trusting caller checksum (ALLOW_UNPINNED=1)" >&2
  else
    echo "FATAL: workerd.lock has no binarySha256 for linux-${LOCK_ARCH}; fill it from scripts/of-fetch-workerd.mjs output and commit" >&2
    exit 2
  fi
fi

META_DIR="$(mktemp -d)"
trap 'rm -rf "$META_DIR"' EXIT

# All four cell images build in a single bake invocation against the unified
# multi-target Dockerfile (deploy/docker/Dockerfile.cells in the runtime
# repo). Within one build graph, buildkit deduplicates the shared cargo-chef
# stages, so the rust workspace compiles exactly once per invocation instead
# of once per image; the dependency layer is additionally keyed by the
# workspace recipe alone, so source-only changes skip dependency compilation
# entirely on cache-warm builders.
node - "$CTX" "$REGISTRY" "$TAG" "$SOURCE_SHA" "$PLATFORM" "$PUSH" \
     "$RUST_IMAGE_ARG" "$DEBIAN_IMAGE_ARG" "$WORKERD_IMAGE_ARG" \
     "${WORKERD_SOURCE:-file}" "${WORKERD_SHA256:-unused}" \
     "${OF_CACHE_FROM:-}" "${OF_CACHE_TO:-}" "$PUSH_BY_DIGEST" \
     "$DOCKERFILE_FRONTEND" <<'BAKEEOF' > "${META_DIR}/bake.json"
// argv[1] is '-' for stdin scripts — real arguments start at index 2.
const [ctx, registry, tag, sha, platform, push, rust, debian, workerdImage, workerdSource, workerdSha, cacheFrom, cacheTo, pushByDigest, dockerfileFrontend] =
  process.argv.slice(2);
const labels = {
  'org.opencontainers.image.version': tag,
  'org.opencontainers.image.revision': sha,
  'org.opencontainers.image.source': 'https://github.com/becoolme/openflare',
  'openflare.contract_rev': sha,
};
const args = { BUILDKIT_SYNTAX: dockerfileFrontend };
if (rust) args.RUST_IMAGE = rust;
if (debian) args.DEBIAN_IMAGE = debian;
if (workerdImage) args.WORKERD_IMAGE = workerdImage;
const publish = (name) =>
  pushByDigest === '1'
    ? {
        output: [
          `type=image,name=${registry}/${name},push-by-digest=true,name-canonical=true,push=true`,
        ],
      }
    : { tags: [`${registry}/${name}:${tag}`] };
const targets = {};
for (const [name, stage] of [
  ['openflare-cell-controller', 'cell-controller'],
  ['openflare-provider', 'of-provider'],
  ['openflare-sql', 'of-sql'],
  ['openflare-host', 'of-host'],
]) {
  const t = {
    context: ctx,
    dockerfile: 'deploy/docker/Dockerfile.cells',
    target: stage,
    platforms: [platform],
    ...publish(name),
    labels,
    args: { ...args },
  };
  if (stage === 'of-host') {
    t.args.WORKERD_SOURCE = workerdSource;
    t.args.WORKERD_SHA256 = workerdSha;
  }
  if (cacheFrom) t['cache-from'] = [cacheFrom];
  // cache-to goes on exactly one target: all four share the same chef/planner/
  // builder chain, so a single export already carries every expensive layer.
  // Concurrent exports of four overlapping chains to one registry ref would
  // race, and the last writer's record can drop the others' runtime stages.
  if (cacheTo && name === 'openflare-cell-controller') t['cache-to'] = [cacheTo];
  targets[name] = t;
}
// Opt-in Containers (docker-compose.all-in-one.containers.yml): the
// per-tenant container supervisor. Only the runtime's of-local image ships
// it together with iptables + the cap_net_admin file capability it needs for
// host-firewall reconciliation; WORKERD_SOURCE=none keeps workerd out of an
// image that never runs it.
{
  const t = {
    context: ctx,
    dockerfile: 'deploy/docker/Dockerfile.of-local',
    target: 'runtime',
    platforms: [platform],
    ...publish('openflare-container-agent'),
    labels,
    args: { ...args, WORKERD_SOURCE: 'none' },
  };
  if (cacheFrom) t['cache-from'] = [cacheFrom];
  targets['openflare-container-agent'] = t;
}
process.stdout.write(JSON.stringify({ target: targets }, null, 2));
BAKEEOF
# Explicit target list: buildx bake (at least through v0.33) does not honor
# a JSON-declared default group, and omitting targets errors with
# "failed to find target default".
BAKE_TARGETS="openflare-cell-controller openflare-provider openflare-sql openflare-host openflare-container-agent"
# Attach BuildKit provenance and an SBOM attestation to every pushed image.
# The release workflow also writes standalone SPDX files from these images;
# this keeps the registry artifact self-describing for admission controllers
# and registry scanners that never see the GitHub release assets.
if [ "$PUSH" -eq 1 ] && [ "$PUSH_BY_DIGEST" -eq 1 ]; then
  # The image output descriptor already carries push=true and
  # push-by-digest=true; adding --push would request a second, tagged export.
  # shellcheck disable=SC2086
  docker buildx bake -f "${META_DIR}/bake.json" \
    --provenance=mode=max --sbom=true \
    --metadata-file "${META_DIR}/bake-meta.json" $BAKE_TARGETS
elif [ "$PUSH" -eq 1 ]; then
  # shellcheck disable=SC2086
  docker buildx bake -f "${META_DIR}/bake.json" --push \
    --provenance=mode=max --sbom=true \
    --metadata-file "${META_DIR}/bake-meta.json" $BAKE_TARGETS
else
  # shellcheck disable=SC2086
  docker buildx bake -f "${META_DIR}/bake.json" --load $BAKE_TARGETS
fi
if [ "$PUSH" -eq 1 ]; then
  for name in $BAKE_TARGETS; do
    digest="$(node -e '
      const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      const t = m[process.argv[2]] ?? {};
      process.stdout.write(String(t["containerimage.digest"] ?? ""));
    ' "${META_DIR}/bake-meta.json" "$name")"
    config_digest="$(node -e '
      const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      const t = m[process.argv[2]] ?? {};
      process.stdout.write(String(t["containerimage.config.digest"] ?? ""));
    ' "${META_DIR}/bake-meta.json" "$name")"
    if ! printf '%s' "$digest" | grep -Eq '^sha256:[0-9a-f]{64}$'; then
      echo "FATAL: bake metadata for ${name} carries no valid containerimage.digest" >&2
      exit 1
    fi
    if ! printf '%s' "$config_digest" | grep -Eq '^sha256:[0-9a-f]{64}$'; then
      # With attestations buildx omits containerimage.config.digest (the
      # pushed artifact is a single-platform index); read it back from the
      # registry by exact digest.
      config_digest="$(node "${REPO_ROOT}/scripts/lib/multiarch-release.mjs" config --reference "${REGISTRY}/${name}@${digest}" --platform "$PLATFORM")" || {
        echo "FATAL: could not resolve the config digest for ${name}" >&2
        exit 1
      }
    fi
    echo "IMAGE ${REGISTRY}/${name}@${digest} CONFIG ${config_digest}"
  done
fi
