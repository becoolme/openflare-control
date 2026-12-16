# shellcheck shell=bash
# Linux platform, dependency, Docker, network, clock, firewall, and port preflight.

if [[ -n ${OPENFLARE_INSTALL_PREFLIGHT_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_PREFLIGHT_SH=1

DOCKER_INSTALL_DEFERRED=0
# Docker's published Debian/Ubuntu repository signing key. The installer runs as
# root and feeds APT from this key, so transport integrity alone is not enough:
# the downloaded key must be exactly this primary-key fingerprint.
DOCKER_APT_REPOSITORY_KEY_FINGERPRINT='9DC858229FC7DD38854AE2D88D81803C0EBFCD88'

preflight_os_arch() {
  local kernel machine
  kernel=$(uname -s 2>/dev/null || printf 'unknown')
  machine=$(uname -m 2>/dev/null || printf 'unknown')

  [[ $kernel == Linux ]] || die_unavailable 'E_PREFLIGHT_OS' "unsupported operating system: $kernel (first release supports Linux only)"
  case $machine in
    x86_64|amd64|aarch64|arm64) ;;
    *) die_unavailable 'E_PREFLIGHT_ARCH' "unsupported architecture: $machine (supported: linux/amd64, linux/arm64)" ;;
  esac
}

preflight_identity() {
  if [[ ${EUID:-$(id -u)} == 0 ]]; then
    return 0
  fi
  if command_exists sudo; then
    die_unavailable 'E_PREFLIGHT_ROOT' 'run as root, or invoke through sudo with the installer environment preserved (sudo -E)'
  fi
  die_unavailable 'E_PREFLIGHT_ROOT' 'root privileges are required'
}

preflight_required_commands() {
  local missing=()
  local cmd
  for cmd in uname id git curl openssl awk sed grep tail date df tr cat cp mv chmod mkdir find stat dd; do
    command_exists "$cmd" || missing+=("$cmd")
  done

  if ((${#missing[@]})); then
    local joined
    joined=$(printf '%s ' "${missing[@]}")
    die_unavailable 'E_PREFLIGHT_DEPENDENCY' "missing required command(s): ${joined% }"
  fi
  if ! command_exists perl && ! command_exists python3; then
    die_unavailable 'E_PREFLIGHT_DEPENDENCY' 'perl or python3 is required for atomic directory fsync, bounded execution, and controlled Docker execution'
  fi

  if ! installer_system_ca_bundle_path >/dev/null 2>&1; then
    die_unavailable 'E_PREFLIGHT_DEPENDENCY' 'CA certificate bundle not found; install ca-certificates'
  fi
}

preflight_memory_disk() {
  local mem_kib=''
  if [[ -r /proc/meminfo ]]; then
    mem_kib=$(awk '/^MemTotal:/ {print $2; exit}' /proc/meminfo 2>/dev/null)
  fi
  [[ $mem_kib =~ ^[0-9]+$ ]] || die_unavailable 'E_PREFLIGHT_RESOURCE' 'unable to determine system memory'
  if ((mem_kib < 1048576)); then
    die_unavailable 'E_PREFLIGHT_RESOURCE' 'at least 1 GiB memory is required'
  fi
  if ((mem_kib < 2097152)); then
    log_warn 'less than 2 GiB memory is available'
  fi

  preflight_disk_for_path "$OPENFLARE_INSTALL_DIR"
  preflight_disk_for_path "$OPENFLARE_CONFIG_ROOT"
}

preflight_existing_parent() {
  local path=$1
  while [[ ! -e $path && $path != / ]]; do
    path=${path%/*}
    [[ -n $path ]] || path=/
  done
  printf '%s' "$path"
}

preflight_disk_for_path() {
  local target=$1
  local parent free_kib
  parent=$(preflight_existing_parent "$target")
  free_kib=$(df -Pk "$parent" 2>/dev/null | awk 'NR==2 {print $4; exit}')
  [[ $free_kib =~ ^[0-9]+$ ]] || die_unavailable 'E_PREFLIGHT_RESOURCE' "unable to determine free disk space for $target"
  if ((free_kib < 10485760)); then
    die_unavailable 'E_PREFLIGHT_RESOURCE' "at least 10 GiB free disk space is required below $parent"
  fi
}

preflight_container_environment() {
  local virt=''
  if command_exists systemd-detect-virt; then
    virt=$(systemd-detect-virt 2>/dev/null || true)
  fi
  if [[ -n $virt && $virt != none ]]; then
    log_warn "virtualization/container environment detected: $virt"
  elif [[ -f /.dockerenv ]]; then
    log_warn 'container environment detected'
  fi
}

preflight_http_connectivity() {
  local name=$1
  local url=$2
  local server_name=${3:-}
  # Trust scope: 'system' (default) verifies against system roots only;
  # 'acme' adds the staged ACME CA and is reserved for the ACME server probe.
  local ca_scope=${4:-system}
  local err="$INSTALLER_TMPDIR/http-connectivity.err"
  local status=''
  local -a curl_args=()

  installer_prepare_tls_ca_bundle_or_die
  if [[ $ca_scope == acme ]]; then
    curl_args=("${INSTALLER_ACME_CURL_CA_ARGS[@]}")
  else
    curl_args=("${INSTALLER_CURL_CA_ARGS[@]}")
  fi
  if [[ -n $server_name ]]; then
    installer_acme_ca_curl_target_or_die "$url" "$server_name"
    url=$INSTALLER_ACME_CURL_URL
    if [[ -n $INSTALLER_ACME_CURL_CONNECT_TO ]]; then
      curl_args+=(--connect-to "$INSTALLER_ACME_CURL_CONNECT_TO")
    fi
  fi

  : >"$err"
  if ! status=$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 5 --max-time 12 "${curl_args[@]}" "$url" 2>"$err"); then
    status=000
  fi
  if [[ $status == 000 ]]; then
    log_verbose "connectivity error for $name: $(tr '\n' ' ' <"$err")"
    die_unavailable 'E_PREFLIGHT_NETWORK' "unable to reach $name over HTTPS"
  fi
  log_verbose "$name HTTPS connectivity status: $status"
}

preflight_network_endpoints() {
  preflight_http_connectivity GitHub 'https://github.com/'
  preflight_http_connectivity GHCR 'https://ghcr.io/v2/'
  preflight_http_connectivity 'Cloudflare API' 'https://api.cloudflare.com/client/v4/'
  preflight_http_connectivity 'ACME CA' "$OPENFLARE_ACME_CA_SERVER" "${OPENFLARE_ACME_CA_SERVER_NAME:-}" acme
  if [[ ! -x $(command -v docker 2>/dev/null) && $OPENFLARE_INSTALL_DOCKER == 1 ]]; then
    preflight_http_connectivity Docker 'https://download.docker.com/'
  fi
}

preflight_clock() {
  local headers http_date remote_epoch local_epoch diff err
  err="$INSTALLER_TMPDIR/clock.err"
  installer_prepare_tls_ca_bundle_or_die
  headers=$(curl -sS -I --connect-timeout 5 --max-time 10 "${INSTALLER_CURL_CA_ARGS[@]}" 'https://github.com/' 2>"$err") || \
    die_unavailable 'E_PREFLIGHT_CLOCK' 'unable to verify system clock against GitHub HTTPS Date header'
  # No early exit in awk: exiting after the first match SIGPIPEs tr under
  # pipefail on exactly the wrong scheduling (observed intermittently on a
  # Linux host). Consume the whole stream and print only the first hit.
  http_date=$(printf '%s\n' "$headers" | tr -d '\r' | awk 'tolower($1)=="date:" && !found {sub(/^[^:]*:[[:space:]]*/,""); print; found=1}')
  [[ -n $http_date ]] || die_unavailable 'E_PREFLIGHT_CLOCK' 'GitHub response did not contain a Date header'
  remote_epoch=$(date -u -d "$http_date" +%s 2>/dev/null) || \
    die_unavailable 'E_PREFLIGHT_CLOCK' 'unable to parse remote Date header'
  local_epoch=$(date -u +%s)
  diff=$((local_epoch - remote_epoch))
  ((diff < 0)) && diff=$((-diff))
  if ((diff > 300)); then
    die_unavailable 'E_PREFLIGHT_CLOCK' "system clock differs from remote time by ${diff}s; correct NTP before installing"
  fi
}

docker_repo_identity() {
  if [[ ! -r /etc/os-release ]]; then
    return 1
  fi
  (
    # shellcheck disable=SC1091
    . /etc/os-release
    printf '%s|%s' "${ID:-}" "${VERSION_CODENAME:-${UBUNTU_CODENAME:-}}"
  )
}

# Print primary-key fingerprints only. gpg emits one fpr record after each
# pub and another after each sub; matching any fpr indiscriminately would let
# an attacker satisfy the pin with a subkey while replacing the primary key.
docker_apt_primary_key_fingerprints() {
  awk -F: '
    $1 == "pub" { primary = 1; next }
    $1 == "sub" { primary = 0; next }
    $1 == "fpr" && primary { print $10 }
  '
}

verify_docker_apt_key_or_die() {
  local key_file=$1
  local err="$INSTALLER_TMPDIR/docker-repository-key.gpg.err"
  local gpg_home="$INSTALLER_TMPDIR/docker-repository-key.gnupg"
  local key_output key_rc=0 fingerprints fingerprint_count fingerprint

  command_exists gpg || \
    die_unavailable 'E_DOCKER_INSTALL' 'gpg is required to verify the Docker APT repository key fingerprint'
  # Keep even the parser's homedir inside the installer workspace: inspecting a
  # key must never create or trust state in root's normal ~/.gnupg.
  mkdir -p -- "$gpg_home" 2>/dev/null || \
    die_unavailable 'E_DOCKER_INSTALL' 'unable to create the isolated Docker key inspection workspace'
  chmod 700 "$gpg_home" 2>/dev/null || \
    die_unavailable 'E_DOCKER_INSTALL' 'unable to secure the isolated Docker key inspection workspace'
  key_output=$(gpg --homedir "$gpg_home" --batch --show-keys --with-colons "$key_file" 2>"$err") || key_rc=$?
  if ((key_rc != 0)); then
    print_file_tail_sanitized "$err" 20 >&2
    die_unavailable 'E_DOCKER_INSTALL' 'unable to parse the downloaded Docker APT repository key'
  fi
  fingerprints=$(printf '%s\n' "$key_output" | docker_apt_primary_key_fingerprints)
  fingerprint_count=$(printf '%s\n' "$fingerprints" | sed '/^$/d' | wc -l | tr -d ' ')
  [[ $fingerprint_count == 1 ]] || \
    die_unavailable 'E_DOCKER_INSTALL' "downloaded Docker APT repository keyring has $fingerprint_count primary keys; exactly one is required"
  fingerprint=$(printf '%s\n' "$fingerprints" | sed '/^$/d' | head -n 1)
  [[ $fingerprint =~ ^[0-9A-F]{40}$ ]] || \
    die_unavailable 'E_DOCKER_INSTALL' 'downloaded Docker APT repository key has a malformed primary-key fingerprint'
  if [[ $fingerprint != "$DOCKER_APT_REPOSITORY_KEY_FINGERPRINT" ]]; then
    die_unavailable 'E_DOCKER_INSTALL' \
      "Docker APT repository key fingerprint mismatch: downloaded $fingerprint, expected $DOCKER_APT_REPOSITORY_KEY_FINGERPRINT; refusing to install Docker"
  fi
  log_verbose 'Docker APT repository key fingerprint verified'
}

install_docker_debian_like() {
  local identity distro codename keyring repo_file repo_line
  identity=$(docker_repo_identity 2>/dev/null || printf '|')
  distro=${identity%%|*}
  codename=${identity#*|}

  case $distro in
    debian|ubuntu) ;;
    *)
      die_unavailable 'E_DOCKER_INSTALL' 'Docker is not installed and automatic installation supports only Debian/Ubuntu'
      ;;
  esac
  [[ $codename =~ ^[a-z0-9]+$ ]] || \
    die_unavailable 'E_DOCKER_INSTALL' 'unable to determine a supported Debian/Ubuntu release codename'

  keyring=/etc/apt/keyrings/docker.asc
  repo_file=/etc/apt/sources.list.d/docker.list
  local deb_arch
  case $(uname -m 2>/dev/null || printf unknown) in
    x86_64|amd64) deb_arch=amd64 ;;
    aarch64|arm64) deb_arch=arm64 ;;
    *) die_unavailable 'E_DOCKER_INSTALL' "automatic Docker installation does not support architecture: $(uname -m 2>/dev/null || printf unknown)" ;;
  esac
  repo_line="deb [arch=$deb_arch signed-by=$keyring] https://download.docker.com/linux/$distro $codename stable"

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would install Docker CE and compose plugin for $distro/$codename"
    DOCKER_INSTALL_DEFERRED=1
    return 0
  fi

  ensure_dir /etc/apt/sources.list.d 0755
  run_cmd env DEBIAN_FRONTEND=noninteractive apt-get update
  run_cmd env DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl gnupg

  if [[ -e $repo_file ]] && [[ $(cat "$repo_file" 2>/dev/null) != "$repo_line" ]]; then
    die_unavailable 'E_DOCKER_INSTALL' "$repo_file already exists with different contents; configure Docker manually"
  fi

  local downloaded_key="$INSTALLER_TMPDIR/docker-repository.asc"
  local key_download="$downloaded_key.download"
  local key_err="$INSTALLER_TMPDIR/docker-repository-key.curl.err"
  local key_rc=0
  installer_prepare_tls_ca_bundle_or_die
  installer_curl_download_capped "https://download.docker.com/linux/$distro/gpg" \
    "$key_download" 65536 "$key_err" curl \
    -fsSL --connect-timeout 5 --max-time 20 --max-filesize 65536 \
    "${INSTALLER_CURL_CA_ARGS[@]}" || key_rc=$?
  if ((key_rc == 63)); then
    rm -f -- "$key_download"
    die_unavailable 'E_DOCKER_INSTALL' 'Docker APT repository key exceeded the 64 KiB installer bound'
  fi
  if ((key_rc != 0)); then
    rm -f -- "$key_download"
    print_file_tail_sanitized "$key_err" 20 >&2
    die_unavailable 'E_DOCKER_INSTALL' 'unable to download Docker APT repository key'
  fi
  mv -f -- "$key_download" "$downloaded_key" 2>/dev/null || \
    die_unavailable 'E_DOCKER_INSTALL' 'unable to stage Docker APT repository key in the installer workspace'
  verify_docker_apt_key_or_die "$downloaded_key"
  ensure_dir /etc/apt/keyrings 0755
  if [[ -e $keyring ]] && ! cmp -s "$downloaded_key" "$keyring"; then
    die_unavailable 'E_DOCKER_INSTALL' "$keyring already exists with different contents; configure Docker manually"
  fi
  atomic_copy_file "$downloaded_key" "$keyring" 0644
  atomic_write_text "$repo_file" 0644 "$repo_line"$'\n'

  run_cmd env DEBIAN_FRONTEND=noninteractive apt-get update
  run_cmd env DEBIAN_FRONTEND=noninteractive apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

  if command_exists systemctl && [[ -d /run/systemd/system ]]; then
    run_cmd systemctl enable --now docker
  fi
}

