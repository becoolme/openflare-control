# shellcheck shell=bash
# `ofctl` — operator CLI for a self-hosted Docker all-in-one installation.
#
# This is not a second installer implementation. `install`, `doctor` and
# `repair-updater` delegate to the existing installer flow and libraries.
# Day-2 commands resolve the installation from its authoritative env file
# through install/lib/installation.sh, the same resolution the updater uses.
# `upgrade` delegates to the updater's own job API so there is exactly one
# upgrade implementation and one job/lock/admission path.

if [[ -n ${OPENFLARE_INSTALL_CLI_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_CLI_SH=1

OFCTL_JSON=0
OFCTL_ASSUME_YES=0
OFCTL_CONFIRM_PURGE=0
OFCTL_ARGS=()
OFCTL_UPDATER_CONTAINER=''
OFCTL_PLANE_CONTAINER=''
OFCTL_ROLLBACK_TARGET=''
OFCTL_ROLLBACK_FROM=''
OFCTL_POLL_INTERVAL=${OFCTL_POLL_INTERVAL:-2}
OFCTL_UPGRADE_TIMEOUT_SECONDS=${OFCTL_UPGRADE_TIMEOUT_SECONDS:-3600}
OFCTL_BACKUP_TIMEOUT_SECONDS=${OFCTL_BACKUP_TIMEOUT_SECONDS:-3600}
OFCTL_CERT_PROBE_TIMEOUT_SECONDS=${OFCTL_CERT_PROBE_TIMEOUT_SECONDS:-10}
[[ $OFCTL_CERT_PROBE_TIMEOUT_SECONDS =~ ^[1-9][0-9]*$ ]] || OFCTL_CERT_PROBE_TIMEOUT_SECONDS=10

# Day-2 configuration keys `ofctl config set` may change through the
# installer's reconfigure path. Secrets, the release pin and installation
# layout keys are deliberately absent: they have their own supported paths.
OFCTL_CONFIG_SETTABLE_KEYS=(
  OPENFLARE_BASE_DOMAIN
  OPENFLARE_WORKER_BASE_DOMAIN
  OPENFLARE_CONSOLE_HOST
  OPENFLARE_API_HOST
  OPENFLARE_ACME_EMAIL
  OPENFLARE_ACME_CA_SERVER
  OPENFLARE_ACME_CA_CERTIFICATES
  OPENFLARE_ACME_CA_SERVER_NAME
  TRAEFIK_LOG_LEVEL
  OPENFLARE_PUBLIC_IPV4
  OPENFLARE_CREATE_DNS_RECORDS
  OPENFLARE_ENABLE_UPDATER
  OPENFLARE_ENABLE_GIT_DEPLOY
  OPENFLARE_ENABLE_CONTAINERS
  OPENFLARE_ENABLE_BUILDS
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS
  OPENFLARE_CONTAINER_ALLOW_RUNC_DEV
  OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE
  OPENFLARE_CONTAINER_RUNTIME
  OPENFLARE_STANDALONE_RUNTIME
  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS
  OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS
  OPENFLARE_TCP_INGRESS_PORTS
  OPENFLARE_CLOUDFLARE_EDGE_MODE
  OPENFLARE_REGISTRY
  OPENFLARE_UPDATE_CHANNEL
  OPENFLARE_UPDATER_URL
  OPENFLARE_BACKUP_AGE_RECIPIENTS
  OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS
  OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS
  OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS
  OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS
  OPENFLARE_BACKUP_JOB_TIMEOUT_MS
  OPENFLARE_GITHUB_WEBHOOK_HOST
  OPENFLARE_GITHUB_APP_ID
  OPENFLARE_GIT_BUILDER_EGRESS
  OPENFLARE_GIT_BUILDER_CPUS
  OPENFLARE_GIT_BUILDER_MEMORY
  OPENFLARE_GIT_BUILDER_PIDS_LIMIT
  OPENFLARE_GIT_BUILDER_TIMEOUT_MS
  OPENFLARE_GIT_VERIFY_PROBE
  PLANE_RESERVED_WORKER_LABELS
  OF_PORT
  WORKERS_DNS_PORT
  OF_TLS_BIND
  CONSOLE_PUBLIC_ORIGIN
  OPENFLARE_SCALE_TO_ZERO
  OPENFLARE_SCALE_TO_ZERO_IDLE_MS
)
# Service resource limits share the same per-service override table as the
# installer and Compose file, so a tuning change can go through config set.
for _limit_entry in "${INSTALLER_SERVICE_LIMITS[@]}"; do
  _limit_service=${_limit_entry%%|*}
  OFCTL_CONFIG_SETTABLE_KEYS+=(
    "OPENFLARE_${_limit_service}_CPUS"
    "OPENFLARE_${_limit_service}_MEMORY"
    "OPENFLARE_${_limit_service}_PIDS_LIMIT"
  )
done
unset _limit_entry _limit_service

ofctl_usage() {
  cat <<'USAGE'
Usage: ofctl <command> [options]

Operator CLI for a self-hosted Docker all-in-one OpenFlare installation.
`of` is the developer CLI; `ofctl` runs as root on the server and drives
Compose, certificates and volumes.

Commands:
  install [installer options]     run the installer (interactive by default,
                                  --non-interactive with flags/env, --config FILE
                                  to replay non-secret answers)
  status [--json]                 read-only release, service, updater and
                                  certificate state
  doctor                          read-only post-install health report;
                                  exits 1 on FAIL
  start [service]                 start the stack or one service
  stop [service]                  stop the stack or one service
  restart [service]               restart the stack or one service
  logs [service] [-f] [--since T] stream or print service logs
  upgrade [--to TAG] [--channel stable|rc] [--enable-updater] [--keep-images]
                                  start the updater's upgrade job and stream it
  rollback [--to TAG]             start the updater's rollback job to the
                                  previous release of the latest succeeded
                                  update and stream it
  ext list [--json]               list installed and registered extension status
  ext install ID IMAGE --scope S [--env K=V]... [--registry-username U
                                  --registry-password-stdin [--registry-server H]]
                                  install a digest-pinned extension as a Compose service
  ext upgrade ID IMAGE [--registry-username U --registry-password-stdin
                                  [--registry-server H]]
                                  upgrade an installed extension to a new digest
  ext remove ID [--purge]         stop and remove an extension, revoke its
                                  credential and keep its config unless --purge
  repair-updater                  repair only the updater container
  config get KEY                  print one non-secret configuration value
  config set KEY VALUE            change one non-secret value through the
                                  installer's --reconfigure path, then reconcile
  config keys                     list the keys config set accepts
  ext config set ID KEY --file PATH [--content-type TYPE]
                                  store PATH as one opaque extension
                                  configuration value (max 64 KiB)
  backup [--output DIR]           enqueue the existing backup-runner job and
                                  copy its verified artifact to DIR (default: .)
  restore --prepare ARCHIVE --sha256 HEX [--identity FILE] [--plan-out FILE]
                                  verify, decrypt into staging and validate an
                                  archive; writes a restore plan, changes nothing
                                  (HEX must be the console/API artifactSha256)
  restore --confirm --plan FILE [--identity FILE]
                                  apply a prepared system restore (destructive;
                                  requires a release checkout for scripts/restore.sh)
  uninstall [--purge-data [--confirm-purge]]
                                  stop and remove the stack; keeps volumes and
                                  the config root unless --purge-data is
                                  confirmed by typing "purge" (or by the
                                  explicit --confirm-purge flag)

Common options:
  --config-root PATH              default: /var/lib/openflare
  --env-file PATH                 default: <config-root>/.env
  --install-dir PATH              default: the env file's install directory
  --dry-run                       print planned actions without changing the host
  --json                          machine-readable output (status)
  --yes                           answer confirmation prompts
  --verbose                       debug logging
  --version                       print this ofctl's release tag
  --help                          show this help

`ofctl` refuses to manage an installation pinned to a different release,
except for `upgrade`, `rollback`, `ext`, `doctor` and `status`. Every mutating
command takes the installer lock and honours the updater-exclusion check.
USAGE
}

ofctl_print_version() {
  printf '%s\n' "${OPENFLARE_INSTALLER_RELEASE_TAG:-dev}"
}

ofctl_init() {
  installer_init_core
  # Mutating commands take the install lock without ever running the
  # installer's argument defaults, so establish the shared config-root
  # default here. An explicit environment value or --config-root (parsed
  # before ofctl_init) always wins.
  installation_ensure_config_root_default
}

# Common option parsing. Command-specific flags are left in OFCTL_ARGS for the
# command parser, which must reject anything it does not understand.
ofctl_parse_options() {
  OFCTL_ARGS=()
  OFCTL_JSON=0
  OFCTL_ASSUME_YES=0
  OFCTL_CONFIRM_PURGE=0
  INSTALLER_DRY_RUN=${INSTALLER_DRY_RUN:-0}
  while (($#)); do
    local arg=$1
    case $arg in
      --dry-run)
        INSTALLER_DRY_RUN=1
        # The install flow re-reads its own defaults (`installer_init_defaults`)
        # when a command delegates to it, so the flag must survive that reset.
        export OPENFLARE_INSTALLER_DRY_RUN=1
        ;;
      --verbose|-v)
        INSTALLER_VERBOSE=1
        export OPENFLARE_INSTALLER_VERBOSE=1
        ;;
      --json)
        OFCTL_JSON=1
        ;;
      --yes|-y)
        OFCTL_ASSUME_YES=1
        ;;
      --config-root)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_CONFIG_ROOT=$1
        ;;
      --config-root=*)
        OPENFLARE_CONFIG_ROOT=${arg#*=}
        ;;
      --env-file)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_ENV_FILE=$1
        ;;
      --env-file=*)
        OPENFLARE_ENV_FILE=${arg#*=}
        ;;
      --install-dir)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_INSTALL_DIR=$1
        ;;
      --install-dir=*)
        OPENFLARE_INSTALL_DIR=${arg#*=}
        ;;
      --)
        shift
        OFCTL_ARGS+=("$@")
        break
        ;;
      *)
        OFCTL_ARGS+=("$1")
        ;;
    esac
    shift
  done
}

ofctl_run() {
  local rendered
  rendered=$(render_command "$@")
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would run: $rendered"
    return 0
  fi
  log_verbose "run: $rendered"
  "$@"
}

ofctl_load_installation() {
  installation_load_or_die
  installation_resolve_overlays_or_die
  installation_compose_argv
}

ofctl_begin_mutation() {
  # The stored release pin is installation state: read and enforce it only
  # after the lock is held, so a concurrent reconfigure cannot change it
  # between the check and the mutation.
  installer_acquire_install_lock
  installation_require_alignment_or_die
  installer_updater_exclusion_check
}

# `upgrade` is the deliberate cross-release path: the updater owns the release
# transition, so the CLI that starts it does not have to match the stored tag.
ofctl_begin_cross_release_mutation() {
  installer_acquire_install_lock
  installer_updater_exclusion_check
}

ofctl_validate_service_or_die() {
  local service=$1 services
  [[ $service =~ ^[a-z0-9][a-z0-9_-]*$ ]] || \
    die_usage 'E_CLI' "invalid service name: $service"
  if ! services=$(installation_compose_query config --services 2>/dev/null); then
    die_input 'E_COMPOSE_CONFIG' 'unable to resolve the compose service list'
  fi
  if ! printf '%s\n' "$services" | grep -Fxq -- "$service"; then
    die_input 'E_SERVICE_UNKNOWN' "unknown service: $service"
  fi
}

ofctl_single_service_arg_or_die() {
  (($# <= 1)) || die_usage 'E_CLI' "unexpected positional argument: $1"
  printf '%s' "${1:-}"
}

# ------------------------------------------------------------------ install

ofctl_cmd_install() {
  # A release-packaged ofctl knows the only release it may install. Default
  # to it so the one-line bootstrap does not have to repeat the tag.
  if [[ -z ${OPENFLARE_VERSION:-} && ${OPENFLARE_INSTALLER_RELEASE_TAG:-dev} != dev ]]; then
    export OPENFLARE_VERSION=$OPENFLARE_INSTALLER_RELEASE_TAG
  fi
  installer_run_install "$@"
}

ofctl_cmd_doctor() {
  installer_run_install doctor "$@"
}

ofctl_cmd_repair_updater() {
  installer_run_install --repair-updater "$@"
}

# ------------------------------------------------------------------- status

ofctl_json_escape() {
  local value=$1
  value=${value//\\/\\\\}
  value=${value//\"/\\\"}
  value=${value//$'\n'/\\n}
  value=${value//$'\r'/\\r}
  value=${value//$'\t'/\\t}
  printf '%s' "$value"
}

ofctl_collect_services() {
  installer_controlled_docker ps -a \
    --filter label=com.docker.compose.project=openflare-all-in-one \
    --format '{{.Label "com.docker.compose.service"}}|{{.Names}}|{{.State}}|{{.Status}}' 2>/dev/null
}

ofctl_service_health() {
  case $1 in
    *'(healthy)'*) printf 'healthy' ;;
    *'(unhealthy)'*) printf 'unhealthy' ;;
    *'(health: starting)'*) printf 'starting' ;;
    *) printf '' ;;
  esac
}

ofctl_updater_status_text() {
  local state line
  if [[ -z $OFCTL_UPDATER_CONTAINER ]]; then
    if installation_updater_enabled; then
      printf 'absent'
    else
      printf 'disabled'
    fi
    return 0
  fi
  state=$(installer_controlled_docker inspect --format '{{.State.Status}}' "$OFCTL_UPDATER_CONTAINER" 2>/dev/null || printf 'unknown')
  if [[ $state != running ]]; then
    printf '%s' "$state"
    return 0
  fi
  if ! line=$(updater_query_job_state "$OFCTL_UPDATER_CONTAINER"); then
    printf 'unknown'
    return 0
  fi
  case $line in
    INACTIVE) printf 'idle' ;;
    ACTIVE\|*) printf '%s' "${line#ACTIVE|}" ;;
    INTERRUPTED\|*) printf 'interrupted:%s' "${line#INTERRUPTED|}" ;;
    *) printf 'unknown' ;;
  esac
}

ofctl_certificate_not_after() {
  local host=$1 scan err
  command_exists openssl || return 1
  [[ -n $host ]] || return 1
  scan="$INSTALLER_TMPDIR/ofctl-cert.pem"
  err="$INSTALLER_TMPDIR/ofctl-cert.err"
  # Bound the handshake: a listener that accepts TCP but stalls TLS must
  # fail this probe closed instead of hanging `ofctl status` forever.
  if ! installer_exec_with_timeout "$OFCTL_CERT_PROBE_TIMEOUT_SECONDS" \
      openssl s_client -connect 127.0.0.1:443 -servername "$host" \
      </dev/null >"$scan" 2>"$err"; then
    return 1
  fi
  openssl x509 -noout -enddate -in "$scan" 2>/dev/null | sed -n 's/^notAfter=//p'
}

