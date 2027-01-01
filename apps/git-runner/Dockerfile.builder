# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# openflare-git-builder — ephemeral, credential-free build environment.
# The image itself is part of the trusted release train, but containers started
# from it execute untrusted repository commands. It deliberately has no Docker
# CLI, no Docker socket expectation, and no plane/GitHub credential material.

ARG RUST_IMAGE=rust:1.99.0-bookworm@sha256:114c7a4425406451c2866b6aafe69fe29b1b298832db1277d411ac73c82d04d6
ARG NODE_IMAGE=node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f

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
    npm install --global --no-audit --no-fund corepack@0.37.0; \
    corepack enable; \
    test -x /usr/local/bin/node; \
    test -x /usr/local/bin/corepack

COPY --from=of-build /out/of /usr/local/bin/of
COPY --from=of-build /out/of-bundler /usr/local/bin/of-bundler
COPY --from=of-build /out/OPENFLARE_CLI_COMMIT /opt/openflare/OPENFLARE_CLI_COMMIT
COPY --from=of-build /out/of.sha256 /opt/openflare/of.sha256
RUN set -eux; \
    test -x /usr/local/bin/of; \
    test "$(cat /opt/openflare/OPENFLARE_CLI_COMMIT)" = "${OPENFLARE_CLI_COMMIT}"; \
    test "$(sha256sum /usr/local/bin/of | awk '{print $1}')" = "$(cat /opt/openflare/of.sha256)"

ENV NODE_ENV=production \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    OF_BUNDLER=/usr/local/bin/of-bundler
WORKDIR /work/repo
# The image keeps root as its default user, but the runner never relies on it:
# every build container is started with an explicit numeric --user
# (GIT_BUILDER_USER, default 1000:1000 = the image's `node` user) after the
# runner chowns the cloned repository before copying it into the bounded
# per-job workspace volume. On top of that: read-only rootfs, --cap-drop=ALL,
# no-new-privileges, pids/memory/cpu limits, no credentials, no Docker socket
# and a per-job (default internal) network.
CMD ["/bin/sh"]
