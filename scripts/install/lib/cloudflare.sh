# shellcheck shell=bash
# Cloudflare token, zone, DNS-record, CAA, SSL, and DNS-probe preflight.
# JSON handling intentionally uses Bash+awk/coreutils rather than Node or jq.

if [[ -n ${OPENFLARE_INSTALL_CLOUDFLARE_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_CLOUDFLARE_SH=1

CF_HTTP_STATUS=000
CF_DNS_QUERY_COUNTER=0
CF_DNS_QUERY_COUNT=0
CF_DNS_QUERY_FLAT=''
CF_DNS_QUERY_IDS=()
CF_DNS_QUERY_TYPES=()
CF_DNS_QUERY_NAMES=()
CF_DNS_QUERY_CONTENTS=()
CF_DNS_QUERY_PROXIED=()
CF_DNS_QUERY_TTLS=()
INSTALLER_CLOUDFLARE_EDGE_MODE=unknown

urlencode() {
  local input=$1
  local index char
  for ((index = 0; index < ${#input}; index++)); do
    char=${input:index:1}
    case $char in
      [A-Za-z0-9._~-]) printf '%s' "$char" ;;
      *) printf '%%%02X' "'$char" ;;
    esac
  done
}

cloudflare_api_request() {
  local token=$1
  local method=$2
  local path=$3
  local output_file=$4
  local request_body_file=${5:-}
  local auth_config="$INSTALLER_TMPDIR/cloudflare-auth.conf"
  local err_file="$INSTALLER_TMPDIR/cloudflare-curl.err"
  local url="https://api.cloudflare.com/client/v4$path"
  local attempt max_attempts status sleep_seconds curl_rc
  local -a curl_args=()

  CF_HTTP_STATUS=000
  printf 'header = "Authorization: Bearer %s"\n' "$token" >"$auth_config"
  chmod 600 "$auth_config"

  max_attempts=0
  if [[ $method == GET ]]; then
    max_attempts=3
  fi

  for ((attempt = 0; attempt <= max_attempts; attempt++)); do
    : >"$err_file"
    curl_args=(
      -sS --config "$auth_config" -w '%{http_code}'
      --connect-timeout 5 --max-time 20 --max-filesize 1048576 --request "$method"
    )
    if [[ -n $request_body_file ]]; then
      curl_args+=(--header 'Content-Type: application/json' --data-binary "@$request_body_file")
    fi

    status=000
    curl_rc=0
    status=$(installer_curl_download_capped "$url" "$output_file" 1048576 "$err_file" \
      curl "${curl_args[@]}") || curl_rc=$?
    if ((curl_rc == 63)); then
      printf '%s\n' 'Cloudflare API response body exceeded the 1 MiB installer bound' >>"$err_file"
      rm -f -- "$auth_config"
      CF_HTTP_STATUS=000
      return 1
    fi
    if ((curl_rc != 0)); then
      CF_HTTP_STATUS=000
    elif [[ $status =~ ^[0-9]{3}$ ]]; then
      CF_HTTP_STATUS=$status
    else
      CF_HTTP_STATUS=000
    fi

    case $CF_HTTP_STATUS in
      429|5[0-9][0-9]|000)
        if ((attempt < max_attempts)); then
          sleep_seconds=$((1 << attempt))
          log_verbose "Cloudflare API status $CF_HTTP_STATUS; retrying in ${sleep_seconds}s"
          sleep "$sleep_seconds"
          continue
        fi
        ;;
    esac

    rm -f -- "$auth_config"
    if [[ $CF_HTTP_STATUS == 000 ]]; then
      return 1
    fi
    return 0
  done

  rm -f -- "$auth_config"
  return 1
}

# Flattens JSON to tab-separated lines: JSON-pointer-like path, type, value.
# The parser rejects malformed JSON instead of guessing at response semantics.
json_flatten_file() {
  local input=$1
  local output=$2
  local err="${INSTALLER_TMPDIR:-${TMPDIR:-/tmp}}/json-flatten.err"

  awk '
function json_error(message) {
  printf "json parse error at byte %d: %s\n", pos, message > "/dev/stderr"
  exit 2
}
function skip_ws(   c) {
  while (pos <= len) {
    c = substr(json, pos, 1)
    if (c != " " && c != "\t" && c != "\r" && c != "\n") break
    pos++
  }
}
function pointer_escape(value) {
  gsub(/~/, "~0", value)
  gsub(/\//, "~1", value)
  return value
}
function encode_output(value) {
  gsub(/\\/, "\\\\", value)
  gsub(/\n/, "\\n", value)
  gsub(/\r/, "\\r", value)
  gsub(/\t/, "\\t", value)
  return value
}
function emit(path, type, value) {
  printf "%s\t%s\t%s\n", path, type, encode_output(value)
}
function hex_value(char) {
  return index("0123456789abcdef", tolower(char)) - 1
}
function parse_string(   out, c, escape, hex, hex_index, code) {
  if (substr(json, pos, 1) != "\"") json_error("expected string")
  pos++
  out = ""
  while (pos <= len) {
    c = substr(json, pos, 1)
    pos++
    if (c == "\"") return out
    if (c == "\\") {
      if (pos > len) json_error("unterminated string escape")
      escape = substr(json, pos, 1)
      pos++
      if (escape == "\"" || escape == "\\" || escape == "/") {
        out = out escape
      } else if (escape == "b") {
        out = out sprintf("%c", 8)
      } else if (escape == "f") {
        out = out sprintf("%c", 12)
      } else if (escape == "n") {
        out = out "\n"
      } else if (escape == "r") {
        out = out "\r"
      } else if (escape == "t") {
        out = out "\t"
      } else if (escape == "u") {
        if (pos + 3 > len) json_error("short unicode escape")
        hex = substr(json, pos, 4)
        if (hex !~ /^[0-9A-Fa-f]{4}$/) json_error("invalid unicode escape")
        pos += 4
        code = 0
        for (hex_index = 1; hex_index <= 4; hex_index++) {
          code = code * 16 + hex_value(substr(hex, hex_index, 1))
        }
        if (code >= 32 && code <= 126) {
          out = out sprintf("%c", code)
        } else {
          # Non-ASCII and escaped control values are not needed by the installer.
          # Preserve their distinctness without pretending to transcode UTF-8.
          out = out "\\u" hex
        }
      } else {
        json_error("invalid string escape")
      }
    } else {
      out = out c
    }
  }
  json_error("unterminated string")
}
function parse_number(path,   start, c) {
  start = pos
  if (substr(json, pos, 1) == "-") pos++
  if (substr(json, pos, 1) == "0") {
    pos++
  } else if (substr(json, pos, 1) ~ /^[1-9]$/) {
    while (substr(json, pos, 1) ~ /^[0-9]$/) pos++
  } else {
    json_error("invalid number")
  }
  if (substr(json, pos, 1) == ".") {
    pos++
    if (substr(json, pos, 1) !~ /^[0-9]$/) json_error("invalid numeric fraction")
    while (substr(json, pos, 1) ~ /^[0-9]$/) pos++
  }
  c = substr(json, pos, 1)
  if (c == "e" || c == "E") {
    pos++
    c = substr(json, pos, 1)
    if (c == "+" || c == "-") pos++
    if (substr(json, pos, 1) !~ /^[0-9]$/) json_error("invalid numeric exponent")
    while (substr(json, pos, 1) ~ /^[0-9]$/) pos++
  }
  emit(path, "number", substr(json, start, pos - start))
}
function parse_array(path,   array_index) {
  pos++
  emit(path, "array", "")
  skip_ws()
  if (substr(json, pos, 1) == "]") {
    pos++
    return
  }
  array_index = 0
  while (1) {
    parse_value(path "/" array_index)
    array_index++
    skip_ws()
    if (substr(json, pos, 1) == "]") {
      pos++
      return
    }
    if (substr(json, pos, 1) != ",") json_error("expected comma or close bracket in array")
    pos++
  }
}
function parse_object(path,   key, child_path) {
  pos++
  emit(path, "object", "")
  skip_ws()
  if (substr(json, pos, 1) == "}") {
    pos++
    return
  }
  while (1) {
    skip_ws()
    key = parse_string()
    skip_ws()
    if (substr(json, pos, 1) != ":") json_error("expected colon in object")
    pos++
    child_path = path "/" pointer_escape(key)
    parse_value(child_path)
    skip_ws()
    if (substr(json, pos, 1) == "}") {
      pos++
      return
    }
    if (substr(json, pos, 1) != ",") json_error("expected comma or close brace in object")
    pos++
  }
}
function parse_value(path,   c) {
  skip_ws()
  c = substr(json, pos, 1)
  if (c == "{") {
    parse_object(path)
  } else if (c == "[") {
    parse_array(path)
  } else if (c == "\"") {
    emit(path, "string", parse_string())
  } else if (c == "-" || c ~ /^[0-9]$/) {
    parse_number(path)
  } else if (substr(json, pos, 4) == "true") {
    pos += 4
    emit(path, "boolean", "true")
  } else if (substr(json, pos, 5) == "false") {
    pos += 5
    emit(path, "boolean", "false")
  } else if (substr(json, pos, 4) == "null") {
    pos += 4
    emit(path, "null", "")
  } else {
    json_error("expected JSON value")
  }
}
{
  json = json $0 "\n"
}
END {
  if (NR == 0) {
    pos = 1
    json_error("empty JSON input")
  }
  len = length(json)
  pos = 1
  parse_value("")
  skip_ws()
  if (pos <= len) json_error("trailing data after JSON document")
}
' "$input" >"$output" 2>"$err"
}

json_flatten_file_or_die() {
  local input=$1
  local output=$2
  local context=$3
  local err="${INSTALLER_TMPDIR:-${TMPDIR:-/tmp}}/json-flatten.err"

  if ! json_flatten_file "$input" "$output"; then
    print_file_tail_sanitized "$err" 10 >&2
    die_unavailable 'E_CLOUDFLARE_API' "$context returned malformed JSON"
  fi
  [[ -s $output ]] || die_unavailable 'E_CLOUDFLARE_API' "$context returned an empty JSON document"
}

json_path_exists() {
  local flat=$1
  local path=$2
  awk -F '\t' -v path="$path" '$1 == path {found=1; exit} END {exit(found ? 0 : 1)}' "$flat"
}

json_path_value() {
  local flat=$1
  local path=$2
  awk -F '\t' -v path="$path" '$1 == path {print $3; found=1; exit} END {exit(found ? 0 : 1)}' "$flat"
}

json_path_type() {
  local flat=$1
  local path=$2
  awk -F '\t' -v path="$path" '$1 == path {print $2; found=1; exit} END {exit(found ? 0 : 1)}' "$flat"
}

json_array_count() {
  local flat=$1
  local path=$2
  awk -F '\t' -v prefix="$path/" '
    $1 ~ ("^" prefix "[0-9]+$") {count++}
    END {print count + 0}
  ' "$flat"
}

cloudflare_error_detail() {
  local flat=$1
  local code='' message=''
  code=$(json_path_value "$flat" '/errors/0/code' 2>/dev/null || true)
  message=$(json_path_value "$flat" '/errors/0/message' 2>/dev/null || true)
  if [[ -n $code && -n $message ]]; then
    printf 'Cloudflare error %s: %s' "$code" "$message"
  elif [[ -n $message ]]; then
    printf '%s' "$message"
  else
    printf 'no Cloudflare error detail'
  fi
}

cloudflare_response_flat_or_die() {
  local body=$1
  local context=$2
  local flat=$3
  local permission_hint=${4:-}
  local success='' detail

  json_flatten_file_or_die "$body" "$flat" "$context"
  success=$(json_path_value "$flat" '/success' 2>/dev/null || true)
  if [[ $CF_HTTP_STATUS =~ ^2[0-9][0-9]$ && $success == true ]]; then
    return 0
  fi

  detail=$(cloudflare_error_detail "$flat")
  if [[ -n $permission_hint ]]; then
    detail="$detail; required permission: $permission_hint"
  fi
  case $CF_HTTP_STATUS in
    401|403)
      die_input 'E_CLOUDFLARE_PERMISSION' "$context failed with HTTP $CF_HTTP_STATUS ($detail)"
      ;;
    400|404)
      die_input 'E_CLOUDFLARE_API' "$context failed with HTTP $CF_HTTP_STATUS ($detail)"
      ;;
    *)
      die_unavailable 'E_CLOUDFLARE_API' "$context failed with HTTP $CF_HTTP_STATUS ($detail)"
      ;;
  esac
}

cloudflare_policy_names_from_verify() {
  local flat=$1
  local policy_count policy_index permission_count permission_index effect name names=''

  CF_TOKEN_POLICIES_EXPOSED=0
  CF_TOKEN_POLICY_NAMES=''
  if ! json_path_exists "$flat" '/result/policies'; then
    return 0
  fi

  CF_TOKEN_POLICIES_EXPOSED=1
  policy_count=$(json_array_count "$flat" '/result/policies')
  for ((policy_index = 0; policy_index < policy_count; policy_index++)); do
    effect=$(json_path_value "$flat" "/result/policies/$policy_index/effect" 2>/dev/null || true)
    [[ $effect == allow ]] || continue
    permission_count=$(json_array_count "$flat" "/result/policies/$policy_index/permission_groups")
    for ((permission_index = 0; permission_index < permission_count; permission_index++)); do
      name=$(json_path_value "$flat" "/result/policies/$policy_index/permission_groups/$permission_index/name" 2>/dev/null || true)
      [[ -n $name ]] || continue
      case $'\n'$names$'\n' in
        *$'\n'"$name"$'\n'*) ;;
        *) names+="$name"$'\n' ;;
      esac
    done
  done
  CF_TOKEN_POLICY_NAMES=$names
}