verify_docker_installation() {
  local err info version major minor engine_version engine_major
  err="$INSTALLER_TMPDIR/docker-info.err"
  if ! info=$(installer_controlled_docker info 2>"$err"); then
    print_file_tail_sanitized "$err" 20 >&2
    die_unavailable 'E_DOCKER' 'Docker daemon is not running or is not accessible'
  fi

  # compose uses bind create_host_path:false for installer-rendered Traefik
  # configuration. Docker honored that semantics reliably only from Engine
  # v23 onward; older engines can silently create missing host paths instead
  # of failing closed. Parse the server version explicitly rather than
  # inferring engine capability from the CLI or Compose plugin versions.
  engine_version=$(installer_controlled_docker version --format '{{.Server.Version}}' 2>/dev/null | head -n 1 || printf '')
  if [[ -z $engine_version ]]; then
    engine_version=$(printf '%s\n' "$info" | sed -n 's/^Server Version:[[:space:]]*//p' | head -n 1)
  fi
  if [[ $engine_version =~ ^v?([0-9]+)\.([0-9]+)(\.[0-9]+)? ]]; then
    engine_major=${BASH_REMATCH[1]}
    if ((engine_major < 23)); then
      die_unavailable 'E_DOCKER_ENGINE' "Docker Engine v23+ is required for compose bind create_host_path:false semantics; found: $engine_version"
    fi
  else
    die_unavailable 'E_DOCKER_ENGINE' "unable to parse Docker Engine server version: ${engine_version:-unknown}"
  fi

  if ! version=$(installer_controlled_docker compose version 2>/dev/null | head -n 1); then
    die_unavailable 'E_DOCKER_COMPOSE' 'Docker Compose plugin is not available'
  fi
  if [[ $version =~ ^Docker\ Compose\ version\ v?([0-9]+)\.([0-9]+)(\.[0-9]+)? ]]; then
    major=${BASH_REMATCH[1]}
    minor=${BASH_REMATCH[2]}
    if ((major < 2 || (major == 2 && minor < 20))); then
      die_unavailable 'E_DOCKER_COMPOSE' "Docker Compose v2.20+ is required; found: $version"
    fi
  else
    die_unavailable 'E_DOCKER_COMPOSE' "unable to parse Docker Compose version: $version"
  fi
  log_verbose "Docker Engine: $engine_version"
  log_verbose "Docker Compose: $version"
}

