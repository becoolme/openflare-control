# shellcheck shell=bash
# Input normalization and fail-fast validation.

if [[ -n ${OPENFLARE_INSTALL_VALIDATION_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_VALIDATION_SH=1

INSTALLER_ACME_CA_PEM_MAX_BYTES=33554432
INSTALLER_GITHUB_SECRET_FILE_MAX_BYTES=1048576

NORMALIZED_HOSTNAME=''
NORMALIZED_LABELS=''

normalize_hostname_or_die() {
  local input=$1
  local name=$2
  local host

  [[ $input != *$'\n'* && $input != *$'\r'* && $input != *[[:space:]]* ]] || \
    die_input 'E_HOSTNAME' "$name contains whitespace"
  [[ $input != *.. ]] || die_input 'E_HOSTNAME' "$name has multiple trailing dots"
  host=$(printf '%s' "$input" | tr '[:upper:]' '[:lower:]')
  while [[ $host == *. ]]; do
    host=${host%.}
  done

  [[ -n $host ]] || die_input 'E_HOSTNAME' "$name is empty"
  ((${#host} <= 253)) || die_input 'E_HOSTNAME' "$name is longer than 253 characters"
  [[ $host != *:* && $host != */* && $host != *@* ]] || \
    die_input 'E_HOSTNAME' "$name must be a hostname, not a URL or address with a port"
  [[ $host != *'*'* && $host != *'_'* ]] || \
    die_input 'E_HOSTNAME' "$name must not contain wildcard or underscore characters"

  if [[ ! $host =~ ^[a-z0-9.-]+$ ]]; then
    die_input 'E_HOSTNAME' "$name must be lowercase ASCII/punycode"
  fi
  [[ $host != .* && $host != *. && $host != *..* ]] || \
    die_input 'E_HOSTNAME' "$name contains an empty DNS label"

  local -a labels=()
  local label
  IFS='.' read -r -a labels <<<"$host"
  for label in "${labels[@]}"; do
    ((${#label} >= 1 && ${#label} <= 63)) || \
      die_input 'E_HOSTNAME' "$name has an invalid label length"
    [[ $label =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] || \
      die_input 'E_HOSTNAME' "$name has a label with invalid hyphen placement"
  done

  if ipv4_syntax_valid "$host"; then
    die_input 'E_HOSTNAME' "$name must be a hostname, not an IPv4 address"
  fi

  NORMALIZED_HOSTNAME=$host
}

ipv4_syntax_valid() {
  local ip=$1
  local -a octets=()
  local octet

  [[ $ip =~ ^[0-9]+(\.[0-9]+){3}$ ]] || return 1
  IFS='.' read -r -a octets <<<"$ip"
  for octet in "${octets[@]}"; do
    [[ $octet != ?*? || $octet != 0* ]] || return 1
    ((10#$octet <= 255)) || return 1
  done
  return 0
}

validate_public_ipv4_or_die() {
  local ip=$1
  local name=${2:-OPENFLARE_PUBLIC_IPV4}
  local -a octets=()
  local o1 o2 o3

  if ! ipv4_syntax_valid "$ip"; then
    die_input 'E_IPV4' "$name is not a valid IPv4 address"
  fi

  IFS='.' read -r -a octets <<<"$ip"
  o1=$((10#${octets[0]}))
  o2=$((10#${octets[1]}))
  o3=$((10#${octets[2]}))

  if ((o1 == 0 || o1 == 10 || o1 == 127 || o1 >= 224)); then
    die_input 'E_IPV4' "$name is not a public IPv4 address"
  fi
  if ((o1 == 100 && o2 >= 64 && o2 <= 127)); then
    die_input 'E_IPV4' "$name is in the carrier-grade NAT range"
  fi
  if ((o1 == 169 && o2 == 254)); then
    die_input 'E_IPV4' "$name is a link-local address"
  fi
  if ((o1 == 172 && o2 >= 16 && o2 <= 31)); then
    die_input 'E_IPV4' "$name is in a private range"
  fi
  if ((o1 == 192 && o2 == 168)); then
    die_input 'E_IPV4' "$name is in a private range"
  fi
  if ((o1 == 192 && o2 == 0)); then
    die_input 'E_IPV4' "$name is in a reserved range"
  fi
  if ((o1 == 198 && (o2 == 18 || o2 == 19))); then
    die_input 'E_IPV4' "$name is in a benchmarking range"
  fi
  if ((o1 == 198 && o2 == 51 && o3 == 100)); then
    die_input 'E_IPV4' "$name is in a documentation range"
  fi
  if ((o1 == 203 && o2 == 0 && o3 == 113)); then
    die_input 'E_IPV4' "$name is in a documentation range"
  fi
}

validate_bool_or_die() {
  local name=$1
  local value=$2
  [[ $value == 0 || $value == 1 ]] || die_input 'E_BOOL' "$name must be 0 or 1"
}

validate_host_port_or_die() {
  local name=$1
  local value=$2
  [[ $value =~ ^[0-9]{1,5}$ ]] || die_input 'E_PORT_INPUT' "$name must be an integer TCP/UDP port"
  ((10#$value >= 1 && 10#$value <= 65535)) || \
    die_input 'E_PORT_INPUT' "$name must be between 1 and 65535"
}

validate_loopback_port_inputs_or_die() {
  validate_host_port_or_die OF_PORT "$OF_PORT"
  validate_host_port_or_die WORKERS_DNS_PORT "$WORKERS_DNS_PORT"
  OF_PORT=$((10#$OF_PORT))
  WORKERS_DNS_PORT=$((10#$WORKERS_DNS_PORT))

  if ((OF_PORT == WORKERS_DNS_PORT)); then
    die_input 'E_PORT_INPUT' 'OF_PORT and WORKERS_DNS_PORT must be different host ports'
  fi
  if ((OF_PORT == 80 || OF_PORT == 443 || OF_PORT == 8787 || OF_PORT == 8788)); then
    die_input 'E_PORT_INPUT' 'OF_PORT collides with a fixed OpenFlare host port (80, 443, 8787, or 8788)'
  fi
  if ((WORKERS_DNS_PORT == 80 || WORKERS_DNS_PORT == 443 || WORKERS_DNS_PORT == 8787 || WORKERS_DNS_PORT == 8788)); then
    die_input 'E_PORT_INPUT' 'WORKERS_DNS_PORT collides with a fixed OpenFlare host port (80, 443, 8787, or 8788)'
  fi
}

validate_scale_zero_inputs_or_die() {
  validate_bool_or_die OPENFLARE_SCALE_TO_ZERO "$OPENFLARE_SCALE_TO_ZERO"
  [[ $OPENFLARE_SCALE_TO_ZERO_IDLE_MS =~ ^[0-9]{1,9}$ ]] || \
    die_input 'E_SCALE_ZERO_INPUT' 'OPENFLARE_SCALE_TO_ZERO_IDLE_MS must be an integer number of milliseconds'
  ((10#$OPENFLARE_SCALE_TO_ZERO_IDLE_MS >= 1000 && 10#$OPENFLARE_SCALE_TO_ZERO_IDLE_MS <= 604800000)) || \
    die_input 'E_SCALE_ZERO_INPUT' 'OPENFLARE_SCALE_TO_ZERO_IDLE_MS must be between 1000 and 604800000'
  OPENFLARE_SCALE_TO_ZERO_IDLE_MS=$((10#$OPENFLARE_SCALE_TO_ZERO_IDLE_MS))
}

validate_backup_timeout_inputs_or_die() {
  local name value min max
  for name in \
    OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS \
    OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS \
    OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS \
    OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS \
    OPENFLARE_BACKUP_JOB_TIMEOUT_MS; do
    value=${!name}
    # Connect is the one fast-fail budget with a tighter ceiling: a connect
    # that cannot succeed within ten minutes is a network failure, never a
    # slow-but-healthy dump. The whole-job bound instead has a higher floor:
    # below a minute no real backup pipeline can even start, so a smaller
    # value is operator error, not a wedge bound.
    min=1000 max=86400000
    if [[ $name == OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS ]]; then max=600000; fi
    if [[ $name == OPENFLARE_BACKUP_JOB_TIMEOUT_MS ]]; then min=60000 max=604800000; fi
    [[ $value =~ ^[0-9]{1,9}$ ]] || \
      die_input 'E_BACKUP_TIMEOUT_INPUT' "$name must be an integer number of milliseconds"
    ((10#$value >= min && 10#$value <= max)) || \
      die_input 'E_BACKUP_TIMEOUT_INPUT' "$name must be between $min and $max"
    printf -v "$name" '%s' "$((10#$value))"
  done
}

# Per-service container resource limits are deployment safety limits, not
# console policy. Each value must be a positive decimal CPU count, a Docker
# memory size, or a process count, and empty input falls back to the same
# conservative default the Compose file uses. Loop through the shared table so
# a new Compose service cannot be added without its override being checked.
validate_service_limits_inputs_or_die() {
  local entry service default_cpus default_memory default_pids
  local cpus_var memory_var pids_var cpus memory pids
  local cpus_whole cpus_fraction memory_number memory_suffix memory_max_bytes

  for entry in "${INSTALLER_SERVICE_LIMITS[@]}"; do
    IFS='|' read -r service default_cpus default_memory default_pids <<<"$entry"
    cpus_var="OPENFLARE_${service}_CPUS"
    memory_var="OPENFLARE_${service}_MEMORY"
    pids_var="OPENFLARE_${service}_PIDS_LIMIT"
    cpus=${!cpus_var:-$default_cpus}
    memory=${!memory_var:-$default_memory}
    pids=${!pids_var:-$default_pids}

    # "0" disables the CPU or memory limit; Compose omits a zero limit.
    if [[ $cpus != 0 ]]; then
      [[ $cpus =~ ^([1-9][0-9]*(\.[0-9]+)?|0\.[0-9]*[1-9][0-9]*)$ ]] || \
        die_input 'E_RESOURCE_LIMIT_INPUT' "$cpus_var must be 0 (no limit) or a positive decimal CPU count"
      if [[ $cpus == *.* ]]; then
        cpus_whole=${cpus%%.*}
        cpus_fraction=${cpus#*.}
      else
        cpus_whole=$cpus
        cpus_fraction=''
      fi
      # A three-digit whole part is already above 64; reject before arithmetic
      # so an absurd digit count cannot overflow the shell integer.
      ((${#cpus_whole} <= 2)) || \
        die_input 'E_RESOURCE_LIMIT_INPUT' "$cpus_var must be no greater than 64"
      ((10#$cpus_whole < 64)) || \
        { ((10#$cpus_whole == 64)) && [[ $cpus_fraction != *[1-9]* ]]; } || \
        die_input 'E_RESOURCE_LIMIT_INPUT' "$cpus_var must be no greater than 64"
    fi

    if [[ $memory != 0 ]]; then
      [[ $memory =~ ^[1-9][0-9]*[bkmgBKMG]$ ]] || \
        die_input 'E_RESOURCE_LIMIT_INPUT' "$memory_var must be 0 (no limit) or a Docker byte limit such as 512M or 1G"
      memory_number=${memory%?}
      memory_suffix=${memory: -1}
      case $memory_suffix in
        b|B) memory_max_bytes=$((64 * 1024 * 1024 * 1024)) ;;
        k|K) memory_max_bytes=$((64 * 1024 * 1024)) ;;
        m|M) memory_max_bytes=$((64 * 1024)) ;;
        g|G) memory_max_bytes=64 ;;
      esac
      ((${#memory_number} <= 11)) && ((10#$memory_number <= memory_max_bytes)) || \
        die_input 'E_RESOURCE_LIMIT_INPUT' "$memory_var must be no greater than 64G"
    fi

    [[ $pids =~ ^[1-9][0-9]{0,4}$ ]] || \
      die_input 'E_RESOURCE_LIMIT_INPUT' "$pids_var must be a positive integer process limit"
    ((10#$pids >= 32 && 10#$pids <= 65536)) || \
      die_input 'E_RESOURCE_LIMIT_INPUT' "$pids_var must be between 32 and 65536"

    printf -v "$cpus_var" '%s' "$cpus"
    printf -v "$memory_var" '%s' "$memory"
    printf -v "$pids_var" '%s' "$((10#$pids))"
  done
}

validate_compose_wait_timeout_or_die() {
  local value=${COMPOSE_WAIT_TIMEOUT_SECONDS:-300}
  [[ $value =~ ^[0-9]{1,4}$ ]] || \
    die_input 'E_COMPOSE_WAIT_TIMEOUT' 'COMPOSE_WAIT_TIMEOUT_SECONDS must be a positive integer number of seconds'
  ((10#$value >= 30 && 10#$value <= 3600)) || \
    die_input 'E_COMPOSE_WAIT_TIMEOUT' 'COMPOSE_WAIT_TIMEOUT_SECONDS must be between 30 and 3600 seconds'
}

# INSTALLER_PLANE_API_BASE exists so tests can point the plane probe at a
# loopback mock, but every probe request attaches the master admin token as
# a bearer credential. Because the installer advises sudo -E, an
# attacker-controlled value surviving in the operator environment would
# exfiltrate that token to an arbitrary URL. Fail closed unless the host is
# exactly loopback; the production default never leaves 127.0.0.1.
edge_plane_api_base_validate_or_die() {
  local base=$1
  local hostport host

  case $base in
    http://*|https://*) ;;
    *)
      die_input 'E_PLANE_API_BASE' 'INSTALLER_PLANE_API_BASE must be an http(s) URL with a loopback host'
      ;;
  esac
  hostport=${base#*://}
  hostport=${hostport%%/*}
  # Userinfo has no legitimate place in a plane probe URL, and tolerating it
  # would let http://127.0.0.1@evil.example smuggle a non-loopback host past
  # the loopback check.
  case $hostport in
    *@*)
      die_input 'E_PLANE_API_BASE' 'INSTALLER_PLANE_API_BASE must not embed userinfo'
      ;;
  esac
  if [[ $hostport == \[* ]]; then
    host=${hostport#\[}
    host=${host%%\]*}
  else
    host=${hostport%%:*}
  fi
  # DNS names are case-insensitive, so normalize before the exact match;
  # numeric shorthand forms (127.1, 0x7f000001) are technically loopback but
  # are rejected anyway because the fail direction must always be closed.
  host=$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')
  case $host in
    127.0.0.1|::1|localhost) ;;
    *)
      die_input 'E_PLANE_API_BASE' \
        "INSTALLER_PLANE_API_BASE host must be loopback-only (127.0.0.1, ::1, localhost); refusing to send the plane admin token to host: $host"
      ;;
  esac
}

# Environment-only runtime knobs are validated with the rest of input rather
# than minutes later inside compose/post-check. Several are primarily test or
# disaster-recovery controls, but accepting garbage until the final edge probe
# would turn a cheap input error into a partial installation.
validate_hidden_runtime_knobs_or_die() {
  local attempts=${INSTALLER_EDGE_POST_CHECK_ATTEMPTS:-18}
  local interval=${INSTALLER_EDGE_POST_CHECK_INTERVAL_SECONDS:-5}
  local update_channel=${OPENFLARE_UPDATE_CHANNEL:-stable}

  [[ $attempts =~ ^[0-9]{1,3}$ ]] || \
    die_input 'E_EDGE_POST_CHECK' 'INSTALLER_EDGE_POST_CHECK_ATTEMPTS must be an integer from 1 to 120'
  ((10#$attempts >= 1 && 10#$attempts <= 120)) || \
    die_input 'E_EDGE_POST_CHECK' 'INSTALLER_EDGE_POST_CHECK_ATTEMPTS must be an integer from 1 to 120'
  [[ $interval =~ ^[0-9]{1,2}$ ]] || \
    die_input 'E_EDGE_POST_CHECK' 'INSTALLER_EDGE_POST_CHECK_INTERVAL_SECONDS must be an integer from 0 to 30'
  ((10#$interval <= 30)) || \
    die_input 'E_EDGE_POST_CHECK' 'INSTALLER_EDGE_POST_CHECK_INTERVAL_SECONDS must be an integer from 0 to 30'

  case $update_channel in
    stable|rc) ;;
    *) die_input 'E_UPDATE_CHANNEL' 'OPENFLARE_UPDATE_CHANNEL must be stable or rc' ;;
  esac

  if [[ -n ${INSTALLER_DOCKER_SOCKET_PATH:-} ]]; then
    [[ $INSTALLER_DOCKER_SOCKET_PATH == /* ]] || \
      die_input 'E_CONTAINERS_INPUT' 'INSTALLER_DOCKER_SOCKET_PATH must be an absolute path'
    [[ $INSTALLER_DOCKER_SOCKET_PATH != *[[:cntrl:]]* ]] || \
      die_input 'E_CONTAINERS_INPUT' 'INSTALLER_DOCKER_SOCKET_PATH must not contain control characters'
  fi

  # This test hook carries the plane master admin token on every request. Run
  # the loopback-only validation at input time too, not only after the stack
  # has started and post-check first builds a request.
  if [[ -n ${INSTALLER_PLANE_API_BASE:-} ]]; then
    edge_plane_api_base_validate_or_die "$INSTALLER_PLANE_API_BASE"
  fi
}

release_tag_is_valid() {
  local tag=$1
  [[ $tag =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$ ]] && \
    ((${#tag} <= 128))
}

validate_release_tag_or_die() {
  local tag=$1
  release_tag_is_valid "$tag" || \
    die_input 'E_RELEASE_TAG' 'OPENFLARE_VERSION must be an exact Docker-compatible semver release tag such as v0.7.4'
}

validate_cloudflare_token_or_die() {
  local name=$1
  local token=$2
  [[ -n $token ]] || die_input 'E_CLOUDFLARE_INPUT' "$name is required"
  ((${#token} >= 20 && ${#token} <= 160)) || \
    die_input 'E_CLOUDFLARE_INPUT' "$name has an invalid length"
  [[ $token =~ ^[A-Za-z0-9_-]+$ ]] || \
    die_input 'E_CLOUDFLARE_INPUT' "$name contains unsupported characters"
}

validate_email_or_die() {
  local email=$1
  [[ $email =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$ ]] || \
    die_input 'E_EMAIL' 'OPENFLARE_ACME_EMAIL is not a valid email address'
  local domain=${email#*@}
  normalize_hostname_or_die "$domain" 'OPENFLARE_ACME_EMAIL domain'
  validate_fqdn_or_die 'OPENFLARE_ACME_EMAIL domain' "$NORMALIZED_HOSTNAME"
}

validate_absolute_env_path_or_die() {
  local name=$1
  local path=$2
  [[ $path == /* ]] || die_input 'E_CONFIG_PATH' "$name must be absolute"
  [[ $path != */../* && $path != */.. && $path != *///* && $path != */./* && $path != */. ]] || \
    die_input 'E_CONFIG_PATH' "$name must be a normalized absolute path"
  [[ $path == / || $path != */ ]] || \
    die_input 'E_CONFIG_PATH' "$name must not have a trailing slash"
  [[ $path =~ ^/[A-Za-z0-9._~/@:+-]+$ ]] || \
    die_input 'E_CONFIG_PATH' "$name contains characters that are unsafe in the env file"
}

path_is_within() {
  local path=$1
  local parent=$2
  [[ $path == "$parent" || $path == "$parent"/* ]]
}

validate_fqdn_or_die() {
  local name=$1
  local host=$2
  [[ $host == *.* ]] || die_input 'E_HOSTNAME' "$name must be a fully qualified DNS name"
  [[ $host != localhost && $host != *.localhost ]] || \
    die_input 'E_HOSTNAME' "$name must not use localhost for a public TLS installation"
}

validate_https_url_or_die() {
  local name=$1
  local url=$2
  local rest hostport
  [[ $url == https://* && $url != *[[:space:]]* ]] || \
    die_input 'E_URL' "$name must be an HTTPS URL"
  rest=${url#https://}
  hostport=${rest%%/*}
  [[ -n $hostport && $hostport != *@* ]] || \
    die_input 'E_URL' "$name must not be empty or embed credentials"
  [[ $hostport =~ ^[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || \
    die_input 'E_URL' "$name has an invalid host or port"
  if [[ $hostport == *:* ]]; then
    local port=${hostport##*:}
    ((10#$port >= 1 && 10#$port <= 65535)) || die_input 'E_URL' "$name has an invalid port"
  fi
  [[ $url =~ ^https://[A-Za-z0-9._~:/?@!$+=,%-]+$ ]] || \
    die_input 'E_URL' "$name contains characters that are unsafe in the env file"
}

# OPENFLARE_COSIGN_URL is persisted into the rendered env file, which
# documented disaster-recovery flows source with bash. Restrict it to the two
# schemes the installer supports (https for downloads, file for drills) and
# to a charset that cannot start a shell expansion, break dotenv quoting or
# carry a second line. This is deliberately stricter than
# validate_https_url_or_die, which allows '$' for general URL shapes.
validate_sigstore_cosign_url_or_die() {
  local url=$1
  case $url in
    https://*) validate_https_url_or_die OPENFLARE_COSIGN_URL "$url" ;;
    file:///*) ;;
    *) die_input 'E_SIGSTORE_INPUT' 'OPENFLARE_COSIGN_URL must use https:// (or file:// for drills)' ;;
  esac
  [[ $url != *[[:space:][:cntrl:]]* ]] || \
    die_input 'E_SIGSTORE_INPUT' 'OPENFLARE_COSIGN_URL must not contain whitespace or control characters'
  [[ $url =~ ^[A-Za-z0-9._~:/?@+=,%-]+$ ]] || \
    die_input 'E_SIGSTORE_INPUT' 'OPENFLARE_COSIGN_URL contains characters that are unsafe in the env file'
}

validate_secret_material_or_die() {
  local name=$1
  local value=$2
  local minimum=$3
  [[ -n $value ]] || die_input 'E_SECRET' "$name is empty"
  ((${#value} >= minimum)) || die_input 'E_SECRET' "$name must be at least $minimum characters"
  [[ $value =~ ^[A-Za-z0-9._~-]+$ ]] || \
    die_input 'E_SECRET' "$name uses characters outside the installer-managed dotenv-safe set [A-Za-z0-9._~-]"
}

normalize_reserved_labels_or_die() {
  local input=$1
  local -a labels=()
  local label normalized='' first=1

  [[ -n $input ]] || die_input 'E_RESERVED_LABELS' 'PLANE_RESERVED_WORKER_LABELS is empty'
  [[ $input != *[[:space:]]* ]] || \
    die_input 'E_RESERVED_LABELS' 'PLANE_RESERVED_WORKER_LABELS must not contain whitespace'
  IFS=',' read -r -a labels <<<"$input"
  for label in "${labels[@]}"; do
    [[ -n $label ]] || die_input 'E_RESERVED_LABELS' 'PLANE_RESERVED_WORKER_LABELS contains an empty label'
    [[ $label =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || \
      die_input 'E_RESERVED_LABELS' "invalid reserved worker label: $label"
    case ,$normalized, in
      *,"$label",*) ;;
      *)
        if [[ $first == 1 ]]; then
          normalized=$label
          first=0
        else
          normalized+=",$label"
        fi
        ;;
    esac
  done
  NORMALIZED_LABELS=$normalized
}

append_reserved_label() {
  local label=$1
  case ,$PLANE_RESERVED_WORKER_LABELS, in
    *,"$label",*) ;;
    *) PLANE_RESERVED_WORKER_LABELS+=",$label" ;;
  esac
}

host_single_label_under_domain() {
  local host=$1
  local domain=$2
  local suffix=".$domain"
  local prefix

  [[ $host == *"$suffix" ]] || return 1
  prefix=${host%"$suffix"}
  [[ -n $prefix && $prefix != *.* ]] || return 1
  return 0
}

validate_stage_or_die() {
  case $INSTALLER_STAGE in
    preflight|checkout|configure|install) ;;
    *) die_input 'E_STAGE' 'stage must be one of: preflight, checkout, configure, install' ;;
  esac
}

validate_file_size_within_or_die() {
  local name=$1
  local path=$2
  local max_bytes=$3
  local limit_label=$4
  local error_code=${5:-E_INPUT_FILE}
  local bytes

  bytes=$(installer_file_size_bytes "$path") || \
    die_input "$error_code" "unable to size $name: $path"
  ((bytes <= max_bytes)) || \
    die_input "$error_code" "$name exceeds the $limit_label installer limit: $path"
}

# A custom/private ACME CA certificate must be a readable PEM bundle in which
# every certificate block parses. openssl crl2pkcs7 reads all certificates in
# the file and fails on any malformed block, but silently accepts input with
# no certificate blocks at all, so the presence check is a separate gate.
validate_acme_ca_pem_file_or_die() {
  local name=$1
  local path=$2
  local openssl_err

  [[ -e $path || -L $path ]] || die_input 'E_ACME_INPUT' "$name does not exist: $path"
  [[ ! -L $path ]] || die_input 'E_ACME_INPUT' "$name must not be a symlink: $path"
  [[ -f $path && -r $path ]] || \
    die_input 'E_ACME_INPUT' "$name is not a readable regular file: $path"
  validate_file_size_within_or_die "$name" "$path" \
    "$INSTALLER_ACME_CA_PEM_MAX_BYTES" '32 MiB' 'E_ACME_INPUT'
  if ! grep -q -- '-----BEGIN CERTIFICATE-----' "$path" 2>/dev/null; then
    die_input 'E_ACME_INPUT' "$name contains no PEM certificate block: $path"
  fi
  if grep -q -- 'PRIVATE KEY-----' "$path" 2>/dev/null; then
    die_input 'E_ACME_INPUT' "$name contains private key material; pass the CA certificate bundle only: $path"
  fi
  if ! command_exists openssl; then
    die_unavailable 'E_PREFLIGHT_DEPENDENCY' 'openssl is required to validate ACME CA certificates'
  fi
  if ! openssl_err=$(openssl crl2pkcs7 -nocrl -certfile "$path" 2>&1 >/dev/null); then
    log_verbose "openssl rejected $path: ${openssl_err//$'\n'/ }"
    die_input 'E_ACME_INPUT' "$name is not a parseable PEM certificate bundle: $path"
  fi
}

prepare_acme_ca_staging_dir_or_die() {
  local dir

  [[ -n ${INSTALLER_TMPDIR:-} && -d ${INSTALLER_TMPDIR:-} ]] || \
    die_unavailable 'E_CONFIG_WRITE' 'installer temporary directory is unavailable for ACME CA staging'
  dir="$INSTALLER_TMPDIR/acme-ca-staging"
  [[ ! -L $dir ]] || die_input 'E_CONFIG_PATH' "refusing symlink ACME CA staging directory: $dir"

  # INSTALLER_TMPDIR is private (mode 0700). Recreate the fixed staging child
  # so repeated validation in one process cannot observe stale indexes.
  rm -rf -- "$dir" 2>/dev/null || true
  mkdir -p -- "$dir" || \
    die_unavailable 'E_CONFIG_WRITE' "unable to create ACME CA staging directory: $dir"
  chmod 700 "$dir" || \
    die_unavailable 'E_CONFIG_WRITE' "unable to chmod ACME CA staging directory: $dir"
  INSTALLER_ACME_CA_STAGING_DIR=$dir
}

# Validation must pin the exact CA bytes it accepted. Operator-supplied paths
# can be mutable or disappear before configuration rendering, so copy each
# validated PEM into the installer-private staging directory immediately and
# use only that copy for TLS probes and the later config-root publish. The copy
# is ephemeral scratch, not a dry-run configuration mutation.
stage_acme_ca_certificate_or_die() {
  local source=$1
  local index=$2
  local staged="$INSTALLER_ACME_CA_STAGING_DIR/ca-$index.pem"
  local saved_dry_run=${INSTALLER_DRY_RUN:-0}

  INSTALLER_DRY_RUN=0
  atomic_copy_file_bounded "$source" "$staged" 0600 "$INSTALLER_ACME_CA_PEM_MAX_BYTES"
  INSTALLER_DRY_RUN=$saved_dry_run
  validate_acme_ca_pem_file_or_die 'staged ACME CA certificate' "$staged"
  STAGED_ACME_CA_CERTIFICATE=$staged
}

installer_system_ca_bundle_path() {
  local path
  for path in \
    /etc/ssl/certs/ca-certificates.crt \
    /etc/pki/tls/certs/ca-bundle.crt \
    /etc/ssl/cert.pem; do
    if [[ -r $path ]]; then
      printf '%s' "$path"
      return 0
    fi
  done
  return 1
}

# Build the installer TLS trust bundles with strict scope separation:
#
#   installer-ca-bundle.pem       system roots only — every public-internet
#                                 download (Docker repository key, sigstore
#                                 material, release digests, GitHub/GHCR/
#                                 Cloudflare probes) verifies against this
#                                 bundle and nothing else.
#   installer-acme-ca-bundle.pem  system roots plus the exact staged ACME CA
#                                 PEM bytes accepted during validation — used
#                                 exclusively to verify certificates the ACME
#                                 CA legitimately vouches for: the ACME server
#                                 probe and the edge certificates that CA
#                                 minted.
#
# A staged private CA must never extend trust for public downloads: whoever
# plants it (or holds its key) could otherwise mint certificates for
# download.docker.com and interpose on installer fetches. Never reference
# mutable operator paths here either way: preflight and edge checks may run
# long after input validation, and a mutable CA path would re-open the
# validation/use gap.
installer_prepare_tls_ca_bundle_or_die() {
  local system_bundle bundle acme_bundle tmp pem

  [[ -n ${INSTALLER_TMPDIR:-} && -d ${INSTALLER_TMPDIR:-} ]] || \
    die_unavailable 'E_PREFLIGHT_DEPENDENCY' 'installer temporary directory is unavailable for TLS CA bundle preparation'
  system_bundle=$(installer_system_ca_bundle_path) || \
    die_unavailable 'E_PREFLIGHT_DEPENDENCY' 'CA certificate bundle not found; install ca-certificates'

  bundle="$INSTALLER_TMPDIR/installer-ca-bundle.pem"
  tmp="$bundle.tmp.$$"
  if ! cat "$system_bundle" >"$tmp" 2>/dev/null; then
    rm -f -- "$tmp" 2>/dev/null || true
    die_unavailable 'E_PREFLIGHT_DEPENDENCY' "unable to read system CA bundle: $system_bundle"
  fi
  chmod 600 "$tmp" 2>/dev/null || \
    die_unavailable 'E_CONFIG_WRITE' "unable to chmod TLS CA bundle: $tmp"
  mv -f -- "$tmp" "$bundle" 2>/dev/null || \
    die_unavailable 'E_CONFIG_WRITE' "unable to publish TLS CA bundle: $bundle"

  acme_bundle="$INSTALLER_TMPDIR/installer-acme-ca-bundle.pem"
  tmp="$acme_bundle.tmp.$$"
  if ! cat "$system_bundle" >"$tmp" 2>/dev/null; then
    rm -f -- "$tmp" 2>/dev/null || true
    die_unavailable 'E_PREFLIGHT_DEPENDENCY' "unable to read system CA bundle: $system_bundle"
  fi
  for pem in "${INSTALLER_ACME_CA_HOST_CERTIFICATES[@]}"; do
    [[ -f $pem && -r $pem && ! -L $pem ]] || \
      die_input 'E_ACME_INPUT' "staged ACME CA certificate is unavailable: $pem"
    if ! { printf '\n'; cat "$pem"; printf '\n'; } >>"$tmp" 2>/dev/null; then
      rm -f -- "$tmp" 2>/dev/null || true
      die_unavailable 'E_CONFIG_WRITE' "unable to append staged ACME CA certificate to TLS bundle: $pem"
    fi
  done
  chmod 600 "$tmp" 2>/dev/null || \
    die_unavailable 'E_CONFIG_WRITE' "unable to chmod ACME TLS CA bundle: $tmp"
  mv -f -- "$tmp" "$acme_bundle" 2>/dev/null || \
    die_unavailable 'E_CONFIG_WRITE' "unable to publish ACME TLS CA bundle: $acme_bundle"

  INSTALLER_TLS_CA_BUNDLE=$bundle
  INSTALLER_CURL_CA_ARGS=(--cacert "$bundle")
  INSTALLER_OPENSSL_CA_ARGS=(-CAfile "$bundle")
  INSTALLER_ACME_TLS_CA_BUNDLE=$acme_bundle
  INSTALLER_ACME_CURL_CA_ARGS=(--cacert "$acme_bundle")
  INSTALLER_ACME_OPENSSL_CA_ARGS=(-CAfile "$acme_bundle")
}

# Resolve Traefik/lego caServerName semantics for a curl probe: connect to the
# authority in caServer, but use caServerName as the URL/SNI/verification host.
# --connect-to preserves that split without resolving the original authority to
# a fixed IP prematurely.
installer_acme_ca_curl_target_or_die() {
  local url=$1
  local server_name=${2:-}
  local rest hostport suffix host port

  INSTALLER_ACME_CURL_URL=$url
  INSTALLER_ACME_CURL_CONNECT_TO=''
  [[ -n $server_name ]] || return 0

  rest=${url#https://}
  hostport=${rest%%/*}
  suffix=${rest:${#hostport}}
  [[ -n $suffix ]] || suffix=/
  if [[ $hostport == *:* ]]; then
    host=${hostport%:*}
    port=${hostport##*:}
  else
    host=$hostport
    port=443
  fi
  [[ -n $host && $port =~ ^[0-9]+$ ]] || \
    die_input 'E_URL' 'OPENFLARE_ACME_CA_SERVER has an invalid host or port'
  [[ $host != "$server_name" ]] || return 0

  if [[ $port == 443 ]]; then
    INSTALLER_ACME_CURL_URL="https://$server_name$suffix"
  else
    INSTALLER_ACME_CURL_URL="https://$server_name:$port$suffix"
  fi
  INSTALLER_ACME_CURL_CONNECT_TO="$server_name:$port:$host:$port"
}

# OPENFLARE_ACME_CA_CERTIFICATES input is a comma-separated list of operator
# host PEM paths. The installer copies them into the config root and exposes
# them to Traefik at stable installer-managed container paths; only those
# container paths reach the renderer and the generated env file.
#
# A generated env file stores those container paths, so reconfiguration loads
# them back as installer-managed references instead of host paths. Such a
# reference is only honored for non-explicit input (never CLI/environment
# input), must align with its list position, and requires the previously
# copied PEM in the config root to still exist and parse.
validate_acme_test_ca_inputs_or_die() {
  local list=${OPENFLARE_ACME_CA_CERTIFICATES:-}
  local -a certificate_paths=()
  local certificate_path index=0 managed_copy input_explicit=0
  local source_path staged_path

  if input_is_explicit OPENFLARE_ACME_CA_CERTIFICATES; then
    input_explicit=1
  fi

  INSTALLER_ACME_CA_CERTIFICATES=()
  INSTALLER_ACME_CA_HOST_CERTIFICATES=()
  if [[ -n $list ]]; then
    [[ $list != *[[:space:]]* ]] || \
      die_input 'E_ACME_INPUT' 'OPENFLARE_ACME_CA_CERTIFICATES must not contain whitespace'
    IFS=',' read -r -a certificate_paths <<<"$list"
    # Shape checks come before file-content checks so a malformed list fails
    # with the precise input error instead of an unrelated file error.
    for certificate_path in "${certificate_paths[@]}"; do
      [[ -n $certificate_path ]] || \
        die_input 'E_ACME_INPUT' 'OPENFLARE_ACME_CA_CERTIFICATES contains an empty path'
      validate_absolute_env_path_or_die OPENFLARE_ACME_CA_CERTIFICATES "$certificate_path"
    done

    prepare_acme_ca_staging_dir_or_die
    for certificate_path in "${certificate_paths[@]}"; do
      if [[ $input_explicit == 0 && $certificate_path =~ ^/acme-ca/ca-([0-9]+)\.pem$ ]]; then
        if ((10#${BASH_REMATCH[1]} != index)); then
          die_input 'E_ACME_INPUT' \
            "installer-managed ACME CA certificate reference is out of sequence: $certificate_path; re-supply the host PEM path with --acme-ca-certificates"
        fi
        managed_copy="$OPENFLARE_CONFIG_ROOT/acme-ca/ca-$index.pem"
        if [[ ! -e $managed_copy ]]; then
          die_input 'E_ACME_INPUT' \
            "installer-copied ACME CA certificate is missing: $managed_copy; re-supply the host PEM path with --acme-ca-certificates"
        fi
        source_path=$managed_copy
      else
        source_path=$certificate_path
      fi

      validate_acme_ca_pem_file_or_die OPENFLARE_ACME_CA_CERTIFICATES "$source_path"
      stage_acme_ca_certificate_or_die "$source_path" "$index"
      staged_path=$STAGED_ACME_CA_CERTIFICATE
      INSTALLER_ACME_CA_HOST_CERTIFICATES+=("$staged_path")
      INSTALLER_ACME_CA_CERTIFICATES+=("/acme-ca/ca-$index.pem")
      index=$((index + 1))
    done
  fi

  if [[ -n ${OPENFLARE_ACME_CA_SERVER_NAME:-} ]]; then
    normalize_hostname_or_die "$OPENFLARE_ACME_CA_SERVER_NAME" OPENFLARE_ACME_CA_SERVER_NAME
    OPENFLARE_ACME_CA_SERVER_NAME=$NORMALIZED_HOSTNAME
  fi

  TRAEFIK_LOG_LEVEL=$(printf '%s' "$TRAEFIK_LOG_LEVEL" | tr '[:lower:]' '[:upper:]')
  case $TRAEFIK_LOG_LEVEL in
    DEBUG|INFO|WARN|ERROR) ;;
    *) die_input 'E_TRAEFIK_INPUT' 'TRAEFIK_LOG_LEVEL must be DEBUG, INFO, WARN, or ERROR' ;;
  esac
}

validate_modes_or_die() {
  validate_bool_or_die OPENFLARE_INSTALLER_DRY_RUN "$INSTALLER_DRY_RUN"
  validate_bool_or_die OPENFLARE_INSTALLER_VERBOSE "$INSTALLER_VERBOSE"
  validate_bool_or_die OPENFLARE_INSTALLER_NON_INTERACTIVE "$INSTALLER_NON_INTERACTIVE"
  validate_bool_or_die OPENFLARE_RECONFIGURE "$INSTALLER_RECONFIGURE"
  validate_bool_or_die OPENFLARE_SKIP_DNS_CHECK "$INSTALLER_SKIP_DNS_CHECK"
  validate_bool_or_die OPENFLARE_SKIP_CLOUDFLARE_SSL_CHECK "$INSTALLER_SKIP_CLOUDFLARE_SSL_CHECK"
  validate_bool_or_die OPENFLARE_ALLOW_DISABLE_CONTAINERS_WITH_ACTIVE_WORKERS "$INSTALLER_ALLOW_DISABLE_CONTAINERS_WITH_ACTIVE_WORKERS"
  validate_bool_or_die OPENFLARE_INSTALLER_ASSUME_YES "$INSTALLER_ASSUME_YES"
  validate_bool_or_die OPENFLARE_INSTALL_DOCKER "$OPENFLARE_INSTALL_DOCKER"
  validate_bool_or_die OPENFLARE_CREATE_DNS_RECORDS "$OPENFLARE_CREATE_DNS_RECORDS"
  validate_bool_or_die OPENFLARE_ENABLE_UPDATER "$OPENFLARE_ENABLE_UPDATER"
  validate_bool_or_die OPENFLARE_ENABLE_GIT_DEPLOY "$OPENFLARE_ENABLE_GIT_DEPLOY"
  validate_bool_or_die OPENFLARE_ENABLE_BUILDS "${OPENFLARE_ENABLE_BUILDS:-0}"
  validate_stage_or_die
}

# Mirrors of_config::valid_digest_image_reference (and init-cell's
# containers-config.mjs), restricted to env-file-safe Docker reference
# grammar: lowercase registry/repository components separated by '.', '_',
# '-' or '/', an optional ':port' on the first component, an optional
# ':tag' on the last component, one '@sha256:<64 lowercase hex>' suffix, at
# most 512 bytes. Shell
# metacharacters ('$', ';', '>', '`', '|', quotes, backslash, whitespace,
# control) can never match, so a tampered persisted env value cannot
# smuggle command substitution into a shell that later sources the
# rendered .env file.
validate_digest_image_reference() {
  local value=$1
  local digest_re='^[a-z0-9]+([._-]*[a-z0-9]+)*(:[0-9]{1,5})?(/[a-z0-9]+([._-]*[a-z0-9]+)*)*(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:[0-9a-f]{64}$'
  local repo=${value%@*}
  local hostport port
  ((${#value} > 0 && ${#value} <= 512)) || return 1
  # Bash's '$' anchor also matches before a trailing newline, so reject
  # whitespace/control explicitly instead of trusting the regex alone.
  [[ $value != *[[:space:][:cntrl:]]* ]] || return 1
  [[ $value =~ $digest_re ]] || return 1
  # A ':port' exists only on the first of several components; a lone
  # component's ':suffix' is a tag ('nginx:1.2@sha256:...').
  [[ $repo == */* ]] || return 0
  hostport=${repo%%/*}
  if [[ $hostport == *:* ]]; then
    port=${hostport##*:}
    ((10#$port >= 1 && 10#$port <= 65535)) || return 1
  fi
}

# Public TCP for Standalone containers (containers-public-tcp-design). Off
# while the address is empty. Mirrors cell-controller's [standalone.public_tcp]
# checks so a bad value fails here rather than in cell-init.
validate_standalone_public_tcp_or_die() {
  local address=${OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS:-}
  local ports=${OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS:-20000-20999}
  local min max
  [[ -n $address ]] || return 0
  # Explicit opt-out marker the installer persists in .env; cell-init maps it to
  # "no [standalone.public_tcp] table" instead of treating it as an address.
  [[ $address == off ]] && return 0
  # IPv4, IPv6 or a DNS host name; no ports, schemes or whitespace.
  # IPv6 needs at least two colons, which rules out IPv4:port.
  if ! [[ $address =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] && \
    ! [[ $address =~ ^[0-9A-Fa-f]*:[0-9A-Fa-f]*:[0-9A-Fa-f:.]*$ ]] && \
    ! [[ ${#address} -le 253 && $address =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$ ]]; then
    die_input 'E_CONTAINERS_INPUT' '--standalone-public-tcp-address must be an IP address, host name or off'
  fi
  [[ $ports =~ ^([0-9]{1,5})-([0-9]{1,5})$ ]] || \
    die_input 'E_CONTAINERS_INPUT' '--standalone-public-tcp-ports must be MIN-MAX, e.g. 20000-20999'
  min=$((10#${BASH_REMATCH[1]}))
  max=$((10#${BASH_REMATCH[2]}))
  ((min >= 1024 && max <= 65535 && min <= max)) || \
    die_input 'E_CONTAINERS_INPUT' '--standalone-public-tcp-ports needs 1024 <= MIN <= MAX <= 65535'
  ((max - min + 1 <= 8192)) || \
    die_input 'E_CONTAINERS_INPUT' '--standalone-public-tcp-ports covers more than 8192 ports'
}

# Worker TCP routes (labs feature tcpIngress). Empty or `off` keeps the
# node listener off; MIN-MAX mirrors of-host's OF_TCP_INGRESS_PORTS rules
# (>= 1024, at most 8192 ports) so a bad value fails here, not at runtime.
validate_tcp_ingress_ports_or_die() {
  local ports=${OPENFLARE_TCP_INGRESS_PORTS:-}
  local min max public_min public_max
  [[ $ports == off ]] && OPENFLARE_TCP_INGRESS_PORTS='' && return 0
  [[ -n $ports ]] || return 0
  [[ $ports =~ ^([0-9]{1,5})-([0-9]{1,5})$ ]] || \
    die_input 'E_TCP_INGRESS_INPUT' '--tcp-ingress-ports must be MIN-MAX (e.g. 30000-30099) or off'
  min=$((10#${BASH_REMATCH[1]}))
  max=$((10#${BASH_REMATCH[2]}))
  ((min >= 1024 && max <= 65535 && min <= max)) || \
    die_input 'E_TCP_INGRESS_INPUT' '--tcp-ingress-ports needs 1024 <= MIN <= MAX <= 65535'
  ((max - min + 1 <= 8192)) || \
    die_input 'E_TCP_INGRESS_INPUT' '--tcp-ingress-ports covers more than 8192 ports'
  # Both pools bind host ports; an overlap would make one of them fail.
  local address=${OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS:-}
  if [[ ${OPENFLARE_ENABLE_STANDALONE_CONTAINERS:-0} == 1 && -n $address && $address != off && \
    ${OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS:-20000-20999} =~ ^([0-9]{1,5})-([0-9]{1,5})$ ]]; then
    public_min=$((10#${BASH_REMATCH[1]}))
    public_max=$((10#${BASH_REMATCH[2]}))
    ((max < public_min || min > public_max)) || \
      die_input 'E_TCP_INGRESS_INPUT' "--tcp-ingress-ports $ports overlaps --standalone-public-tcp-ports ${OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS:-20000-20999}"
  fi
}

validate_tls_bind_input_or_die() {
  local bind=${OF_TLS_BIND:-}
  [[ -n $bind ]] || return 0
  if ! ipv4_syntax_valid "$bind"; then
    die_input 'E_TLS_BIND' 'OF_TLS_BIND must be a specific IPv4 address assigned to this host (IPv6 is outside the one-click edge contract)'
  fi
  if [[ $bind == 0.0.0.0 && ${OPENFLARE_ENABLE_STANDALONE_CONTAINERS:-0} == 1 ]]; then
    die_input 'E_TLS_BIND' 'OF_TLS_BIND=0.0.0.0 conflicts with Standalone containers: the wildcard docker-proxy listener covers every present and future bridge gateway, so of-container-gateway cannot bind :80. Set OF_TLS_BIND to the host primary IPv4, or leave it unset and let the installer detect that address'
  fi
}

# The plane refuses to start on an origin it cannot use (relyingParty in
# apps/plane/src/mfa/passkeys.ts), so catch the same mistakes before writing it.
validate_console_public_origin_or_die() {
  local origin=${CONSOLE_PUBLIC_ORIGIN:-}
  [[ -n $origin ]] || return 0
  local label='[a-z0-9]([a-z0-9-]*[a-z0-9])?'
  local secure="^https://($label\\.)+[a-z]$label(:[0-9]{1,5})?/?\$"
  local local_dev="^https?://($label\\.)*localhost(:[0-9]{1,5})?/?\$"
  [[ $origin =~ $secure || $origin =~ $local_dev ]] || \
    die_input 'E_CONSOLE_ORIGIN' 'CONSOLE_PUBLIC_ORIGIN must be a bare https://<domain> origin as the browser shows it, without a path (http:// only for localhost)'
}

# Render the exact runner flag vector implied by persisted installer state.
# This string is operator-facing evidence in summaries and doctor output; the
# compose entrypoint remains the executable authority.
standalone_runner_flags_for() {
  local runtime=$1
  local enforce_quota=${2:-0}
  local flags="--runtime $runtime"
  [[ $runtime == runc ]] && flags="$flags --allow-runc-single-owner"
  [[ $enforce_quota == 1 ]] && flags="$flags --enforce-disk-quota"
  printf '%s' "$flags"
}

validate_trust_mode_input_or_die() {
  case ${OPENFLARE_TRUST_MODE:-single-owner} in
    single-owner|shared) ;;
    *) die_input 'E_TRUST_MODE' 'OPENFLARE_TRUST_MODE must be single-owner or shared' ;;
  esac
  if [[ ${OPENFLARE_TRUST_MODE:-single-owner} == shared && ${OPENFLARE_STANDALONE_RUNTIME:-runsc} == runc ]]; then
    die_input 'E_TRUST_MODE' '--standalone-runtime runc is rejected with --trust-mode shared: shared hosts require the gVisor runsc sandbox'
  fi
}

validate_containers_inputs_or_die() {
  validate_trust_mode_input_or_die
  validate_bool_or_die OPENFLARE_ENABLE_CONTAINERS "$OPENFLARE_ENABLE_CONTAINERS"
  validate_bool_or_die OPENFLARE_ENABLE_STANDALONE_CONTAINERS "${OPENFLARE_ENABLE_STANDALONE_CONTAINERS:-0}"
  if [[ ${OPENFLARE_ENABLE_STANDALONE_CONTAINERS:-0} == 1 ]]; then
    [[ $OPENFLARE_ENABLE_CONTAINERS == 1 ]] || \
      die_input 'E_CONTAINERS_INPUT' '--enable-standalone-containers requires --enable-containers (Standalone runs on the Containers cell runtime); add --enable-containers or drop --enable-standalone-containers'
    case ${OPENFLARE_STANDALONE_RUNTIME:-runsc} in
      runsc|runc) ;;
      *) die_input 'E_CONTAINERS_INPUT' 'OPENFLARE_STANDALONE_RUNTIME must be runsc or runc' ;;
    esac
    validate_standalone_public_tcp_or_die
  elif [[ -n ${OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS:-} && ${OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS:-} != off ]]; then
    die_input 'E_CONTAINERS_INPUT' '--standalone-public-tcp-address requires --enable-standalone-containers'
  fi
  [[ $OPENFLARE_ENABLE_CONTAINERS == 1 ]] || return 0
  validate_bool_or_die OPENFLARE_CONTAINER_ALLOW_RUNC_DEV "$OPENFLARE_CONTAINER_ALLOW_RUNC_DEV"
  validate_digest_image_reference "$OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE" || \
    die_input 'E_CONTAINERS_INPUT' 'OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE must be digest-pinned (repo@sha256:<64 lowercase hex>)'
  case $OPENFLARE_CONTAINER_RUNTIME in
    runsc) ;;
    runc)
      [[ $OPENFLARE_CONTAINER_ALLOW_RUNC_DEV == 1 ]] || \
        die_input 'E_CONTAINERS_INPUT' 'OPENFLARE_CONTAINER_RUNTIME=runc has no sandbox; it needs --container-allow-runc-dev and is for dev hosts only'
      ;;
    *) die_input 'E_CONTAINERS_INPUT' 'OPENFLARE_CONTAINER_RUNTIME must be runsc or runc' ;;
  esac
}


# OPENFLARE_REGISTRY is a high-trust input: it selects the registry/namespace
# every control-plane image is pulled from. Keep the accepted shape close to
# Docker's lowercase repository grammar and reject shell/dotenv metacharacters
# instead of trying to quote them after rendering.
validate_registry_inputs_or_die() {
  local value=$OPENFLARE_REGISTRY
  local registry_re='^[a-z0-9]([a-z0-9.-]{0,252}[a-z0-9])?(:[0-9]{1,5})?(/[a-z0-9]+([._-]*[a-z0-9]+)*)+$'
  local hostport port

  ((${#value} > 0 && ${#value} <= 255)) || \
    die_input 'E_REGISTRY_INPUT' 'OPENFLARE_REGISTRY must be 1..255 characters'
  [[ $value =~ $registry_re ]] || \
    die_input 'E_REGISTRY_INPUT' 'OPENFLARE_REGISTRY must be a lowercase registry/namespace prefix such as ghcr.io/becoolme or registry.example.com:5000/openflare'
  hostport=${value%%/*}
  if [[ $hostport == *:* ]]; then
    port=${hostport##*:}
    ((10#$port >= 1 && 10#$port <= 65535)) || \
      die_input 'E_REGISTRY_INPUT' 'OPENFLARE_REGISTRY registry port must be between 1 and 65535'
  fi
}

# The console forwards updater-admin traffic to this exact origin. Accept only
# an http(s) host[:port] origin: credentials, paths, queries, and fragments are
# outside the all-in-one service-discovery contract and can leak tokens or
# produce ambiguous endpoint construction.
validate_updater_url_or_die() {
  local value=$OPENFLARE_UPDATER_URL
  local url_re='^https?://[A-Za-z0-9]([A-Za-z0-9.-]{0,252}[A-Za-z0-9])?(:[0-9]{1,5})?/?$'
  local hostport port

  [[ $value =~ $url_re ]] || \
    die_input 'E_UPDATER_INPUT' 'OPENFLARE_UPDATER_URL must be an http(s) host[:port] origin such as http://updater:8790, without credentials, path, query, or fragment'
  value=${value%/}
  hostport=${value#http://}
  hostport=${hostport#https://}
  if [[ $hostport == *:* ]]; then
    port=${hostport##*:}
    ((10#$port >= 1 && 10#$port <= 65535)) || \
      die_input 'E_UPDATER_INPUT' 'OPENFLARE_UPDATER_URL port must be between 1 and 65535'
  fi
  OPENFLARE_UPDATER_URL=$value
}

validate_builds_inputs_or_die() {
  [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]] || return 0
  # An operator who never chose a registry host gets the canonical one, the
  # same default the interactive prompt offers: a bare non-interactive
  # `--reconfigure --enable-builds` (the enablement command the console
  # documents) must bootstrap end to end, and the DNS preflight either
  # provisions the record or stops the run before anything changes.
  if [[ -z ${PLANE_BUILD_REGISTRY_HOST:-} && -n ${OPENFLARE_WORKER_BASE_DOMAIN:-} ]]; then
    PLANE_BUILD_REGISTRY_HOST="registry.${OPENFLARE_WORKER_BASE_DOMAIN}"
  fi
  [[ -n ${PLANE_BUILD_REGISTRY_HOST:-} ]] || \
    die_input 'E_BUILDS_INPUT' '--enable-builds requires --build-registry-host (or a stored PLANE_BUILD_REGISTRY_HOST on reconfigure)'
  # Installs whose builds were set up by hand before the edge route existed
  # stored the registry as host:port (the old docs suggested host:5000, with
  # PLANE_BUILD_REGISTRY_HOSTNAME carrying the bare name). The registry now
  # lives on the bare host behind the HTTPS edge, so a stored port is migrated
  # away instead of failing reconfigure/upgrade; an explicit --build-registry-host
  # with a port is still refused below.
  if ! input_is_explicit PLANE_BUILD_REGISTRY_HOST && \
     [[ $PLANE_BUILD_REGISTRY_HOST =~ ^([^:/[:space:]]+):[0-9]{1,5}$ ]]; then
    log_info "PLANE_BUILD_REGISTRY_HOST: migrating stored $PLANE_BUILD_REGISTRY_HOST to ${BASH_REMATCH[1]} (the registry is now served on the HTTPS edge, port 443)"
    PLANE_BUILD_REGISTRY_HOST=${BASH_REMATCH[1]}
  fi
  normalize_hostname_or_die "$PLANE_BUILD_REGISTRY_HOST" PLANE_BUILD_REGISTRY_HOST
  PLANE_BUILD_REGISTRY_HOST=$NORMALIZED_HOSTNAME
  validate_fqdn_or_die PLANE_BUILD_REGISTRY_HOST "$PLANE_BUILD_REGISTRY_HOST"
  [[ $PLANE_BUILD_REGISTRY_HOST != "$OPENFLARE_BASE_DOMAIN" && $PLANE_BUILD_REGISTRY_HOST != "$OPENFLARE_WORKER_BASE_DOMAIN" ]] || \
    die_input 'E_HOST_CONFLICT' 'PLANE_BUILD_REGISTRY_HOST must not be an apex or worker base domain'
  [[ $PLANE_BUILD_REGISTRY_HOST != "$OPENFLARE_CONSOLE_HOST" ]] || \
    die_input 'E_HOST_CONFLICT' 'PLANE_BUILD_REGISTRY_HOST must differ from OPENFLARE_CONSOLE_HOST'
  if [[ -n ${OPENFLARE_API_HOST:-} ]]; then
    [[ $PLANE_BUILD_REGISTRY_HOST != "$OPENFLARE_API_HOST" ]] || \
      die_input 'E_HOST_CONFLICT' 'PLANE_BUILD_REGISTRY_HOST must differ from OPENFLARE_API_HOST'
  fi
  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY == 1 && -n ${OPENFLARE_GITHUB_WEBHOOK_HOST:-} ]]; then
    [[ $PLANE_BUILD_REGISTRY_HOST != "$OPENFLARE_GITHUB_WEBHOOK_HOST" ]] || \
      die_input 'E_HOST_CONFLICT' 'PLANE_BUILD_REGISTRY_HOST must differ from OPENFLARE_GITHUB_WEBHOOK_HOST'
  fi
}

validate_git_runner_settings_or_die() {
  [[ $OPENFLARE_GIT_RUNNER_ID =~ ^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$ ]] || \
    die_input 'E_GITDEPLOY_INPUT' 'OPENFLARE_GIT_RUNNER_ID must match the git-runner id shape: start alphanumeric, then letters, digits, underscore, dot, colon, or dash'
  OPENFLARE_GIT_RUNNER_COMMIT_STATUS=$(printf '%s' "$OPENFLARE_GIT_RUNNER_COMMIT_STATUS" | tr '[:upper:]' '[:lower:]')
  case $OPENFLARE_GIT_RUNNER_COMMIT_STATUS in
    0|1|false|true) ;;
    *) die_input 'E_GITDEPLOY_INPUT' 'OPENFLARE_GIT_RUNNER_COMMIT_STATUS must be 0/1 or false/true' ;;
  esac
}

# Normalizes OPENFLARE_BACKUP_AGE_RECIPIENTS to a comma-joined list of bare
# public keys (ssh key comments dropped) or dies. Mirrors the runner's
# parseAgeRecipients so a value the installer accepts is one the runner boots
# with; an identity (AGE-SECRET-KEY-...) is rejected loudly, never stored.
normalize_backup_age_recipients_or_die() {
  local input=${OPENFLARE_BACKUP_AGE_RECIPIENTS:-}
  local entry out=''
  local -a entries=()
  # read -a splits without pathname expansion: a key comment containing
  # '*' must never glob against the working directory.
  IFS=, read -r -a entries <<<"$input"
  for entry in ${entries[@]+"${entries[@]}"}; do
    entry=$(printf '%s' "$entry" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')
    [[ -n $entry ]] || continue
    if [[ $entry == AGE-SECRET-KEY-* ]]; then
      die_input 'E_BACKUP_AGE' 'OPENFLARE_BACKUP_AGE_RECIPIENTS must hold public recipients only; an age identity (AGE-SECRET-KEY-...) belongs offline, never on the host'
    fi
    if [[ $entry =~ ^age1[0-9a-z]{58,}$ ]]; then
      :
    elif [[ $entry =~ ^(ssh-ed25519|ssh-rsa)[[:space:]]+([A-Za-z0-9+/]+={0,2})([[:space:]].*)?$ ]]; then
      entry="${BASH_REMATCH[1]} ${BASH_REMATCH[2]}"
    else
      die_input 'E_BACKUP_AGE' "OPENFLARE_BACKUP_AGE_RECIPIENTS: not an age recipient: ${entry:0:24}"
    fi
    case ,$out, in
      *",$entry,"*) ;;
      *) out=${out:+$out,}$entry ;;
    esac
  done
  OPENFLARE_BACKUP_AGE_RECIPIENTS=$out
}

# Release-evidence sigstore verification knobs. The hatch is a security
# regression by deliberate operator request only: validate it as strictly as
# every other boolean so a typo fails input validation instead of silently
# behaving like 0. The path/url overrides exist for air-gap/mirror operators
# and drills; they are operator-trust inputs but still shape-checked early.
# They are also persisted and re-rendered from the env file on reconfigure,
# so a value that reached that file must pass the same grammar every run:
# plain absolute paths and a plain URL, never shell or dotenv syntax.
validate_sigstore_inputs_or_die() {
  validate_bool_or_die OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS "${OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS:-0}"
  if [[ -n ${OPENFLARE_SIGSTORE_TRUSTED_ROOT:-} ]]; then
    [[ $OPENFLARE_SIGSTORE_TRUSTED_ROOT != *[[:cntrl:]]* ]] || \
      die_input 'E_SIGSTORE_INPUT' 'OPENFLARE_SIGSTORE_TRUSTED_ROOT must not contain control characters'
    validate_absolute_env_path_or_die OPENFLARE_SIGSTORE_TRUSTED_ROOT "$OPENFLARE_SIGSTORE_TRUSTED_ROOT"
    if [[ ${INSTALLER_DRY_RUN:-0} != 1 ]]; then
      [[ -f $OPENFLARE_SIGSTORE_TRUSTED_ROOT && ! -L $OPENFLARE_SIGSTORE_TRUSTED_ROOT ]] || \
        die_input 'E_SIGSTORE_INPUT' "OPENFLARE_SIGSTORE_TRUSTED_ROOT is not a regular file: $OPENFLARE_SIGSTORE_TRUSTED_ROOT"
    fi
  fi
  if [[ -n ${OPENFLARE_COSIGN_BIN:-} ]]; then
    [[ $OPENFLARE_COSIGN_BIN != *[[:cntrl:]]* ]] || \
      die_input 'E_SIGSTORE_INPUT' 'OPENFLARE_COSIGN_BIN must not contain control characters'
    validate_absolute_env_path_or_die OPENFLARE_COSIGN_BIN "$OPENFLARE_COSIGN_BIN"
  fi
  if [[ -n ${OPENFLARE_COSIGN_URL:-} ]]; then
    validate_sigstore_cosign_url_or_die "$OPENFLARE_COSIGN_URL"
  fi
  if [[ -n ${OPENFLARE_COSIGN_SHA256:-} ]]; then
    [[ $OPENFLARE_COSIGN_SHA256 =~ ^[0-9a-f]{64}$ ]] || \
      die_input 'E_SIGSTORE_INPUT' 'OPENFLARE_COSIGN_SHA256 must be 64 lowercase hex characters'
    [[ -n ${OPENFLARE_COSIGN_URL:-} || -n ${OPENFLARE_COSIGN_BIN:-} ]] || \
      die_input 'E_SIGSTORE_INPUT' 'OPENFLARE_COSIGN_SHA256 only makes sense together with OPENFLARE_COSIGN_URL or OPENFLARE_COSIGN_BIN'
  fi
  if [[ -n ${OPENFLARE_COSIGN_URL:-} && -n ${OPENFLARE_COSIGN_BIN:-} ]]; then
    die_input 'E_SIGSTORE_INPUT' 'OPENFLARE_COSIGN_URL and OPENFLARE_COSIGN_BIN are mutually exclusive'
  fi
}

# The acme.json import is read-only input, but it carries private keys. Refuse
# symlinks, require an absolute readable regular file, and bound the size so a
# stray large file cannot be streamed into the plane container.
validate_acme_import_input_or_die() {
  local path=${OPENFLARE_IMPORT_ACME_JSON:-}
  if [[ -z $path ]]; then
    [[ ${OPENFLARE_IMPORT_ACME_JSON_DRY_RUN:-0} == 0 ]] || \
      die_input 'E_ACME_IMPORT' '--import-acme-json-dry-run requires --import-acme-json PATH'
    return 0
  fi
  [[ ${INSTALLER_STAGE:-install} == install ]] || \
    die_input 'E_ACME_IMPORT' '--import-acme-json is only supported by the install stage'
  validate_absolute_env_path_or_die OPENFLARE_IMPORT_ACME_JSON "$path"
  [[ ! -L $path ]] || die_input 'E_ACME_IMPORT' 'OPENFLARE_IMPORT_ACME_JSON must not be a symlink'
  [[ -f $path && -r $path ]] || \
    die_input 'E_ACME_IMPORT' "acme.json is not a readable regular file: $path"
  local bytes
  bytes=$(wc -c <"$path" 2>/dev/null | tr -d '[:space:]' || true)
  [[ $bytes =~ ^[0-9]+$ ]] || die_input 'E_ACME_IMPORT' "unable to size acme.json: $path"
  ((bytes > 0)) || die_input 'E_ACME_IMPORT' 'acme.json must not be empty'
  ((bytes <= 33554432)) || \
    die_input 'E_ACME_IMPORT' 'acme.json exceeds the 32 MiB installer limit'
  [[ $OPENFLARE_IMPORT_ACME_JSON_DRY_RUN == 0 || $OPENFLARE_IMPORT_ACME_JSON_DRY_RUN == 1 ]] || \
    die_input 'E_ACME_IMPORT' 'OPENFLARE_IMPORT_ACME_JSON_DRY_RUN must be 0 or 1'
}

validate_github_secret_file_or_die() {
  local label=$1
  local path=$2

  [[ ! -L $path ]] || \
    die_input 'E_GITDEPLOY_INPUT' "GitHub secret input paths must not be symlinks: $path"
  [[ -f $path && -r $path ]] || \
    die_input 'E_GITDEPLOY_INPUT' "$label is not readable: $path"
  validate_file_size_within_or_die "$label" "$path" \
    "$INSTALLER_GITHUB_SECRET_FILE_MAX_BYTES" '1 MiB' 'E_GITDEPLOY_INPUT'
  LC_ALL=C grep -q '[^[:space:]]' "$path" 2>/dev/null || \
    die_input 'E_GITDEPLOY_INPUT' "$label must not be empty: $path"
}

validate_host_change_backup_inputs_or_die() {
  case ${INSTALLER_HOST_CHANGE_BACKUP_MODE:-stop} in
    stop|live) ;;
    *) die_input 'E_HOST_CHANGE_BACKUP_MODE' "--host-change-backup must be stop or live (got ${INSTALLER_HOST_CHANGE_BACKUP_MODE:-})" ;;
  esac
  validate_bool_or_die INSTALLER_SKIP_HOST_CHANGE_BACKUP "${INSTALLER_SKIP_HOST_CHANGE_BACKUP:-0}"
}

validate_input_configuration() {
  validate_modes_or_die
  validate_host_change_backup_inputs_or_die
  validate_containers_inputs_or_die
  validate_tcp_ingress_ports_or_die
  validate_tls_bind_input_or_die
  validate_console_public_origin_or_die
  validate_registry_inputs_or_die
  validate_updater_url_or_die
  validate_loopback_port_inputs_or_die
  validate_scale_zero_inputs_or_die
  validate_service_limits_inputs_or_die
  validate_backup_timeout_inputs_or_die
  validate_compose_wait_timeout_or_die
  validate_hidden_runtime_knobs_or_die
  validate_sigstore_inputs_or_die

  [[ -n ${OPENFLARE_VERSION:-} ]] || die_input 'E_INPUT_REQUIRED' 'missing required input: OPENFLARE_VERSION' "$INSTALLER_EXIT_NOINPUT"
  validate_release_tag_or_die "$OPENFLARE_VERSION"

  [[ -n ${OPENFLARE_BASE_DOMAIN:-} ]] || die_input 'E_INPUT_REQUIRED' 'missing required input: OPENFLARE_BASE_DOMAIN' "$INSTALLER_EXIT_NOINPUT"
  normalize_hostname_or_die "$OPENFLARE_BASE_DOMAIN" OPENFLARE_BASE_DOMAIN
  OPENFLARE_BASE_DOMAIN=$NORMALIZED_HOSTNAME
  validate_fqdn_or_die OPENFLARE_BASE_DOMAIN "$OPENFLARE_BASE_DOMAIN"

  if [[ -z ${OPENFLARE_WORKER_BASE_DOMAIN:-} ]]; then
    OPENFLARE_WORKER_BASE_DOMAIN=$OPENFLARE_BASE_DOMAIN
  fi
  normalize_hostname_or_die "$OPENFLARE_WORKER_BASE_DOMAIN" OPENFLARE_WORKER_BASE_DOMAIN
  OPENFLARE_WORKER_BASE_DOMAIN=$NORMALIZED_HOSTNAME
  validate_fqdn_or_die OPENFLARE_WORKER_BASE_DOMAIN "$OPENFLARE_WORKER_BASE_DOMAIN"

  if [[ -z ${OPENFLARE_CONSOLE_HOST:-} ]]; then
    OPENFLARE_CONSOLE_HOST="console.$OPENFLARE_BASE_DOMAIN"
  fi
  normalize_hostname_or_die "$OPENFLARE_CONSOLE_HOST" OPENFLARE_CONSOLE_HOST
  OPENFLARE_CONSOLE_HOST=$NORMALIZED_HOSTNAME
  validate_fqdn_or_die OPENFLARE_CONSOLE_HOST "$OPENFLARE_CONSOLE_HOST"
  [[ $OPENFLARE_CONSOLE_HOST != "$OPENFLARE_BASE_DOMAIN" && $OPENFLARE_CONSOLE_HOST != "$OPENFLARE_WORKER_BASE_DOMAIN" ]] || \
    die_input 'E_HOST_CONFLICT' 'OPENFLARE_CONSOLE_HOST must not be an apex or worker base domain'

  if [[ -n ${OPENFLARE_API_HOST:-} ]]; then
    normalize_hostname_or_die "$OPENFLARE_API_HOST" OPENFLARE_API_HOST
    OPENFLARE_API_HOST=$NORMALIZED_HOSTNAME
    validate_fqdn_or_die OPENFLARE_API_HOST "$OPENFLARE_API_HOST"
    [[ $OPENFLARE_API_HOST != "$OPENFLARE_CONSOLE_HOST" ]] || \
      die_input 'E_HOST_CONFLICT' 'OPENFLARE_API_HOST must differ from OPENFLARE_CONSOLE_HOST'
    [[ $OPENFLARE_API_HOST != "$OPENFLARE_BASE_DOMAIN" && $OPENFLARE_API_HOST != "$OPENFLARE_WORKER_BASE_DOMAIN" ]] || \
      die_input 'E_HOST_CONFLICT' 'OPENFLARE_API_HOST must not be an apex or worker base domain'
  fi

  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY == 1 ]]; then
    if [[ -z ${OPENFLARE_GITHUB_WEBHOOK_HOST:-} ]]; then
      OPENFLARE_GITHUB_WEBHOOK_HOST="hooks.$OPENFLARE_BASE_DOMAIN"
    fi
    normalize_hostname_or_die "$OPENFLARE_GITHUB_WEBHOOK_HOST" OPENFLARE_GITHUB_WEBHOOK_HOST
    OPENFLARE_GITHUB_WEBHOOK_HOST=$NORMALIZED_HOSTNAME
    validate_fqdn_or_die OPENFLARE_GITHUB_WEBHOOK_HOST "$OPENFLARE_GITHUB_WEBHOOK_HOST"
    [[ $OPENFLARE_GITHUB_WEBHOOK_HOST != "$OPENFLARE_BASE_DOMAIN" && $OPENFLARE_GITHUB_WEBHOOK_HOST != "$OPENFLARE_WORKER_BASE_DOMAIN" ]] || \
      die_input 'E_HOST_CONFLICT' 'OPENFLARE_GITHUB_WEBHOOK_HOST must not be an apex or worker base domain'
    [[ $OPENFLARE_GITHUB_WEBHOOK_HOST != "$OPENFLARE_CONSOLE_HOST" ]] || \
      die_input 'E_HOST_CONFLICT' 'OPENFLARE_GITHUB_WEBHOOK_HOST must differ from OPENFLARE_CONSOLE_HOST'
    if [[ -n ${OPENFLARE_API_HOST:-} ]]; then
      [[ $OPENFLARE_GITHUB_WEBHOOK_HOST != "$OPENFLARE_API_HOST" ]] || \
        die_input 'E_HOST_CONFLICT' 'OPENFLARE_GITHUB_WEBHOOK_HOST must differ from OPENFLARE_API_HOST'
    fi
    # The App can also be created from the console, so installer-provided App
    # credentials are optional. Supplying any one of id/key/webhook secret
    # still requires the complete legacy tuple.
    validate_git_runner_settings_or_die
    validate_absolute_env_path_or_die OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE "$OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE"
    [[ $OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE != *,* && $OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE != *$'\n'* ]] || \
      die_input 'E_GITDEPLOY_INPUT' 'OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE must not contain commas or control characters'
    if path_is_within "$OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE" "$OPENFLARE_INSTALL_DIR" || \
       path_is_within "$OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE" "$OPENFLARE_CONFIG_ROOT"; then
      die_input 'E_GITDEPLOY_INPUT' 'OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE must stay outside the release checkout and control-plane config root'
    fi
    if [[ -n ${OPENFLARE_GITHUB_APP_ID:-} || -n ${OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH:-} || -n ${OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH:-} ]]; then
      [[ ${OPENFLARE_GITHUB_APP_ID:-} =~ ^[0-9]+$ ]] || \
        die_input 'E_GITDEPLOY_INPUT' 'OPENFLARE_GITHUB_APP_ID must be numeric when legacy App credentials are supplied'
      [[ -n ${OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH:-} ]] || \
        die_input 'E_GITDEPLOY_INPUT' 'OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH is required with OPENFLARE_GITHUB_APP_ID'
      [[ -n ${OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH:-} ]] || \
        die_input 'E_GITDEPLOY_INPUT' 'OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH is required with OPENFLARE_GITHUB_APP_ID'
      validate_absolute_env_path_or_die OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH "$OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH"
      validate_absolute_env_path_or_die OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH "$OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH"
      [[ ! -L $OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH && ! -L $OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH ]] || \
        die_input 'E_GITDEPLOY_INPUT' 'GitHub App secret input paths must not be symlinks'
      validate_github_secret_file_or_die 'GitHub App private key' "$OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH"
      validate_github_secret_file_or_die 'GitHub webhook secret' "$OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH"
      register_secret_value "$(dd if="$OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH" bs=$((INSTALLER_GITHUB_SECRET_FILE_MAX_BYTES + 1)) count=1 2>/dev/null)"
      register_secret_value "$(dd if="$OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH" bs=$((INSTALLER_GITHUB_SECRET_FILE_MAX_BYTES + 1)) count=1 2>/dev/null)"
      # Redaction is line-oriented, so a whole-file anchor can never match a
      # multi-line PEM echoed one line at a time. Register each substantial
      # line individually as well — base64 payload lines are long and unique,
      # while short armor lines are skipped to avoid over-redacting noise.
      # The stream itself is capped too: replacing the operator file after
      # validation must not turn redaction registration into an unbounded read.
      while IFS= read -r pem_line; do
        ((${#pem_line} >= 32)) && register_secret_value "$pem_line"
      done < <(dd if="$OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH" bs=$((INSTALLER_GITHUB_SECRET_FILE_MAX_BYTES + 1)) count=1 2>/dev/null)
    fi
    [[ $OPENFLARE_GIT_VERIFY_PROBE == public || $OPENFLARE_GIT_VERIFY_PROBE == off ]] || \
      die_input 'E_GITDEPLOY_INPUT' 'OPENFLARE_GIT_VERIFY_PROBE must be public or off'
    [[ $OPENFLARE_GIT_BUILDER_EGRESS == internal || $OPENFLARE_GIT_BUILDER_EGRESS == bridge ]] || \
      die_input 'E_GITDEPLOY_INPUT' 'OPENFLARE_GIT_BUILDER_EGRESS must be internal or bridge'
    [[ $OPENFLARE_GIT_BUILDER_CPUS =~ ^([1-9][0-9]*(\.[0-9]+)?|0\.[0-9]*[1-9][0-9]*)$ ]] || \
      die_input 'E_GITDEPLOY_INPUT' 'OPENFLARE_GIT_BUILDER_CPUS must be a positive decimal'
    awk -v n="$OPENFLARE_GIT_BUILDER_CPUS" 'BEGIN { exit !(n > 0 && n <= 16) }' || \
      die_input 'E_GITDEPLOY_INPUT' 'OPENFLARE_GIT_BUILDER_CPUS must be no greater than 16'
    [[ $OPENFLARE_GIT_BUILDER_MEMORY =~ ^[1-9][0-9]*[bkmgBKMG]$ ]] || \
      die_input 'E_GITDEPLOY_INPUT' 'OPENFLARE_GIT_BUILDER_MEMORY must be a Docker byte limit such as 512m or 1g'
    # Mirror the runner-side ceiling (16 GiB) so a planted or mistyped value
    # can never hand one build container effectively unbounded host memory.
    # awk doubles represent integers exactly far beyond the ceiling, so the
    # comparison is exact at the boundary and safe for absurd magnitudes.
    git_builder_memory_value=${OPENFLARE_GIT_BUILDER_MEMORY%[bkmgBKMG]}
    git_builder_memory_suffix=${OPENFLARE_GIT_BUILDER_MEMORY: -1}
    awk -v n="$git_builder_memory_value" -v s="$git_builder_memory_suffix" 'BEGIN {
      mult = (s == "b" || s == "B") ? 1 : (s == "k" || s == "K") ? 1024 : (s == "m" || s == "M") ? 1048576 : 1073741824
      exit !(n * mult <= 17179869184)
    }' || die_input 'E_GITDEPLOY_INPUT' 'OPENFLARE_GIT_BUILDER_MEMORY must be no greater than 16g'
    unset git_builder_memory_value git_builder_memory_suffix
    [[ $OPENFLARE_GIT_BUILDER_PIDS_LIMIT =~ ^[0-9]+$ && $OPENFLARE_GIT_BUILDER_PIDS_LIMIT -ge 32 && $OPENFLARE_GIT_BUILDER_PIDS_LIMIT -le 4096 ]] || \
      die_input 'E_GITDEPLOY_INPUT' 'OPENFLARE_GIT_BUILDER_PIDS_LIMIT must be an integer between 32 and 4096'
    [[ $OPENFLARE_GIT_BUILDER_TIMEOUT_MS =~ ^[0-9]+$ && $OPENFLARE_GIT_BUILDER_TIMEOUT_MS -ge 1000 && $OPENFLARE_GIT_BUILDER_TIMEOUT_MS -le 3600000 ]] || \
      die_input 'E_GITDEPLOY_INPUT' 'OPENFLARE_GIT_BUILDER_TIMEOUT_MS must be an integer between 1000 and 3600000'
  fi

  # Validate after the webhook default is materialized so host collisions are
  # checked against the exact effective management host set.
  validate_builds_inputs_or_die

  # Exact management routes must not be swallowed by the tenant wildcard.
  if host_single_label_under_domain "$OPENFLARE_CONSOLE_HOST" "$OPENFLARE_WORKER_BASE_DOMAIN"; then
    append_reserved_label "${OPENFLARE_CONSOLE_HOST%".$OPENFLARE_WORKER_BASE_DOMAIN"}"
  elif [[ $OPENFLARE_CONSOLE_HOST == *".$OPENFLARE_WORKER_BASE_DOMAIN" ]]; then
    die_input 'E_HOST_CONFLICT' 'OPENFLARE_CONSOLE_HOST must not be a multi-level name below OPENFLARE_WORKER_BASE_DOMAIN'
  fi
  if [[ -n ${OPENFLARE_API_HOST:-} ]]; then
    if host_single_label_under_domain "$OPENFLARE_API_HOST" "$OPENFLARE_WORKER_BASE_DOMAIN"; then
      append_reserved_label "${OPENFLARE_API_HOST%".$OPENFLARE_WORKER_BASE_DOMAIN"}"
    elif [[ $OPENFLARE_API_HOST == *".$OPENFLARE_WORKER_BASE_DOMAIN" ]]; then
      die_input 'E_HOST_CONFLICT' 'OPENFLARE_API_HOST must not be a multi-level name below OPENFLARE_WORKER_BASE_DOMAIN'
    fi
  fi
  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY == 1 ]]; then
    if host_single_label_under_domain "$OPENFLARE_GITHUB_WEBHOOK_HOST" "$OPENFLARE_WORKER_BASE_DOMAIN"; then
      append_reserved_label "${OPENFLARE_GITHUB_WEBHOOK_HOST%".$OPENFLARE_WORKER_BASE_DOMAIN"}"
    elif [[ $OPENFLARE_GITHUB_WEBHOOK_HOST == *".$OPENFLARE_WORKER_BASE_DOMAIN" ]]; then
      die_input 'E_HOST_CONFLICT' 'OPENFLARE_GITHUB_WEBHOOK_HOST must not be a multi-level name below OPENFLARE_WORKER_BASE_DOMAIN'
    fi
  fi
  if [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]]; then
    if host_single_label_under_domain "$PLANE_BUILD_REGISTRY_HOST" "$OPENFLARE_WORKER_BASE_DOMAIN"; then
      append_reserved_label "${PLANE_BUILD_REGISTRY_HOST%".$OPENFLARE_WORKER_BASE_DOMAIN"}"
    elif [[ $PLANE_BUILD_REGISTRY_HOST == *".$OPENFLARE_WORKER_BASE_DOMAIN" ]]; then
      die_input 'E_HOST_CONFLICT' 'PLANE_BUILD_REGISTRY_HOST must not be a multi-level name below OPENFLARE_WORKER_BASE_DOMAIN'
    fi
  fi

  normalize_reserved_labels_or_die "$PLANE_RESERVED_WORKER_LABELS"
  PLANE_RESERVED_WORKER_LABELS=$NORMALIZED_LABELS
  normalize_backup_age_recipients_or_die

  [[ -n ${OPENFLARE_ACME_EMAIL:-} ]] || die_input 'E_INPUT_REQUIRED' 'missing required input: OPENFLARE_ACME_EMAIL' "$INSTALLER_EXIT_NOINPUT"
  validate_email_or_die "$OPENFLARE_ACME_EMAIL"
  validate_https_url_or_die OPENFLARE_ACME_CA_SERVER "$OPENFLARE_ACME_CA_SERVER"
  validate_acme_test_ca_inputs_or_die
  validate_acme_import_input_or_die

  validate_cloudflare_token_or_die OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN "${OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN:-}"
  validate_cloudflare_token_or_die OPENFLARE_CLOUDFLARE_DNS_API_TOKEN "${OPENFLARE_CLOUDFLARE_DNS_API_TOKEN:-}"
  register_secret_value "$OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN"
  register_secret_value "$OPENFLARE_CLOUDFLARE_DNS_API_TOKEN"

  if [[ -n ${OPENFLARE_PUBLIC_IPV4:-} ]]; then
    validate_public_ipv4_or_die "$OPENFLARE_PUBLIC_IPV4"
  fi

  validate_absolute_env_path_or_die OPENFLARE_INSTALL_DIR "$OPENFLARE_INSTALL_DIR"
  validate_absolute_env_path_or_die OPENFLARE_CONFIG_ROOT "$OPENFLARE_CONFIG_ROOT"
  validate_absolute_env_path_or_die OPENFLARE_ENV_FILE "$OPENFLARE_ENV_FILE"
  validate_absolute_env_path_or_die OPENFLARE_TRAEFIK_STATIC_CONFIG "$OPENFLARE_TRAEFIK_STATIC_CONFIG"
  validate_absolute_env_path_or_die OPENFLARE_TRAEFIK_DYNAMIC_DIR "$OPENFLARE_TRAEFIK_DYNAMIC_DIR"
  OPENFLARE_OFCTL_PATH=${OPENFLARE_OFCTL_PATH:-/usr/local/bin/ofctl}
  validate_absolute_env_path_or_die OPENFLARE_OFCTL_PATH "$OPENFLARE_OFCTL_PATH"
  [[ ${OPENFLARE_OFCTL_PATH##*/} == ofctl ]] || \
    die_input 'E_CONFIG_PATH' 'OPENFLARE_OFCTL_PATH must name the /ofctl executable'
  [[ $OPENFLARE_OFCTL_PATH != /ofctl && $OPENFLARE_OFCTL_PATH != *:* && \
     $OPENFLARE_OFCTL_PATH != *$'\n'* ]] || \
    die_input 'E_CONFIG_PATH' 'OPENFLARE_OFCTL_PATH must have a dedicated parent directory and no colons or control characters'
  if path_is_within "$OPENFLARE_OFCTL_PATH" "$OPENFLARE_INSTALL_DIR"; then
    die_input 'E_CONFIG_PATH' 'OPENFLARE_OFCTL_PATH must be outside the exact release checkout'
  fi
  [[ $OPENFLARE_INSTALL_DIR != / && $OPENFLARE_CONFIG_ROOT != / ]] || \
    die_input 'E_CONFIG_PATH' 'install directory and config root must not be /'
  [[ ! -L $OPENFLARE_INSTALL_DIR && ! -L $OPENFLARE_CONFIG_ROOT && ! -L $OPENFLARE_ENV_FILE ]] || \
    die_input 'E_CONFIG_PATH' 'install directory, config root, and env file must not be symlinks'
  if [[ $OPENFLARE_ENV_FILE == "$OPENFLARE_TRAEFIK_STATIC_CONFIG" || \
        $OPENFLARE_ENV_FILE == "$OPENFLARE_TRAEFIK_DYNAMIC_DIR" || \
        $OPENFLARE_TRAEFIK_STATIC_CONFIG == "$OPENFLARE_TRAEFIK_DYNAMIC_DIR" ]] || \
     path_is_within "$OPENFLARE_ENV_FILE" "$OPENFLARE_TRAEFIK_DYNAMIC_DIR" || \
     path_is_within "$OPENFLARE_TRAEFIK_STATIC_CONFIG" "$OPENFLARE_TRAEFIK_DYNAMIC_DIR"; then
    die_input 'E_CONFIG_PATH' 'env file, Traefik static config, and Traefik dynamic directory must be distinct, non-nested paths'
  fi
  if path_is_within "$OPENFLARE_CONFIG_ROOT" "$OPENFLARE_INSTALL_DIR"; then
    die_input 'E_CONFIG_PATH' 'OPENFLARE_CONFIG_ROOT must be outside the exact release checkout'
  fi
  if [[ $OPENFLARE_ENV_FILE == "$OPENFLARE_CONFIG_ROOT" ]] ||      ! path_is_within "$OPENFLARE_ENV_FILE" "$OPENFLARE_CONFIG_ROOT"; then
    die_input 'E_CONFIG_PATH' 'OPENFLARE_ENV_FILE must be inside OPENFLARE_CONFIG_ROOT so the updater container can read and atomically replace it'
  fi
  if path_is_within "$OPENFLARE_ENV_FILE" "$OPENFLARE_INSTALL_DIR" || \
     path_is_within "$OPENFLARE_TRAEFIK_STATIC_CONFIG" "$OPENFLARE_INSTALL_DIR" || \
     path_is_within "$OPENFLARE_TRAEFIK_DYNAMIC_DIR" "$OPENFLARE_INSTALL_DIR"; then
    die_input 'E_CONFIG_PATH' 'generated env/Traefik configuration must be outside the exact release checkout'
  fi

  if [[ $OPENFLARE_ACME_CA_SERVER == *' '* ]]; then
    die_input 'E_URL' 'OPENFLARE_ACME_CA_SERVER must not contain whitespace'
  fi
}