ofctl_epoch_from_certificate_date() {
  local value=$1
  [[ -n $value ]] || return 1
  if date -u -d "$value" +%s 2>/dev/null; then
    return 0
  fi
  date -u -j -f '%b %d %H:%M:%S %Y %Z' "$value" +%s 2>/dev/null
}

ofctl_certificate_hosts() {
  local key value
  for key in OPENFLARE_CONSOLE_HOST OPENFLARE_API_HOST OPENFLARE_GITHUB_WEBHOOK_HOST; do
    value=$(installation_env_value "$key" '')
    if [[ -n $value ]]; then
      printf '%s\n' "$value"
    fi
  done
}

# True when at least one usable public age or SSH recipient is configured.
# Mirrors the updater/backup-runner parser closely enough for status: a blank,
# comment-only or malformed value means pre-upgrade Postgres dumps are
# plaintext (or the updater refuses the upgrade) and backup-runner fails
# closed unless plaintext was explicitly accepted.
ofctl_backup_recipients_configured() {
  local raw=${1:-} entry
  local -a entries=()
  IFS=',' read -r -a entries <<<"$raw"
  for entry in "${entries[@]}"; do
    entry=${entry#"${entry%%[![:space:]]*}"}
    entry=${entry%"${entry##*[![:space:]]}"}
    [[ -n $entry && $entry != '#'* ]] || continue
    if [[ $entry =~ ^age1[0-9a-z]{58,}$ ]] || \
       [[ $entry =~ ^ssh-(ed25519|rsa)[[:space:]]+[A-Za-z0-9+/]+={0,2}([[:space:]].*)?$ ]]; then
      return 0
    fi
  done
  return 1
}

ofctl_cmd_status() {
  ofctl_parse_options "$@"
  set -- "${OFCTL_ARGS[@]}"
  (($# == 0)) || die_usage 'E_CLI' "unexpected argument: $1"
  ofctl_init
  installation_load_or_die
  OFCTL_UPDATER_CONTAINER=$(compose_container_for_service updater 2>/dev/null || true)
  OFCTL_PLANE_CONTAINER=$(compose_container_for_service plane 2>/dev/null || true)

  local rows='' updater_state='' now='' host not_after expires_in
  local backup_recipients='' backup_warning='' backups_encrypted=true
  local -a cert_hosts=() cert_values=()
  rows=$(ofctl_collect_services || true)
  updater_state=$(ofctl_updater_status_text)
  backup_recipients=$(installation_env_value OPENFLARE_BACKUP_AGE_RECIPIENTS '')
  if ! ofctl_backup_recipients_configured "$backup_recipients"; then
    backups_encrypted=false
    local backup_recipient_problem='OPENFLARE_BACKUP_AGE_RECIPIENTS is not set'
    if [[ -n ${backup_recipients//[[:space:]]/} ]]; then
      backup_recipient_problem='OPENFLARE_BACKUP_AGE_RECIPIENTS has no valid public age or SSH recipient'
    fi
    backup_warning="$backup_recipient_problem: pre-upgrade Postgres dumps are written in plaintext and backup-runner refuses unencrypted system backups unless OPENFLARE_BACKUP_ALLOW_PLAINTEXT=1. Configure a public age recipient with: ofctl config set OPENFLARE_BACKUP_AGE_RECIPIENTS age1..."
  fi
  now=$(date -u +%s 2>/dev/null || printf '')

  # The stable installation id lives in the plane database, so it is only
  # readable while the plane container answers. Status is read-only and must
  # still work when the plane is down, so a failed lookup degrades the field
  # instead of failing the command.
  local installation_id='' installation_created='' installation_version='' plane_response plane_rc=0
  if [[ -n $OFCTL_PLANE_CONTAINER ]]; then
    plane_response=$(ofctl_plane_request GET /api/v1/system/installation) || plane_rc=$?
    if ((plane_rc == 0)); then
      installation_id=$(ofctl_json_string_field "$plane_response" id) || installation_id=''
      installation_created=$(ofctl_json_string_field "$plane_response" createdAt) || installation_created=''
      installation_version=$(ofctl_json_string_field "$plane_response" version) || installation_version=''
      [[ $installation_id == inst_* ]] || installation_id=''
    fi
  fi

  while IFS= read -r host; do
    [[ -n $host ]] || continue
    not_after=$(ofctl_certificate_not_after "$host" 2>/dev/null || true)
    [[ -n $not_after ]] || continue
    cert_hosts+=("$host")
    cert_values+=("$not_after")
  done < <(ofctl_certificate_hosts)

  if [[ $OFCTL_JSON == 1 ]]; then
    local service name state status health first=1
    printf '{"releaseTag":"%s","installDir":"%s","envFile":"%s","services":[' \
      "$(ofctl_json_escape "$INSTALLATION_STORED_VERSION")" \
      "$(ofctl_json_escape "$INSTALLATION_INSTALL_DIR")" \
      "$(ofctl_json_escape "$INSTALLATION_ENV_FILE")"
    while IFS='|' read -r service name state status; do
      [[ -n $service ]] || continue
      health=$(ofctl_service_health "$status")
      if ((first == 0)); then printf ','; fi
      first=0
      printf '{"service":"%s","container":"%s","state":"%s","health":%s,"status":"%s"}' \
        "$(ofctl_json_escape "$service")" \
        "$(ofctl_json_escape "$name")" \
        "$(ofctl_json_escape "$state")" \
        "$([[ -n $health ]] && printf '"%s"' "$(ofctl_json_escape "$health")" || printf 'null')" \
        "$(ofctl_json_escape "$status")"
    done <<<"$rows"
    printf '],"updater":{"enabled":%s,"state":"%s"},"backups":{"encrypted":%s,"warning":%s},' \
      "$(installation_truthy "$INSTALLATION_ENABLE_UPDATER" && printf true || printf false)" \
      "$(ofctl_json_escape "$updater_state")" \
      "$([[ $backups_encrypted == true ]] && printf true || printf false)" \
      "$([[ -n $backup_warning ]] && printf '"%s"' "$(ofctl_json_escape "$backup_warning")" || printf 'null')"
    if [[ -n $installation_id ]]; then
      printf '"installation":{"id":"%s","createdAt":%s,"version":%s},' \
        "$(ofctl_json_escape "$installation_id")" \
        "$([[ -n $installation_created ]] && printf '"%s"' "$(ofctl_json_escape "$installation_created")" || printf 'null')" \
        "$([[ -n $installation_version ]] && printf '"%s"' "$(ofctl_json_escape "$installation_version")" || printf 'null')"
    else
      printf '"installation":null,'
    fi
    printf '"certificates":['
    local index=0
    for index in "${!cert_hosts[@]}"; do
      if ((index > 0)); then printf ','; fi
      expires_in=null
      local epoch
      if epoch=$(ofctl_epoch_from_certificate_date "${cert_values[$index]}") && [[ $now =~ ^[0-9]+$ ]]; then
        expires_in=$((epoch - now))
      fi
      printf '{"host":"%s","notAfter":"%s","expiresInSeconds":%s}' \
        "$(ofctl_json_escape "${cert_hosts[$index]}")" \
        "$(ofctl_json_escape "${cert_values[$index]}")" \
        "$expires_in"
    done
    printf ']}\n'
    return 0
  fi

  printf 'release: %s\n' "$INSTALLATION_STORED_VERSION"
  printf 'install dir: %s\n' "$INSTALLATION_INSTALL_DIR"
  printf 'env file: %s\n' "$INSTALLATION_ENV_FILE"
  if [[ -n $installation_id ]]; then
    printf 'installation: %s\n' "$installation_id"
  else
    printf 'installation: (unavailable)\n'
  fi
  printf 'updater: %s\n' "$updater_state"
  if [[ $backups_encrypted == true ]]; then
    printf 'backups: encrypted\n'
  else
    printf 'backups: WARNING - unencrypted\n'
    printf '  %s\n' "$backup_warning"
  fi
  printf 'services:\n'
  if [[ -z $rows ]]; then
    printf '  (none)\n'
  else
    local service name state status health
    while IFS='|' read -r service name state status; do
      [[ -n $service ]] || continue
      health=$(ofctl_service_health "$status")
      if [[ -n $health ]]; then
        printf '  %-20s %-10s %s\n' "$service" "$state" "$health"
      else
        printf '  %-20s %-10s %s\n' "$service" "$state" "$status"
      fi
    done <<<"$rows"
  fi
  printf 'certificates:\n'
  if ((${#cert_hosts[@]} == 0)); then
    printf '  (none readable on 127.0.0.1:443)\n'
  else
    local index
    for index in "${!cert_hosts[@]}"; do
      printf '  %-32s valid until %s\n' "${cert_hosts[$index]}" "${cert_values[$index]}"
    done
  fi
}

# -------------------------------------------------------------- start/stop

ofctl_cmd_start() {
  ofctl_parse_options "$@"
  set -- "${OFCTL_ARGS[@]}"
  local service
  service=$(ofctl_single_service_arg_or_die "$@")
  ofctl_init
  ofctl_load_installation
  if [[ -n $service ]]; then ofctl_validate_service_or_die "$service"; fi
  ofctl_begin_mutation
  local -a args=(up -d)
  if [[ -n $service ]]; then
    args+=("$service")
  fi
  installation_compose_run "${args[@]}"
}

ofctl_cmd_stop() {
  ofctl_parse_options "$@"
  set -- "${OFCTL_ARGS[@]}"
  local service
  service=$(ofctl_single_service_arg_or_die "$@")
  ofctl_init
  ofctl_load_installation
  if [[ -n $service ]]; then ofctl_validate_service_or_die "$service"; fi
  ofctl_begin_mutation
  local -a args=(stop)
  if [[ -n $service ]]; then
    args+=("$service")
  fi
  installation_compose_run "${args[@]}"
}

ofctl_cmd_restart() {
  ofctl_parse_options "$@"
  set -- "${OFCTL_ARGS[@]}"
  local service
  service=$(ofctl_single_service_arg_or_die "$@")
  ofctl_init
  ofctl_load_installation
  if [[ -n $service ]]; then ofctl_validate_service_or_die "$service"; fi
  ofctl_begin_mutation
  local -a args=(restart)
  if [[ -n $service ]]; then
    args+=("$service")
  fi
  installation_compose_run "${args[@]}"
}

# -------------------------------------------------------------------- logs

ofctl_cmd_logs() {
  ofctl_parse_options "$@"
  set -- "${OFCTL_ARGS[@]}"
  local follow=0 since='' service=''
  while (($#)); do
    case $1 in
      -f|--follow)
        follow=1
        ;;
      --since)
        shift
        (($#)) || die_usage 'E_CLI' '--since requires a value'
        since=$1
        ;;
      --since=*)
        since=${1#*=}
        ;;
      -*)
        die_usage 'E_CLI' "unknown option: $1"
        ;;
      *)
        [[ -z $service ]] || die_usage 'E_CLI' "unexpected positional argument: $1"
        service=$1
        ;;
    esac
    shift
  done
  ofctl_init
  ofctl_load_installation
  if [[ -n $service ]]; then ofctl_validate_service_or_die "$service"; fi
  local -a args=(logs --tail 200)
  if ((follow == 1)); then
    args+=(--follow)
  fi
  if [[ -n $since ]]; then
    args+=(--since "$since")
  fi
  if [[ -n $service ]]; then
    args+=("$service")
  fi
  installation_compose_run "${args[@]}"
}

# ------------------------------------------------------------------ config

ofctl_config_key_is_secret() {
  local key=$1 secret
  installer_ensure_generated_secret_declarations_loaded
  case $key in
    *TOKEN*|*PASSWORD*|*SECRET*|*PRIVATE*|*CREDENTIAL*|*_KEY|*_KEY_*) return 0 ;;
  esac
  for secret in "${INSTALLER_SECRET_KEY_LIST[@]}"; do
    [[ $key == "$secret" ]] && return 0
  done
  return 1
}

# Canonical stored key for the aliases the installer's answer-file parser
# already accepts, so `config get` reads what `config set` wrote.
ofctl_config_normalize_key() {
  case $1 in
    WORKERS_DOMAIN) printf '%s' OPENFLARE_WORKER_BASE_DOMAIN ;;
    CONSOLE_HOST) printf '%s' OPENFLARE_CONSOLE_HOST ;;
    PLANE_API_HOST) printf '%s' OPENFLARE_API_HOST ;;
    OF_TLS_EMAIL) printf '%s' OPENFLARE_ACME_EMAIL ;;
    OPENFLARE_IMAGE_TAG) printf '%s' OPENFLARE_VERSION ;;
    *) printf '%s' "$1" ;;
  esac
}

ofctl_config_require_non_secret_or_die() {
  local key=$1
  if ofctl_config_key_is_secret "$key"; then
    die_input 'E_CONFIG_SECRET' \
      "$key is secret: ofctl config never reads or writes secrets on the command line. Set it through the installer prompt or the environment"
  fi
}

# Read a canonical key, falling back to the alias older installations stored
# (for example OPENFLARE_IMAGE_TAG instead of OPENFLARE_VERSION).
ofctl_config_env_value() {
  local key=$1 alias=''
  case $key in
    OPENFLARE_VERSION) alias=OPENFLARE_IMAGE_TAG ;;
    OPENFLARE_WORKER_BASE_DOMAIN) alias=WORKERS_DOMAIN ;;
    OPENFLARE_CONSOLE_HOST) alias=CONSOLE_HOST ;;
    OPENFLARE_API_HOST) alias=PLANE_API_HOST ;;
    OPENFLARE_ACME_EMAIL) alias=OF_TLS_EMAIL ;;
  esac
  local rc
  if dotenv_get "$INSTALLATION_ENV_FILE" "$key"; then
    printf '%s' "$DOTENV_VALUE"
    return 0
  else
    rc=$?
  fi
  [[ $rc == 1 ]] || \
    die_input 'E_ENV_FILE' "$INSTALLATION_ENV_FILE contains duplicate active $key entries"
  if [[ -n $alias ]]; then
    if dotenv_get "$INSTALLATION_ENV_FILE" "$alias"; then
      printf '%s' "$DOTENV_VALUE"
      return 0
    else
      rc=$?
    fi
    [[ $rc == 1 ]] || \
      die_input 'E_ENV_FILE' "$INSTALLATION_ENV_FILE contains duplicate active $alias entries"
  fi
  printf '%s' ''
}

ofctl_config_require_settable_or_die() {
  local key=$1 candidate
  case $key in
    OPENFLARE_VERSION)
      die_input 'E_CONFIG_VERSION' \
        'the release pin is not ordinary configuration; use ofctl upgrade so the updater keeps backup, rollout and rollback semantics'
      ;;
    OPENFLARE_INSTALL_DIR|OPENFLARE_CONFIG_ROOT|OPENFLARE_ENV_FILE|OPENFLARE_TRAEFIK_STATIC_CONFIG|OPENFLARE_TRAEFIK_DYNAMIC_DIR)
      die_input 'E_CONFIG_IDENTITY' \
        "$key is installation identity or layout, not day-2 configuration; leave it to ofctl install"
      ;;
  esac
  for candidate in "${OFCTL_CONFIG_SETTABLE_KEYS[@]}"; do
    [[ $candidate == "$key" ]] && return 0
  done
  die_input 'E_CONFIG_KEY' \
    "unknown or read-only configuration key: $key (run 'ofctl config keys' for the accepted list)"
}

