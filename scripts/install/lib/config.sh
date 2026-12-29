# shellcheck shell=bash
# Configuration-root layout, dotenv rendering, secret preservation, and atomic writes.

if [[ -n ${OPENFLARE_INSTALL_CONFIG_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_CONFIG_SH=1

DOTENV_VALUE=''
# The release manifest declares generated secrets shared with the updater.
# Keep the built-in contract separate so a refresh never duplicates entries or
# loses the fixed base set used when no manifest is available.
INSTALLER_BUILTIN_SECRET_KEY_LIST=(
  PLANE_ADMIN_TOKEN
  PLANE_SIGNING_SECRET
  PLANE_SECRETS_KEY
  CONSOLE_AUTH_PASSWORD
  POSTGRES_PASSWORD
  REDIS_PASSWORD
  OPENFLARE_UPDATER_TOKEN
  PLANE_BACKUP_TOKEN
  OF_CACHE_PURGE_TOKEN
  OF_TRAFFIC_ANALYTICS_TOKEN
  OF_R2_ACCESS_KEY
  OF_R2_SECRET_KEY
  OF_R2_BINDING_ACCESS_KEY
  OF_R2_BINDING_SECRET_KEY
)
INSTALLER_SECRET_KEY_LIST=("${INSTALLER_BUILTIN_SECRET_KEY_LIST[@]}")

# Declarations read from the checked-out release manifest. Keys are generated
# at their declared length, and profile-gated entries are only generated when
# that Compose profile is active. Existing assignments always win.
INSTALLER_GENERATED_SECRET_KEYS=()
declare -A INSTALLER_GENERATED_SECRET_LENGTHS=()
declare -A INSTALLER_GENERATED_SECRET_PROFILES=()
declare -A INSTALLER_GENERATED_SECRET_DECLARED=()
declare -A INSTALLER_GENERATED_SECRET_PRESENT=()
INSTALLER_GENERATED_SECRETS_LOADED=0

INSTALLER_ENV_KNOWN_KEY_LIST=(
  OPENFLARE_VERSION OPENFLARE_IMAGE_TAG OPENFLARE_INSTALL_DIR OPENFLARE_CONFIG_ROOT
  OPENFLARE_ENV_FILE OPENFLARE_TRAEFIK_STATIC_CONFIG OPENFLARE_TRAEFIK_DYNAMIC_DIR
  OPENFLARE_OFCTL_PATH
  OPENFLARE_BASE_DOMAIN OPENFLARE_WORKER_BASE_DOMAIN OPENFLARE_PUBLIC_IPV4
  OPENFLARE_ACME_EMAIL OPENFLARE_ACME_CA_SERVER OPENFLARE_ACME_CA_CERTIFICATES
  OPENFLARE_ACME_CA_SERVER_NAME TRAEFIK_LOG_LEVEL OPENFLARE_CREATE_DNS_RECORDS
  OPENFLARE_ENABLE_UPDATER OPENFLARE_UPDATE_CHANNEL OPENFLARE_ENABLE_GIT_DEPLOY
  OPENFLARE_REGISTRY OPENFLARE_UPDATER_URL
  OPENFLARE_ENABLE_CONTAINERS OF_CONTAINER_INTERCEPTOR_IMAGE OF_CONTAINER_RUNTIME
  OPENFLARE_ENABLE_BUILDS BUILD_RUNNER_RUNTIME
  PLANE_IMAGE_BUILDS PLANE_BUILD_REGISTRY_HOST PLANE_BUILD_REGISTRY_HOSTNAME
  PLANE_BUILD_RUNNER_TOKEN_FILE PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE
  OPENFLARE_BUILD_RUNNER_TOKEN_SOURCE OPENFLARE_BUILD_REGISTRY_CREDENTIAL_SECRET_SOURCE
  OPENFLARE_BUILD_REGISTRY_TLS_CERT_SOURCE OPENFLARE_BUILD_REGISTRY_TLS_KEY_SOURCE
  BUILD_REGISTRY_TEAM_STORAGE_QUOTA_BYTES
  OF_CONTAINER_ALLOW_RUNC_DEV OF_DOCKER_SOCKET_GID
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS OF_STANDALONE_RUNTIME
  OF_STANDALONE_RUNTIME_FALLBACK
  OPENFLARE_TRUST_MODE OF_STANDALONE_ENFORCE_DISK_QUOTA
  OF_STANDALONE_PUBLIC_TCP_ADDRESS OF_STANDALONE_PUBLIC_TCP_PORTS
  OF_TCP_INGRESS_PORTS
  WORKERS_DOMAIN OPENFLARE_CONSOLE_HOST CONSOLE_HOST OPENFLARE_API_HOST PLANE_API_HOST
  OF_TLS_EMAIL PLANE_RESERVED_WORKER_LABELS COMPOSE_PROFILES
  CF_ZONE_API_TOKEN_FILE CF_DNS_API_TOKEN_FILE
  OPENFLARE_GITHUB_WEBHOOK_HOST OPENFLARE_GITHUB_APP_ID
  PLANE_GITHUB_WEBHOOK_URL
  OPENFLARE_GITHUB_APP_PRIVATE_KEY_SOURCE OPENFLARE_GITHUB_WEBHOOK_SECRET_SOURCE
  GITHUB_APP_PRIVATE_KEY_FILE GITHUB_WEBHOOK_SECRET_FILE
  OPENFLARE_GIT_RUNNER_TOKEN_SOURCE OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE GIT_RUNNER_WORKSPACE_ROOT PLANE_GIT_RUNNER_TOKEN_FILE GIT_RUNNER_TOKEN_FILE
  GIT_RUNNER_ID GIT_RUNNER_COMMIT_STATUS
  GIT_BUILDER_EGRESS GIT_BUILDER_CPUS GIT_BUILDER_MEMORY GIT_BUILDER_PIDS_LIMIT GIT_BUILDER_TIMEOUT_MS
  GIT_RUNNER_NETWORK_IMAGE GIT_RUNNER_DNS_SERVERS GIT_RUNNER_DENY_CIDRS
  OPENFLARE_GIT_BUILDER_EGRESS OPENFLARE_GIT_BUILDER_CPUS OPENFLARE_GIT_BUILDER_MEMORY
  OPENFLARE_GIT_BUILDER_PIDS_LIMIT OPENFLARE_GIT_BUILDER_TIMEOUT_MS GIT_RUNNER_VERIFY_PROBE OPENFLARE_GIT_VERIFY_PROBE
  OPENFLARE_CLOUDFLARE_EDGE_MODE OPENFLARE_TRAEFIK_TRUSTED_IPS
  OPENFLARE_SCALE_TO_ZERO OPENFLARE_SCALE_TO_ZERO_IDLE_MS
  OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS OPENFLARE_SIGSTORE_TRUSTED_ROOT
  OPENFLARE_COSIGN_BIN OPENFLARE_COSIGN_URL OPENFLARE_COSIGN_SHA256
  OF_PORT WORKERS_DNS_PORT OF_TLS_BIND CONSOLE_PUBLIC_ORIGIN OPENFLARE_BACKUP_AGE_RECIPIENTS
  OPENFLARE_BACKUP_ALLOW_PLAINTEXT OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS
  OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS
  OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS OPENFLARE_BACKUP_JOB_TIMEOUT_MS
  OPENFLARE_POSTGRES_CPUS OPENFLARE_POSTGRES_MEMORY OPENFLARE_POSTGRES_PIDS_LIMIT
  OPENFLARE_PLANE_CPUS OPENFLARE_PLANE_MEMORY OPENFLARE_PLANE_PIDS_LIMIT OPENFLARE_CONSOLE_CPUS
  OPENFLARE_CONSOLE_MEMORY OPENFLARE_CONSOLE_PIDS_LIMIT OPENFLARE_GIT_RUNNER_CPUS
  OPENFLARE_GIT_RUNNER_MEMORY OPENFLARE_GIT_RUNNER_PIDS_LIMIT
  OPENFLARE_BUILD_REGISTRY_UPSTREAM_CPUS OPENFLARE_BUILD_REGISTRY_UPSTREAM_MEMORY
  OPENFLARE_BUILD_REGISTRY_UPSTREAM_PIDS_LIMIT OPENFLARE_BUILD_REGISTRY_CPUS
  OPENFLARE_BUILD_REGISTRY_MEMORY OPENFLARE_BUILD_REGISTRY_PIDS_LIMIT OPENFLARE_BUILD_RUNNER_CPUS
  OPENFLARE_BUILD_RUNNER_MEMORY OPENFLARE_BUILD_RUNNER_PIDS_LIMIT OPENFLARE_STORAGE_INIT_CPUS
  OPENFLARE_STORAGE_INIT_MEMORY OPENFLARE_STORAGE_INIT_PIDS_LIMIT OPENFLARE_UPDATER_CPUS
  OPENFLARE_UPDATER_MEMORY OPENFLARE_UPDATER_PIDS_LIMIT OPENFLARE_CELL_INIT_CPUS
  OPENFLARE_CELL_INIT_MEMORY OPENFLARE_CELL_INIT_PIDS_LIMIT OPENFLARE_OF_HOST_CPUS
  OPENFLARE_OF_HOST_MEMORY OPENFLARE_OF_HOST_PIDS_LIMIT OPENFLARE_CELL_CONTROLLER_CPUS
  OPENFLARE_CELL_CONTROLLER_MEMORY OPENFLARE_CELL_CONTROLLER_PIDS_LIMIT
  OPENFLARE_PLANE_LOOPBACK_CPUS OPENFLARE_PLANE_LOOPBACK_MEMORY OPENFLARE_PLANE_LOOPBACK_PIDS_LIMIT
  OPENFLARE_OF_PROVIDER_CPUS OPENFLARE_OF_PROVIDER_MEMORY OPENFLARE_OF_PROVIDER_PIDS_LIMIT
  OPENFLARE_OF_SQL_CPUS OPENFLARE_OF_SQL_MEMORY OPENFLARE_OF_SQL_PIDS_LIMIT
  OPENFLARE_OF_SQL_FOLLOWER_CPUS OPENFLARE_OF_SQL_FOLLOWER_MEMORY
  OPENFLARE_OF_SQL_FOLLOWER_PIDS_LIMIT OPENFLARE_WORKER_DNS_CPUS OPENFLARE_WORKER_DNS_MEMORY
  OPENFLARE_WORKER_DNS_PIDS_LIMIT OPENFLARE_REDIS_CPUS OPENFLARE_REDIS_MEMORY
  OPENFLARE_REDIS_PIDS_LIMIT OPENFLARE_SILO_CPUS OPENFLARE_SILO_MEMORY OPENFLARE_SILO_PIDS_LIMIT
  OPENFLARE_SILO_INIT_CPUS OPENFLARE_SILO_INIT_MEMORY OPENFLARE_SILO_INIT_PIDS_LIMIT
  OPENFLARE_CELL_ROUTER_CPUS OPENFLARE_CELL_ROUTER_MEMORY OPENFLARE_CELL_ROUTER_PIDS_LIMIT
  OPENFLARE_BACKUP_RUNNER_CPUS OPENFLARE_BACKUP_RUNNER_MEMORY OPENFLARE_BACKUP_RUNNER_PIDS_LIMIT
  OPENFLARE_TLS_MATERIALIZER_CPUS OPENFLARE_TLS_MATERIALIZER_MEMORY
  OPENFLARE_TLS_MATERIALIZER_PIDS_LIMIT OPENFLARE_TRAEFIK_CPUS OPENFLARE_TRAEFIK_MEMORY
  OPENFLARE_TRAEFIK_PIDS_LIMIT OPENFLARE_OF_INGRESS_LOOPBACK_CPUS
  OPENFLARE_OF_INGRESS_LOOPBACK_MEMORY OPENFLARE_OF_INGRESS_LOOPBACK_PIDS_LIMIT
  OPENFLARE_OF_CONTAINER_AGENT_CPUS OPENFLARE_OF_CONTAINER_AGENT_MEMORY
  OPENFLARE_OF_CONTAINER_AGENT_PIDS_LIMIT OPENFLARE_OF_CONTAINER_RUNNER_CPUS
  OPENFLARE_OF_CONTAINER_RUNNER_MEMORY OPENFLARE_OF_CONTAINER_RUNNER_PIDS_LIMIT
  OPENFLARE_OF_CONTAINER_GATEWAY_CPUS OPENFLARE_OF_CONTAINER_GATEWAY_MEMORY
  OPENFLARE_OF_CONTAINER_GATEWAY_PIDS_LIMIT OPENFLARE_OF_TCP_INGRESS_CPUS
  OPENFLARE_OF_TCP_INGRESS_MEMORY OPENFLARE_OF_TCP_INGRESS_PIDS_LIMIT
  OPENFLARE_WORKER_TCP_INGRESS_CPUS OPENFLARE_WORKER_TCP_INGRESS_MEMORY
  OPENFLARE_WORKER_TCP_INGRESS_PIDS_LIMIT
)

# Keys the installer can translate into the external one-click env without
# changing their meaning. Deliberately absent keys are not ignored: an active
# legacy entry such as OF_BIND is a custom compose override and must stop
# migration instead of being silently dropped.
INSTALLER_LEGACY_ENV_SUPPORTED_KEY_LIST=(
  OPENFLARE_VERSION OPENFLARE_IMAGE_TAG
  OPENFLARE_BASE_DOMAIN OPENFLARE_WORKER_BASE_DOMAIN WORKERS_DOMAIN
  OPENFLARE_CONSOLE_HOST CONSOLE_HOST OPENFLARE_API_HOST PLANE_API_HOST
  OPENFLARE_ACME_EMAIL OF_TLS_EMAIL
  OPENFLARE_OFCTL_PATH
  OPENFLARE_ACME_CA_SERVER OPENFLARE_ACME_CA_CERTIFICATES OPENFLARE_ACME_CA_SERVER_NAME
  TRAEFIK_LOG_LEVEL OPENFLARE_PUBLIC_IPV4 OPENFLARE_CREATE_DNS_RECORDS
  OPENFLARE_ENABLE_UPDATER OPENFLARE_UPDATE_CHANNEL OPENFLARE_ENABLE_GIT_DEPLOY
  OPENFLARE_REGISTRY OPENFLARE_UPDATER_URL GIT_RUNNER_ID GIT_RUNNER_COMMIT_STATUS
  GIT_RUNNER_WORKSPACE_ROOT GIT_RUNNER_VERIFY_PROBE
  GIT_BUILDER_EGRESS GIT_BUILDER_CPUS GIT_BUILDER_MEMORY GIT_BUILDER_PIDS_LIMIT GIT_BUILDER_TIMEOUT_MS
  GIT_RUNNER_NETWORK_IMAGE GIT_RUNNER_DNS_SERVERS GIT_RUNNER_DENY_CIDRS
  OPENFLARE_CONFIG_ROOT OPENFLARE_ENV_FILE
  OPENFLARE_GITHUB_APP_PRIVATE_KEY_SOURCE OPENFLARE_GITHUB_WEBHOOK_SECRET_SOURCE
  OPENFLARE_GIT_RUNNER_TOKEN_SOURCE GITHUB_APP_PRIVATE_KEY_FILE GITHUB_WEBHOOK_SECRET_FILE
  PLANE_GIT_RUNNER_TOKEN_FILE GIT_RUNNER_TOKEN_FILE
  PLANE_RESERVED_WORKER_LABELS COMPOSE_PROFILES
)

INSTALLER_LEGACY_MIGRATION_ACTIVE=0
INSTALLER_LEGACY_ENV_PATH=''
LEGACY_MIGRATION_VALUE=''
DOTENV_ALIAS_VALUE=''
LEGACY_MIGRATION_PROFILE_UPDATE_ENABLED=0
LEGACY_MIGRATION_PROFILE_GITDEPLOY_ENABLED=0

# The updater channel is durable operator policy. New installs default to
# stable at render time; reconfigure imports the stored value below so a
# channel deliberately switched in the console is not silently reset.

trim_dotenv_whitespace() {
  local value=${1-}
  if (($# == 0)); then
    value=$(cat)
  fi
  value=${value#"${value%%[![:space:]]*}"}
  value=${value%"${value##*[![:space:]]}"}
  printf '%s' "$value"
}

# Compose dotenv permits an inline comment after whitespace for unquoted
# values, or after the closing quote for quoted values. Strip only those two
# forms; leave malformed quoting/trailing text intact so strict validation
# rejects it instead of guessing.
strip_dotenv_inline_comment() {
  local value=$1
  local quote=${value:0:1}
  local i char previous closing=-1 escaped=0 rest

  if [[ $quote != '"' && $quote != "'" ]]; then
    for ((i=0; i<${#value}; i++)); do
      char=${value:i:1}
      [[ $char == '#' ]] || continue
      ((i > 0)) || continue
      previous=${value:i-1:1}
      if [[ $previous == ' ' || $previous == $'\t' ]]; then
        printf '%s' "${value:0:i}"
        return 0
      fi
    done
    printf '%s' "$value"
    return 0
  fi

  for ((i=1; i<${#value}; i++)); do
    char=${value:i:1}
    if ((escaped)); then
      escaped=0
      continue
    fi
    if [[ $char == '\' ]]; then
      escaped=1
      continue
    fi
    if [[ $char == "$quote" ]]; then
      closing=$i
      break
    fi
  done

  if ((closing >= 0)); then
    rest=${value:closing+1}
    rest=$(trim_dotenv_whitespace "$rest")
    if [[ -z $rest || $rest == '#'* ]]; then
      printf '%s' "${value:0:closing+1}"
      return 0
    fi
  fi
  printf '%s' "$value"
}

# Reads without executing dotenv syntax. Returns:
#   0 found once (DOTENV_VALUE), 1 absent, 2 duplicate/ambiguous.
dotenv_get() {
  local file=$1
  local wanted_key=$2
  local line key value count=0 found_value=''

  [[ -f $file && -r $file ]] || return 1
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    [[ $line =~ ^[[:space:]]*$ ]] && continue
    [[ $line =~ ^[[:space:]]*# ]] && continue
    if [[ $line =~ ^[[:space:]]*export[[:space:]]+ ]]; then
      line=$(trim_dotenv_whitespace "$line")
      line=${line#export}
      line=$(trim_dotenv_whitespace "$line")
    fi
    [[ $line == *=* ]] || continue
    key=${line%%=*}
    value=${line#*=}
    key=${key//[[:space:]]/}
    value=${value#"${value%%[![:space:]]*}"}
    value=${value%"${value##*[![:space:]]}"}
    value=$(strip_dotenv_inline_comment "$value")
    value=${value#"${value%%[![:space:]]*}"}
    value=${value%"${value##*[![:space:]]}"}
    [[ $key == "$wanted_key" ]] || continue
    count=$((count + 1))
    found_value=$value
  done <"$file"

  if ((count == 0)); then
    return 1
  fi
  if ((count != 1)); then
    return 2
  fi

  if [[ ( ${#found_value} -ge 2 && ${found_value:0:1} == '"' && ${found_value: -1} == '"' ) || \
        ( ${#found_value} -ge 2 && ${found_value:0:1} == "'" && ${found_value: -1} == "'" ) ]]; then
    found_value=${found_value:1:${#found_value}-2}
  fi
  DOTENV_VALUE=$found_value
  return 0
}

input_is_explicit() {
  local explicit_var="INPUT_EXPLICIT_$1"
  [[ ${!explicit_var:-0} == 1 ]]
}

reconfigure_load_env_key() {
  local var_name=$1
  local env_key=$2

  input_is_explicit "$var_name" && return 0
  if dotenv_get "$OPENFLARE_ENV_FILE" "$env_key"; then
    printf -v "$var_name" '%s' "$DOTENV_VALUE"
  fi
}

# Service resource limits add up to dozens of keys to every managed env file.
# Reading them through per-key dotenv_get calls would rescan the whole file for
# each key; parse the file once instead, keeping the same quoting, inline
# comment and duplicate-key rules as dotenv_get.
reconfigure_load_service_limits() {
  local line key value explicit_var
  local -A seen=()

  [[ -f $OPENFLARE_ENV_FILE && -r $OPENFLARE_ENV_FILE ]] || return 0
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    [[ $line =~ ^[[:space:]]*$ ]] && continue
    [[ $line =~ ^[[:space:]]*# ]] && continue
    if [[ $line =~ ^[[:space:]]*export[[:space:]]+ ]]; then
      line=$(trim_dotenv_whitespace "$line")
      line=${line#export}
      line=$(trim_dotenv_whitespace "$line")
    fi
    [[ $line == *=* ]] || continue
    key=${line%%=*}
    value=${line#*=}
    key=${key//[[:space:]]/}
    installer_service_limit_key_is_known "$key" || continue
    value=${value#"${value%%[![:space:]]*}"}
    value=${value%"${value##*[![:space:]]}"}
    value=$(strip_dotenv_inline_comment "$value")
    value=${value#"${value%%[![:space:]]*}"}
    value=${value%"${value##*[![:space:]]}"}
    [[ -z ${seen[$key]:-} ]] || \
      die_input 'E_ENV_FILE' "$OPENFLARE_ENV_FILE contains duplicate active $key entries"
    seen[$key]=1
    explicit_var="INPUT_EXPLICIT_$key"
    [[ ${!explicit_var:-0} == 1 ]] && continue
    if [[ ${#value} -ge 2 && ${value:0:1} == '"' && ${value: -1} == '"' ]]; then
      value=${value:1:${#value}-2}
    elif [[ ${#value} -ge 2 && ${value:0:1} == "'" && ${value: -1} == "'" ]]; then
      value=${value:1:${#value}-2}
    fi
    printf -v "$key" '%s' "$value"
  done <"$OPENFLARE_ENV_FILE"
}

# The stored release pin is installation identity in every mode, not just
# reconfigure: a non-reconfigure rerun that targets another release would
# silently perform an upgrade/downgrade without the updater's backup, staged
# rollout, digest recording, or rollback semantics. Read it without executing
# dotenv syntax whenever an env file exists.
load_existing_release_version() {
  local rc
  INSTALLER_STORED_OPENFLARE_VERSION=''

  [[ ! -L $OPENFLARE_ENV_FILE ]] || die_input 'E_CONFIG_PATH' "refusing symlink env file: $OPENFLARE_ENV_FILE"
  [[ -e $OPENFLARE_ENV_FILE ]] || return 0
  [[ -f $OPENFLARE_ENV_FILE && -r $OPENFLARE_ENV_FILE ]] || \
    die_input 'E_ENV_FILE' "env file is not readable: $OPENFLARE_ENV_FILE"

  local version_value='' image_value=''
  if dotenv_get "$OPENFLARE_ENV_FILE" OPENFLARE_VERSION; then
    version_value=$DOTENV_VALUE
  else
    rc=$?
    [[ $rc == 1 ]] || die_input 'E_ENV_FILE' "$OPENFLARE_ENV_FILE contains duplicate active OPENFLARE_VERSION entries"
  fi
  if dotenv_get "$OPENFLARE_ENV_FILE" OPENFLARE_IMAGE_TAG; then
    image_value=$DOTENV_VALUE
  else
    rc=$?
    [[ $rc == 1 ]] || die_input 'E_ENV_FILE' "$OPENFLARE_ENV_FILE contains duplicate active OPENFLARE_IMAGE_TAG entries"
  fi

  if [[ -n $version_value && -n $image_value && $version_value != "$image_value" ]]; then
    die_input 'E_ENV_FILE' "$OPENFLARE_ENV_FILE has conflicting OPENFLARE_VERSION ($version_value) and OPENFLARE_IMAGE_TAG ($image_value)"
  fi
  INSTALLER_STORED_OPENFLARE_VERSION=${version_value:-$image_value}
}

assert_release_version_matches_existing_or_die() {
  [[ -n ${INSTALLER_STORED_OPENFLARE_VERSION:-} ]] || return 0
  [[ -n ${OPENFLARE_VERSION:-} ]] || return 0
  if [[ $OPENFLARE_VERSION != "$INSTALLER_STORED_OPENFLARE_VERSION" ]]; then
    die_input 'E_RELEASE_UPGRADE_BYPASS' \
      "existing installation is pinned to $INSTALLER_STORED_OPENFLARE_VERSION, but this installer run targets $OPENFLARE_VERSION; installer reruns must not upgrade or downgrade because that bypasses updater backup, staged rollout, digest recording, and rollback. Use the updater release train for a version change. For same-version repair target $INSTALLER_STORED_OPENFLARE_VERSION; for deliberate disaster recovery, back up config and data first and move/remove $OPENFLARE_ENV_FILE yourself — there is no force-reinstall shortcut"
  fi
}

reconfigure_load_existing_nonsecrets() {
  load_existing_release_version
  if [[ $INSTALLER_RECONFIGURE != 1 || ! -f $OPENFLARE_ENV_FILE ]]; then
    return 0
  fi

  # Capture the previous effective runner posture before loading values into
  # the inputs. The switch confirmation compares these stored flags with the
  # post-preflight derivation so it can tell the operator honestly whether
  # applications will be recreated.
  INSTALLER_STORED_TRUST_MODE=''
  INSTALLER_STORED_STANDALONE_RUNTIME=''
  INSTALLER_STORED_STANDALONE_ENFORCE_DISK_QUOTA=''
  INSTALLER_STORED_STANDALONE_RUNTIME_FALLBACK=0
  if dotenv_get "$OPENFLARE_ENV_FILE" OPENFLARE_TRUST_MODE; then
    INSTALLER_STORED_TRUST_MODE=$DOTENV_VALUE
  fi
  if dotenv_get "$OPENFLARE_ENV_FILE" OF_STANDALONE_RUNTIME; then
    INSTALLER_STORED_STANDALONE_RUNTIME=$DOTENV_VALUE
  fi
  if dotenv_get "$OPENFLARE_ENV_FILE" OF_STANDALONE_ENFORCE_DISK_QUOTA; then
    INSTALLER_STORED_STANDALONE_ENFORCE_DISK_QUOTA=$DOTENV_VALUE
  fi
  if dotenv_get "$OPENFLARE_ENV_FILE" OF_STANDALONE_RUNTIME_FALLBACK && [[ $DOTENV_VALUE == 1 ]]; then
    INSTALLER_STORED_STANDALONE_RUNTIME_FALLBACK=1
  fi

  reconfigure_load_env_key OPENFLARE_VERSION OPENFLARE_VERSION
  if [[ -z ${OPENFLARE_VERSION:-} ]]; then
    reconfigure_load_env_key OPENFLARE_VERSION OPENFLARE_IMAGE_TAG
  fi
  reconfigure_load_env_key OPENFLARE_OFCTL_PATH OPENFLARE_OFCTL_PATH
  reconfigure_load_env_key OPENFLARE_BASE_DOMAIN OPENFLARE_BASE_DOMAIN
  reconfigure_load_env_key OPENFLARE_WORKER_BASE_DOMAIN OPENFLARE_WORKER_BASE_DOMAIN
  reconfigure_load_env_key OPENFLARE_CONSOLE_HOST OPENFLARE_CONSOLE_HOST
  reconfigure_load_env_key OPENFLARE_API_HOST OPENFLARE_API_HOST
  reconfigure_load_env_key OPENFLARE_ACME_EMAIL OPENFLARE_ACME_EMAIL
  reconfigure_load_env_key OPENFLARE_ACME_CA_SERVER OPENFLARE_ACME_CA_SERVER
  reconfigure_load_env_key OPENFLARE_ACME_CA_CERTIFICATES OPENFLARE_ACME_CA_CERTIFICATES
  reconfigure_load_env_key OPENFLARE_ACME_CA_SERVER_NAME OPENFLARE_ACME_CA_SERVER_NAME
  reconfigure_load_env_key TRAEFIK_LOG_LEVEL TRAEFIK_LOG_LEVEL
  reconfigure_load_env_key OPENFLARE_PUBLIC_IPV4 OPENFLARE_PUBLIC_IPV4
  reconfigure_load_env_key OPENFLARE_CREATE_DNS_RECORDS OPENFLARE_CREATE_DNS_RECORDS
  reconfigure_load_env_key OPENFLARE_ENABLE_UPDATER OPENFLARE_ENABLE_UPDATER
  reconfigure_load_env_key OPENFLARE_UPDATE_CHANNEL OPENFLARE_UPDATE_CHANNEL
  reconfigure_load_env_key OPENFLARE_ENABLE_GIT_DEPLOY OPENFLARE_ENABLE_GIT_DEPLOY
  reconfigure_load_env_key OPENFLARE_REGISTRY OPENFLARE_REGISTRY
  reconfigure_load_env_key OPENFLARE_UPDATER_URL OPENFLARE_UPDATER_URL
  reconfigure_load_env_key OPENFLARE_ENABLE_CONTAINERS OPENFLARE_ENABLE_CONTAINERS
  reconfigure_load_env_key OPENFLARE_ENABLE_BUILDS OPENFLARE_ENABLE_BUILDS
  reconfigure_load_env_key PLANE_BUILD_REGISTRY_HOST PLANE_BUILD_REGISTRY_HOST
  if ! input_is_explicit OPENFLARE_ENABLE_BUILDS && \
     ! dotenv_get "$OPENFLARE_ENV_FILE" OPENFLARE_ENABLE_BUILDS && \
     dotenv_get "$OPENFLARE_ENV_FILE" COMPOSE_PROFILES && \
     [[ ",$DOTENV_VALUE," == *",builds,"* ]]; then
    OPENFLARE_ENABLE_BUILDS=1
  fi
  reconfigure_load_env_key OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE OF_CONTAINER_INTERCEPTOR_IMAGE
  reconfigure_load_env_key OPENFLARE_CONTAINER_RUNTIME OF_CONTAINER_RUNTIME
  reconfigure_load_env_key OPENFLARE_CONTAINER_ALLOW_RUNC_DEV OF_CONTAINER_ALLOW_RUNC_DEV
  reconfigure_load_env_key OPENFLARE_ENABLE_STANDALONE_CONTAINERS OPENFLARE_ENABLE_STANDALONE_CONTAINERS
  reconfigure_load_env_key OPENFLARE_TRUST_MODE OPENFLARE_TRUST_MODE
  # A fallback-generated runc value is not an expert runtime choice. Start
  # from the runsc preference again so a later reconfigure can use runsc when
  # the operator has installed it; explicit runtime input always wins.
  if [[ $INSTALLER_STORED_STANDALONE_RUNTIME_FALLBACK == 1 ]] && ! input_is_explicit OPENFLARE_STANDALONE_RUNTIME; then
    OPENFLARE_STANDALONE_RUNTIME=runsc
  else
    reconfigure_load_env_key OPENFLARE_STANDALONE_RUNTIME OF_STANDALONE_RUNTIME
  fi
  reconfigure_load_env_key OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS OF_STANDALONE_PUBLIC_TCP_ADDRESS
  reconfigure_load_env_key OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS OF_STANDALONE_PUBLIC_TCP_PORTS
  reconfigure_load_env_key OPENFLARE_TCP_INGRESS_PORTS OF_TCP_INGRESS_PORTS
  reconfigure_load_env_key PLANE_RESERVED_WORKER_LABELS PLANE_RESERVED_WORKER_LABELS
  reconfigure_load_env_key OPENFLARE_BACKUP_AGE_RECIPIENTS OPENFLARE_BACKUP_AGE_RECIPIENTS
  reconfigure_load_env_key OPENFLARE_BACKUP_ALLOW_PLAINTEXT OPENFLARE_BACKUP_ALLOW_PLAINTEXT
  reconfigure_load_env_key OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS
  reconfigure_load_env_key OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS
  reconfigure_load_env_key OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS
  reconfigure_load_env_key OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS
  reconfigure_load_env_key OPENFLARE_BACKUP_JOB_TIMEOUT_MS OPENFLARE_BACKUP_JOB_TIMEOUT_MS
  reconfigure_load_env_key OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS
  reconfigure_load_env_key OPENFLARE_SIGSTORE_TRUSTED_ROOT OPENFLARE_SIGSTORE_TRUSTED_ROOT
  reconfigure_load_env_key OPENFLARE_COSIGN_BIN OPENFLARE_COSIGN_BIN
  reconfigure_load_env_key OPENFLARE_COSIGN_URL OPENFLARE_COSIGN_URL
  reconfigure_load_env_key OPENFLARE_COSIGN_SHA256 OPENFLARE_COSIGN_SHA256
  reconfigure_load_env_key OPENFLARE_GITHUB_WEBHOOK_HOST OPENFLARE_GITHUB_WEBHOOK_HOST
  reconfigure_load_env_key OPENFLARE_GITHUB_APP_ID OPENFLARE_GITHUB_APP_ID
  # The env file deliberately stores the installer-managed secret copies, not
  # the operator's original input paths. Reuse those copies on reconfigure so
  # same-version repair does not require the original PEM/webhook files to
  # still exist; byte-for-byte differences are still rejected as rotation.
  if [[ -z ${OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH:-} ]]; then
    reconfigure_load_env_key OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH OPENFLARE_GITHUB_APP_PRIVATE_KEY_SOURCE
  fi
  if [[ -z ${OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH:-} ]]; then
    reconfigure_load_env_key OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH OPENFLARE_GITHUB_WEBHOOK_SECRET_SOURCE
  fi
  reconfigure_load_env_key OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE
  reconfigure_load_env_key OPENFLARE_GIT_RUNNER_ID GIT_RUNNER_ID
  reconfigure_load_env_key OPENFLARE_GIT_RUNNER_COMMIT_STATUS GIT_RUNNER_COMMIT_STATUS
  reconfigure_load_env_key OPENFLARE_GIT_BUILDER_EGRESS GIT_BUILDER_EGRESS
  reconfigure_load_env_key OPENFLARE_GIT_BUILDER_CPUS GIT_BUILDER_CPUS
  reconfigure_load_env_key OPENFLARE_GIT_BUILDER_MEMORY GIT_BUILDER_MEMORY
  reconfigure_load_env_key OPENFLARE_GIT_BUILDER_PIDS_LIMIT GIT_BUILDER_PIDS_LIMIT
  reconfigure_load_env_key OPENFLARE_GIT_BUILDER_TIMEOUT_MS GIT_BUILDER_TIMEOUT_MS
  reconfigure_load_env_key GIT_RUNNER_NETWORK_IMAGE GIT_RUNNER_NETWORK_IMAGE
  reconfigure_load_env_key GIT_RUNNER_DNS_SERVERS GIT_RUNNER_DNS_SERVERS
  reconfigure_load_env_key GIT_RUNNER_DENY_CIDRS GIT_RUNNER_DENY_CIDRS
  reconfigure_load_env_key OPENFLARE_GIT_VERIFY_PROBE GIT_RUNNER_VERIFY_PROBE
  reconfigure_load_env_key OPENFLARE_SCALE_TO_ZERO OPENFLARE_SCALE_TO_ZERO
  reconfigure_load_env_key OPENFLARE_SCALE_TO_ZERO_IDLE_MS OPENFLARE_SCALE_TO_ZERO_IDLE_MS
  reconfigure_load_service_limits
  reconfigure_load_env_key OF_PORT OF_PORT
  reconfigure_load_env_key WORKERS_DNS_PORT WORKERS_DNS_PORT
  reconfigure_load_env_key OF_TLS_BIND OF_TLS_BIND
  reconfigure_load_env_key CONSOLE_PUBLIC_ORIGIN CONSOLE_PUBLIC_ORIGIN
}

installer_legacy_env_key_is_supported() {
  local wanted=$1
  local key
  installer_ensure_generated_secret_declarations_loaded
  for key in "${INSTALLER_LEGACY_ENV_SUPPORTED_KEY_LIST[@]}" "${INSTALLER_SECRET_KEY_LIST[@]}"; do
    [[ $key == "$wanted" ]] && return 0
  done
  return 1
}

legacy_migration_reset_state() {
  local key var_name
  INSTALLER_LEGACY_MIGRATION_ACTIVE=0
  INSTALLER_LEGACY_ENV_PATH=''
  LEGACY_MIGRATION_VALUE=''
  DOTENV_ALIAS_VALUE=''
  LEGACY_MIGRATION_PROFILE_UPDATE_ENABLED=0
  LEGACY_MIGRATION_PROFILE_GITDEPLOY_ENABLED=0
  for key in "${INSTALLER_SECRET_KEY_LIST[@]}"; do
    var_name="INSTALLER_LEGACY_SECRET_$key"
    unset "$var_name"
  done
}

validate_legacy_checkout_env_or_die() {
  local file=$1
  local line key seen='|'

  [[ ! -L $file ]] || \
    die_input 'E_LEGACY_ENV' "legacy env must not be a symlink: $file"
  [[ -f $file && -r $file ]] || \
    die_input 'E_LEGACY_ENV' "legacy env is not a readable regular file: $file"

  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    [[ $line =~ ^[[:space:]]*$ ]] && continue
    [[ $line =~ ^[[:space:]]*# ]] && continue
    if [[ $line =~ ^[[:space:]]*export[[:space:]]+ ]]; then
      line=$(trim_dotenv_whitespace "$line")
      line=${line#export}
      line=$(trim_dotenv_whitespace "$line")
    fi
    [[ $line == *=* ]] || \
      die_input 'E_LEGACY_ENV' "unsupported dotenv line in $file; use plain KEY=value lines or reconcile it manually"
    key=${line%%=*}
    key=${key//[[:space:]]/}
    [[ $key =~ ^[A-Z][A-Z0-9_]*$ ]] || \
      die_input 'E_LEGACY_ENV' "unsupported dotenv key in $file: $key"
    case $seen in
      *"|$key|"*) die_input 'E_LEGACY_ENV' "$file contains duplicate active $key entries" ;;
    esac
    seen+="$key|"
    if ! installer_legacy_env_key_is_supported "$key"; then
      die_input 'E_LEGACY_ENV' \
        "$file has unknown or unsupported active key $key; reconcile that compose override manually before migration; refusing to drop it automatically"
    fi
  done <"$file"
}

# Resolve a canonical key and its legacy alias without executing dotenv syntax.
# Returns 0 when present and stores the value in DOTENV_ALIAS_VALUE. Divergent
# active aliases are ambiguous and therefore fatal.
dotenv_alias_value_or_die() {
  local file=$1
  local primary=$2
  local alias=${3:-}
  local error_code=$4
  local primary_present=0 alias_present=0 primary_value='' alias_value='' rc

  if dotenv_get "$file" "$primary"; then
    primary_present=1
    primary_value=$DOTENV_VALUE
  else
    rc=$?
    [[ $rc == 1 ]] || die_input "$error_code" "$file contains duplicate active $primary entries"
  fi

  if [[ -n $alias ]]; then
    if dotenv_get "$file" "$alias"; then
      alias_present=1
      alias_value=$DOTENV_VALUE
    else
      rc=$?
      [[ $rc == 1 ]] || die_input "$error_code" "$file contains duplicate active $alias entries"
    fi
  fi

  if ((primary_present && alias_present)) && [[ $primary_value != "$alias_value" ]]; then
    die_input "$error_code" "$primary and $alias disagree in $file; reconcile them explicitly before migration"
  fi

  if ((primary_present)); then
    DOTENV_ALIAS_VALUE=$primary_value
    return 0
  fi
  if ((alias_present)); then
    DOTENV_ALIAS_VALUE=$alias_value
    return 0
  fi
  DOTENV_ALIAS_VALUE=''
  return 1
}

# Migration precedence for non-secret settings is:
#   explicit CLI/environment input > existing external env > legacy checkout env.
# The external file is already the new authority, so a value there wins; a
# missing value may still be imported from the legacy file.
legacy_migration_resolve_value_or_die() {
  local key=$1
  local alias=${2:-}
  local found=0
  local value=''

  if dotenv_alias_value_or_die "$INSTALLER_LEGACY_ENV_PATH" "$key" "$alias" 'E_LEGACY_ENV'; then
    found=1
    value=$DOTENV_ALIAS_VALUE
  fi
  if [[ -f $OPENFLARE_ENV_FILE ]]; then
    if dotenv_alias_value_or_die "$OPENFLARE_ENV_FILE" "$key" "$alias" 'E_ENV_FILE'; then
      found=1
      value=$DOTENV_ALIAS_VALUE
    fi
  fi

  LEGACY_MIGRATION_VALUE=$value
  if ((found)); then
    return 0
  fi
  return 1
}

legacy_migration_import_input() {
  local var_name=$1
  local key=$2
  local alias=${3:-}

  input_is_explicit "$var_name" && return 0
  if legacy_migration_resolve_value_or_die "$key" "$alias"; then
    printf -v "$var_name" '%s' "$LEGACY_MIGRATION_VALUE"
  fi
}

legacy_migration_import_inputs() {
  legacy_migration_import_input OPENFLARE_VERSION OPENFLARE_VERSION OPENFLARE_IMAGE_TAG
  legacy_migration_import_input OPENFLARE_BASE_DOMAIN OPENFLARE_BASE_DOMAIN
  legacy_migration_import_input OPENFLARE_WORKER_BASE_DOMAIN OPENFLARE_WORKER_BASE_DOMAIN WORKERS_DOMAIN
  legacy_migration_import_input OPENFLARE_CONSOLE_HOST OPENFLARE_CONSOLE_HOST CONSOLE_HOST
  legacy_migration_import_input OPENFLARE_API_HOST OPENFLARE_API_HOST PLANE_API_HOST
  legacy_migration_import_input OPENFLARE_ACME_EMAIL OPENFLARE_ACME_EMAIL OF_TLS_EMAIL
  legacy_migration_import_input OPENFLARE_ACME_CA_SERVER OPENFLARE_ACME_CA_SERVER
  legacy_migration_import_input OPENFLARE_ACME_CA_CERTIFICATES OPENFLARE_ACME_CA_CERTIFICATES
  legacy_migration_import_input OPENFLARE_ACME_CA_SERVER_NAME OPENFLARE_ACME_CA_SERVER_NAME
  legacy_migration_import_input TRAEFIK_LOG_LEVEL TRAEFIK_LOG_LEVEL
  legacy_migration_import_input OPENFLARE_PUBLIC_IPV4 OPENFLARE_PUBLIC_IPV4
  legacy_migration_import_input OPENFLARE_CREATE_DNS_RECORDS OPENFLARE_CREATE_DNS_RECORDS
  legacy_migration_import_input OPENFLARE_ENABLE_UPDATER OPENFLARE_ENABLE_UPDATER
  legacy_migration_import_input OPENFLARE_ENABLE_GIT_DEPLOY OPENFLARE_ENABLE_GIT_DEPLOY
  legacy_migration_import_input OPENFLARE_REGISTRY OPENFLARE_REGISTRY
  legacy_migration_import_input OPENFLARE_UPDATER_URL OPENFLARE_UPDATER_URL
  legacy_migration_import_input OPENFLARE_GIT_RUNNER_ID GIT_RUNNER_ID
  legacy_migration_import_input OPENFLARE_GIT_RUNNER_COMMIT_STATUS GIT_RUNNER_COMMIT_STATUS
  legacy_migration_import_input OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE GIT_RUNNER_WORKSPACE_ROOT
  legacy_migration_import_input OPENFLARE_GIT_VERIFY_PROBE GIT_RUNNER_VERIFY_PROBE
  legacy_migration_import_input OPENFLARE_GIT_BUILDER_EGRESS GIT_BUILDER_EGRESS
  legacy_migration_import_input OPENFLARE_GIT_BUILDER_CPUS GIT_BUILDER_CPUS
  legacy_migration_import_input OPENFLARE_GIT_BUILDER_MEMORY GIT_BUILDER_MEMORY
  legacy_migration_import_input OPENFLARE_GIT_BUILDER_PIDS_LIMIT GIT_BUILDER_PIDS_LIMIT
  legacy_migration_import_input OPENFLARE_GIT_BUILDER_TIMEOUT_MS GIT_BUILDER_TIMEOUT_MS
  legacy_migration_import_input GIT_RUNNER_NETWORK_IMAGE GIT_RUNNER_NETWORK_IMAGE
  legacy_migration_import_input GIT_RUNNER_DNS_SERVERS GIT_RUNNER_DNS_SERVERS
  legacy_migration_import_input GIT_RUNNER_DENY_CIDRS GIT_RUNNER_DENY_CIDRS
  legacy_migration_import_input PLANE_RESERVED_WORKER_LABELS PLANE_RESERVED_WORKER_LABELS
}

legacy_migration_parse_compose_profiles_or_die() {
  local profiles=$1
  local error_code=$2
  local profile rest

  LEGACY_MIGRATION_PROFILE_UPDATE_ENABLED=0
  LEGACY_MIGRATION_PROFILE_GITDEPLOY_ENABLED=0
  [[ $profiles != *[[:space:]]* ]] || \
    die_input "$error_code" 'COMPOSE_PROFILES must not contain whitespace during legacy env migration'
  [[ $profiles != *, ]] || \
    die_input "$error_code" 'COMPOSE_PROFILES contains an empty profile during legacy env migration'

  rest=$profiles
  while [[ -n $rest ]]; do
    case $rest in
      *,*)
        profile=${rest%%,*}
        rest=${rest#*,}
        ;;
      *)
        profile=$rest
        rest=''
        ;;
    esac
    [[ -n $profile ]] || \
      die_input "$error_code" 'COMPOSE_PROFILES contains an empty profile during legacy env migration'
    case $profile in
      tls)
        ;;
      update)
        LEGACY_MIGRATION_PROFILE_UPDATE_ENABLED=1
        ;;
      gitdeploy)
        LEGACY_MIGRATION_PROFILE_GITDEPLOY_ENABLED=1
        ;;
      *)
        die_input "$error_code" \
          "COMPOSE_PROFILES has unsupported profile $profile; only tls, update, and gitdeploy can be migrated safely"
        ;;
    esac
  done
}

legacy_migration_validate_compose_profiles_or_die() {
  local file=$1
  local error_code=$2
  local profiles rc

  if dotenv_get "$file" COMPOSE_PROFILES; then
    profiles=$DOTENV_VALUE
  else
    rc=$?
    [[ $rc == 1 ]] && return 0
    die_input "$error_code" "$file contains duplicate active COMPOSE_PROFILES entries"
  fi

  legacy_migration_parse_compose_profiles_or_die "$profiles" "$error_code"
}

# COMPOSE_PROFILES is the legacy indirect representation. A direct
# OPENFLARE_ENABLE_* value is canonical installer input and wins over the
# profile-derived default; explicit CLI/environment input still wins over both.
legacy_migration_import_compose_profiles() {
  local profiles update_enabled gitdeploy_enabled

  legacy_migration_resolve_value_or_die COMPOSE_PROFILES || return 0
  profiles=$LEGACY_MIGRATION_VALUE
  legacy_migration_parse_compose_profiles_or_die "$profiles" 'E_LEGACY_ENV'
  update_enabled=$LEGACY_MIGRATION_PROFILE_UPDATE_ENABLED
  gitdeploy_enabled=$LEGACY_MIGRATION_PROFILE_GITDEPLOY_ENABLED

  if ! input_is_explicit OPENFLARE_ENABLE_UPDATER && \
     ! legacy_migration_resolve_value_or_die OPENFLARE_ENABLE_UPDATER; then
    OPENFLARE_ENABLE_UPDATER=$update_enabled
  fi
  if ! input_is_explicit OPENFLARE_ENABLE_GIT_DEPLOY && \
     ! legacy_migration_resolve_value_or_die OPENFLARE_ENABLE_GIT_DEPLOY; then
    OPENFLARE_ENABLE_GIT_DEPLOY=$gitdeploy_enabled
  fi
}

legacy_migration_import_secrets() {
  local key value legacy_present external_present external_value rc minimum var_name

  for key in "${INSTALLER_SECRET_KEY_LIST[@]}"; do
    value=''
    external_value=''
    legacy_present=0
    external_present=0

    if dotenv_get "$INSTALLER_LEGACY_ENV_PATH" "$key"; then
      legacy_present=1
      value=$DOTENV_VALUE
    else
      rc=$?
      [[ $rc == 1 ]] || die_input 'E_LEGACY_ENV' "$INSTALLER_LEGACY_ENV_PATH contains duplicate active $key entries"
    fi

    if [[ -f $OPENFLARE_ENV_FILE ]]; then
      if dotenv_get "$OPENFLARE_ENV_FILE" "$key"; then
        external_present=1
        external_value=$DOTENV_VALUE
      else
        rc=$?
        [[ $rc == 1 ]] || die_input 'E_ENV_FILE' "$OPENFLARE_ENV_FILE contains duplicate active $key entries"
      fi
    fi

    if ((legacy_present && external_present)) && [[ $value != "$external_value" ]]; then
      die_input 'E_LEGACY_ENV' \
        "legacy and external env files differ for secret $key; refusing to choose a value or rotate it automatically"
    fi

    if ((legacy_present)); then
      minimum=$(installer_secret_minimum_for_key "$key")
      validate_secret_material_or_die "$key" "$value" "$minimum"
      var_name="INSTALLER_LEGACY_SECRET_$key"
      printf -v "$var_name" '%s' "$value"
      register_secret_value "$value"
    fi
  done
}

validate_legacy_migration_paths_or_die() {
  validate_absolute_env_path_or_die OPENFLARE_INSTALL_DIR "$OPENFLARE_INSTALL_DIR"
  validate_absolute_env_path_or_die OPENFLARE_CONFIG_ROOT "$OPENFLARE_CONFIG_ROOT"
  validate_absolute_env_path_or_die OPENFLARE_ENV_FILE "$OPENFLARE_ENV_FILE"
  [[ $OPENFLARE_INSTALL_DIR != / && $OPENFLARE_CONFIG_ROOT != / ]] || \
    die_input 'E_CONFIG_PATH' 'install directory and config root must not be /'
  [[ ! -L $OPENFLARE_INSTALL_DIR && ! -L $OPENFLARE_CONFIG_ROOT && ! -L $OPENFLARE_ENV_FILE ]] || \
    die_input 'E_CONFIG_PATH' 'install directory, config root, and env file must not be symlinks'
  if path_is_within "$OPENFLARE_CONFIG_ROOT" "$OPENFLARE_INSTALL_DIR"; then
    die_input 'E_CONFIG_PATH' 'OPENFLARE_CONFIG_ROOT must be outside the exact release checkout'
  fi
  if [[ $OPENFLARE_ENV_FILE == "$OPENFLARE_CONFIG_ROOT" ]] || ! path_is_within "$OPENFLARE_ENV_FILE" "$OPENFLARE_CONFIG_ROOT"; then
    die_input 'E_CONFIG_PATH' 'OPENFLARE_ENV_FILE must be inside OPENFLARE_CONFIG_ROOT so the updater container can read and atomically replace it'
  fi
  if path_is_within "$OPENFLARE_ENV_FILE" "$OPENFLARE_INSTALL_DIR"; then
    die_input 'E_CONFIG_PATH' 'generated env configuration must be outside the exact release checkout'
  fi
}

legacy_checkout_env_migration_hook() {
  local legacy_env="$OPENFLARE_INSTALL_DIR/.env"

  validate_legacy_migration_paths_or_die
  legacy_migration_reset_state
  [[ $legacy_env != "$OPENFLARE_ENV_FILE" ]] || return 0
  [[ -e $legacy_env || -L $legacy_env ]] || return 0

  if [[ -e $OPENFLARE_ENV_FILE || -L $OPENFLARE_ENV_FILE ]]; then
    [[ ! -L $OPENFLARE_ENV_FILE ]] || \
      die_input 'E_CONFIG_PATH' "refusing symlink env file: $OPENFLARE_ENV_FILE"
    [[ -f $OPENFLARE_ENV_FILE && -r $OPENFLARE_ENV_FILE ]] || \
      die_input 'E_ENV_FILE' "env file is not readable: $OPENFLARE_ENV_FILE"
    validate_existing_env_keys_or_die
    legacy_migration_validate_compose_profiles_or_die "$OPENFLARE_ENV_FILE" 'E_ENV_FILE'
  fi

  validate_legacy_checkout_env_or_die "$legacy_env"
  legacy_migration_validate_compose_profiles_or_die "$legacy_env" 'E_LEGACY_ENV'
  INSTALLER_LEGACY_ENV_PATH=$legacy_env
  legacy_migration_import_inputs
  legacy_migration_import_compose_profiles
  legacy_migration_import_secrets
  INSTALLER_LEGACY_MIGRATION_ACTIVE=1
  log_info "legacy env migration: imported supported values from $legacy_env; leaving it unchanged"
}

load_existing_cloudflare_tokens() {
  local zone_file="$OPENFLARE_CONFIG_ROOT/secrets/cloudflare_zone_api_token"
  local dns_file="$OPENFLARE_CONFIG_ROOT/secrets/cloudflare_dns_api_token"

  if [[ -z ${OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN:-} && -e $zone_file ]]; then
    [[ -f $zone_file && -r $zone_file && ! -L $zone_file ]] || \
      die_input 'E_SECRET_FILE' "Cloudflare zone token file is not a readable regular file: $zone_file"
    OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN=$(cat "$zone_file") || \
      die_unavailable 'E_SECRET_FILE' "unable to read $zone_file"
  fi
  if [[ -z ${OPENFLARE_CLOUDFLARE_DNS_API_TOKEN:-} && -e $dns_file ]]; then
    [[ -f $dns_file && -r $dns_file && ! -L $dns_file ]] || \
      die_input 'E_SECRET_FILE' "Cloudflare DNS token file is not a readable regular file: $dns_file"
    OPENFLARE_CLOUDFLARE_DNS_API_TOKEN=$(cat "$dns_file") || \
      die_unavailable 'E_SECRET_FILE' "unable to read $dns_file"
  fi
}

installer_env_key_is_known() {
  local wanted=$1
  local key
  installer_ensure_generated_secret_declarations_loaded
  for key in "${INSTALLER_ENV_KNOWN_KEY_LIST[@]}" "${INSTALLER_SECRET_KEY_LIST[@]}"; do
    [[ $key == "$wanted" ]] && return 0
  done
  return 1
}

validate_existing_env_keys_or_die() {
  local file=$OPENFLARE_ENV_FILE
  local line key seen='|' rc=0

  installer_ensure_generated_secret_declarations_loaded
  [[ -f $file ]] || return 0
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    [[ $line =~ ^[[:space:]]*$ ]] && continue
    [[ $line =~ ^[[:space:]]*# ]] && continue
    if [[ $line =~ ^[[:space:]]*export[[:space:]]+ ]]; then
      line=$(trim_dotenv_whitespace "$line")
      line=${line#export}
      line=$(trim_dotenv_whitespace "$line")
    fi
    [[ $line == *=* ]] || die_input 'E_ENV_FILE' "unsupported dotenv line in $file"
    key=${line%%=*}
    key=${key//[[:space:]]/}
    [[ $key =~ ^[A-Z][A-Z0-9_]*$ ]] || die_input 'E_ENV_FILE' "unsupported dotenv key in $file: $key"
    case $seen in
      *"|$key|"*) die_input 'E_ENV_FILE' "$file contains duplicate $key entries" ;;
    esac
    seen+="$key|"
    if ! installer_env_key_is_known "$key"; then
      die_input 'E_ENV_FILE' "$file contains unknown key $key; refusing to discard it during rewrite"
    fi
  done <"$file"

  local installer_version='' image_tag=''
  if dotenv_get "$file" OPENFLARE_VERSION; then
    installer_version=$DOTENV_VALUE
  fi
  if dotenv_get "$file" OPENFLARE_IMAGE_TAG; then
    image_tag=$DOTENV_VALUE
  fi
  if [[ -n $installer_version && -n $image_tag && $installer_version != "$image_tag" ]]; then
    die_input 'E_ENV_FILE' "$file has divergent OPENFLARE_VERSION and OPENFLARE_IMAGE_TAG values; reconcile explicitly"
  fi
  return "$rc"
}

secret_minimum_length() {
  case $1 in
    PLANE_ADMIN_TOKEN|PLANE_SIGNING_SECRET|PLANE_SECRETS_KEY|OPENFLARE_UPDATER_TOKEN|OF_CACHE_PURGE_TOKEN|OF_TRAFFIC_ANALYTICS_TOKEN|PLANE_BACKUP_TOKEN)
      printf '32'
      ;;
    *)
      printf '16'
      ;;
  esac
}

# Manifest-declared generated secrets follow the updater's add-only contract:
# an existing assignment is preserved even when it predates the declaration,
# so only non-emptiness is required. Installer-managed built-in secrets keep
# their historical minimum length.
installer_secret_minimum_for_key() {
  local key=$1
  # Built-in secrets keep their historical minimum even when a manifest
  # declares them — both loaders permit declaring a built-in key, and the
  # declaration must not silently downgrade PLANE_ADMIN_TOKEN or
  # POSTGRES_PASSWORD from 32/16 characters to a brute-forceable 1. Only
  # declared non-built-in keys get the add-only non-emptiness contract.
  if ! installer_secret_key_is_builtin "$key" && installer_secret_key_is_declared "$key"; then
    printf '1'
  else
    secret_minimum_length "$key"
  fi
}

installer_secret_key_is_builtin() {
  local wanted=$1 key
  for key in "${INSTALLER_BUILTIN_SECRET_KEY_LIST[@]}"; do
    [[ $key == "$wanted" ]] && return 0
  done
  return 1
}

installer_secret_key_is_declared() {
  local key=$1
  [[ -n ${INSTALLER_GENERATED_SECRET_DECLARED[$key]:-} ]]
}

installer_generated_secret_profiles_active() {
  local key=$1 profiles=${INSTALLER_GENERATED_SECRET_PROFILES[$1]:-}
  [[ -n $profiles ]] || return 0
  local profile
  local IFS=','
  for profile in $profiles; do
    case $profile in
      tls)
        return 0
        ;;
      update)
        [[ ${OPENFLARE_ENABLE_UPDATER:-0} == 1 ]] && return 0
        ;;
      gitdeploy)
        [[ ${OPENFLARE_ENABLE_GIT_DEPLOY:-0} == 1 ]] && return 0
        ;;
      containers)
        [[ ${OPENFLARE_ENABLE_CONTAINERS:-0} == 1 ]] && return 0
        ;;
      builds)
        [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]] && return 0
        ;;
    esac
  done
  return 1
}

installer_generated_secret_length() {
  local key=$1
  printf '%s' "${INSTALLER_GENERATED_SECRET_LENGTHS[$key]:-32}"
}

installer_refresh_secret_key_lists() {
  local key
  INSTALLER_SECRET_KEY_LIST=("${INSTALLER_BUILTIN_SECRET_KEY_LIST[@]}")
  for key in "${INSTALLER_GENERATED_SECRET_KEYS[@]}"; do
    installer_secret_key_is_builtin "$key" && continue
    INSTALLER_SECRET_KEY_LIST+=("$key")
  done
}

# Read generatedSecrets from the checked-out release manifest. The updater
# treats this as a strict schema extension; the installer validates the same
# key/length bounds and profile syntax so one malformed release cannot make
# fresh installs and upgrades disagree about a shared secret. An absent
# manifest or field is compatible with releases that predate the extension.
installer_load_release_generated_secrets() {
  INSTALLER_GENERATED_SECRET_KEYS=()
  INSTALLER_GENERATED_SECRET_LENGTHS=()
  INSTALLER_GENERATED_SECRET_PROFILES=()
  INSTALLER_GENERATED_SECRET_DECLARED=()
  INSTALLER_GENERATED_SECRET_PRESENT=()
  INSTALLER_GENERATED_SECRETS_LOADED=1

  local manifest=''
  if [[ -n ${OPENFLARE_INSTALL_DIR:-} ]]; then
    manifest="$OPENFLARE_INSTALL_DIR/apps/updater/release-requirements.json"
  fi
  if [[ -z $manifest ]]; then
    installer_refresh_secret_key_lists
    return 0
  fi
  if [[ ! -e $manifest && ! -L $manifest ]]; then
    installer_refresh_secret_key_lists
    return 0
  fi
  if [[ -L $manifest || ! -f $manifest || ! -r $manifest ]]; then
    die_input 'E_RELEASE_REQUIREMENTS' \
      "release requirements manifest is not a readable regular file: $manifest"
  fi

  local flat
  flat=$(mktemp "${TMPDIR:-/tmp}/openflare-release-requirements.XXXXXX") || \
    die_unavailable 'E_PREFLIGHT_DEPENDENCY' 'unable to create a temporary file for release requirements'
  if ! json_flatten_file "$manifest" "$flat"; then
    rm -f -- "$flat" 2>/dev/null || true
    die_input 'E_RELEASE_REQUIREMENTS' \
      "release requirements manifest is not valid JSON: $manifest"
  fi

  local root_type
  root_type=$(json_path_type "$flat" '' 2>/dev/null || true)
  if [[ $root_type != object ]]; then
    rm -f -- "$flat" 2>/dev/null || true
    die_input 'E_RELEASE_REQUIREMENTS' "release requirements manifest must be a JSON object: $manifest"
  fi
  if ! json_path_exists "$flat" '/generatedSecrets'; then
    rm -f -- "$flat" 2>/dev/null || true
    installer_refresh_secret_key_lists
    return 0
  fi
  local generated_type
  generated_type=$(json_path_type "$flat" '/generatedSecrets')
  if [[ $generated_type != array ]]; then
    rm -f -- "$flat" 2>/dev/null || true
    die_input 'E_RELEASE_REQUIREMENTS' 'release requirements generatedSecrets must be an array'
  fi

  local count index entry key field length profiles profile profiles_type
  local -a fields=()
  count=$(json_array_count "$flat" '/generatedSecrets')
  for ((index = 0; index < count; index++)); do
    entry="/generatedSecrets/$index"
    if [[ $(json_path_type "$flat" "$entry" 2>/dev/null || true) != object ]]; then
      rm -f -- "$flat" 2>/dev/null || true
      die_input 'E_RELEASE_REQUIREMENTS' "release requirements generatedSecrets[$index] must be an object"
    fi

    fields=()
    while IFS= read -r field; do
      [[ -n $field ]] && fields+=("$field")
    done < <(awk -F '\t' -v base="$entry" '
      index($1, base "/") == 1 {
        rest = substr($1, length(base) + 2)
        if (rest != "" && index(rest, "/") == 0) print rest
      }
    ' "$flat" | sort -u)
    local has_key=0 has_length=0
    for field in "${fields[@]}"; do
      case $field in
        key) has_key=1 ;;
        length) has_length=1 ;;
        profiles) ;;
        *)
          rm -f -- "$flat" 2>/dev/null || true
          die_input 'E_RELEASE_REQUIREMENTS' \
            "release requirements generatedSecrets[$index] has unknown field: $field"
          ;;
      esac
    done
    if ((has_key == 0 || has_length == 0)); then
      rm -f -- "$flat" 2>/dev/null || true
      die_input 'E_RELEASE_REQUIREMENTS' \
        "release requirements generatedSecrets[$index] requires key and length"
    fi

    key=$(json_path_value "$flat" "$entry/key") || {
      rm -f -- "$flat" 2>/dev/null || true
      die_input 'E_RELEASE_REQUIREMENTS' "release requirements generatedSecrets[$index].key must be a string"
    }
    [[ $(json_path_type "$flat" "$entry/key") == string && $key =~ ^[A-Z][A-Z0-9_]*$ ]] || {
      rm -f -- "$flat" 2>/dev/null || true
      die_input 'E_RELEASE_REQUIREMENTS' \
        "release requirements generatedSecrets[$index].key must be an upper-case environment key"
    }
    installer_secret_key_is_declared "$key" && {
      rm -f -- "$flat" 2>/dev/null || true
      die_input 'E_RELEASE_REQUIREMENTS' \
        "release requirements contains duplicate generatedSecrets key $key"
    }

    length=$(json_path_value "$flat" "$entry/length") || {
      rm -f -- "$flat" 2>/dev/null || true
      die_input 'E_RELEASE_REQUIREMENTS' "release requirements generatedSecrets[$index].length must be an even integer between 32 and 512"
    }
    if [[ $(json_path_type "$flat" "$entry/length") != number || ! $length =~ ^[0-9]+$ ]] || \
      ((10#$length < 32 || 10#$length > 512 || 10#$length % 2 != 0)); then
      rm -f -- "$flat" 2>/dev/null || true
      die_input 'E_RELEASE_REQUIREMENTS' \
        "release requirements generatedSecrets[$index].length must be an even integer between 32 and 512"
    fi

    profiles=''
    if json_path_exists "$flat" "$entry/profiles"; then
      profiles_type=$(json_path_type "$flat" "$entry/profiles")
      [[ $profiles_type == array ]] || {
        rm -f -- "$flat" 2>/dev/null || true
        die_input 'E_RELEASE_REQUIREMENTS' \
          "release requirements generatedSecrets[$index].profiles must be an array"
      }
      local profile_count
      profile_count=$(json_array_count "$flat" "$entry/profiles")
      for ((profile = 0; profile < profile_count; profile++)); do
        local profile_value
        profile_value=$(json_path_value "$flat" "$entry/profiles/$profile") || profile_value=''
        [[ $(json_path_type "$flat" "$entry/profiles/$profile" 2>/dev/null || true) == string && \
          $profile_value =~ ^[a-z0-9][a-z0-9_.-]*$ ]] || {
          rm -f -- "$flat" 2>/dev/null || true
          die_input 'E_RELEASE_REQUIREMENTS' \
            "release requirements generatedSecrets[$index].profiles contains an invalid Compose profile"
        }
        case ",$profiles," in
          *",$profile_value,"*)
            # The updater parser de-duplicates profile names. Match that so a
            # manifest accepted on upgrade is also accepted by the installer.
            continue
            ;;
        esac
        if [[ -z $profiles ]]; then
          profiles=$profile_value
        else
          profiles+=",$profile_value"
        fi
      done
    fi

    if awk -F '\t' -v alias="$key" '
      $1 ~ /^\/requiredEnv\/[0-9]+\/aliases\/[0-9]+$/ && $3 == alias {found = 1; exit}
      END {exit(found ? 0 : 1)}
    ' "$flat"; then
      rm -f -- "$flat" 2>/dev/null || true
      die_input 'E_RELEASE_REQUIREMENTS' \
        "release requirements generatedSecrets key $key must not be a requiredEnv alias"
    fi

    INSTALLER_GENERATED_SECRET_KEYS+=("$key")
    INSTALLER_GENERATED_SECRET_LENGTHS[$key]=$((10#$length))
    INSTALLER_GENERATED_SECRET_PROFILES[$key]=$profiles
    INSTALLER_GENERATED_SECRET_DECLARED[$key]=1
  done

  rm -f -- "$flat" 2>/dev/null || true
  installer_refresh_secret_key_lists
}

installer_ensure_generated_secret_declarations_loaded() {
  if [[ ${INSTALLER_GENERATED_SECRETS_LOADED:-0} != 1 ]]; then
    installer_load_release_generated_secrets
  fi
}

collect_or_generate_secrets() {
  local key var_name value minimum rc legacy_var_name legacy_value
  local present=0 declared=0 active=1 builtin=0 chars
  # Read the release manifest on every collection so a checkout update or a
  # profile change is reflected, while existing env assignments remain the
  # authority and are never rotated.
  INSTALLER_GENERATED_SECRETS_LOADED=0
  installer_load_release_generated_secrets
  validate_existing_env_keys_or_die
  for key in "${INSTALLER_SECRET_KEY_LIST[@]}"; do
    var_name="SECRET_$key"
    legacy_var_name="INSTALLER_LEGACY_SECRET_$key"
    legacy_value=${!legacy_var_name:-}
    value=''
    present=0

    if [[ -f $OPENFLARE_ENV_FILE ]]; then
      [[ ! -L $OPENFLARE_ENV_FILE ]] || die_input 'E_CONFIG_PATH' "refusing symlink env file: $OPENFLARE_ENV_FILE"
      if dotenv_get "$OPENFLARE_ENV_FILE" "$key"; then
        rc=0
      else
        rc=$?
      fi
      case $rc in
        0)
          value=$DOTENV_VALUE
          present=1
          ;;
        1)
          ;;
        2)
          die_input 'E_ENV_FILE' "$OPENFLARE_ENV_FILE contains duplicate $key entries"
          ;;
      esac
    fi

    declared=0
    active=1
    if installer_secret_key_is_builtin "$key"; then
      builtin=1
    else
      builtin=0
    fi
    if installer_secret_key_is_declared "$key"; then
      declared=1
      ((present)) && INSTALLER_GENERATED_SECRET_PRESENT[$key]=1
      installer_generated_secret_profiles_active "$key" || active=0
    fi

    if [[ -n $legacy_value ]]; then
      if ((present)) && [[ $value != "$legacy_value" ]]; then
        die_input 'E_LEGACY_ENV' \
          "legacy and external env files differ for secret $key; refusing to choose a value or rotate it automatically"
      fi
      if [[ -z $value ]]; then
        value=$legacy_value
        log_verbose "using migrated legacy secret: $key"
      fi
    fi

    # A generated key for an inactive profile is never added by a fresh
    # install, but an existing operator assignment is carried forward intact.
    if ((declared && !active && !builtin)); then
      if ((present)) || [[ -n $legacy_value ]]; then
        printf -v "$var_name" '%s' "$value"
        if [[ -n $value ]]; then
          minimum=$(installer_secret_minimum_for_key "$key")
          validate_secret_material_or_die "$key" "$value" "$minimum"
          register_secret_value "$value"
        fi
      else
        unset "$var_name" 2>/dev/null || true
      fi
      continue
    fi

    if [[ -z $value ]]; then
      # Add-only also means an explicitly empty assignment is operator state:
      # leave it empty so post-install requirement validation fails clearly
      # instead of silently rotating a value the operator chose.
      if ((declared && present)); then
        :
      else
        chars=$(installer_generated_secret_length "$key")
        value=$(random_hex $((chars / 2)))
        log_verbose "generated missing secret: $key"
      fi
    fi

    minimum=$(installer_secret_minimum_for_key "$key")
    validate_secret_material_or_die "$key" "$value" "$minimum"
    printf -v "$var_name" '%s' "$value"
    register_secret_value "$value"
  done
}

render_env_content() {
  local content=''
  local profiles='tls'
  local key var_name value
  local trusted_ips=''
  local ca_certificates='' ca_certificate

  local update_channel=${OPENFLARE_UPDATE_CHANNEL:-stable}
  case $update_channel in
    stable|rc) ;;
    *) die_input 'E_ENV_RENDER' "OPENFLARE_UPDATE_CHANNEL must be stable or rc, got $update_channel" ;;
  esac

  case ${INSTALLER_CLOUDFLARE_EDGE_MODE:-unknown} in
    dns-only)
      ((${#INSTALLER_TRAEFIK_TRUSTED_IPS[@]} == 0)) || \
        die_input 'E_ENV_RENDER' 'dns-only edge mode cannot persist trusted proxy CIDRs'
      ;;
    proxied|mixed)
      ((${#INSTALLER_TRAEFIK_TRUSTED_IPS[@]} > 0)) || \
        die_input 'E_ENV_RENDER' 'proxied/mixed edge mode requires trusted proxy CIDRs'
      ;;
    *)
      die_input 'E_ENV_RENDER' "Cloudflare edge mode is unresolved: ${INSTALLER_CLOUDFLARE_EDGE_MODE:-missing}"
      ;;
  esac
  if ((${#INSTALLER_TRAEFIK_TRUSTED_IPS[@]})); then
    local cidr
    for cidr in "${INSTALLER_TRAEFIK_TRUSTED_IPS[@]}"; do
      if [[ -z $trusted_ips ]]; then
        trusted_ips=$cidr
      else
        trusted_ips+=",$cidr"
      fi
    done
  fi

  if [[ $OPENFLARE_ENABLE_UPDATER == 1 ]]; then
    profiles+=',update'
  fi
  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY == 1 ]]; then
    profiles+=',gitdeploy'
  fi
  if [[ ${OPENFLARE_ENABLE_CONTAINERS:-0} == 1 ]]; then
    profiles+=',containers'
  fi
  if [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]]; then
    profiles+=',builds'
  fi
  if [[ -n ${OPENFLARE_TCP_INGRESS_PORTS:-} && ${OPENFLARE_TCP_INGRESS_PORTS:-} != off ]]; then
    profiles+=',tcpingress'
  fi

  content+='# Managed by openflare-installer. Do not commit.'$'\n'
  content+="OPENFLARE_IMAGE_TAG=$OPENFLARE_VERSION"$'\n'
  content+="OPENFLARE_REGISTRY=$OPENFLARE_REGISTRY"$'\n'
  content+="OPENFLARE_INSTALL_DIR=$OPENFLARE_INSTALL_DIR"$'\n'
  # The host path of the operator CLI. The updater replaces this exact file,
  # through a one-directory mount, after a verified upgrade.
  content+="OPENFLARE_OFCTL_PATH=$OPENFLARE_OFCTL_PATH"$'\n'
  content+="OPENFLARE_CONFIG_ROOT=$OPENFLARE_CONFIG_ROOT"$'\n'
  content+="OPENFLARE_ENV_FILE=$OPENFLARE_ENV_FILE"$'\n'
  content+="OPENFLARE_TRAEFIK_STATIC_CONFIG=$OPENFLARE_TRAEFIK_STATIC_CONFIG"$'\n'
  content+="OPENFLARE_TRAEFIK_DYNAMIC_DIR=$OPENFLARE_TRAEFIK_DYNAMIC_DIR"$'\n'
  content+="OPENFLARE_BASE_DOMAIN=$OPENFLARE_BASE_DOMAIN"$'\n'
  content+="OPENFLARE_WORKER_BASE_DOMAIN=$OPENFLARE_WORKER_BASE_DOMAIN"$'\n'
  content+="OPENFLARE_PUBLIC_IPV4=$OPENFLARE_PUBLIC_IPV4"$'\n'
  content+="OPENFLARE_ACME_EMAIL=$OPENFLARE_ACME_EMAIL"$'\n'
  content+="OPENFLARE_ACME_CA_SERVER=$OPENFLARE_ACME_CA_SERVER"$'\n'
  # The env file is installer-generated output consumed by the updater
  # reconcile renderer, so it stores the stable container paths — never the
  # operator host paths the copies were sourced from.
  if ((${#INSTALLER_ACME_CA_CERTIFICATES[@]})); then
    for ca_certificate in "${INSTALLER_ACME_CA_CERTIFICATES[@]}"; do
      if [[ -z $ca_certificates ]]; then
        ca_certificates=$ca_certificate
      else
        ca_certificates+=",$ca_certificate"
      fi
    done
    content+="OPENFLARE_ACME_CA_CERTIFICATES=$ca_certificates"$'\n'
  fi
  if [[ -n ${OPENFLARE_ACME_CA_SERVER_NAME:-} ]]; then
    content+="OPENFLARE_ACME_CA_SERVER_NAME=$OPENFLARE_ACME_CA_SERVER_NAME"$'\n'
  fi
  content+="TRAEFIK_LOG_LEVEL=$TRAEFIK_LOG_LEVEL"$'\n'
  content+="OPENFLARE_CREATE_DNS_RECORDS=$OPENFLARE_CREATE_DNS_RECORDS"$'\n'
  content+="OPENFLARE_ENABLE_UPDATER=$OPENFLARE_ENABLE_UPDATER"$'\n'
  content+="OPENFLARE_UPDATE_CHANNEL=$update_channel"$'\n'
  content+="OPENFLARE_UPDATER_URL=$OPENFLARE_UPDATER_URL"$'\n'
  content+="OPENFLARE_ENABLE_GIT_DEPLOY=$OPENFLARE_ENABLE_GIT_DEPLOY"$'\n'
  case ${OPENFLARE_TRUST_MODE:-single-owner} in
    single-owner|shared) ;;
    *) die_input 'E_ENV_RENDER' "OPENFLARE_TRUST_MODE must be single-owner or shared, got $OPENFLARE_TRUST_MODE" ;;
  esac
  content+="OPENFLARE_TRUST_MODE=${OPENFLARE_TRUST_MODE:-single-owner}"$'\n'
  # Needed by every optional service that reaches the Docker socket without
  # running as root (updater, git-runner, and the Containers agent).
  if [[ -n ${INSTALLER_DOCKER_SOCKET_GID:-} ]]; then
    content+="OF_DOCKER_SOCKET_GID=$INSTALLER_DOCKER_SOCKET_GID"$'\n'
  fi
  if [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]]; then
    content+='OPENFLARE_ENABLE_BUILDS=1'$'\n'
    if [[ ${OPENFLARE_TRUST_MODE:-single-owner} == shared ]]; then
      content+='BUILD_RUNNER_RUNTIME=runsc'$'\n'
    else
      content+='BUILD_RUNNER_RUNTIME=auto'$'\n'
    fi
    content+='PLANE_IMAGE_BUILDS=1'$'\n'
    content+="PLANE_BUILD_REGISTRY_HOST=$PLANE_BUILD_REGISTRY_HOST"$'\n'
    content+="PLANE_BUILD_REGISTRY_HOSTNAME=$PLANE_BUILD_REGISTRY_HOST"$'\n'
    content+="OPENFLARE_BUILD_RUNNER_TOKEN_SOURCE=$OPENFLARE_CONFIG_ROOT/secrets/build_runner_token"$'\n'
    content+='PLANE_BUILD_RUNNER_TOKEN_FILE=/run/secrets/build_runner_token'$'\n'
    content+="OPENFLARE_BUILD_REGISTRY_CREDENTIAL_SECRET_SOURCE=$OPENFLARE_CONFIG_ROOT/secrets/build_registry_credential_secret"$'\n'
    content+='PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE=/run/secrets/build_registry_credential_secret'$'\n'
    content+="OPENFLARE_BUILD_REGISTRY_TLS_CERT_SOURCE=$OPENFLARE_CONFIG_ROOT/secrets/build_registry_tls_cert"$'\n'
    content+="OPENFLARE_BUILD_REGISTRY_TLS_KEY_SOURCE=$OPENFLARE_CONFIG_ROOT/secrets/build_registry_tls_key"$'\n'
  fi
  # Containers keys exist only when enabled: the default env stays unchanged.
  # OPENFLARE_ENABLE_CONTAINERS=1 also tells the updater and reconcile hook to
  # layer docker-compose.all-in-one.containers.yml on every compose call.
  if [[ ${OPENFLARE_ENABLE_CONTAINERS:-0} == 1 ]]; then
    content+='OPENFLARE_ENABLE_CONTAINERS=1'$'\n'
    # Single-quoted like the age recipients: bash-sourcing consumers must
    # never evaluate the text as shell, and compose/dotenv_get strip the
    # quotes. The digest validator already forbids every character that
    # could matter — this is the render-side half of the contract.
    content+="OF_CONTAINER_INTERCEPTOR_IMAGE='$OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE'"$'\n'
    content+="OF_CONTAINER_RUNTIME=$OPENFLARE_CONTAINER_RUNTIME"$'\n'
    content+="OF_CONTAINER_ALLOW_RUNC_DEV=$OPENFLARE_CONTAINER_ALLOW_RUNC_DEV"$'\n'
    # Standalone keys likewise exist only when enabled; =1 layers
    # docker-compose.all-in-one.standalone-containers.yml after the
    # containers overlay (installer, updater and reconcile hook alike).
    if [[ ${OPENFLARE_ENABLE_STANDALONE_CONTAINERS:-0} == 1 ]]; then
      content+='OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1'$'\n'
      content+="OF_STANDALONE_RUNTIME=$OPENFLARE_STANDALONE_RUNTIME"$'\n'
      if [[ ${INSTALLER_STANDALONE_RUNTIME_FALLBACK:-0} == 1 ]]; then
        content+='OF_STANDALONE_RUNTIME_FALLBACK=1'$'\n'
      fi
      content+="OF_STANDALONE_ENFORCE_DISK_QUOTA=${INSTALLER_STANDALONE_ENFORCE_DISK_QUOTA:-0}"$'\n'
      # Public TCP stays off (no key) unless an address was given.
      if [[ -n ${OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS:-} ]]; then
        content+="OF_STANDALONE_PUBLIC_TCP_ADDRESS=$OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS"$'\n'
        content+="OF_STANDALONE_PUBLIC_TCP_PORTS=${OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS:-20000-20999}"$'\n'
      fi
    fi
  fi
  # Worker TCP routes: no key (listener off) unless a port range was given.
  if [[ -n ${OPENFLARE_TCP_INGRESS_PORTS:-} && ${OPENFLARE_TCP_INGRESS_PORTS:-} != off ]]; then
    content+="OF_TCP_INGRESS_PORTS=$OPENFLARE_TCP_INGRESS_PORTS"$'\n'
  fi
  content+="OPENFLARE_CLOUDFLARE_EDGE_MODE=$INSTALLER_CLOUDFLARE_EDGE_MODE"$'\n'
  content+="OPENFLARE_TRAEFIK_TRUSTED_IPS=$trusted_ips"$'\n'
  # Scale-to-zero is durable cell runtime policy. It is deliberately explicit
  # in the env file even when unset input means the default: the updater and
  # console use this key as the operator-intent contract across upgrades.
  local scale_to_zero=${OPENFLARE_SCALE_TO_ZERO:-1}
  case $scale_to_zero in
    0|1) ;;
    *) die_input 'E_ENV_RENDER' "OPENFLARE_SCALE_TO_ZERO must be 1 or 0, got $scale_to_zero" ;;
  esac
  local scale_to_zero_idle_ms=${OPENFLARE_SCALE_TO_ZERO_IDLE_MS:-600000}
  if [[ ! $scale_to_zero_idle_ms =~ ^[0-9]{1,9}$ ]] || \
    ((10#$scale_to_zero_idle_ms < 1000 || 10#$scale_to_zero_idle_ms > 604800000)); then
    die_input 'E_ENV_RENDER' "OPENFLARE_SCALE_TO_ZERO_IDLE_MS must be 1000..604800000, got $scale_to_zero_idle_ms"
  fi
  content+="OPENFLARE_SCALE_TO_ZERO=$scale_to_zero"$'\n'
  content+="OPENFLARE_SCALE_TO_ZERO_IDLE_MS=$scale_to_zero_idle_ms"$'\n'
  # Container resource limits are durable deployment policy: the Compose file
  # repeats these same fallbacks, so an older env file without them upgrades
  # unchanged, while a reconfigured or operator-supplied override is persisted.
  validate_service_limits_inputs_or_die
  local limit_entry limit_service limit_cpus_default limit_memory_default limit_pids_default
  local limit_cpus_var limit_memory_var limit_pids_var limit_cpus_value limit_memory_value limit_pids_value
  for limit_entry in "${INSTALLER_SERVICE_LIMITS[@]}"; do
    IFS='|' read -r limit_service limit_cpus_default limit_memory_default limit_pids_default <<<"$limit_entry"
    limit_cpus_var="OPENFLARE_${limit_service}_CPUS"
    limit_memory_var="OPENFLARE_${limit_service}_MEMORY"
    limit_pids_var="OPENFLARE_${limit_service}_PIDS_LIMIT"
    limit_cpus_value=${!limit_cpus_var:-$limit_cpus_default}
    limit_memory_value=${!limit_memory_var:-$limit_memory_default}
    limit_pids_value=${!limit_pids_var:-$limit_pids_default}
    content+="$limit_cpus_var=$limit_cpus_value"$'\n'
    content+="$limit_memory_var=$limit_memory_value"$'\n'
    content+="$limit_pids_var=$limit_pids_value"$'\n'
  done
  content+="WORKERS_DOMAIN=$OPENFLARE_WORKER_BASE_DOMAIN"$'\n'
  content+="OPENFLARE_CONSOLE_HOST=$OPENFLARE_CONSOLE_HOST"$'\n'
  content+="CONSOLE_HOST=$OPENFLARE_CONSOLE_HOST"$'\n'
  if [[ -n ${OPENFLARE_API_HOST:-} ]]; then
    content+="OPENFLARE_API_HOST=$OPENFLARE_API_HOST"$'\n'
    content+="PLANE_API_HOST=$OPENFLARE_API_HOST"$'\n'
  fi
  content+="OF_TLS_EMAIL=$OPENFLARE_ACME_EMAIL"$'\n'
  content+="OF_PORT=$OF_PORT"$'\n'
  content+="WORKERS_DNS_PORT=$WORKERS_DNS_PORT"$'\n'
  # Optional edge bind override. It is deliberately absent from the default
  # env (compose then uses its historical wildcard), but Standalone containers
  # resolve a specific local IPv4 before rendering because their host-netns
  # gateway must be able to bind per-environment bridge gateways on :80.
  if [[ -n ${OF_TLS_BIND:-} ]]; then
    content+="OF_TLS_BIND=$OF_TLS_BIND"$'\n'
  fi
  # Optional override. Absent by default: compose derives
  # https://<OPENFLARE_CONSOLE_HOST>, so a console host change follows.
  if [[ -n ${CONSOLE_PUBLIC_ORIGIN:-} ]]; then
    content+="CONSOLE_PUBLIC_ORIGIN=$CONSOLE_PUBLIC_ORIGIN"$'\n'
  fi
  content+="PLANE_RESERVED_WORKER_LABELS=$PLANE_RESERVED_WORKER_LABELS"$'\n'
  # Public age recipients only; empty makes backup-runner fail every backup
  # job unless OPENFLARE_BACKUP_ALLOW_PLAINTEXT=1 is explicitly recorded below.
  # The identity never lives on this host. Single-quoted: ssh recipients
  # contain a space. restore.sh hands this file to compose through --env-file
  # (never a shell source); compose and dotenv_get both strip the quotes.
  content+="OPENFLARE_BACKUP_AGE_RECIPIENTS='${OPENFLARE_BACKUP_AGE_RECIPIENTS:-}'"$'\n'
  local allow_plaintext=${OPENFLARE_BACKUP_ALLOW_PLAINTEXT:-0}
  case $allow_plaintext in
    0|1) ;;
    *) die_input 'E_ENV_RENDER' "OPENFLARE_BACKUP_ALLOW_PLAINTEXT must be 1 or 0, got $allow_plaintext" ;;
  esac
  content+="OPENFLARE_BACKUP_ALLOW_PLAINTEXT=$allow_plaintext"$'\n'
  # Local backup execution wedge bounds are hard deployment safety limits.
  # Persist them like the rest of operator intent so installer/updater
  # rewrites never silently return a tuned installation to the defaults.
  local pg_dump_timeout_ms=${OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS:-3600000}
  local archive_timeout_ms=${OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS:-21600000}
  if [[ ! $pg_dump_timeout_ms =~ ^[0-9]{1,9}$ ]] || \
    ((10#$pg_dump_timeout_ms < 1000 || 10#$pg_dump_timeout_ms > 86400000)); then
    die_input 'E_ENV_RENDER' "OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS must be 1000..86400000, got $pg_dump_timeout_ms"
  fi
  if [[ ! $archive_timeout_ms =~ ^[0-9]{1,9}$ ]] || \
    ((10#$archive_timeout_ms < 1000 || 10#$archive_timeout_ms > 86400000)); then
    die_input 'E_ENV_RENDER' "OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS must be 1000..86400000, got $archive_timeout_ms"
  fi
  local pg_connect_timeout_ms=${OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS:-30000}
  local pg_lock_timeout_ms=${OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS:-300000}
  if [[ ! $pg_connect_timeout_ms =~ ^[0-9]{1,9}$ ]] || \
    ((10#$pg_connect_timeout_ms < 1000 || 10#$pg_connect_timeout_ms > 600000)); then
    die_input 'E_ENV_RENDER' "OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS must be 1000..600000, got $pg_connect_timeout_ms"
  fi
  if [[ ! $pg_lock_timeout_ms =~ ^[0-9]{1,9}$ ]] || \
    ((10#$pg_lock_timeout_ms < 1000 || 10#$pg_lock_timeout_ms > 86400000)); then
    die_input 'E_ENV_RENDER' "OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS must be 1000..86400000, got $pg_lock_timeout_ms"
  fi
  local job_timeout_ms=${OPENFLARE_BACKUP_JOB_TIMEOUT_MS:-28800000}
  if [[ ! $job_timeout_ms =~ ^[0-9]{1,9}$ ]] || \
    ((10#$job_timeout_ms < 60000 || 10#$job_timeout_ms > 604800000)); then
    die_input 'E_ENV_RENDER' "OPENFLARE_BACKUP_JOB_TIMEOUT_MS must be 60000..604800000, got $job_timeout_ms"
  fi
  content+="OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS=$((10#$pg_dump_timeout_ms))"$'\n'
  content+="OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS=$((10#$archive_timeout_ms))"$'\n'
  content+="OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS=$((10#$pg_connect_timeout_ms))"$'\n'
  content+="OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS=$((10#$pg_lock_timeout_ms))"$'\n'
  content+="OPENFLARE_BACKUP_JOB_TIMEOUT_MS=$((10#$job_timeout_ms))"$'\n'
  # Sigstore verification policy is durable operator intent: an installation
  # created with the unsigned-evidence hatch or air-gap verifier overrides
  # must keep exactly that policy across in-panel updates, because the
  # updater container reads these keys from the rendered env through compose.
  # Absent keys mean verification enabled with the embedded pin - the stock
  # default - so they are only written when explicitly non-default. The
  # overrides are single-quoted because this file is also sourced by bash in
  # disaster-recovery flows: quoting keeps a validated path or URL inert data
  # even if a future validator widens the accepted grammar. Compose,
  # dotenv_get and the updater's env reader all strip the quotes.
  if [[ ${OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS:-0} == 1 ]]; then
    content+='OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1'$'\n'
  fi
  if [[ -n ${OPENFLARE_SIGSTORE_TRUSTED_ROOT:-} ]]; then
    content+="OPENFLARE_SIGSTORE_TRUSTED_ROOT='$OPENFLARE_SIGSTORE_TRUSTED_ROOT'"$'\n'
  fi
  if [[ -n ${OPENFLARE_COSIGN_BIN:-} ]]; then
    content+="OPENFLARE_COSIGN_BIN='$OPENFLARE_COSIGN_BIN'"$'\n'
  fi
  if [[ -n ${OPENFLARE_COSIGN_URL:-} ]]; then
    content+="OPENFLARE_COSIGN_URL='$OPENFLARE_COSIGN_URL'"$'\n'
  fi
  if [[ -n ${OPENFLARE_COSIGN_SHA256:-} ]]; then
    content+="OPENFLARE_COSIGN_SHA256=$OPENFLARE_COSIGN_SHA256"$'\n'
  fi
  content+="COMPOSE_PROFILES=$profiles"$'\n'
  content+='CF_ZONE_API_TOKEN_FILE=/run/secrets/cloudflare_zone_api_token'$'\n'
  content+='CF_DNS_API_TOKEN_FILE=/run/secrets/cloudflare_dns_api_token'$'\n'

  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY == 1 ]]; then
    content+="OPENFLARE_GITHUB_WEBHOOK_HOST=$OPENFLARE_GITHUB_WEBHOOK_HOST"$'\n'
    content+="PLANE_GITHUB_WEBHOOK_URL=https://$OPENFLARE_GITHUB_WEBHOOK_HOST/api/integrations/github/webhook"$'\n'
    # The App can be created from the console, so these are written only when
    # the operator supplied the legacy installer tuple. Compose resolves these
    # host paths when attaching file-backed secrets; they deliberately differ
    # from the container paths below so secret bytes stay outside the checkout.
    if [[ -n ${OPENFLARE_GITHUB_APP_ID:-} ]]; then
      content+="OPENFLARE_GITHUB_APP_ID=$OPENFLARE_GITHUB_APP_ID"$'\n'
      content+="OPENFLARE_GITHUB_APP_PRIVATE_KEY_SOURCE=$OPENFLARE_CONFIG_ROOT/secrets/github_app_private_key"$'\n'
      content+="OPENFLARE_GITHUB_WEBHOOK_SECRET_SOURCE=$OPENFLARE_CONFIG_ROOT/secrets/github_webhook_secret"$'\n'
      content+='GITHUB_APP_PRIVATE_KEY_FILE=/run/secrets/github_app_private_key'$'\n'
      content+='GITHUB_WEBHOOK_SECRET_FILE=/run/secrets/github_webhook_secret'$'\n'
    fi
    content+="OPENFLARE_GIT_RUNNER_TOKEN_SOURCE=$OPENFLARE_CONFIG_ROOT/secrets/git_runner_token"$'\n'
    content+="OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE=$OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE"$'\n'
    content+="GIT_RUNNER_WORKSPACE_ROOT=$OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE"$'\n'
    content+="GIT_RUNNER_ID=$OPENFLARE_GIT_RUNNER_ID"$'\n'
    content+="GIT_RUNNER_COMMIT_STATUS=$OPENFLARE_GIT_RUNNER_COMMIT_STATUS"$'\n'
    content+='PLANE_GIT_RUNNER_TOKEN_FILE=/run/secrets/git_runner_token'$'\n'
    content+='GIT_RUNNER_TOKEN_FILE=/run/secrets/git_runner_token'$'\n'
    content+="GIT_BUILDER_EGRESS=$OPENFLARE_GIT_BUILDER_EGRESS"$'\n'
    content+="GIT_BUILDER_CPUS=$OPENFLARE_GIT_BUILDER_CPUS"$'\n'
    content+="GIT_BUILDER_MEMORY=$OPENFLARE_GIT_BUILDER_MEMORY"$'\n'
    content+="GIT_BUILDER_PIDS_LIMIT=$OPENFLARE_GIT_BUILDER_PIDS_LIMIT"$'\n'
    content+="GIT_BUILDER_TIMEOUT_MS=$OPENFLARE_GIT_BUILDER_TIMEOUT_MS"$'\n'
    # Optional advanced network-policy settings are operator-managed env keys
    # rather than installer prompts. Carry forward only deliberate non-empty
    # values; blank means the runner defaults.
    for key in GIT_RUNNER_NETWORK_IMAGE GIT_RUNNER_DNS_SERVERS GIT_RUNNER_DENY_CIDRS; do
      value=${!key:-}
      if [[ -n $value ]]; then
        # This file is also sourced by bash in disaster-recovery flows. Keep
        # the operator-managed value inert even when it contains whitespace or
        # shell metacharacters. A single quote cannot be represented safely in
        # that form, and a control character cannot survive as one dotenv line;
        # both are rejected instead of rewritten.
        [[ $value != *"'"* ]] || \
          die_input 'E_ENV_RENDER' "$key must not contain a single quote"
        [[ $value != *[[:cntrl:]]* ]] || \
          die_input 'E_ENV_RENDER' "$key must not contain control characters"
        content+="$key='$value'"$'\n'
      fi
    done
    content+="GIT_RUNNER_VERIFY_PROBE=$OPENFLARE_GIT_VERIFY_PROBE"$'\n'
  fi

  for key in "${INSTALLER_SECRET_KEY_LIST[@]}"; do
    var_name="SECRET_$key"
    value=${!var_name:-}
    # A profile-gated generation that is inactive on a fresh install is not
    # written at all. An existing assignment, including an explicit empty one,
    # is still carried forward.
    if ! installer_secret_key_is_builtin "$key" && installer_secret_key_is_declared "$key" && \
      ! installer_generated_secret_profiles_active "$key" && \
      [[ -z ${INSTALLER_GENERATED_SECRET_PRESENT[$key]:-} ]]; then
      [[ -n $value ]] || continue
    fi
    content+="$key=$value"$'\n'
  done

  printf '%s' "$content"
}

validate_rendered_env_or_die() {
  local content=$1
  local key required_keys line_count duplicates
  required_keys=(
    OPENFLARE_IMAGE_TAG OPENFLARE_REGISTRY OPENFLARE_CONFIG_ROOT OPENFLARE_ENV_FILE
    OPENFLARE_TRAEFIK_STATIC_CONFIG OPENFLARE_TRAEFIK_DYNAMIC_DIR
    OPENFLARE_BASE_DOMAIN OPENFLARE_WORKER_BASE_DOMAIN OPENFLARE_PUBLIC_IPV4
    OPENFLARE_ACME_EMAIL WORKERS_DOMAIN OPENFLARE_CONSOLE_HOST CONSOLE_HOST OF_TLS_EMAIL
    OPENFLARE_TRUST_MODE
    OPENFLARE_SCALE_TO_ZERO OPENFLARE_SCALE_TO_ZERO_IDLE_MS
    OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS
    OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS
    OPENFLARE_BACKUP_JOB_TIMEOUT_MS
    OF_PORT WORKERS_DNS_PORT PLANE_RESERVED_WORKER_LABELS COMPOSE_PROFILES
    OPENFLARE_UPDATER_URL
    PLANE_ADMIN_TOKEN PLANE_SIGNING_SECRET PLANE_SECRETS_KEY CONSOLE_AUTH_PASSWORD
    POSTGRES_PASSWORD REDIS_PASSWORD OPENFLARE_UPDATER_TOKEN
  )
  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY == 1 ]]; then
    required_keys+=(
      OPENFLARE_GITHUB_WEBHOOK_HOST
      PLANE_GITHUB_WEBHOOK_URL
      OPENFLARE_GIT_RUNNER_TOKEN_SOURCE OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE GIT_RUNNER_WORKSPACE_ROOT PLANE_GIT_RUNNER_TOKEN_FILE GIT_RUNNER_TOKEN_FILE
      GIT_RUNNER_ID GIT_RUNNER_COMMIT_STATUS
      GIT_BUILDER_EGRESS GIT_BUILDER_CPUS GIT_BUILDER_MEMORY GIT_BUILDER_PIDS_LIMIT GIT_BUILDER_TIMEOUT_MS
    )
  fi
  if [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]]; then
    required_keys+=(
      OPENFLARE_ENABLE_BUILDS BUILD_RUNNER_RUNTIME
      PLANE_IMAGE_BUILDS PLANE_BUILD_REGISTRY_HOST PLANE_BUILD_REGISTRY_HOSTNAME
      OPENFLARE_BUILD_RUNNER_TOKEN_SOURCE PLANE_BUILD_RUNNER_TOKEN_FILE
      OPENFLARE_BUILD_REGISTRY_CREDENTIAL_SECRET_SOURCE PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE
      OPENFLARE_BUILD_REGISTRY_TLS_CERT_SOURCE OPENFLARE_BUILD_REGISTRY_TLS_KEY_SOURCE
    )
  fi

  for key in "${required_keys[@]}"; do
    if ! grep -Eq "^${key}=.+$" <<<"$content"; then
      die_input 'E_ENV_RENDER' "rendered env is missing a non-empty value for $key"
    fi
  done

  if grep -Eq '\$\{|<cloudflare-ip-range>|\.invalid|REPLACE_ME' <<<"$content"; then
    die_input 'E_ENV_RENDER' 'rendered env contains an unresolved placeholder'
  fi

  duplicates=$(printf '%s\n' "$content" | awk -F= '/^[A-Z0-9_]+=/ {count[$1]++} END {for (key in count) if (count[key] > 1) print key}' | tr '\n' ' ')
  if [[ -n $duplicates ]]; then
    die_input 'E_ENV_RENDER' "rendered env contains duplicate keys: ${duplicates% }"
  fi

  line_count=$(printf '%s\n' "$content" | wc -l | tr -d '[:space:]')
  ((line_count > 20)) || die_input 'E_ENV_RENDER' 'rendered env is unexpectedly short'
}

validate_existing_git_runner_workspace_or_die() {
  local path=$1 owner actual euid
  require_absolute_path_for_write "$path"
  [[ $path != / ]] || die_input 'E_CONFIG_PATH' 'git runner workspace must not be the filesystem root'
  [[ ! -L $path ]] || die_input 'E_CONFIG_PATH' "refusing symlink git runner workspace: $path"
  [[ -d $path ]] || die_input 'E_CONFIG_PATH' "git runner workspace is not a real directory: $path"
  owner=$(directory_owner_uid "$path") || owner=''
  actual=$(directory_mode_octal "$path") || actual=''
  [[ $owner =~ ^[0-9]+$ ]] ||     die_unavailable 'E_CONFIG_PATH' "unable to determine owner for git runner workspace: $path"
  [[ $actual =~ ^[0-7]+$ ]] ||     die_unavailable 'E_CONFIG_PATH' "unable to determine mode for git runner workspace: $path"
  euid=${EUID:-$(id -u)}
  # The runner runs as uid 1000 and enforces a private 0700 root owned by that
  # uid. Legacy installs may still have it root-owned until storage-init hands
  # it over on the next compose up; no-root unit runs keep their own uid.
  if [[ $owner != "$euid" && ! ( $euid == 0 && ( $owner == 0 || $owner == 1000 ) ) ]]; then
    die_input 'E_CONFIG_OWNERSHIP' "git runner workspace must be owned by the runner uid 1000 (or legacy root) when reusing an existing directory (owner uid $owner): $path"
  fi
  [[ $actual == 700 ]] || \
    die_input 'E_CONFIG_MODE' "git runner workspace must be mode 0700 when reusing an existing directory (mode $actual); fix it yourself or choose a dedicated path — the installer never chmods a pre-existing directory: $path"
}

prepare_git_runner_workspace() {
  local path=$OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE parent
  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY != 1 ]]; then
    return 0
  fi
  if [[ -e $path || -L $path ]]; then
    validate_existing_git_runner_workspace_or_die "$path"
    return 0
  fi
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would create git runner workspace $path (mode 0700)"
    return 0
  fi
  require_absolute_path_for_write "$path"
  parent=${path%/*}
  [[ -n $parent ]] || parent=/
  [[ -d $parent ]] || mkdir -p -- "$parent" || \
    die_unavailable 'E_CONFIG_WRITE' "unable to create parent directory for git runner workspace: $parent"
  mkdir -- "$path" || die_unavailable 'E_CONFIG_WRITE' "unable to create git runner workspace: $path"
  chmod 0700 "$path" || die_unavailable 'E_CONFIG_WRITE' "unable to chmod git runner workspace: $path"
  if [ "$(id -u)" = "0" ]; then
    chown 1000:1000 "$path" || \
      die_input 'E_CONFIG_WRITE' "cannot chown git runner workspace to the runner user (uid 1000)"
  fi
}

prepare_config_layout() {
  local static_parent=${OPENFLARE_TRAEFIK_STATIC_CONFIG%/*}
  [[ -n $static_parent ]] || static_parent=/
  # Group 10002 grants the unprivileged updater read/write access to the
  # config root and rendered config, and backup-runner read access to the
  # whole tree; secrets stay non-world-readable. Existing directories may
  # still carry the pre-group modes until storage-init normalizes them.
  ensure_exclusive_dir "$OPENFLARE_CONFIG_ROOT" 0770 'config root' 0700
  chgrp_state_gid "$OPENFLARE_CONFIG_ROOT"
  ensure_exclusive_dir "$OPENFLARE_CONFIG_ROOT/secrets" 0750 'config secrets directory' 0700
  chgrp_state_gid "$OPENFLARE_CONFIG_ROOT/secrets"
  ensure_exclusive_dir "$OPENFLARE_CONFIG_ROOT/config" 0775 'generated config directory' 0755
  chgrp_state_gid "$OPENFLARE_CONFIG_ROOT/config"
  ensure_exclusive_dir "$OPENFLARE_CONFIG_ROOT/acme-ca" 0750 'ACME CA directory' 0700
  chgrp_state_gid "$OPENFLARE_CONFIG_ROOT/acme-ca"
  if [[ $static_parent != "$OPENFLARE_CONFIG_ROOT/config" ]]; then
    ensure_exclusive_dir "$static_parent" 0775 'Traefik static config directory' 0755
    chgrp_state_gid "$static_parent"
  fi
  ensure_exclusive_dir "$OPENFLARE_TRAEFIK_DYNAMIC_DIR" 0775 'Traefik dynamic config directory' 0755
  chgrp_state_gid "$OPENFLARE_TRAEFIK_DYNAMIC_DIR"
  prepare_git_runner_workspace
}

secret_file_must_match_if_present() {
  local path=$1
  local expected=$2
  local current=''
  if [[ ! -e $path ]]; then
    return 0
  fi
  [[ ! -L $path ]] || die_input 'E_CONFIG_PATH' "refusing symlink secret file: $path"
  [[ -f $path && -r $path ]] || die_input 'E_SECRET_FILE' "secret path is not a readable regular file: $path"
  current=$(cat "$path") || die_unavailable 'E_SECRET_FILE' "unable to read existing secret file: $path"
  if [[ $current != "$expected" ]]; then
    die_input 'E_SECRET_ROTATION' "$path already exists and differs; automatic secret rotation is not supported"
  fi
}

preflight_cloudflare_secret_files() {
  secret_file_must_match_if_present \
    "$OPENFLARE_CONFIG_ROOT/secrets/cloudflare_zone_api_token" \
    "$OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN"
  secret_file_must_match_if_present \
    "$OPENFLARE_CONFIG_ROOT/secrets/cloudflare_dns_api_token" \
    "$OPENFLARE_CLOUDFLARE_DNS_API_TOKEN"
}

# The plane's compose secret is the full postgres URL. It is derived — never
# independently generated — from the SAME persisted POSTGRES_PASSWORD that the
# env file carries, so reconfigure/reinstall reproduction is byte-identical
# and the database credential never rotates underneath a live plane. The
# installer-managed secret charset [A-Za-z0-9._~-] is RFC 3986 unreserved, so
# the password embeds into the userinfo segment without percent-encoding.
database_url_secret_content() {
  [[ -n ${SECRET_POSTGRES_PASSWORD:-} ]] || \
    die_input 'E_SECRET' 'POSTGRES_PASSWORD must be collected before rendering the database_url secret'
  printf 'postgresql://of:%s@postgres:5432/of_plane' "$SECRET_POSTGRES_PASSWORD"
}

preflight_database_url_secret_file() {
  secret_file_must_match_if_present \
    "$OPENFLARE_CONFIG_ROOT/secrets/database_url" \
    "$(database_url_secret_content)"
}

write_database_url_secret_file() {
  preflight_database_url_secret_file
  write_secret_atomically \
    "$OPENFLARE_CONFIG_ROOT/secrets/database_url" \
    "$(database_url_secret_content)" 0640
  chown_secret_for_plane "$OPENFLARE_CONFIG_ROOT/secrets/database_url"
}

# backup-runner's pg_dump credential is the same persisted POSTGRES_PASSWORD,
# materialized as its own 0640 file (state group only, so the unprivileged
# backup-runner can read it) so the password never enters the service
# environment or `docker inspect`. Like database_url it is derived, never
# independently generated, and must match on reconfigure.
postgres_password_secret_content() {
  [[ -n ${SECRET_POSTGRES_PASSWORD:-} ]] || \
    die_input 'E_SECRET' 'POSTGRES_PASSWORD must be collected before rendering the postgres_password secret'
  printf '%s' "$SECRET_POSTGRES_PASSWORD"
}

preflight_postgres_password_secret_file() {
  secret_file_must_match_if_present \
    "$OPENFLARE_CONFIG_ROOT/secrets/postgres_password" \
    "$(postgres_password_secret_content)"
}

write_postgres_password_secret_file() {
  preflight_postgres_password_secret_file
  write_secret_atomically \
    "$OPENFLARE_CONFIG_ROOT/secrets/postgres_password" \
    "$(postgres_password_secret_content)" 0640
  chown_secret_for_plane "$OPENFLARE_CONFIG_ROOT/secrets/postgres_password"
}

# The plane container runs as the node user (uid 1000) and compose
# bind-mounts file secrets with host ownership intact — uid/gid/mode grants
# in the secrets long syntax are silently ignored outside swarm. Ownership
# must therefore be handed to uid 1000 or the plane cannot read its own
# credentials on Linux (macOS Docker Desktop masks this); group 10002 lets
# the unprivileged backup-runner archive the same files. Only root may
# chown; non-root dev/test runs already own the file as their own uid.
# Dry-run never touches ownership: the file may not even exist yet.
chown_secret_for_plane() {
  local path=$1
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    return 0
  fi
  if [ "$(id -u)" = "0" ]; then
    chown "1000:$OPENFLARE_STATE_GID" "$path" || \
      die_input 'E_SECRET' "cannot chown $(basename "$path") to the plane container user (uid 1000) and state group"
  fi
}

write_cloudflare_secret_files() {
  local zone_file="$OPENFLARE_CONFIG_ROOT/secrets/cloudflare_zone_api_token"
  local dns_file="$OPENFLARE_CONFIG_ROOT/secrets/cloudflare_dns_api_token"

  secret_file_must_match_if_present "$zone_file" "$OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN"
  secret_file_must_match_if_present "$dns_file" "$OPENFLARE_CLOUDFLARE_DNS_API_TOKEN"
  write_secret_atomically "$zone_file" "$OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN" 0640
  write_secret_atomically "$dns_file" "$OPENFLARE_CLOUDFLARE_DNS_API_TOKEN" 0640
}

validate_git_runner_token_material_or_die() {
  local value=$1
  ((${#value} >= 32)) || \
    die_input 'E_GITDEPLOY_INPUT' 'git runner token must be at least 32 characters'
  [[ $value != *[[:space:]]* ]] || \
    die_input 'E_GITDEPLOY_INPUT' 'git runner token must be a single printable token without whitespace'
  [[ $value =~ ^[!-~]+$ ]] || \
    die_input 'E_GITDEPLOY_INPUT' 'git runner token must contain printable ASCII only'
}

collect_git_runner_token() {
  local path="$OPENFLARE_CONFIG_ROOT/secrets/git_runner_token"
  INSTALLER_GIT_RUNNER_TOKEN=''
  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY != 1 ]]; then
    return 0
  fi
  if [[ -e $path || -L $path ]]; then
    [[ ! -L $path ]] || die_input 'E_CONFIG_PATH' "refusing symlink secret file: $path"
    [[ -f $path && -r $path ]] || die_input 'E_SECRET_FILE' "secret path is not a readable regular file: $path"
    INSTALLER_GIT_RUNNER_TOKEN=$(cat "$path") || \
      die_unavailable 'E_SECRET_FILE' "unable to read existing secret file: $path"
  else
    INSTALLER_GIT_RUNNER_TOKEN=$(random_hex 32)
    log_verbose 'generated missing secret: git runner token file'
  fi
  validate_git_runner_token_material_or_die "$INSTALLER_GIT_RUNNER_TOKEN"
  register_secret_value "$INSTALLER_GIT_RUNNER_TOKEN"
}

preflight_git_runner_token_file() {
  local path="$OPENFLARE_CONFIG_ROOT/secrets/git_runner_token"
  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY != 1 ]]; then
    return 0
  fi
  if [[ -e $path || -L $path ]]; then
    [[ ! -L $path ]] || die_input 'E_CONFIG_PATH' "refusing symlink secret file: $path"
    [[ -f $path && -r $path ]] || die_input 'E_SECRET_FILE' "secret path is not a readable regular file: $path"
    local current
    current=$(cat "$path") || die_unavailable 'E_SECRET_FILE' "unable to read existing secret file: $path"
    if [[ $current != "$INSTALLER_GIT_RUNNER_TOKEN" ]]; then
      die_input 'E_SECRET_ROTATION' "$path already exists and differs; automatic secret rotation is not supported"
    fi
  fi
}

write_git_runner_token_file() {
  local path="$OPENFLARE_CONFIG_ROOT/secrets/git_runner_token"
  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY != 1 ]]; then
    return 0
  fi
  preflight_git_runner_token_file
  write_secret_atomically "$path" "$INSTALLER_GIT_RUNNER_TOKEN" 0640
  # The plane verifies runner calls against this file and runs as uid 1000;
  # the runner reads it through the shared state group.
  chown_secret_for_plane "$path"
}

# Builds use two independent secret values. The runner token authenticates
# build-runner control calls, while the registry credential secret is the
# shared HMAC key the plane and the registry auth shim use to sign and verify
# short-lived registry credentials. They are deployment secrets, not operator
# input, so the installer generates them and treats existing files exactly
# like the git-runner token: never rotate silently, never overwrite different
# material, and refuse obviously weak or conflicting values before start.
validate_build_secret_material_or_die() {
  local label=$1 value=$2

  if [[ $value =~ [[:space:]] ]]; then
    die_input 'E_BUILDS_INPUT' "$label must not contain whitespace"
  fi
  if [[ ${#value} -lt 32 ]]; then
    die_input 'E_BUILDS_INPUT' "$label must be at least 32 characters"
  fi
  if [[ ! $value =~ ^[!-~]+$ ]]; then
    die_input 'E_BUILDS_INPUT' "$label must contain printable ASCII only"
  fi
}

collect_builds_secrets() {
  local token_path credential_path existing

  [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]] || return 0

  token_path="$OPENFLARE_CONFIG_ROOT/secrets/build_runner_token"
  credential_path="$OPENFLARE_CONFIG_ROOT/secrets/build_registry_credential_secret"
  SECRET_BUILD_RUNNER_TOKEN=''
  SECRET_BUILD_REGISTRY_CREDENTIAL_SECRET=''

  existing=''
  if [[ -e $token_path || -L $token_path ]]; then
    [[ ! -L $token_path ]] || die_input 'E_CONFIG_PATH' "refusing symlink secret file: $token_path"
    [[ -f $token_path && -r $token_path ]] || \
      die_input 'E_SECRET_FILE' "secret path is not a readable regular file: $token_path"
    existing=$(cat "$token_path") || \
      die_unavailable 'E_SECRET_FILE' "unable to read existing secret file: $token_path"
  fi
  if [[ -n $existing ]]; then
    validate_build_secret_material_or_die 'the existing build runner token file' "$existing"
  else
    existing=$(random_hex 32)
    log_verbose 'generated missing secret: build runner token file'
  fi
  SECRET_BUILD_RUNNER_TOKEN=$existing
  register_secret_value "$SECRET_BUILD_RUNNER_TOKEN"

  existing=''
  if [[ -e $credential_path || -L $credential_path ]]; then
    [[ ! -L $credential_path ]] || die_input 'E_CONFIG_PATH' "refusing symlink secret file: $credential_path"
    [[ -f $credential_path && -r $credential_path ]] || \
      die_input 'E_SECRET_FILE' "secret path is not a readable regular file: $credential_path"
    existing=$(cat "$credential_path") || \
      die_unavailable 'E_SECRET_FILE' "unable to read existing secret file: $credential_path"
  fi
  if [[ -n $existing ]]; then
    validate_build_secret_material_or_die 'the existing build registry credential secret file' "$existing"
  else
    existing=$(random_hex 32)
    log_verbose 'generated missing secret: build registry credential secret file'
  fi
  SECRET_BUILD_REGISTRY_CREDENTIAL_SECRET=$existing
  register_secret_value "$SECRET_BUILD_REGISTRY_CREDENTIAL_SECRET"

  if [[ $SECRET_BUILD_RUNNER_TOKEN == "$SECRET_BUILD_REGISTRY_CREDENTIAL_SECRET" ]]; then
    die_input 'E_BUILDS_INPUT' 'the build runner token and registry credential secret must be distinct'
  fi
  if [[ -n ${SECRET_PLANE_ADMIN_TOKEN:-} && $SECRET_BUILD_RUNNER_TOKEN == "$SECRET_PLANE_ADMIN_TOKEN" ]]; then
    die_input 'E_BUILDS_INPUT' 'the build runner token must be distinct from the plane admin token'
  fi
  if [[ -n ${INSTALLER_GIT_RUNNER_TOKEN:-} && $SECRET_BUILD_RUNNER_TOKEN == "$INSTALLER_GIT_RUNNER_TOKEN" ]]; then
    die_input 'E_BUILDS_INPUT' 'the build runner token must be distinct from the git runner token'
  fi
  if [[ -n ${SECRET_PLANE_BACKUP_TOKEN:-} && $SECRET_BUILD_RUNNER_TOKEN == "$SECRET_PLANE_BACKUP_TOKEN" ]]; then
    die_input 'E_BUILDS_INPUT' 'the build runner token must be distinct from the plane backup token'
  fi
}

preflight_build_secret_file() {
  local label=$1 path=$2

  if [[ -L $path ]]; then
    die_input 'E_BUILDS_INPUT' "$label path is a symlink; refusing to write through it"
  fi
  if [[ -e $path && ! -f $path ]]; then
    die_input 'E_BUILDS_INPUT' "$label path exists but is not a regular file"
  fi
  if [[ -f $path && ! -r $path ]]; then
    die_input 'E_BUILDS_INPUT' "$label exists but is not readable"
  fi
  if [[ -f $path && ! -w $path ]]; then
    die_input 'E_BUILDS_INPUT' "$label exists but is not writable"
  fi
}

preflight_builds_secret_files_or_die() {
  [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]] || return 0

  preflight_build_secret_file 'build runner token' "$OPENFLARE_CONFIG_ROOT/secrets/build_runner_token"
  preflight_build_secret_file 'build registry credential secret' "$OPENFLARE_CONFIG_ROOT/secrets/build_registry_credential_secret"
}

write_build_secret_file_or_die() {
  local label=$1 path=$2 value=$3

  secret_file_must_match_if_present "$path" "$value" "$label"
  write_secret_atomically "$path" "$value" 0640
  # The plane reads the token mount as uid 1000; the auth shim and runner read
  # through the shared state group. Keep the same ownership shape as the
  # git-runner token so Linux hosts do not depend on Docker Desktop semantics.
  chown_secret_for_plane "$path"
}

write_builds_secret_files() {
  [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]] || return 0

  write_build_secret_file_or_die 'build runner token' "$OPENFLARE_CONFIG_ROOT/secrets/build_runner_token" "$SECRET_BUILD_RUNNER_TOKEN"
  write_build_secret_file_or_die 'build registry credential secret' "$OPENFLARE_CONFIG_ROOT/secrets/build_registry_credential_secret" "$SECRET_BUILD_REGISTRY_CREDENTIAL_SECRET"
}

# The auth shim cannot start until TLS material exists. Fresh installs create
# empty placeholders with stable ownership; tls-materializer then exports the
# ACME certificate into them in place. Existing non-empty operator files are
# configuration and are only validated here.
preflight_build_registry_tls_file_or_die() {
  local label=$1 path=$2

  if [[ -L $path ]]; then
    die_input 'E_BUILDS_INPUT' "$label path is a symlink; refusing to write through it"
  fi
  if [[ -e $path && ! -f $path ]]; then
    die_input 'E_BUILDS_INPUT' "$label path exists but is not a regular file"
  fi
  if [[ -f $path && ! -r $path ]]; then
    die_input 'E_BUILDS_INPUT' "$label exists but is not readable"
  fi
  if [[ -f $path && ! -w $path ]]; then
    die_input 'E_BUILDS_INPUT' "$label exists but is not writable"
  fi
}

preflight_build_registry_tls_files_or_die() {
  [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]] || return 0

  preflight_build_registry_tls_file_or_die 'build registry TLS certificate' "$OPENFLARE_CONFIG_ROOT/secrets/build_registry_tls_cert"
  preflight_build_registry_tls_file_or_die 'build registry TLS key' "$OPENFLARE_CONFIG_ROOT/secrets/build_registry_tls_key"
}

write_build_registry_tls_file_placeholders() {
  local path
  [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]] || return 0

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    installer_log 'dry-run: would create empty build registry TLS placeholders when absent'
    return 0
  fi

  for path in "$OPENFLARE_CONFIG_ROOT/secrets/build_registry_tls_cert" "$OPENFLARE_CONFIG_ROOT/secrets/build_registry_tls_key"; do
    if [[ -e $path ]]; then
      continue
    fi
    : >"$path" || die_input 'E_BUILDS_INPUT' "cannot create empty TLS placeholder $(basename "$path")"
    chmod 0640 "$path" 2>/dev/null || true
    chgrp_state_gid "$path" 2>/dev/null || true
    chown_secret_for_plane "$path"
  done
}

github_secret_copy_must_match_if_present() {
  local source=$1
  local target=$2
  local label=$3
  local source_sample target_sample cmp_rc=0
  local source_bytes target_bytes source_sample_bytes target_sample_bytes

  validate_github_secret_file_or_die "$label input" "$source"

  if [[ ! -e $target && ! -L $target ]]; then
    return 0
  fi
  [[ ! -L $target ]] || die_input 'E_CONFIG_PATH' "refusing symlink secret file: $target"
  [[ -f $target && -r $target ]] || die_input 'E_SECRET_FILE' "secret path is not a readable regular file: $target"

  # Bound the comparison as well as the copy. `cmp -n` is a GNU extension
  # (missing from BusyBox), so compare at most limit+1 bytes materialized with
  # portable dd in the installer-private scratch directory instead. The extra
  # byte is the oversize witness for a file replaced after validation.
  source_bytes=$(installer_file_size_bytes "$source") || \
    die_unavailable 'E_SECRET_FILE' "unable to size secret input file: $source"
  if ((source_bytes > INSTALLER_GITHUB_SECRET_FILE_MAX_BYTES)); then
    die_input 'E_GITDEPLOY_INPUT' "$label input exceeds the 1 MiB installer limit: $source"
  fi
  target_bytes=$(installer_file_size_bytes "$target") || \
    die_unavailable 'E_SECRET_FILE' "unable to size secret file: $target"
  if ((source_bytes != target_bytes)); then
    die_input 'E_SECRET_ROTATION' "$target already exists and differs; automatic secret rotation is not supported"
  fi

  source_sample=$(mktemp "$INSTALLER_TMPDIR/github-secret-source.XXXXXX") || \
    die_unavailable 'E_SECRET_FILE' 'unable to create bounded secret comparison sample'
  target_sample=$(mktemp "$INSTALLER_TMPDIR/github-secret-target.XXXXXX") || {
    rm -f -- "$source_sample" 2>/dev/null || true
    die_unavailable 'E_SECRET_FILE' 'unable to create bounded secret comparison sample'
  }
  if ! dd if="$source" of="$source_sample" \
       bs=$((INSTALLER_GITHUB_SECRET_FILE_MAX_BYTES + 1)) count=1 2>/dev/null || \
     ! dd if="$target" of="$target_sample" \
       bs=$((INSTALLER_GITHUB_SECRET_FILE_MAX_BYTES + 1)) count=1 2>/dev/null; then
    rm -f -- "$source_sample" "$target_sample" 2>/dev/null || true
    die_unavailable 'E_SECRET_FILE' 'unable to read bounded secret comparison samples'
  fi
  source_sample_bytes=$(installer_file_size_bytes "$source_sample") || source_sample_bytes=-1
  target_sample_bytes=$(installer_file_size_bytes "$target_sample") || target_sample_bytes=-1
  if ((source_sample_bytes != source_bytes || target_sample_bytes != source_bytes)); then
    rm -f -- "$source_sample" "$target_sample" 2>/dev/null || true
    die_unavailable 'E_SECRET_FILE' 'unable to read complete bounded secret comparison samples'
  fi
  cmp -s "$source_sample" "$target_sample" || cmp_rc=$?
  rm -f -- "$source_sample" "$target_sample" 2>/dev/null || true
  if ((cmp_rc > 1)); then
    die_unavailable 'E_SECRET_FILE' 'unable to compare bounded secret comparison samples'
  fi
  if ((cmp_rc != 0)); then
    die_input 'E_SECRET_ROTATION' "$target already exists and differs; automatic secret rotation is not supported"
  fi
}

preflight_github_secret_files() {
  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY != 1 ]]; then
    return 0
  fi
  if [[ -n ${OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH:-} ]]; then
    github_secret_copy_must_match_if_present \
      "$OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH" \
      "$OPENFLARE_CONFIG_ROOT/secrets/github_app_private_key" \
      'GitHub App private key'
  fi
  if [[ -n ${OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH:-} ]]; then
    github_secret_copy_must_match_if_present \
      "$OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH" \
      "$OPENFLARE_CONFIG_ROOT/secrets/github_webhook_secret" \
      'GitHub webhook secret'
  fi
}

write_github_secret_files() {
  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY != 1 ]]; then
    return 0
  fi
  preflight_github_secret_files
  if [[ -n ${OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH:-} ]]; then
    atomic_copy_file_bounded \
      "$OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH" \
      "$OPENFLARE_CONFIG_ROOT/secrets/github_app_private_key" \
      0640 \
      "$INSTALLER_GITHUB_SECRET_FILE_MAX_BYTES"
    chgrp_state_gid "$OPENFLARE_CONFIG_ROOT/secrets/github_app_private_key"
    # The plane (uid 1000) imports this key into its sealed App store at boot;
    # a root-owned copy is unreadable there.
    chown_secret_for_plane "$OPENFLARE_CONFIG_ROOT/secrets/github_app_private_key"
  fi
  if [[ -n ${OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH:-} ]]; then
    atomic_copy_file_bounded \
      "$OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH" \
      "$OPENFLARE_CONFIG_ROOT/secrets/github_webhook_secret" \
      0640 \
      "$INSTALLER_GITHUB_SECRET_FILE_MAX_BYTES"
    chgrp_state_gid "$OPENFLARE_CONFIG_ROOT/secrets/github_webhook_secret"
    # The plane validates webhook signatures against this copy and runs as
    # uid 1000.
    chown_secret_for_plane "$OPENFLARE_CONFIG_ROOT/secrets/github_webhook_secret"
  fi
}

# Copy installer-staged ACME CA PEMs into the config root atomically with
# restrictive permissions. The staged copies were created immediately after
# validation, so mutable operator input paths cannot affect the bytes published
# here. The Traefik container bind-mounts this directory at /acme-ca read-only,
# and the rendered static configuration references only these stable container
# paths. Copies are re-validated so the exact bytes the container will read must
# parse as a PEM certificate bundle. Files beyond the current input set are
# installer-managed leftovers from earlier runs and are removed; files outside
# the ca-<index>.pem naming contract are never touched.
write_acme_ca_certificate_files() {
  local dir="$OPENFLARE_CONFIG_ROOT/acme-ca"
  local index=0 host_path target existing base existing_index

  for host_path in "${INSTALLER_ACME_CA_HOST_CERTIFICATES[@]}"; do
    target="$dir/ca-$index.pem"
    atomic_copy_file_bounded "$host_path" "$target" 0640 "$INSTALLER_ACME_CA_PEM_MAX_BYTES"
    chgrp_state_gid "$target"
    if [[ ${INSTALLER_DRY_RUN:-0} != 1 ]]; then
      validate_acme_ca_pem_file_or_die 'copied ACME CA certificate' "$target"
    fi
    index=$((index + 1))
  done

  [[ -d $dir ]] || return 0
  for existing in "$dir"/ca-*.pem; do
    [[ -e $existing ]] || continue
    base=${existing##*/}
    [[ $base =~ ^ca-([0-9]+)\.pem$ ]] || continue
    existing_index=${BASH_REMATCH[1]}
    if ((10#$existing_index >= ${#INSTALLER_ACME_CA_HOST_CERTIFICATES[@]})); then
      if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
        log_info "dry-run: would remove stale ACME CA certificate copy $existing"
      else
        rm -f -- "$existing" || \
          die_unavailable 'E_CONFIG_WRITE' "unable to remove stale ACME CA certificate copy: $existing"
      fi
    fi
  done
}

# Bound the systemd journal so an unbounded journal cannot fill the host root
# disk (issue #2461). Fresh installs and reconfigures write the drop-in here;
# upgrades write the same file through the root storage-init one-shot.
JOURNALD_DROPIN_NAME='60-openflare.conf'
JOURNALD_SYSTEM_MAX_USE='1G'

journald_dropin_path() {
  printf '%s' "${INSTALLER_JOURNALD_DROPIN_PATH:-/etc/systemd/journald.conf.d/$JOURNALD_DROPIN_NAME}"
}

journald_dropin_content() {
  printf '[Journal]\nSystemMaxUse=%s\n' "$JOURNALD_SYSTEM_MAX_USE"
}

write_journald_cap_or_die() {
  local path dir content existing=''
  path=$(journald_dropin_path)
  require_absolute_path_for_write "$path"
  [[ $path == /*/* ]] || \
    die_input 'E_CONFIG_PATH' "journald drop-in path must be inside a dedicated directory: $path"
  if [[ -z ${INSTALLER_JOURNALD_DROPIN_PATH:-} && ${EUID:-$(id -u)} != 0 ]]; then
    log_verbose 'skipping host journald cap: installer is not running as root'
    return 0
  fi
  content=$(journald_dropin_content)
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would write journald cap $path (SystemMaxUse=$JOURNALD_SYSTEM_MAX_USE)"
    return 0
  fi
  dir=${path%/*}
  [[ ! -L $dir ]] || die_input 'E_CONFIG_PATH' "refusing symlink journald drop-in directory: $dir"
  if [[ -e $dir && ! -d $dir ]]; then
    die_input 'E_CONFIG_PATH' "journald drop-in directory is not a directory: $dir"
  fi
  if [[ ! -d $dir ]]; then
    ensure_dir "$dir" 0755
  fi
  if [[ -e $path || -L $path ]]; then
    [[ ! -L $path && -f $path && -r $path ]] || \
      die_input 'E_CONFIG_PATH' "journald drop-in path is not a readable regular file: $path"
    existing=$(cat "$path" 2>/dev/null || true)
  fi
  if [[ $existing != "$content" ]]; then
    atomic_write_text "$path" 0644 "$content"$'\n'
    # journald reads drop-ins only when it starts, so trim the existing journal
    # to the same cap now instead of waiting for its next restart.
    if [[ -z ${INSTALLER_JOURNALD_DROPIN_PATH:-} ]] && command -v journalctl >/dev/null 2>&1; then
      journalctl --vacuum-size="$JOURNALD_SYSTEM_MAX_USE" >/dev/null 2>&1 || \
        log_verbose 'journalctl --vacuum-size failed; the cap applies when journald restarts'
    fi
  fi
}

write_env_configuration() {
  local content
  collect_or_generate_secrets
  collect_git_runner_token
  collect_builds_secrets
  content=$(render_env_content)
  validate_rendered_env_or_die "$content"
  preflight_cloudflare_secret_files
  preflight_database_url_secret_file
  preflight_postgres_password_secret_file
  preflight_github_secret_files
  preflight_git_runner_token_file
  preflight_builds_secret_files_or_die
  preflight_build_registry_tls_files_or_die

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would write $OPENFLARE_ENV_FILE (mode 0640, group $OPENFLARE_STATE_GID)"
  else
    atomic_write_text "$OPENFLARE_ENV_FILE" 0640 "$content"$'\n'
    chgrp_state_gid "$OPENFLARE_ENV_FILE"
  fi

  write_cloudflare_secret_files
  write_database_url_secret_file
  write_postgres_password_secret_file
  write_github_secret_files
  write_git_runner_token_file
  write_builds_secret_files
  write_build_registry_tls_file_placeholders
  write_acme_ca_certificate_files
}

assert_installer_release_alignment() {
  if [[ ${OPENFLARE_INSTALLER_RELEASE_TAG:-dev} != "$OPENFLARE_VERSION" ]]; then
    integration_gap \
      'installer/compose/image release-version alignment' \
      'M5' \
      "installer release marker is ${OPENFLARE_INSTALLER_RELEASE_TAG:-dev}, target is $OPENFLARE_VERSION"
  fi
}

assert_full_install_integrations() {
  assert_installer_release_alignment
}
