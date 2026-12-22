# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
FROM node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f AS build
WORKDIR /src
# Node 25+ no longer bundles corepack; install the pinned release first.
RUN npm install --global --no-audit --no-fund corepack@0.37.0 && corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/control/package.json packages/control/
COPY packages/app-build/package.json packages/app-build/
COPY apps/plane/package.json apps/plane/
COPY apps/console/package.json apps/console/
RUN pnpm install --frozen-lockfile --prod=false --ignore-scripts
COPY packages/control packages/control
COPY packages/app-build packages/app-build
COPY apps/console apps/console
RUN pnpm --filter openflare-control build && pnpm --filter openflare-app-build build && pnpm --filter openflare-console build

FROM node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f
ARG OPENFLARE_VERSION=dev
ARG OPENFLARE_REVISION=dev
ARG OPENFLARE_CONTRACT_REV=dev
LABEL org.opencontainers.image.title="openflare-console" \
      org.opencontainers.image.version="${OPENFLARE_VERSION}" \
      org.opencontainers.image.revision="${OPENFLARE_REVISION}" \
      org.opencontainers.image.source="https://github.com/becoolme/openflare-control" \
      openflare.contract_rev="${OPENFLARE_CONTRACT_REV}"
WORKDIR /app
ENV NODE_ENV=production PORT=8788
COPY --from=build /src/apps/console/.output/public ./public
COPY apps/console/server ./server
USER node
EXPOSE 8788
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:8788/console-healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/main.mjs"]