cloudflare_policy_list_has() {
  local wanted=$1
  local line
  while IFS= read -r line; do
    [[ $line == "$wanted" ]] && return 0
  done <<<"$CF_TOKEN_POLICY_NAMES"
  return 1
}

cloudflare_verify_token_or_die() {
  local label=$1
  local token=$2
  local body="$INSTALLER_TMPDIR/cloudflare-token-verify.json"
  local flat="$INSTALLER_TMPDIR/cloudflare-token-verify.flat"
  local status=''

  if ! cloudflare_api_request "$token" GET '/user/tokens/verify' "$body"; then
    die_unavailable 'E_CLOUDFLARE_API' "unable to reach Cloudflare API while verifying $label"
  fi
  cloudflare_response_flat_or_die "$body" "verification of $label" "$flat" 'API token validity'

  status=$(json_path_value "$flat" '/result/status' 2>/dev/null || true)
  case $status in
    active) ;;
    disabled|expired)
      die_input 'E_CLOUDFLARE_TOKEN' "$label is $status"
      ;;
    *)
      die_unavailable 'E_CLOUDFLARE_API' "$label verification did not prove an active token status"
      ;;
  esac

  cloudflare_policy_names_from_verify "$flat"
  if [[ $CF_TOKEN_POLICIES_EXPOSED == 1 ]]; then
    log_verbose "$label permission groups exposed by API: $(printf '%s' "$CF_TOKEN_POLICY_NAMES" | tr '\n' ' ')"
  else
    log_verbose "$label policies were not exposed by token verification; exact endpoint checks are authoritative"
  fi

  case $label in
    OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN)
      CF_ZONE_TOKEN_POLICIES_EXPOSED=$CF_TOKEN_POLICIES_EXPOSED
      CF_ZONE_TOKEN_POLICY_NAMES=$CF_TOKEN_POLICY_NAMES
      ;;
    OPENFLARE_CLOUDFLARE_DNS_API_TOKEN)
      CF_DNS_TOKEN_POLICIES_EXPOSED=$CF_TOKEN_POLICIES_EXPOSED
      CF_DNS_TOKEN_POLICY_NAMES=$CF_TOKEN_POLICY_NAMES
      ;;
  esac
  log_verbose "$label verified with Cloudflare"
}

cloudflare_policy_names_include_text() {
  local haystack=$1
  local wanted=$2
  local line
  while IFS= read -r line; do
    [[ $line == "$wanted" ]] && return 0
  done <<<"$haystack"
  return 1
}

cloudflare_validate_and_verify() {
  validate_cloudflare_token_or_die OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN "${OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN:-}"
  validate_cloudflare_token_or_die OPENFLARE_CLOUDFLARE_DNS_API_TOKEN "${OPENFLARE_CLOUDFLARE_DNS_API_TOKEN:-}"
  cloudflare_verify_token_or_die OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN "$OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN"
  cloudflare_verify_token_or_die OPENFLARE_CLOUDFLARE_DNS_API_TOKEN "$OPENFLARE_CLOUDFLARE_DNS_API_TOKEN"

  if [[ ${CF_ZONE_TOKEN_POLICIES_EXPOSED:-0} == 1 ]] && \
     ! cloudflare_policy_names_include_text "$CF_ZONE_TOKEN_POLICY_NAMES" 'Zone Read'; then
    die_input 'E_CLOUDFLARE_PERMISSION' 'OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN policies do not include Zone Read'
  fi
  if [[ ${CF_DNS_TOKEN_POLICIES_EXPOSED:-0} == 1 ]] && \
     ! cloudflare_policy_names_include_text "$CF_DNS_TOKEN_POLICY_NAMES" 'DNS Write'; then
    die_input 'E_CLOUDFLARE_PERMISSION' 'OPENFLARE_CLOUDFLARE_DNS_API_TOKEN policies do not include DNS Write'
  fi
  if [[ ${CF_DNS_TOKEN_POLICIES_EXPOSED:-0} != 1 ]]; then
    log_verbose 'Cloudflare omitted DNS token policy details; DNS Write will be proven with a disposable TXT probe before ACME'
  fi
}

