# shellcheck shell=bash
# Post-install health report: `install.sh --doctor` (alias: `install.sh doctor`).
#
# Read-only by contract. Doctor never writes the env file, never takes the
# install lock, never creates plane resources, never restarts or recreates a
# container and never tests destination credentials itself. It reads the
# authoritative env file, asks Docker, the local edge listener, the loopback
# plane admin API and public DNS, and prints one PASS/WARN/FAIL line per
# finding. Every WARN and FAIL line is followed by a remediation hint. Any
# FAIL makes the command exit 1 so it can gate cron jobs or monitoring.
#
# Every value in the env file whose key names a secret is registered for
# redaction before the first line is printed, and every line goes through
# redact_text.

if [[ -n ${OPENFLARE_INSTALL_DOCTOR_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_DOCTOR_SH=1

DOCTOR_PASS=0
DOCTOR_WARN=0
DOCTOR_FAIL=0
# Traefik renews ACME certificates 30 days before expiry. Fewer than 14 days
# left therefore means renewal has already been failing for two weeks.
DOCTOR_CERT_MIN_SECONDS=1209600
DOCTOR_CLOCK_WARN_SECONDS=30
# Same bound the installer preflight enforces.
DOCTOR_CLOCK_FAIL_SECONDS=300
# The plane re-signs every cell well inside this window, so a newest
# publication left unacknowledged for this long means the cell is not pulling.
DOCTOR_CELL_ACK_FAIL_SECONDS=600
DOCTOR_BACKUP_PENDING_FAIL_SECONDS=1800
DOCTOR_MEMINFO_FILE=/proc/meminfo
DOCTOR_JOURNAL_DIR=/var/log/journal
DOCTOR_DISK_WARN_PERCENT=85
# A fixed label under the worker wildcard. Unclaimed, it exercises the
# wildcard DNS record, the wildcard certificate and the edge -> cell route.
DOCTOR_PROBE_LABEL=openflare-doctor-probe
DOCTOR_PLANE_HEALTH_SCRIPT="fetch('http://plane:8787/healthz',{signal:AbortSignal.timeout(5000)}).then(r=>{if(!r.ok){console.error('HTTP '+r.status);process.exit(1)}}).catch(e=>{console.error(String((e.cause&&e.cause.code)||e.message));process.exit(1)})"

doctor_report() {
  local level=$1
  local check=$2
  local detail=$3
  local hint=${4:-}

  case $level in
    PASS) DOCTOR_PASS=$((DOCTOR_PASS + 1)) ;;
    WARN) DOCTOR_WARN=$((DOCTOR_WARN + 1)) ;;
    FAIL) DOCTOR_FAIL=$((DOCTOR_FAIL + 1)) ;;
    # INFO is not a finding: it never counts and never changes the exit code.
    INFO) ;;
  esac
  detail=${detail//$'\n'/ }
  detail=${detail//$'\r'/ }
  redact_text "$(printf '%-4s  %-16s %s' "$level" "$check" "$detail")"
  if [[ $level != PASS && -n $hint ]]; then
    hint=${hint//$'\n'/ }
    redact_text "$(printf '%-4s  %-16s -> %s' '' '' "$hint")"
  fi
}

# Indirections keep every host probe mockable in the installer unit tests.
doctor_now_epoch() {
  date -u +%s
}

doctor_have_dig() {
  command_exists dig
}

doctor_dig() {
  dig "$@"
}

doctor_getent() {
  getent "$@"
}

doctor_df_free_kib() {
  local parent
  parent=$(preflight_existing_parent "$1")
  df -Pk "$parent" 2>/dev/null | awk 'NR==2 {print $4; exit}'
}

doctor_df_usage_kib() {
  local parent
  parent=$(preflight_existing_parent "$1")
  df -Pk "$parent" 2>/dev/null | awk 'NR==2 && $2 ~ /^[0-9]+$/ && $3 ~ /^[0-9]+$/ && $4 ~ /^[0-9]+$/ {print $2, $3, $4; exit}'
}

doctor_human_bytes_to_int() {
  local number=$1 unit=${2:-B}
  awk -v n="$number" -v u="$unit" 'BEGIN {
    m = 1
    if (u == "KB" || u == "kB" || u == "K") m = 1024
    else if (u == "MB" || u == "M") m = 1024 * 1024
    else if (u == "GB" || u == "G") m = 1024 * 1024 * 1024
    else if (u == "TB" || u == "T") m = 1024 * 1024 * 1024 * 1024
    else if (u == "PB" || u == "P") m = 1024 * 1024 * 1024 * 1024 * 1024
    printf "%.0f\n", n * m
  }'
}

doctor_bytes_text() {
  awk -v b="${1:-0}" 'BEGIN {
    if (b >= 1024 * 1024 * 1024) printf "%.1f GiB", b / (1024 * 1024 * 1024)
    else if (b >= 1024 * 1024) printf "%.1f MiB", b / (1024 * 1024)
    else if (b >= 1024) printf "%.1f KiB", b / 1024
    else printf "%.0f B", b
  }'
}

# Largest reclaimable host items, read-only: old OpenFlare release images no
# container references, journald storage, and orphaned staging directories the
# backup runner or updater would clean on their next start (stale after a crash).
doctor_reclaimable_old_release_images_bytes() {
  local images active id image
  local images_file active_file
  if ((DOCTOR_DOCKER_OK == 0)); then
    printf '0'
    return 0
  fi
  images=$(installer_controlled_docker image ls --no-trunc \
    --format '{{.ID}}|{{.Repository}}|{{.Tag}}|{{.Size}}' 2>/dev/null || true)
  if [[ -z $images ]]; then
    printf '0'
    return 0
  fi
  images_file="$INSTALLER_TMPDIR/doctor-images.txt"
  active_file="$INSTALLER_TMPDIR/doctor-active-images.txt"
  printf '%s\n' "$images" >"$images_file"
  : >"$active_file"
  while IFS= read -r id; do
    [[ -n $id ]] || continue
    image=$(installer_controlled_docker inspect --format '{{.Image}}' "$id" 2>/dev/null || true)
    [[ -n $image ]] && printf '%s\n' "$image" >>"$active_file"
  done < <(installer_controlled_docker ps -aq 2>/dev/null || true)
  awk -F '|' '
    function to_bytes(value,    number, unit, m) {
      number = value
      unit = value
      sub(/^[0-9.]+/, "", unit)
      sub(/[A-Za-z]+$/, "", number)
      m = 1
      if (unit == "kB" || unit == "KB") m = 1024
      else if (unit == "MB") m = 1024 * 1024
      else if (unit == "GB") m = 1024 * 1024 * 1024
      else if (unit == "TB") m = 1024 * 1024 * 1024 * 1024
      return number * m
    }
    FILENAME == ARGV[1] { active[$1] = 1; next }
    {
      id = $1
      if (id == "" || seen[id] || active[id]) next
      if ($2 !~ /(^|\/)openflare-/) next
      seen[id] = 1
      total += to_bytes($4)
    }
    END { printf "%.0f\n", total }
  ' "$active_file" "$images_file"
}

doctor_journal_usage_bytes() {
  local out number unit
  local journal_dir=$DOCTOR_JOURNAL_DIR
  if command_exists journalctl; then
    out=$(journalctl --disk-usage 2>/dev/null | head -n 1 || true)
    if [[ $out =~ take\ up\ ([0-9]+(\.[0-9]+)?)([KMGTP]?) ]]; then
      number=${BASH_REMATCH[1]}
      unit=${BASH_REMATCH[3]}
      [[ -n $unit ]] && unit="${unit}B"
      doctor_human_bytes_to_int "$number" "$unit"
      return 0
    fi
  fi
  if [[ -d $journal_dir && ! -L $journal_dir ]]; then
    du -sk -- "$journal_dir" 2>/dev/null | awk '{printf "%.0f\n", $1 * 1024}' && return 0
  fi
  printf '0'
}