ofctl_cmd_config() {
  ofctl_parse_options "$@"
  set -- "${OFCTL_ARGS[@]}"
  (($#)) || die_usage 'E_CLI' 'config requires get, set or keys'
  local subcommand=$1
  shift
  ofctl_init
  case $subcommand in
    keys)
      (($# == 0)) || die_usage 'E_CLI' "unexpected argument: $1"
      printf '%s\n' "${OFCTL_CONFIG_SETTABLE_KEYS[@]}"
      ;;
    get)
      (($# == 1)) || die_usage 'E_CLI' 'config get requires exactly one key'
      local key value
      key=$(ofctl_config_normalize_key "$1")
      ofctl_config_require_non_secret_or_die "$key"
      if ! installer_env_key_is_known "$key"; then
        die_input 'E_CONFIG_KEY' "unknown configuration key: $key (run 'ofctl config keys' for the settable list)"
      fi
      installation_load_or_die
      value=$(ofctl_config_env_value "$key")
      if ((OFCTL_JSON == 1)); then
        printf '{"key":"%s","value":"%s"}\n' \
          "$(ofctl_json_escape "$key")" "$(ofctl_json_escape "$value")"
      else
        printf '%s\n' "$value"
      fi
      ;;
    set)
      (($# == 2)) || die_usage 'E_CLI' 'config set requires a key and a value'
      local key=$1 value=$2
      key=$(ofctl_config_normalize_key "$key")
      case $value in
        *$'\n'*|*$'\r'*)
          die_input 'E_CONFIG_VALUE' 'configuration values must not contain a newline'
          ;;
      esac
      ofctl_config_require_non_secret_or_die "$key"
      ofctl_config_require_settable_or_die "$key"
      if [[ $key == OPENFLARE_CLOUDFLARE_EDGE_MODE ]]; then
        case $value in
          proxied|dns-only) ;;
          *)
            die_input 'E_CONFIG_VALUE' \
              "OPENFLARE_CLOUDFLARE_EDGE_MODE must be proxied or dns-only (got: $value)"
            ;;
        esac
      fi
      # Read the installation first so a missing or mismatched env file fails
      # before any reconfigure work starts, then reuse the installer's own
      # answer-file validation and reconfigure path.
      installation_load_or_die
      installer_apply_config_key_or_die "$key" "$value"
      installer_run_install --reconfigure
      ;;
    *)
      die_usage 'E_CLI' "unknown config subcommand: $subcommand (use get, set or keys)"
      ;;
  esac
}

# ------------------------------------------------------------------ backup

ofctl_sha256_file() {
  local file=$1
  if command_exists sha256sum; then
    sha256sum -- "$file" | awk '{print $1}'
  elif command_exists shasum; then
    shasum -a 256 -- "$file" | awk '{print $1}'
  else
    die_unavailable 'E_BACKUP_TOOL' 'sha256sum or shasum is required to verify a backup artifact'
  fi
}

ofctl_abs_path() {
  case $1 in
    /*) printf '%s' "$1" ;;
    *) printf '%s/%s' "$PWD" "$1" ;;
  esac
}

ofctl_plane_request_script() {
  cat <<'JS'
const { readFileSync } = require('node:fs')

async function main() {
  const [method, path, body] = process.argv.slice(1)
  const tokenFile = process.env.PLANE_ADMIN_TOKEN_FILE || '/run/secrets/plane_admin_token'
  const token = readFileSync(tokenFile, 'utf8').trim()
  if (!token) throw new Error('plane admin token secret is empty')
  const headers = { authorization: `Bearer ${token}` }
  // Bound every request: a plane whose event loop accepts the connection but
  // never answers must fail the call (and with it the backup poll timeout)
  // instead of hanging while holding the install lock.
  const init = { method, headers, signal: AbortSignal.timeout(30000) }
  if (body) {
    headers['content-type'] = 'application/json'
    init.body = body
  }
  const response = await fetch(`http://127.0.0.1:8787${path}`, init)
  process.stdout.write(await response.text())
  process.exit(response.ok ? 0 : 1)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(2)
})
JS
}

# Drive the plane's admin API from inside its own container: the master token
# is mounted there and never appears on the host command line or in argv.
ofctl_plane_request() {
  local method=$1 path=$2 body=${3:-} script out rc=0
  script=$(ofctl_plane_request_script)
  out=$(installer_controlled_docker exec "$OFCTL_PLANE_CONTAINER" \
    node -e "$script" "$method" "$path" "$body" 2>/dev/null) || rc=$?
  printf '%s' "$out"
  return "$rc"
}

ofctl_backup_progress() {
  if ((OFCTL_JSON == 1)); then
    printf '%s\n' "$*" >&2
  else
    printf '%s\n' "$*"
  fi
}

ofctl_plane_api_failure_or_die() {
  local context=$1 response=$2 code=$3 message
  message=$(ofctl_json_string_field "$response" message) || message=''
  [[ -n $message ]] || message=$response
  die_unavailable 'E_PLANE_API' "$context: ${message:-exit $code}"
}

ofctl_backup_artifact_name_is_safe() {
  [[ $1 =~ ^openflare-backup-[0-9A-Za-z.-]+\.tar\.gz(\.age)?$ ]]
}

ofctl_backup_output_dir_or_die() {
  local dir=$1
  dir=$(ofctl_abs_path "$dir")
  [[ ! -L $dir ]] || die_input 'E_BACKUP_OUTPUT' "refusing symlink output directory: $dir"
  if [[ -e $dir ]]; then
    [[ -d $dir ]] || die_input 'E_BACKUP_OUTPUT' "backup output is not a directory: $dir"
  elif [[ ${INSTALLER_DRY_RUN:-0} != 1 ]]; then
    mkdir -p -- "$dir" || die_unavailable 'E_BACKUP_OUTPUT' "unable to create backup output directory: $dir"
  fi
  printf '%s' "$dir"
}

# Remove a backup staging directory created by mktemp below. The directory
# holds only temp files this function created, so removing the current temp
# file and then the (then empty) directory is enough; never recurse into a
# path a caller did not just create.
ofctl_backup_cleanup_staging() {
  local staging=$1 tmp=${2:-}
  [[ $staging == */.openflare-backup.* && -d $staging && ! -L $staging ]] || return 0
  if [[ -n $tmp ]]; then
    rm -f -- "$tmp" 2>/dev/null || true
  fi
  rmdir -- "$staging" 2>/dev/null || true
}

ofctl_extension_config_set_script() {
  cat <<'JS'
const { readFileSync } = require('node:fs')

const MAX_BYTES = 64 * 1024

async function readStdin() {
  const chunks = []
  let total = 0
  for await (const chunk of process.stdin) {
    total += chunk.length
    if (total > MAX_BYTES) throw new Error('configuration files are limited to 64 KiB')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function main() {
  const [extensionId, key, contentType] = process.argv.slice(1)
  const tokenFile = process.env.PLANE_ADMIN_TOKEN_FILE || '/run/secrets/plane_admin_token'
  const token = readFileSync(tokenFile, 'utf8').trim()
  if (!token) throw new Error('plane admin token secret is empty')
  const bytes = await readStdin()
  const base = `/api/v1/system/extensions/${encodeURIComponent(extensionId)}/config/${encodeURIComponent(key)}`
  const headers = { authorization: `Bearer ${token}` }
  const request = (method, path, init = {}) =>
    fetch(`http://127.0.0.1:8787${path}`, {
      method,
      headers,
      ...init,
      signal: AbortSignal.timeout(30000),
    })

  const current = await request('GET', base)
  let revision = 0
  if (current.status === 404) {
    await current.body?.cancel()
  } else if (!current.ok) {
    process.stdout.write(await current.text())
    process.exit(1)
  } else {
    const existing = await current.json()
    revision = Number(existing?.data?.config?.revision)
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new Error('the plane returned malformed extension configuration metadata')
    }
  }

  const written = await request('PUT', `${base}?revision=${revision}`, {
    headers: { ...headers, 'content-type': contentType || 'application/octet-stream' },
    body: bytes,
  })
  if (!written.ok) {
    process.stdout.write(await written.text())
    process.exit(1)
  }
  const body = await written.json()
  const config = body?.data?.config
  if (!config || !Number.isSafeInteger(Number(config.revision))) {
    throw new Error('the plane returned a malformed extension configuration write')
  }
  process.stdout.write(
    JSON.stringify({
      extensionId,
      key,
      revision: String(config.revision),
      contentType: String(config.contentType),
      sha256: String(config.sha256),
      bytes: String(bytes.length),
    }) + '\n'
  )
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(2)
})
JS
}

