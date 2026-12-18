# Test-only helper for the real build-network egress matrix. It carries Node
# for the probe and nftables for the runner-installed policy. The production
# build-runner image installs the same userspace package.
FROM node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends nftables; \
    rm -rf /var/lib/apt/lists/*; \
    test -x /usr/sbin/nft
