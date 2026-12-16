# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# openflare-cell-router — edge data-plane reverse proxy. Holds exactly one
# credential (the scoped edge token) and no tenant state; the worst case of
# a restart is seconds of route-index staleness.

ARG NODE_IMAGE=node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8

FROM ${NODE_IMAGE}
ARG OPENFLARE_VERSION=dev
ARG OPENFLARE_REVISION=dev
ARG OPENFLARE_CONTRACT_REV=dev
LABEL org.opencontainers.image.title="openflare-cell-router" \
      org.opencontainers.image.version="${OPENFLARE_VERSION}" \
      org.opencontainers.image.revision="${OPENFLARE_REVISION}" \
      org.opencontainers.image.source="https://github.com/becoolme/openflare-control" \
      openflare.contract_rev="${OPENFLARE_CONTRACT_REV}"

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates; \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY apps/cell-router/package.json apps/cell-router/server.mjs apps/cell-router/healthcheck.mjs ./
COPY apps/cell-router/lib ./lib
# The edge token is written by cell-init as root:10004 mode 0640 on the
# shared edge-secrets volume. The router runs as the unprivileged node user
# (uid 1000) with group 10004 added at deploy time, and holds no other
# privilege — no Docker socket, no host mounts, tenant traffic only.
USER node
EXPOSE 8791
ENTRYPOINT ["node", "server.mjs"]