# A zone name_server becomes the '@server' argument of the authoritative dig
# probe, and dig interprets forms such as 'host#port'. Accept only a strict
# IPv4 literal or a multi-label hostname (labels of letters/digits/hyphens),
# rejecting '#', ':', whitespace/control, a leading '-', empty labels, and an
# all-numeric final label (alternate IP spellings such as '999.1.1.1'), so a
# hostile or corrupted Cloudflare response cannot steer dig to an
# attacker-chosen host:port or option.
cloudflare_name_server_syntax_valid() {
  local value=$1
  local host label last_label=''
  local -a labels=()

  [[ -n $value ]] || return 1
  [[ $value != *[[:space:][:cntrl:]]* ]] || return 1
  [[ $value != -* ]] || return 1
  if ipv4_syntax_valid "$value"; then
    return 0
  fi

  host=$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]')
  # One trailing dot is the FQDN root marker; a second one still leaves an
  # empty final label below and is rejected.
  [[ $host == *. ]] && host=${host%.}
  ((${#host} >= 1 && ${#host} <= 253)) || return 1
  [[ $host =~ ^[a-z0-9.-]+$ ]] || return 1
  [[ $host != .* && $host != *. && $host != *..* ]] || return 1

  IFS='.' read -r -a labels <<<"$host"
  ((${#labels[@]} >= 2)) || return 1
  for label in "${labels[@]}"; do
    ((${#label} >= 1 && ${#label} <= 63)) || return 1
    [[ $label =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] || return 1
    last_label=$label
  done
  [[ $last_label =~ ^[0-9]+$ ]] && return 1
  return 0
}

cloudflare_lookup_zone_or_die() {
  local domain=$1
  local encoded encoded_domain body flat count zone_name zone_id status type paused name_server_count index name_server

  encoded_domain=$(urlencode "$domain")
  body="$INSTALLER_TMPDIR/cloudflare-zone-$domain.json"
  flat="$INSTALLER_TMPDIR/cloudflare-zone-$domain.flat"
  if ! cloudflare_api_request "$OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN" GET "/zones?name=$encoded_domain" "$body"; then
    die_unavailable 'E_CLOUDFLARE_API' "unable to reach Cloudflare API while looking up zone $domain"
  fi
  cloudflare_response_flat_or_die "$body" "zone lookup for $domain" "$flat" 'Zone Read'

  count=$(json_array_count "$flat" '/result')
  if ((count == 0)); then
    die_input 'E_CLOUDFLARE_ZONE' "Cloudflare zone not found or not visible to the zone token: $domain"
  fi
  if ((count != 1)); then
    die_unavailable 'E_CLOUDFLARE_ZONE' "Cloudflare zone lookup for $domain returned $count zones; refusing to guess"
  fi

  zone_id=$(json_path_value "$flat" '/result/0/id' 2>/dev/null || true)
  zone_name=$(json_path_value "$flat" '/result/0/name' 2>/dev/null || true)
  status=$(json_path_value "$flat" '/result/0/status' 2>/dev/null || true)
  type=$(json_path_value "$flat" '/result/0/type' 2>/dev/null || true)
  paused=$(json_path_value "$flat" '/result/0/paused' 2>/dev/null || true)

  [[ $zone_id =~ ^[0-9a-f]{32}$ ]] || \
    die_unavailable 'E_CLOUDFLARE_ZONE' "Cloudflare returned an invalid or missing zone id for $domain"
  encoded=$(printf '%s' "$zone_name" | tr '[:upper:]' '[:lower:]')
  [[ $encoded == "$domain" ]] || \
    die_unavailable 'E_CLOUDFLARE_ZONE' "Cloudflare zone lookup for $domain returned unrelated zone $zone_name"
  [[ $status == active ]] || \
    die_input 'E_CLOUDFLARE_ZONE' "Cloudflare zone $domain is not active (status: ${status:-missing})"
  [[ -n $type ]] || \
    die_unavailable 'E_CLOUDFLARE_ZONE' "Cloudflare did not expose the setup type for zone $domain"
  [[ $type == full ]] || \
    die_input 'E_CLOUDFLARE_ZONE' "Cloudflare zone $domain uses unsupported $type setup; first release requires full setup"
  [[ $paused != true ]] || \
    die_input 'E_CLOUDFLARE_ZONE' "Cloudflare zone $domain is paused"

  CF_LOOKUP_ZONE_ID=$zone_id
  CF_LOOKUP_ZONE_NAME=$domain
  CF_LOOKUP_ZONE_NAME_SERVERS=''
  name_server_count=$(json_array_count "$flat" '/result/0/name_servers')
  ((name_server_count > 0)) || \
    die_unavailable 'E_CLOUDFLARE_ZONE' "Cloudflare returned no name servers for $domain"
  for ((index = 0; index < name_server_count; index++)); do
    name_server=$(json_path_value "$flat" "/result/0/name_servers/$index" 2>/dev/null || true)
    cloudflare_name_server_syntax_valid "$name_server" || \
      die_unavailable 'E_CLOUDFLARE_ZONE' "Cloudflare returned an invalid name server for $domain"
    CF_LOOKUP_ZONE_NAME_SERVERS+="$name_server"$'\n'
  done
}

cloudflare_lookup_zones_or_die() {
  cloudflare_lookup_zone_or_die "$OPENFLARE_BASE_DOMAIN"
  CF_BASE_ZONE_ID=$CF_LOOKUP_ZONE_ID
  CF_BASE_ZONE_NAME=$CF_LOOKUP_ZONE_NAME
  CF_BASE_ZONE_NAME_SERVERS=$CF_LOOKUP_ZONE_NAME_SERVERS

  if [[ $OPENFLARE_WORKER_BASE_DOMAIN == "$OPENFLARE_BASE_DOMAIN" ]]; then
    CF_WORKER_ZONE_ID=$CF_BASE_ZONE_ID
    CF_WORKER_ZONE_NAME=$CF_BASE_ZONE_NAME
    CF_WORKER_ZONE_NAME_SERVERS=$CF_BASE_ZONE_NAME_SERVERS
  else
    cloudflare_lookup_zone_or_die "$OPENFLARE_WORKER_BASE_DOMAIN"
    CF_WORKER_ZONE_ID=$CF_LOOKUP_ZONE_ID
    CF_WORKER_ZONE_NAME=$CF_LOOKUP_ZONE_NAME
    CF_WORKER_ZONE_NAME_SERVERS=$CF_LOOKUP_ZONE_NAME_SERVERS
  fi
}

cloudflare_host_zone_context_or_die() {
  local host=$1
  local under_base=0 under_worker=0

  CF_HOST_ZONE_ID=''
  CF_HOST_ZONE_NAME=''
  CF_HOST_ZONE_NAME_SERVERS=''

  [[ $host == *".$OPENFLARE_BASE_DOMAIN" ]] && under_base=1
  [[ $host == *".$OPENFLARE_WORKER_BASE_DOMAIN" ]] && under_worker=1

  if ((under_worker && (under_base == 0 || ${#OPENFLARE_WORKER_BASE_DOMAIN} >= ${#OPENFLARE_BASE_DOMAIN}))); then
    CF_HOST_ZONE_ID=$CF_WORKER_ZONE_ID
    CF_HOST_ZONE_NAME=$CF_WORKER_ZONE_NAME
    CF_HOST_ZONE_NAME_SERVERS=$CF_WORKER_ZONE_NAME_SERVERS
  elif ((under_base)); then
    CF_HOST_ZONE_ID=$CF_BASE_ZONE_ID
    CF_HOST_ZONE_NAME=$CF_BASE_ZONE_NAME
    CF_HOST_ZONE_NAME_SERVERS=$CF_BASE_ZONE_NAME_SERVERS
  else
    die_input 'E_CLOUDFLARE_ZONE' "$host is outside the configured base/worker Cloudflare zones"
  fi
}

cloudflare_query_dns_type_or_die() {
  local zone_id=$1
  local type=$2
  local name=$3
  local encoded_type encoded_name body flat count total_count index id record_type record_name record_name_lc target_name_lc content proxied ttl

  CF_DNS_QUERY_COUNTER=$((CF_DNS_QUERY_COUNTER + 1))
  body="$INSTALLER_TMPDIR/cloudflare-dns-$CF_DNS_QUERY_COUNTER.json"
  flat="$INSTALLER_TMPDIR/cloudflare-dns-$CF_DNS_QUERY_COUNTER.flat"
  encoded_type=$(urlencode "$type")
  encoded_name=$(urlencode "$name")

  if ! cloudflare_api_request "$OPENFLARE_CLOUDFLARE_DNS_API_TOKEN" GET \
    "/zones/$zone_id/dns_records?type=$encoded_type&name.exact=$encoded_name&per_page=100" "$body"; then
    die_unavailable 'E_CLOUDFLARE_API' "unable to reach Cloudflare API while listing $type records for $name"
  fi
  cloudflare_response_flat_or_die "$body" "DNS $type record lookup for $name" "$flat" 'DNS Read or DNS Write'

  count=$(json_array_count "$flat" '/result')
  total_count=$(json_path_value "$flat" '/result_info/total_count' 2>/dev/null || true)
  if [[ $total_count =~ ^[0-9]+$ ]] && ((total_count > count)); then
    die_unavailable 'E_CLOUDFLARE_API' "DNS lookup for $name returned a paginated response; refusing partial data"
  fi

  CF_DNS_QUERY_COUNT=0
  CF_DNS_QUERY_IDS=()
  CF_DNS_QUERY_TYPES=()
  CF_DNS_QUERY_NAMES=()
  CF_DNS_QUERY_CONTENTS=()
  CF_DNS_QUERY_PROXIED=()
  CF_DNS_QUERY_TTLS=()
  CF_DNS_QUERY_FLAT=$flat
  target_name_lc=$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')

  for ((index = 0; index < count; index++)); do
    id=$(json_path_value "$flat" "/result/$index/id" 2>/dev/null || true)
    record_type=$(json_path_value "$flat" "/result/$index/type" 2>/dev/null || true)
    record_name=$(json_path_value "$flat" "/result/$index/name" 2>/dev/null || true)
    content=$(json_path_value "$flat" "/result/$index/content" 2>/dev/null || true)
    proxied=$(json_path_value "$flat" "/result/$index/proxied" 2>/dev/null || true)
    ttl=$(json_path_value "$flat" "/result/$index/ttl" 2>/dev/null || true)

    [[ $id =~ ^[0-9a-f]{32}$ ]] || \
      die_unavailable 'E_CLOUDFLARE_API' "Cloudflare returned an invalid or missing DNS record id for $name"
    [[ $record_type == "$type" ]] || \
      die_unavailable 'E_CLOUDFLARE_API' "Cloudflare returned unfiltered type $record_type while querying $type for $name"
    record_name_lc=$(printf '%s' "$record_name" | tr '[:upper:]' '[:lower:]')
    [[ $record_name_lc == "$target_name_lc" ]] || \
      die_unavailable 'E_CLOUDFLARE_API' "Cloudflare returned unfiltered record $record_name while querying $name"

    CF_DNS_QUERY_IDS+=("$id")
    CF_DNS_QUERY_TYPES+=("$record_type")
    CF_DNS_QUERY_NAMES+=("$record_name")
    CF_DNS_QUERY_CONTENTS+=("$content")
    CF_DNS_QUERY_PROXIED+=("$proxied")
    [[ $ttl =~ ^[0-9]+$ ]] || \
      die_unavailable 'E_CLOUDFLARE_API' "Cloudflare returned an invalid or missing TTL for $name"
    CF_DNS_QUERY_TTLS+=("$ttl")
    CF_DNS_QUERY_COUNT=$((CF_DNS_QUERY_COUNT + 1))
  done
}

cloudflare_require_record_proxied_or_die() {
  local proxied=$1
  local name=$2
  [[ $proxied == true || $proxied == false ]] || \
    die_unavailable 'E_CLOUDFLARE_DNS' "Cloudflare did not expose a definite proxied state for $name"
}

cloudflare_print_dns_diff() {
  local diff=$1
  printf '%s\n' "$diff" >&2
}

cloudflare_confirm_dns_mutation_or_die() {
  local diff=$1
  local reply

  cloudflare_print_dns_diff "$diff"
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info 'dry-run: would apply the Cloudflare DNS change'
    return 0
  fi

  if installer_is_interactive; then
    printf 'Apply Cloudflare DNS change? type yes: ' >/dev/tty
    IFS= read -r reply </dev/tty || reply=''
    [[ $reply == yes ]] || die_input 'E_DNS_CONFIRMATION' 'Cloudflare DNS change was not confirmed' "$INSTALLER_EXIT_NOINPUT"
    return 0
  fi

  [[ ${INSTALLER_ASSUME_YES:-0} == 1 ]] || \
    die_input 'E_DNS_CONFIRMATION' '--create-dns in non-interactive mode requires --yes' "$INSTALLER_EXIT_NOINPUT"
}

# Re-reads the wildcard A record state after an ambiguous mutation response
# and classifies it against the desired end state. A mutation response is
# ambiguous when the request may have been applied without the installer
# observing the result (network failure, or a 429/5xx that Cloudflare may
# have processed partially). Retrying blindly could duplicate a create or
# fight a concurrent operator change, so every retry decision is based on
# freshly re-read record state.
cloudflare_classify_wildcard_state() {
  local desired_proxied=$1

  cloudflare_query_dns_type_or_die "$CF_WORKER_ZONE_ID" A "$CF_WILDCARD_NAME"
  if ((CF_DNS_QUERY_COUNT == 0)); then
    CF_WILDCARD_STATE=absent
  elif ((CF_DNS_QUERY_COUNT > 1)); then
    CF_WILDCARD_STATE=ambiguous
  elif [[ ${CF_DNS_QUERY_CONTENTS[0]} == "$OPENFLARE_PUBLIC_IPV4" && ${CF_DNS_QUERY_PROXIED[0]} == "$desired_proxied" ]]; then
    CF_WILDCARD_STATE=converged
  else
    CF_WILDCARD_STATE=diverged
  fi
}

cloudflare_apply_wildcard_mutation_or_die() {
  local action=$1
  local record_id=${2:-}
  local proxied=$3
  local ttl=${4:-1}
  local body_file="$INSTALLER_TMPDIR/cloudflare-dns-mutation.json"
  local response="$INSTALLER_TMPDIR/cloudflare-dns-mutation-response.json"
  local flat="$INSTALLER_TMPDIR/cloudflare-dns-mutation-response.flat"
  local path method diff
  local attempt max_attempts=3 ambiguous sleep_seconds

  if [[ $action == create ]]; then
    method=POST
    path="/zones/$CF_WORKER_ZONE_ID/dns_records"
    diff="Cloudflare DNS diff: create A $CF_WILDCARD_NAME content=<absent> -> $OPENFLARE_PUBLIC_IPV4 proxied=$proxied"
  elif [[ $action == update ]]; then
    method=PATCH
    path="/zones/$CF_WORKER_ZONE_ID/dns_records/$record_id"
    diff="Cloudflare DNS diff: update A $CF_WILDCARD_NAME content=$CF_WILDCARD_OLD_CONTENT -> $OPENFLARE_PUBLIC_IPV4 proxied=$proxied (preserved)"
  else
    die_input 'E_CLOUDFLARE_DNS' "internal unsupported DNS mutation action: $action"
  fi

  cloudflare_confirm_dns_mutation_or_die "$diff"
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    CF_WILDCARD_MUTATION_DEFERRED=1
    return 0
  fi

  if [[ $action == create ]]; then
    printf '{"type":"A","name":"%s","content":"%s","ttl":1,"proxied":%s}\n' \
      "$CF_WILDCARD_NAME" "$OPENFLARE_PUBLIC_IPV4" "$proxied" >"$body_file"
  else
    printf '{"type":"A","name":"%s","content":"%s","ttl":%s,"proxied":%s}\n' \
      "$CF_WILDCARD_NAME" "$OPENFLARE_PUBLIC_IPV4" "$ttl" "$proxied" >"$body_file"
  fi

  for ((attempt = 1; attempt <= max_attempts; attempt++)); do
    ambiguous=0
    if cloudflare_api_request "$OPENFLARE_CLOUDFLARE_DNS_API_TOKEN" "$method" "$path" "$response" "$body_file"; then
      case $CF_HTTP_STATUS in
        429|5[0-9][0-9])
          # The request may still have been applied server-side; the response
          # body cannot be trusted as the final word, so re-read first.
          ambiguous=1
          ;;
        *)
          # A deterministic API response: either success or a precise,
          # non-retryable error taxonomy (permission, validation, ...).
          cloudflare_response_flat_or_die "$response" "wildcard DNS mutation for $CF_WILDCARD_NAME" "$flat" 'DNS Write'
          log_verbose 'Cloudflare wildcard DNS change applied; re-reading authoritative record state'
          return 0
          ;;
      esac
    else
      # Network failure: the mutation may or may not have been applied.
      ambiguous=1
    fi

    ((ambiguous == 1)) || die_input 'E_CLOUDFLARE_DNS' 'internal mutation retry state error'
    cloudflare_classify_wildcard_state "$proxied"
    case $CF_WILDCARD_STATE in
      converged)
        log_verbose 'wildcard DNS mutation already converged; treating the ambiguous response as success'
        return 0
        ;;
      absent)
        if [[ $action == update ]]; then
          die_input 'E_CLOUDFLARE_DNS' "wildcard A record for $CF_WILDCARD_NAME disappeared during mutation; refusing to recreate it implicitly"
        fi
        # create: the record is still absent, so re-posting cannot duplicate.
        ;;
      diverged)
        if [[ $action == create ]]; then
          die_input 'E_CLOUDFLARE_DNS' "a conflicting A record appeared for $CF_WILDCARD_NAME during creation; refusing to retry blindly"
        fi
        # update: PATCH re-asserts the exact same desired state, so repeating
        # it against a diverged record is idempotent.
        ;;
      ambiguous)
        die_input 'E_CLOUDFLARE_DNS' "multiple A records exist for $CF_WILDCARD_NAME after an ambiguous mutation response; refusing to retry"
        ;;
    esac

    if ((attempt < max_attempts)); then
      sleep_seconds=$((1 << (attempt - 1)))
      log_verbose "wildcard DNS $action ambiguous after attempt $attempt/$max_attempts; retrying in ${sleep_seconds}s"
      sleep "$sleep_seconds"
    fi
  done

  die_unavailable 'E_CLOUDFLARE_API' "wildcard DNS $action for $CF_WILDCARD_NAME did not complete after $max_attempts attempts; re-run the installer to reconcile"
}

# This release is deliberately IPv4-only at the edge: Traefik publishes
# 0.0.0.0 port bindings and the installer validates exactly one wildcard A
# record. A wildcard or exact AAAA record would steer happy-eyeballs IPv6
# clients (and Cloudflare edge origin connections in proxied mode) at an
# address family the installation cannot serve, so its presence is a
# deliberate operator-actionable failure rather than an internal-looking one.
cloudflare_ipv6_unsupported_or_die() {
  local name=$1
  die_input 'E_IPV6_UNSUPPORTED' \
    "AAAA record exists for $name, but this release is IPv4-only; remove the AAAA record and re-run, or wait for dual-stack support"
}

cloudflare_validate_wildcard_state_or_die() {
  cloudflare_query_dns_type_or_die "$CF_WORKER_ZONE_ID" AAAA "$CF_WILDCARD_NAME"
  if ((CF_DNS_QUERY_COUNT > 0)); then
    cloudflare_ipv6_unsupported_or_die "$CF_WILDCARD_NAME"
  fi
  cloudflare_query_dns_type_or_die "$CF_WORKER_ZONE_ID" CNAME "$CF_WILDCARD_NAME"
  if ((CF_DNS_QUERY_COUNT > 0)); then
    die_input 'E_CLOUDFLARE_DNS' "CNAME record exists for $CF_WILDCARD_NAME; a direct wildcard A record is required"
  fi

  cloudflare_query_dns_type_or_die "$CF_WORKER_ZONE_ID" A "$CF_WILDCARD_NAME"
  if ((CF_DNS_QUERY_COUNT != 1)); then
    die_input 'E_CLOUDFLARE_DNS' "expected exactly one A record for $CF_WILDCARD_NAME after reconciliation, found $CF_DNS_QUERY_COUNT"
  fi
  cloudflare_require_record_proxied_or_die "${CF_DNS_QUERY_PROXIED[0]}" "$CF_WILDCARD_NAME"
  [[ ${CF_DNS_QUERY_CONTENTS[0]} == "$OPENFLARE_PUBLIC_IPV4" ]] || \
    die_input 'E_CLOUDFLARE_DNS' "A record for $CF_WILDCARD_NAME is ${CF_DNS_QUERY_CONTENTS[0]}, expected $OPENFLARE_PUBLIC_IPV4"

  CF_WILDCARD_RECORD_ID=${CF_DNS_QUERY_IDS[0]}
  CF_WILDCARD_PROXIED=${CF_DNS_QUERY_PROXIED[0]}
}

# Reads the wildcard state and computes the desired-state plan without any
# traffic-bearing mutation. CF_WILDCARD_PROXIED is the proxied state the edge
# configuration must render for: the preserved state of an existing record, or
# the operator-selected state for a record --create-dns is allowed to create.
cloudflare_plan_wildcard_or_die() {
  CF_WILDCARD_NAME="*.$OPENFLARE_WORKER_BASE_DOMAIN"
  CF_WILDCARD_MUTATION_DEFERRED=0
  CF_WILDCARD_MUTATION_PENDING=0
  CF_WILDCARD_ACTION=none
  CF_WILDCARD_RECORD_ID=''
  CF_WILDCARD_TTL=1
  CF_WILDCARD_OLD_CONTENT=''

  cloudflare_query_dns_type_or_die "$CF_WORKER_ZONE_ID" AAAA "$CF_WILDCARD_NAME"
  if ((CF_DNS_QUERY_COUNT > 0)); then
    cloudflare_ipv6_unsupported_or_die "$CF_WILDCARD_NAME"
  fi
  cloudflare_query_dns_type_or_die "$CF_WORKER_ZONE_ID" CNAME "$CF_WILDCARD_NAME"
  if ((CF_DNS_QUERY_COUNT > 0)); then
    die_input 'E_CLOUDFLARE_DNS' "CNAME record exists for $CF_WILDCARD_NAME; a direct wildcard A record is required"
  fi

  cloudflare_query_dns_type_or_die "$CF_WORKER_ZONE_ID" A "$CF_WILDCARD_NAME"
  case $CF_DNS_QUERY_COUNT in
    0)
      if [[ $OPENFLARE_CREATE_DNS_RECORDS != 1 ]]; then
        die_input 'E_CLOUDFLARE_DNS' "missing required A record $CF_WILDCARD_NAME -> $OPENFLARE_PUBLIC_IPV4; create it or pass --create-dns"
      fi
      # No pre-existing proxied state can be preserved. A newly installer-created
      # record defaults to proxied — Cloudflare edge protection is the operator
      # expectation for a fresh install — and --edge-mode=dns-only opts out.
      # Operators can also pre-create the record in either state to override
      # this default; pre-existing state is always preserved.
      CF_WILDCARD_ACTION=create
      CF_WILDCARD_MUTATION_PENDING=1
      if [[ ${OPENFLARE_EDGE_MODE_CHOICE:-proxied} == dns-only ]]; then
        CF_WILDCARD_PROXIED=false
      else
        CF_WILDCARD_PROXIED=true
      fi
      ;;
    1)
      cloudflare_require_record_proxied_or_die "${CF_DNS_QUERY_PROXIED[0]}" "$CF_WILDCARD_NAME"
      CF_WILDCARD_RECORD_ID=${CF_DNS_QUERY_IDS[0]}
      CF_WILDCARD_PROXIED=${CF_DNS_QUERY_PROXIED[0]}
      CF_WILDCARD_TTL=${CF_DNS_QUERY_TTLS[0]}
      if [[ ${CF_DNS_QUERY_CONTENTS[0]} != "$OPENFLARE_PUBLIC_IPV4" ]]; then
        if [[ $OPENFLARE_CREATE_DNS_RECORDS != 1 ]]; then
          die_input 'E_CLOUDFLARE_DNS' "A record for $CF_WILDCARD_NAME is ${CF_DNS_QUERY_CONTENTS[0]}, expected $OPENFLARE_PUBLIC_IPV4; fix it or pass --create-dns"
        fi
        CF_WILDCARD_OLD_CONTENT=${CF_DNS_QUERY_CONTENTS[0]}
        CF_WILDCARD_ACTION=update
        CF_WILDCARD_MUTATION_PENDING=1
      fi
      ;;
    *)
      die_input 'E_CLOUDFLARE_DNS' "multiple A records exist for $CF_WILDCARD_NAME; refusing to choose or delete records automatically"
      ;;
  esac

  CF_WILDCARD_RENDER_PROXIED=$CF_WILDCARD_PROXIED
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 && $CF_WILDCARD_MUTATION_PENDING == 1 ]]; then
    CF_WILDCARD_MUTATION_DEFERRED=1
  fi
}

# Applies the previously computed wildcard plan only after release checkout,
# compose rendering, static validation, and image pull have all supplied
# runnability evidence. Re-reading the record here is mandatory: minutes may
# have elapsed since the render-time plan, and DNS is shared operator state.
cloudflare_apply_wildcard_plan_or_die() {
  local render_proxied=${CF_WILDCARD_RENDER_PROXIED:-$CF_WILDCARD_PROXIED}

  cloudflare_plan_wildcard_or_die
  if [[ $CF_WILDCARD_PROXIED != "$render_proxied" ]]; then
    die_input 'E_CLOUDFLARE_DNS' \
      "wildcard proxied state changed concurrently from $render_proxied to $CF_WILDCARD_PROXIED while release runnability was being verified; re-run the installer so the edge configuration is rendered from one consistent DNS plan"
  fi

  case $CF_WILDCARD_ACTION in
    none)
      CF_WILDCARD_MUTATION_PENDING=0
      log_verbose 'wildcard DNS already matches the desired release state'
      return 0
      ;;
    create)
      cloudflare_apply_wildcard_mutation_or_die create '' "$CF_WILDCARD_PROXIED"
      ;;
    update)
      cloudflare_apply_wildcard_mutation_or_die update "$CF_WILDCARD_RECORD_ID" "$CF_WILDCARD_PROXIED" "$CF_WILDCARD_TTL"
      ;;
    *)
      die_input 'E_CLOUDFLARE_DNS' "internal unsupported wildcard DNS plan action: $CF_WILDCARD_ACTION"
      ;;
  esac

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    CF_WILDCARD_MUTATION_DEFERRED=1
    CF_WILDCARD_RECORD_ID='dry-run'
    return 0
  fi

  cloudflare_validate_wildcard_state_or_die
  CF_WILDCARD_MUTATION_PENDING=0
  if [[ $CF_WILDCARD_PROXIED != "$render_proxied" ]]; then
    die_input 'E_CLOUDFLARE_DNS' \
      "wildcard proxied state is $CF_WILDCARD_PROXIED after reconciliation, but the edge configuration was rendered for $render_proxied; re-run the installer"
  fi
}

