# shellcheck shell=bash
# Public IPv4 detection and NAT/split-horizon safeguards.

if [[ -n ${OPENFLARE_INSTALL_NETWORK_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_NETWORK_SH=1

fetch_public_ipv4_endpoint() {
  local url=$1
  local raw=''
  local value=''
  raw=$(curl -fsS --connect-timeout 4 --max-time 8 --max-filesize 128 "$url" 2>/dev/null) || return 1
  value=$(printf '%s' "$raw" | tr -d '[:space:]') || return 1
  ((${#value} <= 15)) || return 1
  ipv4_syntax_valid "$value" || return 1
  printf '%s' "$value"
}

validate_detected_public_ipv4_or_die() {
  validate_public_ipv4_or_die "$1" 'detected public IPv4'
}

detect_public_ipv4() {
  if [[ -n ${OPENFLARE_PUBLIC_IPV4:-} ]]; then
    validate_public_ipv4_or_die "$OPENFLARE_PUBLIC_IPV4"
    INSTALLER_PUBLIC_IPV4_SOURCE=explicit
    log_verbose "using explicit public IPv4: $OPENFLARE_PUBLIC_IPV4"
    return 0
  fi

  local -a endpoints=(
    'https://api.ipify.org/'
    'https://ipv4.icanhazip.com/'
    'https://ifconfig.me/ip'
  )
  local -a responses=()
  local endpoint value ip other count best_ip best_count ambiguous

  for endpoint in "${endpoints[@]}"; do
    if value=$(fetch_public_ipv4_endpoint "$endpoint"); then
      validate_detected_public_ipv4_or_die "$value"
      responses+=("$value")
      log_verbose "public IPv4 endpoint $endpoint returned $value"
    else
      log_verbose "public IPv4 endpoint unavailable or invalid: $endpoint"
    fi
  done

  if ((${#responses[@]} < 2)); then
    die_unavailable 'E_PUBLIC_IP' 'unable to obtain public IPv4 consensus; set OPENFLARE_PUBLIC_IPV4 explicitly'
  fi

  best_ip=''
  best_count=0
  ambiguous=0
  for ip in "${responses[@]}"; do
    count=0
    for other in "${responses[@]}"; do
      [[ $other == "$ip" ]] && count=$((count + 1))
    done
    if ((count > best_count)); then
      best_count=$count
      best_ip=$ip
      ambiguous=0
    elif ((count == best_count)) && [[ $ip != "$best_ip" ]]; then
      ambiguous=1
    fi
  done

  if ((best_count < 2 || ambiguous)); then
    die_unavailable 'E_PUBLIC_IP' 'public IPv4 endpoints disagree; set OPENFLARE_PUBLIC_IPV4 explicitly'
  fi

  OPENFLARE_PUBLIC_IPV4=$best_ip
  INSTALLER_PUBLIC_IPV4_SOURCE=detected
  log_verbose "detected public IPv4: $OPENFLARE_PUBLIC_IPV4"

  assert_not_unacknowledged_nat
}

assert_not_unacknowledged_nat() {
  if ! command_exists ip; then
    die_unavailable 'E_PUBLIC_IP' 'iproute2 is unavailable, so NAT cannot be ruled out; set OPENFLARE_PUBLIC_IPV4 explicitly'
  fi

  local -a local_ips=()
  local line addr found=1
  while IFS= read -r line; do
    addr=${line#* inet }
    addr=${addr%%/*}
    [[ -n $addr && $addr != "$line" ]] && local_ips+=("$addr")
  done < <(ip -o -4 addr show scope global 2>/dev/null)

  if ((${#local_ips[@]} == 0)); then
    die_unavailable 'E_PUBLIC_IP' 'no global IPv4 address is present locally; IPv6-only/NAT requires OPENFLARE_PUBLIC_IPV4'
  fi

  local ip
  for ip in "${local_ips[@]}"; do
    if [[ $ip == "$OPENFLARE_PUBLIC_IPV4" ]]; then
      found=0
      break
    fi
  done

  if ((found)); then
    die_unavailable 'E_PUBLIC_IP' 'detected egress IPv4 is not assigned locally (NAT or split horizon); set OPENFLARE_PUBLIC_IPV4 explicitly'
  fi
}
