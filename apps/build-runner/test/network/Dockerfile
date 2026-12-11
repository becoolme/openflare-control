# Test-only helper for the real build-network egress matrix. It carries Node
# for the probe and nftables for the runner-installed policy. The production
# build-runner image installs the same userspace package.
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends nftables; \
    rm -rf /var/lib/apt/lists/*; \
    test -x /usr/sbin/nft
