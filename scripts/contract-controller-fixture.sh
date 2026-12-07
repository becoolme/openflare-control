#!/bin/sh
# Opt in to the new source-built meter wiring without changing installed config.
set -eu
umask 077
fixture_config=/data/contract-controller.toml
if grep -q '^\[\[meter_sources\]\]' /etc/of/cell-controller.toml; then
  echo 'contract fixture requires no existing extra meter sources' >&2
  exit 2
fi
cp /etc/of/cell-controller.toml "$fixture_config"
printf '\n[[meter_sources]]\nid = "provider-0"\nbase = "http://127.0.0.1:9493"\n' >> "$fixture_config"
exec /usr/local/bin/cell-controller "$fixture_config"
