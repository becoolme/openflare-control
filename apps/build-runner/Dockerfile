# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# openflare-build-runner — pull-model image build executor. It holds only the
# dedicated build-runner token and uses the host container engine solely to
# start hardened rootless BuildKit daemons: one per build, or one reusable
# worker per cache owner when per-owner caching is enabled. No Docker socket,
# host path, forge credential or admin token is exposed to a build container;
# the only bind mount a cache worker receives is its owner's own state
# directory under BUILD_CACHE_ROOT.
#
# The image carries the clients needed by the rootless BuildKit executor: the
# docker CLI that starts one daemon container per build and the buildctl client
# from the exact same digest-pinned BuildKit image the executor starts. Both
# pins are repeated by the release workflow and enforced by
# scripts/test/image-pinning.test.mjs.

ARG NODE_IMAGE=node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f
ARG DOCKER_IMAGE=docker:27.5.1-cli@sha256:851f91d241214e7c6db86513b270d58776379aacc5eb9c4a87e5b47115e3065c
ARG BUILDKIT_IMAGE=moby/buildkit:v0.35.1-rootless@sha256:7d02292556e66feea6d2d89b7ec143503b57e4f59a4efc6b7ece8547e4d3e5be

FROM ${DOCKER_IMAGE} AS dockercli
FROM ${BUILDKIT_IMAGE} AS buildkit

FROM ${NODE_IMAGE} AS runner-deps
WORKDIR /src
# Node 25+ no longer bundles corepack; install the pinned release first.
RUN npm install --global --no-audit --no-fund corepack@0.37.0 && corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/runner-core/package.json packages/runner-core/
COPY packages/build-cache/package.json packages/build-cache/
COPY packages/app-build/package.json packages/app-build/
COPY apps/build-runner/package.json apps/build-runner/
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY packages/runner-core packages/runner-core
COPY packages/build-cache packages/build-cache
COPY packages/app-build packages/app-build
COPY apps/build-runner apps/build-runner
# build-cache and app-build ship compiled JavaScript; build them before the portable deploy copy.
RUN pnpm --filter openflare-build-cache build && pnpm --filter openflare-app-build build
RUN pnpm --filter openflare-build-runner deploy --prod /deploy

FROM ${NODE_IMAGE}
ARG OPENFLARE_VERSION=dev
ARG OPENFLARE_REVISION=dev
ARG OPENFLARE_CONTRACT_REV=dev
LABEL org.opencontainers.image.title="openflare-build-runner" \
      org.opencontainers.image.version="${OPENFLARE_VERSION}" \
      org.opencontainers.image.revision="${OPENFLARE_REVISION}" \
      org.opencontainers.image.source="https://github.com/becoolme/openflare-control" \
      openflare.contract_rev="${OPENFLARE_CONTRACT_REV}"

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates nftables; \
    rm -rf /var/lib/apt/lists/*; \
    test -s /etc/ssl/certs/ca-certificates.crt; \
    test -x /usr/sbin/nft

# Only the clients are needed here; the daemon itself is the immutable rootless
# BuildKit image started per build by the executor. buildctl must come from the
# same digest-pinned image as that daemon so client and server cannot drift.
# nftables is not a build client: the runner also starts this image as the idle
# build-network holder and installs the egress policy in its namespace.
COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=buildkit /usr/bin/buildctl /usr/local/bin/buildctl

WORKDIR /app
ENV NODE_ENV=production \
    BUILD_RUNNER_WORKSPACE_ROOT=/workspace \
    BUILD_CACHE_ROOT=/cache
COPY --from=runner-deps /deploy/package.json ./package.json
COPY --from=runner-deps /deploy/server.mjs ./server.mjs
COPY --from=runner-deps /deploy/lib ./lib
COPY --from=runner-deps /deploy/node_modules ./node_modules

RUN set -eux; \
    test -x /usr/local/bin/docker; \
    test -x /usr/local/bin/buildctl; \
    mkdir -p /workspace /cache; \
    chmod 0700 /workspace /cache

# Untrusted builds and their rootless BuildKit daemons never run as root, and
# neither does this supervisor. It reaches the host container engine through
# the socket's group granted at deploy time (as `group_add`), never as root.
# It does not bake in registry credentials, build secrets or a Docker socket.
USER node
VOLUME ["/workspace", "/cache"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD grep -aq server.mjs /proc/1/cmdline || exit 1
CMD ["node", "server.mjs"]