# Compatibility wrapper for narrow reconciliation callers: plan and apply in
# one step. The installer flow deliberately separates the two phases.
cloudflare_reconcile_wildcard_or_die() {
  cloudflare_plan_wildcard_or_die
  cloudflare_apply_wildcard_plan_or_die
}

cloudflare_inspect_exact_host_or_die() {
  local host=$1
  local zone_id zone_name aaaa_count cname_count source

  cloudflare_host_zone_context_or_die "$host"
  zone_id=$CF_HOST_ZONE_ID
  zone_name=$CF_HOST_ZONE_NAME

  cloudflare_query_dns_type_or_die "$zone_id" AAAA "$host"
  aaaa_count=$CF_DNS_QUERY_COUNT
  cloudflare_query_dns_type_or_die "$zone_id" CNAME "$host"
  cname_count=$CF_DNS_QUERY_COUNT
  if ((aaaa_count > 0)); then
    cloudflare_ipv6_unsupported_or_die "$host"
  fi
  if ((cname_count > 0)); then
    die_input 'E_CLOUDFLARE_DNS' "$host has an exact CNAME record that shadows wildcard coverage; this installer requires one exact IPv4 A record or wildcard-only coverage"
  fi

  cloudflare_query_dns_type_or_die "$zone_id" A "$host"
  if ((CF_DNS_QUERY_COUNT > 0)); then
    if ((CF_DNS_QUERY_COUNT != 1)); then
      die_input 'E_CLOUDFLARE_DNS' "multiple exact A records exist for $host; refusing to guess"
    fi
    cloudflare_require_record_proxied_or_die "${CF_DNS_QUERY_PROXIED[0]}" "$host"
    [[ ${CF_DNS_QUERY_CONTENTS[0]} == "$OPENFLARE_PUBLIC_IPV4" ]] || \
      die_input 'E_CLOUDFLARE_DNS' "A record for $host is ${CF_DNS_QUERY_CONTENTS[0]}, expected $OPENFLARE_PUBLIC_IPV4; --create-dns does not modify non-wildcard exact records"
    CF_HOST_EFFECTIVE_PROXIED=${CF_DNS_QUERY_PROXIED[0]}
    source=exact
  else
    if [[ $host != *".$OPENFLARE_WORKER_BASE_DOMAIN" ]]; then
      die_input 'E_CLOUDFLARE_DNS' "missing required A record for $host; exact management records are not created automatically"
    fi
    CF_HOST_EFFECTIVE_PROXIED=$CF_WILDCARD_PROXIED
    source=wildcard
  fi

  CF_HOST_EFFECTIVE_ZONE_ID=$zone_id
  CF_HOST_EFFECTIVE_ZONE_NAME=$zone_name
  CF_HOST_EFFECTIVE_SOURCE=$source
  log_verbose "DNS state for $host: $source record, proxied=$CF_HOST_EFFECTIVE_PROXIED"
}