preflight_docker() {
  if ! command_exists docker; then
    if [[ $INSTALLER_STAGE == preflight ]]; then
      die_unavailable 'E_DOCKER' 'Docker is not installed; preflight does not mutate the host'
    fi
    if [[ $OPENFLARE_INSTALL_DOCKER == 1 ]]; then
      install_docker_debian_like
    else
      die_unavailable 'E_DOCKER' 'Docker is not installed; install Docker with Compose v2.20+ or pass --install-docker on supported Debian/Ubuntu'
    fi
  fi

  if [[ $DOCKER_INSTALL_DEFERRED == 1 ]]; then
    return 0
  fi
  verify_docker_installation
}

preflight_firewall() {
  local status
  if command_exists ufw; then
    status=$(ufw status 2>/dev/null || true)
    if printf '%s\n' "$status" | grep -qi '^Status: active'; then
      if ! printf '%s\n' "$status" | awk '
        toupper($2) ~ /^ALLOW/ {
          split($1, ports, ",")
          for (i in ports) {
            sub(/\/tcp$/, "", ports[i])
            allowed[ports[i]]=1
          }
        }
        END { exit(allowed[80] && allowed[443] ? 0 : 1) }
      '; then
        die_unavailable 'E_PREFLIGHT_FIREWALL' 'ufw is active and does not clearly allow inbound tcp/80 and tcp/443'
      fi
    fi
  elif command_exists firewall-cmd && firewall-cmd --state >/dev/null 2>&1; then
    if ! firewall-cmd --query-port=80/tcp >/dev/null 2>&1 || ! firewall-cmd --query-port=443/tcp >/dev/null 2>&1; then
      die_unavailable 'E_PREFLIGHT_FIREWALL' 'firewalld is active and does not allow inbound tcp/80 and tcp/443'
    fi
  else
    log_verbose 'no supported host firewall manager detected; external security-group rules cannot be introspected'
  fi
}

