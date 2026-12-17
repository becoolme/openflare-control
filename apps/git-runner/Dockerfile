# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# openflare-git-runner — trusted private job executor. This is the only
# gitdeploy image that contains a Docker client; compose mounts the Docker
# socket into it and into no build container. The updater is a separate,
# independently opt-in high-privilege service.

ARG RUST_IMAGE=rust:1.99.0-bookworm@sha256:114c7a4425406451c2866b6aafe69fe29b1b298832db1277d411ac73c82d04d6
ARG NODE_IMAGE=node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f
ARG DOCKER_IMAGE=docker:27.5.1-cli@sha256:851f91d241214e7c6db86513b270d58776379aacc5eb9c4a87e5b47115e3065c

FROM ${RUST_IMAGE} AS of-build
ARG OPENFLARE_CLI_REPOSITORY=https://github.com/becoolme/openflare.git
ARG OPENFLARE_CLI_COMMIT
ENV OPENFLARE_CLI_REPOSITORY=${OPENFLARE_CLI_REPOSITORY} \
    OPENFLARE_CLI_COMMIT=${OPENFLARE_CLI_COMMIT}
WORKDIR /build
COPY apps/git-runner/docker/build-of.sh /usr/local/libexec/openflare-build-of.sh
RUN sh /usr/local/libexec/openflare-build-of.sh

FROM ${DOCKER_IMAGE} AS dockercli

FROM ${NODE_IMAGE} AS runner-deps
WORKDIR /src
# Node 25+ no longer bundles corepack; install the pinned release first.
RUN npm install --global --no-audit --no-fund corepack@0.37.0 && corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/runner-core/package.json packages/runner-core/
COPY apps/git-runner/package.json apps/git-runner/
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY packages/runner-core packages/runner-core
COPY apps/git-runner apps/git-runner
RUN pnpm --filter openflare-git-runner deploy --prod /deploy

FROM ${NODE_IMAGE}
ARG OPENFLARE_VERSION=dev
ARG OPENFLARE_REVISION=dev
ARG OPENFLARE_CONTRACT_REV=dev
ARG OPENFLARE_CLI_COMMIT=dev
LABEL org.opencontainers.image.title="openflare-git-runner" \
      org.opencontainers.image.version="${OPENFLARE_VERSION}" \
      org.opencontainers.image.revision="${OPENFLARE_REVISION}" \
      org.opencontainers.image.source="https://github.com/becoolme/openflare-control" \
      openflare.contract_rev="${OPENFLARE_CONTRACT_REV}" \
      openflare.cli_rev="${OPENFLARE_CLI_COMMIT}"

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates git nftables; \
    rm -rf /var/lib/apt/lists/*; \
    test -s /etc/ssl/certs/ca-certificates.crt; \
    test -x /usr/sbin/nft; \
    test -x /bin/sleep

# Only the Docker CLI is needed. The runner invokes fixed docker network/run/rm
# argv itself; it does not need compose and must never receive a copy of the
# updater's broader compose control surface. The image also carries nftables
# so the same image can act as the idle egress-policy holder for bridged builds.
COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=of-build /out/of /usr/local/bin/of
COPY --from=of-build /out/OPENFLARE_CLI_COMMIT /opt/openflare/OPENFLARE_CLI_COMMIT
COPY --from=of-build /out/of.sha256 /opt/openflare/of.sha256

WORKDIR /app
ENV NODE_ENV=production \
    GIT_RUNNER_OF_BIN=/usr/local/bin/of \
    GIT_RUNNER_WORKSPACE_ROOT=/workspace
COPY --from=runner-deps /deploy/package.json ./package.json
COPY --from=runner-deps /deploy/server.mjs ./server.mjs
COPY --from=runner-deps /deploy/lib ./lib
COPY --from=runner-deps /deploy/node_modules ./node_modules

RUN set -eux; \
    test -x /usr/local/bin/docker; \
    test -x /usr/local/bin/of; \
    test "$(cat /opt/openflare/OPENFLARE_CLI_COMMIT)" = "${OPENFLARE_CLI_COMMIT}"; \
    test "$(sha256sum /usr/local/bin/of | awk '{print $1}')" = "$(cat /opt/openflare/of.sha256)"; \
    mkdir -p /workspace; \
    chmod 0700 /workspace

# The runner runs as the unprivileged node user (uid 1000) and reaches the
# host container engine through the Docker socket group added at deploy time.
# The socket mount is restricted to this internal service and the public API
# surface is deliberately absent (the runner only polls the plane). The
# default builder identity is 1000:1000, matching this user, so handing the
# per-job checkout to the build container needs no root privilege; a custom
# GIT_BUILDER_USER requires an explicit root override in compose.
USER node
VOLUME ["/workspace"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD grep -aq server.mjs /proc/1/cmdline || exit 1
CMD ["node", "server.mjs"]
