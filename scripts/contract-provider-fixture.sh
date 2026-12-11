#!/bin/sh
# Disposable matrix fixture only: leave the installed provider config intact.
set -eu
umask 077
fixture_config=/var/lib/openflare-contract-vectorize/provider.toml
if grep -q '^\[email\]' /etc/of/of-provider.toml; then
  echo 'contract fixture requires a provider config without an existing email section' >&2
  exit 2
fi
cp /etc/of/of-provider.toml "$fixture_config"
# The all-in-one provider config ships a [vectorize] store on the provider's
# own volume; reuse it so the fixture exercises the installed wiring. Only a
# config without one gets the disposable tmpfs store.
if ! grep -q '^\[vectorize\]' "$fixture_config"; then
  printf '\n[vectorize]\ndir = "/var/lib/openflare-contract-vectorize/indexes"\n' >> "$fixture_config"
fi
printf '\n[email]\nbackend = "smtp"\nhost = "contract-upstream.openflare.svc"\nport = 2525\ntls = "plain"\nhelo = "matrix.local"\n' >> "$fixture_config"
exec /usr/local/bin/of-provider --config "$fixture_config"