port_in_use() {
  local port=$1
  local proto=${2:-tcp}
  local hex files
  printf -v hex '%04X' "$port"

  case $proto in
    tcp)
      {
        cat /proc/net/tcp /proc/net/tcp6 2>/dev/null || true
      } | awk -v hex="$hex" '
        $4 == "0A" {
          split($2, local_address, ":")
          if (local_address[2] == hex) found=1
        }
        END { exit(found ? 0 : 1) }
      '
      ;;
    udp)
      # UDP has no LISTEN state in procfs: a local-entry port means the
      # datagram socket is bound, regardless of whether it is connected.
      {
        cat /proc/net/udp /proc/net/udp6 2>/dev/null || true
      } | awk -v hex="$hex" '
        NR > 1 {
          split($2, local_address, ":")
          if (local_address[2] == hex) found=1
        }
        END { exit(found ? 0 : 1) }
      '
      ;;
    *)
      return 2
      ;;
  esac
}

openflare_project_owns_port() {
  local host_port=$1
  local container_port=${2:-$1}
  local proto=${3:-tcp}
  command_exists docker || return 1
  installer_controlled_docker ps --filter label=com.docker.compose.project=openflare-all-in-one --format '{{.Ports}}' 2>/dev/null | \
    grep -q ":${host_port}->${container_port}/${proto}"
}

