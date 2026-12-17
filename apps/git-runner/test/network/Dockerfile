# Test-only helper for the real git-build egress matrix. It carries Node for
# repository-side probes, nftables for the runner-installed policy, and a fake
# `of` executable that satisfies the artifact boundary without depending on a
# release CLI build.
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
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
