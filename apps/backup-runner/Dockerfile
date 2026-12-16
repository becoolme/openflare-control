# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# openflare-backup-runner — pull-model backup execution. Holds the scoped
# backup token, the postgres password for pg_dump, and optionally the S3
# upload credential; deliberately no docker socket (unlike the updater) —
# everything it needs arrives over TCP or read-only mounts.

# Pinned to an Alpine minor (not the floating node:24-alpine) because the
# Alpine release decides which postgresqlNN-client packages exist: Alpine 3.25
# dropped postgresql16, so the pg_dump major below must move together with the
# Alpine minor, deliberately.
ARG NODE_IMAGE=node:24-alpine3.23@sha256:5628fc5dfc8988bba1d56977ef27a39c4d42e3f33f6cf59c207e19e1379c8b35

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
# copying, no third-party apt repository trust expansion. GNU tar replaces
# the busybox applet: the archive streams each source under its restore name
# with --transform, which busybox tar does not support. age
# (community repo) seals the artifact when recipients are configured; the
# image only ever holds public recipients, never an identity.
RUN apk add --no-cache postgresql16-client ca-certificates age tar

# Dedicated unprivileged identity for the backup runner. Group 10002 is the
# fixed state group shared with the installer/storage-init so the read-only
# config root is readable without running as root.
RUN set -eux; \
    addgroup -S -g 10002 openflare-state; \
    adduser -S -D -H -u 10003 -G openflare-state openflare-backup; \
    mkdir -p /backups; \
    chown 10003:10002 /backups; \
    chmod 0750 /backups

WORKDIR /app
COPY apps/backup-runner/package.json apps/backup-runner/server.mjs ./
COPY apps/backup-runner/lib ./lib
USER 10003:10002
ENTRYPOINT ["node", "server.mjs"]
