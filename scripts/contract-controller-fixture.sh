#!/bin/sh
# The source-built contract cell must scrape of-provider's own metrics
# listener so binding subrequest counts reach the meter pipeline. The
# all-in-one config template now wires that meter_sources entry itself, in
# which case this fixture is a plain pass-through; the append path remains
# for older rendered configs that predate the template wiring.
set -eu
umask 077
fixture_config=/data/contract-controller.toml
if grep -q '^\[\[meter_sources\]\]' /etc/of/cell-controller.toml; then
  exec /usr/local/bin/cell-controller /etc/of/cell-controller.toml
fi
cp /etc/of/cell-controller.toml "$fixture_config"
printf '\n[[meter_sources]]\nid = "provider-0"\nbase = "http://127.0.0.1:9493"\n' >> "$fixture_config"
exec /usr/local/bin/cell-controller "$fixture_config"
