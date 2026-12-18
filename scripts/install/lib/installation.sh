# shellcheck shell=bash
# Shared installation-state resolution for the operator CLI (`ofctl`).
#
# The installer and the updater resolve a deployment from the authoritative
# env file: install directory, env file, active Compose profiles and opt-in
# overlay order. Day-2 commands must use the exact same resolution, so this
# module owns it for every `ofctl` command and for the installer's
# `--repair-updater` path.

if [[ -n ${OPENFLARE_INSTALL_INSTALLATION_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_INSTALLATION_SH=1

INSTALLATION_STORED_VERSION=''
INSTALLATION_INSTALL_DIR=''
INSTALLATION_ENV_FILE=''
INSTALLATION_CONFIG_ROOT=''
INSTALLATION_PROFILES=''
INSTALLATION_ENABLE_CONTAINERS=0
INSTALLATION_ENABLE_STANDALONE_CONTAINERS=0
INSTALLATION_ENABLE_UPDATER=0
INSTALLATION_ENABLE_GIT_DEPLOY=0
INSTALLATION_CONSOLE_HOST=''
INSTALLATION_OVERLAYS=()
INSTALLATION_COMPOSE_ARGS=()

# The one default config root. The installer defaults (args.sh), this
# resolver, the install lock (flow.sh) and every ofctl entry point
# (cli.sh) share it through the helper below instead of repeating the
# literal, so the paths that create the root and the paths that merely
# load or lock it cannot drift apart. Mutating ofctl commands reach the
# lock without installer_init_defaults ever running, so they depend on
# this establishment; under `set -u` reading an unset
# OPENFLARE_CONFIG_ROOT would otherwise abort the command.
OPENFLARE_DEFAULT_CONFIG_ROOT='/var/lib/openflare'

# Establish OPENFLARE_CONFIG_ROOT from the shared default when the caller
# supplied neither the environment variable nor --config-root. Idempotent
# and never overrides an explicit value; an empty value counts as unset,
# matching installer_init_defaults.
installation_ensure_config_root_default() {
  OPENFLARE_CONFIG_ROOT=${OPENFLARE_CONFIG_ROOT:-$OPENFLARE_DEFAULT_CONFIG_ROOT}
}

installation_truthy() {
  case ${1:-} in
    1|true|yes) return 0 ;;
    *) return 1 ;;
  esac
}

installation_profile_present() {
  local needle=$1 csv=${2:-} part
  local -a parts=()
  IFS=',' read -r -a parts <<<"$csv"
  for part in "${parts[@]}"; do
    part=${part//[[:space:]]/}
    if [[ $part == "$needle" ]]; then
      return 0
    fi
  done
  return 1
}

# Read one active key from the authoritative env file without executing it.
# A duplicate active assignment fails closed instead of letting Compose and
# the CLI disagree about which value wins.
installation_env_value() {
  local key=$1 default=${2:-} rc
  if dotenv_get "$OPENFLARE_ENV_FILE" "$key"; then
    printf '%s' "$DOTENV_VALUE"
    return 0
  else
    rc=$?
  fi
  if [[ $rc != 1 ]]; then
    die_input 'E_ENV_FILE' "$OPENFLARE_ENV_FILE contains duplicate active $key entries"
  fi
  printf '%s' "$default"
}

installation_require_absolute_path() {
  local value=$1 label=$2
  [[ $value == /* ]] || \
    die_input 'E_CONFIG_PATH' "$label must be an absolute path (got: $value)"
  [[ $value != *$'\n'* && $value != *$'\r'* ]] || \
    die_input 'E_CONFIG_PATH' "$label contains a newline"
}

# Resolve the authoritative installation from OPENFLARE_CONFIG_ROOT /
# OPENFLARE_ENV_FILE. Read-only: never creates directories or writes files.
installation_load_or_die() {
  local stored_version stored_image

  installation_ensure_config_root_default
  INSTALLATION_CONFIG_ROOT=$OPENFLARE_CONFIG_ROOT
  if [[ -z ${OPENFLARE_ENV_FILE:-} ]]; then
    OPENFLARE_ENV_FILE="$INSTALLATION_CONFIG_ROOT/.env"
  fi
  installation_require_absolute_path "$INSTALLATION_CONFIG_ROOT" 'config root'
  installation_require_absolute_path "$OPENFLARE_ENV_FILE" 'env file'
  [[ ! -L $OPENFLARE_ENV_FILE ]] || \
    die_input 'E_CONFIG_PATH' "refusing symlink env file: $OPENFLARE_ENV_FILE"
  if [[ ! -f $OPENFLARE_ENV_FILE || ! -r $OPENFLARE_ENV_FILE ]]; then
    die_input 'E_INSTALLATION_NOT_FOUND' \
      "no installation env file at $OPENFLARE_ENV_FILE; run 'ofctl install' first, or pass --config-root/--env-file for a non-default layout"
  fi

  stored_version=$(installation_env_value OPENFLARE_VERSION '')
  stored_image=$(installation_env_value OPENFLARE_IMAGE_TAG '')
  if [[ -n $stored_version && -n $stored_image && $stored_version != "$stored_image" ]]; then
    die_input 'E_ENV_FILE' \
      "$OPENFLARE_ENV_FILE has conflicting OPENFLARE_VERSION ($stored_version) and OPENFLARE_IMAGE_TAG ($stored_image)"
  fi
  INSTALLATION_STORED_VERSION=${stored_version:-$stored_image}
  [[ -n $INSTALLATION_STORED_VERSION ]] || \
    die_input 'E_ENV_FILE' "$OPENFLARE_ENV_FILE carries no release pin (OPENFLARE_IMAGE_TAG)"

  INSTALLATION_INSTALL_DIR=$(installation_env_value OPENFLARE_INSTALL_DIR "${OPENFLARE_INSTALL_DIR:-/opt/openflare}")
  installation_require_absolute_path "$INSTALLATION_INSTALL_DIR" 'install directory'
  [[ -d $INSTALLATION_INSTALL_DIR && ! -L $INSTALLATION_INSTALL_DIR ]] || \
    die_input 'E_CHECKOUT_REPO' "release checkout is not a real directory: $INSTALLATION_INSTALL_DIR"
  [[ -f $INSTALLATION_INSTALL_DIR/docker-compose.all-in-one.yml ]] || \
    die_input 'E_COMPOSE_CONFIG' \
      "release checkout has no docker-compose.all-in-one.yml: $INSTALLATION_INSTALL_DIR"

  local stored_root stored_env
  stored_root=$(installation_env_value OPENFLARE_CONFIG_ROOT "$INSTALLATION_CONFIG_ROOT")
  stored_env=$(installation_env_value OPENFLARE_ENV_FILE "$OPENFLARE_ENV_FILE")
  [[ $stored_root == "$INSTALLATION_CONFIG_ROOT" ]] || \
    die_input 'E_CONFIG_PATH' \
      "config root mismatch: using $INSTALLATION_CONFIG_ROOT, but the env file declares OPENFLARE_CONFIG_ROOT=$stored_root"
  [[ $stored_env == "$OPENFLARE_ENV_FILE" ]] || \
    die_input 'E_CONFIG_PATH' \
      "env file mismatch: reading $OPENFLARE_ENV_FILE, but it declares OPENFLARE_ENV_FILE=$stored_env"

  INSTALLATION_ENV_FILE=$OPENFLARE_ENV_FILE
  INSTALLATION_PROFILES=$(installation_env_value COMPOSE_PROFILES '')
  INSTALLATION_ENABLE_CONTAINERS=$(installation_env_value OPENFLARE_ENABLE_CONTAINERS '0')
  INSTALLATION_ENABLE_STANDALONE_CONTAINERS=$(installation_env_value OPENFLARE_ENABLE_STANDALONE_CONTAINERS '0')
  INSTALLATION_ENABLE_UPDATER=$(installation_env_value OPENFLARE_ENABLE_UPDATER '0')
  INSTALLATION_ENABLE_GIT_DEPLOY=$(installation_env_value OPENFLARE_ENABLE_GIT_DEPLOY '0')
  INSTALLATION_CONSOLE_HOST=$(installation_env_value OPENFLARE_CONSOLE_HOST '')
  OPENFLARE_INSTALL_DIR=$INSTALLATION_INSTALL_DIR
}

# Overlay order is part of the installation contract: base file, Containers,
# then Standalone containers. A flag that names a missing overlay fails closed
# rather than silently running a different topology.
installation_resolve_overlays_or_die() {
  INSTALLATION_OVERLAYS=()
  if installation_truthy "$INSTALLATION_ENABLE_CONTAINERS"; then
    local overlay="$INSTALLATION_INSTALL_DIR/docker-compose.all-in-one.containers.yml"
    [[ -f $overlay ]] || \
      die_input 'E_COMPOSE_CONFIG' \
        "Containers is enabled but the release checkout has no containers overlay: $overlay"
    INSTALLATION_OVERLAYS+=("$overlay")
    if installation_truthy "$INSTALLATION_ENABLE_STANDALONE_CONTAINERS"; then
      local standalone="$INSTALLATION_INSTALL_DIR/docker-compose.all-in-one.standalone-containers.yml"
      [[ -f $standalone ]] || \
        die_input 'E_COMPOSE_CONFIG' \
          "Standalone containers is enabled but the release checkout has no standalone overlay: $standalone"
      INSTALLATION_OVERLAYS+=("$standalone")
    fi
  fi
}

installation_compose_argv() {
  INSTALLATION_COMPOSE_ARGS=(
    --project-directory "$INSTALLATION_INSTALL_DIR"
    --env-file "$INSTALLATION_ENV_FILE"
    -f "$INSTALLATION_INSTALL_DIR/docker-compose.all-in-one.yml"
  )
  local overlay
  for overlay in "${INSTALLATION_OVERLAYS[@]}"; do
    INSTALLATION_COMPOSE_ARGS+=(-f "$overlay")
  done
}

# Active profiles come from COMPOSE_PROFILES in the authoritative env file.
# The Containers overlay requires its own profile for Compose dependency
# validation, exactly as the updater adds it.
installation_effective_profiles() {
  local part p seen=$'\n' out=''
  local -a parts=()
  IFS=',' read -r -a parts <<<"${INSTALLATION_PROFILES:-}"
  for part in "${parts[@]}"; do
    part=${part//[[:space:]]/}
    [[ -n $part ]] || continue
    if [[ $seen == *$'\n'"$part"$'\n'* ]]; then
      continue
    fi
    seen+="$part"$'\n'
    if [[ -z $out ]]; then
      out=$part
    else
      out+=",$part"
    fi
  done
  if installation_truthy "$INSTALLATION_ENABLE_CONTAINERS" && \
      ! installation_profile_present containers "$out"; then
    if [[ -z $out ]]; then
      out=containers
    else
      out+=",containers"
    fi
  fi
  printf '%s' "$out"
}

# Run one Compose invocation with the installation's own env file, overlays
# and profiles. The caller supplies only the Compose subcommand and its
# arguments. Extra controlled environment keys (for example the repair target
# image tag) are passed as the first argument, colon-separated.
installation_compose_exec() {
  local extra_keys=$1
  shift
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    local rendered
    rendered=$(render_command docker compose "${INSTALLATION_COMPOSE_ARGS[@]}" "$@")
    log_info "dry-run: would run: $rendered"
    return 0
  fi
  local profiles
  profiles=$(installation_effective_profiles)
  (
    export COMPOSE_PROFILES=$profiles
    installer_controlled_environment_exec "COMPOSE_PROFILES${extra_keys:+:$extra_keys}" \
      docker compose "${INSTALLATION_COMPOSE_ARGS[@]}" "$@"
  )
}

installation_compose_run() {
  installation_compose_exec '' "$@"
}

# A read-only Compose query (for example `config --services`) still has to see
# the real model under `--dry-run`: service validation is what produces the
# same refusals a real run would. Only the mutation itself is suppressed there.
installation_compose_query() {
  local rc=0 saved=${INSTALLER_DRY_RUN:-0}
  INSTALLER_DRY_RUN=0
  installation_compose_exec '' "$@" || rc=$?
  INSTALLER_DRY_RUN=$saved
  return "$rc"
}

installation_updater_enabled() {
  installation_truthy "$INSTALLATION_ENABLE_UPDATER" || \
    installation_profile_present update "$INSTALLATION_PROFILES"
}

installation_require_alignment_or_die() {
  local embedded=${OPENFLARE_INSTALLER_RELEASE_TAG:-dev}
  [[ $embedded != dev ]] || return 0
  [[ -n ${INSTALLATION_STORED_VERSION:-} ]] || return 0
  if [[ $INSTALLATION_STORED_VERSION != "$embedded" ]]; then
    die_input 'E_RELEASE_MISMATCH' \
      "this ofctl is $embedded but the installation is pinned to $INSTALLATION_STORED_VERSION; only 'ofctl upgrade', 'ofctl rollback', 'ofctl doctor' and 'ofctl status' may run across releases. Run the ofctl that matches $INSTALLATION_STORED_VERSION, or upgrade the installation to $embedded"
  fi
}

# A Compose project with the fixed name but no installation env file is not
# ours. Refuse before any host mutation and print the inspection command
# instead of guessing whether the containers are safe to adopt.
installation_foreign_stack_guard_or_die() {
  command_exists docker || return 0
  local containers rc=0
  containers=$(installer_controlled_docker ps -aq \
    --filter label=com.docker.compose.project=openflare-all-in-one 2>/dev/null) || rc=$?
  if ((rc != 0)); then
    # A failed enumeration (daemon restarting, permission error) is not an
    # empty project: guessing "no foreign stack" here is what lets a later
    # compose run recreate a foreign project against its existing volumes.
    # Only a successful empty response proves there is nothing to refuse.
    die_unavailable 'E_DOCKER' \
      'unable to enumerate containers for compose project openflare-all-in-one; refusing to guess whether a foreign stack exists — check that the Docker daemon is running and accessible, then rerun'
  fi
  [[ -n $containers ]] || return 0
  if [[ -f $OPENFLARE_ENV_FILE ]]; then
    return 0
  fi
  die_input 'E_FOREIGN_STACK' \
    "compose project openflare-all-in-one already has containers, but $OPENFLARE_ENV_FILE does not exist, so this tool cannot prove it created them. Inspect before adopting or removing anything: docker compose --project-directory $OPENFLARE_INSTALL_DIR -f $OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.yml ps -a"
}
