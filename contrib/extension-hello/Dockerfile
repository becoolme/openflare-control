# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
WORKDIR /src
RUN npm install --global --no-audit --no-fund corepack@0.37.0 && corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/control/package.json packages/control/
COPY packages/advisory-feed/package.json packages/advisory-feed/
COPY packages/app-build/package.json packages/app-build/
COPY packages/build-cache/package.json packages/build-cache/
COPY packages/runner-core/package.json packages/runner-core/
COPY apps/backup-runner/package.json apps/backup-runner/
COPY apps/build-runner/package.json apps/build-runner/
COPY apps/cell-router/package.json apps/cell-router/
COPY apps/console/package.json apps/console/
COPY apps/git-runner/package.json apps/git-runner/
COPY apps/plane/package.json apps/plane/
COPY apps/updater/package.json apps/updater/
COPY contrib/extension-hello/package.json contrib/extension-hello/
RUN pnpm install --frozen-lockfile --filter openflare-extension-hello... --ignore-scripts
COPY packages/control packages/control
COPY contrib/extension-hello contrib/extension-hello
RUN pnpm --filter openflare-control build \
  && pnpm --filter openflare-extension-hello build \
  && pnpm --filter openflare-extension-hello deploy --prod --ignore-scripts /deploy

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
ARG EXTENSION_VERSION=0.1.0
LABEL org.opencontainers.image.title="openflare-extension-hello" \
      org.opencontainers.image.version="${EXTENSION_VERSION}"
WORKDIR /app
ENV NODE_ENV=production \
    EXTENSION_VERSION=${EXTENSION_VERSION} \
    EXTENSION_PORT=8080
COPY --from=build /deploy/package.json ./package.json
COPY --from=build /deploy/node_modules ./node_modules
COPY --from=build /src/contrib/extension-hello/dist ./dist
USER node
EXPOSE 8080
HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=12 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
