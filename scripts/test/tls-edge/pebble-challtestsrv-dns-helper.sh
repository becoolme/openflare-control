#!/bin/sh
# lego exec DNS-01 provider for the hermetic Pebble CI lane. The helper runs
# inside the stock Traefik image, so it intentionally uses only BusyBox shell
# and wget. It writes TXT records into pebble-challtestsrv's management API;
# Pebble then performs the real CA-side DNS validation against that server.
set -eu

action=${1:-}
fqdn=${2:-}
value=${3:-}
api=${CHALLTESTSRV_API:-http://pebble-challtestsrv:8055}

# ACME challenge names are ASCII DNS names (plus the leading underscore), and
# the TXT value is the base64url-encoded key-authorization digest. Rejecting
# anything outside those alphabets keeps shell/JSON interpolation exact.
case $fqdn in
  ''|*[!A-Za-z0-9._-]*)
    echo 'pebble dns helper: invalid fqdn' >&2
    exit 1
    ;;
esac
case $value in
  *[!A-Za-z0-9_=-]*)
    echo 'pebble dns helper: invalid TXT value' >&2
    exit 1
    ;;
esac

case $action in
  present)
    if [ -z "$value" ]; then
      echo 'pebble dns helper: present requires a TXT value' >&2
      exit 1
    fi
    endpoint=set-txt
    body="{\"host\":\"$fqdn\",\"value\":\"$value\"}"
    ;;
  cleanup)
    endpoint=clear-txt
    body="{\"host\":\"$fqdn\"}"
    ;;
  *)
    echo 'pebble dns helper: invalid action' >&2
    exit 1
    ;;
esac

# Keep the TXT value out of logs. lego captures the helper's stderr, so this
# trace is enough to prove which challenge write ran without logging material.
echo "pebble dns helper: $action $fqdn" >&2
wget -q -O /dev/null --header='Content-Type: application/json' --post-data "$body" "$api/$endpoint"