print_port_diagnostics() {
  local port=$1
  local proto=${2:-tcp}
  local ss_flag=-ltnp
  [[ $proto == udp ]] && ss_flag=-lunp
  if command_exists ss; then
    ss "$ss_flag" 2>/dev/null | grep -E "[:.]${port}[[:space:]]" | head -n 5 >&2 || true
  elif command_exists netstat; then
    netstat -ltnp 2>/dev/null | grep -E "[:.]${port}[[:space:]]" | head -n 5 >&2 || true
  fi
}

preflight_one_published_port() {
  local host_port=$1
  local container_port=$2
  local proto=$3
  local service=$4

  if port_in_use "$host_port" "$proto"; then
    # A port already owned by the openflare-all-in-one compose project is
    # proof of an existing same-project installation, not a conflict: the
    # compose project name is fixed, so re-running the installer reconciles
    # that same stack. Only foreign port owners are fatal. Host/container
    # ports differ for worker-dns and can differ for of-host through OF_PORT.
    if openflare_project_owns_port "$host_port" "$container_port" "$proto" || \
       { [[ $service == of-host ]] && openflare_project_has_service of-ingress-loopback; }; then
      log_verbose "$proto/$host_port ($service) is owned by the existing OpenFlare compose project"
      return 0
    fi
    print_port_diagnostics "$host_port" "$proto"
    die_unavailable 'E_PORT_BUSY' "$proto/$host_port required by $service is already in use"
  fi
}

