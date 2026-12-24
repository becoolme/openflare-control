# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# The updater needs three tools in one small image: node for the narrow HTTP
# API, git for release-checkout updates, and docker+compose for the fixed
# reconciliation workflow. docker:cli supplies the compose plugin; node:alpine
# supplies the runtime. Both base images are digest-pinned.
FROM docker:29.10.1-cli@sha256:960ff7847fdf81be967b26b92fb38d89a2c887452d9c4e235e82b39737183967 AS dockercli

FROM node:26-alpine@sha256:df75aada7d777a1df91caffb68473c444bd6c9704280d878e6d66b4f638a58d3
ARG OPENFLARE_VERSION=dev
ARG OPENFLARE_REVISION=dev
ARG OPENFLARE_CONTRACT_REV=dev
LABEL org.opencontainers.image.title="openflare-updater" \
      org.opencontainers.image.version="${OPENFLARE_VERSION}" \
      org.opencontainers.image.revision="${OPENFLARE_REVISION}" \
      org.opencontainers.image.source="https://github.com/becoolme/openflare-control" \
      openflare.contract_rev="${OPENFLARE_CONTRACT_REV}"

# age seals the pre-upgrade pg_dump to OPENFLARE_BACKUP_AGE_RECIPIENTS (public
# keys only; the identity stays offline and is never needed by the updater).
# ca-certificates is explicit because the cosign download below is a TLS
# fetch whose trust must not depend on transitive apk dependencies.
RUN apk add --no-cache git age ca-certificates

# Pinned cosign verifier for release-evidence sigstore verification. The pin
# is byte-identical to scripts/release/cosign-pin.env and the updater's
# sigstorePin.mjs; the build fails closed when the downloaded bytes do not
# match. The download is also byte-capped while streaming because wget has no
# response-size ceiling of its own. The runtime re-verifies the same sha256
# before every execution, so the embedded binary never becomes a
# confused-deputy escalation path even if an image layer were tampered after
# the digest-verified pull.
ARG OPENFLARE_COSIGN_VERSION=v3.1.6
ARG OPENFLARE_COSIGN_LINUX_AMD64_SHA256=318a99ade4156a0c4113aa983b46c0a0830fa7896a096c63121ee47b610a94c6
ARG OPENFLARE_COSIGN_LINUX_ARM64_SHA256=bbb2ebc765f483cf9fac42da8763dddc2b55b350ee12ea0c44a520a6d6d52334
ARG TARGETARCH=amd64
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) cosign_arch=amd64; cosign_sha="${OPENFLARE_COSIGN_LINUX_AMD64_SHA256}" ;; \
      arm64) cosign_arch=arm64; cosign_sha="${OPENFLARE_COSIGN_LINUX_ARM64_SHA256}" ;; \
      *) echo "unsupported updater architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    cosign_max_bytes=536870912; \
    cosign_status_file=/tmp/cosign.downloader-status; \
    rm -f "$cosign_status_file"; \
    pipeline_rc=0; \
    ( wget -q -O - "https://github.com/sigstore/cosign/releases/download/${OPENFLARE_COSIGN_VERSION}/cosign-linux-${cosign_arch}" || \
      printf '%s' "$?" > "$cosign_status_file" ) | \
      head -c "$((cosign_max_bytes + 1))" > /tmp/cosign || pipeline_rc=$?; \
    cosign_size=$(stat -c %s /tmp/cosign); \
    [ "$cosign_size" -le "$cosign_max_bytes" ] || { echo "cosign download exceeded the ${cosign_max_bytes}-byte bound" >&2; exit 1; }; \
    [ ! -s "$cosign_status_file" ] || { echo 'unable to download the pinned cosign verifier' >&2; exit 1; }; \
    [ "$pipeline_rc" -eq 0 ] || { echo 'unable to download the pinned cosign verifier' >&2; exit 1; }; \
    rm -f "$cosign_status_file"; \
    echo "${cosign_sha}  /tmp/cosign" | sha256sum -c -; \
    install -m 0755 /tmp/cosign /usr/local/bin/cosign; \
    rm -f /tmp/cosign
COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=dockercli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose

WORKDIR /app
ENV NODE_ENV=production \
    OPENFLARE_VERSION=${OPENFLARE_VERSION} \
    UPDATER_PORT=8790 \
    OPENFLARE_REPO_DIR=/openflare \
    OPENFLARE_STATE_DIR=/state
COPY packages/advisory-feed/package.json ./node_modules/openflare-advisory-feed/package.json
COPY packages/advisory-feed/index.mjs ./node_modules/openflare-advisory-feed/index.mjs
COPY packages/advisory-feed/index.d.ts ./node_modules/openflare-advisory-feed/index.d.ts
COPY apps/updater/package.json ./package.json
COPY apps/updater/server.mjs ./server.mjs
COPY apps/updater/node-updater.mjs ./node-updater.mjs
COPY apps/updater/lib ./lib
# The updater-only repair path runs this normalizer in a short-lived root
# container before recreating the updater on an installation that predates
# non-root stateful services. The long-running updater itself stays node.
COPY deploy/docker/all-in-one/storage-init.mjs ./lib/storage-init.mjs

# Runs as the unprivileged node user (uid 1000). Compose adds the Docker
# socket group and the fixed state group (10002) for the config root and
# checkout; the host CLI and self-refresh helpers are separate, fixed-purpose
# one-shot containers that request root explicitly for their host bind mount
# operations. The service API surface remains deliberately narrow and internal.
USER node
EXPOSE 8790
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:8790/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.mjs"]
