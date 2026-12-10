# The updater needs three tools in one small image: node for the narrow HTTP
# API, git for release-checkout updates, and docker+compose for the fixed
# reconciliation workflow. docker:cli supplies the compose plugin; node:alpine
# supplies the runtime. Both base images are digest-pinned.
FROM docker:29.10.0-cli@sha256:34507eb5069d8be82c95dd3b6987d4250fd5fee49b82e2509b7d7a7030740d6d AS dockercli

FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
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
# match. The runtime re-verifies the same sha256 before every execution, so
# the embedded binary never becomes a confused-deputy escalation path even
# if an image layer were tampered after the digest-verified pull.
ARG OPENFLARE_COSIGN_VERSION=v3.1.6
ARG OPENFLARE_COSIGN_LINUX_AMD64_SHA256=318a99ade4156a0c4113aa983b46c0a0830fa7896a096c63121ee47b610a94c6
RUN wget -q -O /tmp/cosign "https://github.com/sigstore/cosign/releases/download/${OPENFLARE_COSIGN_VERSION}/cosign-linux-amd64"   && echo "${OPENFLARE_COSIGN_LINUX_AMD64_SHA256}  /tmp/cosign" | sha256sum -c -   && install -m 0755 /tmp/cosign /usr/local/bin/cosign   && rm -f /tmp/cosign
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
COPY apps/updater/lib ./lib

# The process is root because it must create the host-path alias used for
# docker-in-docker compose path translation. This is not a meaningful extra
# privilege here: access to /var/run/docker.sock is already host-root
# equivalent, which is why the API surface is deliberately narrow and internal.
EXPOSE 8790
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:8790/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.mjs"]
