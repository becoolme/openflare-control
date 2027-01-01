# Test-only helper for the real git-build egress matrix. It carries Node for
# repository-side probes, nftables for the runner-installed policy, and a fake
# `of` executable that satisfies the artifact boundary without depending on a
# release CLI build.
FROM node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends nftables; \
    rm -rf /var/lib/apt/lists/*; \
    test -x /usr/sbin/nft; \
    printf '%s\n' \
      '#!/bin/sh' \
      'out=' \
      'while [ "$#" -gt 0 ]; do' \
      '  if [ "$1" = "--output" ]; then' \
      '    shift' \
      '    out=$1' \
      '  fi' \
      '  shift || break' \
      'done' \
      '[ -n "$out" ] || exit 2' \
      'mkdir -p "$out"' \
      'printf "artifact\\n" > "$out/artifact.txt"' \
      > /usr/local/bin/of; \
    chmod 0755 /usr/local/bin/of; \
    test -x /usr/local/bin/of
