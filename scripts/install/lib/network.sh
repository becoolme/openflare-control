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

# The edge bind address must be a local, specific IPv4 when Standalone
# containers are enabled. The public IPv4 is not always the right answer on a
# NAT/port-forwarded host, so the default is the source address of the host's
# primary IPv4 egress route; operators on multi-homed machines can override it
# explicitly with OF_TLS_BIND.
detect_primary_egress_ipv4() {
  command_exists ip || \
    die_unavailable 'E_TLS_BIND' 'iproute2 is required to detect the primary egress IPv4 for OF_TLS_BIND; set OF_TLS_BIND explicitly'
  local route src
  route=$(ip -o -4 route get 1.0.0.1 2>/dev/null | head -n 1) || route=''
  [[ -n $route ]] || \
    die_unavailable 'E_TLS_BIND' 'unable to read the primary IPv4 egress route; set OF_TLS_BIND explicitly'
  src=$(awk '{for (i=1; i<=NF; i++) if ($i=="src") {print $(i+1); exit}}' <<<"$route")
  ipv4_syntax_valid "$src" || \
    die_unavailable 'E_TLS_BIND' "unable to detect a primary egress IPv4 from '$route'; set OF_TLS_BIND explicitly"
  printf '%s' "$src"
}

ipv4_address_is_local() {
  local wanted=$1 line addr
  while IFS= read -r line; do
    addr=${line#* inet }
    addr=${addr%%/*}
    [[ -n $addr && $addr != "$line" && $addr == "$wanted" ]] && return 0
  done < <(ip -o -4 addr show 2>/dev/null)
  return 1
}

tls_bind_address_is_local() {
  ipv4_address_is_local "$1"
}

resolve_tls_bind_or_die() {
  [[ -n ${OF_TLS_BIND:-} || ${OPENFLARE_ENABLE_STANDALONE_CONTAINERS:-0} == 1 ]] || return 0

  if [[ -z ${OF_TLS_BIND:-} ]]; then
    OF_TLS_BIND=$(detect_primary_egress_ipv4)
    log_verbose "using detected primary egress IPv4 for OF_TLS_BIND: $OF_TLS_BIND"
  fi
  validate_tls_bind_input_or_die

  # Wildcard remains the historical compose default when Standalone is off;
  # there is no local interface ownership to prove for it. A specific address,
  # however, must exist now or docker-proxy will fail only at compose-up time.
  [[ $OF_TLS_BIND != 0.0.0.0 ]] || return 0
  tls_bind_address_is_local "$OF_TLS_BIND" || \
    die_unavailable 'E_TLS_BIND' "OF_TLS_BIND=$OF_TLS_BIND is not assigned to a local IPv4 interface (or iproute2 is unavailable); set the host interface address Traefik should bind"
}

# Default Standalone public TCP to the host's public IPv4.
#
# The cell-level pool publishes nothing until a container owner opens a port in
# the console, so enabling it on a fresh install does not expose any workload.
# An explicit address (or the `off` opt-out) always wins; --reconfigure and an
# existing env file keep whatever was stored, including an empty address, so an
# upgrade never turns the pool on behind the operator's back. When the resolved
# public IPv4 is not assigned locally, it is advertised only if the operator
# supplied it explicitly (the existing NAT acknowledgement); otherwise public
# TCP stays off and the reason is printed.
resolve_standalone_public_tcp_or_die() {
  [[ ${OPENFLARE_ENABLE_STANDALONE_CONTAINERS:-0} == 1 ]] || return 0

  if input_is_explicit OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS; then
    return 0
  fi
  [[ -z ${OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS:-} ]] || return 0
  [[ ${INSTALLER_RECONFIGURE:-0} != 1 ]] || return 0
  [[ ! -e ${OPENFLARE_ENV_FILE:-} ]] || return 0

  local address=${OPENFLARE_PUBLIC_IPV4:-}
  [[ -n $address ]] || return 0

  if [[ ${INSTALLER_PUBLIC_IPV4_SOURCE:-} != explicit ]] && ! ipv4_address_is_local "$address"; then
    log_warn "public TCP stays off: $address is not assigned to a local IPv4 interface (NAT or split horizon); rerun with --public-ipv4 $address if that address reaches this host through port forwarding, or pass --standalone-public-tcp-address explicitly"
    return 0
  fi

  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=$address
  OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS=${OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS:-20000-20999}
  validate_standalone_public_tcp_or_die
  log_info "Standalone public TCP: $OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS ports $OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS (open this TCP range in the host firewall / cloud security group)"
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