# Upload one operator-selected file through the plane's owner/admin extension
# configuration API. The file is stdin to the in-container node process; shell
# variables never carry the opaque bytes, so binary values survive exactly.
ofctl_cmd_ext_config_set() {
  local extension_id=$1 key=$2
  shift 2
  local file='' content_type='application/octet-stream'
  while (($#)); do
    case $1 in
      --file)
        shift
        (($#)) || die_usage 'E_CLI' '--file requires a path'
        file=$1
        ;;
      --file=*)
        file=${1#*=}
        ;;
      --content-type)
        shift
        (($#)) || die_usage 'E_CLI' '--content-type requires a value'
        content_type=$1
        ;;
      --content-type=*)
        content_type=${1#*=}
        ;;
      *)
        die_usage 'E_CLI' "unknown ext config set option: $1"
        ;;
    esac
    shift
  done
  [[ $extension_id =~ ^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$ ]] || \
    die_usage 'E_CLI' "invalid extension id: $extension_id"
  [[ $key =~ ^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$ ]] || \
    die_usage 'E_CLI' "invalid extension configuration key: $key"
  [[ -n $file ]] || die_usage 'E_CLI' 'ext config set requires --file PATH'
  [[ -f $file ]] || die_input 'E_EXTENSION_CONFIG_FILE' "configuration file does not exist: $file"
  [[ -r $file ]] || die_input 'E_EXTENSION_CONFIG_FILE' "configuration file is not readable: $file"
  [[ $content_type != *[$'\r\n']* ]] || \
    die_usage 'E_CLI' '--content-type must not contain a newline'
  local size
  size=$(wc -c < "$file" 2>/dev/null | tr -d '[:space:]') || size=''
  [[ $size =~ ^[0-9]+$ ]] || \
    die_unavailable 'E_EXTENSION_CONFIG_FILE' "unable to size configuration file: $file"
  if ((size > 65536)); then
    die_input 'E_EXTENSION_CONFIG_FILE' 'configuration files are limited to 64 KiB'
  fi

  ofctl_init
  ofctl_load_installation
  ofctl_begin_mutation
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would store $file as extension configuration $extension_id/$key ($size bytes)"
    return 0
  fi
  OFCTL_PLANE_CONTAINER=$(compose_container_for_service plane 2>/dev/null || true)
  if [[ -z $OFCTL_PLANE_CONTAINER ]]; then
    die_unavailable 'E_PLANE_API' \
      'the plane service is not running, so extension configuration cannot be written; run: ofctl status'
  fi

  local script response rc=0 revision stored_type stored_sha256 stored_bytes
  script=$(ofctl_extension_config_set_script)
  response=$(installer_controlled_docker exec -i "$OFCTL_PLANE_CONTAINER" \
    node -e "$script" "$extension_id" "$key" "$content_type" < "$file" 2>/dev/null) || rc=$?
  if ((rc != 0)); then
    ofctl_plane_api_failure_or_die 'the plane refused the extension configuration write' "$response" "$rc"
  fi
  revision=$(ofctl_json_string_field "$response" revision) || revision=''
  stored_type=$(ofctl_json_string_field "$response" contentType) || stored_type=$content_type
  stored_sha256=$(ofctl_json_string_field "$response" sha256) || stored_sha256=''
  stored_bytes=$(ofctl_json_string_field "$response" bytes) || stored_bytes=''
  if [[ ! $revision =~ ^[0-9]+$ || ! $stored_bytes =~ ^[0-9]+$ || ! $stored_sha256 =~ ^[0-9a-f]{64}$ ]]; then
    die_unavailable 'E_PLANE_API' \
      "the plane accepted the extension configuration write but returned malformed metadata: ${response:0:200}"
  fi
  if ((OFCTL_JSON == 1)); then
    printf '{"extensionId":"%s","key":"%s","revision":%s,"contentType":"%s","sha256":"%s","bytes":%s}\n' \
      "$(ofctl_json_escape "$extension_id")" "$(ofctl_json_escape "$key")" \
      "$(ofctl_json_escape "$revision")" "$(ofctl_json_escape "$stored_type")" \
      "$(ofctl_json_escape "$stored_sha256")" "$(ofctl_json_escape "$stored_bytes")"
  else
    printf 'extension config %s/%s stored at revision %s (%s bytes, sha256 %s)\n' \
      "$extension_id" "$key" "$revision" "$stored_bytes" "$stored_sha256"
  fi
}

ofctl_cmd_ext_config() {
  (($#)) || die_usage 'E_CLI' 'ext config requires set'
  local subcommand=$1
  shift
  case $subcommand in
    set)
      (($# >= 2)) || die_usage 'E_CLI' 'ext config set requires an extension id and key'
      ofctl_cmd_ext_config_set "$@"
      ;;
    *)
      die_usage 'E_CLI' "unknown ext config subcommand: $subcommand (use set)"
      ;;
  esac
}

# Copy the artifact out of the read-only plane mount and verify the bytes
# against the digest the backup job recorded. The sidecar is regenerated from
# the verified local file, never trusted from the same volume.
#
# The artifact holds a database dump and the installation secrets, so its
# bytes must never land in a predictable or world-readable temp file, not
# even for the copy/verify window: stream them into an mkstemp-created
# (O_EXCL, mode 0600 from creation) file inside a private mktemp staging
# directory (mode 0700) in the output directory, verify there, and only then
# rename into place. The unpredictable staging directory also stops a local
# user who can write to a shared output directory from swapping the temp
# pathname for a symlink between creation and rename.
ofctl_backup_copy_artifact() {
  local container=$1 file=$2 sha=$3 output=$4
  local dest="$output/$file" tmp='' actual='' sidecar='' staging='' rc=0
  if [[ -e $dest || -L $dest ]]; then
    [[ -f $dest && ! -L $dest ]] || \
      die_input 'E_BACKUP_OUTPUT' "refusing to overwrite a non-file at $dest"
    if [[ "$(ofctl_sha256_file "$dest")" == "$sha" ]]; then
      log_info "artifact already present with the expected digest: $dest"
      printf '%s' "$dest"
      return 0
    fi
    die_input 'E_BACKUP_OUTPUT' \
      "$dest already exists with a different digest; move it aside or choose another --output"
  fi

  staging=$(mktemp -d "$output/.openflare-backup.XXXXXX") || \
    die_unavailable 'E_BACKUP_COPY' "unable to create a private staging directory in $output"
  if ! chmod 0700 "$staging"; then
    ofctl_backup_cleanup_staging "$staging" "$tmp"
    die_unavailable 'E_BACKUP_COPY' "unable to restrict staging directory $staging"
  fi

  tmp=$(mktemp "$staging/.$file.part.XXXXXX") || {
    ofctl_backup_cleanup_staging "$staging" "$tmp"
    die_unavailable 'E_BACKUP_COPY' "unable to create a private temporary file in $staging"
  }
  if ! chmod 0600 "$tmp"; then
    ofctl_backup_cleanup_staging "$staging" "$tmp"
    die_unavailable 'E_BACKUP_COPY' "unable to restrict temporary backup file $tmp"
  fi
  if ! installer_controlled_docker exec "$container" cat "/backups-ro/$file" >"$tmp"; then
    ofctl_backup_cleanup_staging "$staging" "$tmp"
    die_unavailable 'E_BACKUP_COPY' "unable to copy $file from container $container"
  fi
  actual=$(ofctl_sha256_file "$tmp") || {
    rc=$?
    ofctl_backup_cleanup_staging "$staging" "$tmp"
    exit "$rc"
  }
  if [[ $actual != "$sha" ]]; then
    ofctl_backup_cleanup_staging "$staging" "$tmp"
    die_unavailable 'E_BACKUP_VERIFY' \
      "artifact digest mismatch: the backup job recorded $sha but the copied bytes hash to $actual"
  fi
  # The temp file has been mode 0600 since creation, so the rename below
  # publishes the artifact without a permissive window.
  if ! mv -f -- "$tmp" "$dest"; then
    ofctl_backup_cleanup_staging "$staging" "$tmp"
    die_unavailable 'E_BACKUP_COPY' "unable to move $tmp to $dest"
  fi

  sidecar="$dest.sha256"
  tmp=$(mktemp "$staging/.$file.sha256.part.XXXXXX") || {
    ofctl_backup_cleanup_staging "$staging" "$tmp"
    die_unavailable 'E_BACKUP_COPY' "unable to create a private temporary sidecar in $staging"
  }
  if ! chmod 0600 "$tmp"; then
    ofctl_backup_cleanup_staging "$staging" "$tmp"
    die_unavailable 'E_BACKUP_COPY' "unable to restrict temporary sidecar $tmp"
  fi
  if ! printf '%s  %s\n' "$sha" "$file" >"$tmp"; then
    ofctl_backup_cleanup_staging "$staging" "$tmp"
    die_unavailable 'E_BACKUP_COPY' "unable to write $sidecar"
  fi
  if ! mv -f -- "$tmp" "$sidecar"; then
    ofctl_backup_cleanup_staging "$staging" "$tmp"
    die_unavailable 'E_BACKUP_COPY' "unable to move $tmp to $sidecar"
  fi
  ofctl_backup_cleanup_staging "$staging" "$tmp"
  printf '%s' "$dest"
}

ofctl_cmd_backup() {
  ofctl_parse_options "$@"
  set -- "${OFCTL_ARGS[@]}"
  local output_dir='.'
  while (($#)); do
    case $1 in
      --output)
        shift
        (($#)) || die_usage 'E_CLI' '--output requires a directory'
        output_dir=$1
        ;;
      --output=*)
        output_dir=${1#*=}
        ;;
      -*)
        die_usage 'E_CLI' "unknown option: $1"
        ;;
      *)
        die_usage 'E_CLI' "unexpected positional argument: $1"
        ;;
    esac
    shift
  done
  ofctl_init
  ofctl_load_installation
  ofctl_begin_mutation
  output_dir=$(ofctl_backup_output_dir_or_die "$output_dir") || exit $?

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would enqueue one manual backup job through the plane API and copy the verified artifact to $output_dir"
    return 0
  fi

  OFCTL_PLANE_CONTAINER=$(compose_container_for_service plane 2>/dev/null || true)
  if [[ -z $OFCTL_PLANE_CONTAINER ]]; then
    die_unavailable 'E_BACKUP_PLANE' \
      'the plane service is not running, so a manual backup cannot be enqueued; run: ofctl status'
  fi

  local response rc=0 job_id status last='' elapsed=0 timeout=${OFCTL_BACKUP_TIMEOUT_SECONDS}
  response=$(ofctl_plane_request POST /api/v1/backups '{"kind":"manual"}') || rc=$?
  if ((rc != 0)); then
    ofctl_plane_api_failure_or_die 'the plane refused the backup request' "$response" "$rc"
  fi
  job_id=$(ofctl_json_string_field "$response" id) || job_id=''
  if [[ -z $job_id ]]; then
    die_unavailable 'E_PLANE_API' \
      "the plane accepted the backup but returned no job id: ${response:0:200}"
  fi
  status=$(ofctl_json_string_field "$response" status) || status='pending'
  ofctl_backup_progress "backup $job_id: $status"

  while :; do
    case $status in
      done)
        break
        ;;
      failed)
        local error
        error=$(ofctl_json_string_field "$response" error) || error=''
        die_unavailable 'E_BACKUP_FAILED' \
          "backup job $job_id failed${error:+: $error}; inspect the backup-runner log with: ofctl logs backup-runner"
        ;;
      pending|running|'') ;;
      *)
        die_unavailable 'E_BACKUP_FAILED' "backup job $job_id reported unknown status: $status"
        ;;
    esac
    if ((elapsed >= timeout)); then
      die_unavailable 'E_BACKUP_TIMEOUT' \
        "backup job $job_id did not finish within ${timeout}s; inspect it with: ofctl status"
    fi
    sleep "$OFCTL_POLL_INTERVAL"
    elapsed=$((elapsed + OFCTL_POLL_INTERVAL))
    rc=0
    response=$(ofctl_plane_request GET "/api/v1/backups/$job_id") || rc=$?
    if ((rc != 0)); then
      die_unavailable 'E_PLANE_API' "unable to read backup job $job_id (exit $rc)"
    fi
    status=$(ofctl_json_string_field "$response" status) || status=''
    if [[ -z $status ]]; then
      die_unavailable 'E_PLANE_API' \
        "the plane returned an unparseable or incomplete backup job $job_id; refusing to treat an unknown status as progress"
    fi
    if [[ $status != "$last" ]]; then
      ofctl_backup_progress "backup $job_id: $status"
      last=$status
    fi
  done

  local file sha dest
  file=$(ofctl_json_string_field "$response" artifactFile) || file=''
  sha=$(ofctl_json_string_field "$response" artifactSha256) || sha=''
  if [[ -z $file || -z $sha ]]; then
    die_unavailable 'E_PLANE_API' \
      "backup job $job_id finished without artifact metadata; refusing to report an unverified backup"
  fi
  if ! ofctl_backup_artifact_name_is_safe "$file"; then
    die_unavailable 'E_PLANE_API' "backup job $job_id returned an unsafe artifact name: $file"
  fi
  printf '%s' "$sha" | grep -Eq '^[0-9a-f]{64}$' || \
    die_unavailable 'E_PLANE_API' "backup job $job_id returned an invalid artifact sha256: $sha"

  dest=$(ofctl_backup_copy_artifact "$OFCTL_PLANE_CONTAINER" "$file" "$sha" "$output_dir") || exit $?
  if ((OFCTL_JSON == 1)); then
    printf '{"jobId":"%s","artifact":"%s","sha256":"%s","path":"%s"}\n' \
      "$(ofctl_json_escape "$job_id")" "$(ofctl_json_escape "$file")" \
      "$(ofctl_json_escape "$sha")" "$(ofctl_json_escape "$dest")"
  else
    printf 'backup %s complete: %s\n' "$job_id" "$dest"
    printf 'sha256: %s\n' "$sha"
  fi
}

# ----------------------------------------------------------------- restore

# The archive is backup-runner's own artifact: one gzipped tar containing
# plane.pgdump, bundles/, assets/, state/ and manifest.json, optionally
# age-sealed as .tar.gz.age. prepare validates that shape; confirm applies it
# through the release checkout's restore.sh so there is no second restore
# implementation.

ofctl_restore_expected_sha_or_die() {
  local archive=$1 override=${2:-} skip=${3:-0} trust_sidecar=${4:-0}
  local sidecar="$archive.sha256" expected=''
  if ((skip == 1)); then
    die_input 'E_RESTORE_CHECKSUM' \
      '--skip-verify cannot prepare a root restore; pass --sha256 HEX (the independent artifactSha256 the backup job recorded)'
  fi
  if ((trust_sidecar == 1)); then
    die_input 'E_RESTORE_CHECKSUM' \
      '--trust-adjacent-sidecar is limited to restore.sh --verify-only corruption inspection and cannot prepare a root restore; pass --sha256 HEX (the independent artifactSha256 the backup job recorded)'
  fi
  if [[ -z $override ]]; then
    if [[ -f $sidecar ]]; then
      die_input 'E_RESTORE_CHECKSUM' \
        "archive-adjacent $sidecar is corruption detection only, not restore authorization; pass --sha256 HEX (the artifactSha256 the backup job recorded)"
    fi
    die_input 'E_RESTORE_CHECKSUM' \
      "no independent checksum for $archive; pass --sha256 HEX (the artifactSha256 the backup job recorded)"
  fi
  expected=$override
  expected=$(printf '%s' "$expected" | tr 'A-F' 'a-f')
  printf '%s' "$expected" | grep -Eq '^[0-9a-f]{64}$' || \
    die_input 'E_RESTORE_CHECKSUM' "expected sha256 is not a 64-character hex digest: $expected"
  printf '%s' "$expected"
}

ofctl_restore_archive_is_age_encrypted() {
  local archive=$1 header='age-encryption.org/v1'
  # Binary archives can start with NUL bytes; strip them before the command
  # substitution so bash does not emit a spurious warning.
  [[ "$(head -c ${#header} "$archive" 2>/dev/null | tr -d '\000')" == "$header" ]]
}

ofctl_restore_decrypt_or_die() {
  local archive=$1 output=$2 identity=$3 identity_abs
  local alpine='alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f'
  if command_exists age; then
    age --decrypt --identity "$identity" --output "$output" "$archive" || \
      die_input 'E_RESTORE_DECRYPT' 'decryption failed: wrong identity for this backup, or the archive is damaged'
    return 0
  fi
  command_exists docker || \
    die_unavailable 'E_RESTORE_TOOL' 'age or docker is required to decrypt an age-sealed backup'
  identity_abs=$(ofctl_abs_path "$identity")
  case $identity_abs in
    *:*) die_input 'E_RESTORE_DECRYPT' "identity path must not contain ':' for the container fallback: $identity_abs" ;;
  esac
  log_info 'no host age binary; decrypting in a throwaway alpine container (needs the alpine mirror)'
  installer_controlled_docker run --rm -i --network bridge \
    -v "$identity_abs":/identity:ro "$alpine" \
    sh -c 'apk add --quiet --no-cache age >/dev/null && age --decrypt --identity /identity' \
    <"$archive" >"$output" || \
    die_input 'E_RESTORE_DECRYPT' 'decryption failed: wrong identity, a passphrase-protected identity (install age on the host), or no network for apk'
}

ofctl_restore_env_require_or_die() {
  local env_file=$1 key rc
  local release_pin=0
  for key in OPENFLARE_CONFIG_ROOT OPENFLARE_ENV_FILE POSTGRES_PASSWORD PLANE_SECRETS_KEY PLANE_SIGNING_SECRET; do
    if dotenv_get "$env_file" "$key"; then
      [[ -n $DOTENV_VALUE ]] || \
        die_input 'E_RESTORE_ARCHIVE' "archived $env_file has an empty $key"
    else
      rc=$?
      if ((rc == 2)); then
        die_input 'E_RESTORE_ARCHIVE' "archived $env_file has duplicate $key entries"
      fi
      die_input 'E_RESTORE_ARCHIVE' "archived $env_file is missing $key"
    fi
  done
  if dotenv_get "$env_file" OPENFLARE_IMAGE_TAG; then
    release_pin=1
  else
    rc=$?
    ((rc == 1)) || die_input 'E_RESTORE_ARCHIVE' "archived $env_file has duplicate OPENFLARE_IMAGE_TAG entries"
  fi
  if ((release_pin == 0)); then
    if ! dotenv_get "$env_file" OPENFLARE_VERSION; then
      rc=$?
      ((rc == 1)) || die_input 'E_RESTORE_ARCHIVE' "archived $env_file has duplicate OPENFLARE_VERSION entries"
      die_input 'E_RESTORE_ARCHIVE' "archived $env_file carries no release pin (OPENFLARE_IMAGE_TAG)"
    fi
  fi
}

ofctl_restore_validate_payload_or_die() {
  local dir=$1 manifest="$1/manifest.json" pgdump="$1/plane.pgdump" env_file="$1/state/.env"
  local magic
  [[ -f $manifest && -r $manifest ]] || \
    die_input 'E_RESTORE_ARCHIVE' 'archive has no readable manifest.json: not an OpenFlare backup'
  [[ -f $pgdump && -r $pgdump ]] || \
    die_input 'E_RESTORE_ARCHIVE' 'archive has no plane.pgdump: the backup is incomplete'
  [[ -s $pgdump ]] || die_input 'E_RESTORE_ARCHIVE' 'archive plane.pgdump is empty'
  [[ -d $dir/state ]] || \
    die_input 'E_RESTORE_ARCHIVE' 'archive has no state/ directory: the installer secrets would be lost'
  [[ -f $env_file && -r $env_file ]] || \
    die_input 'E_RESTORE_ARCHIVE' 'archive has no readable state/.env'
  grep -Eq '"format"[[:space:]]*:[[:space:]]*1([^0-9]|$)' "$manifest" || \
    die_input 'E_RESTORE_ARCHIVE' 'archive manifest format is not the supported version 1'
  magic=$(head -c 5 -- "$pgdump" 2>/dev/null || true)
  [[ $magic == PGDMP ]] || \
    die_input 'E_RESTORE_ARCHIVE' 'archive plane.pgdump is not a PostgreSQL custom-format dump'
  ofctl_restore_env_require_or_die "$env_file"
}

ofctl_restore_require_empty_config_root_or_die() {
  local root=${OPENFLARE_CONFIG_ROOT:-$OPENFLARE_DEFAULT_CONFIG_ROOT}
  installation_require_absolute_path "$root" 'config root'
  # restore.sh reads this from the environment; keep the CLI's chosen target
  # and the applied target identical.
  export OPENFLARE_CONFIG_ROOT=$root
  [[ ! -L $root ]] || die_input 'E_CONFIG_PATH' "refusing symlink config root: $root"
  if [[ -e $root ]]; then
    [[ -d $root ]] || die_input 'E_CONFIG_PATH' "config root is not a directory: $root"
    if [[ -n "$(ls -A -- "$root" 2>/dev/null)" ]]; then
      die_input 'E_RESTORE_TARGET_NOT_EMPTY' \
        "$root is not empty; a system restore rebuilds a fresh host. Move it aside first if you are certain: mv $root $root.old"
    fi
  fi
}

ofctl_restore_plan_field() {
  local body=$1 key=$2
  ofctl_json_string_field "$body" "$key"
}

ofctl_restore_prepare() {
  local archive=$1 override_sha=${2:-} identity=${3:-} skip=${4:-0} plan_out=${5:-} trust_sidecar=${6:-0}
  archive=$(ofctl_abs_path "$archive")
  [[ ! -L $archive ]] || die_input 'E_RESTORE_ARCHIVE' "refusing symlink archive: $archive"
  [[ -f $archive && -r $archive ]] || die_input 'E_RESTORE_ARCHIVE' "archive is not a readable file: $archive"

  ofctl_restore_require_empty_config_root_or_die

  # A plan is preparation for a root restore, so the digest must be the
  # independently supplied plane record. Sidecar agreement and verification
  # bypasses are limited to restore.sh --verify-only inspection.
  local expected actual checksum_source='sha256-flag'
  expected=$(ofctl_restore_expected_sha_or_die "$archive" "$override_sha" "$skip" "$trust_sidecar") || exit $?
  actual=$(ofctl_sha256_file "$archive") || exit $?
  if [[ $actual != "$expected" ]]; then
    die_input 'E_RESTORE_CHECKSUM' \
      "archive checksum mismatch: expected $expected, got $actual. The archive is truncated, corrupted or not the backup you think it is"
  fi

  local encrypted=0 identity_abs=''
  if ofctl_restore_archive_is_age_encrypted "$archive"; then
    encrypted=1
    [[ -n $identity ]] || \
      die_input 'E_RESTORE_DECRYPT' \
        'archive is age-encrypted; pass --identity FILE (or set OPENFLARE_BACKUP_AGE_IDENTITY)'
    [[ -f $identity && -r $identity ]] || \
      die_input 'E_RESTORE_DECRYPT' "identity is not a readable file: $identity"
    identity_abs=$(ofctl_abs_path "$identity")
  fi

  local stage="$INSTALLER_TMPDIR/restore-prepare"
  rm -rf -- "$stage" 2>/dev/null || true
  mkdir -p -- "$stage/extract" || die_unavailable 'E_RESTORE_STAGE' "unable to create staging directory: $stage"
  chmod 700 "$stage" || die_unavailable 'E_RESTORE_STAGE' "unable to chmod staging directory: $stage"

  local plain=$archive
  if ((encrypted == 1)); then
    plain="$stage/archive.tar.gz"
    : >"$plain"
    chmod 600 "$plain"
    ofctl_restore_decrypt_or_die "$archive" "$plain" "$identity"
  fi
  restore_archive_extract "$plain" "$stage/extract" || \
    die_input 'E_RESTORE_ARCHIVE' 'archive extraction failed: not a valid or safe OpenFlare backup archive'
  ofctl_restore_validate_payload_or_die "$stage/extract"

  local manifest_body job_id kind started database plan archive_bytes
  manifest_body=$(cat "$stage/extract/manifest.json")
  job_id=$(ofctl_restore_plan_field "$manifest_body" jobId) || job_id=''
  kind=$(ofctl_restore_plan_field "$manifest_body" kind) || kind=''
  started=$(ofctl_restore_plan_field "$manifest_body" startedAt) || started=''
  database=$(ofctl_restore_plan_field "$manifest_body" database) || database=''
  archive_bytes=$(wc -c <"$archive" | tr -d '[:space:]')

  if [[ -z $plan_out ]]; then
    plan_out="restore-plan-${expected:0:12}.json"
  fi
  plan=$(ofctl_abs_path "$plan_out")
  if [[ -e $plan || -L $plan ]]; then
    die_input 'E_RESTORE_PLAN' "plan file already exists: $plan (remove it or pass --plan-out with another path)"
  fi

  local integrity_note='archive verified against the independently supplied artifactSha256'
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: $integrity_note ($actual), payload validated; would write plan $plan"
    log_info "dry-run: apply later with: ofctl restore --confirm --plan $plan"
    return 0
  fi

  local plan_body
  plan_body=$(cat <<EOF
{
  "version": 1,
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "archive": "$(ofctl_json_escape "$archive")",
  "archiveBytes": $archive_bytes,
  "archiveSha256": "$(ofctl_json_escape "$expected")",
  "checksumSource": "$(ofctl_json_escape "$checksum_source")",
  "encrypted": $([[ $encrypted == 1 ]] && printf true || printf false),
  "identity": "$(ofctl_json_escape "$identity_abs")",
  "manifest": {
    "jobId": "$(ofctl_json_escape "$job_id")",
    "kind": "$(ofctl_json_escape "$kind")",
    "startedAt": "$(ofctl_json_escape "$started")",
    "database": "$(ofctl_json_escape "$database")"
  }
}
EOF
)
  atomic_write_text "$plan" 0600 "$plan_body"$'\n'
  log_info "restore prepared: $integrity_note, payload validated (manifest, state, PostgreSQL dump)"
  log_info 'nothing on the host was changed'
  printf 'Plan: %s\n' "$plan"
  printf 'Apply with: sudo ofctl restore --confirm --plan %s\n' "$plan"
}

ofctl_restore_script_or_die() {
  local candidate install_dir
  if [[ -n ${OPENFLARE_RESTORE_SCRIPT:-} ]]; then
    candidate=$(ofctl_abs_path "$OPENFLARE_RESTORE_SCRIPT")
    [[ -f $candidate && -r $candidate ]] || \
      die_unavailable 'E_RESTORE_SCRIPT' "OPENFLARE_RESTORE_SCRIPT is not a readable file: $candidate"
    printf '%s' "$candidate"
    return 0
  fi
  # A restore script grants root code execution. Resolve it only from the
  # configured release checkout (default /opt/openflare), never from the
  # operator's current directory: a planted $PWD/scripts/restore.sh must not
  # be picked up on a fresh recovery host that has no release checkout yet.
  install_dir=${OPENFLARE_INSTALL_DIR:-/opt/openflare}
  candidate="$install_dir/scripts/restore.sh"
  if [[ -f $candidate && -r $candidate ]]; then
    printf '%s' "$candidate"
    return 0
  fi
  die_unavailable 'E_RESTORE_SCRIPT' \
    "scripts/restore.sh was not found under the release checkout ($install_dir); install the release there or set OPENFLARE_INSTALL_DIR or OPENFLARE_RESTORE_SCRIPT to a trusted copy"
}

ofctl_restore_exec_or_die() {
  local script=$1
  shift
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would run: bash $(render_command "$script" "$@")"
    return 0
  fi
  bash "$script" "$@"
}

ofctl_restore_confirm() {
  local plan=$1 identity_override=${2:-}
  plan=$(ofctl_abs_path "$plan")
  [[ ! -L $plan ]] || die_input 'E_RESTORE_PLAN' "refusing symlink plan: $plan"
  [[ -f $plan && -r $plan ]] || die_input 'E_RESTORE_PLAN' "restore plan is not readable: $plan"

  local body version archive sha encrypted plan_identity identity archive_bytes actual checksum_source
  body=$(cat "$plan")
  version=$(printf '%s' "$body" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -n 1)
  [[ $version == 1 ]] || die_input 'E_RESTORE_PLAN' 'unsupported restore plan version'
  archive=$(ofctl_restore_plan_field "$body" archive) || archive=''
  sha=$(ofctl_restore_plan_field "$body" archiveSha256) || sha=''
  # Plans written before checksumSource existed carry no source; the digest
  # is still re-verified against the archive bytes below and by restore.sh.
  checksum_source=$(ofctl_restore_plan_field "$body" checksumSource) || checksum_source=''
  case $checksum_source in
    ''|sha256-flag) ;;
    adjacent-sidecar|none)
      die_input 'E_RESTORE_PLAN' \
        "restore plan checksum source '$checksum_source' is not independent restore authorization; prepare again with --sha256 HEX (the console/API artifactSha256)"
      ;;
    *) die_input 'E_RESTORE_PLAN' "restore plan has an invalid checksum source: $checksum_source" ;;
  esac
  encrypted=$(printf '%s' "$body" | sed -n \
    -e 's/.*"encrypted"[[:space:]]*:[[:space:]]*true.*/true/p' \
    -e 's/.*"encrypted"[[:space:]]*:[[:space:]]*false.*/false/p' | head -n 1)
  plan_identity=$(ofctl_restore_plan_field "$body" identity) || plan_identity=''
  archive_bytes=$(printf '%s' "$body" | sed -n 's/.*"archiveBytes"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -n 1)
  [[ -n $archive ]] || die_input 'E_RESTORE_PLAN' 'restore plan names no archive'
  printf '%s' "$sha" | grep -Eq '^[0-9a-f]{64}$' || \
    die_input 'E_RESTORE_PLAN' 'restore plan has no valid archive sha256'
  case $encrypted in
    true|false) ;;
    *) die_input 'E_RESTORE_PLAN' "restore plan has an invalid encrypted flag: $encrypted" ;;
  esac

  [[ ! -L $archive ]] || die_input 'E_RESTORE_ARCHIVE' "refusing symlink archive: $archive"
  [[ -f $archive && -r $archive ]] || \
    die_input 'E_RESTORE_ARCHIVE' "archive named by the plan is not readable: $archive"
  actual=$(ofctl_sha256_file "$archive") || exit $?
  [[ $actual == "$sha" ]] || \
    die_input 'E_RESTORE_CHECKSUM' \
      "archive changed since prepare: plan records $sha but the file now hashes to $actual; run ofctl restore --prepare again"
  if [[ -n $archive_bytes && $archive_bytes =~ ^[0-9]+$ ]]; then
    local actual_bytes
    actual_bytes=$(wc -c <"$archive" | tr -d '[:space:]')
    ((actual_bytes == archive_bytes)) || \
      die_input 'E_RESTORE_CHECKSUM' 'archive size changed since prepare; run ofctl restore --prepare again'
  fi

  identity=${identity_override:-$plan_identity}
  if [[ $encrypted == true ]]; then
    [[ -n $identity ]] || \
      die_input 'E_RESTORE_DECRYPT' \
        'plan restores an age-encrypted archive but records no identity; pass --identity FILE'
    [[ -f $identity && -r $identity ]] || \
      die_input 'E_RESTORE_DECRYPT' "identity is not a readable file: $identity"
  fi

  ofctl_restore_require_empty_config_root_or_die
  local script
  script=$(ofctl_restore_script_or_die) || exit $?
  local -a args=("$archive" --sha256 "$sha")
  if [[ $encrypted == true ]]; then
    args+=(--identity "$identity")
  fi
  # The plan digest is passed to restore.sh as --sha256 so the exact bytes
  # validated at prepare time are verified again immediately before restore.
  log_info "applying restore from $archive"
  ofctl_restore_exec_or_die "$script" "${args[@]}"
}

