# syntax=docker/dockerfile:1
# openflare-git-builder — ephemeral, credential-free build environment.
# The image itself is part of the trusted release train, but containers started
# from it execute untrusted repository commands. It deliberately has no Docker
# CLI, no Docker socket expectation, and no plane/GitHub credential material.

ARG RUST_IMAGE=rust:1.93.0-bookworm@sha256:d0a4aa3ca2e1088ac0c81690914a0d810f2eee188197034edf366ed010a2b382
ARG NODE_IMAGE=node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

FROM ${RUST_IMAGE} AS of-build
ARG OPENFLARE_CLI_REPOSITORY=https://github.com/becoolme/openflare.git
ARG OPENFLARE_CLI_COMMIT
ENV OPENFLARE_CLI_REPOSITORY=${OPENFLARE_CLI_REPOSITORY} \
    OPENFLARE_CLI_COMMIT=${OPENFLARE_CLI_COMMIT}
WORKDIR /build
COPY apps/git-runner/docker/build-of.sh /usr/local/libexec/openflare-build-of.sh
RUN sh /usr/local/libexec/openflare-build-of.sh

FROM ${NODE_IMAGE}
ARG OPENFLARE_VERSION=dev
ARG OPENFLARE_REVISION=dev
ARG OPENFLARE_CONTRACT_REV=dev
ARG OPENFLARE_CLI_COMMIT=dev
LABEL org.opencontainers.image.title="openflare-git-builder" \
      org.opencontainers.image.version="${OPENFLARE_VERSION}" \
      org.opencontainers.image.revision="${OPENFLARE_REVISION}" \
      org.opencontainers.image.source="https://github.com/becoolme/openflare-control" \
      openflare.contract_rev="${OPENFLARE_CONTRACT_REV}" \
      openflare.cli_rev="${OPENFLARE_CLI_COMMIT}"

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates git; \
    rm -rf /var/lib/apt/lists/*; \
    corepack enable; \
    test -x /usr/local/bin/node; \
    test -x /usr/local/bin/corepack

COPY --from=of-build /out/of /usr/local/bin/of
COPY --from=of-build /out/OPENFLARE_CLI_COMMIT /opt/openflare/OPENFLARE_CLI_COMMIT
COPY --from=of-build /out/of.sha256 /opt/openflare/of.sha256
RUN set -eux; \
    test -x /usr/local/bin/of; \
    test "$(cat /opt/openflare/OPENFLARE_CLI_COMMIT)" = "${OPENFLARE_CLI_COMMIT}"; \
    test "$(sha256sum /usr/local/bin/of | awk '{print $1}')" = "$(cat /opt/openflare/of.sha256)"

ENV NODE_ENV=production \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /work/repo
# Root is deliberate here: the trusted runner bind-mounts per-job workspaces
# owned by its own root process, and Docker bind mounts cannot remap ownership.
# Containment is instead read-only rootfs, dropped capabilities, no credentials,
# no Docker socket, resource limits and a per-job network enforced by the runner.
CMD ["/bin/sh"]
