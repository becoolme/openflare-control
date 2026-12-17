# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
FROM node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f AS build
WORKDIR /src
# Node 25+ no longer bundles corepack; install the pinned release first.
RUN npm install --global --no-audit --no-fund corepack@0.37.0 && corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/control/package.json packages/control/
COPY packages/advisory-feed/package.json packages/advisory-feed/
COPY packages/app-build/package.json packages/app-build/
COPY packages/runner-core/package.json packages/runner-core/
COPY apps/plane/package.json apps/plane/
# Disable dependency lifecycle scripts so a third-party preinstall/postinstall
# cannot run during the image build. The two workspace packages the plane
# needs compiled declarations from are built explicitly below.
RUN pnpm install --frozen-lockfile --prod=false --ignore-scripts
COPY packages/control packages/control
COPY packages/runner-core packages/runner-core
COPY packages/advisory-feed packages/advisory-feed
COPY packages/app-build packages/app-build
COPY docs/management-api.md docs/management-api.md
COPY apps/plane apps/plane
# openflare-control builds itself for git/tarball consumers and
# openflare-runner-core generates the declarations the plane imports at
# runtime and typechecks against. Run only those reviewed workspace prepare
# scripts now that install has skipped all lifecycle scripts.
RUN pnpm --filter openflare-runner-core --filter openflare-control run prepare
RUN pnpm --filter openflare-control --filter openflare-app-build build && pnpm --filter openflare-plane build
# Prod-only deploy tree: shipping the workspace install would drag every
# devDependency (tsc, vitest, tsx…) into the runtime image.
RUN pnpm --filter openflare-plane deploy --prod --ignore-scripts /deploy

FROM node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f
ARG OPENFLARE_VERSION=dev
ARG OPENFLARE_REVISION=dev
ARG OPENFLARE_CONTRACT_REV=dev
LABEL org.opencontainers.image.title="openflare-plane" \
      org.opencontainers.image.version="${OPENFLARE_VERSION}" \
      org.opencontainers.image.revision="${OPENFLARE_REVISION}" \
      org.opencontainers.image.source="https://github.com/becoolme/openflare-control" \
      openflare.contract_rev="${OPENFLARE_CONTRACT_REV}"
WORKDIR /app
ENV NODE_ENV=production
# The release tag is the version advisories and upgrades compare against. It
# is a build argument on the release train, never an operator-supplied value.
ENV OPENFLARE_VERSION=${OPENFLARE_VERSION}
# `pnpm deploy` materializes prod deps plus workspace packages (openflare-control,
# openflare-advisory-feed and openflare-app-build) as plain files — no .pnpm store or symlinks needed.
COPY --from=build /deploy/package.json ./package.json
COPY --from=build /deploy/node_modules ./node_modules
# dist is gitignored so `pnpm deploy` will not copy it — take it from the
# build stage (schema.sql is already inside via the package build script).
COPY --from=build /src/apps/plane/dist ./dist
# The default bundle/asset/browser-artifact volumes are initialized from these
# directories; a missing image-side mount point would be created root-owned and
# writes would fail with EACCES for the `node` user. Same for the sqlite
# metrics volume (PLANE_METRICS_DIR default).
RUN mkdir -p /data/bundles /data/assets /data/browser-artifacts /data/container-uploads /var/lib/openflare/plane-metrics /var/lib/openflare/plane-logs \
  && chown -R node:node /data /var/lib/openflare
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