doctor_reclaimable_snapshot_staging_bytes() {
  local volume mount bytes total=0
  if ((DOCTOR_DOCKER_OK == 0)); then
    printf '0'
    return 0
  fi
  for volume in backup-data updater-state; do
    mount=$(installer_controlled_docker volume inspect --format '{{.Mountpoint}}' \
      "openflare-all-in-one_$volume" 2>/dev/null | head -n 1 || true)
    [[ $mount == /* && -d $mount && ! -L $mount ]] || continue
    bytes=$(find "$mount" -mindepth 1 -maxdepth 1 \
      \( -name '.work-*' -o -name '*.tmp' -o -name '.openflare-*' \) \
      -exec du -sk {} + 2>/dev/null | awk '{s+=$1} END {printf "%.0f", s * 1024}')
    [[ $bytes =~ ^[0-9]+$ ]] || bytes=0
    total=$((total + bytes))
  done
  printf '%s' "$total"
}

doctor_http_date_epoch() {
  local value=$1
  date -u -d "$value" +%s 2>/dev/null && return 0
  date -u -j -f '%a, %d %b %Y %H:%M:%S GMT' "$value" +%s 2>/dev/null
}

doctor_iso_epoch() {
  local value=${1%%.*}
  value=${value%Z}
  [[ $value =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}$ ]] || return 1
  date -u -d "${value/T/ } UTC" +%s 2>/dev/null && return 0
  date -u -j -f '%Y-%m-%dT%H:%M:%S' "$value" +%s 2>/dev/null
}

doctor_age_text() {
  local seconds=$1
  if ((seconds >= 172800)); then
    printf '%dd' $((seconds / 86400))
  elif ((seconds >= 7200)); then
    printf '%dh' $((seconds / 3600))
  elif ((seconds >= 120)); then
    printf '%dm' $((seconds / 60))
  else
    printf '%ds' "$seconds"
  fi
}

doctor_env() {
  local key=$1
  local default=${2:-}
  if dotenv_get "$OPENFLARE_ENV_FILE" "$key"; then
    printf '%s' "$DOTENV_VALUE"
  else
    printf '%s' "$default"
  fi
}

doctor_register_env_secrets() {
  local line key value
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    [[ $line =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || continue
    key=${BASH_REMATCH[2]}
    value=${BASH_REMATCH[3]}
    case $key in
      *_FILE) continue ;;
      *TOKEN*|*PASSWORD*|*SECRET*|*PRIVATE*|*_KEY|*_KEY_*|*CREDENTIAL*|*DATABASE_URL*) ;;
      *) continue ;;
    esac
    register_secret_value "$value"
    if [[ ${#value} -ge 2 && ( ${value:0:1} == '"' || ${value:0:1} == "'" ) ]]; then
      register_secret_value "${value:1:${#value}-2}"
    fi
  done <"$OPENFLARE_ENV_FILE"
}

doctor_load_config() {
  local trusted cidr
  local -a parts=()

  if [[ ! -f $OPENFLARE_ENV_FILE || ! -r $OPENFLARE_ENV_FILE ]]; then
    doctor_report FAIL config "env file is not readable: $OPENFLARE_ENV_FILE" \
      'run doctor as root on the installed host, or pass --config-root / --env-file for a non-default layout'
    return 1
  fi
  doctor_register_env_secrets

  DOCTOR_CONSOLE_HOST=$(doctor_env OPENFLARE_CONSOLE_HOST)
  DOCTOR_API_HOST=$(doctor_env OPENFLARE_API_HOST)
  DOCTOR_WEBHOOK_HOST=$(doctor_env OPENFLARE_GITHUB_WEBHOOK_HOST)
  DOCTOR_WORKER_BASE=$(doctor_env OPENFLARE_WORKER_BASE_DOMAIN "$(doctor_env WORKERS_DOMAIN)")
  DOCTOR_PUBLIC_IPV4=$(doctor_env OPENFLARE_PUBLIC_IPV4)
  DOCTOR_EDGE_MODE=$(doctor_env OPENFLARE_CLOUDFLARE_EDGE_MODE mixed)
  DOCTOR_PROFILES=$(doctor_env COMPOSE_PROFILES)
  DOCTOR_ENABLE_CONTAINERS=$(doctor_env OPENFLARE_ENABLE_CONTAINERS 0)
  DOCTOR_ENABLE_STANDALONE_CONTAINERS=$(doctor_env OPENFLARE_ENABLE_STANDALONE_CONTAINERS 0)
  DOCTOR_TLS_BIND=$(doctor_env OF_TLS_BIND)
  DOCTOR_CELL_ID=$(doctor_env OF_CELL_ID local)
  DOCTOR_BACKUP_HOURS=$(doctor_env OPENFLARE_BACKUP_SCHEDULE_HOURS 24)
  DOCTOR_AGE_RECIPIENTS=$(doctor_env OPENFLARE_BACKUP_AGE_RECIPIENTS)
  DOCTOR_BACKUP_ALLOW_PLAINTEXT=$(doctor_env OPENFLARE_BACKUP_ALLOW_PLAINTEXT)
  DOCTOR_INSTALL_DIR=$(doctor_env OPENFLARE_INSTALL_DIR "$OPENFLARE_INSTALL_DIR")
  if [[ -z ${SECRET_PLANE_ADMIN_TOKEN:-} ]]; then
    SECRET_PLANE_ADMIN_TOKEN=$(doctor_env PLANE_ADMIN_TOKEN)
  fi
  register_secret_value "${SECRET_PLANE_ADMIN_TOKEN:-}"

  INSTALLER_TRAEFIK_TRUSTED_IPS=()
  trusted=$(doctor_env OPENFLARE_TRAEFIK_TRUSTED_IPS)
  IFS=',' read -r -a parts <<<"$trusted"
  for cidr in "${parts[@]}"; do
    cidr=${cidr//[[:space:]]/}
    [[ -n $cidr ]] && INSTALLER_TRAEFIK_TRUSTED_IPS+=("$cidr")
  done

  if [[ -z $DOCTOR_CONSOLE_HOST || -z $DOCTOR_WORKER_BASE ]]; then
    doctor_report FAIL config "env file lacks OPENFLARE_CONSOLE_HOST or OPENFLARE_WORKER_BASE_DOMAIN: $OPENFLARE_ENV_FILE" \
      'this does not look like a one-click installation env file; rerun the installer with --reconfigure to restore it'
    return 1
  fi
  if [[ ! $DOCTOR_BACKUP_HOURS =~ ^[0-9]+$ ]]; then
    DOCTOR_BACKUP_HOURS=24
  fi
  doctor_report PASS config "env file $OPENFLARE_ENV_FILE (edge mode ${DOCTOR_EDGE_MODE}, profiles ${DOCTOR_PROFILES:-none})"
  return 0
}

doctor_prepare_ca() {
  INSTALLER_CURL_CA_ARGS=()
  INSTALLER_OPENSSL_CA_ARGS=()
  INSTALLER_ACME_CURL_CA_ARGS=()
  INSTALLER_ACME_OPENSSL_CA_ARGS=()
  if (installer_prepare_tls_ca_bundle_or_die) >/dev/null 2>&1; then
    installer_prepare_tls_ca_bundle_or_die
    return 0
  fi
  doctor_report WARN tls-trust 'system CA bundle not found; TLS checks use the tool defaults' \
    'install the ca-certificates package'
}

doctor_profile_enabled() {
  repair_profile_present "$1" "$DOCTOR_PROFILES"
}

# Same overlay contract as the installer and updater: OPENFLARE_ENABLE_CONTAINERS=1
# layers the Containers overlay, and OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
# then adds the Standalone overlay after it.
doctor_containers_overlay_enabled() {
  [[ ${DOCTOR_ENABLE_CONTAINERS:-0} == 1 ]]
}

# The -f arguments a recreate hint must carry: recreating a service from the
# base file alone would drop the overlays' network and topology settings.
doctor_compose_file_args() {
  local args="-f $DOCTOR_INSTALL_DIR/docker-compose.all-in-one.yml"
  if doctor_containers_overlay_enabled; then
    args+=" -f $DOCTOR_INSTALL_DIR/docker-compose.all-in-one.containers.yml"
    if [[ ${DOCTOR_ENABLE_STANDALONE_CONTAINERS:-0} == 1 ]]; then
      args+=" -f $DOCTOR_INSTALL_DIR/docker-compose.all-in-one.standalone-containers.yml"
    fi
  fi
  printf '%s' "$args"
}

# Where Traefik's 80/443 listener answers on this host. Compose publishes
# ${OF_TLS_BIND:-0.0.0.0}:443; a wildcard bind answers on loopback, but a
# specific address (Standalone installs pin one) does not, so probing
# 127.0.0.1 there reports a healthy edge as down.
doctor_edge_address() {
  local bind=${DOCTOR_TLS_BIND:-}
  case $bind in
    ''|0.0.0.0|'::'|'[::]') printf '127.0.0.1' ;;
    \[*\]) printf '%s' "$bind" ;;
    *:*) printf '[%s]' "$bind" ;;
    *) printf '%s' "$bind" ;;
  esac
}

# The cell's control-plane path: plane-loopback forwards it in the base
# topology; the Containers overlay retires plane-loopback (the plane's
# published loopback port answers in the host netns instead).
doctor_cell_path_containers() {
  if doctor_containers_overlay_enabled; then
    printf 'cell-controller container and its logs'
  else
    printf 'plane-loopback and cell-controller containers and their logs'
  fi
}

# ---------------------------------------------------------------- containers

DOCTOR_CONTAINERS=''

doctor_container_for() {
  local service=$1 line
  while IFS= read -r line; do
    [[ ${line%%|*} == "$service" ]] || continue
    line=${line#*|}
    printf '%s' "${line%%|*}"
    return 0
  done <<<"$DOCTOR_CONTAINERS"
  return 1
}

doctor_check_containers() {
  local out service name state status line problems=0 total=0 required
  local -a required_services=(postgres plane console of-host cell-controller cell-router backup-runner traefik)

  DOCTOR_DOCKER_OK=0
  DOCTOR_CONTAINERS=''
  if ! out=$(installer_controlled_docker ps -a \
      --filter label=com.docker.compose.project=openflare-all-in-one \
      --format '{{.Label "com.docker.compose.service"}}|{{.Names}}|{{.State}}|{{.Status}}' 2>&1); then
    doctor_report FAIL containers "docker is not reachable: ${out:0:160}" \
      'start the Docker daemon (systemctl start docker) and run doctor as root'
    return 0
  fi
  DOCTOR_DOCKER_OK=1
  DOCTOR_CONTAINERS=$out

  # The Containers overlay retires plane-loopback on purpose.
  doctor_containers_overlay_enabled || required_services+=(plane-loopback)
  doctor_profile_enabled gitdeploy && required_services+=(git-runner)
  doctor_profile_enabled update && required_services+=(updater)
  if doctor_profile_enabled builds; then
    required_services+=(build-registry build-registry-upstream build-runner)
  fi
  for required in "${required_services[@]}"; do
    if ! doctor_container_for "$required" >/dev/null; then
      problems=$((problems + 1))
      doctor_report FAIL containers "$required: container does not exist" \
        "recreate it: docker compose --project-directory $DOCTOR_INSTALL_DIR --env-file $OPENFLARE_ENV_FILE $(doctor_compose_file_args) up -d $required"
    fi
  done

  while IFS='|' read -r service name state status; do
    [[ -n $service ]] || continue
    total=$((total + 1))
    case $service in
      cell-init|silo-init|storage-init)
        # One-shot initializers: a clean exit is their healthy end state.
        if [[ $state == exited && $status == 'Exited (0)'* ]]; then
          continue
        fi
        if [[ $state == exited ]]; then
          problems=$((problems + 1))
          doctor_report FAIL containers "$service ($name): $status" "inspect: docker logs --tail 100 $name"
        fi
        continue
        ;;
    esac
    case $state in
      running)
        if [[ $status == *'(unhealthy)'* ]]; then
          problems=$((problems + 1))
          doctor_report FAIL containers "$service ($name): unhealthy" "inspect: docker logs --tail 100 $name"
        elif [[ $status == *'(health: starting)'* ]]; then
          problems=$((problems + 1))
          doctor_report WARN containers "$service ($name): health check still starting" \
            "re-run doctor in a minute; if it persists: docker logs --tail 100 $name"
        fi
        ;;
      *)
        problems=$((problems + 1))
        doctor_report FAIL containers "$service ($name): $state, $status" \
          "inspect: docker logs --tail 100 $name; then start it again with docker compose ... up -d $service"
        ;;
    esac
  done <<<"$out"

  if ((problems == 0)); then
    doctor_report PASS containers "$total containers running or healthy"
  fi
}


# ------------------------------------------------------ rendered cell config
#
# cell-init renders into the compose-owned cell-config volume. Doctor reads
# that volume through Docker's reported mountpoint: creating a temporary
# reader container or executing inside of-host would violate the read-only
# contract (and the hardened runtime images do not promise a shell).
# The install is supported on a Linux Docker host, where the mountpoint is
# directly readable by the same root operator who can run doctor.

doctor_file_mtime_epoch() {
  local mtime
  mtime=$(stat -c %Y -- "$1" 2>/dev/null || stat -f %m -- "$1" 2>/dev/null) || return 1
  [[ $mtime =~ ^[0-9]+$ ]] || return 1
  printf '%s' "$mtime"
}

# Compose's ${KEY:-default} interpolation uses the default for an empty
# value too. doctor_env deliberately reports the exact dotenv state, so the
# topology comparisons resolve that compose default here rather than treating
# an empty key as an intentional value.
doctor_compose_env_value() {
  local key=$1
  local default=$2
  local value
  value=$(doctor_env "$key")
  if [[ -z $value ]]; then
    printf '%s' "$default"
  else
    printf '%s' "$value"
  fi
}

# Extract a simple TOML string value without evaluating the file. The keys
# handled here are fixed literals controlled by doctor, so the grep pattern
# cannot be influenced by the untrusted rendered file.
doctor_toml_string_value() {
  local file=$1 key=$2 line value
  line=$(grep -E "^[[:space:]]*${key}[[:space:]]*=" "$file" 2>/dev/null | head -n 1)
  [[ -n $line ]] || return 1
  value=${line#*=}
  value=$(printf '%s' "$value" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
  [[ ${value:0:1} == '"' ]] || return 1
  value=${value:1}
  [[ $value == *'"'* ]] || return 1
  value=${value%%\"*}
  printf '%s' "$value"
}

# Print each quoted entry in a one-line TOML string array. Rendered CIDRs are
# validated before cell-init writes them (no escaped quotes); a malformed
# hand edit simply yields no trustworthy entry and the caller reports drift.
doctor_toml_string_array_values() {
  local file=$1 key=$2 line body rest value
  line=$(grep -E "^[[:space:]]*${key}[[:space:]]*=" "$file" 2>/dev/null | head -n 1)
  [[ -n $line && $line == *\[* ]] || return 1
  body=${line#*\[}
  body=${body%%\]*}
  rest=$body
  while [[ $rest == *'"'*'"'* ]]; do
    rest=${rest#*\"}
    value=${rest%%\"*}
    printf '%s\n' "$value"
    rest=${rest#*\"}
  done
}

doctor_array_contains_exact() {
  local wanted=$1 item
  shift
  for item in "$@"; do
    [[ $item == "$wanted" ]] && return 0
  done
  return 1
}

doctor_join_csv() {
  local item out=''
  for item in "$@"; do
    if [[ -n $out ]]; then
      out+=",$item"
    else
      out=$item
    fi
  done
  printf '%s' "$out"
}

doctor_ipv4_to_int() {
  local ip=$1 a b c d
  [[ $ip =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || return 1
  a=${BASH_REMATCH[1]}
  b=${BASH_REMATCH[2]}
  c=${BASH_REMATCH[3]}
  d=${BASH_REMATCH[4]}
  ((10#$a <= 255 && 10#$b <= 255 && 10#$c <= 255 && 10#$d <= 255)) || return 1
  printf '%s' $(((10#$a << 24) + (10#$b << 16) + (10#$c << 8) + 10#$d))
}

# CIDR membership for a live proxy address. A persisted OF_TRUSTED_CIDR may
# legitimately use any accepted prefix; the router itself is checked exact.
doctor_ipv4_cidr_contains() {
  local cidr=$1 target=$2
  local network prefix target_int network_int host_bits
  network=${cidr%/*}
  prefix=${cidr#*/}
  [[ $cidr == */* && $prefix =~ ^[0-9]+$ ]] || return 1
  ((10#$prefix >= 0 && 10#$prefix <= 32)) || return 1
  network_int=$(doctor_ipv4_to_int "$network") || return 1
  target_int=$(doctor_ipv4_to_int "$target") || return 1
  host_bits=$((32 - 10#$prefix))
  ((network_int >> host_bits == target_int >> host_bits))
}


doctor_default_network_ipv4() {
  local container=$1 inspect_out
  inspect_out=$(installer_controlled_docker inspect \
    --format '{{with index .NetworkSettings.Networks "openflare-all-in-one_default"}}{{.IPAddress}}{{end}}' \
    "$container" 2>/dev/null || true)
  printf '%s' "${inspect_out%%$'\n'*}"
}

doctor_check_rendered_cell_config() {
  local hint="re-run cell-init with the container's environment"
  local volume='openflare-all-in-one_cell-config'
  local mountpoint rendered router_container router_ip='' traefik_container traefik_ip=''
  local actual_cell expected_cell actual_listen expected_listen listen_scope
  local trusted_raw pinned_entry rendered_cidrs_text missing_pinned=''
  local unexpected_entry unexpected_entries=''
  local template_dir name template rendered_other rendered_mtime template_mtime delta
  local missing_mtime='' stale_mtime=''
  local -a rendered_cidrs=()
  local -a pinned_cidrs=()

  if ((DOCTOR_DOCKER_OK == 0)); then
    doctor_report WARN cell-render 'skipped: docker is unavailable' 'fix the containers finding first'
    return 0
  fi

  if ! mountpoint=$(installer_controlled_docker volume inspect --format '{{.Mountpoint}}' "$volume" 2>/dev/null); then
    doctor_report FAIL cell-render "cannot inspect the $volume Docker volume" "$hint"
    return 0
  fi
  mountpoint=${mountpoint%%$'\n'*}
  rendered="$mountpoint/of-host.toml"
  if [[ $mountpoint != /* || -L $mountpoint || ! -d $mountpoint || -L $rendered || ! -f $rendered || ! -r $rendered ]]; then
    doctor_report FAIL cell-render "rendered of-host.toml is not readable in the $volume Docker volume" "$hint"
    return 0
  fi

  router_container=$(doctor_container_for cell-router || true)
  [[ -z $router_container ]] || router_ip=$(doctor_default_network_ipv4 "$router_container")
  traefik_container=$(doctor_container_for traefik || true)
  [[ -z $traefik_container ]] || traefik_ip=$(doctor_default_network_ipv4 "$traefik_container")

  while IFS= read -r pinned_entry; do
    [[ -n $pinned_entry ]] && rendered_cidrs+=("$pinned_entry")
  done < <(doctor_toml_string_array_values "$rendered" trustedCidrs)
  rendered_cidrs_text=$(doctor_join_csv "${rendered_cidrs[@]}")

  if ((${#rendered_cidrs[@]} == 0)); then
    doctor_report FAIL cell-render 'of-host.toml has no parseable [ingress.clientIp] trustedCidrs entries' "$hint"
  else
    if [[ ! $router_ip =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then
      doctor_report FAIL cell-render "cannot determine the live cell-router IPv4 address from container ${router_container:-missing}" "$hint"
    else
      # cell-init appends the router as an exact host CIDR independently of
      # OF_TRUSTED_CIDR. Require that exact rendered entry rather than mere
      # network containment: widening it to the compose subnet would trust
      # every container as a client-IP proxy.
      if doctor_array_contains_exact "$router_ip/32" "${rendered_cidrs[@]}"; then
        doctor_report PASS cell-render "trustedCidrs pin the live cell-router IP $router_ip/32"
      else
        doctor_report FAIL cell-render "rendered trustedCidrs [$rendered_cidrs_text] do not pin the live cell-router IP $router_ip/32" "$hint"
      fi
    fi

    if [[ ! $traefik_ip =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then
      doctor_report FAIL cell-render "cannot determine the live Traefik IPv4 address from container ${traefik_container:-missing}" "$hint"
    else
      local cidr traefik_trusted=1
      for cidr in "${rendered_cidrs[@]}"; do
        if doctor_ipv4_cidr_contains "$cidr" "$traefik_ip"; then
          traefik_trusted=0
          break
        fi
      done
      if ((traefik_trusted == 0)); then
        doctor_report PASS cell-render "trustedCidrs trust the live Traefik IP $traefik_ip"
      else
        doctor_report FAIL cell-render "rendered trustedCidrs [$rendered_cidrs_text] do not contain the live Traefik IP $traefik_ip" "$hint"
      fi
    fi

    trusted_raw=$(doctor_compose_env_value OF_TRUSTED_CIDR '172.31.42.250/32')
    IFS=',' read -r -a pinned_cidrs <<<"$trusted_raw"
    for pinned_entry in "${pinned_cidrs[@]}"; do
      [[ -n $pinned_entry ]] || continue
      if ! doctor_array_contains_exact "$pinned_entry" "${rendered_cidrs[@]}"; then
        if [[ -n $missing_pinned ]]; then
          missing_pinned+=",$pinned_entry"
        else
          missing_pinned=$pinned_entry
        fi
      fi
    done
    if [[ -n $missing_pinned ]]; then
      doctor_report FAIL cell-render "rendered trustedCidrs [$rendered_cidrs_text] lack pinned OF_TRUSTED_CIDR entries [$missing_pinned]" "$hint"
    else
      doctor_report PASS cell-render "rendered trustedCidrs include pinned OF_TRUSTED_CIDR entries [$trusted_raw]"
    fi

    # Required entries are not enough: a hand-added live router CIDR must not
    # hide a stale or over-broad entry that cell-init would not render. The
    # rendered set is exactly the persisted OF_TRUSTED_CIDR list plus the live
    # router host CIDR.
    if [[ $router_ip =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then
      for unexpected_entry in "${rendered_cidrs[@]}"; do
        doctor_array_contains_exact "$unexpected_entry" "${pinned_cidrs[@]}" && continue
        [[ $unexpected_entry == "$router_ip/32" ]] && continue
        unexpected_entries+="${unexpected_entries:+,}$unexpected_entry"
      done
      if [[ -n $unexpected_entries ]]; then
        doctor_report FAIL cell-render "rendered trustedCidrs contain entries cell-init would not render: [$unexpected_entries]" "$hint"
      else
        doctor_report PASS cell-render 'trustedCidrs contain no entries beyond the pinned proxies'
      fi
    fi
  fi

  expected_cell=$(doctor_compose_env_value OF_CELL_ID local)
  if actual_cell=$(doctor_toml_string_value "$rendered" cellId); then
    if [[ $actual_cell == "$expected_cell" ]]; then
      doctor_report PASS cell-render "cellId $actual_cell matches OF_CELL_ID"
    else
      doctor_report FAIL cell-render "rendered cellId $actual_cell does not match OF_CELL_ID $expected_cell" "$hint"
    fi
  else
    doctor_report FAIL cell-render 'of-host.toml has no parseable cellId string' "$hint"
  fi

  if doctor_containers_overlay_enabled; then
    expected_listen="$(doctor_compose_env_value OF_CONTAINERS_HOST_ADDR '172.31.42.1'):$(doctor_compose_env_value OF_CONTAINERS_HOST_PORT '18080')"
    listen_scope='Containers overlay endpoint'
  else
    expected_listen='0.0.0.0:8080'
    listen_scope='base compose endpoint'
  fi
  if actual_listen=$(doctor_toml_string_value "$rendered" listenAddr); then
    if [[ $actual_listen == "$expected_listen" ]]; then
      doctor_report PASS cell-render "listenAddr $actual_listen matches the $listen_scope"
    else
      doctor_report FAIL cell-render "rendered listenAddr $actual_listen does not match the $listen_scope $expected_listen" "$hint"
    fi
  else
    doctor_report FAIL cell-render 'of-host.toml has no parseable listenAddr string' "$hint"
  fi

  template_dir="$DOCTOR_INSTALL_DIR/deploy/docker/all-in-one/config"
  for name in of-host of-provider of-sql cell-controller; do
    template="$template_dir/$name.toml"
    rendered_other="$mountpoint/$name.toml"
    if [[ -L $template || ! -f $template || ! -r $template ]]; then
      missing_mtime+="checkout template $name.toml,"
      continue
    fi
    if [[ -L $rendered_other || ! -f $rendered_other || ! -r $rendered_other ]]; then
      missing_mtime+="rendered $name.toml,"
      continue
    fi
    if ! rendered_mtime=$(doctor_file_mtime_epoch "$rendered_other"); then
      missing_mtime+="rendered $name.toml mtime,"
      continue
    fi
    if ! template_mtime=$(doctor_file_mtime_epoch "$template"); then
      missing_mtime+="checkout template $name.toml mtime,"
      continue
    fi
    if ((rendered_mtime < template_mtime)); then
      delta=$((template_mtime - rendered_mtime))
      stale_mtime+="$name.toml (${delta}s older),"
    fi
  done
  missing_mtime=${missing_mtime%,}
  stale_mtime=${stale_mtime%,}
  if [[ -n $missing_mtime ]]; then
    doctor_report FAIL render-mtime "cannot compare rendered config mtimes: $missing_mtime" "$hint"
  elif [[ -n $stale_mtime ]]; then
    doctor_report FAIL render-mtime "rendered config is older than checkout templates: $stale_mtime" "$hint"
  else
    doctor_report PASS render-mtime 'rendered configs are no older than the checkout templates'
  fi
}

# ---------------------------------------------------------- standalone trust

doctor_check_trust_mode() {
  local mode runtime quota runtimes detail runtime_problems=0 quota_problem=0
  mode=$(doctor_env OPENFLARE_TRUST_MODE single-owner)
  case $mode in
    single-owner|shared) ;;
    *)
      doctor_report FAIL trust "OPENFLARE_TRUST_MODE must be single-owner or shared (got $mode)" \
        'run ofctl install --reconfigure with --trust-mode single-owner or --trust-mode shared'
      return 0
      ;;
  esac

  if [[ $(doctor_env OPENFLARE_ENABLE_CONTAINERS 0) != 1 || $(doctor_env OPENFLARE_ENABLE_STANDALONE_CONTAINERS 0) != 1 ]]; then
    doctor_report PASS trust "mode $mode (Standalone containers disabled)"
    return 0
  fi

  runtime=$(doctor_env OF_STANDALONE_RUNTIME runsc)
  quota=$(doctor_env OF_STANDALONE_ENFORCE_DISK_QUOTA 0)
  local effective_flags
  effective_flags=$(standalone_runner_flags_for "$runtime" "$quota")
  case $runtime in
    runsc|runc) ;;
    *)
      doctor_report FAIL standalone-runtime "OF_STANDALONE_RUNTIME must be runsc or runc (got $runtime)" \
        'run ofctl install --reconfigure with a valid --standalone-runtime'
      runtime_problems=1
      ;;
  esac
  case $quota in
    0|1) ;;
    *)
      doctor_report FAIL standalone-quota "OF_STANDALONE_ENFORCE_DISK_QUOTA must be 0 or 1 (got $quota)" \
        'run ofctl install --reconfigure so the installer re-probes the Docker data root'
      quota_problem=1
      ;;
  esac

  runtimes=''
  if ((DOCTOR_DOCKER_OK)); then
    runtimes=$(installer_controlled_docker info --format '{{json .Runtimes}}' 2>/dev/null || true)
  fi
  if [[ $mode == shared && $runtime == runc ]]; then
    doctor_report FAIL standalone-runtime 'shared trust mode is configured with runc, which has no tenant sandbox' \
      'run ofctl install --reconfigure --trust-mode shared --standalone-runtime runsc after installing gVisor'
    runtime_problems=1
  elif [[ $runtime == runsc && $runtimes != *'"runsc"'* ]]; then
    if [[ $mode == shared ]]; then
      doctor_report FAIL standalone-runtime 'shared trust mode requires runsc, but dockerd has no runsc runtime' \
        'install gVisor, register runsc with dockerd, then run ofctl install --reconfigure'
    else
      doctor_report WARN standalone-runtime 'OF_STANDALONE_RUNTIME=runsc but dockerd has no runsc runtime' \
        'install gVisor or reconfigure the single-owner host with --standalone-runtime runc'
    fi
    runtime_problems=1
  elif [[ $runtime == runc ]]; then
    doctor_report WARN standalone-runtime 'single-owner host uses runc: tenant images have no sandbox from the host kernel' \
      'install gVisor and reconfigure with --standalone-runtime runsc when database performance permits'
  fi

  detail='the Docker data root cannot currently enforce project quotas'
  if standalone_probe_docker_disk_quota; then
    detail=$STANDALONE_DISK_QUOTA_DETAIL
    if [[ $quota != 1 ]]; then
      if [[ $mode == shared ]]; then
        doctor_report FAIL standalone-quota 'shared trust mode lacks the installer disk-quota proof in the env file' \
          'run ofctl install --reconfigure so the installer records enforcement and passes --enforce-disk-quota'
      else
        doctor_report WARN standalone-quota 'container diskMb is not enforced even though this Docker data root supports it' \
          'run ofctl install --reconfigure to enable --enforce-disk-quota'
      fi
      quota_problem=1
    fi
  else
    detail=$STANDALONE_DISK_QUOTA_DETAIL
    if [[ $mode == shared ]]; then
      doctor_report FAIL standalone-quota "shared trust mode cannot enforce container disk quotas: $detail" \
        'move the Docker data root to XFS mounted with pquota, then run ofctl install --reconfigure'
    elif [[ $quota == 1 ]]; then
      doctor_report WARN standalone-quota "the recorded disk-quota enforcement no longer matches the host: $detail" \
        'run ofctl install --reconfigure to re-probe the Docker data root'
    else
      doctor_report WARN standalone-quota "container diskMb is not enforced: $detail" \
        'for enforcement, move the Docker data root to XFS mounted with pquota and reconfigure'
    fi
    quota_problem=1
  fi

  doctor_report PASS trust "mode $mode; effective flags: $effective_flags"
}

doctor_check_standalone_public_tcp() {
  [[ $(doctor_env OPENFLARE_ENABLE_STANDALONE_CONTAINERS) == 1 ]] || return 0
  local address ports
  address=$(doctor_env OF_STANDALONE_PUBLIC_TCP_ADDRESS)
  ports=$(doctor_env OF_STANDALONE_PUBLIC_TCP_PORTS 20000-20999)
  if [[ $address == off ]]; then
    doctor_report PASS standalone-tcp 'public TCP off (operator opt-out)'
    return 0
  fi
  if [[ -z $address ]]; then
    doctor_report WARN standalone-tcp 'public TCP is off, so standalone containers cannot expose a TCP port' \
      'enable it with install.sh --reconfigure --standalone-public-tcp-address <address>'
    return 0
  fi
  doctor_report PASS standalone-tcp "public TCP $address ports $ports (allow this TCP range in the host firewall / cloud security group)"
}

# ---------------------------------------------------------- disk and memory

doctor_check_host_resources() {
  local mem_total='' mem_avail='' path label free root seen=$'\n'
  local -a targets=()

  if [[ -r $DOCTOR_MEMINFO_FILE ]]; then
    mem_total=$(awk '/^MemTotal:/ {print $2; exit}' "$DOCTOR_MEMINFO_FILE" 2>/dev/null || true)
    mem_avail=$(awk '/^MemAvailable:/ {print $2; exit}' "$DOCTOR_MEMINFO_FILE" 2>/dev/null || true)
  fi
  if [[ ! $mem_total =~ ^[0-9]+$ ]]; then
    doctor_report WARN memory "unable to read $DOCTOR_MEMINFO_FILE" 'doctor reads Linux /proc/meminfo; check memory manually with free -m'
  elif ((mem_total < 1048576)); then
    doctor_report FAIL memory "total memory $((mem_total / 1024)) MiB is below the 1 GiB minimum" 'move to a host with at least 2 GiB of memory'
  elif [[ $mem_avail =~ ^[0-9]+$ ]] && ((mem_avail < 262144)); then
    doctor_report FAIL memory "only $((mem_avail / 1024)) MiB of $((mem_total / 1024)) MiB available" \
      'find the largest consumers with docker stats --no-stream; add memory or swap'
  elif ((mem_total < 2097152)); then
    doctor_report WARN memory "total memory $((mem_total / 1024)) MiB is below the recommended 2 GiB" 'add memory or swap before adding more workers'
  else
    doctor_report PASS memory "total $((mem_total / 1024)) MiB, available $((${mem_avail:-0} / 1024)) MiB"
  fi

  targets=("config root|$OPENFLARE_CONFIG_ROOT" "install dir|$DOCTOR_INSTALL_DIR")
  if ((DOCTOR_DOCKER_OK)); then
    root=$(installer_controlled_docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)
    [[ $root == /* ]] && targets+=("docker root|$root")
  fi
  for path in "${targets[@]}"; do
    label=${path%%|*}
    path=${path#*|}
    [[ $seen == *$'\n'"$path"$'\n'* ]] && continue
    seen+="$path"$'\n'
    local usage total=0 used=0 avail free=''
    usage=$(doctor_df_usage_kib "$path" || true)
    if IFS=' ' read -r total used avail <<<"$usage" && \
      [[ $total =~ ^[0-9]+$ && $used =~ ^[0-9]+$ && $avail =~ ^[0-9]+$ ]]; then
      free=$avail
    else
      free=$(doctor_df_free_kib "$path" || true)
    fi
    if [[ ! $free =~ ^[0-9]+$ ]]; then
      doctor_report WARN disk "$label $path: unable to determine free space" "check manually with df -h $path"
    else
      local used_pct=0
      if ((total > 0)); then
        used_pct=$(((used * 100 + total - 1) / total))
      fi
      if ((free < 2097152)); then
        doctor_report FAIL disk "$label $path: only $((free / 1024)) MiB free (${used_pct}% used)" \
          'free space now: docker image prune -a removes images of old releases; lower OPENFLARE_BACKUP_RETENTION_COUNT for backups'
      elif ((total > 0 && used * 100 > DOCTOR_DISK_WARN_PERCENT * total)) || ((free < 10485760)); then
        doctor_report WARN disk "$label $path: ${used_pct}% used, $((free / 1048576)) GiB free" \
          'free space: docker image prune -a removes old release images; journalctl --vacuum-size=500M caps the journal; remove orphaned snapshot staging from the backup volume'
      else
        doctor_report PASS disk "$label $path: $((free / 1048576)) GiB free (${used_pct}% used)"
      fi
    fi
  done
}

doctor_check_reclaimable() {
  local images journal staging bytes label any=0
  images=$(doctor_reclaimable_old_release_images_bytes 2>/dev/null || true)
  journal=$(doctor_journal_usage_bytes 2>/dev/null || true)
  staging=$(doctor_reclaimable_snapshot_staging_bytes 2>/dev/null || true)
  [[ $images =~ ^[0-9]+$ ]] || images=0
  [[ $journal =~ ^[0-9]+$ ]] || journal=0
  [[ $staging =~ ^[0-9]+$ ]] || staging=0
  while IFS=$'\t' read -r bytes label; do
    [[ -n $bytes && -n $label ]] || continue
    [[ $bytes =~ ^[0-9]+$ ]] || continue
    ((bytes > 0)) || continue
    any=1
    doctor_report INFO reclaimable "$label: $(doctor_bytes_text "$bytes")"
  done < <(printf '%s\t%s\n' "$images" 'old release images' \
    "$journal" 'journal' "$staging" 'orphaned snapshot staging' | sort -rn -k1,1)
  if ((any == 0)); then
    doctor_report PASS reclaimable 'no reclaimable disk items found'
  fi
}

# --------------------------------------------------------- release images

DOCTOR_RELEASE_TAG_RE='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-rc\.(0|[1-9][0-9]*))?$'

# True when release tag $1 sorts before release tag $2 (rc before its stable
# release, like the updater's semver ordering).
doctor_release_tag_older() {
  local tag=$1 reference=$2
  local t_major t_minor t_patch t_rc r_major r_minor r_patch r_rc
  [[ $tag =~ $DOCTOR_RELEASE_TAG_RE ]] || return 1
  t_major=$((10#${BASH_REMATCH[1]}))
  t_minor=$((10#${BASH_REMATCH[2]}))
  t_patch=$((10#${BASH_REMATCH[3]}))
  t_rc=${BASH_REMATCH[5]:-}
  [[ $reference =~ $DOCTOR_RELEASE_TAG_RE ]] || return 1
  r_major=$((10#${BASH_REMATCH[1]}))
  r_minor=$((10#${BASH_REMATCH[2]}))
  r_patch=$((10#${BASH_REMATCH[3]}))
  r_rc=${BASH_REMATCH[5]:-}
  if ((t_major != r_major)); then ((t_major < r_major)); return; fi
  if ((t_minor != r_minor)); then ((t_minor < r_minor)); return; fi
  if ((t_patch != r_patch)); then ((t_patch < r_patch)); return; fi
  if [[ -z $t_rc && -n $r_rc ]]; then return 1; fi
  if [[ -n $t_rc && -z $r_rc ]]; then return 0; fi
  if [[ -n $t_rc && -n $r_rc ]]; then ((10#$t_rc < 10#$r_rc)); return; fi
  return 1
}

doctor_human_bytes() {
  local bytes=$1 divisor=1 unit=B whole remainder
  if ((bytes >= 1099511627776)); then
    divisor=1099511627776 unit=TiB
  elif ((bytes >= 1073741824)); then
    divisor=1073741824 unit=GiB
  elif ((bytes >= 1048576)); then
    divisor=1048576 unit=MiB
  elif ((bytes >= 1024)); then
    divisor=1024 unit=KiB
  fi
  if [[ $unit == B ]]; then
    printf '%d B' "$bytes"
    return 0
  fi
  whole=$((bytes / divisor))
  remainder=$(((bytes % divisor) * 10 / divisor))
  printf '%d.%d %s' "$whole" "$remainder" "$unit"
}

# Dry-run listing of local release-train images older than the installed
# release. The next upgrade keeps the current and target releases and prunes
# tags older than the release it leaves, so this lists the tags an upgrade
# from the current version would remove. Read-only and informational.
doctor_check_release_images() {
  local current registry out repo tag id name size total=0 count=0 limit=12
  local shown='' seen=$'\n' index
  local -a candidate_tags=() candidate_ids=()

  ((DOCTOR_DOCKER_OK)) || return 0
  current=$(doctor_env OPENFLARE_IMAGE_TAG)
  registry=$(doctor_env OPENFLARE_REGISTRY ghcr.io/becoolme)
  if [[ ! $current =~ $DOCTOR_RELEASE_TAG_RE ]]; then
    doctor_report PASS release-images \
      "installed tag ${current:-unknown} is not a release tag; release image pruning does not apply"
    return 0
  fi
  if [[ ! $registry =~ ^[a-z0-9]([a-z0-9.-]{0,252}[a-z0-9])?(:[0-9]{1,5})?(/[a-z0-9]+([._-]*[a-z0-9]+)*)+$ ]]; then
    doctor_report WARN release-images "OPENFLARE_REGISTRY is not a valid release image registry prefix: $registry" \
      'fix OPENFLARE_REGISTRY in the env file through ofctl install --reconfigure'
    return 0
  fi
  if ! out=$(installer_controlled_docker image ls --no-trunc \
      --format '{{.Repository}}|{{.Tag}}|{{.ID}}' 2>/dev/null); then
    doctor_report WARN release-images 'unable to list local Docker images' \
      'check that the Docker daemon is reachable and rerun doctor'
    return 0
  fi

  while IFS='|' read -r repo tag id; do
    [[ -n $repo && -n $tag && -n $id ]] || continue
    [[ $repo == "$registry"/openflare-* ]] || continue
    name=${repo#"$registry"/}
    [[ $name =~ ^openflare-[a-z0-9]+(-[a-z0-9]+)*$ ]] || continue
    [[ $tag != "$current" ]] || continue
    doctor_release_tag_older "$tag" "$current" || continue
    candidate_tags+=("$repo:$tag")
    candidate_ids+=("$id")
  done <<<"$out"

  count=${#candidate_tags[@]}
  if ((count == 0)); then
    doctor_report PASS release-images "no unused release images older than $current"
    return 0
  fi

  for id in "${candidate_ids[@]}"; do
    [[ $seen == *$'\n'"$id"$'\n'* ]] && continue
    seen+="$id"$'\n'
    size=$(installer_controlled_docker image inspect "$id" --format '{{.Size}}' 2>/dev/null || true)
    if [[ $size =~ ^[0-9]+$ ]]; then
      total=$((total + size))
    fi
  done

  for index in "${!candidate_tags[@]}"; do
    ((index >= limit)) && break
    [[ -z $shown ]] || shown+=', '
    shown+="${candidate_tags[$index]}"
  done
  if ((count > limit)); then
    shown+=", and $((count - limit)) more"
  fi
  doctor_report INFO release-images \
    "next upgrade would remove $count old release image(s) (${total} bytes, $(doctor_human_bytes "$total")): $shown" \
    'run ofctl upgrade --keep-images to skip release image pruning'
}

# --------------------------------------------------------------- host state

# Host paths docker compose needs but never creates (bind mounts with
# create_host_path: false and file-backed secrets). scripts/upgrade/host-state.json
# records how an upgraded install gets each one; a missing path here means
# docker compose up fails for the service that mounts it.
doctor_check_host_state() {
  local root=$OPENFLARE_CONFIG_ROOT entry kind source label path missing_reconcile='' missing_required=''
  local -a entries=(
    "dir|reconcile|acme-ca|$root/acme-ca"
    "file|reconcile|secrets/postgres_password|$root/secrets/postgres_password"
    "file|required|secrets/database_url|$root/secrets/database_url"
    "file|required|secrets/cloudflare_zone_api_token|$root/secrets/cloudflare_zone_api_token"
    "file|required|secrets/cloudflare_dns_api_token|$root/secrets/cloudflare_dns_api_token"
    "file|required|OPENFLARE_TRAEFIK_STATIC_CONFIG|$(doctor_env OPENFLARE_TRAEFIK_STATIC_CONFIG "${OPENFLARE_TRAEFIK_STATIC_CONFIG:-$root/config/traefik.yml}")"
    "dir|required|OPENFLARE_TRAEFIK_DYNAMIC_DIR|$(doctor_env OPENFLARE_TRAEFIK_DYNAMIC_DIR "${OPENFLARE_TRAEFIK_DYNAMIC_DIR:-$root/config/traefik-dynamic}")"
  )
  if [[ ,$(doctor_env COMPOSE_PROFILES), == *,gitdeploy,* ]]; then
    entries+=("file|required|OPENFLARE_GIT_RUNNER_TOKEN_SOURCE|$(doctor_env OPENFLARE_GIT_RUNNER_TOKEN_SOURCE "$root/secrets/git_runner_token")")
  fi
  for entry in "${entries[@]}"; do
    IFS='|' read -r kind source label path <<<"$entry"
    if [[ $kind == dir && -d $path && ! -L $path ]] || [[ $kind == file && -f $path ]]; then
      continue
    fi
    if [[ $source == reconcile ]]; then
      missing_reconcile+="${missing_reconcile:+, }$label"
    else
      missing_required+="${missing_required:+, }$label"
    fi
  done
  if [[ -n $missing_required ]]; then
    doctor_report FAIL host-state "missing host paths docker compose mounts: $missing_required" \
      'restore them from a backup of the config root, or re-run ofctl install --reconfigure to rewrite them'
  fi
  if [[ -n $missing_reconcile ]]; then
    doctor_report FAIL host-state "missing host paths an upgrade creates: $missing_reconcile" \
      'the next ofctl upgrade (reconcile) creates them, or re-run ofctl install --reconfigure now'
  fi
  if [[ -z $missing_required && -z $missing_reconcile ]]; then
    doctor_report PASS host-state "${#entries[@]} host paths docker compose mounts are present"
  fi
}

# -------------------------------------------------------------------- clock

doctor_check_clock() {
  local headers http_date remote local_now diff
  if ! headers=$(edge_curl -sS -I --connect-timeout 5 --max-time 10 "${INSTALLER_CURL_CA_ARGS[@]}" \
      'https://github.com/' 2>/dev/null); then
    doctor_report WARN clock 'unable to fetch an HTTPS Date header from github.com' \
      'check outbound HTTPS from this host; verify NTP with timedatectl status'
    return 0
  fi
  http_date=$(printf '%s\n' "$headers" | tr -d '\r' | awk 'tolower($1)=="date:" && !found {sub(/^[^:]*:[[:space:]]*/,""); print; found=1}')
  if [[ -z $http_date ]] || ! remote=$(doctor_http_date_epoch "$http_date"); then
    doctor_report WARN clock 'github.com response carried no parseable Date header' 'verify NTP with timedatectl status'
    return 0
  fi
  local_now=$(doctor_now_epoch)
  diff=$((local_now - remote))
  ((diff < 0)) && diff=$((-diff))
  if ((diff > DOCTOR_CLOCK_FAIL_SECONDS)); then
    doctor_report FAIL clock "system clock is off by ${diff}s against an HTTPS Date header" \
      'enable NTP (timedatectl set-ntp true) — TLS, ACME and signed cell envelopes all depend on the clock'
  elif ((diff > DOCTOR_CLOCK_WARN_SECONDS)); then
    doctor_report WARN clock "system clock is off by ${diff}s against an HTTPS Date header" 'enable NTP: timedatectl set-ntp true'
  else
    doctor_report PASS clock "clock skew ${diff}s against an HTTPS Date header"
  fi
}

# ---------------------------------------------------------------------- DNS

doctor_hostnames() {
  printf 'console|%s\n' "$DOCTOR_CONSOLE_HOST"
  [[ -n $DOCTOR_API_HOST ]] && printf 'api|%s\n' "$DOCTOR_API_HOST"
  [[ -n $DOCTOR_WEBHOOK_HOST ]] && printf 'webhook|%s\n' "$DOCTOR_WEBHOOK_HOST"
  printf 'worker wildcard|%s.%s\n' "$DOCTOR_PROBE_LABEL" "$DOCTOR_WORKER_BASE"
}

# Prints the IPv4 A answers for a name, one per line. Returns 2 when no
# resolver tool is available.
doctor_resolve_a() {
  local name=$1 out line
  if doctor_have_dig; then
    out=$(doctor_dig +short +time=3 +tries=2 A "$name" 2>/dev/null || true)
  elif command_exists getent; then
    out=$(doctor_getent ahostsv4 "$name" 2>/dev/null | awk '{print $1}' | sort -u || true)
  else
    return 2
  fi
  while IFS= read -r line; do
    line=${line//[[:space:]]/}
    ipv4_syntax_valid "$line" && printf '%s\n' "$line"
  done <<<"$out"
  return 0
}

doctor_check_dns() {
  local entry label host answers ip origin=0 edge=0 other=0 shown rc
  local fix="point an A record for the name at ${DOCTOR_PUBLIC_IPV4:-the public IPv4 of this host} (or rerun the installer with --reconfigure --create-dns)"

  while IFS= read -r entry; do
    label=${entry%%|*}
    host=${entry#*|}
    origin=0 edge=0 other=0
    if answers=$(doctor_resolve_a "$host"); then rc=0; else rc=$?; fi
    if ((rc == 2)); then
      doctor_report WARN dns "$label $host: neither dig nor getent is installed" 'install dnsutils (Debian/Ubuntu) to let doctor check DNS'
      continue
    fi
    if [[ -z $answers ]]; then
      doctor_report FAIL dns "$label $host: no A record resolves" "$fix"
      continue
    fi
    while IFS= read -r ip; do
      [[ -n $ip ]] || continue
      if [[ -n $DOCTOR_PUBLIC_IPV4 && $ip == "$DOCTOR_PUBLIC_IPV4" ]]; then
        origin=1
      elif ((${#INSTALLER_TRAEFIK_TRUSTED_IPS[@]} > 0)) && cloudflare_ipv4_in_edge_ranges "$ip"; then
        edge=1
      else
        other=1
      fi
    done <<<"$answers"
    shown=$(printf '%s' "$answers" | tr '\n' ',' )
    shown=${shown%,}
    if ((other)); then
      doctor_report FAIL dns "$label $host resolves to $shown, not to this host" "$fix"
    elif ((origin && edge)); then
      doctor_report WARN dns "$label $host resolves to both the origin and Cloudflare ($shown)" 'remove the stale record so only one A record remains'
    elif ((origin)); then
      if [[ $DOCTOR_EDGE_MODE == proxied ]]; then
        doctor_report WARN dns "$label $host resolves to the origin $shown although edge mode is proxied" \
          'turn the Cloudflare proxy (orange cloud) back on for this record, or rerun the installer with --reconfigure --edge-mode dns-only'
      else
        doctor_report PASS dns "$label $host -> $shown (this host)"
      fi
    else
      if [[ $DOCTOR_EDGE_MODE == dns-only ]]; then
        doctor_report FAIL dns "$label $host resolves to Cloudflare ($shown) although edge mode is dns-only" \
          'turn the Cloudflare proxy off for this record, or rerun the installer with --reconfigure --edge-mode proxied'
      else
        doctor_report PASS dns "$label $host -> $shown (Cloudflare edge)"
      fi
    fi
  done < <(doctor_hostnames)
}

# ---------------------------------------------------------------------- TLS

doctor_check_tls() {
  local entry label host scan err xerr enddate first edge
  edge=$(doctor_edge_address)
  scan="$INSTALLER_TMPDIR/doctor-cert.pem"
  err="$INSTALLER_TMPDIR/doctor-cert.err"
  xerr="$INSTALLER_TMPDIR/doctor-x509.err"

  while IFS= read -r entry; do
    label=${entry%%|*}
    host=${entry#*|}
    : >"$scan"
    : >"$err"
    # The origin certificate is the one doctor can act on, so connect to the
    # local listener with the real SNI, independent of DNS and Cloudflare.
    # edge_openssl bounds s_client with a wall-clock deadline, so a listener
    # that accepts TCP but stalls the handshake reports FAIL here and the
    # remaining checks still run instead of hanging doctor forever.
    if ! edge_openssl s_client -connect "$edge:443" -servername "$host" -verify_return_error \
        -verify_hostname "$host" "${INSTALLER_ACME_OPENSSL_CA_ARGS[@]}" </dev/null >"$scan" 2>"$err"; then
      first=$(grep -m 1 -iE 'verify error|error|refused|unable' "$err" 2>/dev/null || head -n 1 "$err" 2>/dev/null || true)
      doctor_report FAIL tls "$label $host: TLS handshake or verification failed on $edge:443 (${first:0:140})" \
        'check ACME errors with docker logs --tail 200 on the traefik container; DNS and ports 80/443 must reach this host, and the Cloudflare DNS token must still be valid'
      continue
    fi
    enddate=$(edge_openssl x509 -noout -enddate <"$scan" 2>"$xerr" || true)
    enddate=${enddate#notAfter=}
    if ! edge_openssl x509 -noout -checkend 0 <"$scan" >/dev/null 2>"$xerr"; then
      doctor_report FAIL tls "$label $host: certificate expired (${enddate:-unknown})" \
        'check ACME errors with docker logs --tail 200 on the traefik container'
    elif ! edge_openssl x509 -noout -checkend "$DOCTOR_CERT_MIN_SECONDS" <"$scan" >/dev/null 2>"$xerr"; then
      doctor_report FAIL tls "$label $host: certificate expires within 14 days (${enddate:-unknown})" \
        'Traefik renews 30 days ahead, so renewal is failing: check docker logs on the traefik container and the Cloudflare DNS token'
    else
      doctor_report PASS tls "$label $host: valid until ${enddate:-unknown}"
    fi
  done < <(doctor_hostnames)
}

# ------------------------------------------------------------- edge -> cell

doctor_check_edge_to_cell() {
  local host body_file err_file body
  host="$DOCTOR_PROBE_LABEL.$DOCTOR_WORKER_BASE"
  body_file="$INSTALLER_TMPDIR/doctor-edge-body"
  err_file="$INSTALLER_TMPDIR/doctor-edge.err"

  edge_https_request "$host" '/' "$(doctor_edge_address)" "$body_file" "$err_file" || true
  if [[ $EDGE_HTTPS_RC != 0 ]]; then
    doctor_report FAIL edge-cell "HTTPS request through the local edge failed: $(edge_https_error_summary)" \
      'traefik must be running and listening on :443; check its container status and logs'
    return 0
  fi
  body=$(head -c 200 "$body_file" 2>/dev/null | tr '\n' ' ' || true)
  body=${body% }
  if [[ $EDGE_HTTPS_STATUS == 5* && $body == cell-router:* ]]; then
    doctor_report FAIL edge-cell "cell-router answered HTTP $EDGE_HTTPS_STATUS: $body" \
      'cell-router cannot reach the cell: check of-host and cell-controller health and the cell endpoints in GET /api/v1/cells'
  elif [[ $EDGE_HTTPS_STATUS == 5* && ( $body == 'Bad Gateway' || $body == 'Service Unavailable' || $body == 'Gateway Timeout' ) ]]; then
    doctor_report FAIL edge-cell "Traefik answered HTTP $EDGE_HTTPS_STATUS: cell-router is unreachable from the edge" \
      'check the cell-router container status and logs'
  else
    doctor_report PASS edge-cell "$host routed edge -> cell-router -> cell (HTTP $EDGE_HTTPS_STATUS from the cell)"
  fi
}

# --------------------------------------------------------------- plane API

DOCTOR_PLANE_OK=0
DOCTOR_FLAT=''

# GETs a plane admin path and flattens the JSON body into $DOCTOR_FLAT.
doctor_plane_get() {
  local path=$1 raw
  raw="$INSTALLER_TMPDIR/doctor-plane.json"
  DOCTOR_FLAT="$INSTALLER_TMPDIR/doctor-plane.flat"
  : >"$DOCTOR_FLAT"
  edge_plane_api_request GET "$path" || true
  [[ $EDGE_PLANE_RC == 0 && $EDGE_PLANE_STATUS == 200 ]] || return 1
  printf '%s' "$EDGE_PLANE_BODY" >"$raw"
  json_flatten_file "$raw" "$DOCTOR_FLAT" 2>/dev/null || return 1
}

doctor_json() {
  json_path_value "$DOCTOR_FLAT" "$1" 2>/dev/null || true
}

doctor_check_plane_api() {
  local base=${INSTALLER_PLANE_API_BASE:-http://127.0.0.1:8787}
  DOCTOR_PLANE_OK=0
  if ! (edge_plane_api_base_validate_or_die "$base") >/dev/null 2>&1; then
    doctor_report FAIL plane-api "INSTALLER_PLANE_API_BASE is not a loopback http URL: $base" 'unset it or point it at http://127.0.0.1:8787'
    return 0
  fi
  if [[ -z ${SECRET_PLANE_ADMIN_TOKEN:-} ]]; then
    doctor_report FAIL plane-api 'PLANE_ADMIN_TOKEN is missing from the env file' \
      'the env file is incomplete; restore it from backup or rerun the installer with --reconfigure'
    return 0
  fi
  if doctor_plane_get '/api/v1/cells'; then
    DOCTOR_PLANE_OK=1
    doctor_report PASS plane-api "admin API answered at $base"
  elif [[ $EDGE_PLANE_STATUS == 401 || $EDGE_PLANE_STATUS == 403 ]]; then
    doctor_report FAIL plane-api "admin API rejected PLANE_ADMIN_TOKEN (HTTP $EDGE_PLANE_STATUS)" \
      'the env file token and the running plane disagree; recreate plane with the current env file'
  else
    doctor_report FAIL plane-api "admin API unreachable at $base: $(edge_plane_failure_detail)" \
      'plane must be healthy and published on PLANE_BIND (default 127.0.0.1:8787); check the plane container logs'
  fi
}

doctor_skip_without_plane() {
  local check=$1
  doctor_report WARN "$check" 'skipped: the plane admin API is unavailable' 'fix the plane-api finding first'
}

# --------------------------------------------------------------- R2 stats

# Mirrors the runtime's accepted data-op identity. A bucket stored under a
# pre-rename physical id can never be scanned by the current cell.
doctor_r2_scope_supported() {
  local id=$1
  [[ $id =~ ^of-[A-Za-z0-9_-]{1,125}$ ]] && return 0
  [[ $id =~ ^ofp-[0-9a-fA-F]{26}$ ]] && return 0
  [[ $id =~ ^ofp_probe_[0-9a-fA-F]{26}$ ]] && return 0
  return 1
}

doctor_check_r2_stats() {
  local count index name id error failures=0 unsupported=0
  local buckets_flat

  if ((DOCTOR_PLANE_OK == 0)); then
    doctor_skip_without_plane r2-stats
    return 0
  fi
  if ! doctor_plane_get "/api/v1/cells/$DOCTOR_CELL_ID/r2/buckets"; then
    doctor_report FAIL r2-stats "cannot list R2 buckets: $(edge_plane_failure_detail)" \
      'check the plane container logs'
    return 0
  fi
  buckets_flat="$INSTALLER_TMPDIR/doctor-r2-buckets.flat"
  cp "$DOCTOR_FLAT" "$buckets_flat"
  DOCTOR_FLAT=$buckets_flat
  count=$(json_array_count "$DOCTOR_FLAT" /data/buckets)
  for ((index = 0; index < count; index++)); do
    name=$(doctor_json "/data/buckets/$index/bucket_name")
    id=$(doctor_json "/data/buckets/$index/bucket_id")
    if ! doctor_r2_scope_supported "$id"; then
      unsupported=$((unsupported + 1))
      doctor_report FAIL r2-stats "bucket $name uses legacy physical id $id, which the cell runtime cannot scan" \
        'migrate or recreate the bucket with a current physical id; object data may need an explicit migration'
    fi
  done

  if ! doctor_plane_get "/api/v1/observability/operations?cell=$DOCTOR_CELL_ID&kind=R2_STATS&status=FAILED&limit=100"; then
    doctor_report FAIL r2-stats "cannot read R2 stats failures: $(edge_plane_failure_detail)" \
      'check the plane container logs'
    return 0
  fi
  failures=$(json_array_count "$DOCTOR_FLAT" /data/operations)
  for ((index = 0; index < failures; index++)); do
    name=$(doctor_json "/data/operations/$index/resource/name")
    [[ -n $name ]] || name=$(doctor_json "/data/operations/$index/resource/id")
    [[ -n $name ]] || name='unknown bucket'
    error=$(doctor_json "/data/operations/$index/error")
    case $error in
      R2_PROVIDER_AUTH*)
        doctor_report FAIL r2-stats "bucket $name: R2 provider credentials were rejected ($error)" \
          "update the bucket backend credentials with POST /api/v1/cells/$DOCTOR_CELL_ID/r2/buckets/$name/probe, then rerun doctor"
        ;;
      *)
        doctor_report FAIL r2-stats "bucket $name: periodic scan failed ($error)" \
          'check the cell-controller logs and the bucket backend, then rerun doctor after the next scan'
        ;;
    esac
  done
  if ((failures == 0 && unsupported == 0)); then
    doctor_report PASS r2-stats "no unresolved R2 stats failures across $count buckets"
  fi
}

# ------------------------------------------------------------ cell -> plane

doctor_check_cell_to_plane() {
  local status revision issued issued_epoch age
  if ((DOCTOR_PLANE_OK == 0)); then
    doctor_skip_without_plane cell-plane
    return 0
  fi
  # System renewals are included on purpose: the plane re-signs every cell
  # periodically, so the newest row is a recent heartbeat even when nobody
  # deployed anything.
  if ! doctor_plane_get "/api/v1/cells/$DOCTOR_CELL_ID/publications?includeSystem=true&limit=1"; then
    doctor_report FAIL cell-plane "cannot read publications for cell $DOCTOR_CELL_ID: $(edge_plane_failure_detail)" \
      'check the plane container logs'
    return 0
  fi
  status=$(doctor_json /data/publications/0/ackStatus)
  revision=$(doctor_json /data/publications/0/revision)
  issued=$(doctor_json /data/publications/0/issuedAt)
  if [[ -z $status ]]; then
    doctor_report WARN cell-plane "cell $DOCTOR_CELL_ID has no publication yet" \
      'deploy a worker, or check cell-init and cell-controller logs if this is not a fresh install'
    return 0
  fi
  age=0
  if issued_epoch=$(doctor_iso_epoch "$issued"); then
    age=$(($(doctor_now_epoch) - issued_epoch))
    ((age < 0)) && age=0
  fi
  case $status in
    ACKED|APPLIED)
      doctor_report PASS cell-plane "cell $DOCTOR_CELL_ID acknowledged revision $revision ($status)"
      ;;
    PARTIAL|REJECTED)
      doctor_report WARN cell-plane "cell $DOCTOR_CELL_ID reached the plane but answered $status for revision $revision" \
        'see the failing tenants in the console publication history and the cell-controller logs'
      ;;
    PENDING)
      if ((age > DOCTOR_CELL_ACK_FAIL_SECONDS)); then
        doctor_report FAIL cell-plane "cell $DOCTOR_CELL_ID has not acknowledged revision $revision for $(doctor_age_text "$age")" \
          "the cell cannot pull from the plane: check the $(doctor_cell_path_containers)"
      else
        doctor_report PASS cell-plane "cell $DOCTOR_CELL_ID has revision $revision pending for $(doctor_age_text "$age")"
      fi
      ;;
    *)
      doctor_report FAIL cell-plane "newest publication for cell $DOCTOR_CELL_ID is $status (revision $revision)" \
        "the cell stopped acknowledging: check the $(doctor_cell_path_containers)"
      ;;
  esac
}

# --------------------------------------------------------- runners -> plane

doctor_exec_plane_probe() {
  local service=$1 container out
  container=$(doctor_container_for "$service" || true)
  if [[ -z $container ]]; then
    doctor_report FAIL runner-plane "$service: no container to probe from" "start it: docker compose ... up -d $service"
    return 1
  fi
  if out=$(installer_controlled_docker exec "$container" node -e "$DOCTOR_PLANE_HEALTH_SCRIPT" 2>&1); then
    doctor_report PASS runner-plane "$service reaches http://plane:8787/healthz"
    return 0
  fi
  doctor_report FAIL runner-plane "$service cannot reach http://plane:8787/healthz: ${out:0:140}" \
    "check that $service and plane share a compose network and that plane is healthy; docker logs --tail 100 $container"
  return 1
}

doctor_check_runners_to_plane() {
  local status requested requested_epoch finished finished_epoch error index max_age now count

  if ((DOCTOR_DOCKER_OK)); then
    doctor_exec_plane_probe backup-runner || true
    if doctor_profile_enabled gitdeploy; then
      doctor_exec_plane_probe git-runner || true
    fi
    if doctor_profile_enabled builds; then
      doctor_exec_plane_probe build-runner || true
    fi
  fi

  if ((DOCTOR_PLANE_OK == 0)); then
    doctor_skip_without_plane backup-jobs
    return 0
  fi
  if ! doctor_plane_get '/api/v1/backups'; then
    doctor_report FAIL backup-jobs "cannot read backup history: $(edge_plane_failure_detail)" 'check the plane container logs'
    return 0
  fi
  DOCTOR_BACKUPS_FLAT="$INSTALLER_TMPDIR/doctor-backups.flat"
  cp "$DOCTOR_FLAT" "$DOCTOR_BACKUPS_FLAT"
  count=$(json_array_count "$DOCTOR_FLAT" /data/backups)
  if ((count == 0)); then
    doctor_report WARN backup-jobs 'no backup job has run yet' \
      'trigger one from the console Backups page (or POST /api/v1/backups) and re-run doctor'
    return 0
  fi
  now=$(doctor_now_epoch)
  status=$(doctor_json /data/backups/0/status)
  requested=$(doctor_json /data/backups/0/requestedAt)
  if [[ $status == pending ]] && requested_epoch=$(doctor_iso_epoch "$requested") && \
     ((now - requested_epoch > DOCTOR_BACKUP_PENDING_FAIL_SECONDS)); then
    doctor_report FAIL backup-jobs "backup job pending for $(doctor_age_text $((now - requested_epoch))); backup-runner is not claiming jobs" \
      'check the backup-runner logs and that its plane_backup_token secret matches the plane'
    return 0
  fi
  if [[ $status == failed ]]; then
    error=$(doctor_json /data/backups/0/error)
    doctor_report FAIL backup-jobs "latest backup job failed: ${error:0:160}" 'check the backup-runner container logs, fix the cause and trigger a manual backup'
    return 0
  fi

  for ((index = 0; index < count; index++)); do
    [[ $(doctor_json "/data/backups/$index/status") == done ]] || continue
    finished=$(doctor_json "/data/backups/$index/finishedAt")
    if finished_epoch=$(doctor_iso_epoch "$finished"); then
      max_age=$((DOCTOR_BACKUP_HOURS * 2 * 3600))
      if ((DOCTOR_BACKUP_HOURS > 0 && now - finished_epoch > max_age)); then
        doctor_report WARN backup-jobs "last successful backup finished $(doctor_age_text $((now - finished_epoch))) ago (schedule every ${DOCTOR_BACKUP_HOURS}h)" \
          'backup-runner may be stuck: check its logs and trigger a manual backup'
      else
        doctor_report PASS backup-jobs "last successful backup finished $(doctor_age_text $((now - finished_epoch))) ago (latest job: $status)"
      fi
      return 0
    fi
  done
  doctor_report WARN backup-jobs "no successful backup yet (latest job: $status)" 'wait for the running job, or check the backup-runner logs'
}

# ------------------------------------------------------- backup destination

doctor_check_backup_destinations() {
  local container out count index id name enabled bucket hit job upload status error any=0

  if ((DOCTOR_DOCKER_OK)); then
    container=$(doctor_container_for backup-runner || true)
    if [[ -n $container ]]; then
      if out=$(installer_controlled_docker exec "$container" sh -c 'test -d /backups && test -w /backups' 2>&1); then
        doctor_report PASS backup-dest 'local backup volume /backups is writable by backup-runner'
      else
        doctor_report FAIL backup-dest "local backup volume /backups is not writable by backup-runner ${out:0:120}" \
          'check the backup-data volume and free disk space under the docker root'
      fi
    fi
  fi

  if [[ -z $DOCTOR_AGE_RECIPIENTS ]]; then
    if [[ $DOCTOR_BACKUP_ALLOW_PLAINTEXT == 1 ]]; then
      doctor_report WARN backup-dest 'OPENFLARE_BACKUP_AGE_RECIPIENTS is empty: backups are written unencrypted because OPENFLARE_BACKUP_ALLOW_PLAINTEXT=1, and container volume backups are disabled' \
        'set an age public key (age1...) in the env file and remove the plaintext override; see docs/backup.zh-CN.md'
    else
      doctor_report WARN backup-dest 'OPENFLARE_BACKUP_AGE_RECIPIENTS is empty: backup-runner fails every backup job without writing an artifact, so system backups are disabled and container volume backups are blocked' \
        'set an age public key (age1...) in the env file, or explicitly set OPENFLARE_BACKUP_ALLOW_PLAINTEXT=1 for an unencrypted install; see docs/backup.zh-CN.md'
    fi
  elif [[ ! $DOCTOR_AGE_RECIPIENTS =~ (^|,)age1[02-9ac-hj-np-z]{58}(,|$) ]]; then
    doctor_report WARN backup-dest 'OPENFLARE_BACKUP_AGE_RECIPIENTS has no age1... recipient: container volume backups are disabled (SSH recipients cover system backups only)' \
      'add an age X25519 public key (age1...) next to the SSH key and recreate plane; see docs/backup.zh-CN.md'
  fi

  if ((DOCTOR_PLANE_OK == 0)); then
    doctor_skip_without_plane backup-dest
    return 0
  fi
  if ! doctor_plane_get '/api/v1/backup-destinations'; then
    doctor_report FAIL backup-dest "cannot read backup destinations: $(edge_plane_failure_detail)" 'check the plane container logs'
    return 0
  fi
  cp "$DOCTOR_FLAT" "$INSTALLER_TMPDIR/doctor-destinations.flat"
  count=$(json_array_count "$DOCTOR_FLAT" /data/destinations)
  for ((index = 0; index < count; index++)); do
    DOCTOR_FLAT="$INSTALLER_TMPDIR/doctor-destinations.flat"
    id=$(doctor_json "/data/destinations/$index/id")
    name=$(doctor_json "/data/destinations/$index/name")
    enabled=$(doctor_json "/data/destinations/$index/enabled")
    bucket=$(doctor_json "/data/destinations/$index/bucket")
    [[ $enabled == true ]] || continue
    any=1
    # Doctor never holds destination credentials. The evidence that a
    # destination is writable is the runner's own newest upload report.
    hit=''
    if [[ -s ${DOCTOR_BACKUPS_FLAT:-} ]]; then
      hit=$(awk -F '\t' -v id="$id" '
        $1 ~ /^\/data\/backups\/[0-9]+\/uploads\/[0-9]+\/destinationId$/ && $3 == id {
          split($1, p, "/"); print p[4] " " p[6]; exit
        }' "$DOCTOR_BACKUPS_FLAT")
    fi
    if [[ -z $hit ]]; then
      doctor_report WARN backup-dest "offsite $name (bucket $bucket): no upload recorded yet" \
        'trigger a manual backup to prove the destination is writable'
      continue
    fi
    job=${hit%% *}
    upload=${hit#* }
    DOCTOR_FLAT=$DOCTOR_BACKUPS_FLAT
    status=$(doctor_json "/data/backups/$job/uploads/$upload/status")
    error=$(doctor_json "/data/backups/$job/uploads/$upload/error")
    if [[ $status == done ]]; then
      doctor_report PASS backup-dest "offsite $name (bucket $bucket): last upload succeeded"
    else
      doctor_report FAIL backup-dest "offsite $name (bucket $bucket): last upload failed: ${error:0:160}" \
        'check the endpoint, bucket and credentials of this destination in the console, then trigger a manual backup'
    fi
  done
  if ((any == 0)); then
    doctor_report WARN backup-dest 'no enabled offsite destination: backups exist only on this host' \
      'add an S3-compatible destination in the console Backups page'
  fi
}

# ------------------------------------------------------- builds profile

# The builds profile (first-party registry + auth shim + build-runner) is
# operator-enabled through COMPOSE_PROFILES plus the env-file settings in
# docs/operations.md ("First-party build registry"). Doctor validates those
# settings here: the registry hostname the plane and shim share, the gated
# PLANE_IMAGE_BUILDS switch, and non-empty secret/TLS source files. Values
# are never printed — only whether each required file exists and is non-empty.
doctor_check_builds_profile() {
  local host host_name host_port host_valid hostname_alias quota source path problems=0

  if ! doctor_profile_enabled builds; then
    doctor_report PASS builds 'builds profile off (image builds and the first-party registry are disabled)'
    return 0
  fi

  host=$(doctor_env PLANE_BUILD_REGISTRY_HOST)
  # The host may carry an explicit :port (cells and the push claim use it
  # verbatim); DNS on the builds network still only knows the bare name.
  host_name='' host_port='' host_valid=0
  if [[ $host =~ ^([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?)(:([0-9]{1,5}))?$ ]]; then
    host_name=${BASH_REMATCH[1]}
    host_port=${BASH_REMATCH[4]}
    if [[ -z $host_port ]] || ((10#$host_port >= 1 && 10#$host_port <= 65535)); then
      host_valid=1
    fi
  fi
  if [[ -z $host ]]; then
    doctor_report FAIL builds 'PLANE_BUILD_REGISTRY_HOST is empty' \
      'set PLANE_BUILD_REGISTRY_HOST to the registry hostname (for example registry.example.com), then recreate plane and build-registry'
    problems=$((problems + 1))
  elif ((host_valid == 0)); then
    doctor_report FAIL builds "PLANE_BUILD_REGISTRY_HOST is not a hostname with an optional port (got $host)" \
      'set it to the registry hostname without a scheme, optionally with :port (for example registry.example.com or registry.example.com:5000), then recreate plane and build-registry'
    problems=$((problems + 1))
  elif [[ -n $host_port ]]; then
    # The shim's second builds-network alias (PLANE_BUILD_REGISTRY_HOSTNAME)
    # must be exactly the bare name, or plane and the runner cannot reach it.
    hostname_alias=$(doctor_env PLANE_BUILD_REGISTRY_HOSTNAME)
    if [[ -z $hostname_alias ]]; then
      doctor_report FAIL builds "PLANE_BUILD_REGISTRY_HOST carries a port ($host) but PLANE_BUILD_REGISTRY_HOSTNAME is empty" \
        "set PLANE_BUILD_REGISTRY_HOSTNAME=$host_name so the registry name resolves on the builds network, then recreate build-registry"
      problems=$((problems + 1))
    elif [[ $(printf '%s' "$hostname_alias" | tr '[:upper:]' '[:lower:]') != "$(printf '%s' "$host_name" | tr '[:upper:]' '[:lower:]')" ]]; then
      doctor_report FAIL builds "PLANE_BUILD_REGISTRY_HOSTNAME ($hostname_alias) does not match the host in PLANE_BUILD_REGISTRY_HOST ($host)" \
        "set PLANE_BUILD_REGISTRY_HOSTNAME=$host_name, then recreate build-registry"
      problems=$((problems + 1))
    fi
  fi
  if [[ $(doctor_env PLANE_IMAGE_BUILDS 0) != 1 ]]; then
    doctor_report FAIL builds 'PLANE_IMAGE_BUILDS is not 1' \
      'set PLANE_IMAGE_BUILDS=1 in the env file and recreate plane, or remove the builds profile'
    problems=$((problems + 1))
  fi
  if [[ $(doctor_env PLANE_BUILD_RUNNER_TOKEN_FILE) != '/run/secrets/build_runner_token' ]]; then
    doctor_report FAIL builds 'PLANE_BUILD_RUNNER_TOKEN_FILE does not point at /run/secrets/build_runner_token' \
      'point PLANE_BUILD_RUNNER_TOKEN_FILE at the mounts the builds profile provides and recreate plane and build-runner'
    problems=$((problems + 1))
  fi
  if [[ $(doctor_env PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE) != '/run/secrets/build_registry_credential_secret' ]]; then
    doctor_report FAIL builds 'PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE does not point at /run/secrets/build_registry_credential_secret' \
      'point PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE at the shared registry credential secret mount and recreate plane and build-registry'
    problems=$((problems + 1))
  fi
  for source in OPENFLARE_BUILD_RUNNER_TOKEN_SOURCE OPENFLARE_BUILD_REGISTRY_CREDENTIAL_SECRET_SOURCE; do
    path=$(doctor_env "$source")
    if [[ -z $path || ! -s $path ]]; then
      doctor_report FAIL builds "$source does not point at a non-empty secret file" \
        'write the secret file under the config-root secrets directory (mode 0640, state group 10002) and point the source variable at it'
      problems=$((problems + 1))
    fi
  done
  if [[ $(doctor_env BUILD_REGISTRY_ALLOW_INSECURE_HTTP 0) == 1 ]]; then
    doctor_report WARN builds 'BUILD_REGISTRY_ALLOW_INSECURE_HTTP=1: the registry serves plain HTTP' \
      'remove the opt-in and configure TLS cert/key material for the registry hostname'
  else
    for source in OPENFLARE_BUILD_REGISTRY_TLS_CERT_SOURCE OPENFLARE_BUILD_REGISTRY_TLS_KEY_SOURCE; do
      path=$(doctor_env "$source")
      if [[ -z $path || ! -s $path ]]; then
        doctor_report FAIL builds "$source does not point at a non-empty TLS file" \
          'provide the registry TLS certificate/key for PLANE_BUILD_REGISTRY_HOST, or explicitly opt into plain HTTP with BUILD_REGISTRY_ALLOW_INSECURE_HTTP=1 for local development'
        problems=$((problems + 1))
      fi
    done
  fi
  quota=$(doctor_env BUILD_REGISTRY_TEAM_STORAGE_QUOTA_BYTES 10737418240)
  if [[ ! $quota =~ ^[0-9]+$ ]]; then
    doctor_report FAIL builds "BUILD_REGISTRY_TEAM_STORAGE_QUOTA_BYTES is not a byte count (got $quota)" \
      'set it to a non-negative integer byte count (0 disables the registry-side quota)'
    problems=$((problems + 1))
  fi

  if ((problems == 0)); then
    if [[ $(doctor_env BUILD_REGISTRY_ALLOW_INSECURE_HTTP 0) == 1 ]]; then
      doctor_report PASS builds "registry host $host: secrets present, plain HTTP opted in (team quota $quota bytes)"
    else
      doctor_report PASS builds "registry host $host: token, credential secret and TLS material present (team quota $quota bytes)"
    fi
  fi
}

doctor_check_builds_runtime() {
  local mode runtime runtimes problems=0

  doctor_profile_enabled builds || return 0
  mode=$(doctor_env OPENFLARE_TRUST_MODE single-owner)
  runtime=$(doctor_env BUILD_RUNNER_RUNTIME auto)
  case $mode in
    single-owner|shared) ;;
    *) mode=single-owner ;;
  esac
  case $runtime in
    runsc|auto|runc) ;;
    *)
      doctor_report FAIL builds-runtime "BUILD_RUNNER_RUNTIME must be runsc, auto or runc (got $runtime)" \
        'set BUILD_RUNNER_RUNTIME to runsc, auto or runc, then recreate build-runner'
      problems=$((problems + 1))
      ;;
  esac
  if [[ $mode == shared && $runtime != runsc ]]; then
    doctor_report FAIL builds-runtime "shared trust mode requires BUILD_RUNNER_RUNTIME=runsc for image builds (got $runtime)" \
      'set BUILD_RUNNER_RUNTIME=runsc in the env file, install gVisor, then recreate build-runner'
    problems=$((problems + 1))
  fi
  runtimes=''
  if ((DOCTOR_DOCKER_OK)); then
    runtimes=$(installer_controlled_docker info --format '{{json .Runtimes}}' 2>/dev/null || true)
  fi
  if [[ $runtimes != *'"runsc"'* ]]; then
    if [[ $mode == shared ]]; then
      doctor_report FAIL builds-runtime 'shared trust mode requires the gVisor runsc runtime for image builds, but dockerd has no runsc runtime' \
        'install gVisor, register runsc with dockerd, then recreate build-runner'
    else
      doctor_report WARN builds-runtime 'dockerd has no runsc runtime; image builds fall back to runc with relaxed seccomp, AppArmor and masked /proc paths' \
        'install gVisor and register runsc with dockerd, or use --trust-mode shared to require runsc'
    fi
    problems=$((problems + 1))
  fi
  if ((problems == 0)); then
    if [[ $mode == shared ]]; then
      doctor_report PASS builds-runtime "shared trust mode requires runsc and dockerd provides it (BUILD_RUNNER_RUNTIME=$runtime)"
    else
      doctor_report PASS builds-runtime "dockerd provides runsc (BUILD_RUNNER_RUNTIME=$runtime)"
    fi
  fi
}

# --------------------------------------------------------------------- main

# New installs turn on Containers, Standalone containers (single-owner trust
# mode) and image builds; an upgrade keeps what the install stored and never
# turns them on (scripts/upgrade/feature-defaults.json, policy "keep"). So an
# upgraded install that never opted in hears here, once per doctor run, which
# features it lacks and the one command that enables them. Informational only.
doctor_check_feature_defaults() {
  local trust_mode
  local -a off=() flags=()
  trust_mode=$(doctor_env OPENFLARE_TRUST_MODE single-owner)
  if [[ $(doctor_env OPENFLARE_ENABLE_CONTAINERS 0) != 1 ]]; then
    off+=(Containers)
    flags+=(--enable-containers)
  fi
  if [[ $trust_mode == single-owner && $(doctor_env OPENFLARE_ENABLE_STANDALONE_CONTAINERS 0) != 1 ]]; then
    off+=('Standalone containers')
    flags+=(--enable-standalone-containers)
  fi
  if [[ $(doctor_env OPENFLARE_ENABLE_BUILDS 0) != 1 ]]; then
    off+=('image builds')
    flags+=(--enable-builds)
  fi
  if ((${#off[@]} == 0)); then
    doctor_report PASS features 'Containers, Standalone containers and image builds match the new-install defaults'
    return 0
  fi
  local joined='' index
  for index in "${!off[@]}"; do
    if ((index == 0)); then
      joined=${off[0]}
    elif ((index == ${#off[@]} - 1)); then
      joined+=" and ${off[$index]}"
    else
      joined+=", ${off[$index]}"
    fi
  done
  doctor_report INFO features "$joined off on this install (new installs turn them on; upgrades keep them off)" \
    "Containers need gVisor (runsc); enable with: install.sh --reconfigure ${flags[*]}"
}

installer_doctor_run() {
  DOCTOR_PASS=0
  DOCTOR_WARN=0
  DOCTOR_FAIL=0
  DOCTOR_DOCKER_OK=0
  DOCTOR_PLANE_OK=0
  DOCTOR_BACKUPS_FLAT=''

  printf 'OpenFlare doctor\n'
  if doctor_load_config; then
    doctor_prepare_ca
    doctor_check_containers
    doctor_check_rendered_cell_config
    doctor_check_trust_mode
    doctor_check_standalone_public_tcp
    doctor_check_host_resources
    doctor_check_reclaimable
    doctor_check_release_images
    doctor_check_host_state
    doctor_check_clock
    doctor_check_dns
    doctor_check_tls
    doctor_check_edge_to_cell
    doctor_check_plane_api
    doctor_check_r2_stats
    doctor_check_cell_to_plane
    doctor_check_runners_to_plane
    doctor_check_backup_destinations
    doctor_check_builds_profile
    doctor_check_builds_runtime
    doctor_check_feature_defaults
  fi
  printf '\n%d passed, %d warnings, %d failed\n' "$DOCTOR_PASS" "$DOCTOR_WARN" "$DOCTOR_FAIL"
  ((DOCTOR_FAIL == 0))
}

installer_doctor_or_exit() {
  if [[ ${INSTALLER_REPAIR_UPDATER:-0} == 1 || ${INSTALLER_RECONFIGURE:-0} == 1 ]]; then
    die_usage 'E_DOCTOR_INPUT' '--doctor cannot be combined with --repair-updater or --reconfigure'
  fi
  # Called in a condition context on purpose: doctor must report every
  # finding, so one failing probe may not abort the run through errexit.
  if installer_doctor_run; then
    exit 0
  fi
  exit 1
}