cloudflare_mark_zone_proxied() {
  local zone_id=$1
  if [[ $zone_id == "$CF_BASE_ZONE_ID" ]]; then
    CF_BASE_ZONE_HAS_PROXIED=1
  fi
  if [[ $zone_id == "$CF_WORKER_ZONE_ID" ]]; then
    CF_WORKER_ZONE_HAS_PROXIED=1
  fi
}

cloudflare_register_target_state() {
  local proxied=$1
  local zone_id=$2
  CF_TARGET_COUNT=$((CF_TARGET_COUNT + 1))
  if [[ $proxied == true ]]; then
    CF_PROXIED_TARGET_COUNT=$((CF_PROXIED_TARGET_COUNT + 1))
    CF_ANY_PROXIED=1
    cloudflare_mark_zone_proxied "$zone_id"
  fi
}

cloudflare_extract_caa_fields_or_die() {
  local index=$1
  local flat=$CF_DNS_QUERY_FLAT
  local flags tag value content re_quoted re_bare

  flags=$(json_path_value "$flat" "/result/$index/data/flags" 2>/dev/null || true)
  tag=$(json_path_value "$flat" "/result/$index/data/tag" 2>/dev/null || true)
  value=$(json_path_value "$flat" "/result/$index/data/value" 2>/dev/null || true)

  if [[ -z $tag || -z $flags ]]; then
    content=${CF_DNS_QUERY_CONTENTS[$index]}
    re_quoted='^([0-9]+)[[:space:]]+([A-Za-z0-9_-]+)[[:space:]]+"([^"]*)"[[:space:]]*$'
    re_bare='^([0-9]+)[[:space:]]+([A-Za-z0-9_-]+)[[:space:]]+([^[:space:]]+)[[:space:]]*$'
    if [[ $content =~ $re_quoted || $content =~ $re_bare ]]; then
      flags=${BASH_REMATCH[1]}
      tag=${BASH_REMATCH[2]}
      value=${BASH_REMATCH[3]}
    else
      die_unavailable 'E_CLOUDFLARE_CAA' "Cloudflare returned a CAA record with unrecognized data/content encoding at index $index"
    fi
  fi

  [[ $flags =~ ^[0-9]+$ ]] || die_unavailable 'E_CLOUDFLARE_CAA' 'Cloudflare CAA record has invalid flags'
  [[ -n $tag ]] || die_unavailable 'E_CLOUDFLARE_CAA' 'Cloudflare CAA record is missing a tag'
  CF_CAA_FLAGS=$flags
  CF_CAA_TAG=$(printf '%s' "$tag" | tr '[:upper:]' '[:lower:]')
  CF_CAA_VALUE=$value
}