ofctl_cmd_restore() {
  ofctl_parse_options "$@"
  set -- "${OFCTL_ARGS[@]}"
  local mode='' archive='' plan='' plan_out='' sha='' identity='' skip=0 trust_sidecar=0
  while (($#)); do
    case $1 in
      --prepare)
        [[ -z $mode ]] || die_usage 'E_CLI' 'restore accepts exactly one of --prepare or --confirm'
        mode=prepare
        ;;
      --confirm)
        [[ -z $mode ]] || die_usage 'E_CLI' 'restore accepts exactly one of --prepare or --confirm'
        mode=confirm
        ;;
      --plan)
        shift
        (($#)) || die_usage 'E_CLI' '--plan requires a file'
        plan=$1
        ;;
      --plan=*)
        plan=${1#*=}
        ;;
      --plan-out)
        shift
        (($#)) || die_usage 'E_CLI' '--plan-out requires a file'
        plan_out=$1
        ;;
      --plan-out=*)
        plan_out=${1#*=}
        ;;
      --sha256)
        shift
        (($#)) || die_usage 'E_CLI' '--sha256 requires a hex digest'
        sha=$1
        ;;
      --sha256=*)
        sha=${1#*=}
        ;;
      --identity)
        shift
        (($#)) || die_usage 'E_CLI' '--identity requires a file'
        identity=$1
        ;;
      --identity=*)
        identity=${1#*=}
        ;;
      --skip-verify)
        skip=1
        ;;
      --trust-adjacent-sidecar)
        trust_sidecar=1
        ;;
      -*)
        die_usage 'E_CLI' "unknown option: $1"
        ;;
      *)
        [[ -z $archive ]] || die_usage 'E_CLI' "unexpected positional argument: $1"
        archive=$1
        ;;
    esac
    shift
  done
  # A system restore republishes the whole config root, including its .env;
  # an env-file override would silently apply to a file the archive replaces.
  if [[ -n ${OPENFLARE_ENV_FILE:-} ]]; then
    local root=${OPENFLARE_CONFIG_ROOT:-$OPENFLARE_DEFAULT_CONFIG_ROOT}
    [[ $OPENFLARE_ENV_FILE == "$root/.env" ]] || \
      die_usage 'E_CLI' 'restore rebuilds the config root; --env-file is not supported (use --config-root)'
  fi
  ofctl_init
  case $mode in
    prepare)
      [[ -z $plan ]] || die_usage 'E_CLI' '--plan belongs to restore --confirm; use --plan-out for --prepare'
      [[ -n $archive ]] || die_usage 'E_CLI' 'restore --prepare requires an archive path'
      ofctl_restore_prepare "$archive" "$sha" "${identity:-${OPENFLARE_BACKUP_AGE_IDENTITY:-}}" "$skip" "$plan_out" "$trust_sidecar"
      ;;
    confirm)
      [[ -z $archive ]] || die_usage 'E_CLI' 'restore --confirm reads the archive from the plan; no archive argument is accepted'
      [[ -z $plan_out ]] || die_usage 'E_CLI' '--plan-out belongs to restore --prepare'
      [[ -z $sha && $skip == 0 && $trust_sidecar == 0 ]] || \
        die_usage 'E_CLI' '--sha256, --skip-verify and --trust-adjacent-sidecar belong to restore --prepare; --confirm reuses the prepared plan'
      [[ -n $plan ]] || die_usage 'E_CLI' 'restore --confirm requires --plan FILE from restore --prepare'
      ofctl_restore_confirm "$plan" "$identity"
      ;;
    *)
      die_usage 'E_CLI' 'restore requires --prepare ARCHIVE or --confirm --plan FILE'
      ;;
  esac
}

# ----------------------------------------------------------------- updater

ofctl_updater_request_script() {
  cat <<'JS'
const { readFileSync } = require('node:fs')

async function main() {
  const [method, path, bodyMode] = process.argv.slice(1)
  const tokenFile = process.env.OPENFLARE_UPDATER_TOKEN_FILE || '/run/secrets/openflare_updater_token'
  const token = readFileSync(tokenFile, 'utf8').trim()
  if (!token) throw new Error('updater token secret is empty')
  const body = bodyMode === 'stdin' ? readFileSync(0, 'utf8') : ''
  const headers = { authorization: `Bearer ${token}` }
  // Bound every request: an updater whose event loop accepts the connection
  // but never answers must fail the call (and with it the upgrade/rollback
  // poll timeout) instead of hanging while holding the install lock.
  const init = { method, headers, signal: AbortSignal.timeout(30000) }
  if (body) {
    headers['content-type'] = 'application/json'
    init.body = body
  }
  const response = await fetch(`http://127.0.0.1:8790${path}`, init)
  process.stdout.write(await response.text())
  process.exit(response.ok ? 0 : 1)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(2)
})
JS
}

