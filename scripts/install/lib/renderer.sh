# shellcheck shell=bash
# Pure-Bash line-oriented template renderer and Traefik configuration renderer.

if [[ -n ${OPENFLARE_INSTALL_RENDERER_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_RENDERER_SH=1

TEMPLATE_LINES=()
TEMPLATE_PARSE_STACK=()
TEMPLATE_CLOSE_INDEX=0
TEMPLATE_SCALAR_REGISTRY=''
TEMPLATE_ARRAY_REGISTRY=''
TEMPLATE_DOT_VALUE=''
TEMPLATE_DOT_SET=0
OPENFLARE_TENANT_HOST_EXCLUSIONS=''

template_reset_values() {
  local name count index var_name

  while IFS= read -r name; do
    [[ -n $name ]] && unset "TEMPLATE_SCALAR_$name"
  done <<<"$TEMPLATE_SCALAR_REGISTRY"
  while IFS= read -r name; do
    [[ -n $name ]] || continue
    var_name="TEMPLATE_ARRAY_${name}_COUNT"
    count=${!var_name:-0}
    for ((index = 0; index < count; index++)); do
      unset "TEMPLATE_ARRAY_${name}_${index}"
    done
    unset "$var_name"
  done <<<"$TEMPLATE_ARRAY_REGISTRY"

  TEMPLATE_SCALAR_REGISTRY=''
  TEMPLATE_ARRAY_REGISTRY=''
  TEMPLATE_DOT_VALUE=''
  TEMPLATE_DOT_SET=0
}

template_validate_name_or_die() {
  local name=$1
  [[ $name =~ ^[A-Z0-9_]+$ ]] || die_input 'E_TEMPLATE_RENDER' "invalid template value name: $name"
}

template_scalar_is_set() {
  local name=$1
  local existing
  while IFS= read -r existing; do
    [[ $existing == "$name" ]] && return 0
  done <<<"$TEMPLATE_SCALAR_REGISTRY"
  return 1
}

template_array_is_set() {
  local name=$1
  local existing
  while IFS= read -r existing; do
    [[ $existing == "$name" ]] && return 0
  done <<<"$TEMPLATE_ARRAY_REGISTRY"
  return 1
}

template_set_scalar() {
  local name=$1
  local value=${2-}

  template_validate_name_or_die "$name"
  if template_array_is_set "$name"; then
    die_input 'E_TEMPLATE_RENDER' "template value $name is registered as both array and scalar"
  fi
  printf -v "TEMPLATE_SCALAR_$name" '%s' "$value"
  if ! template_scalar_is_set "$name"; then
    TEMPLATE_SCALAR_REGISTRY+="$name"$'\n'
  fi
}

template_set_array() {
  local name=$1
  shift
  local index=0
  local value

  template_validate_name_or_die "$name"
  if template_scalar_is_set "$name"; then
    die_input 'E_TEMPLATE_RENDER' "template value $name is registered as both scalar and array"
  fi
  printf -v "TEMPLATE_ARRAY_${name}_COUNT" '%s' "$#"
  for value in "$@"; do
    printf -v "TEMPLATE_ARRAY_${name}_${index}" '%s' "$value"
    index=$((index + 1))
  done
  if ! template_array_is_set "$name"; then
    TEMPLATE_ARRAY_REGISTRY+="$name"$'\n'
  fi
}

template_array_count() {
  local name=$1
  local count_var="TEMPLATE_ARRAY_${name}_COUNT"
  printf '%s' "${!count_var:-0}"
}

template_array_item() {
  local name=$1
  local index=$2
  local item_var="TEMPLATE_ARRAY_${name}_${index}"
  printf '%s' "${!item_var-}"
}

template_validate_scalar_or_die() {
  local name=$1
  local value=$2
  local bytes byte

  if ! command_exists od; then
    die_unavailable 'E_TEMPLATE_RENDER' 'od is required to validate template scalars'
  fi
  bytes=$(printf '%s' "$value" | LC_ALL=C od -An -v -tu1 2>/dev/null | tr -s '[:space:]' '\n') || \
    die_input 'E_TEMPLATE_RENDER' "unable to inspect template scalar $name"
  while IFS= read -r byte; do
    [[ -n $byte ]] || continue
    if ((byte < 32 || byte == 127)); then
      die_input 'E_TEMPLATE_RENDER' "template scalar $name contains a control character"
    fi
  done <<<"$bytes"
}

template_escape_scalar_or_die() {
  local name=$1
  local value=$2
  template_validate_scalar_or_die "$name" "$value"
  value=${value//"'"/"''"}
  printf '%s' "$value"
}

template_line_is_open_marker() {
  [[ $1 =~ ^[[:space:]]*#\ @template:(if|each)\ ([A-Z0-9_]+)[[:space:]]*$ ]]
}

template_line_is_close_marker() {
  [[ $1 =~ ^[[:space:]]*#\ @template:end(if|each)\ ([A-Z0-9_]+)[[:space:]]*$ ]]
}

template_line_has_malformed_marker() {
  [[ $1 =~ ^[[:space:]]*#[[:space:]]*@template: ]] && \
    ! template_line_is_open_marker "$1" && \
    ! template_line_is_close_marker "$1"
}

template_validate_structure_or_die() {
  local line_number=0
  local line type name close_type close_name top index
  TEMPLATE_PARSE_STACK=()

  for line in "${TEMPLATE_LINES[@]}"; do
    line_number=$((line_number + 1))
    if template_line_is_open_marker "$line"; then
      type=${BASH_REMATCH[1]}
      name=${BASH_REMATCH[2]}
      TEMPLATE_PARSE_STACK+=("$type $name")
    elif template_line_is_close_marker "$line"; then
      close_type=${BASH_REMATCH[1]}
      close_name=${BASH_REMATCH[2]}
      if ((${#TEMPLATE_PARSE_STACK[@]} == 0)); then
        die_input 'E_TEMPLATE_RENDER' "unexpected template close marker at line $line_number"
      fi
      index=$((${#TEMPLATE_PARSE_STACK[@]} - 1))
      top=${TEMPLATE_PARSE_STACK[$index]}
      unset "TEMPLATE_PARSE_STACK[$index]"
      if [[ $top != "$close_type $close_name" ]]; then
        die_input 'E_TEMPLATE_RENDER' "mismatched template close marker at line $line_number"
      fi
    elif template_line_has_malformed_marker "$line"; then
      die_input 'E_TEMPLATE_RENDER' "malformed template marker at line $line_number"
    fi
  done

  if ((${#TEMPLATE_PARSE_STACK[@]} != 0)); then
    die_input 'E_TEMPLATE_RENDER' "unclosed template block: ${TEMPLATE_PARSE_STACK[$((${#TEMPLATE_PARSE_STACK[@]} - 1))]}"
  fi
}

template_find_close_index_or_die() {
  local start=$1
  local wanted_type=$2
  local wanted_name=$3
  local depth=0
  local index line type name close_type close_name

  for ((index = start; index < ${#TEMPLATE_LINES[@]}; index++)); do
    line=${TEMPLATE_LINES[$index]}
    if template_line_is_open_marker "$line"; then
      depth=$((depth + 1))
    elif template_line_is_close_marker "$line"; then
      close_type=${BASH_REMATCH[1]}
      close_name=${BASH_REMATCH[2]}
      if ((depth == 0)); then
        if [[ $close_type == "$wanted_type" && $close_name == "$wanted_name" ]]; then
          TEMPLATE_CLOSE_INDEX=$index
          return 0
        fi
        die_input 'E_TEMPLATE_RENDER' "mismatched template close marker for $wanted_name"
      fi
      depth=$((depth - 1))
    fi
  done

  die_input 'E_TEMPLATE_RENDER' "unclosed template block: $wanted_name"
}

template_require_marker_value_or_die() {
  local name=$1
  if template_scalar_is_set "$name" && template_array_is_set "$name"; then
    die_input 'E_TEMPLATE_RENDER' "template value $name is ambiguous"
  fi
  if ! template_scalar_is_set "$name" && ! template_array_is_set "$name"; then
    die_input 'E_TEMPLATE_RENDER' "missing template value: $name"
  fi
}

template_value_is_present() {
  local name=$1
  if template_array_is_set "$name"; then
    (($(template_array_count "$name") > 0))
  else
    local scalar_var="TEMPLATE_SCALAR_$name"
    [[ -n ${!scalar_var-} ]]
  fi
}

template_substitute_line_or_die() {
  local line=$1
  local output=''
  local rest=$line
  local prefix inner key value scalar_var

  while [[ $rest == *'{{'* ]]; do
    prefix=${rest%%'{{'*}
    output+=$prefix
    rest=${rest#*'{{'}
    if [[ $rest != *'}}'* ]]; then
      die_input 'E_TEMPLATE_RENDER' 'unclosed template placeholder'
    fi
    inner=${rest%%'}}'*}
    rest=${rest#*'}}'}
    key=$(printf '%s' "$inner" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//') || \
      die_input 'E_TEMPLATE_RENDER' 'unable to parse template placeholder'
    [[ $key =~ ^([.]|[A-Z0-9_]+)$ ]] || \
      die_input 'E_TEMPLATE_RENDER' "invalid template placeholder: $inner"

    if [[ $key == . ]]; then
      [[ $TEMPLATE_DOT_SET == 1 ]] || die_input 'E_TEMPLATE_RENDER' 'missing template value: .'
      value=$TEMPLATE_DOT_VALUE
    else
      if template_array_is_set "$key"; then
        die_input 'E_TEMPLATE_RENDER' "template value $key must be scalar"
      fi
      if ! template_scalar_is_set "$key"; then
        die_input 'E_TEMPLATE_RENDER' "missing template value: $key"
      fi
      scalar_var="TEMPLATE_SCALAR_$key"
      value=${!scalar_var-}
    fi

    template_validate_scalar_or_die "$key" "$value"
    value=${value//"'"/"''"}
    output+=$value
  done

  output+=$rest
  printf '%s\n' "$output"
}

template_render_range_or_die() {
  local start=$1
  local end=$2
  local index=$start
  local line type name close_index item_count item_index
  local saved_dot_set saved_dot_value

  while ((index < end)); do
    line=${TEMPLATE_LINES[$index]}
    if template_line_is_open_marker "$line"; then
      type=${BASH_REMATCH[1]}
      name=${BASH_REMATCH[2]}
      template_require_marker_value_or_die "$name"
      template_find_close_index_or_die $((index + 1)) "$type" "$name"
      close_index=$TEMPLATE_CLOSE_INDEX

      if [[ $type == if ]]; then
        if template_value_is_present "$name"; then
          template_render_range_or_die $((index + 1)) "$close_index"
        fi
      else
        if ! template_array_is_set "$name"; then
          die_input 'E_TEMPLATE_RENDER' "template value $name must be an array"
        fi
        item_count=$(template_array_count "$name")
        saved_dot_set=$TEMPLATE_DOT_SET
        saved_dot_value=$TEMPLATE_DOT_VALUE
        for ((item_index = 0; item_index < item_count; item_index++)); do
          TEMPLATE_DOT_VALUE=$(template_array_item "$name" "$item_index")
          TEMPLATE_DOT_SET=1
          template_render_range_or_die $((index + 1)) "$close_index"
        done
        TEMPLATE_DOT_SET=$saved_dot_set
        TEMPLATE_DOT_VALUE=$saved_dot_value
      fi
      index=$((close_index + 1))
    elif template_line_is_close_marker "$line"; then
      die_input 'E_TEMPLATE_RENDER' "unexpected template close marker at input line $((index + 1))"
    else
      template_substitute_line_or_die "$line"
      index=$((index + 1))
    fi
  done
}

template_render_file_or_die() {
  local source=$1
  local output=$2
  local line

  [[ -f $source && -r $source && ! -L $source ]] || \
    die_input 'E_TEMPLATE_RENDER' "template is not a readable regular file: $source"
  TEMPLATE_LINES=()
  while IFS= read -r line || [[ -n $line ]]; do
    TEMPLATE_LINES+=("$line")
  done <"$source"
  ((${#TEMPLATE_LINES[@]} > 0)) || die_input 'E_TEMPLATE_RENDER' "template is empty: $source"

  template_validate_structure_or_die
  if ! template_render_range_or_die 0 "${#TEMPLATE_LINES[@]}" >"$output"; then
    die_input 'E_TEMPLATE_RENDER' "unable to render template: $source"
  fi

  if grep -Eq '\{\{|\}\}' "$output"; then
    die_input 'E_TEMPLATE_RENDER' "rendered output contains an unresolved placeholder: $source"
  fi
  if grep -Eq '^[[:space:]]*#[[:space:]]*@template:' "$output"; then
    die_input 'E_TEMPLATE_RENDER' "rendered output contains an unresolved template marker: $source"
  fi
  if grep -Eq '<cloudflare-ip-range>|\.invalid|REPLACE_ME' "$output"; then
    die_input 'E_TEMPLATE_RENDER' "rendered output contains a placeholder value: $source"
  fi
  [[ -s $output ]] || die_input 'E_TEMPLATE_RENDER' "rendered output is empty: $source"
}

validate_ipv4_cidr_or_die() {
  local cidr=$1
  local address prefix
  [[ $cidr == */* && $cidr != *//* ]] || die_input 'E_TRAEFIK_INPUT' "invalid trusted proxy CIDR: $cidr"
  address=${cidr%%/*}
  prefix=${cidr#*/}
  ipv4_syntax_valid "$address" || die_input 'E_TRAEFIK_INPUT' "invalid trusted proxy IPv4 CIDR: $cidr"
  [[ $prefix =~ ^[0-9]+$ ]] || die_input 'E_TRAEFIK_INPUT' "invalid trusted proxy IPv4 prefix: $cidr"
  ((10#$prefix >= 1 && 10#$prefix <= 32)) || \
    die_input 'E_TRAEFIK_INPUT' "refusing over-broad trusted proxy IPv4 CIDR: $cidr"
  [[ $cidr != '0.0.0.0/0' ]] || \
    die_input 'E_TRAEFIK_INPUT' 'refusing to trust 0.0.0.0/0 for forwarded headers'
}

validate_ipv6_cidr_or_die() {
  local cidr=$1
  local address prefix lowered group count=0

  [[ $cidr == */* && $cidr != *//* ]] || die_input 'E_TRAEFIK_INPUT' "invalid trusted proxy CIDR: $cidr"
  address=${cidr%%/*}
  prefix=${cidr#*/}
  lowered=$(printf '%s' "$address" | tr '[:upper:]' '[:lower:]')

  [[ $address != *%* && $address =~ ^[0-9A-Fa-f:]+$ ]] || \
    die_input 'E_TRAEFIK_INPUT' "invalid trusted proxy IPv6 address: $cidr"
  [[ $prefix =~ ^[0-9]+$ ]] || die_input 'E_TRAEFIK_INPUT' "invalid trusted proxy IPv6 prefix: $cidr"
  ((10#$prefix >= 1 && 10#$prefix <= 128)) || \
    die_input 'E_TRAEFIK_INPUT' "refusing over-broad trusted proxy IPv6 CIDR: $cidr"
  [[ $lowered/$prefix != '::/0' ]] || \
    die_input 'E_TRAEFIK_INPUT' 'refusing to trust ::/0 for forwarded headers'

  if [[ $address == *'::'* ]]; then
    [[ $address != *':::'* ]] || die_input 'E_TRAEFIK_INPUT' "invalid trusted proxy IPv6 address: $cidr"
    local marked=${address/::/@}
    [[ $marked != *'::'* ]] || die_input 'E_TRAEFIK_INPUT' "invalid trusted proxy IPv6 address: $cidr"
  else
    [[ $address != :* && $address != *: ]] || \
      die_input 'E_TRAEFIK_INPUT' "invalid trusted proxy IPv6 address: $cidr"
  fi

  local word
  local -a groups=()
  # The installer deliberately runs with a restrictive IFS. Use an explicit
  # space-only read rather than depending on the caller's word-splitting IFS.
  IFS=' ' read -r -a groups <<<"${address//:/ }"
  for word in "${groups[@]}"; do
    [[ $word =~ ^[0-9A-Fa-f]{1,4}$ ]] || \
      die_input 'E_TRAEFIK_INPUT' "invalid trusted proxy IPv6 group in $cidr"
    count=$((count + 1))
  done
  if [[ $address == *'::'* ]]; then
    ((count <= 7)) || die_input 'E_TRAEFIK_INPUT' "invalid compressed trusted proxy IPv6 address: $cidr"
  else
    ((count == 8)) || die_input 'E_TRAEFIK_INPUT' "uncompressed trusted proxy IPv6 address must have 8 groups: $cidr"
  fi
}

validate_trusted_proxy_cidr_or_die() {
  local cidr=$1
  case $cidr in
    *:*) validate_ipv6_cidr_or_die "$cidr" ;;
    *) validate_ipv4_cidr_or_die "$cidr" ;;
  esac
}

build_tenant_host_exclusions() {
  local -a exact_hosts=()
  local -a management_hosts=("$OPENFLARE_CONSOLE_HOST")
  local host label existing duplicate suffix=''

  if [[ -n ${OPENFLARE_API_HOST:-} ]]; then
    management_hosts+=("$OPENFLARE_API_HOST")
  fi
  if [[ ${OPENFLARE_ENABLE_GIT_DEPLOY:-0} == 1 && -n ${OPENFLARE_GITHUB_WEBHOOK_HOST:-} ]]; then
    management_hosts+=("$OPENFLARE_GITHUB_WEBHOOK_HOST")
  fi
  if [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 && -n ${PLANE_BUILD_REGISTRY_HOST:-} ]]; then
    management_hosts+=("$PLANE_BUILD_REGISTRY_HOST")
  fi

  for host in "${management_hosts[@]}"; do
    duplicate=0
    for existing in "${exact_hosts[@]}"; do
      [[ $existing == "$host" ]] && duplicate=1 && break
    done
    ((duplicate)) || exact_hosts+=("$host")
  done

  local -a labels=()
  IFS=',' read -r -a labels <<<"$PLANE_RESERVED_WORKER_LABELS"
  for label in "${labels[@]}"; do
    host="$label.$OPENFLARE_WORKER_BASE_DOMAIN"
    duplicate=0
    for existing in "${exact_hosts[@]}"; do
      [[ $existing == "$host" ]] && duplicate=1 && break
    done
    ((duplicate)) || exact_hosts+=("$host")
  done

  for host in "${exact_hosts[@]}"; do
    suffix+=' && !Host(`'
    suffix+=$host
    suffix+='`)'
  done

  OPENFLARE_TENANT_HOST_EXCLUSIONS=$suffix
}

prepare_traefik_template_values_or_die() {
  local cidr certificate

  for cidr in "${INSTALLER_TRAEFIK_TRUSTED_IPS[@]}"; do
    validate_trusted_proxy_cidr_or_die "$cidr"
  done
  # Only installer-managed container paths may be rendered. Operator PEMs are
  # copied into the config root and mounted at /acme-ca; rendering any other
  # path would reference a file the Traefik container cannot see.
  for certificate in "${INSTALLER_ACME_CA_CERTIFICATES[@]}"; do
    validate_absolute_env_path_or_die OPENFLARE_ACME_CA_CERTIFICATES "$certificate"
    [[ $certificate =~ ^/acme-ca/ca-[0-9]+\.pem$ ]] || \
      die_input 'E_ACME_INPUT' "ACME CA certificate container path must be installer-managed under /acme-ca/: $certificate"
  done

  build_tenant_host_exclusions
  [[ -n $OPENFLARE_TENANT_HOST_EXCLUSIONS ]] || \
    die_input 'E_TEMPLATE_RENDER' 'tenant host exclusion suffix is empty'

  template_reset_values
  template_set_scalar OPENFLARE_ACME_EMAIL "$OPENFLARE_ACME_EMAIL"
  template_set_scalar OPENFLARE_ACME_CA_SERVER "$OPENFLARE_ACME_CA_SERVER"
  template_set_array OPENFLARE_ACME_CA_CERTIFICATES "${INSTALLER_ACME_CA_CERTIFICATES[@]}"
  template_set_scalar OPENFLARE_ACME_CA_SERVER_NAME "${OPENFLARE_ACME_CA_SERVER_NAME:-}"
  # Production installs always use Cloudflare DNS-01. The template's exec
  # provider branch is deliberately reserved for hermetic ACME integration
  # tests, which render outside the installer and provide their own helper.
  template_set_scalar OPENFLARE_ACME_DNS_PROVIDER 'cloudflare'
  template_set_scalar OPENFLARE_ACME_DNS_PROPAGATION_DISABLE_CHECKS ''
  template_set_array OPENFLARE_TRAEFIK_TRUSTED_IPS "${INSTALLER_TRAEFIK_TRUSTED_IPS[@]}"
  template_set_scalar TRAEFIK_LOG_LEVEL "$TRAEFIK_LOG_LEVEL"
  template_set_scalar OPENFLARE_CONSOLE_HOST "$OPENFLARE_CONSOLE_HOST"
  template_set_scalar OPENFLARE_API_HOST "${OPENFLARE_API_HOST:-}"
  template_set_scalar OPENFLARE_GITHUB_WEBHOOK_HOST "${OPENFLARE_GITHUB_WEBHOOK_HOST:-}"
  template_set_scalar PLANE_BUILD_REGISTRY_HOST "${PLANE_BUILD_REGISTRY_HOST:-}"
  template_set_scalar OPENFLARE_WORKER_BASE_DOMAIN "$OPENFLARE_WORKER_BASE_DOMAIN"
  template_set_scalar OPENFLARE_TENANT_HOST_EXCLUSIONS "$OPENFLARE_TENANT_HOST_EXCLUSIONS"
}

remove_github_webhook_route_or_die() {
  local output="$OPENFLARE_TRAEFIK_DYNAMIC_DIR/github-webhook.yml"

  if [[ ! -e $output && ! -L $output ]]; then
    return 0
  fi
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would remove disabled GitHub webhook route $output"
    return 0
  fi
  # A symlink is removed as a symlink (never followed); a directory is not a
  # generated file and therefore ambiguous operator state.
  if [[ -d $output && ! -L $output ]]; then
    die_input 'E_TEMPLATE_RENDER' "refusing to remove non-file GitHub webhook route: $output"
  fi
  rm -f -- "$output" || \
    die_unavailable 'E_CONFIG_WRITE' "unable to remove disabled GitHub webhook route: $output"
  log_verbose 'disabled GitHub webhook route removed'
}

validate_github_webhook_render_or_die() {
  local tmp=$1
  local expected_rule_fragment forge_provider

  if grep -Fq '/api/v1' "$tmp"; then
    die_input 'E_TEMPLATE_RENDER' 'GitHub webhook route render exposes the plane management API path'
  fi
  expected_rule_fragment="Host(\`$OPENFLARE_GITHUB_WEBHOOK_HOST\`) && Path(\`/api/integrations/github/webhook\`) && Method(\`POST\`)"
  if ! grep -Fq "$expected_rule_fragment" "$tmp"; then
    die_input 'E_TEMPLATE_RENDER' 'GitHub webhook route render is not limited to the exact POST webhook path'
  fi
  for forge_provider in gitlab gitea; do
    expected_rule_fragment="Host(\`$OPENFLARE_GITHUB_WEBHOOK_HOST\`) && PathRegexp(\`^/api/integrations/$forge_provider/webhook/gc[a-z0-9]{24}\$\`) && Method(\`POST\`)"
    if ! grep -Fq "$expected_rule_fragment" "$tmp"; then
      die_input 'E_TEMPLATE_RENDER' "$forge_provider webhook route render is not limited to the exact POST connection webhook path"
    fi
  done
}

render_github_webhook_configuration_or_die() {
  local template="$OPENFLARE_INSTALL_DIR/deploy/docker/all-in-one/traefik/github-webhook.template.yml"
  local tmp=$1

  if [[ ${OPENFLARE_ENABLE_GIT_DEPLOY:-0} != 1 ]]; then
    return 0
  fi

  if [[ ! -f $template || -L $template ]]; then
    if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
      log_info 'dry-run: skipping GitHub webhook render because the target release template is unavailable'
      return 0
    fi
    die_unavailable 'E_TEMPLATE_RENDER' 'required GitHub webhook Traefik template is missing from the target release checkout'
  fi

  [[ -n ${OPENFLARE_GITHUB_WEBHOOK_HOST:-} ]] || \
    die_input 'E_TEMPLATE_RENDER' 'GitHub webhook route requires an exact host'

  template_render_file_or_die "$template" "$tmp"
  validate_github_webhook_render_or_die "$tmp"
}

publish_github_webhook_configuration_or_die() {
  local tmp=$1
  local output="$OPENFLARE_TRAEFIK_DYNAMIC_DIR/github-webhook.yml"

  if [[ ${OPENFLARE_ENABLE_GIT_DEPLOY:-0} != 1 ]]; then
    remove_github_webhook_route_or_die
    return 0
  fi
  if [[ ! -f $tmp ]]; then
    if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
      log_info 'dry-run: would publish the GitHub webhook route when the target release template is available'
      return 0
    fi
    die_unavailable 'E_TEMPLATE_RENDER' 'internal error: validated GitHub webhook render is missing'
  fi
  atomic_copy_file "$tmp" "$output" 0644
  log_verbose 'GitHub webhook route rendered'
}

remove_build_registry_route_or_die() {
  local output="$OPENFLARE_TRAEFIK_DYNAMIC_DIR/build-registry.yml"

  if [[ ! -e $output && ! -L $output ]]; then
    return 0
  fi
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would remove disabled build registry route $output"
    return 0
  fi
  if [[ -d $output && ! -L $output ]]; then
    die_input 'E_TEMPLATE_RENDER' "refusing to remove non-file build registry route: $output"
  fi
  rm -f -- "$output" || \
    die_unavailable 'E_CONFIG_WRITE' "unable to remove disabled build registry route: $output"
  log_verbose 'disabled build registry route removed'
}

validate_build_registry_render_or_die() {
  local tmp=$1
  local expected_rule_fragment

  if grep -Fq '/api/v1' "$tmp"; then
    die_input 'E_TEMPLATE_RENDER' 'build registry route render exposes the plane management API path'
  fi
  expected_rule_fragment="Host(\`$PLANE_BUILD_REGISTRY_HOST\`) && (Path(\`/v2\`) || PathPrefix(\`/v2/\`))"
  if ! grep -Fq "$expected_rule_fragment" "$tmp"; then
    die_input 'E_TEMPLATE_RENDER' 'build registry route render is not limited to the exact host and /v2 API prefix'
  fi
  if ! grep -Fq "url: 'https://build-registry:5000'" "$tmp"; then
    die_input 'E_TEMPLATE_RENDER' 'build registry route render does not target the internal auth shim over HTTPS'
  fi
  if ! grep -Fq 'serversTransport: build-registry-tls' "$tmp" || \
     ! grep -Fq "serverName: '$PLANE_BUILD_REGISTRY_HOST'" "$tmp"; then
    die_input 'E_TEMPLATE_RENDER' 'build registry upstream TLS transport does not pin the registry hostname'
  fi
}

render_build_registry_configuration_or_die() {
  local template="$OPENFLARE_INSTALL_DIR/deploy/docker/all-in-one/traefik/build-registry.template.yml"
  local tmp=$1

  if [[ ${OPENFLARE_ENABLE_BUILDS:-0} != 1 ]]; then
    return 0
  fi

  if [[ ! -f $template || -L $template ]]; then
    if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
      log_info 'dry-run: skipping build registry render because the target release template is unavailable'
      return 0
    fi
    die_unavailable 'E_TEMPLATE_RENDER' 'required build registry Traefik template is missing from the target release checkout'
  fi

  [[ -n ${PLANE_BUILD_REGISTRY_HOST:-} ]] || \
    die_input 'E_TEMPLATE_RENDER' 'build registry route requires an exact host'

  template_render_file_or_die "$template" "$tmp"
  validate_build_registry_render_or_die "$tmp"
}

publish_build_registry_configuration_or_die() {
  local tmp=$1
  local output="$OPENFLARE_TRAEFIK_DYNAMIC_DIR/build-registry.yml"

  if [[ ${OPENFLARE_ENABLE_BUILDS:-0} != 1 ]]; then
    remove_build_registry_route_or_die
    return 0
  fi
  if [[ ! -f $tmp ]]; then
    if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
      log_info 'dry-run: would publish the build registry route when the target release template is available'
      return 0
    fi
    die_unavailable 'E_TEMPLATE_RENDER' 'internal error: validated build registry render is missing'
  fi
  atomic_copy_file "$tmp" "$output" 0644
  log_verbose 'build registry route rendered'
}

render_traefik_configuration() {
  local static_template="$OPENFLARE_INSTALL_DIR/deploy/docker/all-in-one/traefik/traefik.template.yml"
  local dynamic_template="$OPENFLARE_INSTALL_DIR/deploy/docker/all-in-one/traefik/edge-routes.template.yml"
  local static_tmp="$INSTALLER_TMPDIR/traefik.static.rendered.yml"
  local dynamic_tmp="$INSTALLER_TMPDIR/edge-routes.rendered.yml"
  local webhook_tmp="$INSTALLER_TMPDIR/github-webhook.rendered.yml"
  local build_registry_tmp="$INSTALLER_TMPDIR/build-registry.rendered.yml"

  # The render/publish split must never reuse a temp file validated by an
  # earlier renderer invocation in the same installer process.
  rm -f -- "$webhook_tmp" "$build_registry_tmp" 2>/dev/null || true

  release_assert_m3_template_inputs
  if [[ ! -f $static_template || ! -f $dynamic_template ]]; then
    if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
      log_info 'dry-run: skipping Traefik render because target release templates are unavailable'
      return 0
    fi
    die_unavailable 'E_TEMPLATE_RENDER' 'required Traefik templates are missing from the target release checkout'
  fi

  prepare_traefik_template_values_or_die
  template_render_file_or_die "$static_template" "$static_tmp"
  template_render_file_or_die "$dynamic_template" "$dynamic_tmp"
  # Render and validate the webhook route before publishing any piece of the
  # Traefik configuration set. A webhook template/validation failure must not
  # strand a new static+dynamic pair beside a stale webhook route.
  render_github_webhook_configuration_or_die "$webhook_tmp"
  # Same all-or-nothing rule for the registry route: certificate bootstrap
  # depends on the exact edge router, so a partial routing configuration must
  # never be published beside a stale or missing registry route.
  render_build_registry_configuration_or_die "$build_registry_tmp"

  # Detect a static-content change before the atomic replacement publishes it:
  # a reused Traefik container can keep serving the pre-replacement inode, so
  # startup later force-recreates the edge when this flag is set. A missing
  # previous file means fresh install — nothing running can be stale yet.
  INSTALLER_TRAEFIK_STATIC_CHANGED=0
  if [[ -f $OPENFLARE_TRAEFIK_STATIC_CONFIG ]] && \
     ! cmp -s -- "$static_tmp" "$OPENFLARE_TRAEFIK_STATIC_CONFIG" 2>/dev/null; then
    INSTALLER_TRAEFIK_STATIC_CHANGED=1
  fi
  atomic_copy_file "$static_tmp" "$OPENFLARE_TRAEFIK_STATIC_CONFIG" 0644
  atomic_copy_file "$dynamic_tmp" "$OPENFLARE_TRAEFIK_DYNAMIC_DIR/edge-routes.yml" 0644
  publish_github_webhook_configuration_or_die "$webhook_tmp"
  publish_build_registry_configuration_or_die "$build_registry_tmp"
  log_verbose 'Traefik static and dynamic configuration rendered'
}