cloudflare_caa_value_ca_domain() {
  local value=$1
  local ca
  ca=${value%%;*}
  ca=$(printf '%s' "$ca" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' | tr '[:upper:]' '[:lower:]')
  while [[ $ca == *. ]]; do
    ca=${ca%.}
  done
  printf '%s' "$ca"
}

cloudflare_process_caa_rrset_or_die() {
  local owner=$1
  local wildcard=$2
  local ca_identity=$3
  local index critical selected_values='' issue_values='' issuewild_values='' issue_count=0 issuewild_count=0 ca allowed=0 line

  for ((index = 0; index < CF_DNS_QUERY_COUNT; index++)); do
    cloudflare_extract_caa_fields_or_die "$index"
    critical=0
    if ((((10#$CF_CAA_FLAGS) & 128) != 0 || ((10#$CF_CAA_FLAGS) & 1) != 0)); then
      critical=1
    fi
    case $CF_CAA_TAG in
      issue)
        issue_count=$((issue_count + 1))
        issue_values+="$CF_CAA_VALUE"$'\n'
        ;;
      issuewild)
        issuewild_count=$((issuewild_count + 1))
        issuewild_values+="$CF_CAA_VALUE"$'\n'
        ;;
      iodef|issuemail|issuevmc)
        ;;
      *)
        if ((critical)); then
          die_input 'E_CLOUDFLARE_CAA' "CAA record at $owner contains critical unknown tag $CF_CAA_TAG"
        fi
        ;;
    esac
  done

  if [[ -z $ca_identity ]]; then
    if ((issue_count > 0 || issuewild_count > 0)); then
      log_verbose "CAA issuance restrictions exist at $owner, but the custom ACME CA identity is not a public CAA identity"
    fi
    return 0
  fi

  if [[ $wildcard == 1 && $issuewild_count -gt 0 ]]; then
    selected_values=$issuewild_values
  else
    selected_values=$issue_values
  fi
  if [[ -z $selected_values ]]; then
    log_verbose "CAA RRset at $owner contains no applicable issue restriction"
    return 0
  fi

  local parameterized=0
  while IFS= read -r line; do
    [[ -n $line ]] || continue
    ca=$(cloudflare_caa_value_ca_domain "$line")
    if [[ $ca == "$ca_identity" ]]; then
      # RFC 8657 parameters (accounturi, validationmethods, ...) restrict the
      # authorization to a specific account or validation method. The
      # installer cannot evaluate its own ACME account binding, so a
      # parameterized match is not proof of authorization — fail closed
      # with an actionable message instead of letting the ACME CA reject
      # the order later with an inscrutable error.
      if [[ $line == *\;* ]]; then
        parameterized=1
      else
        allowed=1
        break
      fi
    fi
  done <<<"$selected_values"

  if ((parameterized)) && ((allowed == 0)); then
    die_input 'E_CLOUDFLARE_CAA' "CAA records at $owner authorize $ca_identity only with account/method parameters the installer cannot evaluate; either bind this ACME account in the CAA record or remove the parameters"
  fi
  if ((allowed == 0)); then
    die_input 'E_CLOUDFLARE_CAA' "CAA records at $owner do not authorize ACME CA identity $ca_identity"
  fi
  log_verbose "CAA records at $owner authorize $ca_identity"
}

cloudflare_inspect_caa_for_name_or_die() {
  local zone_id=$1
  local zone_domain=$2
  local hostname=$3
  local wildcard=$4
  local current=$hostname
  local ca_identity=''

  local acme_rest acme_hostport acme_host
  acme_rest=${OPENFLARE_ACME_CA_SERVER#https://}
  acme_hostport=${acme_rest%%/*}
  acme_host=${acme_hostport%%:*}
  case $acme_host in
    acme-v02.api.letsencrypt.org|acme-staging-v02.api.letsencrypt.org)
      ca_identity=letsencrypt.org
      ;;
  esac

  while :; do
    cloudflare_query_dns_type_or_die "$zone_id" CAA "$current"
    if ((CF_DNS_QUERY_COUNT > 0)); then
      cloudflare_process_caa_rrset_or_die "$current" "$wildcard" "$ca_identity"
      return 0
    fi
    [[ $current == "$zone_domain" ]] && break
    [[ $current == *.* ]] || break
    current=${current#*.}
  done
  log_verbose "no restricting CAA RRset found for $hostname"
}

cloudflare_ssl_capable_api_request() {
  local path=$1
  local output=$2

  if cloudflare_api_request "$OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN" GET "$path" "$output"; then
    case $CF_HTTP_STATUS in
      401|403)
        log_verbose 'zone token cannot read SSL state; trying DNS token before failing closed'
        ;;
      *)
        return 0
        ;;
    esac
  fi
  cloudflare_api_request "$OPENFLARE_CLOUDFLARE_DNS_API_TOKEN" GET "$path" "$output"
}

cloudflare_check_universal_ssl_or_die() {
  local zone_id=$1
  local zone_name=$2
  local body="$INSTALLER_TMPDIR/cloudflare-ussl-$zone_id.json"
  local flat="$INSTALLER_TMPDIR/cloudflare-ussl-$zone_id.flat"
  local packs_body="$INSTALLER_TMPDIR/cloudflare-certpacks-$zone_id.json"
  local packs_flat="$INSTALLER_TMPDIR/cloudflare-certpacks-$zone_id.flat"
  local enabled count index type status statuses='' active=0

  if ! cloudflare_ssl_capable_api_request "/zones/$zone_id/ssl/universal/settings" "$body"; then
    die_unavailable 'E_CLOUDFLARE_API' "unable to reach Cloudflare API while reading Universal SSL settings for $zone_name"
  fi
  cloudflare_response_flat_or_die "$body" "Universal SSL settings lookup for $zone_name" "$flat" 'SSL and Certificates Read; manual verification of Universal SSL is needed if unavailable'
  enabled=$(json_path_value "$flat" '/result/enabled' 2>/dev/null || true)
  [[ $enabled == true ]] || \
    die_input 'E_CLOUDFLARE_SSL' "Universal SSL is not enabled for proxied zone $zone_name"

  if ! cloudflare_ssl_capable_api_request "/zones/$zone_id/ssl/certificate_packs?status=all&per_page=50" "$packs_body"; then
    die_unavailable 'E_CLOUDFLARE_API' "unable to reach Cloudflare API while reading certificate packs for $zone_name"
  fi
  cloudflare_response_flat_or_die "$packs_body" "certificate pack lookup for $zone_name" "$packs_flat" 'SSL and Certificates Read; manual verification of Universal SSL certificate state is needed if unavailable'

  count=$(json_array_count "$packs_flat" '/result')
  for ((index = 0; index < count; index++)); do
    type=$(json_path_value "$packs_flat" "/result/$index/type" 2>/dev/null || true)
    status=$(json_path_value "$packs_flat" "/result/$index/status" 2>/dev/null || true)
    [[ -n $status ]] && statuses+="$type:$status "
    if [[ $type == universal && $status == active ]]; then
      active=1
    fi
  done
  ((active)) || \
    die_input 'E_CLOUDFLARE_SSL' "no active Universal SSL certificate pack is proven for proxied zone $zone_name (${statuses:-none returned})"
}

cloudflare_check_ssl_mode_or_die() {
  local zone_id=$1
  local zone_name=$2
  local body="$INSTALLER_TMPDIR/cloudflare-sslmode-$zone_id.json"
  local flat="$INSTALLER_TMPDIR/cloudflare-sslmode-$zone_id.flat"
  local value

  if ! cloudflare_ssl_capable_api_request "/zones/$zone_id/settings/ssl" "$body"; then
    die_unavailable 'E_CLOUDFLARE_API' "unable to reach Cloudflare API while reading SSL mode for $zone_name"
  fi
  cloudflare_response_flat_or_die "$body" "SSL mode lookup for $zone_name" "$flat" 'Zone Settings Read or SSL and Certificates Read; manual verification of Full (strict) mode is needed if unavailable'
  value=$(json_path_value "$flat" '/result/value' 2>/dev/null || true)
  [[ -n $value ]] || die_unavailable 'E_CLOUDFLARE_SSL' "Cloudflare did not expose an SSL mode for $zone_name"
  [[ $value == strict ]] || \
    die_input 'E_CLOUDFLARE_SSL' "Cloudflare SSL/TLS mode for zone $zone_name is $value; Full (strict) is required in every mode (set it under SSL/TLS > Overview)"
}

cloudflare_fetch_edge_ip_ranges_or_die() {
  local url line trimmed normalized prefix existing found is_v6 count_v4=0 count_v6=0
  local -a urls=(
    'https://www.cloudflare.com/ips-v4'
    'https://www.cloudflare.com/ips-v6'
  )
  # Pinned expected Cloudflare edge ranges (the ranges published at
  # www.cloudflare.com/ips-v4 and ips-v6; refresh this list when Cloudflare
  # publishes new ranges). Fetched ranges become Traefik forwardedHeaders
  # trustedIPs, so syntax validation alone is not enough: a hostile or
  # corrupted fetch response could otherwise install an attacker-chosen CIDR
  # (down to a single /32 or /128 host) as a trusted forwarding-header proxy
  # and let direct-to-origin connections from that range spoof
  # X-Forwarded-For client IPs. Every fetched range must therefore be a
  # member of this pinned set, duplicates are refused, and the distinct
  # pinned counts must clear a floor (10 IPv4 / 5 IPv6 of the 15 / 7 pinned)
  # so a truncated response cannot shrink the trusted set to a token entry.
  # Prefix floors match the downstream client-IP contract (/8 IPv4, /16 IPv6).
  local -a expected_v4=(
    '173.245.48.0/20' '103.21.244.0/22' '103.22.200.0/22' '103.31.4.0/22'
    '141.101.64.0/18' '108.162.192.0/18' '190.93.240.0/20' '188.114.96.0/20'
    '197.234.240.0/22' '198.41.128.0/17' '162.158.0.0/15' '104.16.0.0/13'
    '104.24.0.0/14' '172.64.0.0/13' '131.0.72.0/22'
  )
  local -a expected_v6=(
    '2400:cb00::/32' '2606:4700::/32' '2803:f800::/32' '2405:b500::/32'
    '2405:8100::/32' '2a06:98c0::/29' '2c0f:f248::/32'
  )
  local -a expected=()
  local min_count_v4=10 min_count_v6=5
  local range_file="$INSTALLER_TMPDIR/cloudflare-ip-ranges.txt"

  INSTALLER_TRAEFIK_TRUSTED_IPS=()
  for url in "${urls[@]}"; do
    is_v6=0
    case $url in
      *ips-v6*) is_v6=1 ;;
    esac
    local range_rc=0
    installer_curl_download_capped "$url" "$range_file" 16384 \
      "$INSTALLER_TMPDIR/cloudflare-ip-ranges.err" curl \
      -fsS --connect-timeout 5 --max-time 15 --max-filesize 16384 || range_rc=$?
    if ((range_rc == 63)); then
      die_unavailable 'E_CLOUDFLARE_IP_RANGES' "Cloudflare edge IP ranges from $url exceeded the 16 KiB installer bound"
    fi
    if ((range_rc != 0)); then
      die_unavailable 'E_CLOUDFLARE_IP_RANGES' "unable to fetch Cloudflare edge IP ranges from $url"
    fi
    while IFS= read -r line || [[ -n $line ]]; do
      trimmed=$(printf '%s' "$line" | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
      [[ -n $trimmed ]] || continue
      validate_trusted_proxy_cidr_or_die "$trimmed"
      prefix=${trimmed##*/}
      if ((is_v6)); then
        [[ $trimmed == *:* ]] || \
          die_unavailable 'E_CLOUDFLARE_IP_RANGES' "fetched Cloudflare IPv6 edge range list contained a non-IPv6 CIDR: $trimmed"
        ((10#$prefix >= 16)) || \
          die_unavailable 'E_CLOUDFLARE_IP_RANGES' "refusing over-broad fetched Cloudflare edge IPv6 range: $trimmed"
        normalized=$(printf '%s' "$trimmed" | tr '[:upper:]' '[:lower:]')
        expected=("${expected_v6[@]}")
      else
        [[ $trimmed != *:* ]] || \
          die_unavailable 'E_CLOUDFLARE_IP_RANGES' "fetched Cloudflare IPv4 edge range list contained an IPv6 CIDR: $trimmed"
        ((10#$prefix >= 8)) || \
          die_unavailable 'E_CLOUDFLARE_IP_RANGES' "refusing over-broad fetched Cloudflare edge IPv4 range: $trimmed"
        normalized=$trimmed
        expected=("${expected_v4[@]}")
      fi
      found=0
      for existing in "${expected[@]}"; do
        if [[ $existing == "$normalized" ]]; then
          found=1
          break
        fi
      done
      ((found)) || \
        die_unavailable 'E_CLOUDFLARE_IP_RANGES' "fetched Cloudflare edge range $normalized is not in the pinned expected Cloudflare range set; refusing to trust it as a forwarded-headers proxy"
      if ((${#INSTALLER_TRAEFIK_TRUSTED_IPS[@]} > 0)); then
        for existing in "${INSTALLER_TRAEFIK_TRUSTED_IPS[@]}"; do
          [[ $existing != "$normalized" ]] || \
            die_unavailable 'E_CLOUDFLARE_IP_RANGES' "duplicate fetched Cloudflare edge range: $normalized"
        done
      fi
      if ((is_v6)); then
        count_v6=$((count_v6 + 1))
      else
        count_v4=$((count_v4 + 1))
      fi
      INSTALLER_TRAEFIK_TRUSTED_IPS+=("$normalized")
    done <"$range_file"
  done

  if ((count_v4 < min_count_v4 || count_v6 < min_count_v6)); then
    die_unavailable 'E_CLOUDFLARE_IP_RANGES' "Cloudflare edge IP range response was incomplete: got $count_v4 IPv4 and $count_v6 IPv6 pinned ranges, expected at least $min_count_v4 IPv4 and $min_count_v6 IPv6"
  fi
  log_verbose "loaded ${#INSTALLER_TRAEFIK_TRUSTED_IPS[@]} Cloudflare trusted proxy CIDRs"
}

cloudflare_finalize_proxy_mode_or_die() {
  if ((CF_PROXIED_TARGET_COUNT == 0)); then
    INSTALLER_CLOUDFLARE_EDGE_MODE=dns-only
    INSTALLER_TRAEFIK_TRUSTED_IPS=()
  elif ((CF_PROXIED_TARGET_COUNT == CF_TARGET_COUNT)); then
    INSTALLER_CLOUDFLARE_EDGE_MODE=proxied
    cloudflare_fetch_edge_ip_ranges_or_die
  else
    INSTALLER_CLOUDFLARE_EDGE_MODE=mixed
    cloudflare_fetch_edge_ip_ranges_or_die
  fi
  log_verbose "Cloudflare edge mode: $INSTALLER_CLOUDFLARE_EDGE_MODE"
}

# /user/tokens/verify does not reliably expose policy details, and even a
# policy named "DNS Write" is not zone-scoped endpoint evidence. ACME will
# otherwise be the first real write. Prove the permission against every zone
# that can participate in certificate issuance with a random TXT probe, then
# delete that probe before continuing. The probe name is random and unique to
# this run, so any exact-name record observed after an ambiguous response is
# installer-owned cleanup state rather than operator data.
cloudflare_write_probe_create_or_die() {
  local zone_id=$1
  local name=$2
  local content=$3
  local body_file="$INSTALLER_TMPDIR/cloudflare-write-probe-create.json"
  local response="$INSTALLER_TMPDIR/cloudflare-write-probe-create-response.json"
  local flat="$INSTALLER_TMPDIR/cloudflare-write-probe-create-response.flat"
  local attempt ambiguous sleep_seconds record_id

  printf '{"type":"TXT","name":"%s","content":"%s","ttl":120}\n' "$name" "$content" >"$body_file"
  for ((attempt = 1; attempt <= 3; attempt++)); do
    ambiguous=0
    if cloudflare_api_request "$OPENFLARE_CLOUDFLARE_DNS_API_TOKEN" POST \
      "/zones/$zone_id/dns_records" "$response" "$body_file"; then
      case $CF_HTTP_STATUS in
        429|5[0-9][0-9])
          ambiguous=1
          ;;
        *)
          cloudflare_response_flat_or_die "$response" "creation of DNS write-permission probe $name" "$flat" 'DNS Write'
          record_id=$(json_path_value "$flat" '/result/id' 2>/dev/null || true)
          [[ $record_id =~ ^[0-9a-f]{32}$ ]] || \
            die_unavailable 'E_CLOUDFLARE_API' "Cloudflare did not return a valid id for DNS write-permission probe $name"
          CF_WRITE_PROBE_RECORD_ID=$record_id
          return 0
          ;;
      esac
    else
      ambiguous=1
    fi

    ((ambiguous == 1)) || die_input 'E_CLOUDFLARE_DNS' 'internal write-probe retry state error'
    cloudflare_query_dns_type_or_die "$zone_id" TXT "$name"
    case $CF_DNS_QUERY_COUNT in
      0)
        ;;
      1)
        CF_WRITE_PROBE_RECORD_ID=${CF_DNS_QUERY_IDS[0]}
        return 0
        ;;
      *)
        die_input 'E_CLOUDFLARE_DNS' "multiple TXT records exist for unique write-permission probe $name; refusing to guess cleanup ownership"
        ;;
    esac
    if ((attempt < 3)); then
      sleep_seconds=$((1 << (attempt - 1)))
      log_verbose "DNS write-permission probe create ambiguous after attempt $attempt/3; retrying in ${sleep_seconds}s"
      sleep "$sleep_seconds"
    fi
  done

  die_unavailable 'E_CLOUDFLARE_API' "unable to create DNS write-permission probe $name after 3 attempts"
}

cloudflare_write_probe_delete_or_die() {
  local zone_id=$1
  local name=$2
  local record_id=$3
  local response="$INSTALLER_TMPDIR/cloudflare-write-probe-delete-response.json"
  local flat="$INSTALLER_TMPDIR/cloudflare-write-probe-delete-response.flat"
  local attempt ambiguous sleep_seconds delete_id=$record_id

  for ((attempt = 1; attempt <= 3; attempt++)); do
    ambiguous=0
    if cloudflare_api_request "$OPENFLARE_CLOUDFLARE_DNS_API_TOKEN" DELETE \
      "/zones/$zone_id/dns_records/$delete_id" "$response"; then
      case $CF_HTTP_STATUS in
        # 404 is ambiguous for this unique probe as well as 429/5xx: the
        # create/delete may have been applied but not yet be visible to every
        # Cloudflare API edge. Re-read the exact random name before deciding.
        404|429|5[0-9][0-9])
          ambiguous=1
          ;;
        *)
          cloudflare_response_flat_or_die "$response" "deletion of DNS write-permission probe $name; manual cleanup of record id $delete_id may be required" "$flat" 'DNS Write'
          return 0
          ;;
      esac
    else
      ambiguous=1
    fi

    ((ambiguous == 1)) || die_input 'E_CLOUDFLARE_DNS' 'internal write-probe cleanup retry state error'
    cloudflare_query_dns_type_or_die "$zone_id" TXT "$name"
    case $CF_DNS_QUERY_COUNT in
      0)
        return 0
        ;;
      1)
        delete_id=${CF_DNS_QUERY_IDS[0]}
        ;;
      *)
        die_input 'E_CLOUDFLARE_DNS' "multiple TXT records exist for unique write-permission probe $name; refusing to guess cleanup ownership"
        ;;
    esac
    if ((attempt < 3)); then
      sleep_seconds=$((1 << (attempt - 1)))
      log_verbose "DNS write-permission probe delete ambiguous after attempt $attempt/3; retrying in ${sleep_seconds}s"
      sleep "$sleep_seconds"
    fi
  done

  die_unavailable 'E_CLOUDFLARE_API' "unable to delete DNS write-permission probe $name after 3 attempts; remove record id $delete_id manually if it remains"
}