# The updater is never published on a host port; drive its narrow API through
# the running container, exactly like the installer's job-state probe. The
# bearer token stays inside the container.
ofctl_updater_request() {
  local method=$1 path=$2 body=${3:-} script out rc=0
  script=$(ofctl_updater_request_script)
  # Request bodies can carry credentials (registry auth, environment values).
  # Pipe them through stdin so they never appear in host or container argv.
  if [[ -n $body ]]; then
    out=$(printf '%s' "$body" | installer_controlled_docker exec -i "$OFCTL_UPDATER_CONTAINER" \
      node -e "$script" "$method" "$path" stdin 2>/dev/null) || rc=$?
  else
    out=$(installer_controlled_docker exec "$OFCTL_UPDATER_CONTAINER" \
      node -e "$script" "$method" "$path" '' 2>/dev/null) || rc=$?
  fi
  printf '%s' "$out"
  return "$rc"
}

# Read one string field from an updater JSON response.
# Returns 0 with the value on stdout, 1 when the document parses but the field
# is absent, and 2 when the document cannot be parsed. Prefer node, then jq,
# then a strictly top-level-anchored fallback. A greedy regex is never used:
# a decoy nested key must not be able to supply the value.
ofctl_json_query_node() {
  node -e '
function main() {
  const fs = require("node:fs")
  const key = process.argv[1]
  let doc
  try {
    doc = JSON.parse(fs.readFileSync(0, "utf8"))
  } catch {
    process.exitCode = 3
    return
  }
  const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
  const roots = [doc]
  if (isObject(doc)) {
    if (isObject(doc.data)) roots.push(doc.data)
    if (isObject(doc.data) && isObject(doc.data.job)) roots.push(doc.data.job)
    if (isObject(doc.data) && isObject(doc.data.backup)) roots.push(doc.data.backup)
    if (isObject(doc.job)) roots.push(doc.job)
    if (isObject(doc.error)) roots.push(doc.error)
  }
  for (const root of roots) {
    if (Object.prototype.hasOwnProperty.call(root, key) && typeof root[key] === "string") {
      process.stdout.write(root[key])
      return
    }
  }
  process.exitCode = 4
}
main()
' "$1"
}

ofctl_json_query_jq() {
  jq -er --arg field "$1" \
    'first((., (.data? | objects), (.data? | objects | .job? | objects), (.data? | objects | .backup? | objects), (.job? | objects), (.error? | objects)) | .[$field] | strings)'
}

# Perl is already required to build the controlled Docker environment, so it
# is a dependable JSON fallback when node and jq are absent.
ofctl_json_query_perl() {
  perl -MJSON::PP -0777 -e '
my $key = shift @ARGV;
my $raw = do { local $/; <STDIN> };
my $doc = eval { JSON::PP->new->decode($raw) };
exit 3 if $@;
my @roots = ($doc);
if (ref($doc) eq "HASH") {
  push @roots, $doc->{data} if ref($doc->{data}) eq "HASH";
  push @roots, $doc->{data}{job} if ref($doc->{data}) eq "HASH" && ref($doc->{data}{job}) eq "HASH";
  push @roots, $doc->{data}{backup} if ref($doc->{data}) eq "HASH" && ref($doc->{data}{backup}) eq "HASH";
  push @roots, $doc->{job} if ref($doc->{job}) eq "HASH";
  push @roots, $doc->{error} if ref($doc->{error}) eq "HASH";
}
for my $root (@roots) {
  next unless ref($root) eq "HASH";
  next unless exists $root->{$key};
  next if ref($root->{$key});
  print $root->{$key};
  exit 0;
}
exit 4;
' "$1"
}

ofctl_json_string_field_fallback() {
  local body=$1 key=$2 value=''
  local trimmed=${body#"${body%%[![:space:]]*}"}
  case $trimmed in
    '{'*) ;;
    *) return 2 ;;
  esac
  value=$(printf '%s' "$body" | sed -n '
    s/^[[:space:]]*{[[:space:]]*"'"$key"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p
    s/^[[:space:]]*{[[:space:]]*"data"[[:space:]]*:[[:space:]]*{[[:space:]]*"'"$key"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p
    s/^[[:space:]]*{[[:space:]]*"data"[[:space:]]*:[[:space:]]*{[[:space:]]*"backup"[[:space:]]*:[[:space:]]*{[[:space:]]*"'"$key"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p
    s/^[[:space:]]*{[[:space:]]*"error"[[:space:]]*:[[:space:]]*{[[:space:]]*"'"$key"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p
  ' | head -n 1)
  if [[ -n $value ]]; then
    printf '%s' "$value"
    return 0
  fi
  return 1
}

# Read `result.imagePrune.bytesReclaimed` from a job response. Missing or
# non-numeric values return 1 so callers can omit the summary suffix.
ofctl_json_reclaimed_bytes() {
  local body=$1 out='' rc=0
  if command_exists node; then
    out=$(printf '%s' "$body" | node -e '
function main() {
  const fs = require("node:fs")
  let doc
  try { doc = JSON.parse(fs.readFileSync(0, "utf8")) } catch { process.exit(3) }
  const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v)
  const roots = [doc]
  if (isObject(doc)) {
    if (isObject(doc.data)) roots.push(doc.data)
    if (isObject(doc.data) && isObject(doc.data.job)) roots.push(doc.data.job)
    if (isObject(doc.job)) roots.push(doc.job)
  }
  for (const root of roots) {
    const value = root?.result?.imagePrune?.bytesReclaimed
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
      process.stdout.write(String(value))
      return
    }
  }
  process.exit(4)
}
main()
') || rc=$?
  elif command_exists jq; then
    out=$(printf '%s' "$body" | jq -er '
      first((., (.data? | objects), (.data? | objects | .job? | objects), (.job? | objects))
        | .result?.imagePrune?.bytesReclaimed
        | select(type == "number" and . >= 0 and . == floor))
    ') || rc=$?
  elif command_exists perl; then
    out=$(printf '%s' "$body" | perl -MJSON::PP -0777 -e '
my $raw = do { local $/; <STDIN> };
my $doc = eval { JSON::PP->new->decode($raw) };
exit 3 if $@;
my @roots = ($doc);
if (ref($doc) eq "HASH") {
  push @roots, $doc->{data} if ref($doc->{data}) eq "HASH";
  push @roots, $doc->{data}{job} if ref($doc->{data}) eq "HASH" && ref($doc->{data}{job}) eq "HASH";
  push @roots, $doc->{job} if ref($doc->{job}) eq "HASH";
}
for my $root (@roots) {
  next unless ref($root) eq "HASH" && ref($root->{result}) eq "HASH" && ref($root->{result}{imagePrune}) eq "HASH";
  my $v = $root->{result}{imagePrune}{bytesReclaimed};
  if (defined $v && $v =~ /^[0-9]+$/) { print $v; exit 0; }
}
exit 4;
') || rc=$?
  else
    return 1
  fi
  ((rc == 0)) && [[ $out =~ ^[0-9]+$ ]] || return 1
  printf '%s' "$out"
}

ofctl_json_string_field() {
  local body=$1 key=$2 out='' rc=0
  if command_exists node; then
    out=$(printf '%s' "$body" | ofctl_json_query_node "$key") || rc=$?
  elif command_exists jq; then
    out=$(printf '%s' "$body" | ofctl_json_query_jq "$key") || rc=$?
  elif command_exists perl; then
    out=$(printf '%s' "$body" | ofctl_json_query_perl "$key") || rc=$?
  else
    ofctl_json_string_field_fallback "$body" "$key"
    return $?
  fi
  case $rc in
    0) printf '%s' "$out"; return 0 ;;
    1|4) return 1 ;;
    *) return 2 ;;
  esac
}

ofctl_updater_require_container_or_die() {
  OFCTL_UPDATER_CONTAINER=$(compose_container_for_service updater 2>/dev/null || true)
  if [[ -z $OFCTL_UPDATER_CONTAINER ]]; then
    die_input 'E_UPDATER_DISABLED' \
      'the updater service is not running; start the stack with ofctl start, or enable the update profile with: ofctl install --reconfigure --enable-updater'
  fi
}

ofctl_updater_api_failure_or_die() {
  local context=$1 response=$2 code=$3 message error_code
  message=$(ofctl_json_string_field "$response" message) || message=''
  [[ -n $message ]] || message=$response
  error_code=$(ofctl_json_string_field "$response" code) || error_code=''
  if [[ $error_code == JOB_ALREADY_RUNNING ]]; then
    die_unavailable 'E_JOB_ALREADY_RUNNING' \
      "$context: another upgrade is already running (JOB_ALREADY_RUNNING)${message:+: $message}; wait for the active job to finish, then retry"
  fi
  die_unavailable 'E_UPDATER_API' "$context: ${message:-exit $code}"
}

ofctl_updater_set_channel_or_die() {
  local channel=$1 response rc=0 body
  body=$(printf '{"channel":"%s","confirmChannel":"%s"}' "$channel" "$channel")
  response=$(ofctl_updater_request POST /v1/update-channel "$body") || rc=$?
  if ((rc != 0)); then
    ofctl_updater_api_failure_or_die "unable to set update channel to $channel" "$response" "$rc"
  fi
  log_info "update channel set to $channel"
}

ofctl_updater_latest_target_or_die() {
  local response rc=0 target
  response=$(ofctl_updater_request POST /v1/check '{}') || rc=$?
  if ((rc != 0)); then
    ofctl_updater_api_failure_or_die 'release check failed' "$response" "$rc"
  fi
  target=$(ofctl_json_string_field "$response" latestVersion) || target=''
  if [[ -z $target ]]; then
    die_unavailable 'E_UPDATER_API' 'release check returned no latestVersion; pass --to TAG explicitly'
  fi
  if ! release_tag_is_valid "$target"; then
    die_unavailable 'E_UPDATER_API' "release check returned an invalid latestVersion: $target"
  fi
  printf '%s' "$target"
}

ofctl_updater_start_job_or_die() {
  local target=$1 keep_images=${2:-0} response rc=0 job_id
  local body
  if [[ $keep_images == 1 ]]; then
    body=$(printf '{"targetVersion":"%s","confirmTarget":"%s","keepImages":true}' "$target" "$target")
  else
    body=$(printf '{"targetVersion":"%s","confirmTarget":"%s"}' "$target" "$target")
  fi
  response=$(ofctl_updater_request POST /v1/update "$body") || rc=$?
  if ((rc != 0)); then
    ofctl_updater_api_failure_or_die "updater refused the upgrade to $target" "$response" "$rc"
  fi
  job_id=$(ofctl_json_string_field "$response" id) || job_id=''
  if [[ -z $job_id ]]; then
    die_unavailable 'E_UPDATER_API' "updater accepted the upgrade but returned no job id: ${response:0:200}"
  fi
  printf '%s' "$job_id"
}

ofctl_updater_rollback_preview_or_die() {
  local response rc=0
  response=$(ofctl_updater_request GET /v1/rollback) || rc=$?
  if ((rc != 0)); then
    ofctl_updater_api_failure_or_die 'the updater refused the rollback' "$response" "$rc"
  fi
  OFCTL_ROLLBACK_TARGET=$(ofctl_json_string_field "$response" targetVersion) || \
    OFCTL_ROLLBACK_TARGET=''
  OFCTL_ROLLBACK_FROM=$(ofctl_json_string_field "$response" fromVersion) || \
    OFCTL_ROLLBACK_FROM=''
  if [[ -z $OFCTL_ROLLBACK_TARGET || -z $OFCTL_ROLLBACK_FROM ]]; then
    die_unavailable 'E_UPDATER_API' \
      "the updater returned no recorded rollback target: ${response:0:200}"
  fi
  if ! release_tag_is_valid "$OFCTL_ROLLBACK_TARGET"; then
    die_unavailable 'E_UPDATER_API' \
      "the updater returned an invalid rollback target: $OFCTL_ROLLBACK_TARGET"
  fi
}

ofctl_updater_start_rollback_job_or_die() {
  local target=$1 response rc=0 job_id body
  body=$(printf '{"targetVersion":"%s","confirmTarget":"%s"}' "$target" "$target")
  response=$(ofctl_updater_request POST /v1/rollback "$body") || rc=$?
  if ((rc != 0)); then
    ofctl_updater_api_failure_or_die "the updater refused the rollback to $target" "$response" "$rc"
  fi
  job_id=$(ofctl_json_string_field "$response" id) || job_id=''
  if [[ -z $job_id ]]; then
    die_unavailable 'E_UPDATER_API' \
      "the updater accepted the rollback but returned no job id: ${response:0:200}"
  fi
  printf '%s' "$job_id"
}

ofctl_updater_stream_job_or_die() {
  local job_id=$1 target=$2 action=${3:-upgrade} response rc status step last='' elapsed=0
  local timeout=${OFCTL_UPGRADE_TIMEOUT_SECONDS}
  local failure_code=E_UPGRADE_FAILED timeout_code=E_UPGRADE_TIMEOUT
  if [[ $action == rollback ]]; then
    failure_code=E_ROLLBACK_FAILED
    timeout_code=E_ROLLBACK_TIMEOUT
  elif [[ $action == extension* ]]; then
    failure_code=E_EXTENSION_FAILED
    timeout_code=E_EXTENSION_TIMEOUT
  fi
  while :; do
    rc=0
    response=$(ofctl_updater_request GET "/v1/jobs/$job_id") || rc=$?
    if ((rc != 0)); then
      die_unavailable 'E_UPDATER_API' "unable to read $action job $job_id (exit $rc)"
    fi
    status=$(ofctl_json_string_field "$response" status) || status=''
    if [[ -z $status ]]; then
      die_unavailable 'E_UPDATER_API' \
        "the updater returned an unparseable or incomplete job $job_id; refusing to treat an unknown status as progress"
    fi
    step=$(ofctl_json_string_field "$response" step) || step=''
    if [[ "$status/$step" != "$last" ]]; then
      printf '%s %s: %s (%s)\n' "$action" "$target" "$status" "$step"
      last="$status/$step"
    fi
    case $status in
      SUCCEEDED)
        local reclaimed=''
        if [[ $action == upgrade ]]; then
          reclaimed=$(ofctl_json_reclaimed_bytes "$response" 2>/dev/null) || reclaimed=''
        fi
        if [[ -n $reclaimed ]]; then
          printf '%s %s succeeded (%s bytes reclaimed)\n' "$action" "$target" "$reclaimed"
        else
          printf '%s %s succeeded\n' "$action" "$target"
        fi
        return 0
        ;;
      FAILED|INTERRUPTED)
        local error
        error=$(ofctl_json_string_field "$response" error) || error=''
        printf '%s\n' "$response" | grep -o '"20[0-9][0-9]-[^"]*"' | tail -n 20 | sed 's/^"//; s/"$//' >&2 || true
        die_unavailable "$failure_code" \
          "$action job $job_id ended $status${error:+: $error}"
        ;;
      QUEUED|RUNNING|'')
        ;;
      *)
        die_unavailable "$failure_code" "$action job $job_id reported unknown status: $status"
        ;;
    esac
    if ((elapsed >= timeout)); then
      die_unavailable "$timeout_code" \
        "$action job $job_id did not finish within ${timeout}s; it may still be running — inspect with: ofctl status"
    fi
    sleep "$OFCTL_POLL_INTERVAL"
    elapsed=$((elapsed + OFCTL_POLL_INTERVAL))
  done
}

ofctl_cmd_upgrade() {
  ofctl_parse_options "$@"
  set -- "${OFCTL_ARGS[@]}"
  local target='' channel='' enable_updater=0 keep_images=0
  while (($#)); do
    case $1 in
      --to)
        shift
        (($#)) || die_usage 'E_CLI' '--to requires a value'
        target=$1
        ;;
      --to=*)
        target=${1#*=}
        ;;
      --channel)
        shift
        (($#)) || die_usage 'E_CLI' '--channel requires a value'
        channel=$1
        ;;
      --channel=*)
        channel=${1#*=}
        ;;
      --enable-updater)
        enable_updater=1
        ;;
      --keep-images)
        keep_images=1
        ;;
      -*)
        die_usage 'E_CLI' "unknown option: $1"
        ;;
      *)
        die_usage 'E_CLI' "unexpected positional argument: $1"
        ;;
    esac
    shift
  done
  if [[ -n $channel ]]; then
    case $channel in
      stable|rc) ;;
      *) die_usage 'E_CLI' "--channel must be stable or rc (got $channel)" ;;
    esac
  fi
  if [[ -n $target ]]; then
    validate_release_tag_or_die "$target"
  fi

  ofctl_init
  # Reject a missing installation before the lock creates a config root, then
  # take the one lock this command holds for reconfigure and the job, and read
  # the stored release state only under it.
  installation_load_or_die
  installer_acquire_install_lock
  installation_load_or_die
  installation_resolve_overlays_or_die
  installation_compose_argv

  if ! installation_updater_enabled; then
    if ((enable_updater == 1)); then
      log_info 'enabling the updater through the supported reconfigure path'
      ofctl_run installer_run_install --reconfigure --enable-updater \
        --release-tag "$INSTALLATION_STORED_VERSION"
      # The reconfigure path enters through the same lock entry point, which
      # is idempotent while this process holds it. The lock therefore stays
      # held across the state reload and the cross-release job below; it is
      # never released by hand in between.
      installation_load_or_die
      installation_resolve_overlays_or_die
      installation_compose_argv
    else
      die_input 'E_UPDATER_DISABLED' \
        "this installation does not have the updater enabled, and ofctl does not implement a second upgrade path. Enable it with 'ofctl upgrade --enable-updater' or 'ofctl install --reconfigure --enable-updater'"
    fi
  fi
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info 'dry-run: the updater container requirement is checked in a real run'
  else
    ofctl_updater_require_container_or_die
  fi

  if [[ -n $channel ]]; then
    if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
      log_info "dry-run: would set the updater channel to $channel"
    else
      ofctl_updater_set_channel_or_die "$channel"
    fi
  fi
  if [[ -z $target ]]; then
    if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
      log_info 'dry-run: would ask the updater for the newest eligible release'
      target=${INSTALLATION_STORED_VERSION}
    else
      target=$(ofctl_updater_latest_target_or_die)
    fi
  fi

  ofctl_begin_cross_release_mutation
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would start the updater job for $target and stream it to completion"
    return 0
  fi
  local job_id
  job_id=$(ofctl_updater_start_job_or_die "$target" "$keep_images")
  ofctl_updater_stream_job_or_die "$job_id" "$target"

  local cli actual
  cli=$(command -v ofctl 2>/dev/null || true)
  if [[ -n $cli ]]; then
    actual=$("$cli" --version 2>/dev/null || true)
    if [[ -n $actual && $actual != "$target" ]]; then
      log_warn "installed ofctl reports $actual but the installation is now $target; the updater could not replace it automatically (see the job log). Replace $cli with the $target release asset (verify its sha256 first)"
    fi
  fi
}

