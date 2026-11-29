# shellcheck shell=bash
# Cloudflare token verification and explicit M4 integration boundaries.

if [[ -n ${OPENFLARE_INSTALL_CLOUDFLARE_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_CLOUDFLARE_SH=1

CF_HTTP_STATUS=000

cloudflare_api_request() {
  local token=$1
  local path=$2
  local output_file=$3
  local auth_config="$INSTALLER_TMPDIR/cloudflare-auth.conf"
  local err_file="$INSTALLER_TMPDIR/cloudflare-curl.err"
  local url="https://api.cloudflare.com/client/v4$path"
  local attempt status sleep_seconds

  CF_HTTP_STATUS=000
  printf 'header = "Authorization: Bearer %s"\n' "$token" >"$auth_config"
  chmod 600 "$auth_config"

  for attempt in 0 1 2 3; do
    : >"$err_file"
    status=000
    if status=$(curl -sS --config "$auth_config" -o "$output_file" -w '%{http_code}' \
      --connect-timeout 5 --max-time 20 "$url" 2>"$err_file"); then
      CF_HTTP_STATUS=$status
    elif [[ $status =~ ^[0-9]{3}$ ]]; then
      CF_HTTP_STATUS=$status
    fi

    case $CF_HTTP_STATUS in
      429|5[0-9][0-9]|000)
        if ((attempt < 3)); then
          sleep_seconds=$((1 << attempt))
          log_verbose "Cloudflare API status $CF_HTTP_STATUS; retrying in ${sleep_seconds}s"
          sleep "$sleep_seconds"
          continue
        fi
        ;;
    esac

    rm -f -- "$auth_config"
    if [[ $CF_HTTP_STATUS == 000 ]]; then
      return 1
    fi
    return 0
  done

  rm -f -- "$auth_config"
  return 1
}

cloudflare_verify_token_or_die() {
  local label=$1
  local token=$2
  local body="$INSTALLER_TMPDIR/cloudflare-token-verify.json"

  if ! cloudflare_api_request "$token" '/user/tokens/verify' "$body"; then
    die_unavailable 'E_CLOUDFLARE_API' "unable to reach Cloudflare API while verifying $label"
  fi

  case $CF_HTTP_STATUS in
    200)
      if ! grep -Eq '"success"[[:space:]]*:[[:space:]]*true' "$body" 2>/dev/null; then
        die_unavailable 'E_CLOUDFLARE_API' "Cloudflare token verification response for $label was not successful"
      fi
      ;;
    400|401|403)
      die_input 'E_CLOUDFLARE_TOKEN' "$label is invalid or lacks permission to call token verification"
      ;;
    *)
      die_unavailable 'E_CLOUDFLARE_API' "Cloudflare token verification for $label returned HTTP $CF_HTTP_STATUS"
      ;;
  esac
  log_verbose "$label verified with Cloudflare"
}

cloudflare_validate_and_verify() {
  validate_cloudflare_token_or_die OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN "$OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN"
  validate_cloudflare_token_or_die OPENFLARE_CLOUDFLARE_DNS_API_TOKEN "$OPENFLARE_CLOUDFLARE_DNS_API_TOKEN"
  cloudflare_verify_token_or_die OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN "$OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN"
  cloudflare_verify_token_or_die OPENFLARE_CLOUDFLARE_DNS_API_TOKEN "$OPENFLARE_CLOUDFLARE_DNS_API_TOKEN"
}

cloudflare_zone_records_ssl_hook() {
  integration_gap \
    'Cloudflare zone state, permission, record, CAA, Universal SSL, and SSL-mode validation' \
    'M4' \
    'token syntax and token verification were completed, but zone-level correctness is unverified'
}

dns_validation_hook() {
  if [[ $INSTALLER_SKIP_DNS_CHECK == 1 ]]; then
    INSTALLER_DNS_CHECK_SKIPPED=1
    log_warn 'DNS_CHECK_SKIPPED'
    return 0
  fi

  integration_gap \
    'wildcard/console/api DNS probes and proxied-mode authoritative validation' \
    'M4' \
    'pass --skip-dns-check only for split-horizon or controlled test environments'
}