cloudflare_verify_zone_dns_write_permission_or_die() {
  local zone_id=$1
  local zone_name=$2
  local probe_name probe_content record_id

  probe_name="_ofw-$(random_hex 8).$zone_name"
  probe_content="openflare-write-probe-$(random_hex 16)"
  cloudflare_write_probe_create_or_die "$zone_id" "$probe_name" "$probe_content"
  record_id=$CF_WRITE_PROBE_RECORD_ID
  cloudflare_write_probe_delete_or_die "$zone_id" "$probe_name" "$record_id"
  log_verbose "DNS Write permission proven in zone $zone_name with a created+deleted TXT probe"
}

cloudflare_verify_dns_write_permission_or_die() {
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info 'dry-run: would prove Cloudflare DNS Write permission with a disposable TXT record in each certificate zone'
    return 0
  fi

  cloudflare_verify_zone_dns_write_permission_or_die "$CF_WORKER_ZONE_ID" "$CF_WORKER_ZONE_NAME"
  if [[ $CF_BASE_ZONE_ID != "$CF_WORKER_ZONE_ID" ]]; then
    cloudflare_verify_zone_dns_write_permission_or_die "$CF_BASE_ZONE_ID" "$CF_BASE_ZONE_NAME"
  fi
}

cloudflare_zone_records_ssl_hook() {
  CF_ANY_PROXIED=0
  CF_TARGET_COUNT=0
  CF_PROXIED_TARGET_COUNT=0
  CF_BASE_ZONE_HAS_PROXIED=0
  CF_WORKER_ZONE_HAS_PROXIED=0

  cloudflare_lookup_zones_or_die
  # Desired-state planning is deliberately read-only. The traffic-bearing A
  # record mutation is deferred until after release checkout, compose rendering,
  # static validation, and image pull have all succeeded.
  cloudflare_plan_wildcard_or_die
  cloudflare_verify_dns_write_permission_or_die
  cloudflare_register_target_state "$CF_WILDCARD_PROXIED" "$CF_WORKER_ZONE_ID"

  cloudflare_inspect_exact_host_or_die "$OPENFLARE_CONSOLE_HOST"
  CF_CONSOLE_PROXIED=$CF_HOST_EFFECTIVE_PROXIED
  CF_CONSOLE_DNS_SOURCE=$CF_HOST_EFFECTIVE_SOURCE
  cloudflare_register_target_state "$CF_CONSOLE_PROXIED" "$CF_HOST_EFFECTIVE_ZONE_ID"

  CF_API_PROXIED=false
  CF_API_DNS_SOURCE=disabled
  if [[ -n ${OPENFLARE_API_HOST:-} ]]; then
    cloudflare_inspect_exact_host_or_die "$OPENFLARE_API_HOST"
    CF_API_PROXIED=$CF_HOST_EFFECTIVE_PROXIED
    CF_API_DNS_SOURCE=$CF_HOST_EFFECTIVE_SOURCE
    cloudflare_register_target_state "$CF_API_PROXIED" "$CF_HOST_EFFECTIVE_ZONE_ID"
  fi

  CF_BUILD_REGISTRY_PROXIED=false
  CF_BUILD_REGISTRY_DNS_SOURCE=disabled
  if [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]]; then
    cloudflare_inspect_exact_host_or_die "$PLANE_BUILD_REGISTRY_HOST"
    CF_BUILD_REGISTRY_PROXIED=$CF_HOST_EFFECTIVE_PROXIED
    CF_BUILD_REGISTRY_DNS_SOURCE=$CF_HOST_EFFECTIVE_SOURCE
    cloudflare_register_target_state "$CF_BUILD_REGISTRY_PROXIED" "$CF_HOST_EFFECTIVE_ZONE_ID"
  fi

  cloudflare_inspect_caa_for_name_or_die \
    "$CF_WORKER_ZONE_ID" "$CF_WORKER_ZONE_NAME" "*.$OPENFLARE_WORKER_BASE_DOMAIN" 1

  cloudflare_host_zone_context_or_die "$OPENFLARE_CONSOLE_HOST"
  cloudflare_inspect_caa_for_name_or_die \
    "$CF_HOST_ZONE_ID" "$CF_HOST_ZONE_NAME" "$OPENFLARE_CONSOLE_HOST" 0
  if [[ -n ${OPENFLARE_API_HOST:-} ]]; then
    cloudflare_host_zone_context_or_die "$OPENFLARE_API_HOST"
    cloudflare_inspect_caa_for_name_or_die \
      "$CF_HOST_ZONE_ID" "$CF_HOST_ZONE_NAME" "$OPENFLARE_API_HOST" 0
  fi
  if [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]]; then
    cloudflare_host_zone_context_or_die "$PLANE_BUILD_REGISTRY_HOST"
    cloudflare_inspect_caa_for_name_or_die \
      "$CF_HOST_ZONE_ID" "$CF_HOST_ZONE_NAME" "$PLANE_BUILD_REGISTRY_HOST" 0
  fi

  cloudflare_finalize_proxy_mode_or_die
  # Full (strict) is required for every install, DNS-only included: it has no
  # effect on grey-cloud records, and having it set up front keeps a later
  # switch to proxied a one-step change. Universal SSL is only needed once a
  # zone actually carries proxied records.
  if [[ ${INSTALLER_SKIP_CLOUDFLARE_SSL_CHECK:-0} == 1 ]]; then
    log_warn 'CLOUDFLARE_SSL_CHECK_SKIPPED: operator attests Universal SSL is enabled/active and SSL/TLS mode is Full (strict)'
  else
    if [[ ${CF_WORKER_ZONE_HAS_PROXIED:-0} == 1 ]]; then
      cloudflare_check_universal_ssl_or_die "$CF_WORKER_ZONE_ID" "$CF_WORKER_ZONE_NAME"
    fi
    cloudflare_check_ssl_mode_or_die "$CF_WORKER_ZONE_ID" "$CF_WORKER_ZONE_NAME"
    if [[ $CF_BASE_ZONE_ID != "$CF_WORKER_ZONE_ID" ]]; then
      if [[ ${CF_BASE_ZONE_HAS_PROXIED:-0} == 1 ]]; then
        cloudflare_check_universal_ssl_or_die "$CF_BASE_ZONE_ID" "$CF_BASE_ZONE_NAME"
      fi
      cloudflare_check_ssl_mode_or_die "$CF_BASE_ZONE_ID" "$CF_BASE_ZONE_NAME"
    elif [[ ${CF_BASE_ZONE_HAS_PROXIED:-0} == 1 && ${CF_WORKER_ZONE_HAS_PROXIED:-0} != 1 ]]; then
      # Shared zone where only the base-zone marker was set (exact management record).
      cloudflare_check_universal_ssl_or_die "$CF_BASE_ZONE_ID" "$CF_BASE_ZONE_NAME"
    fi
  fi
}

cloudflare_doh_query_a_or_die() {
  local name=$1
  local body=$2
  local flat=$3
  local encoded url status err curl_rc=0
  encoded=$(urlencode "$name")
  url="https://cloudflare-dns.com/dns-query?name=$encoded&type=A"
  err="$INSTALLER_TMPDIR/dns-query.err"

  status=$(installer_curl_download_capped "$url" "$body" 262144 "$err" curl \
    -sS -w '%{http_code}' --connect-timeout 5 --max-time 12 \
    --max-filesize 262144 --header 'accept: application/dns-json') || curl_rc=$?
  if ((curl_rc == 63)); then
    die_unavailable 'E_DNS_PROBE' "recursive DNS response for $name exceeded the 256 KiB installer bound"
  fi
  if ((curl_rc != 0)); then
    die_unavailable 'E_DNS_PROBE' "unable to reach public recursive DNS resolver while probing $name"
  fi
  [[ $status == 200 ]] || \
    die_unavailable 'E_DNS_PROBE' "recursive DNS resolver returned HTTP $status while probing $name"
  json_flatten_file_or_die "$body" "$flat" "recursive DNS response for $name"
}


cloudflare_ipv4_to_uint_or_die() {
  local address=$1
  local o1 o2 o3 o4
  ipv4_syntax_valid "$address" || die_input 'E_DNS_PROBE' "invalid IPv4 answer: $address"
  IFS=. read -r o1 o2 o3 o4 <<<"$address"
  printf '%s' $((o1 * 16777216 + o2 * 65536 + o3 * 256 + o4))
}

