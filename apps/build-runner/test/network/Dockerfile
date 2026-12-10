# Test-only helper for the real build-network egress matrix. It carries Node
# for the probe and nftables for the runner-installed policy. The production
# build-runner image installs the same userspace package.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends nftables; \
    rm -rf /var/lib/apt/lists/*; \
    test -x /usr/sbin/nft
