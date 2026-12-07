#!/bin/sh
# Disposable matrix fixture only: leave the installed provider config intact.
set -eu
umask 077
fixture_config=/var/lib/openflare-contract-vectorize/provider.toml
if grep -q '^\[vectorize\]' /etc/of/of-provider.toml; then
  echo 'contract fixture requires a provider config without an existing vectorize section' >&2
  exit 2
fi
cp /etc/of/of-provider.toml "$fixture_config"
printf '\n[vectorize]\ndir = "/var/lib/openflare-contract-vectorize/indexes"\n' >> "$fixture_config"
printf '\n[email]\nbackend = "smtp"\nhost = "contract-upstream.openflare.svc"\nport = 2525\ntls = "plain"\nhelo = "matrix.local"\n' >> "$fixture_config"
exec /usr/local/bin/of-provider --config "$fixture_config"