ofctl_cmd_rollback() {
  ofctl_parse_options "$@"
  set -- "${OFCTL_ARGS[@]}"
  local target=''
  while (($#)); do
    case $1 in
      --to)
        shift
        (($#)) || die_usage 'E_CLI' '--to requires a value'
        target=$1
        ;;
      --to=*)
        target=${1#*=}
        ;;
      -*)
        die_usage 'E_CLI' "unknown option: $1"
        ;;
      *)
        die_usage 'E_CLI' "unexpected positional argument: $1"
        ;;
    esac
    shift
  done
  if [[ -n $target ]]; then
    validate_release_tag_or_die "$target"
  fi

  ofctl_init
  # Reject a missing installation before the lock creates a config root, then
  # hold the one lock this command takes across the admission preview and the
  # job it starts. `rollback` is a cross-release operation for the same reason
  # as `upgrade`: the updater owns the release transition.
  installation_load_or_die
  installer_acquire_install_lock
  installation_load_or_die
  installation_resolve_overlays_or_die
  installation_compose_argv

  if ! installation_updater_enabled; then
    die_input 'E_UPDATER_DISABLED' \
      "this installation does not have the updater enabled, and ofctl does not implement a second rollback path. Enable it with 'ofctl install --reconfigure --enable-updater', then use ofctl rollback"
  fi
  # The container lookup and the preview are read-only, so --dry-run can
  # report the same admission refusals a real run would hit without changing
  # the host.
  ofctl_updater_require_container_or_die
  ofctl_begin_cross_release_mutation
  ofctl_updater_rollback_preview_or_die

  if [[ -n $target && $target != "$OFCTL_ROLLBACK_TARGET" ]]; then
    die_input 'E_ROLLBACK_TARGET' \
      "the only admitted rollback target is $OFCTL_ROLLBACK_TARGET, the release the latest succeeded update job upgraded from; refusing $target"
  fi
  target=$OFCTL_ROLLBACK_TARGET

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would start the updater rollback job from $OFCTL_ROLLBACK_FROM to $target and stream it to completion"
    return 0
  fi
  log_info "rolling back from $OFCTL_ROLLBACK_FROM to $target"
  local job_id
  job_id=$(ofctl_updater_start_rollback_job_or_die "$target")
  ofctl_updater_stream_job_or_die "$job_id" "$target" rollback
}

# --------------------------------------------------------------- extensions

ofctl_ext_scopes_json() {
  local raw=$1 out='' seen='' part
  local -a parts=()
  IFS=',' read -r -a parts <<<"$raw"
  for part in "${parts[@]}"; do
    part=${part//[[:space:]]/}
    [[ -n $part ]] || die_input 'E_EXTENSION_INPUT' 'extension scopes must not be empty'
    [[ $part == '*' || $part =~ ^[a-z0-9][a-z0-9-]*:(read|write)$ ]] || \
      die_input 'E_EXTENSION_INPUT' "invalid extension scope: $part (use * or <resource>:read / <resource>:write)"
    [[ ",$seen," == *",$part,"* ]] && continue
    seen+="${seen:+,}$part"
    if [[ -n $out ]]; then out+=','; fi
    out+="\"$(ofctl_json_escape "$part")\""
  done
  [[ -n $out ]] || die_input 'E_EXTENSION_INPUT' 'at least one --scope is required'
  printf '[%s]' "$out"
}

ofctl_ext_env_json() {
  local pair key value out='' first=1
  local -a pairs=("$@")
  for pair in "${pairs[@]}"; do
    [[ $pair == *=* ]] || die_input 'E_EXTENSION_INPUT' "--env requires KEY=VALUE: $pair"
    key=${pair%%=*}
    value=${pair#*=}
    [[ $key =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || \
      die_input 'E_EXTENSION_INPUT' "invalid --env variable name: $key"
    case $key in
      OPENFLARE_EXTENSION_ID|OPENFLARE_EXTENSION_CREDENTIAL_FILE|PLANE_URL)
        die_input 'E_EXTENSION_INPUT' "environment variable $key is reserved for the updater"
        ;;
    esac
    if ((first == 0)); then out+=','; fi
    first=0
    out+="\"$key\":\"$(ofctl_json_escape "$value")\""
  done
  printf '{%s}' "$out"
}

ofctl_ext_registry_auth_json() {
  local username=$1 password=$2 server=${3:-}
  [[ -n $username || -n $password || -n $server ]] || return 0
  [[ -n $username ]] || die_input 'E_EXTENSION_INPUT' '--registry-password-stdin requires --registry-username'
  [[ -n $password ]] || die_input 'E_EXTENSION_INPUT' '--registry-username requires --registry-password-stdin'
  [[ $username != *$'\n'* && $username != *$'\r'* ]] || \
    die_input 'E_EXTENSION_INPUT' 'registry username must be single-line'
  local json
  json=",\"registryAuth\":{\"username\":\"$(ofctl_json_escape "$username")\",\"password\":\"$(ofctl_json_escape "$password")\""
  if [[ -n $server ]]; then
    [[ $server =~ ^[A-Za-z0-9][A-Za-z0-9._:/-]*$ && $server != *..* ]] || \
      die_input 'E_EXTENSION_INPUT' "invalid --registry-server: $server"
    json+=",\"server\":\"$(ofctl_json_escape "$server")\""
  fi
  json+='}'
  printf '%s' "$json"
}

ofctl_ext_read_registry_password_or_die() {
  local password=''
  IFS= read -r password || password=''
  password=${password%$'\r'}
  [[ -n $password ]] || die_input 'E_EXTENSION_INPUT' 'registry password on stdin is empty'
  printf '%s' "$password"
}

ofctl_updater_start_extension_job_or_die() {
  local action=$1 body=$2 context=$3 response rc=0 job_id
  response=$(ofctl_updater_request POST "/v1/extensions/$action" "$body") || rc=$?
  if ((rc != 0)); then
    ofctl_updater_api_failure_or_die "$context" "$response" "$rc"
  fi
  job_id=$(ofctl_json_string_field "$response" id) || job_id=''
  if [[ -z $job_id ]]; then
    die_unavailable 'E_UPDATER_API' \
      "the updater accepted the extension $action job but returned no job id: ${response:0:200}"
  fi
  printf '%s' "$job_id"
}

ofctl_ext_merge_script() {
  cat <<'JS'
const fs = require("node:fs")
function main() {
  const input = fs.readFileSync(0, "utf8")
  const marker = "\n__PLANE__\n"
  const at = input.indexOf(marker)
  if (at < 0) process.exit(2)
  const installedDoc = JSON.parse(input.slice(0, at))
  // The shell side ends the stream with a newline after the availability
  // marker; drop trailing newlines so the marker is the last line.
  const rest = input.slice(at + marker.length).replace(/\n+$/, "")
  const lines = rest.split("\n")
  const availableLine = lines.pop() ?? "__PLANE_AVAILABLE__0"
  const planeAvailable = availableLine === "__PLANE_AVAILABLE__1"
  const installedList = installedDoc?.data?.extensions ?? installedDoc?.extensions
  if (!Array.isArray(installedList)) process.exit(2)
  const registry = new Map()
  if (planeAvailable) {
    for (const line of lines) {
      if (!line.trim()) continue
      let page
      try {
        page = JSON.parse(line)
      } catch {
        process.exit(2)
      }
      const list = page?.data?.extensions ?? page?.extensions
      if (!Array.isArray(list)) process.exit(2)
      for (const entry of list) {
        if (entry && typeof entry.id === "string") registry.set(entry.id, entry)
      }
    }
  }
  const installedById = new Map()
  for (const entry of installedList) {
    if (entry && typeof entry.id === "string") installedById.set(entry.id, entry)
  }
  const ids = [...new Set([...installedById.keys(), ...registry.keys()])].sort()
  const extensions = ids.map((id) => {
    const installed = installedById.get(id) ?? null
    const registration = registry.get(id) ?? null
    let state
    if (!installed) state = "registered_uninstalled"
    else if (!planeAvailable) state = "installed_registration_unknown"
    else if (!registration) state = "installed_unregistered"
    else state = String(registration.status ?? "unknown")
    return {
      id,
      state,
      installed: Boolean(installed),
      image: installed?.image ?? null,
      installedVersion: installed?.version ?? null,
      scopes: Array.isArray(installed?.scopes) ? installed.scopes : [],
      registration: planeAvailable
        ? {
            registered: Boolean(registration),
            status: registration ? (registration.status ?? null) : null,
            statusReason: registration ? (registration.statusReason ?? null) : null,
            version: registration ? (registration.version ?? null) : null,
            lastSeenAt: registration ? (registration.lastSeenAt ?? null) : null,
            identityKeyId: registration ? (registration.identityKeyId ?? null) : null,
          }
        : null,
    }
  })
  const job = installedDoc?.data?.job ?? installedDoc?.job ?? null
  const doc = { extensions, job }
  if (process.argv[1] === "json") {
    process.stdout.write(JSON.stringify(doc) + "\n")
    return
  }
  if (extensions.length === 0) {
    process.stdout.write("(none)\n")
    return
  }
  for (const ext of extensions) {
    const reg = ext.registration
    const status = reg ? (reg.registered ? (reg.status ?? "") : "not registered") : "unknown"
    const lastSeen = reg?.registered ? (reg.lastSeenAt ?? "") : ""
    const keyId = reg?.registered ? (reg.identityKeyId ?? "") : ""
    process.stdout.write(
      `${ext.id}\t${ext.state}\t${status}\t${lastSeen}\t${keyId}\t${ext.image ?? ""}\t${ext.installedVersion ?? ""}\n`
    )
  }
}
main()
JS
}

ofctl_ext_print_list() {
  local response=$1 plane_pages=${2:-} plane_available=${3:-0} mode='text'
  if ((OFCTL_JSON == 1)); then mode='json'; fi
  if command_exists node; then
    if {
      printf '%s' "$response"
      printf '\n__PLANE__\n%s\n__PLANE_AVAILABLE__%s\n' "$plane_pages" "$plane_available"
    } | node -e "$(ofctl_ext_merge_script)" "$mode"; then
      return 0
    fi
    die_unavailable 'E_UPDATER_API' "the updater returned an unreadable extension list: ${response:0:200}"
  fi
  printf '%s\n' "$response"
}

ofctl_cmd_ext() {
  ofctl_parse_options "$@"
  set -- "${OFCTL_ARGS[@]}"
  (($#)) || die_usage 'E_CLI' 'ext requires list, install, upgrade, remove or config'
  local subcommand=$1
  shift
  case $subcommand in
    config)
      ofctl_cmd_ext_config "$@"
      return
      ;;
    list) ;;
    install|upgrade|remove) ;;
    *)
      die_usage 'E_CLI' "unknown ext subcommand: $subcommand (use list, install, upgrade, remove or config)"
      ;;
  esac

  local id='' image='' scopes_csv='' registry_username='' registry_password_stdin=0 registry_server=''
  local purge=0
  local -a env_pairs=()
  while (($#)); do
    case $1 in
      --scope)
        [[ $subcommand == install ]] || die_usage 'E_CLI' '--scope belongs to ext install'
        shift
        (($#)) || die_usage 'E_CLI' '--scope requires a value'
        if [[ -n $scopes_csv ]]; then scopes_csv+=",$1"; else scopes_csv=$1; fi
        ;;
      --scope=*)
        [[ $subcommand == install ]] || die_usage 'E_CLI' '--scope belongs to ext install'
        if [[ -n $scopes_csv ]]; then scopes_csv+=",${1#*=}"; else scopes_csv=${1#*=}; fi
        ;;
      --env)
        [[ $subcommand == install ]] || die_usage 'E_CLI' '--env belongs to ext install'
        shift
        (($#)) || die_usage 'E_CLI' '--env requires KEY=VALUE'
        env_pairs+=("$1")
        ;;
      --env=*)
        [[ $subcommand == install ]] || die_usage 'E_CLI' '--env belongs to ext install'
        env_pairs+=("${1#*=}")
        ;;
      --registry-username)
        shift
        (($#)) || die_usage 'E_CLI' '--registry-username requires a value'
        registry_username=$1
        ;;
      --registry-username=*)
        registry_username=${1#*=}
        ;;
      --registry-password-stdin)
        registry_password_stdin=1
        ;;
      --registry-server)
        shift
        (($#)) || die_usage 'E_CLI' '--registry-server requires a value'
        registry_server=$1
        ;;
      --registry-server=*)
        registry_server=${1#*=}
        ;;
      --purge)
        [[ $subcommand == remove ]] || die_usage 'E_CLI' '--purge belongs to ext remove'
        purge=1
        ;;
      -*)
        die_usage 'E_CLI' "unknown option: $1"
        ;;
      *)
        if [[ -z $id ]]; then
          id=$1
        elif [[ -z $image ]]; then
          image=$1
        else
          die_usage 'E_CLI' "unexpected positional argument: $1"
        fi
        ;;
    esac
    shift
  done

  if [[ $subcommand == list ]]; then
    [[ -z $id && -z $image && -z $registry_username && $registry_password_stdin == 0 && -z $registry_server ]] || \
      die_usage 'E_CLI' 'ext list takes no positional arguments'
    ofctl_init
    installation_load_or_die
    if ! installation_updater_enabled; then
      die_input 'E_UPDATER_DISABLED' \
        'this installation does not have the updater enabled; enable it with: ofctl install --reconfigure --enable-updater'
    fi
    ofctl_updater_require_container_or_die
    local response rc=0
    response=$(ofctl_updater_request GET /v1/extensions) || rc=$?
    if ((rc != 0)); then
      ofctl_updater_api_failure_or_die 'unable to list extensions' "$response" "$rc"
    fi
    local plane_pages='' plane_available=0 plane_container='' plane_page='' plane_rc=0 next_cursor='' page=0
    plane_container=$(compose_container_for_service plane 2>/dev/null || true)
    if [[ -n $plane_container ]]; then
      OFCTL_PLANE_CONTAINER=$plane_container
      while ((page < 100)); do
        page=$((page + 1))
        local plane_path='/api/v1/system/extensions?limit=500'
        if [[ -n $next_cursor ]]; then
          plane_path+="&cursor=$next_cursor"
        fi
        plane_rc=0
        plane_page=$(ofctl_plane_request GET "$plane_path") || plane_rc=$?
        if ((plane_rc != 0)); then
          plane_pages=''
          plane_available=0
          break
        fi
        plane_pages+="${plane_pages:+$'\n'}$plane_page"
        plane_available=1
        next_cursor=$(ofctl_json_string_field "$plane_page" nextCursor) || next_cursor=''
        [[ -n $next_cursor ]] || break
      done
    fi
    ofctl_ext_print_list "$response" "$plane_pages" "$plane_available"
    return 0
  fi

  [[ -n $id ]] || die_usage 'E_CLI' "ext $subcommand requires an extension id"
  if [[ $subcommand == install || $subcommand == upgrade ]]; then
    [[ -n $image ]] || die_usage 'E_CLI' "ext $subcommand requires an extension id and digest-pinned image"
  else
    [[ -z $image ]] || die_usage 'E_CLI' 'ext remove takes only an extension id'
  fi
  if [[ $subcommand == install ]]; then
    [[ -n $scopes_csv ]] || die_input 'E_EXTENSION_INPUT' 'ext install requires at least one --scope'
  fi
  if [[ $subcommand == remove && ( -n $registry_username || $registry_password_stdin == 1 || -n $registry_server ) ]]; then
    die_usage 'E_CLI' 'registry options belong to ext install and ext upgrade'
  fi
  if [[ -n $registry_server && $registry_password_stdin == 0 ]]; then
    die_input 'E_EXTENSION_INPUT' '--registry-server requires --registry-username and --registry-password-stdin'
  fi
  if [[ $registry_password_stdin == 1 && -z $registry_username ]]; then
    die_input 'E_EXTENSION_INPUT' '--registry-password-stdin requires --registry-username'
  fi
  if [[ -n $registry_username && $registry_password_stdin == 0 ]]; then
    die_input 'E_EXTENSION_INPUT' '--registry-username requires --registry-password-stdin'
  fi
  # Validate input before touching the installation lock or the updater.
  if [[ $subcommand == install ]]; then
    ofctl_ext_scopes_json "$scopes_csv" >/dev/null
    if ((${#env_pairs[@]})); then
      ofctl_ext_env_json "${env_pairs[@]}" >/dev/null
    fi
  fi

  ofctl_init
  installation_load_or_die
  installer_acquire_install_lock
  installation_load_or_die
  installation_resolve_overlays_or_die
  installation_compose_argv
  if ! installation_updater_enabled; then
    die_input 'E_UPDATER_DISABLED' \
      'this installation does not have the updater enabled; enable it with: ofctl install --reconfigure --enable-updater'
  fi
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would start the updater extension $subcommand job for $id and stream it to completion"
    return 0
  fi
  ofctl_begin_cross_release_mutation
  ofctl_updater_require_container_or_die

  local registry_password='' body
  if ((registry_password_stdin == 1)); then
    registry_password=$(ofctl_ext_read_registry_password_or_die)
  fi
  case $subcommand in
    install)
      local env_json='{}'
      if ((${#env_pairs[@]})); then
        env_json=$(ofctl_ext_env_json "${env_pairs[@]}")
      fi
      body="{\"id\":\"$(ofctl_json_escape "$id")\",\"image\":\"$(ofctl_json_escape "$image")\",\"scopes\":$(ofctl_ext_scopes_json "$scopes_csv"),\"env\":$env_json"
      body+="$(ofctl_ext_registry_auth_json "$registry_username" "$registry_password" "$registry_server")}"
      ;;
    upgrade)
      body="{\"id\":\"$(ofctl_json_escape "$id")\",\"image\":\"$(ofctl_json_escape "$image")\""
      body+="$(ofctl_ext_registry_auth_json "$registry_username" "$registry_password" "$registry_server")}"
      ;;
    remove)
      if ((purge == 1)); then
        body="{\"id\":\"$(ofctl_json_escape "$id")\",\"purge\":true}"
      else
        body="{\"id\":\"$(ofctl_json_escape "$id")\"}"
      fi
      ;;
  esac

  local job_id
  job_id=$(ofctl_updater_start_extension_job_or_die "$subcommand" "$body" \
    "updater refused the extension $subcommand for $id") || exit $?
  ofctl_updater_stream_job_or_die "$job_id" "$id" "extension $subcommand"
}

# --------------------------------------------------------------- uninstall

ofctl_confirm_purge_or_die() {
  local answer=''
  # --yes answers ordinary prompts; it never confirms a purge. Only typing
  # "purge" on a terminal or the explicit, separate --confirm-purge flag does.
  if ((OFCTL_CONFIRM_PURGE == 1)); then
    return 0
  fi
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info 'dry-run: would require typing "purge" before deleting volumes and the config root'
    return 0
  fi
  if [[ ! -t 0 ]]; then
    die_input 'E_CONFIRMATION_REQUIRED' \
      '--purge-data deletes every volume and the config root; type "purge" on a terminal, or pass --confirm-purge for a scripted run (--yes does not confirm a purge)'
  fi
  printf 'This deletes every volume and the config root %s.\nType "purge" to continue: ' \
    "$INSTALLATION_CONFIG_ROOT" >&2
  IFS= read -r answer || answer=''
  [[ $answer == purge ]] || \
    die_input 'E_CONFIRMATION_REQUIRED' 'confirmation did not match "purge"; nothing was removed'
}

# Recursive deletion is the one irreversible operation of this CLI. Refuse any
# path that is not obviously a dedicated OpenFlare config root: the filesystem
# root, empty/relative paths, anything containing "..", system roots and their
# immediate top-level children, and roots that fail the installer's own
# config-root ownership/mode contract (mode 0770 with fixed state group 10002,
# or legacy 0700, owned by the caller, not a symlink).
ofctl_assert_purge_root_safe_or_die() {
  local root=$1 base first second
  local -a parts=()

  [[ -n $root ]] || die_input 'E_CONFIG_PATH' 'refusing to remove an empty config root'
  [[ $root == /* ]] || die_input 'E_CONFIG_PATH' "refusing to remove a relative config root: $root"
  case $root in
    *..*) die_input 'E_CONFIG_PATH' "refusing to remove a config root containing '..': $root" ;;
  esac
  validate_absolute_env_path_or_die OPENFLARE_CONFIG_ROOT "$root"
  [[ $root != / ]] || die_input 'E_CONFIG_PATH' 'refusing to remove /'

  case $root in
    /bin|/boot|/dev|/etc|/home|/lib|/lib32|/lib64|/libx32|/lost+found|/media|/mnt|/opt|/proc|/root|/run|/sbin|/srv|/snap|/sys|/tmp|/usr|/var)
      die_input 'E_CONFIG_PATH' "refusing to remove a system root: $root"
      ;;
  esac

  IFS='/' read -r -a parts <<<"${root#/}"
  ((${#parts[@]} >= 2)) || \
    die_input 'E_CONFIG_PATH' "refusing to remove a top-level directory: $root"
  first=${parts[0]}
  if ((${#parts[@]} == 2)); then
    second=${parts[1]}
    case "$first/$second" in
      var/lib|var/log|var/run|var/tmp|var/spool|var/cache|var/mail|var/www|var/opt|var/backups|\
      usr/local|usr/lib|usr/lib64|usr/libexec|usr/share|usr/bin|usr/sbin|usr/include|usr/src|usr/opt|\
      etc/ssl|etc/default|etc/systemd|etc/init.d|etc/cron.d|etc/security|etc/apt|etc/ssh|\
      lib/modules|lib/firmware|opt/local|srv/www|tmp/systemd-private)
        die_input 'E_CONFIG_PATH' "refusing to remove a system directory: $root"
        ;;
    esac
  fi

  base=${root##*/}
  case $base in
    openflare|openflare-*|openflare_*|*openflare*) ;;
    *)
      die_input 'E_CONFIG_PATH' \
        "refusing to remove $root: it does not look like an OpenFlare config root"
      ;;
  esac

  if [[ -e $root || -L $root ]]; then
    validate_existing_exclusive_dir_or_die "$root" 0770 'config root' 0700
  fi
}

ofctl_cmd_uninstall() {
  ofctl_parse_options "$@"
  set -- "${OFCTL_ARGS[@]}"
  local purge=0
  while (($#)); do
    case $1 in
      --purge-data)
        purge=1
        ;;
      --confirm-purge)
        OFCTL_CONFIRM_PURGE=1
        ;;
      -*)
        die_usage 'E_CLI' "unknown option: $1"
        ;;
      *)
        die_usage 'E_CLI' "unexpected positional argument: $1"
        ;;
    esac
    shift
  done
  if ((OFCTL_CONFIRM_PURGE == 1)) && ((purge == 0)); then
    die_usage 'E_CLI' '--confirm-purge only means something together with --purge-data'
  fi
  ofctl_init
  ofctl_load_installation
  if ((purge == 1)); then
    ofctl_assert_purge_root_safe_or_die "$INSTALLATION_CONFIG_ROOT"
    ofctl_confirm_purge_or_die
  fi
  ofctl_begin_mutation
  local -a args=(down --remove-orphans)
  if ((purge == 1)); then
    args+=(--volumes)
  fi
  installation_compose_run "${args[@]}"
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info 'dry-run: no containers, volumes or config were changed'
    return 0
  fi
  if ((purge == 1)); then
    rm -rf -- "$INSTALLATION_CONFIG_ROOT"
    log_info "removed config root $INSTALLATION_CONFIG_ROOT"
  else
    log_info 'stack removed; volumes and the config root were kept'
  fi
}

# ------------------------------------------------------------------- entry

ofctl_main() {
  if (($# == 0)); then
    ofctl_usage >&2
    exit "$INSTALLER_EXIT_USAGE"
  fi
  local command=$1
  shift
  case $command in
    --version|-V)
      ofctl_print_version
      ;;
    --help|-h|help)
      ofctl_usage
      ;;
    install)
      ofctl_cmd_install "$@"
      ;;
    status)
      ofctl_cmd_status "$@"
      ;;
    doctor)
      ofctl_cmd_doctor "$@"
      ;;
    repair-updater)
      ofctl_cmd_repair_updater "$@"
      ;;
    start)
      ofctl_cmd_start "$@"
      ;;
    stop)
      ofctl_cmd_stop "$@"
      ;;
    restart)
      ofctl_cmd_restart "$@"
      ;;
    logs)
      ofctl_cmd_logs "$@"
      ;;
    config)
      ofctl_cmd_config "$@"
      ;;
    ext)
      ofctl_cmd_ext "$@"
      ;;
    backup)
      ofctl_cmd_backup "$@"
      ;;
    restore)
      ofctl_cmd_restore "$@"
      ;;
    upgrade)
      ofctl_cmd_upgrade "$@"
      ;;
    rollback)
      ofctl_cmd_rollback "$@"
      ;;
    ext)
      ofctl_cmd_ext "$@"
      ;;
    uninstall)
      ofctl_cmd_uninstall "$@"
      ;;
    *)
      die_usage 'E_CLI' "unknown command: $command (run 'ofctl --help')"
      ;;
  esac
}

# install.sh is the compatibility shim: a recognised ofctl command forwards
# to the operator CLI, while the historical flag-only invocation still runs
# the install flow.
installer_ofctl_subcommand() {
  case ${1:-} in
    install|status|start|stop|restart|logs|upgrade|uninstall|repair-updater|\
    config|backup|restore|rollback|ext)
      return 0
      ;;
    doctor)
      return 0
      ;;
  esac
  return 1
}
