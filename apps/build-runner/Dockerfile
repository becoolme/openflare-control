# syntax=docker/dockerfile:1
# openflare-build-runner — pull-model image build executor. It holds only the
# dedicated build-runner token. No Docker socket, host path, forge credential
# or admin token is mounted into this service.

ARG NODE_IMAGE=node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

FROM ${NODE_IMAGE} AS runner-deps
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/runner-core/package.json packages/runner-core/
COPY apps/build-runner/package.json apps/build-runner/
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY packages/runner-core packages/runner-core
COPY apps/build-runner apps/build-runner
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

WORKDIR /app
ENV NODE_ENV=production \
    BUILD_RUNNER_WORKSPACE_ROOT=/workspace
COPY --from=runner-deps /deploy/package.json ./package.json
COPY --from=runner-deps /deploy/server.mjs ./server.mjs
COPY --from=runner-deps /deploy/lib ./lib
COPY --from=runner-deps /deploy/node_modules ./node_modules

RUN set -eux; \
    mkdir -p /workspace; \
    chown node:node /workspace; \
    chmod 0700 /workspace

# Untrusted builds never run as root. A later change adds the rootless
# BuildKit worker; this skeleton only runs the plane client and fake executor.
USER node
VOLUME ["/workspace"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD grep -aq server.mjs /proc/1/cmdline || exit 1
CMD ["node", "server.mjs"]
