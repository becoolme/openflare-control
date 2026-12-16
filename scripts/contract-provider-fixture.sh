#!/bin/sh
# Disposable matrix fixture only: leave the installed provider config intact.
set -eu
umask 077
fixture_config=/var/lib/openflare-contract-vectorize/provider.toml
if grep -q '^\[email\]' /etc/of/of-provider.toml; then
  echo 'contract fixture requires a provider config without an existing email section' >&2
  exit 2
fi
if ! grep -q '^\[pg\]$' /etc/of/of-provider.toml || grep -q '^tenantGatewayEndpoint' /etc/of/of-provider.toml; then
  echo 'contract fixture requires a provider config with a [pg] section and no tenantGatewayEndpoint' >&2
  exit 2
fi
# Runtime >= db2c871d resolves every PG HTTP credential endpoint under the
# public-only egress policy; only an exact match with the operator-pinned
# [pg] tenantGatewayEndpoint may reach a private address. Pin the in-compose
# contract upstream (the pg-query-transaction lane's endpoint) in the
# disposable copy only. Shell builtins keep this working without sed/awk.
while IFS= read -r line || [ -n "$line" ]; do
  printf '%s\n' "$line"
  if [ "$line" = '[pg]' ]; then
    printf '%s\n' 'tenantGatewayEndpoint = "http://contract-upstream.openflare.svc:8899"'
  fi
done < /etc/of/of-provider.toml > "$fixture_config"
# The all-in-one provider config ships a [vectorize] store on the provider's
# own volume; reuse it so the fixture exercises the installed wiring. Only a
# config without one gets the disposable tmpfs store.
if ! grep -q '^\[vectorize\]' "$fixture_config"; then
  printf '\n[vectorize]\ndir = "/var/lib/openflare-contract-vectorize/indexes"\n' >> "$fixture_config"
fi
printf '\n[email]\nbackend = "smtp"\nhost = "contract-upstream.openflare.svc"\nport = 2525\ntls = "plain"\nhelo = "matrix.local"\n' >> "$fixture_config"
exec /usr/local/bin/of-provider --config "$fixture_config"