preflight_ports() {
  local of_host_port=${OF_PORT:-8080}
  local worker_dns_port=${WORKERS_DNS_PORT:-15353}

  # The installer contract keeps plane/console on fixed host ports. Compose's
  # PLANE_BIND/CONSOLE_BIND (and OF_BIND) select the bind address only; they
  # do not select another port. OF_PORT and WORKERS_DNS_PORT are the only
  # compose-supported port overrides, and validation renders them into the
  # installer-owned env file so this preflight checks the actual model.
  validate_host_port_or_die OF_PORT "$of_host_port"
  validate_host_port_or_die WORKERS_DNS_PORT "$worker_dns_port"

  preflight_one_published_port 80 80 tcp traefik
  preflight_one_published_port 443 443 tcp traefik
  preflight_one_published_port 8787 8787 tcp plane
  preflight_one_published_port 8788 8788 tcp console
  preflight_one_published_port "$of_host_port" 8080 tcp of-host
  preflight_one_published_port "$worker_dns_port" 5353 tcp worker-dns
  preflight_one_published_port "$worker_dns_port" 5353 udp worker-dns
}

# Containers (opt-in). Fails closed: the sandbox runtime must already be
# registered with dockerd, and every host-netns listener the overlay moves
# onto the host must be free (or already ours).
INSTALLER_CONTAINERS_HOST_PORT=18080
INSTALLER_CONTAINERS_SUBNET=172.31.42.0/24

openflare_project_has_service() {
  command_exists docker || return 1
  [[ -n $(installer_controlled_docker ps -q \
    --filter label=com.docker.compose.project=openflare-all-in-one \
    --filter "label=com.docker.compose.service=$1" 2>/dev/null) ]]
}

