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
OFCTL_POLL_INTERVAL=${OFCTL_POLL_INTERVAL:-2}
OFCTL_UPGRADE_TIMEOUT_SECONDS=${OFCTL_UPGRADE_TIMEOUT_SECONDS:-3600}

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
  upgrade [--to TAG] [--channel stable|rc] [--enable-updater]
                                  start the updater's upgrade job and stream it
  repair-updater                  repair only the updater container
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
except for `upgrade`, `doctor` and `status`. Every mutating command takes the
installer lock and honours the updater-exclusion check.
USAGE
}

ofctl_print_version() {
  printf '%s\n' "${OPENFLARE_INSTALLER_RELEASE_TAG:-dev}"
}

ofctl_init() {
  installer_init_core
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
  if ! openssl s_client -connect 127.0.0.1:443 -servername "$host" \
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

ofctl_cmd_status() {
  ofctl_parse_options "$@"
  set -- "${OFCTL_ARGS[@]}"
  (($# == 0)) || die_usage 'E_CLI' "unexpected argument: $1"
  ofctl_init
  installation_load_or_die
  OFCTL_UPDATER_CONTAINER=$(compose_container_for_service updater 2>/dev/null || true)

  local rows='' updater_state='' now='' host not_after expires_in
  local -a cert_hosts=() cert_values=()
  rows=$(ofctl_collect_services || true)
  updater_state=$(ofctl_updater_status_text)
  now=$(date -u +%s 2>/dev/null || printf '')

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
    printf '],"updater":{"enabled":%s,"state":"%s"},"certificates":[' \
      "$(installation_truthy "$INSTALLATION_ENABLE_UPDATER" && printf true || printf false)" \
      "$(ofctl_json_escape "$updater_state")"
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
  printf 'updater: %s\n' "$updater_state"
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

# ----------------------------------------------------------------- updater

ofctl_updater_request_script() {
  cat <<'JS'
const { readFileSync } = require('node:fs')

async function main() {
  const [method, path, body] = process.argv.slice(1)
  const tokenFile = process.env.OPENFLARE_UPDATER_TOKEN_FILE || '/run/secrets/openflare_updater_token'
  const token = readFileSync(tokenFile, 'utf8').trim()
  if (!token) throw new Error('updater token secret is empty')
  const headers = { authorization: `Bearer ${token}` }
  const init = { method, headers }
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
  out=$(installer_controlled_docker exec "$OFCTL_UPDATER_CONTAINER" \
    node -e "$script" "$method" "$path" "$body" 2>/dev/null) || rc=$?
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
    'first((., (.data? | objects), (.data? | objects | .job? | objects), (.job? | objects), (.error? | objects)) | .[$field] | strings)'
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
  ' | head -n 1)
  if [[ -n $value ]]; then
    printf '%s' "$value"
    return 0
  fi
  return 1
}

ofctl_json_string_field() {
  local body=$1 key=$2 out='' rc=0
  if command_exists node; then
    out=$(printf '%s' "$body" | ofctl_json_query_node "$key") || rc=$?
  elif command_exists jq; then
    out=$(printf '%s' "$body" | ofctl_json_query_jq "$key") || rc=$?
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
      'the updater service is not running; enable it with --enable-updater or run: ofctl install --reconfigure --enable-updater'
  fi
}

ofctl_updater_api_failure_or_die() {
  local context=$1 response=$2 code=$3 message
  message=$(ofctl_json_string_field "$response" message) || message=''
  [[ -n $message ]] || message=$response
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
  local target=$1 response rc=0 job_id
  local body
  body=$(printf '{"targetVersion":"%s","confirmTarget":"%s"}' "$target" "$target")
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

ofctl_updater_stream_job_or_die() {
  local job_id=$1 target=$2 response rc status step last='' elapsed=0
  local timeout=${OFCTL_UPGRADE_TIMEOUT_SECONDS}
  while :; do
    rc=0
    response=$(ofctl_updater_request GET "/v1/jobs/$job_id") || rc=$?
    if ((rc != 0)); then
      die_unavailable 'E_UPDATER_API' "unable to read upgrade job $job_id (exit $rc)"
    fi
    status=$(ofctl_json_string_field "$response" status) || status=''
    if [[ -z $status ]]; then
      die_unavailable 'E_UPDATER_API' \
        "the updater returned an unparseable or incomplete job $job_id; refusing to treat an unknown status as progress"
    fi
    step=$(ofctl_json_string_field "$response" step) || step=''
    if [[ "$status/$step" != "$last" ]]; then
      printf 'upgrade %s: %s (%s)\n' "$target" "$status" "$step"
      last="$status/$step"
    fi
    case $status in
      SUCCEEDED)
        printf 'upgrade %s succeeded\n' "$target"
        return 0
        ;;
      FAILED|INTERRUPTED)
        local error
        error=$(ofctl_json_string_field "$response" error) || error=''
        printf '%s\n' "$response" | grep -o '"20[0-9][0-9]-[^"]*"' | tail -n 20 | sed 's/^"//; s/"$//' >&2 || true
        die_unavailable 'E_UPGRADE_FAILED' \
          "upgrade job $job_id ended $status${error:+: $error}"
        ;;
      QUEUED|RUNNING|'')
        ;;
      *)
        die_unavailable 'E_UPGRADE_FAILED' "upgrade job $job_id reported unknown status: $status"
        ;;
    esac
    if ((elapsed >= timeout)); then
      die_unavailable 'E_UPGRADE_TIMEOUT' \
        "upgrade job $job_id did not finish within ${timeout}s; it may still be running — inspect with: ofctl status"
    fi
    sleep "$OFCTL_POLL_INTERVAL"
    elapsed=$((elapsed + OFCTL_POLL_INTERVAL))
  done
}

ofctl_cmd_upgrade() {
  ofctl_parse_options "$@"
  set -- "${OFCTL_ARGS[@]}"
  local target='' channel='' enable_updater=0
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
  job_id=$(ofctl_updater_start_job_or_die "$target")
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
# config-root ownership/mode contract (mode 0700, owned by the caller, not a
# symlink).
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
    validate_existing_exclusive_dir_or_die "$root" 0700 'config root'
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
    upgrade)
      ofctl_cmd_upgrade "$@"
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
    install|status|start|stop|restart|logs|upgrade|uninstall|repair-updater)
      return 0
      ;;
    doctor)
      return 0
      ;;
  esac
  return 1
}
