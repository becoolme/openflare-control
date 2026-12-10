# syntax=docker/dockerfile:1
# openflare-backup-runner — pull-model backup execution. Holds the scoped
# backup token, the postgres password for pg_dump, and optionally the S3
# upload credential; deliberately no docker socket (unlike the updater) —
# everything it needs arrives over TCP or read-only mounts.

ARG NODE_IMAGE=node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4

FROM ${NODE_IMAGE}
ARG OPENFLARE_VERSION=dev
ARG OPENFLARE_REVISION=dev
ARG OPENFLARE_CONTRACT_REV=dev
LABEL org.opencontainers.image.title="openflare-backup-runner" \
      org.opencontainers.image.version="${OPENFLARE_VERSION}" \
      org.opencontainers.image.revision="${OPENFLARE_REVISION}" \
      org.opencontainers.image.source="https://github.com/becoolme/openflare-control" \
      openflare.contract_rev="${OPENFLARE_CONTRACT_REV}"

# pg_dump must match the server major (16). Alpine's official repo carries
# versioned clients with proper dependency resolution — no fragile binary
# copying, no third-party apt repository trust expansion. tar/gzip/cp/mv
# are busybox built-ins, sufficient for the flat archive layout here. age
# (community repo) seals the artifact when recipients are configured; the
# image only ever holds public recipients, never an identity.
RUN apk add --no-cache postgresql16-client ca-certificates age

WORKDIR /app
COPY apps/backup-runner/package.json apps/backup-runner/server.mjs ./
COPY apps/backup-runner/lib ./lib
ENTRYPOINT ["node", "server.mjs"]