# Docker project quotas are enforced by the filesystem below the Docker data
# root, not by Docker alone. The installer runs on the host, so resolve the
# longest matching host mount in /proc/mounts and require XFS project quota
# mount options. The mount file is an indirection for the no-root unit tests.
standalone_mount_unescape() {
  local value=$1
  value=${value//\\040/ }
  value=${value//\\011/$'\t'}
  value=${value//\\012/$'\n'}
  value=${value//\\134/\\}
  printf '%s' "$value"
}

standalone_mount_entry_for_path() {
  local path=$1
  local mounts_file=${INSTALLER_STANDALONE_MOUNTS_FILE:-/proc/mounts}
  local source target_raw fstype options rest target best_len=-1

  STANDALONE_MOUNT_FSTYPE=''
  STANDALONE_MOUNT_OPTIONS=''
  STANDALONE_MOUNT_TARGET=''
  [[ $path == /* && -r $mounts_file ]] || return 1
  while IFS=' ' read -r source target_raw fstype options rest; do
    [[ -n ${target_raw:-} && -n ${fstype:-} && -n ${options:-} ]] || continue
    target=$(standalone_mount_unescape "$target_raw")
    local matches=1
    if [[ $target == / ]]; then
      matches=0
    elif [[ $path == "$target" || $path == "$target/"* ]]; then
      matches=0
    fi
    if ((matches == 0 && ${#target} > best_len)); then
      best_len=${#target}
      STANDALONE_MOUNT_FSTYPE=$fstype
      STANDALONE_MOUNT_OPTIONS=$options
      STANDALONE_MOUNT_TARGET=$target
    fi
  done <"$mounts_file"
  ((best_len >= 0))
}

standalone_mount_option_present() {
  case ",$1," in
    *",$2,"*) return 0 ;;
  esac
  return 1
}

# Returns 0 only when the Docker data root is positively on XFS mounted with
# project quotas. Every unknown or negative answer returns 1 with a human
# reason in STANDALONE_DISK_QUOTA_DETAIL; the caller decides whether that is a
# single-owner warning or a shared-host hard failure.
standalone_probe_docker_disk_quota() {
  local root
  STANDALONE_DISK_QUOTA_DETAIL=''
  root=$(installer_controlled_docker info --format '{{.DockerRootDir}}' 2>/dev/null | head -n 1) || root=''
  if [[ $root != /* || $root == *$'\n'* || $root == *$'\r'* ]]; then
    STANDALONE_DISK_QUOTA_DETAIL='unable to determine the Docker data root'
    return 1
  fi
  # Docker sometimes points DockerRootDir through a symlinked data directory.
  # Quotas belong to the physical backing mount, so canonicalize when the
  # directory exists; in unit-test fixtures the path need not exist.
  if [[ -d $root ]]; then
    local physical_root
    physical_root=$(CDPATH= cd -P -- "$root" 2>/dev/null && pwd -P) || physical_root=''
    [[ -n $physical_root ]] && root=$physical_root
  fi
  if ! standalone_mount_entry_for_path "$root"; then
    STANDALONE_DISK_QUOTA_DETAIL="unable to determine the filesystem below Docker data root $root"
    return 1
  fi
  if [[ $STANDALONE_MOUNT_FSTYPE != xfs ]]; then
    STANDALONE_DISK_QUOTA_DETAIL="Docker data root $root uses $STANDALONE_MOUNT_FSTYPE, not XFS with pquota"
    return 1
  fi
  if ! standalone_mount_option_present "$STANDALONE_MOUNT_OPTIONS" pquota && \
     ! standalone_mount_option_present "$STANDALONE_MOUNT_OPTIONS" prjquota; then
    STANDALONE_DISK_QUOTA_DETAIL="Docker data root $root is XFS but is not mounted with pquota"
    return 1
  fi
  STANDALONE_DISK_QUOTA_DETAIL="Docker data root $root is XFS with project quotas"
  return 0
}

preflight_containers() {
  [[ ${OPENFLARE_ENABLE_CONTAINERS:-0} == 1 ]] || return 0
  if [[ ${DOCKER_INSTALL_DEFERRED:-0} == 1 ]]; then
    die_unavailable 'E_CONTAINERS_RUNTIME' 'Containers needs Docker with gVisor (runsc) registered before install; install Docker and runsc first, then re-run'
  fi
  local runtimes
  runtimes=$(installer_controlled_docker info --format '{{json .Runtimes}}' 2>/dev/null || true)
  if [[ $runtimes != *"\"$OPENFLARE_CONTAINER_RUNTIME\""* ]]; then
    die_unavailable 'E_CONTAINERS_RUNTIME' "Docker has no '$OPENFLARE_CONTAINER_RUNTIME' runtime registered; install gVisor, run 'runsc install -- --network=host', then 'systemctl reload docker' (see the Containers guide)"
  fi
  if [[ $OPENFLARE_CONTAINER_RUNTIME == runsc && $runtimes != *'--network=host'* ]]; then
    die_unavailable 'E_CONTAINERS_RUNTIME' "Docker's runsc runtime must be registered with '--network=host' so tenant containers share the interceptor sidecar network namespace; reinstall it with 'runsc install -- --network=host', then reload docker"
  fi
  # Standalone containers pick their own runtime. single-owner installs prefer
  # runsc but may fall back to runc when the operator did not explicitly choose
  # a runtime; shared installs never fall back and validation has already
  # rejected an explicit runc selection.
  if [[ ${OPENFLARE_ENABLE_STANDALONE_CONTAINERS:-0} == 1 ]]; then
    local standalone_runtime=${OPENFLARE_STANDALONE_RUNTIME:-runsc}
    local trust_mode=${OPENFLARE_TRUST_MODE:-single-owner}
    if [[ $runtimes != *"\"$standalone_runtime\""* ]]; then
      if [[ $standalone_runtime == runsc && $trust_mode == single-owner ]] && \
         ! input_is_explicit OPENFLARE_STANDALONE_RUNTIME; then
        if [[ $runtimes == *'"runc"'* ]]; then
          OPENFLARE_STANDALONE_RUNTIME=runc
          INSTALLER_STANDALONE_RUNTIME_FALLBACK=1
          standalone_runtime=runc
          log_warn 'gVisor runsc is not registered; single-owner Standalone containers will use runc without a sandbox'
        else
          die_unavailable 'E_CONTAINERS_RUNTIME' 'Docker has neither runsc nor runc registered for Standalone containers; install Docker with runc or gVisor runsc'
        fi
      elif [[ $trust_mode == shared ]]; then
        die_unavailable 'E_CONTAINERS_RUNTIME' 'shared trust mode requires Docker with gVisor runsc registered for Standalone containers; install runsc before continuing'
      else
        die_unavailable 'E_CONTAINERS_RUNTIME' "Docker has no '$standalone_runtime' runtime registered for Standalone containers; install gVisor, run 'runsc install -- --network=host', then 'systemctl reload docker' (or pass --standalone-runtime runc on a single-owner host)"
      fi
    fi

    INSTALLER_STANDALONE_ENFORCE_DISK_QUOTA=0
    if standalone_probe_docker_disk_quota; then
      INSTALLER_STANDALONE_ENFORCE_DISK_QUOTA=1
    elif [[ $trust_mode == shared ]]; then
      die_unavailable 'E_CONTAINERS_DISK_QUOTA' "shared trust mode requires enforced container disk quotas: $STANDALONE_DISK_QUOTA_DETAIL; move the Docker data root to XFS mounted with pquota and re-run the installer"
    else
      log_warn "container diskMb is not enforced: $STANDALONE_DISK_QUOTA_DETAIL"
    fi
  fi
  local socket=${INSTALLER_DOCKER_SOCKET_PATH:-/var/run/docker.sock}
  [[ -S $socket ]] || \
    die_unavailable 'E_CONTAINERS_DOCKER_SOCKET' "Containers needs the local Docker socket at $socket"
  INSTALLER_DOCKER_SOCKET_GID=$(stat -c %g "$socket" 2>/dev/null || true)
  [[ $INSTALLER_DOCKER_SOCKET_GID =~ ^[0-9]+$ ]] || \
    die_unavailable 'E_CONTAINERS_DOCKER_SOCKET' "cannot read the group id of $socket"

  # of-host and its sidecars join the host network namespace: their
  # loopback listeners become host listeners.
  if ! openflare_project_has_service of-host || ! openflare_project_has_service of-container-agent; then
    local port
    for port in 9090 9091 9493 9494 9495 19543 "$INSTALLER_CONTAINERS_HOST_PORT"; do
      if port_in_use "$port" tcp; then
        print_port_diagnostics "$port" tcp
        die_unavailable 'E_PORT_BUSY' "tcp/$port is needed on the host by the Containers cell (host network) and is already in use"
      fi
    done
  fi

  if command_exists ufw && ufw status 2>/dev/null | grep -qi '^Status: active'; then
    if ! ufw status 2>/dev/null | grep -Eq "^${INSTALLER_CONTAINERS_HOST_PORT}(/tcp)?[[:space:]]+ALLOW"; then
      die_unavailable 'E_PREFLIGHT_FIREWALL' "ufw is active; allow the cell ingress from the compose bridge first: ufw allow from $INSTALLER_CONTAINERS_SUBNET to any port $INSTALLER_CONTAINERS_HOST_PORT proto tcp"
    fi
  fi
}

preflight_platform_gate() {
  preflight_os_arch
  preflight_identity
  preflight_required_commands
}

preflight_docker_socket_gid() {
  local socket=${INSTALLER_DOCKER_SOCKET_PATH:-/var/run/docker.sock} gid=''
  if [[ -S $socket ]]; then
    gid=$(stat -c %g "$socket" 2>/dev/null || stat -f %g "$socket" 2>/dev/null || true)
    if [[ $gid =~ ^[0-9]+$ ]]; then
      INSTALLER_DOCKER_SOCKET_GID=$gid
    fi
  fi
}

preflight_all() {
  preflight_memory_disk
  preflight_container_environment
  preflight_network_endpoints
  preflight_clock
  preflight_firewall
  preflight_docker
  preflight_docker_socket_gid
  preflight_ports
  preflight_containers
}