cloudflare_ipv4_in_cidr() {
  local address=$1
  local cidr=$2
  local network prefix host_bits divisor address_uint network_uint
  [[ $cidr == */* && $cidr != *:* ]] || return 1
  network=${cidr%%/*}
  prefix=${cidr#*/}
  ipv4_syntax_valid "$network" || return 1
  [[ $prefix =~ ^[0-9]+$ ]] && ((10#$prefix >= 1 && 10#$prefix <= 32)) || return 1
  host_bits=$((32 - 10#$prefix))
  divisor=$((1 << host_bits))
  address_uint=$(cloudflare_ipv4_to_uint_or_die "$address")
  network_uint=$(cloudflare_ipv4_to_uint_or_die "$network")
  ((address_uint / divisor == network_uint / divisor))
}

cloudflare_ipv4_in_edge_ranges() {
  local address=$1
  local cidr
  for cidr in "${INSTALLER_TRAEFIK_TRUSTED_IPS[@]}"; do
    [[ $cidr == *:* ]] && continue
    cloudflare_ipv4_in_cidr "$address" "$cidr" && return 0
  done
  return 1
}

cloudflare_validate_dns_answer_or_die() {
  local flat=$1
  local name=$2
  local proxied=$3
  local source=$4
  local status answer_count index type data a_count=0 mismatch=0 origin_visible=0 edge_visible=0

  status=$(json_path_value "$flat" '/Status' 2>/dev/null || true)
  [[ $status =~ ^[0-9]+$ ]] || \
    die_unavailable 'E_DNS_PROBE' "recursive DNS response for $name did not expose a numeric Status"
  ((status == 0)) || \
    die_input 'E_DNS_PROBE' "$name recursive resolution failed with DNS status $status ($source)"

  answer_count=0
  if json_path_exists "$flat" '/Answer'; then
    answer_count=$(json_array_count "$flat" '/Answer')
  fi
  for ((index = 0; index < answer_count; index++)); do
    type=$(json_path_value "$flat" "/Answer/$index/type" 2>/dev/null || true)
    data=$(json_path_value "$flat" "/Answer/$index/data" 2>/dev/null || true)
    case $type in
      1)
        a_count=$((a_count + 1))
        if [[ $data == "$OPENFLARE_PUBLIC_IPV4" ]]; then
          origin_visible=1
        elif [[ $proxied == true ]] && cloudflare_ipv4_in_edge_ranges "$data"; then
          edge_visible=1
        else
          mismatch=1
        fi
        ;;
      5)
        die_input 'E_DNS_PROBE' "$name resolves through a CNAME; direct A-record resolution is required"
        ;;
    esac
  done

  if [[ $proxied == true ]]; then
    ((${#INSTALLER_TRAEFIK_TRUSTED_IPS[@]} > 0)) || \
      die_unavailable 'E_DNS_PROBE' 'proxied DNS validation requires the fetched Cloudflare edge IPv4 ranges'
    ((a_count > 0)) || die_input 'E_DNS_PROBE' "$name does not publicly resolve although Cloudflare API marks it proxied"
    ((origin_visible == 0)) || \
      die_input 'E_DNS_PROBE' "$name publicly resolves to the origin IPv4 although Cloudflare API marks it proxied; edge state is inconsistent or stale"
    ((mismatch == 0 && edge_visible == 1)) || \
      die_input 'E_DNS_PROBE' "$name does not resolve within the fetched Cloudflare edge IPv4 ranges in proxied mode"
    log_verbose "proxied DNS probe for $name: Cloudflare API is authoritative for origin content; recursive probe only proves edge visibility"
  else
    ((a_count > 0)) || die_input 'E_DNS_PROBE' "$name has no public A answer in DNS-only mode"
    ((mismatch == 0 && origin_visible == 1)) || \
      die_input 'E_DNS_PROBE' "$name does not resolve exactly to public IPv4 $OPENFLARE_PUBLIC_IPV4 in DNS-only mode"
  fi
}

cloudflare_dig_authoritative_probe() {
  local name=$1
  local proxied=$2
  local name_servers=$3
  local ns output ip found=0 mismatch=0 origin_visible=0 edge_visible=0 count=0

  command_exists dig || return 1
  while IFS= read -r ns; do
    [[ -n $ns ]] || continue
    # Defense in depth: zone lookup already validates every entry, but never
    # hand dig a server value that is not a plain hostname or IPv4 literal.
    cloudflare_name_server_syntax_valid "$ns" || continue
    output=$(dig @"$ns" +time=3 +tries=1 +noall +answer "$name" A 2>/dev/null) || continue
    [[ -n $output ]] || continue
    found=1
    while IFS= read -r ip; do
      [[ -n $ip ]] || continue
      count=$((count + 1))
      ipv4_syntax_valid "$ip" || return 2
      if [[ $ip == "$OPENFLARE_PUBLIC_IPV4" ]]; then
        origin_visible=1
      elif [[ $proxied == true ]] && cloudflare_ipv4_in_edge_ranges "$ip"; then
        edge_visible=1
      else
        mismatch=1
      fi
    done < <(printf '%s\n' "$output" | awk '$4 == "A" {print $5}')
    break
  done <<<"$name_servers"

  ((found)) || return 1
  if [[ $proxied == true ]]; then
    ((count > 0 && origin_visible == 0 && mismatch == 0 && edge_visible == 1)) || return 2
  else
    ((count > 0 && mismatch == 0 && origin_visible == 1)) || return 2
  fi
  return 0
}

# Probes one DNS name with bounded propagation polling. Freshly mutated
# records need time to reach authoritative nameservers and recursive caches,
# so both probes retry a few times instead of treating the first inconsistent
# answer as final. Once the attempts are exhausted the exact error semantics
# of the underlying probe are preserved byte-for-byte: the subshell-captured
# die message is replayed and the same exit status is reproduced.
cloudflare_probe_dns_name_or_die() {
  local name=$1
  local proxied=$2
  local name_servers=$3
  local probe_id="$$-$RANDOM"
  local body="$INSTALLER_TMPDIR/dns-probe-$probe_id.json"
  local flat="$INSTALLER_TMPDIR/dns-probe-$probe_id.flat"
  local validate_err="$INSTALLER_TMPDIR/dns-probe-$probe_id.err"
  local dig_rc=0 dig_attempt dig_max_attempts=4 dig_interval=2
  local attempt max_attempts=6 interval=5 probe_rc probe_status

  if command_exists dig; then
    dig_rc=1
    for ((dig_attempt = 1; dig_attempt <= dig_max_attempts; dig_attempt++)); do
      # The probe result is a status, not a fatal error: it must be captured
      # through a condition context so set -e does not abort the installer
      # before the polling loop can decide.
      if cloudflare_dig_authoritative_probe "$name" "$proxied" "$name_servers"; then
        dig_rc=0
      else
        dig_rc=$?
      fi
      ((dig_rc == 0)) && break
      if ((dig_attempt < dig_max_attempts)); then
        log_verbose "authoritative DNS probe for $name not yet consistent (attempt $dig_attempt/$dig_max_attempts); retrying in ${dig_interval}s"
        sleep "$dig_interval"
      fi
    done
    case $dig_rc in
      0) log_verbose "authoritative DNS probe passed for $name" ;;
      1) die_unavailable 'E_DNS_PROBE' "unable to obtain an authoritative A answer for $name from Cloudflare nameservers" ;;
      2) die_input 'E_DNS_PROBE' "authoritative A answer for $name is inconsistent with the validated Cloudflare record state" ;;
    esac
  else
    log_verbose 'dig is unavailable; Cloudflare API remains the authoritative record check and only recursive propagation is probed'
  fi

  probe_rc=1
  probe_status=1
  for ((attempt = 1; attempt <= max_attempts; attempt++)); do
    # Same set -e constraint as the authoritative probe: the subshell carries
    # the die-ing validation, so its status must be captured in a condition
    # context for the polling loop to survive individual failures.
    if (
      cloudflare_doh_query_a_or_die "$name" "$body" "$flat"
      cloudflare_validate_dns_answer_or_die "$flat" "$name" "$proxied" 'public recursive probe'
    ) 2>"$validate_err"; then
      probe_status=0
    else
      probe_status=$?
    fi
    if ((probe_status == 0)); then
      probe_rc=0
      break
    fi
    if ((attempt < max_attempts)); then
      log_verbose "recursive DNS probe for $name not yet consistent (attempt $attempt/$max_attempts); retrying in ${interval}s"
      sleep "$interval"
    fi
  done
  if ((probe_rc != 0)); then
    # Replay the final probe failure exactly as the underlying validation
    # produced it, preserving the precise error code, message, and exit status.
    cat "$validate_err" >&2
    exit "$probe_status"
  fi
}

dns_validation_hook() {
  local probe_name mutation_unapplied=0

  if [[ ${INSTALLER_SKIP_DNS_CHECK:-0} == 1 ]]; then
    INSTALLER_DNS_CHECK_SKIPPED=1
    log_warn 'DNS_CHECK_SKIPPED'
    return 0
  fi

  if [[ ${CF_WILDCARD_MUTATION_PENDING:-0} == 1 && ${CF_WILDCARD_MUTATION_DEFERRED:-0} != 1 ]]; then
    mutation_unapplied=1
  fi

  probe_name="install-probe-$(random_hex 4).$OPENFLARE_WORKER_BASE_DOMAIN"
  if [[ ${CF_WILDCARD_MUTATION_DEFERRED:-0} == 1 ]]; then
    log_info 'dry-run: skipping live wildcard DNS probes for the planned record mutation'
  elif ((mutation_unapplied)); then
    log_info 'wildcard DNS mutation is deliberately unapplied in this non-mutating stage; skipping live wildcard propagation probes'
  else
    cloudflare_probe_dns_name_or_die "$probe_name" "$CF_WILDCARD_PROXIED" "$CF_WORKER_ZONE_NAME_SERVERS"
  fi

  cloudflare_host_zone_context_or_die "$OPENFLARE_CONSOLE_HOST"
  if [[ ${CF_WILDCARD_MUTATION_DEFERRED:-0} == 1 && ${CF_CONSOLE_DNS_SOURCE:-} == wildcard ]]; then
    log_info 'dry-run: skipping live console DNS probe because it inherits the planned wildcard record'
  elif ((mutation_unapplied)) && [[ ${CF_CONSOLE_DNS_SOURCE:-} == wildcard ]]; then
    log_info 'skipping live console DNS probe because it inherits the deliberately unapplied wildcard mutation'
  else
    cloudflare_probe_dns_name_or_die "$OPENFLARE_CONSOLE_HOST" "$CF_CONSOLE_PROXIED" "$CF_HOST_ZONE_NAME_SERVERS"
  fi
  if [[ -n ${OPENFLARE_API_HOST:-} ]]; then
    cloudflare_host_zone_context_or_die "$OPENFLARE_API_HOST"
    if [[ ${CF_WILDCARD_MUTATION_DEFERRED:-0} == 1 && ${CF_API_DNS_SOURCE:-} == wildcard ]]; then
      log_info 'dry-run: skipping live API DNS probe because it inherits the planned wildcard record'
    elif ((mutation_unapplied)) && [[ ${CF_API_DNS_SOURCE:-} == wildcard ]]; then
      log_info 'skipping live API DNS probe because it inherits the deliberately unapplied wildcard mutation'
    else
      cloudflare_probe_dns_name_or_die "$OPENFLARE_API_HOST" "$CF_API_PROXIED" "$CF_HOST_ZONE_NAME_SERVERS"
    fi
  fi
  if [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]]; then
    cloudflare_host_zone_context_or_die "$PLANE_BUILD_REGISTRY_HOST"
    if [[ ${CF_WILDCARD_MUTATION_DEFERRED:-0} == 1 && ${CF_BUILD_REGISTRY_DNS_SOURCE:-} == wildcard ]]; then
      log_info 'dry-run: skipping live build registry DNS probe because it inherits the planned wildcard record'
    elif ((mutation_unapplied)) && [[ ${CF_BUILD_REGISTRY_DNS_SOURCE:-} == wildcard ]]; then
      log_info 'skipping live build registry DNS probe because it inherits the deliberately unapplied wildcard mutation'
    else
      cloudflare_probe_dns_name_or_die "$PLANE_BUILD_REGISTRY_HOST" "$CF_BUILD_REGISTRY_PROXIED" "$CF_HOST_ZONE_NAME_SERVERS"
    fi
  fi
}
