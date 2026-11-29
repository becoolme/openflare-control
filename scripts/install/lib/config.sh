# shellcheck shell=bash
# Configuration-root layout, dotenv rendering, secret preservation, and atomic writes.

if [[ -n ${OPENFLARE_INSTALL_CONFIG_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_CONFIG_SH=1

DOTENV_VALUE=''
INSTALLER_SECRET_KEY_LIST=(
  PLANE_ADMIN_TOKEN
  PLANE_SIGNING_SECRET
  PLANE_SECRETS_KEY
  CONSOLE_AUTH_PASSWORD
  POSTGRES_PASSWORD
  REDIS_PASSWORD
  OPENFLARE_UPDATER_TOKEN
  VRT_CACHE_PURGE_TOKEN
  VRT_R2_ACCESS_KEY
  VRT_R2_SECRET_KEY
  VRT_R2_BINDING_ACCESS_KEY
  VRT_R2_BINDING_SECRET_KEY
)

INSTALLER_ENV_KNOWN_KEY_LIST=(
  OPENFLARE_VERSION OPENFLARE_IMAGE_TAG OPENFLARE_INSTALL_DIR OPENFLARE_CONFIG_ROOT
  OPENFLARE_ENV_FILE OPENFLARE_TRAEFIK_STATIC_CONFIG OPENFLARE_TRAEFIK_DYNAMIC_DIR
  OPENFLARE_BASE_DOMAIN OPENFLARE_WORKER_BASE_DOMAIN OPENFLARE_PUBLIC_IPV4
  OPENFLARE_ACME_EMAIL OPENFLARE_ACME_CA_SERVER OPENFLARE_ACME_CA_CERTIFICATES
  OPENFLARE_ACME_CA_SERVER_NAME TRAEFIK_LOG_LEVEL OPENFLARE_CREATE_DNS_RECORDS
  OPENFLARE_ENABLE_UPDATER OPENFLARE_ENABLE_GIT_DEPLOY
  WORKERS_DOMAIN OPENFLARE_CONSOLE_HOST CONSOLE_HOST OPENFLARE_API_HOST PLANE_API_HOST
  VRT_TLS_EMAIL PLANE_RESERVED_WORKER_LABELS COMPOSE_PROFILES
  CF_ZONE_API_TOKEN_FILE CF_DNS_API_TOKEN_FILE
  OPENFLARE_GITHUB_WEBHOOK_HOST OPENFLARE_GITHUB_APP_ID
  GITHUB_APP_PRIVATE_KEY_FILE GITHUB_WEBHOOK_SECRET_FILE
  OPENFLARE_CLOUDFLARE_EDGE_MODE OPENFLARE_TRAEFIK_TRUSTED_IPS
)

trim_dotenv_whitespace() {
  sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//'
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
      line=$(printf '%s' "$line" | trim_dotenv_whitespace)
      line=${line#export}
      line=$(printf '%s' "$line" | trim_dotenv_whitespace)
    fi
    [[ $line == *=* ]] || continue
    key=${line%%=*}
    value=${line#*=}
    key=$(printf '%s' "$key" | tr -d '[:space:]')
    value=$(printf '%s' "$value" | trim_dotenv_whitespace)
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

reconfigure_load_existing_nonsecrets() {
  if [[ $INSTALLER_RECONFIGURE != 1 || ! -f $OPENFLARE_ENV_FILE ]]; then
    return 0
  fi
  [[ ! -L $OPENFLARE_ENV_FILE ]] || die_input 'E_CONFIG_PATH' "refusing symlink env file: $OPENFLARE_ENV_FILE"
  [[ -r $OPENFLARE_ENV_FILE ]] || die_input 'E_ENV_FILE' "env file is not readable: $OPENFLARE_ENV_FILE"

  INSTALLER_STORED_OPENFLARE_VERSION=''
  if dotenv_get "$OPENFLARE_ENV_FILE" OPENFLARE_VERSION; then
    INSTALLER_STORED_OPENFLARE_VERSION=$DOTENV_VALUE
  elif dotenv_get "$OPENFLARE_ENV_FILE" OPENFLARE_IMAGE_TAG; then
    INSTALLER_STORED_OPENFLARE_VERSION=$DOTENV_VALUE
  fi

  reconfigure_load_env_key OPENFLARE_VERSION OPENFLARE_VERSION
  if [[ -z ${OPENFLARE_VERSION:-} ]]; then
    reconfigure_load_env_key OPENFLARE_VERSION OPENFLARE_IMAGE_TAG
  fi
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
  reconfigure_load_env_key OPENFLARE_ENABLE_GIT_DEPLOY OPENFLARE_ENABLE_GIT_DEPLOY
  reconfigure_load_env_key PLANE_RESERVED_WORKER_LABELS PLANE_RESERVED_WORKER_LABELS
  reconfigure_load_env_key OPENFLARE_GITHUB_WEBHOOK_HOST OPENFLARE_GITHUB_WEBHOOK_HOST
}

legacy_checkout_env_migration_hook() {
  local legacy_env="$OPENFLARE_INSTALL_DIR/.env"
  [[ $legacy_env != "$OPENFLARE_ENV_FILE" ]] || return 0
  [[ -e $legacy_env || -L $legacy_env ]] || return 0
  integration_gap \
    'legacy checkout .env migration and compose-validated reconcile' \
    'M5' \
    "found $legacy_env; refusing to ignore or rewrite legacy installation state"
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
  for key in "${INSTALLER_ENV_KNOWN_KEY_LIST[@]}" "${INSTALLER_SECRET_KEY_LIST[@]}"; do
    [[ $key == "$wanted" ]] && return 0
  done
  return 1
}

validate_existing_env_keys_or_die() {
  local file=$OPENFLARE_ENV_FILE
  local line key seen='|' rc=0

  [[ -f $file ]] || return 0
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    [[ $line =~ ^[[:space:]]*$ ]] && continue
    [[ $line =~ ^[[:space:]]*# ]] && continue
    if [[ $line =~ ^[[:space:]]*export[[:space:]]+ ]]; then
      line=$(printf '%s' "$line" | trim_dotenv_whitespace)
      line=${line#export}
      line=$(printf '%s' "$line" | trim_dotenv_whitespace)
    fi
    [[ $line == *=* ]] || die_input 'E_ENV_FILE' "unsupported dotenv line in $file"
    key=${line%%=*}
    key=$(printf '%s' "$key" | tr -d '[:space:]')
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
    PLANE_ADMIN_TOKEN|PLANE_SIGNING_SECRET|PLANE_SECRETS_KEY|OPENFLARE_UPDATER_TOKEN|VRT_CACHE_PURGE_TOKEN)
      printf '32'
      ;;
    *)
      printf '16'
      ;;
  esac
}

collect_or_generate_secrets() {
  local key var_name value minimum rc
  validate_existing_env_keys_or_die
  for key in "${INSTALLER_SECRET_KEY_LIST[@]}"; do
    var_name="SECRET_$key"
    value=''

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
          ;;
        1)
          ;;
        2)
          die_input 'E_ENV_FILE' "$OPENFLARE_ENV_FILE contains duplicate $key entries"
          ;;
      esac
    fi

    if [[ -z $value ]]; then
      value=$(random_hex 32)
      log_verbose "generated missing secret: $key"
    fi

    minimum=$(secret_minimum_length "$key")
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

  content+='# Managed by openflare-installer. Do not commit.'$'\n'
  content+="OPENFLARE_IMAGE_TAG=$OPENFLARE_VERSION"$'\n'
  content+="OPENFLARE_INSTALL_DIR=$OPENFLARE_INSTALL_DIR"$'\n'
  content+="OPENFLARE_CONFIG_ROOT=$OPENFLARE_CONFIG_ROOT"$'\n'
  content+="OPENFLARE_ENV_FILE=$OPENFLARE_ENV_FILE"$'\n'
  content+="OPENFLARE_TRAEFIK_STATIC_CONFIG=$OPENFLARE_TRAEFIK_STATIC_CONFIG"$'\n'
  content+="OPENFLARE_TRAEFIK_DYNAMIC_DIR=$OPENFLARE_TRAEFIK_DYNAMIC_DIR"$'\n'
  content+="OPENFLARE_BASE_DOMAIN=$OPENFLARE_BASE_DOMAIN"$'\n'
  content+="OPENFLARE_WORKER_BASE_DOMAIN=$OPENFLARE_WORKER_BASE_DOMAIN"$'\n'
  content+="OPENFLARE_PUBLIC_IPV4=$OPENFLARE_PUBLIC_IPV4"$'\n'
  content+="OPENFLARE_ACME_EMAIL=$OPENFLARE_ACME_EMAIL"$'\n'
  content+="OPENFLARE_ACME_CA_SERVER=$OPENFLARE_ACME_CA_SERVER"$'\n'
  if [[ -n ${OPENFLARE_ACME_CA_CERTIFICATES:-} ]]; then
    content+="OPENFLARE_ACME_CA_CERTIFICATES=$OPENFLARE_ACME_CA_CERTIFICATES"$'\n'
  fi
  if [[ -n ${OPENFLARE_ACME_CA_SERVER_NAME:-} ]]; then
    content+="OPENFLARE_ACME_CA_SERVER_NAME=$OPENFLARE_ACME_CA_SERVER_NAME"$'\n'
  fi
  content+="TRAEFIK_LOG_LEVEL=$TRAEFIK_LOG_LEVEL"$'\n'
  content+="OPENFLARE_CREATE_DNS_RECORDS=$OPENFLARE_CREATE_DNS_RECORDS"$'\n'
  content+="OPENFLARE_ENABLE_UPDATER=$OPENFLARE_ENABLE_UPDATER"$'\n'
  content+="OPENFLARE_ENABLE_GIT_DEPLOY=$OPENFLARE_ENABLE_GIT_DEPLOY"$'\n'
  content+="OPENFLARE_CLOUDFLARE_EDGE_MODE=$INSTALLER_CLOUDFLARE_EDGE_MODE"$'\n'
  content+="OPENFLARE_TRAEFIK_TRUSTED_IPS=$trusted_ips"$'\n'
  content+="WORKERS_DOMAIN=$OPENFLARE_WORKER_BASE_DOMAIN"$'\n'
  content+="OPENFLARE_CONSOLE_HOST=$OPENFLARE_CONSOLE_HOST"$'\n'
  content+="CONSOLE_HOST=$OPENFLARE_CONSOLE_HOST"$'\n'
  if [[ -n ${OPENFLARE_API_HOST:-} ]]; then
    content+="OPENFLARE_API_HOST=$OPENFLARE_API_HOST"$'\n'
    content+="PLANE_API_HOST=$OPENFLARE_API_HOST"$'\n'
  fi
  content+="VRT_TLS_EMAIL=$OPENFLARE_ACME_EMAIL"$'\n'
  content+="PLANE_RESERVED_WORKER_LABELS=$PLANE_RESERVED_WORKER_LABELS"$'\n'
  content+="COMPOSE_PROFILES=$profiles"$'\n'
  content+='CF_ZONE_API_TOKEN_FILE=/run/secrets/cloudflare_zone_api_token'$'\n'
  content+='CF_DNS_API_TOKEN_FILE=/run/secrets/cloudflare_dns_api_token'$'\n'

  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY == 1 ]]; then
    content+="OPENFLARE_GITHUB_WEBHOOK_HOST=$OPENFLARE_GITHUB_WEBHOOK_HOST"$'\n'
    content+="OPENFLARE_GITHUB_APP_ID=$OPENFLARE_GITHUB_APP_ID"$'\n'
    content+='GITHUB_APP_PRIVATE_KEY_FILE=/run/secrets/github_app_private_key'$'\n'
    content+='GITHUB_WEBHOOK_SECRET_FILE=/run/secrets/github_webhook_secret'$'\n'
  fi

  for key in "${INSTALLER_SECRET_KEY_LIST[@]}"; do
    var_name="SECRET_$key"
    value=${!var_name}
    content+="$key=$value"$'\n'
  done

  printf '%s' "$content"
}

validate_rendered_env_or_die() {
  local content=$1
  local key required_keys line_count duplicates
  required_keys=(
    OPENFLARE_IMAGE_TAG OPENFLARE_CONFIG_ROOT OPENFLARE_ENV_FILE
    OPENFLARE_TRAEFIK_STATIC_CONFIG OPENFLARE_TRAEFIK_DYNAMIC_DIR
    OPENFLARE_BASE_DOMAIN OPENFLARE_WORKER_BASE_DOMAIN OPENFLARE_PUBLIC_IPV4
    OPENFLARE_ACME_EMAIL WORKERS_DOMAIN OPENFLARE_CONSOLE_HOST CONSOLE_HOST VRT_TLS_EMAIL
    PLANE_RESERVED_WORKER_LABELS COMPOSE_PROFILES
    PLANE_ADMIN_TOKEN PLANE_SIGNING_SECRET PLANE_SECRETS_KEY CONSOLE_AUTH_PASSWORD
    POSTGRES_PASSWORD REDIS_PASSWORD OPENFLARE_UPDATER_TOKEN
  )

  for key in "${required_keys[@]}"; do
    if ! printf '%s\n' "$content" | grep -Eq "^${key}=.+$"; then
      die_input 'E_ENV_RENDER' "rendered env is missing a non-empty value for $key"
    fi
  done

  if printf '%s\n' "$content" | grep -Eq '\$\{|<cloudflare-ip-range>|\.invalid|REPLACE_ME'; then
    die_input 'E_ENV_RENDER' 'rendered env contains an unresolved placeholder'
  fi

  duplicates=$(printf '%s\n' "$content" | awk -F= '/^[A-Z0-9_]+=/ {count[$1]++} END {for (key in count) if (count[key] > 1) print key}' | tr '\n' ' ')
  if [[ -n $duplicates ]]; then
    die_input 'E_ENV_RENDER' "rendered env contains duplicate keys: ${duplicates% }"
  fi

  line_count=$(printf '%s\n' "$content" | wc -l | tr -d '[:space:]')
  ((line_count > 20)) || die_input 'E_ENV_RENDER' 'rendered env is unexpectedly short'
}

prepare_config_layout() {
  local static_parent=${OPENFLARE_TRAEFIK_STATIC_CONFIG%/*}
  [[ -n $static_parent ]] || static_parent=/
  ensure_dir "$OPENFLARE_CONFIG_ROOT" 0700
  ensure_dir "$OPENFLARE_CONFIG_ROOT/secrets" 0700
  ensure_dir "$OPENFLARE_CONFIG_ROOT/config" 0755
  ensure_dir "$static_parent" 0755
  ensure_dir "$OPENFLARE_TRAEFIK_DYNAMIC_DIR" 0755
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

write_cloudflare_secret_files() {
  local zone_file="$OPENFLARE_CONFIG_ROOT/secrets/cloudflare_zone_api_token"
  local dns_file="$OPENFLARE_CONFIG_ROOT/secrets/cloudflare_dns_api_token"

  secret_file_must_match_if_present "$zone_file" "$OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN"
  secret_file_must_match_if_present "$dns_file" "$OPENFLARE_CLOUDFLARE_DNS_API_TOKEN"
  write_secret_atomically "$zone_file" "$OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN"
  write_secret_atomically "$dns_file" "$OPENFLARE_CLOUDFLARE_DNS_API_TOKEN"
}

write_github_secret_files() {
  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY != 1 ]]; then
    return 0
  fi
  atomic_copy_file \
    "$OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH" \
    "$OPENFLARE_CONFIG_ROOT/secrets/github_app_private_key" \
    0600
  atomic_copy_file \
    "$OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH" \
    "$OPENFLARE_CONFIG_ROOT/secrets/github_webhook_secret" \
    0600
}

write_env_configuration() {
  local content
  collect_or_generate_secrets
  content=$(render_env_content)
  validate_rendered_env_or_die "$content"
  preflight_cloudflare_secret_files

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would write $OPENFLARE_ENV_FILE (mode 0600)"
  else
    atomic_write_text "$OPENFLARE_ENV_FILE" 0600 "$content"$'\n'
  fi

  write_cloudflare_secret_files
  write_github_secret_files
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
