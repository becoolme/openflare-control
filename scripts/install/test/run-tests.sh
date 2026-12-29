#!/usr/bin/env bash
# Focused unit tests for the bash installer foundation. These tests do not
# require Docker, root, Linux, Cloudflare, or the public network.

set -Eeuo pipefail
IFS=$'\n\t'
umask 077

TEST_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd -P)
INSTALLER_ROOT=$(cd -- "$TEST_DIR/../.." >/dev/null 2>&1 && pwd -P)
# shellcheck source=/dev/null
for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation hostbackup flow restorearchive cli; do
  . "$INSTALLER_ROOT/install/lib/$module.sh"
done

TEST_TMP=$(mktemp -d "${TMPDIR:-/tmp}/openflare-installer-test.XXXXXX")
trap 'rm -rf -- "$TEST_TMP" 2>/dev/null || true' EXIT

TESTS_RUN=0
TESTS_FAILED=0

test_begin() {
  TESTS_RUN=$((TESTS_RUN + 1))
  printf 'test %02d: %s\n' "$TESTS_RUN" "$1"
}

test_fail() {
  TESTS_FAILED=$((TESTS_FAILED + 1))
  printf '  FAIL: %s\n' "$1" >&2
}

assert_eq() {
  local expected=$1
  local actual=$2
  local label=$3
  if [[ $actual != "$expected" ]]; then
    test_fail "$label: expected [$expected], got [$actual]"
    return 1
  fi
}

assert_file_line() {
  local file=$1
  local line=$2
  if ! grep -Fqx -- "$line" "$file"; then
    test_fail "missing line in $file: $line"
    return 1
  fi
}

assert_content_line() {
  local content=$1
  local line=$2
  if ! printf '%s\n' "$content" | grep -Fqx -- "$line"; then
    test_fail "missing rendered line: $line"
    return 1
  fi
}

expect_failure_with() {
  local expected=$1
  shift
  local out="$TEST_TMP/expect.out"
  local err="$TEST_TMP/expect.err"
  local rc=0

  if ( trap - EXIT; "$@" ) >"$out" 2>"$err"; then
    test_fail "expected failure containing [$expected], but command succeeded"
    return 1
  else
    rc=$?
  fi
  if ! grep -Fq -- "$expected" "$err"; then
    test_fail "expected stderr containing [$expected]; rc=$rc stderr=$(cat "$err")"
    return 1
  fi
  return 0
}

file_mode() {
  # GNU stat (Linux) treats -f as filesystem stat and exits zero even for
  # file-mode queries, so -c must be tried first; BSD stat (macOS) lacks -c
  # entirely and falls through to the BSD-native -f form.
  if stat -c %a "$1" >/dev/null 2>&1; then
    stat -c %a "$1"
  else
    stat -f %Lp "$1"
  fi
}

sha256_hex() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

write_fake_ofctl_asset() {
  local dir=$1
  mkdir -p "$dir"
  cat >"$dir/ofctl" <<'EOF'
#!/bin/sh
printf 'FAKE_OFCTL:%s:%s\n' "${OPENFLARE_VERSION:-}" "$*"
EOF
  chmod 755 "$dir/ofctl"
}

reset_tracked_input_marks() {
  local var
  for var in \
    OPENFLARE_VERSION OPENFLARE_BASE_DOMAIN OPENFLARE_WORKER_BASE_DOMAIN \
    OPENFLARE_CONSOLE_HOST OPENFLARE_API_HOST OPENFLARE_ACME_EMAIL \
    OPENFLARE_ACME_CA_SERVER OPENFLARE_ACME_CA_CERTIFICATES OPENFLARE_ACME_CA_SERVER_NAME \
    TRAEFIK_LOG_LEVEL OPENFLARE_PUBLIC_IPV4 OPENFLARE_CREATE_DNS_RECORDS \
    OPENFLARE_ENABLE_UPDATER OPENFLARE_ENABLE_GIT_DEPLOY OPENFLARE_ENABLE_BUILDS \
    OPENFLARE_REGISTRY OPENFLARE_UPDATER_URL \
    PLANE_RESERVED_WORKER_LABELS OPENFLARE_BACKUP_AGE_RECIPIENTS OPENFLARE_BACKUP_ALLOW_PLAINTEXT \
    OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS \
    OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS \
    OPENFLARE_BACKUP_JOB_TIMEOUT_MS \
    OPENFLARE_GITHUB_WEBHOOK_HOST OPENFLARE_GITHUB_APP_ID \
    OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE OPENFLARE_GIT_RUNNER_ID OPENFLARE_GIT_RUNNER_COMMIT_STATUS \
    OPENFLARE_GIT_BUILDER_EGRESS OPENFLARE_GIT_BUILDER_CPUS OPENFLARE_GIT_BUILDER_MEMORY \
    OPENFLARE_GIT_BUILDER_PIDS_LIMIT OPENFLARE_GIT_BUILDER_TIMEOUT_MS OPENFLARE_GIT_VERIFY_PROBE \
    OPENFLARE_TRUST_MODE \
    OF_PORT WORKERS_DNS_PORT OF_TLS_BIND CONSOLE_PUBLIC_ORIGIN OPENFLARE_SCALE_TO_ZERO OPENFLARE_SCALE_TO_ZERO_IDLE_MS; do
    printf -v "INPUT_EXPLICIT_$var" '%s' 0
  done
}

use_isolated_install_paths() {
  local name=$1
  OPENFLARE_INSTALL_DIR="$TEST_TMP/$name/install"
  OPENFLARE_CONFIG_ROOT="$TEST_TMP/$name/config"
  OPENFLARE_ENV_FILE="$OPENFLARE_CONFIG_ROOT/.env"
  OPENFLARE_TRAEFIK_STATIC_CONFIG="$OPENFLARE_CONFIG_ROOT/config/traefik.yml"
  OPENFLARE_TRAEFIK_DYNAMIC_DIR="$OPENFLARE_CONFIG_ROOT/config/traefik-dynamic"
}

set_valid_inputs() {
  INSTALLER_DRY_RUN=1
  INSTALLER_VERBOSE=0
  INSTALLER_NON_INTERACTIVE=1
  INSTALLER_RECONFIGURE=0
  INSTALLER_HOST_CHANGE_BACKUP_MODE=stop
  INSTALLER_SKIP_HOST_CHANGE_BACKUP=0
  INSTALLER_SKIP_DNS_CHECK=0
  INSTALLER_DNS_CHECK_SKIPPED=0
  INSTALLER_ASSUME_YES=0
  INSTALLER_STAGE=configure
  OPENFLARE_INSTALL_DOCKER=0
  OPENFLARE_CREATE_DNS_RECORDS=0
  OPENFLARE_ENABLE_UPDATER=0
  OPENFLARE_ENABLE_GIT_DEPLOY=0
  OPENFLARE_REGISTRY=ghcr.io/becoolme
  OPENFLARE_UPDATER_URL=http://updater:8790
  OPENFLARE_ENABLE_CONTAINERS=0
  OPENFLARE_ENABLE_BUILDS=0
  PLANE_BUILD_REGISTRY_HOST=''
  INSTALLER_ALLOW_DISABLE_CONTAINERS_WITH_ACTIVE_WORKERS=0
  OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE=$INSTALLER_DEFAULT_CONTAINER_INTERCEPTOR_IMAGE
  OPENFLARE_CONTAINER_RUNTIME=runsc
  OPENFLARE_CONTAINER_ALLOW_RUNC_DEV=0
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=0
  OPENFLARE_TRUST_MODE=single-owner
  OPENFLARE_STANDALONE_RUNTIME=runsc
  INSTALLER_STANDALONE_RUNTIME_FALLBACK=0
  INSTALLER_STANDALONE_ENFORCE_DISK_QUOTA=0
  INSTALLER_STORED_TRUST_MODE=''
  INSTALLER_STORED_STANDALONE_RUNTIME=''
  INSTALLER_STORED_STANDALONE_ENFORCE_DISK_QUOTA=''
  INSTALLER_STORED_STANDALONE_RUNTIME_FALLBACK=0
  INSTALLER_TRUST_SWITCH=none
  INSTALLER_TRUST_RUNNER_FLAGS_UNCHANGED=0
  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=''
  OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS=20000-20999
  OPENFLARE_TCP_INGRESS_PORTS=''
  INSTALLER_DOCKER_SOCKET_GID=''
  OPENFLARE_GITHUB_WEBHOOK_HOST=''
  OPENFLARE_GITHUB_APP_ID=''
  OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH=''
  OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH=''
  OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE="$TEST_TMP/gitrunner-workspace"
  OPENFLARE_GIT_RUNNER_ID=all-in-one
  OPENFLARE_GIT_RUNNER_COMMIT_STATUS=1
  OPENFLARE_GIT_BUILDER_EGRESS=internal
  OPENFLARE_GIT_BUILDER_CPUS=1
  OPENFLARE_GIT_BUILDER_MEMORY=512m
  OPENFLARE_GIT_BUILDER_PIDS_LIMIT=128
  OPENFLARE_GIT_BUILDER_TIMEOUT_MS=600000
  OPENFLARE_GIT_VERIFY_PROBE=public
  GIT_RUNNER_NETWORK_IMAGE=''
  GIT_RUNNER_DNS_SERVERS=''
  GIT_RUNNER_DENY_CIDRS=''
  OF_PORT=8080
  WORKERS_DNS_PORT=15353
  OF_TLS_BIND=''
  CONSOLE_PUBLIC_ORIGIN=''
  OPENFLARE_BACKUP_ALLOW_PLAINTEXT=''
  OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS=3600000
  OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS=21600000
  OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS=30000
  OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS=300000
  OPENFLARE_BACKUP_JOB_TIMEOUT_MS=28800000
  OPENFLARE_SCALE_TO_ZERO=1
  OPENFLARE_SCALE_TO_ZERO_IDLE_MS=600000
  unset COMPOSE_WAIT_TIMEOUT_SECONDS 2>/dev/null || true
  unset INSTALLER_EDGE_POST_CHECK_ATTEMPTS INSTALLER_EDGE_POST_CHECK_INTERVAL_SECONDS 2>/dev/null || true
  unset INSTALLER_DOCKER_SOCKET_PATH INSTALLER_PLANE_API_BASE OPENFLARE_UPDATE_CHANNEL 2>/dev/null || true
  INSTALLER_SKIP_CLOUDFLARE_SSL_CHECK=0
  OPENFLARE_VERSION=v1.2.3
  OPENFLARE_BASE_DOMAIN=example.com
  OPENFLARE_WORKER_BASE_DOMAIN=example.com
  OPENFLARE_CONSOLE_HOST=console.example.com
  OPENFLARE_API_HOST=api.example.com
  OPENFLARE_ACME_EMAIL=admin@example.com
  OPENFLARE_ACME_CA_SERVER=https://acme-v02.api.letsencrypt.org/directory
  OPENFLARE_ACME_CA_CERTIFICATES=''
  OPENFLARE_ACME_CA_SERVER_NAME=''
  OPENFLARE_IMPORT_ACME_JSON=''
  OPENFLARE_IMPORT_ACME_JSON_DRY_RUN=0
  TRAEFIK_LOG_LEVEL=WARN
  INSTALLER_ACME_CA_CERTIFICATES=()
  INSTALLER_ACME_CA_HOST_CERTIFICATES=()
  INSTALLER_TRAEFIK_TRUSTED_IPS=()
  INSTALLER_CLOUDFLARE_EDGE_MODE=dns-only
  OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN=zone_token_abcdefghijklmnopqrstuvwxyz
  OPENFLARE_CLOUDFLARE_DNS_API_TOKEN=dns_token_abcdefghijklmnopqrstuvwxyz
  OPENFLARE_PUBLIC_IPV4=8.8.8.8
  OPENFLARE_INSTALL_DIR="$TEST_TMP/install"
  OPENFLARE_OFCTL_PATH="$TEST_TMP/bin/ofctl"
  OPENFLARE_CONFIG_ROOT="$TEST_TMP/config"
  OPENFLARE_ENV_FILE="$OPENFLARE_CONFIG_ROOT/.env"
  OPENFLARE_TRAEFIK_STATIC_CONFIG="$OPENFLARE_CONFIG_ROOT/config/traefik.yml"
  OPENFLARE_TRAEFIK_DYNAMIC_DIR="$OPENFLARE_CONFIG_ROOT/config/traefik-dynamic"
  PLANE_RESERVED_WORKER_LABELS=console,api,www,mail,smtp,imap,pop,auth,admin,status,traefik,dashboard,hooks
  OPENFLARE_BACKUP_AGE_RECIPIENTS=''
  INSTALLER_TMPDIR="$TEST_TMP/installer-work"
  mkdir -p "$INSTALLER_TMPDIR"
}

test_cli_precedence() {
  test_begin 'CLI flags override environment values'
  OPENFLARE_BASE_DOMAIN=env.example
  GIT_RUNNER_DNS_SERVERS=8.8.8.8
  installer_init_defaults
  assert_eq '' "$GIT_RUNNER_DNS_SERVERS" 'persisted network keys are not implicit installer environment inputs' || return 1
  installer_parse_args \
    --base-domain flag.example --api-host api.flag.example --create-dns --dry-run \
    --acme-ca-certificates /run/secrets/a.pem,/run/secrets/b.pem \
    --acme-ca-server-name pebble --traefik-log-level debug --yes --
  assert_eq flag.example "$OPENFLARE_BASE_DOMAIN" 'base domain precedence' || return 1
  assert_eq api.flag.example "$OPENFLARE_API_HOST" 'API host parsing' || return 1
  assert_eq 1 "$OPENFLARE_CREATE_DNS_RECORDS" 'create-dns alias parsing' || return 1
  assert_eq 1 "$INSTALLER_DRY_RUN" 'dry-run parsing' || return 1
  assert_eq /run/secrets/a.pem,/run/secrets/b.pem "$OPENFLARE_ACME_CA_CERTIFICATES" 'ACME CA certificate list parsing' || return 1
  assert_eq pebble "$OPENFLARE_ACME_CA_SERVER_NAME" 'ACME CA server name parsing' || return 1
  assert_eq debug "$TRAEFIK_LOG_LEVEL" 'Traefik log level parsing before normalization' || return 1
  assert_eq 1 "$INSTALLER_ASSUME_YES" 'assume-yes parsing' || return 1
  unset OPENFLARE_BASE_DOMAIN OPENFLARE_API_HOST
}

test_edge_https_probe_enforces_body_size_bound() {
  test_begin 'edge https probe refuses oversized bodies even when curl accepts them'
  # curl's --max-filesize is not enforced for chunked responses: the mock
  # writes past the 1 MiB bound while reporting success, and the probe must
  # reject the transfer instead of letting the body reach the grep/readers.
  installer_init_defaults
  INSTALLER_TMPDIR="$TEST_TMP/edge-size"
  mkdir -p "$INSTALLER_TMPDIR"
  # The mocks and the probe output variables are scoped to a subshell: the
  # harness shares one shell across every test, and leaking a redefined
  # installer_prepare_tls_ca_bundle_or_die would silently disable the real
  # bundle builder for every later test. Assertion state is reported through
  # the subshell exit code.
  (
    installer_prepare_tls_ca_bundle_or_die() { :; }
    edge_curl() {
      local out=''
      while (($#)); do
        case $1 in
          -o)
            out=$2; shift 2
            ;;
          *)
            shift
            ;;
        esac
      done
      # one byte past the bound, delivered as a perfectly successful transfer
      head -c 1048577 /dev/zero | tr '\0' 'x' >"$out"
      printf '200'
      return 0
    }
    edge_https_request console.example.com /probe '' "$TEST_TMP/edge-size/body" "$TEST_TMP/edge-size/err" || true
    assert_eq 63 "$EDGE_HTTPS_RC" 'oversized chunked body must be refused with rc 63' || exit 1
    assert_eq 000 "$EDGE_HTTPS_STATUS" 'oversized body must not keep its http status' || exit 1
    case $EDGE_HTTPS_ERROR in
      *'exceeded the 1 MiB installer bound'*) ;;
      *)
        test_fail "expected the size-bound error, got: $EDGE_HTTPS_ERROR"
        exit 1
        ;;
    esac
    # at the bound exactly the transfer stands
    edge_curl() {
      local out=''
      while (($#)); do
        case $1 in
          -o)
            out=$2; shift 2
            ;;
          *)
            shift
            ;;
        esac
      done
      head -c 1048576 /dev/zero | tr '\0' 'x' >"$out"
      printf '200'
      return 0
    }
    edge_https_request console.example.com /probe '' "$TEST_TMP/edge-size/body" "$TEST_TMP/edge-size/err" || true
    assert_eq 0 "$EDGE_HTTPS_RC" 'a body exactly at the bound must pass' || exit 1
    assert_eq 200 "$EDGE_HTTPS_STATUS" 'in-bound body keeps its status' || exit 1
  ) || return 1
}

test_cli_token_refusal_never_echoes_value() {
  test_begin 'cloudflare token refusals never echo the supplied token value'
  installer_init_defaults
  expect_failure_with '--cloudflare-zone-api-token is refused' \
    installer_parse_args --cloudflare-zone-api-token=CFSECRETVALUE-xyz || return 1
  if grep -Fq 'CFSECRETVALUE-xyz' "$TEST_TMP/expect.err"; then
    test_fail 'token refusal echoed the supplied token value to stderr'
    return 1
  fi
  expect_failure_with '--cloudflare-dns-api-token is refused' \
    installer_parse_args --cloudflare-dns-api-token=CFDNSSECRET-xyz || return 1
  if grep -Fq 'CFDNSSECRET-xyz' "$TEST_TMP/expect.err"; then
    test_fail 'dns token refusal echoed the supplied token value to stderr'
    return 1
  fi
  # A misspelled secret flag lands in the unknown-option branch, which must
  # strip the value the same way instead of copying it into scrollback.
  expect_failure_with 'unknown option: --cloudflare-zone-api-tokn' \
    installer_parse_args --cloudflare-zone-api-tokn=CFTYPOSECRET-xyz || return 1
  if grep -Fq 'CFTYPOSECRET-xyz' "$TEST_TMP/expect.err"; then
    test_fail 'unknown-option refusal echoed the misspelled token value to stderr'
    return 1
  fi
}

test_capped_download_streaming() {
  test_begin 'capped curl downloads stream at most one byte past their bound'
  local dir="$TEST_TMP/capped-download"
  mkdir -p "$dir"
  local small_rc=0 exact_rc=0 oversize_rc=0 failing_rc=0 status_rc=0
  local capped_fixture size status

  # The mock is parameterized so it can be removed before any assertion runs;
  # a failed assertion must never leak a curl override into later tests.
  curl() {
    local out=''
    while (($#)); do
      case $1 in
        -o) out=$2; shift 2 ;;
        *) shift ;;
      esac
    done
    [[ -n $out ]] || return 2
    case $capped_fixture in
      small) printf 'abc' >"$out" ;;
      exact) printf 'abcd' >"$out" ;;
      oversize) head -c 128 /dev/zero | tr '\0' 'x' >"$out" ;;
      failing)
        printf 'partial' >"$out"
        return 22
        ;;
      status)
        printf 'ok' >"$out"
        printf '200'
        ;;
      *) return 2 ;;
    esac
  }

  capped_fixture=small
  installer_curl_download_capped 'https://example.test/small' "$dir/small" 4 "$dir/err" curl -fsS || small_rc=$?
  capped_fixture=exact
  installer_curl_download_capped 'https://example.test/exact' "$dir/exact" 4 "$dir/err" curl -fsS || exact_rc=$?
  capped_fixture=oversize
  installer_curl_download_capped 'https://example.test/oversize' "$dir/oversize" 4 "$dir/err" curl -fsS || oversize_rc=$?
  capped_fixture=failing
  installer_curl_download_capped 'https://example.test/failing' "$dir/failing" 64 "$dir/err" curl -fsS || failing_rc=$?
  capped_fixture=status
  status=$(installer_curl_download_capped 'https://example.test/status' "$dir/status-body" 4 "$dir/err" curl -fsS -w '%{http_code}') || status_rc=$?
  unset -f curl

  assert_eq 0 "$small_rc" 'in-bound capped download status' || return 1
  assert_eq abc "$(cat "$dir/small")" 'in-bound capped download content' || return 1
  assert_eq 0 "$exact_rc" 'exact-bound capped download status' || return 1
  assert_eq abcd "$(cat "$dir/exact")" 'exact-bound capped download content' || return 1
  assert_eq 63 "$oversize_rc" 'oversize capped download status' || return 1
  size=$(installer_file_size_bytes "$dir/oversize")
  assert_eq 5 "$size" 'oversize capped download stops at bound plus one' || return 1
  assert_eq 22 "$failing_rc" 'downloader failure status is preserved' || return 1
  assert_eq partial "$(cat "$dir/failing")" 'downloader failure keeps bounded partial evidence' || return 1
  assert_eq 0 "$status_rc" 'status-capturing capped download status' || return 1
  assert_eq 200 "$status" 'curl write-out stdout survives the capped sink' || return 1
  assert_eq ok "$(cat "$dir/status-body")" 'status-capturing capped download body' || return 1
}

test_validation_and_normalization() {
  test_begin 'input validation normalizes hostnames and rejects unsafe values'
  set_valid_inputs
  OPENFLARE_BASE_DOMAIN=Example.COM.
  OPENFLARE_CONSOLE_HOST=''
  validate_input_configuration
  assert_eq example.com "$OPENFLARE_BASE_DOMAIN" 'base domain normalization' || return 1
  assert_eq console.example.com "$OPENFLARE_CONSOLE_HOST" 'console derivation' || return 1

  set_valid_inputs
  OPENFLARE_VERSION=main
  expect_failure_with 'E_RELEASE_TAG' validate_input_configuration || return 1

  set_valid_inputs
  OPENFLARE_PUBLIC_IPV4=192.168.1.10
  expect_failure_with 'E_IPV4' validate_input_configuration || return 1

  set_valid_inputs
  OPENFLARE_CONSOLE_HOST=deep.console.example.com
  expect_failure_with 'E_HOST_CONFLICT' validate_input_configuration || return 1

  set_valid_inputs
  OPENFLARE_CONSOLE_HOST=example.com
  expect_failure_with 'E_HOST_CONFLICT' validate_input_configuration || return 1

  set_valid_inputs
  OPENFLARE_BASE_DOMAIN=localhost
  expect_failure_with 'E_HOSTNAME' validate_input_configuration || return 1

  set_valid_inputs
  OPENFLARE_ACME_CA_CERTIFICATES=relative.pem
  expect_failure_with 'E_CONFIG_PATH' validate_input_configuration || return 1

  set_valid_inputs
  OPENFLARE_ACME_CA_CERTIFICATES='/run/secrets/a.pem,,/run/secrets/b.pem'
  expect_failure_with 'empty path' validate_input_configuration || return 1

  set_valid_inputs
  TRAEFIK_LOG_LEVEL=verbose
  expect_failure_with 'E_TRAEFIK_INPUT' validate_input_configuration || return 1

  set_valid_inputs
  TRAEFIK_LOG_LEVEL=debug
  validate_input_configuration
  assert_eq DEBUG "$TRAEFIK_LOG_LEVEL" 'Traefik log level normalization' || return 1

  set_valid_inputs
  OPENFLARE_ENV_FILE="$TEST_TMP/outside.env"
  expect_failure_with 'inside OPENFLARE_CONFIG_ROOT' validate_input_configuration || return 1

  set_valid_inputs
  OPENFLARE_CONFIG_ROOT="$OPENFLARE_INSTALL_DIR/generated"
  OPENFLARE_ENV_FILE="$OPENFLARE_CONFIG_ROOT/.env"
  OPENFLARE_TRAEFIK_STATIC_CONFIG="$OPENFLARE_CONFIG_ROOT/config/traefik.yml"
  OPENFLARE_TRAEFIK_DYNAMIC_DIR="$OPENFLARE_CONFIG_ROOT/config/traefik-dynamic"
  expect_failure_with 'E_CONFIG_PATH' validate_input_configuration || return 1

  set_valid_inputs
  OF_PORT=0
  expect_failure_with 'E_PORT_INPUT' validate_input_configuration || return 1

  set_valid_inputs
  OF_PORT=8787
  expect_failure_with 'collides with a fixed OpenFlare host port' validate_input_configuration || return 1

  set_valid_inputs
  WORKERS_DNS_PORT=bad
  expect_failure_with 'E_PORT_INPUT' validate_input_configuration || return 1

  set_valid_inputs
  WORKERS_DNS_PORT=$OF_PORT
  expect_failure_with 'must be different host ports' validate_input_configuration || return 1

  set_valid_inputs
  OPENFLARE_SCALE_TO_ZERO=yes
  expect_failure_with 'OPENFLARE_SCALE_TO_ZERO must be 0 or 1' validate_input_configuration || return 1

  set_valid_inputs
  OPENFLARE_SCALE_TO_ZERO_IDLE_MS=999
  expect_failure_with 'OPENFLARE_SCALE_TO_ZERO_IDLE_MS must be between 1000 and 604800000' validate_input_configuration || return 1

  set_valid_inputs
  OPENFLARE_SCALE_TO_ZERO_IDLE_MS=0600000
  validate_input_configuration
  assert_eq 600000 "$OPENFLARE_SCALE_TO_ZERO_IDLE_MS" 'scale-zero idle milliseconds normalized' || return 1

  set_valid_inputs
  OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS=999
  expect_failure_with 'OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS must be between 1000 and 86400000' validate_input_configuration || return 1

  set_valid_inputs
  OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS=abc
  expect_failure_with 'OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS must be an integer number of milliseconds' validate_input_configuration || return 1

  set_valid_inputs
  OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS=03600000
  OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS=021600000
  validate_input_configuration
  assert_eq 3600000 "$OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS" 'pg_dump timeout normalized' || return 1
  assert_eq 21600000 "$OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS" 'archive timeout normalized' || return 1

  set_valid_inputs
  OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS=999
  expect_failure_with 'OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS must be between 1000 and 600000' validate_input_configuration || return 1

  set_valid_inputs
  OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS=600001
  expect_failure_with 'OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS must be between 1000 and 600000' validate_input_configuration || return 1

  set_valid_inputs
  OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS=abc
  expect_failure_with 'OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS must be an integer number of milliseconds' validate_input_configuration || return 1

  set_valid_inputs
  OPENFLARE_BACKUP_JOB_TIMEOUT_MS=59999
  expect_failure_with 'OPENFLARE_BACKUP_JOB_TIMEOUT_MS must be between 60000 and 604800000' validate_input_configuration || return 1

  set_valid_inputs
  OPENFLARE_BACKUP_JOB_TIMEOUT_MS=604800001
  expect_failure_with 'OPENFLARE_BACKUP_JOB_TIMEOUT_MS must be between 60000 and 604800000' validate_input_configuration || return 1

  set_valid_inputs
  OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS=045000
  OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS=0600000
  OPENFLARE_BACKUP_JOB_TIMEOUT_MS=028800000
  validate_input_configuration
  assert_eq 45000 "$OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS" 'backup connect timeout normalized' || return 1
  assert_eq 600000 "$OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS" 'backup lock timeout normalized' || return 1
  assert_eq 28800000 "$OPENFLARE_BACKUP_JOB_TIMEOUT_MS" 'backup job timeout normalized' || return 1

  set_valid_inputs
  OF_PORT=18080
  WORKERS_DNS_PORT=15354
  validate_input_configuration
  assert_eq 18080 "$OF_PORT" 'custom of port accepted' || return 1
  assert_eq 15354 "$WORKERS_DNS_PORT" 'custom worker-dns port accepted' || return 1

  set_valid_inputs
  OPENFLARE_REGISTRY=registry.example.com:5000/openflare-mirror
  validate_input_configuration
  assert_eq registry.example.com:5000/openflare-mirror "$OPENFLARE_REGISTRY" 'custom registry mirror accepted' || return 1
  for invalid_registry in 'https://registry.example.com/openflare' 'Ghcr.io/becoolme' 'ghcr.io//becoolme' 'ghcr.io/becoolme/' 'ghcr.io/becoolme@sha256:abc' 'ghcr.io:99999/becoolme'; do
    set_valid_inputs
    OPENFLARE_REGISTRY=$invalid_registry
    expect_failure_with 'E_REGISTRY_INPUT' validate_input_configuration || return 1
  done

  set_valid_inputs
  OPENFLARE_UPDATER_URL=https://updater.internal:8790/
  validate_input_configuration
  assert_eq https://updater.internal:8790 "$OPENFLARE_UPDATER_URL" 'updater URL trailing slash normalized' || return 1
  for invalid_updater_url in 'updater:8790' 'http://user@updater:8790' 'http://updater:8790/path' 'http://updater:8790?x=1' 'http://updater:99999' 'ftp://updater:8790'; do
    set_valid_inputs
    OPENFLARE_UPDATER_URL=$invalid_updater_url
    expect_failure_with 'E_UPDATER_INPUT' validate_input_configuration || return 1
  done

  for invalid_timeout in 0 29 3601 nope; do
    set_valid_inputs
    COMPOSE_WAIT_TIMEOUT_SECONDS=$invalid_timeout
    expect_failure_with 'E_COMPOSE_WAIT_TIMEOUT' validate_input_configuration || return 1
  done
  set_valid_inputs
  COMPOSE_WAIT_TIMEOUT_SECONDS=30
  validate_input_configuration
  COMPOSE_WAIT_TIMEOUT_SECONDS=3600
  validate_input_configuration

  for invalid_attempts in 0 121 nope 08x; do
    set_valid_inputs
    INSTALLER_EDGE_POST_CHECK_ATTEMPTS=$invalid_attempts
    expect_failure_with 'E_EDGE_POST_CHECK' validate_input_configuration || return 1
  done
  for invalid_interval in 31 nope 08x; do
    set_valid_inputs
    INSTALLER_EDGE_POST_CHECK_INTERVAL_SECONDS=$invalid_interval
    expect_failure_with 'E_EDGE_POST_CHECK' validate_input_configuration || return 1
  done
  set_valid_inputs
  INSTALLER_EDGE_POST_CHECK_ATTEMPTS=1
  INSTALLER_EDGE_POST_CHECK_INTERVAL_SECONDS=0
  validate_input_configuration

  for invalid_channel in beta STABLE; do
    set_valid_inputs
    OPENFLARE_UPDATE_CHANNEL=$invalid_channel
    expect_failure_with 'E_UPDATE_CHANNEL' validate_input_configuration || return 1
  done
  set_valid_inputs
  OPENFLARE_UPDATE_CHANNEL=rc
  validate_input_configuration

  set_valid_inputs
  INSTALLER_DOCKER_SOCKET_PATH=relative/docker.sock
  expect_failure_with 'INSTALLER_DOCKER_SOCKET_PATH must be an absolute path' validate_input_configuration || return 1
  set_valid_inputs
  INSTALLER_DOCKER_SOCKET_PATH=/var/run/docker.sock
  validate_input_configuration

  set_valid_inputs
  INSTALLER_PLANE_API_BASE='http://127.0.0.1@evil.example'
  expect_failure_with 'E_PLANE_API_BASE' validate_input_configuration || return 1
  set_valid_inputs
  INSTALLER_PLANE_API_BASE='http://localhost:9999'
  validate_input_configuration
}

test_gitdeploy_input_validation() {
  test_begin 'gitdeploy input validation derives the exact hooks host and rejects unsafe secret files'
  set_valid_inputs
  OPENFLARE_ENABLE_GIT_DEPLOY=1
  # The App can be created from the console, so a gitdeploy install without
  # installer-provided App credentials is valid.
  validate_input_configuration
  assert_eq hooks.example.com "$OPENFLARE_GITHUB_WEBHOOK_HOST" 'default hooks host derivation' || return 1

  OPENFLARE_GITHUB_APP_ID=123456
  expect_failure_with 'OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH' validate_input_configuration || return 1

  mkdir -p "$TEST_TMP/gitdeploy-input"
  printf '%s\n' 'fixture-github-app-private-key' >"$TEST_TMP/gitdeploy-input/app.pem"
  OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH="$TEST_TMP/gitdeploy-input/app.pem"
  expect_failure_with 'OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH' validate_input_configuration || return 1

  printf '%s\n' 'fixture-github-webhook-secret-0123456789' >"$TEST_TMP/gitdeploy-input/webhook-secret"
  OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH="$TEST_TMP/gitdeploy-input/webhook-secret"
  validate_input_configuration
  assert_eq hooks.example.com "$OPENFLARE_GITHUB_WEBHOOK_HOST" 'default hooks host derivation' || return 1
  build_tenant_host_exclusions
  printf '%s' "$OPENFLARE_TENANT_HOST_EXCLUSIONS" | grep -Fq '&& !Host(`hooks.example.com`)' || {
    test_fail 'tenant exclusions do not protect the exact hooks host'
    return 1
  }

  ln -s "$TEST_TMP/gitdeploy-input/webhook-secret" "$TEST_TMP/gitdeploy-input/webhook-link"
  OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH="$TEST_TMP/gitdeploy-input/webhook-link"
  expect_failure_with 'must not be symlinks' validate_input_configuration || return 1

  : >"$TEST_TMP/gitdeploy-input/empty-webhook-secret"
  OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH="$TEST_TMP/gitdeploy-input/empty-webhook-secret"
  expect_failure_with 'webhook secret must not be empty' validate_input_configuration || return 1

  dd if=/dev/null of="$TEST_TMP/gitdeploy-input/oversized-webhook-secret" bs=1 count=1 seek=1048577 >/dev/null 2>&1
  OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH="$TEST_TMP/gitdeploy-input/oversized-webhook-secret"
  expect_failure_with 'GitHub webhook secret exceeds the 1 MiB installer limit' validate_input_configuration || return 1

  dd if=/dev/null of="$TEST_TMP/gitdeploy-input/oversized-app.pem" bs=1 count=1 seek=1048577 >/dev/null 2>&1
  OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH="$TEST_TMP/gitdeploy-input/oversized-app.pem"
  OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH="$TEST_TMP/gitdeploy-input/webhook-secret"
  expect_failure_with 'GitHub App private key exceeds the 1 MiB installer limit' validate_input_configuration || return 1
  OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH="$TEST_TMP/gitdeploy-input/app.pem"

  OPENFLARE_GIT_VERIFY_PROBE=disabled
  expect_failure_with 'OPENFLARE_GIT_VERIFY_PROBE must be public or off' validate_input_configuration || return 1

  OPENFLARE_GIT_VERIFY_PROBE=off
  validate_input_configuration
  assert_eq off "$OPENFLARE_GIT_VERIFY_PROBE" 'probe off accepted' || return 1

  OPENFLARE_GIT_RUNNER_ID='runner:colo-1_a'
  OPENFLARE_GIT_RUNNER_COMMIT_STATUS=TRUE
  validate_input_configuration
  assert_eq 'runner:colo-1_a' "$OPENFLARE_GIT_RUNNER_ID" 'custom runner id accepted' || return 1
  assert_eq true "$OPENFLARE_GIT_RUNNER_COMMIT_STATUS" 'commit status normalized lowercase' || return 1
  OPENFLARE_GIT_RUNNER_ID='-bad-runner'
  expect_failure_with 'OPENFLARE_GIT_RUNNER_ID' validate_input_configuration || return 1
  OPENFLARE_GIT_RUNNER_ID=all-in-one
  OPENFLARE_GIT_RUNNER_COMMIT_STATUS=maybe
  expect_failure_with 'OPENFLARE_GIT_RUNNER_COMMIT_STATUS' validate_input_configuration || return 1
  OPENFLARE_GIT_RUNNER_COMMIT_STATUS=1
  validate_input_configuration

  # The builder memory ceiling mirrors the runner boundary: values at the
  # exact 16 GiB boundary pass in any suffix while anything beyond fails.
  OPENFLARE_GIT_BUILDER_MEMORY=16g
  validate_input_configuration
  OPENFLARE_GIT_BUILDER_MEMORY=16777216k
  validate_input_configuration
  OPENFLARE_GIT_BUILDER_MEMORY=16385m
  expect_failure_with 'OPENFLARE_GIT_BUILDER_MEMORY must be no greater than 16g' validate_input_configuration || return 1
  OPENFLARE_GIT_BUILDER_MEMORY=16777217k
  expect_failure_with 'OPENFLARE_GIT_BUILDER_MEMORY must be no greater than 16g' validate_input_configuration || return 1
  OPENFLARE_GIT_BUILDER_MEMORY=999999999999999g
  expect_failure_with 'OPENFLARE_GIT_BUILDER_MEMORY must be no greater than 16g' validate_input_configuration || return 1
  OPENFLARE_GIT_BUILDER_MEMORY=512m

  # Workspace exclusion follows the configured install/config paths, not the
  # upstream default literals. With custom install/config locations, the
  # upstream-looking default-shaped path is therefore allowed; overlap with the
  # configured custom paths is still rejected.
  use_isolated_install_paths workspace-custom
  OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE=/opt/openflare/workspace
  validate_input_configuration
  OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE="$OPENFLARE_INSTALL_DIR/workspace"
  expect_failure_with 'must stay outside the release checkout' validate_input_configuration || return 1
  OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE="$OPENFLARE_CONFIG_ROOT/workspace"
  expect_failure_with 'must stay outside the release checkout' validate_input_configuration || return 1
  set_valid_inputs
}

test_containers_inputs_env_and_compose() {
  test_begin 'containers is opt-in: digest/runtime validation, env keys, overlay and disabled cleanup'
  set_valid_inputs
  use_isolated_install_paths ctrs
  validate_input_configuration
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  collect_or_generate_secrets
  local content
  content=$(render_env_content)
  if printf '%s\n' "$content" | grep -Eq '^(OPENFLARE_ENABLE_CONTAINERS|OF_CONTAINER_|OF_DOCKER_SOCKET_GID)'; then
    test_fail 'containers keys rendered while the feature is disabled'
    return 1
  fi
  assert_content_line "$content" 'COMPOSE_PROFILES=tls' || return 1

  OPENFLARE_ENABLE_CONTAINERS=1
  OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE='cloudflare/proxy-everything:latest'
  expect_failure_with 'digest-pinned' validate_input_configuration || return 1
  OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE="cloudflare/proxy-everything@sha256:$(printf 'A%.0s' {1..64})"
  expect_failure_with 'digest-pinned' validate_input_configuration || return 1
  OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE="https://r.example/x@sha256:$(printf 'a%.0s' {1..64})"
  expect_failure_with 'digest-pinned' validate_input_configuration || return 1
  # Shell metacharacters in the repo part must be refused before the value
  # can be rendered unquoted into the env file a later shell sources.
  local hex64 invalid_image
  hex64=$(printf 'a%.0s' {1..64})
  for invalid_image in \
    "x\$(id>$TEST_TMP/pwned)@sha256:$hex64" \
    "x;id>$TEST_TMP/pwned;@sha256:$hex64" \
    "x\`id\`@sha256:$hex64" \
    "x|id@sha256:$hex64" \
    "x&id@sha256:$hex64" \
    "x>id@sha256:$hex64" \
    "x'id@sha256:$hex64" \
    'x\id@sha256:'"$hex64" \
    "Repo@sha256:$hex64" \
    "GHCR.IO/org/img@sha256:$hex64" \
    "ghcr.io//org/img@sha256:$hex64" \
    "/ghcr.io/org/img@sha256:$hex64" \
    "ghcr.io/org/img/@sha256:$hex64" \
    "r.example:0/img@sha256:$hex64" \
    "r.example:99999/img@sha256:$hex64" \
    "r.example:abc/img@sha256:$hex64" \
    "ghcr.io/org/img:@sha256:$hex64" \
    "img:v1:v2@sha256:$hex64" \
    "img:\$(id>$TEST_TMP/pwned)@sha256:$hex64" \
    "repo@sha256:$hex64"$'\n'; do
    OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE=$invalid_image
    expect_failure_with 'digest-pinned' validate_input_configuration || return 1
  done
  if [[ -e $TEST_TMP/pwned ]]; then
    test_fail 'shell metacharacters in the interceptor image reached a shell'
    return 1
  fi
  # A registry with an in-range port and a nested repository stays valid.
  OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE="r.example:5000/org/img@sha256:$hex64"
  validate_input_configuration
  # 'repo:tag@sha256:...' (docker inspect/pull output) stays valid, so an
  # existing install that persisted a tagged digest still reconfigures.
  OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE="ghcr.io/org/img:v1@sha256:$hex64"
  validate_input_configuration
  OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE="nginx:1.2@sha256:$hex64"
  validate_input_configuration
  OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE=$INSTALLER_DEFAULT_CONTAINER_INTERCEPTOR_IMAGE
  OPENFLARE_CONTAINER_RUNTIME=runc
  expect_failure_with 'container-allow-runc-dev' validate_input_configuration || return 1
  OPENFLARE_CONTAINER_RUNTIME=kata
  expect_failure_with 'runsc or runc' validate_input_configuration || return 1
  OPENFLARE_CONTAINER_RUNTIME=runc
  OPENFLARE_CONTAINER_ALLOW_RUNC_DEV=1
  validate_input_configuration
  OPENFLARE_CONTAINER_RUNTIME=runsc
  OPENFLARE_CONTAINER_ALLOW_RUNC_DEV=0
  validate_input_configuration

  INSTALLER_DOCKER_SOCKET_GID=998
  content=$(render_env_content)
  validate_rendered_env_or_die "$content"
  assert_content_line "$content" 'OPENFLARE_ENABLE_CONTAINERS=1' || return 1
  assert_content_line "$content" "OF_CONTAINER_INTERCEPTOR_IMAGE='$INSTALLER_DEFAULT_CONTAINER_INTERCEPTOR_IMAGE'" || return 1
  assert_content_line "$content" 'OF_CONTAINER_RUNTIME=runsc' || return 1
  assert_content_line "$content" 'OF_CONTAINER_ALLOW_RUNC_DEV=0' || return 1
  assert_content_line "$content" 'OF_DOCKER_SOCKET_GID=998' || return 1
  # Sourcing the rendered line (what bash-sourcing consumers do) yields the
  # clean reference without the quotes — the same value compose interpolates.
  local line
  line=$(printf '%s\n' "$content" | grep -F 'OF_CONTAINER_INTERCEPTOR_IMAGE=')
  (
    # shellcheck disable=SC1090
    source /dev/stdin <<<"$line"
    [[ $OF_CONTAINER_INTERCEPTOR_IMAGE == "$INSTALLER_DEFAULT_CONTAINER_INTERCEPTOR_IMAGE" ]]
  ) || {
    test_fail 'sourcing the rendered interceptor line must yield the clean reference'
    return 1
  }
  assert_content_line "$content" 'COMPOSE_PROFILES=tls,containers' || return 1

  # compose_command layers the overlay + profile only when enabled, and
  # refuses a release checkout that predates the overlay.
  local log="$TEST_TMP/containers-compose.log"
  mkdir -p "$OPENFLARE_INSTALL_DIR"
  : >"$log"
  if ! (
    compose_controlled_docker() { printf '%s ' "$@" >>"$TEST_TMP/containers-compose.log"; echo >>"$TEST_TMP/containers-compose.log"; }
    OPENFLARE_ENABLE_CONTAINERS=0
    compose_command config
  ); then
    test_fail 'compose_command failed with containers disabled'
    return 1
  fi
  if grep -Fq 'containers' "$log"; then
    test_fail "disabled containers changed the compose command: $(cat "$log")"
    return 1
  fi
  expect_failure_with 'has no Containers overlay' compose_command config || return 1
  : >"$OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.containers.yml"
  : >"$log"
  (
    compose_controlled_docker() { printf '%s ' "$@" >>"$TEST_TMP/containers-compose.log"; echo >>"$TEST_TMP/containers-compose.log"; }
    compose_command config
  ) || { test_fail 'compose_command failed with containers enabled'; return 1; }
  grep -Fq -- "-f $OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.containers.yml --profile containers" "$log" || {
    test_fail "enabled containers did not layer the overlay: $(cat "$log")"
    return 1
  }

  if ! (
    compose_command() {
      if [[ ${1:-} == config && ${2:-} == --images ]]; then
        printf '%s\n' "ghcr.io/becoolme/openflare-plane:$OPENFLARE_VERSION"
      else
        printf '%s\n' 'command: "$${OF_CONTAINER_INTERCEPTOR_IMAGE##*@}"'
      fi
    }
    INSTALLER_DRY_RUN=0
    compose_validate_static_or_die
  ); then
    test_fail 'compose validation rejected an escaped literal dollar in a container command'
    return 1
  fi
  compose_validate_with_unresolved_placeholder_for_test() {
    compose_command() {
      if [[ ${1:-} == config && ${2:-} == --images ]]; then
        printf '%s\n' "ghcr.io/becoolme/openflare-plane:$OPENFLARE_VERSION"
      else
        printf '%s\n' 'command: "${UNRESOLVED_PLACEHOLDER}"'
      fi
    }
    INSTALLER_DRY_RUN=0
    compose_validate_static_or_die
  }
  expect_failure_with 'unresolved placeholder' \
    compose_validate_with_unresolved_placeholder_for_test || return 1

  # Disabling removes the supervisor and the ingress forwarder.
  : >"$log"
  if ! (
    OPENFLARE_ENABLE_UPDATER=1
    OPENFLARE_ENABLE_GIT_DEPLOY=1
    OPENFLARE_ENABLE_CONTAINERS=0
    INSTALLER_DRY_RUN=0
    compose_container_for_service() { printf 'ctr-%s\n' "$1"; }
    installer_controlled_docker() { printf '%s ' "$@" >>"$TEST_TMP/containers-compose.log"; echo >>"$TEST_TMP/containers-compose.log"; }
    compose_remove_disabled_feature_services_or_die
  ); then
    test_fail 'containers removal errored'
    return 1
  fi
  grep -Fq 'rm -f -- ctr-of-container-agent' "$log" && grep -Fq 'rm -f -- ctr-of-ingress-loopback' "$log" &&
    grep -Fq 'rm -f -- ctr-of-container-runner' "$log" &&
    grep -Fq 'rm -f -- ctr-of-container-gateway' "$log" &&
    grep -Fq 'rm -f -- ctr-of-tcp-ingress' "$log" || {
    test_fail "disabled containers services were not removed: $(cat "$log")"
    return 1
  }
  if grep -Fq 'rm -f -- ctr-plane-loopback' "$log"; then
    test_fail "plane-loopback removed while containers are disabled: $(cat "$log")"
    return 1
  fi
  # Rollback leaves tenant workloads in place but tells the operator.
  grep -Fq 'ps -a --filter name=^workerd-' "$log" || {
    test_fail "disabling containers did not look for leftover tenant containers: $(cat "$log")"
    return 1
  }

  # Enabling on an existing install retires the stale bridge-mode
  # plane-loopback and leaves every other service alone.
  : >"$log"
  if ! (
    OPENFLARE_ENABLE_UPDATER=1
    OPENFLARE_ENABLE_GIT_DEPLOY=1
    OPENFLARE_ENABLE_CONTAINERS=1
    INSTALLER_DRY_RUN=0
    compose_container_for_service() { printf 'ctr-%s\n' "$1"; }
    installer_controlled_docker() { printf '%s ' "$@" >>"$TEST_TMP/containers-compose.log"; echo >>"$TEST_TMP/containers-compose.log"; }
    compose_remove_disabled_feature_services_or_die
  ); then
    test_fail 'enabling containers errored while retiring plane-loopback'
    return 1
  fi
  assert_eq $'stop --time 50 -- ctr-build-runner \nrm -- ctr-build-runner \nrm -f -- ctr-build-registry \nrm -f -- ctr-build-registry-upstream \nrm -f -- ctr-plane-loopback \nrm -f -- ctr-of-container-runner \nrm -f -- ctr-of-container-gateway \nrm -f -- ctr-of-tcp-ingress \nrm -f -- ctr-worker-tcp-ingress ' "$(cat "$log")" \
    'enable retires disabled builds containers gracefully, then plane-loopback (and the runner, gateway and TCP ingress while Standalone is off)' || return 1
  set_valid_inputs
}

test_host_change_backup_flag_changes() {
  test_begin 'host-change backup runs only when the derived runner flags change'
  set_valid_inputs
  use_isolated_install_paths host-change-flags
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  cat >"$OPENFLARE_ENV_FILE" <<'EOF'
OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
OF_STANDALONE_RUNTIME=runsc
EOF
  chmod 600 "$OPENFLARE_ENV_FILE"
  INSTALLER_RECONFIGURE=1
  OPENFLARE_ENABLE_CONTAINERS=1
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
  OPENFLARE_STANDALONE_RUNTIME=runsc

  host_change_backup_plan
  assert_eq 0 "$HOST_CHANGE_BACKUP_REQUIRED" 'unchanged flags need no backup' || return 1

  OPENFLARE_STANDALONE_RUNTIME=runc
  host_change_backup_plan
  assert_eq 1 "$HOST_CHANGE_BACKUP_REQUIRED" 'runtime change needs a backup' || return 1
  [[ $HOST_CHANGE_BACKUP_CHANGE == *'runtime: runsc -> runc'* ]] || {
    test_fail "runtime change missing from summary: $HOST_CHANGE_BACKUP_CHANGE"
    return 1
  }
  [[ $HOST_CHANGE_BACKUP_CHANGE == *'allow-runc-single-owner: 0 -> 1'* ]] || {
    test_fail "derived runc flag missing from summary: $HOST_CHANGE_BACKUP_CHANGE"
    return 1
  }

  # The preflight disk-quota probe is the only source of the desired quota
  # flag; a flip must be detected even though no OPENFLARE_* input set it.
  OPENFLARE_STANDALONE_RUNTIME=runsc
  INSTALLER_STANDALONE_ENFORCE_DISK_QUOTA=1
  host_change_backup_plan
  assert_eq 1 "$HOST_CHANGE_BACKUP_REQUIRED" 'disk-quota enable needs a backup' || return 1
  [[ $HOST_CHANGE_BACKUP_CHANGE == *'enforce-disk-quota: 0 -> 1'* ]] || {
    test_fail "disk-quota change missing from summary: $HOST_CHANGE_BACKUP_CHANGE"
    return 1
  }
  cat >"$OPENFLARE_ENV_FILE" <<'EOF'
OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
OF_STANDALONE_RUNTIME=runsc
OF_STANDALONE_ENFORCE_DISK_QUOTA=1
EOF
  host_change_backup_plan
  assert_eq 0 "$HOST_CHANGE_BACKUP_REQUIRED" 'unchanged disk quota needs no backup' || return 1
  INSTALLER_STANDALONE_ENFORCE_DISK_QUOTA=0
  host_change_backup_plan
  assert_eq 1 "$HOST_CHANGE_BACKUP_REQUIRED" 'disk-quota disable needs a backup' || return 1
  [[ $HOST_CHANGE_BACKUP_CHANGE == *'enforce-disk-quota: 1 -> 0'* ]] || {
    test_fail "disk-quota disable missing from summary: $HOST_CHANGE_BACKUP_CHANGE"
    return 1
  }

  # A fresh enable has no live standalone volumes to protect and must not
  # block the first reconfigure on backup readiness.
  cat >"$OPENFLARE_ENV_FILE" <<'EOF'
OPENFLARE_ENABLE_STANDALONE_CONTAINERS=0
EOF
  host_change_backup_plan
  assert_eq 0 "$HOST_CHANGE_BACKUP_REQUIRED" 'enabling standalone needs no backup' || return 1

  # Disabling standalone stops the runner; the volumes still exist, so the
  # existing installation is backed up before the feature goes away.
  cat >"$OPENFLARE_ENV_FILE" <<'EOF'
OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
OF_STANDALONE_RUNTIME=runsc
EOF
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=0
  host_change_backup_plan
  assert_eq 1 "$HOST_CHANGE_BACKUP_REQUIRED" 'disabling standalone needs a backup' || return 1
  [[ $HOST_CHANGE_BACKUP_CHANGE == *'standalone: enabled -> disabled'* ]] || {
    test_fail "disable change missing from summary: $HOST_CHANGE_BACKUP_CHANGE"
    return 1
  }
  set_valid_inputs
}

test_host_change_backup_invocation_and_failure() {
  test_begin 'host-change backup invokes the plane before env writes and aborts on failure'
  set_valid_inputs
  use_isolated_install_paths host-change-invoke
  mkdir -p "$OPENFLARE_CONFIG_ROOT" "$OPENFLARE_INSTALL_DIR"
  cat >"$OPENFLARE_ENV_FILE" <<'EOF'
OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
OF_STANDALONE_RUNTIME=runsc
EOF
  chmod 600 "$OPENFLARE_ENV_FILE"
  INSTALLER_RECONFIGURE=1
  OPENFLARE_ENABLE_CONTAINERS=1
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
  OPENFLARE_STANDALONE_RUNTIME=runc
  INSTALLER_TMPDIR="$TEST_TMP/host-change-invoke"
  mkdir -p "$INSTALLER_TMPDIR"
  local log="$TEST_TMP/host-change-invoke.log"
  : >"$log"

  local order="$TEST_TMP/host-change-order.log"
  : >"$order"
  (
    prepare_config_layout() { printf 'prepare\n' >>"$order"; }
    installer_host_change_backup_or_die() { printf 'backup\n' >>"$order"; }
    write_env_configuration() { printf 'write\n' >>"$order"; }
    write_journald_cap_or_die() { printf 'journald\n' >>"$order"; }
    installer_apply_configuration_or_die
  ) || { test_fail 'configuration ordering harness failed'; return 1; }
  assert_eq $'prepare\nbackup\nwrite\njournald' "$(cat "$order")" 'backup runs before the env write and journald cap' || return 1

  : >"$order"
  INSTALLER_DRY_RUN=0
  (
    compose_command() {
      printf 'compose:' >>"$log"
      printf ' %s' "$@" >>"$log"
      printf '\n' >>"$log"
      printf 'HOST_CHANGE_BACKUP volume=vol_a backup=vbk_a status=DONE bytes=10 sha256=%s\n' "$(printf 'a%.0s' {1..64})"
      printf 'HOST_CHANGE_BACKUP_OK count=1 mode=stop durationMs=1\n'
    }
    installer_host_change_backup_or_die
    printf 'summary=%s\n' "${HOST_CHANGE_BACKUP_SUMMARY[0]}" >"$TEST_TMP/host-change-summary.txt"
  ) || { test_fail 'host-change backup invocation failed'; return 1; }
  grep -Fq 'compose: exec -T plane node /app/dist/hostChangeBackup.js --change runtime: runsc -> runc, allow-runc-single-owner: 0 -> 1 --mode stop' "$log" || {
    test_fail "unexpected host-change backup command: $(cat "$log")"
    return 1
  }
  grep -Fq 'HOST_CHANGE_BACKUP volume=vol_a backup=vbk_a status=DONE' "$TEST_TMP/host-change-summary.txt" || {
    test_fail "backup summary not captured: $(cat "$TEST_TMP/host-change-summary.txt")"
    return 1
  }

  local before
  before=$(sha256_hex "$OPENFLARE_ENV_FILE")
  : >"$log"
  if (
    compose_command() {
      printf 'compose: %s\n' "$*" >>"$log"
      printf 'host-change-backup: Host-change backups need OPENFLARE_BACKUP_AGE_RECIPIENTS with at least one age1 recipient\n' >&2
      return 1
    }
    installer_host_change_backup_or_die
  ) >"$TEST_TMP/host-change-fail.out" 2>"$TEST_TMP/host-change-fail.err"; then
    test_fail 'host-change backup failure was not fatal'
    return 1
  fi
  grep -Fq 'E_HOST_CHANGE_BACKUP' "$TEST_TMP/host-change-fail.err" || {
    test_fail "missing host-change failure code: $(cat "$TEST_TMP/host-change-fail.err")"
    return 1
  }
  grep -Fq 'OPENFLARE_BACKUP_AGE_RECIPIENTS' "$TEST_TMP/host-change-fail.err" || {
    test_fail "missing age-recipient failure detail: $(cat "$TEST_TMP/host-change-fail.err")"
    return 1
  }
  assert_eq "$before" "$(sha256_hex "$OPENFLARE_ENV_FILE")" 'failed backup leaves env byte-identical' || return 1
  if grep -Eq ' up( |$)' "$log"; then
    test_fail "failed backup restarted containers: $(cat "$log")"
    return 1
  fi

  # Unchanged flags do not call the plane at all.
  OPENFLARE_STANDALONE_RUNTIME=runsc
  : >"$log"
  (
    compose_command() { printf 'unexpected compose call: %s\n' "$*" >>"$log"; }
    installer_host_change_backup_or_die
  ) || { test_fail 'unchanged-flag reconfigure failed'; return 1; }
  [[ ! -s $log ]] || { test_fail "unchanged flags called compose: $(cat "$log")"; return 1; }
  set_valid_inputs
}

test_host_change_backup_skip_confirmation() {
  test_begin '--skip-host-change-backup requires confirmation and is summarised'
  set_valid_inputs
  use_isolated_install_paths host-change-skip
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  cat >"$OPENFLARE_ENV_FILE" <<'EOF'
OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
OF_STANDALONE_RUNTIME=runsc
EOF
  chmod 600 "$OPENFLARE_ENV_FILE"
  INSTALLER_RECONFIGURE=1
  OPENFLARE_ENABLE_CONTAINERS=1
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
  OPENFLARE_STANDALONE_RUNTIME=runc
  INSTALLER_SKIP_HOST_CHANGE_BACKUP=1
  INSTALLER_DRY_RUN=0
  INSTALLER_TMPDIR="$TEST_TMP/host-change-skip"
  mkdir -p "$INSTALLER_TMPDIR"

  expect_failure_with 'E_HOST_CHANGE_BACKUP_SKIP_CONFIRMATION' \
    installer_host_change_backup_or_die || return 1

  (
    INSTALLER_ASSUME_YES=1
    compose_command() { printf 'unexpected compose call: %s\n' "$*" >>"$TEST_TMP/host-change-skip.log"; }
    installer_host_change_backup_or_die
    [[ $HOST_CHANGE_BACKUP_SKIPPED == 1 ]]
    print_host_change_backup_summary >"$TEST_TMP/host-change-skip.summary"
  ) || { test_fail 'confirmed skip did not take effect'; return 1; }
  if [[ -s $TEST_TMP/host-change-skip.log ]]; then
    test_fail "confirmed skip still called compose: $(cat "$TEST_TMP/host-change-skip.log")"
    return 1
  fi
  local summary
  summary=$(cat "$TEST_TMP/host-change-skip.summary")
  [[ $summary == *'HOST_CHANGE_BACKUP_SKIPPED=1'* ]] || {
    test_fail "skip not noted in summary: $summary"
    return 1
  }
  set_valid_inputs
}

test_containers_enable_on_existing_install() {
  test_begin 'enabling containers on an existing install only adds keys and keeps every secret'
  set_valid_inputs
  use_isolated_install_paths ctrs-upgrade
  validate_input_configuration
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  collect_or_generate_secrets
  local before after
  before=$(render_env_content)
  printf '%s\n' "$before" >"$OPENFLARE_ENV_FILE"
  chmod 600 "$OPENFLARE_ENV_FILE"

  # Rerun: --reconfigure --enable-containers, fresh process state.
  set_valid_inputs
  use_isolated_install_paths ctrs-upgrade
  reset_tracked_input_marks
  INSTALLER_RECONFIGURE=1
  OPENFLARE_ENABLE_CONTAINERS=1
  INPUT_EXPLICIT_OPENFLARE_ENABLE_CONTAINERS=1
  reconfigure_load_existing_nonsecrets
  validate_input_configuration
  collect_or_generate_secrets
  INSTALLER_DOCKER_SOCKET_GID=998
  after=$(render_env_content)
  validate_rendered_env_or_die "$after"

  local removed added
  removed=$(comm -23 <(printf '%s\n' "$before" | sort) <(printf '%s\n' "$after" | sort))
  added=$(comm -13 <(printf '%s\n' "$before" | sort) <(printf '%s\n' "$after" | sort))
  assert_eq 'COMPOSE_PROFILES=tls' "$removed" 'only the profile line changes' || return 1
  if printf '%s\n' "$added" | grep -Ev '^(COMPOSE_PROFILES=tls,containers|OPENFLARE_ENABLE_CONTAINERS=1|OF_CONTAINER_[A-Z_]+=.*|OF_DOCKER_SOCKET_GID=998)$' | grep -q .; then
    test_fail "enabling containers added unexpected env lines: $added"
    return 1
  fi
  assert_content_line "$after" 'COMPOSE_PROFILES=tls,containers' || return 1
  local key
  for key in "${INSTALLER_SECRET_KEY_LIST[@]}"; do
    assert_eq "$(printf '%s\n' "$before" | grep "^$key=" || true)" "$(printf '%s\n' "$after" | grep "^$key=" || true)" "secret $key unchanged" || return 1
  done

  # Precheck on the running default install: the cell's loopback ports live
  # in the bridge netns today, so any host listener on them is foreign.
  local sock="$TEST_TMP/ctrs-docker.sock" busy
  python3 -c 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$sock"
  for busy in 9090 9091 9493 9494 9495 19543 18080; do
    (
      INSTALLER_DOCKER_SOCKET_PATH=$sock
      installer_controlled_docker() {
        case "$1" in
          info) printf '{"runc":{},"runsc":{"runtimeArgs":["--network=host"]}}\n' ;;
          ps) [[ "$*" == *service=of-host* ]] && printf 'abc\n' ;;
        esac
        return 0
      }
      command_exists() { [[ $1 == docker ]]; }
      port_in_use() { [[ $1 == "$busy" ]]; }
      print_port_diagnostics() { :; }
      stat() { printf '998\n'; }
      preflight_containers
    ) >/dev/null 2>"$TEST_TMP/ctrs-port.err" && {
      test_fail "preflight accepted busy tcp/$busy"
      return 1
    }
    grep -Fq "E_PORT_BUSY" "$TEST_TMP/ctrs-port.err" && grep -Fq "tcp/$busy " "$TEST_TMP/ctrs-port.err" || {
      test_fail "unexpected preflight failure for tcp/$busy: $(cat "$TEST_TMP/ctrs-port.err")"
      return 1
    }
  done
  # All free, runsc registered, gid readable: the precheck passes and
  # records the socket gid for the env file.
  (
    INSTALLER_DOCKER_SOCKET_PATH=$sock
    installer_controlled_docker() { [[ $1 == info ]] && printf '{"runsc":{"runtimeArgs":["--network=host"]}}\n'; return 0; }
    command_exists() { [[ $1 == docker ]]; }
    port_in_use() { return 1; }
    stat() { printf '998\n'; }
    preflight_containers
    [[ $INSTALLER_DOCKER_SOCKET_GID == 998 ]]
  ) || { test_fail 'preflight rejected a ready host'; return 1; }
  set_valid_inputs
}


test_containers_disable_guard() {
  test_begin 'disabling containers refuses active declarations and unknown rollback state'
  set_valid_inputs
  use_isolated_install_paths ctrs-disable-guard
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  printf '%s
' 'OPENFLARE_ENABLE_CONTAINERS=1' >"$OPENFLARE_ENV_FILE"
  OPENFLARE_ENABLE_CONTAINERS=0
  OPENFLARE_ENABLE_BUILDS=0
  INSTALLER_ALLOW_DISABLE_CONTAINERS_WITH_ACTIVE_WORKERS=0

  if (
    edge_plane_api_request() {
      EDGE_PLANE_RC=0 EDGE_PLANE_STATUS=200
      EDGE_PLANE_BODY='{"data":{"containers":[{"workerId":"team-1:nginx-worker"}]}}'
      return 0
    }
    containers_disable_guard_or_die
  ) >/dev/null 2>"$TEST_TMP/ctrs-guard-active.err"; then
    test_fail 'disable guard accepted an active container declaration'
    return 1
  fi
  grep -Fq 'E_CONTAINERS_ROLLBACK_WORKERS' "$TEST_TMP/ctrs-guard-active.err" || {
    test_fail "unexpected active-declaration error: $(cat "$TEST_TMP/ctrs-guard-active.err")"
    return 1
  }

  if ! (
    edge_plane_api_request() {
      EDGE_PLANE_RC=0 EDGE_PLANE_STATUS=200
      EDGE_PLANE_BODY='{"data":{"containers":[]}}'
      return 0
    }
    containers_disable_guard_or_die
  ) >/dev/null 2>"$TEST_TMP/ctrs-guard-empty.err"; then
    test_fail "disable guard rejected an empty container projection: $(cat "$TEST_TMP/ctrs-guard-empty.err")"
    return 1
  fi

  if (
    edge_plane_api_request() {
      EDGE_PLANE_RC=7 EDGE_PLANE_STATUS=000 EDGE_PLANE_ERROR='connection refused' EDGE_PLANE_BODY=''
      return 7
    }
    containers_disable_guard_or_die
  ) >/dev/null 2>"$TEST_TMP/ctrs-guard-unknown.err"; then
    test_fail 'disable guard accepted an unknown container projection'
    return 1
  fi
  grep -Fq 'E_CONTAINERS_ROLLBACK_UNKNOWN' "$TEST_TMP/ctrs-guard-unknown.err" || {
    test_fail "unexpected unknown-state error: $(cat "$TEST_TMP/ctrs-guard-unknown.err")"
    return 1
  }

  if ! (
    INSTALLER_ALLOW_DISABLE_CONTAINERS_WITH_ACTIVE_WORKERS=1
    edge_plane_api_request() { return 99; }
    containers_disable_guard_or_die
  ) >/dev/null 2>"$TEST_TMP/ctrs-guard-override.err"; then
    test_fail "explicit disaster-recovery override did not bypass the plane query: $(cat "$TEST_TMP/ctrs-guard-override.err")"
    return 1
  fi
  grep -Fq 'CONTAINERS_DISABLE_WITH_ACTIVE_WORKERS' "$TEST_TMP/ctrs-guard-override.err" || {
    test_fail 'explicit disaster-recovery override did not emit a warning'
    return 1
  }
  set_valid_inputs
  INSTALLER_ALLOW_DISABLE_CONTAINERS_WITH_ACTIVE_WORKERS=0
}

test_standalone_public_tcp_inputs_and_env() {
  test_begin 'standalone public TCP: off by default, validated, persisted only when set'
  installer_init_defaults
  assert_eq '' "$OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS" 'public TCP is off by default' || return 1
  assert_eq 20000-20999 "$OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS" 'default port pool' || return 1
  installer_parse_args --enable-containers --enable-standalone-containers \
    --standalone-public-tcp-address 203.0.113.10 --standalone-public-tcp-ports=21000-21099 --
  assert_eq 203.0.113.10 "$OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS" 'address flag parsing' || return 1
  assert_eq 21000-21099 "$OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS" 'ports = form parsing' || return 1
  assert_eq 1 "${INPUT_EXPLICIT_OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS:-0}" 'address marked explicit' || return 1
  installer_init_defaults
  installer_parse_args --enable-containers --enable-standalone-containers \
    --standalone-public-tcp-address off --
  assert_eq off "$OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS" 'off opt-out flag parsing' || return 1
  assert_eq 1 "${INPUT_EXPLICIT_OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS:-0}" 'off opt-out marked explicit' || return 1

  set_valid_inputs
  use_isolated_install_paths standalone-public-tcp
  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=203.0.113.10
  expect_failure_with 'requires --enable-standalone-containers' validate_input_configuration || return 1
  OPENFLARE_ENABLE_CONTAINERS=1
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
  local bad
  for bad in 'http://203.0.113.10' '203.0.113.10:5432' 'a b' '-bad.example'; do
    OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=$bad
    expect_failure_with 'must be an IP address, host name or off' validate_input_configuration || return 1
  done
  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=db.example.com
  for bad in 20000 80-90 30000-20000 20000-70000; do
    OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS=$bad
    expect_failure_with '--standalone-public-tcp-ports' validate_input_configuration || return 1
  done
  OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS=20000-30000
  expect_failure_with 'more than 8192 ports' validate_input_configuration || return 1
  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=2001:db8::10
  OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS=20000-20999
  validate_input_configuration

  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  collect_or_generate_secrets
  INSTALLER_DOCKER_SOCKET_GID=998
  local content
  content=$(render_env_content)
  validate_rendered_env_or_die "$content"
  assert_content_line "$content" 'OF_STANDALONE_PUBLIC_TCP_ADDRESS=2001:db8::10' || return 1
  assert_content_line "$content" 'OF_STANDALONE_PUBLIC_TCP_PORTS=20000-20999' || return 1
  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=''
  content=$(render_env_content)
  if printf '%s\n' "$content" | grep -Eq '^OF_STANDALONE_PUBLIC_TCP_'; then
    test_fail 'public TCP keys rendered while it is off'
    return 1
  fi
  set_valid_inputs
}

test_tcp_ingress_ports_inputs_and_env() {
  test_begin 'worker TCP ingress: off by default, validated, rendered with its profile only when set'
  local content bad
  installer_init_defaults
  assert_eq '' "$OPENFLARE_TCP_INGRESS_PORTS" 'worker TCP ingress is off by default' || return 1
  installer_parse_args --tcp-ingress-ports 30000-30099 --
  assert_eq 30000-30099 "$OPENFLARE_TCP_INGRESS_PORTS" 'flag parsing' || return 1
  assert_eq 1 "${INPUT_EXPLICIT_OPENFLARE_TCP_INGRESS_PORTS:-0}" 'flag marked explicit' || return 1
  installer_init_defaults
  installer_parse_args --tcp-ingress-ports=off --
  assert_eq off "$OPENFLARE_TCP_INGRESS_PORTS" '= form parsing' || return 1

  set_valid_inputs
  use_isolated_install_paths tcp-ingress
  for bad in 30000 80-90 30000-20000 30000-70000 'a-b'; do
    OPENFLARE_TCP_INGRESS_PORTS=$bad
    expect_failure_with '--tcp-ingress-ports' validate_input_configuration || return 1
  done
  OPENFLARE_TCP_INGRESS_PORTS=30000-40000
  expect_failure_with 'more than 8192 ports' validate_input_configuration || return 1
  OPENFLARE_ENABLE_CONTAINERS=1
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=203.0.113.10
  OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS=20000-20999
  OPENFLARE_TCP_INGRESS_PORTS=20900-21099
  expect_failure_with 'overlaps --standalone-public-tcp-ports' validate_input_configuration || return 1
  set_valid_inputs
  use_isolated_install_paths tcp-ingress
  OPENFLARE_TCP_INGRESS_PORTS=off
  validate_input_configuration
  assert_eq '' "$OPENFLARE_TCP_INGRESS_PORTS" 'off normalizes to empty' || return 1

  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  collect_or_generate_secrets
  content=$(render_env_content)
  validate_rendered_env_or_die "$content"
  if printf '%s\n' "$content" | grep -Eq '^OF_TCP_INGRESS_PORTS=|tcpingress'; then
    test_fail 'worker TCP ingress rendered while it is off'
    return 1
  fi
  OPENFLARE_TCP_INGRESS_PORTS=30000-30099
  validate_input_configuration
  content=$(render_env_content)
  validate_rendered_env_or_die "$content"
  assert_content_line "$content" 'OF_TCP_INGRESS_PORTS=30000-30099' || return 1
  assert_content_line "$content" 'COMPOSE_PROFILES=tls,tcpingress' || return 1
  set_valid_inputs
}

test_standalone_public_tcp_default_and_opt_out() {
  test_begin 'standalone public TCP: default-on with the detected IPv4, off opt-out, reconfigure preserve and NAT guard'
  local content out

  # Fresh install, Standalone enabled, no flag: advertise the detected public
  # IPv4 and the default pool.
  set_valid_inputs
  reset_tracked_input_marks
  use_isolated_install_paths standalone-public-tcp-default
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  OPENFLARE_ENABLE_CONTAINERS=1
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=''
  OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS=20000-20999
  INPUT_EXPLICIT_OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=0
  INSTALLER_RECONFIGURE=0
  OPENFLARE_PUBLIC_IPV4=8.8.8.8
  INSTALLER_PUBLIC_IPV4_SOURCE=detected
  ipv4_address_is_local() { [[ $1 == 8.8.8.8 ]]; }
  resolve_standalone_public_tcp_or_die
  assert_eq 8.8.8.8 "$OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS" \
    'fresh install defaults public TCP to the detected public IPv4' || return 1
  assert_eq 20000-20999 "$OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS" \
    'fresh install keeps the default port pool' || return 1
  validate_input_configuration
  collect_or_generate_secrets
  INSTALLER_DOCKER_SOCKET_GID=998
  content=$(render_env_content)
  validate_rendered_env_or_die "$content"
  assert_content_line "$content" 'OF_STANDALONE_PUBLIC_TCP_ADDRESS=8.8.8.8' || return 1
  assert_content_line "$content" 'OF_STANDALONE_PUBLIC_TCP_PORTS=20000-20999' || return 1
  unset -f ipv4_address_is_local

  # Unacknowledged NAT / split horizon: the resolved address is not local and
  # the operator did not supply it, so public TCP stays off and says why.
  set_valid_inputs
  use_isolated_install_paths standalone-public-tcp-nat
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  OPENFLARE_ENABLE_CONTAINERS=1
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=''
  INPUT_EXPLICIT_OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=0
  INSTALLER_RECONFIGURE=0
  OPENFLARE_PUBLIC_IPV4=198.51.100.20
  INSTALLER_PUBLIC_IPV4_SOURCE=detected
  ipv4_address_is_local() { return 1; }
  out="$TEST_TMP/standalone-public-tcp-nat.err"
  resolve_standalone_public_tcp_or_die 2>"$out"
  assert_eq '' "$OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS" \
    'unacknowledged NAT leaves public TCP off' || return 1
  grep -Fq 'public TCP stays off' "$out" || {
    test_fail "NAT guard did not explain why public TCP stayed off: $(cat "$out")"
    return 1
  }

  # The same non-local address is advertised only when the operator supplied it
  # explicitly, which is the existing NAT acknowledgement.
  INSTALLER_PUBLIC_IPV4_SOURCE=explicit
  resolve_standalone_public_tcp_or_die
  assert_eq 198.51.100.20 "$OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS" \
    'explicit public IPv4 acknowledges NAT and is advertised' || return 1
  unset -f ipv4_address_is_local

  # An explicit address always wins over the detected default.
  set_valid_inputs
  use_isolated_install_paths standalone-public-tcp-explicit
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  OPENFLARE_ENABLE_CONTAINERS=1
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=db.example.com
  INPUT_EXPLICIT_OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=1
  INSTALLER_RECONFIGURE=0
  OPENFLARE_PUBLIC_IPV4=203.0.113.10
  INSTALLER_PUBLIC_IPV4_SOURCE=detected
  ipv4_address_is_local() { return 0; }
  resolve_standalone_public_tcp_or_die
  assert_eq db.example.com "$OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS" \
    'explicit address is not replaced by the detected default' || return 1
  unset -f ipv4_address_is_local

  # Explicit opt-out is validated, kept as `off`, persisted, and not overridden
  # by an explicit public IPv4.
  set_valid_inputs
  use_isolated_install_paths standalone-public-tcp-off
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  OPENFLARE_ENABLE_CONTAINERS=1
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=off
  INPUT_EXPLICIT_OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=1
  INSTALLER_RECONFIGURE=0
  OPENFLARE_PUBLIC_IPV4=8.8.8.8
  INSTALLER_PUBLIC_IPV4_SOURCE=explicit
  resolve_standalone_public_tcp_or_die
  assert_eq off "$OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS" \
    'off opt-out is not overridden by an explicit public IPv4' || return 1
  validate_input_configuration
  collect_or_generate_secrets
  content=$(render_env_content)
  assert_content_line "$content" 'OF_STANDALONE_PUBLIC_TCP_ADDRESS=off' || return 1
  assert_content_line "$content" 'OF_STANDALONE_PUBLIC_TCP_PORTS=20000-20999' || return 1

  # Standalone disabled: off is harmless, a real address still fails, and no
  # public TCP keys are rendered.
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=0
  validate_input_configuration
  content=$(render_env_content)
  if printf '%s\n' "$content" | grep -Eq '^OF_STANDALONE_PUBLIC_TCP_'; then
    test_fail 'public TCP keys rendered while Standalone is disabled'
    return 1
  fi
  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=203.0.113.10
  INSTALLER_RECONFIGURE=0
  expect_failure_with 'requires --enable-standalone-containers' validate_input_configuration || return 1

  # Reconfigure keeps a stored opt-out instead of turning the default back on.
  set_valid_inputs
  reset_tracked_input_marks
  use_isolated_install_paths standalone-public-tcp-reconfigure
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  cat >"$OPENFLARE_ENV_FILE" <<'EOF'
OPENFLARE_VERSION=v1.2.3
OPENFLARE_ENABLE_CONTAINERS=1
OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
OF_STANDALONE_RUNTIME=runsc
OF_STANDALONE_PUBLIC_TCP_ADDRESS=off
OF_STANDALONE_PUBLIC_TCP_PORTS=20000-20999
EOF
  INPUT_EXPLICIT_OPENFLARE_ENABLE_CONTAINERS=0
  INPUT_EXPLICIT_OPENFLARE_ENABLE_STANDALONE_CONTAINERS=0
  INPUT_EXPLICIT_OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=0
  INPUT_EXPLICIT_OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS=0
  OPENFLARE_ENABLE_CONTAINERS=0
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=0
  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=''
  OPENFLARE_PUBLIC_IPV4=203.0.113.10
  INSTALLER_PUBLIC_IPV4_SOURCE=explicit
  INSTALLER_RECONFIGURE=1
  reconfigure_load_existing_nonsecrets
  assert_eq off "$OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS" \
    'reconfigure loads the stored opt-out' || return 1
  ipv4_address_is_local() { return 0; }
  resolve_standalone_public_tcp_or_die
  assert_eq off "$OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS" \
    'reconfigure does not turn a stored opt-out back on' || return 1
  unset -f ipv4_address_is_local

  # Reconfigure on an existing install with an empty stored address stays off.
  cat >"$OPENFLARE_ENV_FILE" <<'EOF'
OPENFLARE_VERSION=v1.2.3
OPENFLARE_ENABLE_CONTAINERS=1
OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
OF_STANDALONE_RUNTIME=runsc
EOF
  INPUT_EXPLICIT_OPENFLARE_ENABLE_CONTAINERS=0
  INPUT_EXPLICIT_OPENFLARE_ENABLE_STANDALONE_CONTAINERS=0
  INPUT_EXPLICIT_OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=0
  OPENFLARE_ENABLE_CONTAINERS=0
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=0
  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=''
  reconfigure_load_existing_nonsecrets
  assert_eq '' "$OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS" \
    'reconfigure loads an empty stored address' || return 1
  resolve_standalone_public_tcp_or_die
  assert_eq '' "$OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS" \
    'reconfigure does not default an empty address on' || return 1

  # A plain installer rerun on an existing installation is not a fresh install,
  # so it also keeps the empty stored state instead of enabling the pool.
  set_valid_inputs
  use_isolated_install_paths standalone-public-tcp-existing
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  printf 'OPENFLARE_VERSION=v1.2.3\n' >"$OPENFLARE_ENV_FILE"
  OPENFLARE_ENABLE_CONTAINERS=1
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=''
  INPUT_EXPLICIT_OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=0
  INSTALLER_RECONFIGURE=0
  OPENFLARE_PUBLIC_IPV4=8.8.8.8
  INSTALLER_PUBLIC_IPV4_SOURCE=detected
  ipv4_address_is_local() { return 0; }
  resolve_standalone_public_tcp_or_die
  assert_eq '' "$OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS" \
    'an existing installation is not changed silently' || return 1
  unset -f ipv4_address_is_local

  set_valid_inputs
}

test_install_summary_reports_standalone_public_tcp() {
  test_begin 'install summary reports the standalone public TCP address, pool and firewall reminder'
  set_valid_inputs
  INTEGRATION_GAPS=()
  OPENFLARE_CONSOLE_HOST=console.example.com
  OPENFLARE_WORKER_BASE_DOMAIN=example.com
  OPENFLARE_ENV_FILE="$TEST_TMP/summary.env"
  INSTALLER_DNS_CHECK_SKIPPED=0
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=203.0.113.10
  OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS=21000-21099
  local out
  out=$(print_install_summary)
  printf '%s\n' "$out" | grep -Fq \
    'Public TCP: 203.0.113.10 ports 21000-21099 (allow this TCP range in the host firewall / cloud security group)' || {
    test_fail "summary lacks the public TCP address, pool and firewall reminder: $out"
    return 1
  }
  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=off
  out=$(print_install_summary)
  printf '%s\n' "$out" | grep -Fq \
    'Public TCP: off (enable with install.sh --reconfigure --standalone-public-tcp-address <address>)' || {
    test_fail "summary lacks the disable hint: $out"
    return 1
  }
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=0
  out=$(print_install_summary)
  if printf '%s\n' "$out" | grep -Fq 'Public TCP'; then
    test_fail "summary mentions public TCP while Standalone is disabled: $out"
    return 1
  fi
  set_valid_inputs
}

test_builds_runtime_inputs_env_and_compose() {
  test_begin 'builds runtime policy is rendered from trust mode and passed to compose'
  installer_init_defaults
  installer_parse_args --trust-mode shared --enable-builds --
  assert_eq 1 "$OPENFLARE_ENABLE_BUILDS" 'enable-builds flag parsing' || return 1
  assert_eq shared "$OPENFLARE_TRUST_MODE" 'trust-mode flag parsing' || return 1
  assert_eq 1 "${INPUT_EXPLICIT_OPENFLARE_ENABLE_BUILDS:-0}" 'enable-builds marked explicit' || return 1
  installer_init_defaults
  installer_parse_args --disable-builds --
  assert_eq 0 "$OPENFLARE_ENABLE_BUILDS" 'disable-builds flag parsing' || return 1

  set_valid_inputs
  use_isolated_install_paths builds-runtime
  OPENFLARE_ENABLE_BUILDS=yes
  expect_failure_with 'OPENFLARE_ENABLE_BUILDS' validate_input_configuration || return 1

  # Shared trust mode requires fail-closed gVisor builds.
  set_valid_inputs
  use_isolated_install_paths builds-shared
  OPENFLARE_ENABLE_BUILDS=1
  PLANE_BUILD_REGISTRY_HOST=registry.example.com
  OPENFLARE_TRUST_MODE=shared
  validate_input_configuration
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  collect_or_generate_secrets
  local content
  content=$(render_env_content)
  validate_rendered_env_or_die "$content"
  assert_content_line "$content" 'OPENFLARE_ENABLE_BUILDS=1' || return 1
  assert_content_line "$content" 'BUILD_RUNNER_RUNTIME=runsc' || return 1
  assert_content_line "$content" 'COMPOSE_PROFILES=tls,builds' || return 1

  # Single-owner keeps today's probe-and-warn behavior as the default.
  set_valid_inputs
  use_isolated_install_paths builds-single
  OPENFLARE_ENABLE_BUILDS=1
  PLANE_BUILD_REGISTRY_HOST=registry.example.com
  validate_input_configuration
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  collect_or_generate_secrets
  content=$(render_env_content)
  validate_rendered_env_or_die "$content"
  assert_content_line "$content" 'BUILD_RUNNER_RUNTIME=auto' || return 1
  assert_content_line "$content" 'COMPOSE_PROFILES=tls,builds' || return 1

  # Disabled builds leaves the env byte-shape free of these keys.
  OPENFLARE_ENABLE_BUILDS=0
  content=$(render_env_content)
  if printf '%s\n' "$content" | grep -Eq '^(OPENFLARE_ENABLE_BUILDS|BUILD_RUNNER_RUNTIME)='; then
    test_fail 'builds runtime keys rendered while builds is disabled'
    return 1
  fi
  if printf '%s\n' "$content" | grep -Fq 'COMPOSE_PROFILES=tls,builds'; then
    test_fail 'builds profile rendered while builds is disabled'
    return 1
  fi

  # Reconfigure preserves a manually enabled builds profile and derives the
  # runtime from the stored trust mode.
  printf '%s\n' 'OPENFLARE_ENABLE_CONTAINERS=0' >"$OPENFLARE_ENV_FILE"
  printf '%s\n' 'COMPOSE_PROFILES=tls,gitdeploy,builds' >>"$OPENFLARE_ENV_FILE"
  chmod 600 "$OPENFLARE_ENV_FILE"
  set_valid_inputs
  use_isolated_install_paths builds-single
  reset_tracked_input_marks
  INSTALLER_RECONFIGURE=1
  reconfigure_load_existing_nonsecrets
  assert_eq 1 "$OPENFLARE_ENABLE_BUILDS" 'reconfigure keeps manual builds profile' || return 1

  local log="$TEST_TMP/builds-compose.log"
  mkdir -p "$OPENFLARE_INSTALL_DIR"
  : >"$log"
  (
    compose_controlled_docker() { printf '%s ' "$@" >>"$TEST_TMP/builds-compose.log"; echo >>"$TEST_TMP/builds-compose.log"; }
    OPENFLARE_ENABLE_BUILDS=1
    compose_command config
  ) || { test_fail 'compose_command failed with builds enabled'; return 1; }
  grep -Fq -- '--profile builds' "$log" || {
    test_fail "builds profile was not passed to compose: $(cat "$log")"
    return 1
  }
  : >"$log"
  (
    compose_controlled_docker() { printf '%s ' "$@" >>"$TEST_TMP/builds-compose.log"; echo >>"$TEST_TMP/builds-compose.log"; }
    OPENFLARE_ENABLE_BUILDS=0
    compose_command config
  ) || { test_fail 'compose_command failed with builds disabled'; return 1; }
  if grep -Fq -- '--profile builds' "$log"; then
    test_fail "disabled builds profile was passed to compose: $(cat "$log")"
    return 1
  fi
  set_valid_inputs
}


test_builds_bootstrap_inputs_and_validation() {
  test_begin 'builds bootstrap: registry host input validation and conflict refusals'
  installer_init_defaults
  installer_parse_args --enable-builds --build-registry-host registry.example.com --
  assert_eq registry.example.com "$PLANE_BUILD_REGISTRY_HOST" 'space-form registry host parsing' || return 1
  installer_init_defaults
  installer_parse_args --enable-builds --build-registry-host=registry2.example.com --
  assert_eq registry2.example.com "$PLANE_BUILD_REGISTRY_HOST" 'equals-form registry host parsing' || return 1

  # A missing host derives the canonical registry.<worker-base-domain> name —
  # the same default the interactive prompt offers — so the bare
  # `--reconfigure --enable-builds` the console documents works end to end.
  set_valid_inputs
  use_isolated_install_paths builds-inputs
  OPENFLARE_ENABLE_BUILDS=1
  validate_input_configuration
  assert_eq registry.example.com "$PLANE_BUILD_REGISTRY_HOST" 'registry host derives from the worker base domain' || return 1
  case ,$PLANE_RESERVED_WORKER_LABELS, in
    *,registry,*) ;;
    *)
      test_fail "derived registry host was not reserved from the tenant wildcard: $PLANE_RESERVED_WORKER_LABELS"
      return 1
      ;;
  esac
  PLANE_BUILD_REGISTRY_HOST=''
  OPENFLARE_ENABLE_BUILDS=0
  validate_input_configuration
  OPENFLARE_ENABLE_BUILDS=1

  # Shape: ports, schemes and single labels are not registry hostnames. An
  # operator-supplied host:port is refused; only a stored legacy value is
  # migrated (test_builds_legacy_registry_port_migrates_on_reconfigure).
  PLANE_BUILD_REGISTRY_HOST=registry.example.com:5000
  INPUT_EXPLICIT_PLANE_BUILD_REGISTRY_HOST=1
  expect_failure_with 'must be a hostname, not a URL or address with a port' validate_input_configuration || return 1
  INPUT_EXPLICIT_PLANE_BUILD_REGISTRY_HOST=0
  PLANE_BUILD_REGISTRY_HOST='https://registry.example.com'
  expect_failure_with 'PLANE_BUILD_REGISTRY_HOST' validate_input_configuration || return 1
  PLANE_BUILD_REGISTRY_HOST=registry
  expect_failure_with 'must be a fully qualified DNS name' validate_input_configuration || return 1

  # Uppercase input normalizes to lowercase.
  PLANE_BUILD_REGISTRY_HOST=Registry.Example.COM
  validate_input_configuration
  assert_eq registry.example.com "$PLANE_BUILD_REGISTRY_HOST" 'registry host normalizes to lowercase' || return 1

  # Conflicts with every other exact management or apex host are refused.
  PLANE_BUILD_REGISTRY_HOST=example.com
  expect_failure_with 'must not be an apex or worker base domain' validate_input_configuration || return 1
  PLANE_BUILD_REGISTRY_HOST=console.example.com
  expect_failure_with 'must differ from OPENFLARE_CONSOLE_HOST' validate_input_configuration || return 1
  PLANE_BUILD_REGISTRY_HOST=api.example.com
  expect_failure_with 'must differ from OPENFLARE_API_HOST' validate_input_configuration || return 1

  # Multi-level names under the worker base domain would be swallowed by the
  # tenant wildcard; a single label is reserved instead.
  PLANE_BUILD_REGISTRY_HOST=deep.registry.example.com
  expect_failure_with 'must not be a multi-level name below OPENFLARE_WORKER_BASE_DOMAIN' validate_input_configuration || return 1
  PLANE_BUILD_REGISTRY_HOST=registry.example.com
  PLANE_RESERVED_WORKER_LABELS=console,api
  validate_input_configuration
  case ,$PLANE_RESERVED_WORKER_LABELS, in
    *,registry,*) ;;
    *)
      test_fail "single-label registry host was not reserved from the tenant wildcard: $PLANE_RESERVED_WORKER_LABELS"
      return 1
      ;;
  esac

  # A registry host outside the worker base domain needs no reserved label,
  # but is still a valid input.
  set_valid_inputs
  use_isolated_install_paths builds-inputs-outside
  OPENFLARE_ENABLE_BUILDS=1
  PLANE_BUILD_REGISTRY_HOST=registry.other-example.com
  validate_input_configuration
}

test_builds_legacy_registry_port_migrates_on_reconfigure() {
  test_begin 'builds reconfigure: a stored legacy host:port registry value migrates to the bare edge host'
  set_valid_inputs
  INSTALLER_DRY_RUN=0
  use_isolated_install_paths builds-legacy-port
  OPENFLARE_ENABLE_BUILDS=1
  PLANE_BUILD_REGISTRY_HOST=registry.example.com
  validate_input_configuration
  prepare_config_layout
  write_env_configuration

  # Builds set up by hand before the edge route stored host:5000, with the
  # bare name carried in PLANE_BUILD_REGISTRY_HOSTNAME.
  local legacy_env="$TEST_TMP/builds-legacy-port.env"
  sed 's/^PLANE_BUILD_REGISTRY_HOST=registry\.example\.com$/PLANE_BUILD_REGISTRY_HOST=registry.example.com:5000/' \
    "$OPENFLARE_ENV_FILE" >"$legacy_env"
  cat "$legacy_env" >"$OPENFLARE_ENV_FILE"
  assert_file_line "$OPENFLARE_ENV_FILE" 'PLANE_BUILD_REGISTRY_HOST=registry.example.com:5000' || return 1

  INSTALLER_RECONFIGURE=1
  PLANE_BUILD_REGISTRY_HOST=''
  OPENFLARE_ENABLE_BUILDS=0
  INPUT_EXPLICIT_PLANE_BUILD_REGISTRY_HOST=0
  reconfigure_load_existing_nonsecrets
  assert_eq registry.example.com:5000 "$PLANE_BUILD_REGISTRY_HOST" 'reconfigure loads the stored legacy value' || return 1

  local log_file="$TEST_TMP/builds-legacy-port.log"
  validate_input_configuration 2>"$log_file" || {
    test_fail "reconfigure with a stored host:port registry value failed: $(cat "$log_file")"; return 1; }
  assert_eq registry.example.com "$PLANE_BUILD_REGISTRY_HOST" 'stored host:port migrates to the bare host' || return 1
  grep -Fq 'migrating stored registry.example.com:5000 to registry.example.com' "$log_file" || {
    test_fail "legacy registry migration notice missing: $(cat "$log_file")"; return 1; }

  write_env_configuration
  assert_file_line "$OPENFLARE_ENV_FILE" 'PLANE_BUILD_REGISTRY_HOST=registry.example.com' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'PLANE_BUILD_REGISTRY_HOSTNAME=registry.example.com' || return 1
  if grep -q '^PLANE_BUILD_REGISTRY_HOST.*:5000' "$OPENFLARE_ENV_FILE"; then
    test_fail 'the legacy registry port survived the reconfigure env write'
    return 1
  fi
  INSTALLER_RECONFIGURE=0
}

test_builds_secret_generation_and_preservation() {
  test_begin 'builds bootstrap: secrets are generated once, kept across re-runs, TLS placeholders never overwritten'
  set_valid_inputs
  INSTALLER_DRY_RUN=0
  use_isolated_install_paths builds-secrets
  OPENFLARE_ENABLE_BUILDS=1
  PLANE_BUILD_REGISTRY_HOST=registry.example.com

  validate_input_configuration
  prepare_config_layout
  write_env_configuration

  # The env file carries the full bootstrap wiring and no raw secret values.
  assert_file_line "$OPENFLARE_ENV_FILE" 'OPENFLARE_ENABLE_BUILDS=1' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'PLANE_IMAGE_BUILDS=1' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'PLANE_BUILD_REGISTRY_HOST=registry.example.com' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'PLANE_BUILD_REGISTRY_HOSTNAME=registry.example.com' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'PLANE_BUILD_RUNNER_TOKEN_FILE=/run/secrets/build_runner_token' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE=/run/secrets/build_registry_credential_secret' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" "OPENFLARE_BUILD_RUNNER_TOKEN_SOURCE=$OPENFLARE_CONFIG_ROOT/secrets/build_runner_token" || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" "OPENFLARE_BUILD_REGISTRY_CREDENTIAL_SECRET_SOURCE=$OPENFLARE_CONFIG_ROOT/secrets/build_registry_credential_secret" || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" "OPENFLARE_BUILD_REGISTRY_TLS_CERT_SOURCE=$OPENFLARE_CONFIG_ROOT/secrets/build_registry_tls_cert" || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" "OPENFLARE_BUILD_REGISTRY_TLS_KEY_SOURCE=$OPENFLARE_CONFIG_ROOT/secrets/build_registry_tls_key" || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'COMPOSE_PROFILES=tls,builds' || return 1

  local token_file="$OPENFLARE_CONFIG_ROOT/secrets/build_runner_token"
  local credential_file="$OPENFLARE_CONFIG_ROOT/secrets/build_registry_credential_secret"
  local cert_file="$OPENFLARE_CONFIG_ROOT/secrets/build_registry_tls_cert"
  local key_file="$OPENFLARE_CONFIG_ROOT/secrets/build_registry_tls_key"
  [[ -f $token_file ]] || { test_fail 'build runner token file missing'; return 1; }
  [[ -f $credential_file ]] || { test_fail 'build registry credential secret file missing'; return 1; }
  assert_eq 640 "$(file_mode "$token_file")" 'build runner token file mode' || return 1
  assert_eq 640 "$(file_mode "$credential_file")" 'credential secret file mode' || return 1
  local token_value credential_value
  token_value=$(cat "$token_file")
  credential_value=$(cat "$credential_file")
  ((${#token_value} >= 32)) || { test_fail 'generated build runner token is too short'; return 1; }
  ((${#credential_value} >= 32)) || { test_fail 'generated credential secret is too short'; return 1; }
  [[ $token_value != "$credential_value" ]] || {
    test_fail 'build runner token and credential secret must be generated distinct'; return 1; }
  if grep -Fq "$token_value" "$OPENFLARE_ENV_FILE" || grep -Fq "$credential_value" "$OPENFLARE_ENV_FILE"; then
    test_fail 'raw builds secret material rendered into the env file'
    return 1
  fi

  # Fresh TLS placeholders exist and are empty: tls-materializer fills them in
  # place once the edge has issued the certificate.
  [[ -f $cert_file && ! -s $cert_file ]] || { test_fail 'TLS certificate placeholder missing or non-empty'; return 1; }
  [[ -f $key_file && ! -s $key_file ]] || { test_fail 'TLS key placeholder missing or non-empty'; return 1; }

  # A repeated run preserves the generated secrets byte for byte.
  cp "$OPENFLARE_ENV_FILE" "$TEST_TMP/builds-env-before-repeat"
  write_env_configuration
  assert_eq "$token_value" "$(cat "$token_file")" 'build runner token preserved across re-run' || return 1
  assert_eq "$credential_value" "$(cat "$credential_file")" 'credential secret preserved across re-run' || return 1
  cmp -s "$TEST_TMP/builds-env-before-repeat" "$OPENFLARE_ENV_FILE" || {
    test_fail 'repeated builds env write was not idempotent'; return 1; }

  # Operator-supplied TLS material is never overwritten by the placeholder writer.
  printf '%s\n' 'operator-cert-material' >"$cert_file"
  printf '%s\n' 'operator-key-material' >"$key_file"
  write_env_configuration
  assert_eq 'operator-cert-material' "$(cat "$cert_file")" 'operator TLS certificate preserved' || return 1
  assert_eq 'operator-key-material' "$(cat "$key_file")" 'operator TLS key preserved' || return 1

  # Reconfigure reloads the stored registry host instead of dropping it.
  INSTALLER_RECONFIGURE=1
  PLANE_BUILD_REGISTRY_HOST=''
  OPENFLARE_ENABLE_BUILDS=0
  reconfigure_load_existing_nonsecrets
  assert_eq registry.example.com "$PLANE_BUILD_REGISTRY_HOST" 'reconfigure reloads the stored registry host' || return 1
  assert_eq 1 "$OPENFLARE_ENABLE_BUILDS" 'reconfigure keeps the builds profile enabled' || return 1
  INSTALLER_RECONFIGURE=0

  # A credential secret identical to the runner token is refused even when
  # both files pre-exist: distinctness is validated, not just generated.
  set_valid_inputs
  INSTALLER_DRY_RUN=0
  use_isolated_install_paths builds-secrets-identical
  OPENFLARE_ENABLE_BUILDS=1
  PLANE_BUILD_REGISTRY_HOST=registry.example.com
  validate_input_configuration
  prepare_config_layout
  local identical='0123456789abcdef0123456789abcdef'
  printf '%s' "$identical" >"$OPENFLARE_CONFIG_ROOT/secrets/build_runner_token"
  printf '%s' "$identical" >"$OPENFLARE_CONFIG_ROOT/secrets/build_registry_credential_secret"
  expect_failure_with 'must be distinct' write_env_configuration || return 1

  # A symlinked secret path is never written through.
  set_valid_inputs
  INSTALLER_DRY_RUN=0
  use_isolated_install_paths builds-secrets-symlink
  OPENFLARE_ENABLE_BUILDS=1
  PLANE_BUILD_REGISTRY_HOST=registry.example.com
  validate_input_configuration
  prepare_config_layout
  printf '%s' 'real-target-0123456789abcdef0123456789' >"$TEST_TMP/builds-symlink-target"
  ln -s "$TEST_TMP/builds-symlink-target" "$OPENFLARE_CONFIG_ROOT/secrets/build_runner_token"
  expect_failure_with 'symlink' write_env_configuration || return 1
  assert_eq 'real-target-0123456789abcdef0123456789' "$(cat "$TEST_TMP/builds-symlink-target")" 'symlink target never written' || return 1
  set_valid_inputs
}

test_build_registry_tls_bootstrap_early_exits() {
  test_begin 'builds TLS bootstrap skips populated pairs and fails a half-populated pair fast'
  set_valid_inputs
  INSTALLER_DRY_RUN=0
  use_isolated_install_paths builds-tls-bootstrap
  local cert_file="$OPENFLARE_CONFIG_ROOT/secrets/build_registry_tls_cert"
  local key_file="$OPENFLARE_CONFIG_ROOT/secrets/build_registry_tls_key"
  mkdir -p "$OPENFLARE_CONFIG_ROOT/secrets"

  # Builds disabled: the probe loop never engages.
  OPENFLARE_ENABLE_BUILDS=0
  compose_build_registry_tls_bootstrap_or_die

  # Both files populated (operator material or an already-exported pair):
  # nothing to wait for.
  OPENFLARE_ENABLE_BUILDS=1
  PLANE_BUILD_REGISTRY_HOST=registry.example.com
  printf '%s\n' 'cert-material' >"$cert_file"
  printf '%s\n' 'key-material' >"$key_file"
  compose_build_registry_tls_bootstrap_or_die

  # Exactly one non-empty file is a broken pair the exporter refuses to
  # overwrite; the bootstrap must name that state instead of waiting the
  # full issuance deadline for a certificate that can never be exported.
  : >"$key_file"
  expect_failure_with 'half-populated' compose_build_registry_tls_bootstrap_or_die || return 1
  : >"$cert_file"
  printf '%s\n' 'key-material' >"$key_file"
  expect_failure_with 'half-populated' compose_build_registry_tls_bootstrap_or_die || return 1
  set_valid_inputs
}

test_build_registry_route_rendering_and_disable_cleanup() {
  test_begin 'build registry route is exact-host /v2-only with a verified TLS upstream and is removed when disabled'
  set_valid_inputs
  INSTALLER_DRY_RUN=0
  INSTALLER_TMPDIR="$TEST_TMP/build-registry-render-tmp"
  mkdir -p "$INSTALLER_TMPDIR"
  use_isolated_install_paths build-registry-render
  OPENFLARE_INSTALL_DIR=$(cd "$INSTALLER_ROOT/.." && pwd -P)
  mkdir -p "$OPENFLARE_CONFIG_ROOT/config" "$OPENFLARE_TRAEFIK_DYNAMIC_DIR"
  OPENFLARE_ENABLE_BUILDS=1
  PLANE_BUILD_REGISTRY_HOST=registry.example.com

  render_traefik_configuration
  local route_file="$OPENFLARE_TRAEFIK_DYNAMIC_DIR/build-registry.yml"
  local edge_file="$OPENFLARE_TRAEFIK_DYNAMIC_DIR/edge-routes.yml"
  [[ -f $route_file ]] || { test_fail 'enabled build registry route was not rendered'; return 1; }
  grep -Fq 'Host(`registry.example.com`) && (Path(`/v2`) || PathPrefix(`/v2/`))' "$route_file" || {
    test_fail 'build registry route is not exact-host limited to the /v2 API'; return 1; }
  grep -Fq '/api/v1' "$route_file" && {
    test_fail 'build registry route exposes the management API path'; return 1; }
  grep -Fq 'certResolver: le' "$route_file" || {
    test_fail 'build registry route does not request the edge certificate'; return 1; }
  # The shim re-terminates TLS with the exported edge certificate, so the
  # upstream hop must verify that exact public identity rather than trusting
  # the in-network service name or skipping verification.
  grep -Fq "url: 'https://build-registry:5000'" "$route_file" || {
    test_fail 'build registry upstream is not HTTPS'; return 1; }
  grep -Fq 'serversTransport: build-registry-tls' "$route_file" || {
    test_fail 'build registry upstream does not use the pinning TLS transport'; return 1; }
  grep -Fq "serverName: 'registry.example.com'" "$route_file" || {
    test_fail 'build registry upstream TLS does not pin the registry hostname'; return 1; }
  grep -Fq 'insecureSkipVerify' "$route_file" && {
    test_fail 'build registry upstream skips certificate verification'; return 1; }
  grep -Fq '&& !Host(`registry.example.com`)' "$edge_file" || {
    test_fail 'tenant wildcard does not exclude the exact registry host'; return 1; }

  OPENFLARE_ENABLE_BUILDS=0
  render_traefik_configuration
  [[ ! -e $route_file ]] || { test_fail 'disabled build registry route was not removed'; return 1; }
  set_valid_inputs
}

test_build_registry_validation_failure_does_not_partially_publish_traefik() {
  test_begin 'invalid build registry renders fail before static or dynamic Traefik config is published'
  set_valid_inputs
  INSTALLER_DRY_RUN=0
  INSTALLER_TMPDIR="$TEST_TMP/build-registry-atomicity-tmp"
  mkdir -p "$INSTALLER_TMPDIR"
  use_isolated_install_paths build-registry-atomicity
  mkdir -p "$OPENFLARE_CONFIG_ROOT/config" "$OPENFLARE_TRAEFIK_DYNAMIC_DIR"

  local release="$TEST_TMP/build-registry-atomicity-release"
  local template_dir="$release/deploy/docker/all-in-one/traefik"
  mkdir -p "$template_dir"
  cp "$INSTALLER_ROOT/../deploy/docker/all-in-one/traefik/traefik.template.yml" "$template_dir/traefik.template.yml"
  cp "$INSTALLER_ROOT/../deploy/docker/all-in-one/traefik/edge-routes.template.yml" "$template_dir/edge-routes.template.yml"
  printf 'broken build registry render\n' >"$template_dir/build-registry.template.yml"
  OPENFLARE_INSTALL_DIR=$release
  OPENFLARE_ENABLE_BUILDS=1
  PLANE_BUILD_REGISTRY_HOST=registry.example.com

  printf 'previous static config\n' >"$OPENFLARE_TRAEFIK_STATIC_CONFIG"
  printf 'previous dynamic config\n' >"$OPENFLARE_TRAEFIK_DYNAMIC_DIR/edge-routes.yml"
  printf 'previous build registry config\n' >"$OPENFLARE_TRAEFIK_DYNAMIC_DIR/build-registry.yml"

  expect_failure_with 'build registry route' render_traefik_configuration || return 1
  assert_eq 'previous static config' "$(cat "$OPENFLARE_TRAEFIK_STATIC_CONFIG")" 'static config remains unpublished after build registry validation failure' || return 1
  assert_eq 'previous dynamic config' "$(cat "$OPENFLARE_TRAEFIK_DYNAMIC_DIR/edge-routes.yml")" 'dynamic config remains unpublished after build registry validation failure' || return 1
  assert_eq 'previous build registry config' "$(cat "$OPENFLARE_TRAEFIK_DYNAMIC_DIR/build-registry.yml")" 'build registry config remains unchanged after validation failure' || return 1

  rm -f -- "$template_dir/build-registry.template.yml"
  printf 'second previous static config\n' >"$OPENFLARE_TRAEFIK_STATIC_CONFIG"
  printf 'second previous dynamic config\n' >"$OPENFLARE_TRAEFIK_DYNAMIC_DIR/edge-routes.yml"
  printf 'second previous build registry config\n' >"$OPENFLARE_TRAEFIK_DYNAMIC_DIR/build-registry.yml"
  expect_failure_with 'build-registry.template.yml' render_traefik_configuration || return 1
  assert_eq 'second previous static config' "$(cat "$OPENFLARE_TRAEFIK_STATIC_CONFIG")" 'static config remains unpublished when the build registry template is missing' || return 1
  assert_eq 'second previous dynamic config' "$(cat "$OPENFLARE_TRAEFIK_DYNAMIC_DIR/edge-routes.yml")" 'dynamic config remains unpublished when the build registry template is missing' || return 1
  assert_eq 'second previous build registry config' "$(cat "$OPENFLARE_TRAEFIK_DYNAMIC_DIR/build-registry.yml")" 'build registry config remains unchanged when the template is missing' || return 1
  set_valid_inputs
}


# Builds variant of the single-zone DNS-only mock. The registry host carries
# one exact A record (or none, or a wrong one) so both the inspect-time state
# validation and the live resolution probe are exercised; the mutation-less
# stage would otherwise skip the probe of a wildcard-covered name.
run_cloudflare_mock_builds() {
  cf_mock_prepare_common_inputs
  OPENFLARE_ENABLE_BUILDS=1
  PLANE_BUILD_REGISTRY_HOST=registry.example.com
  sleep() { :; }
  curl() {
    cf_mock_curl_common_args "$@" || return 2
    if cf_mock_write_probe_endpoint; then return 0; fi
    case $CF_MOCK_URL in
      *'/user/tokens/verify') cf_mock_verify_response ;;
      *'/zones?name=example.com') cf_mock_write_json "$(cf_mock_zone_json 11111111111111111111111111111111 example.com)" ;;
      *'/dns_records?type=AAAA'*|*'/dns_records?type=CNAME'*|*'/dns_records?type=CAA'*) cf_mock_dns_empty ;;
      *'/dns_records?type=A&name.exact=%2A.example.com'*)
        cf_mock_write_json "$(cf_mock_a_record_json aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa '*.example.com' 8.8.8.8 false)" ;;
      *'/dns_records?type=A&name.exact=console.example.com'*)
        cf_mock_write_json "$(cf_mock_a_record_json bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb console.example.com 8.8.8.8 false)" ;;
      *'/dns_records?type=A&name.exact=registry.example.com'*)
        case ${CF_MOCK_REGISTRY_RECORD:-exact} in
          exact)
            cf_mock_write_json "$(cf_mock_a_record_json cccccccccccccccccccccccccccccccc registry.example.com 8.8.8.8 false)" ;;
          wrongip)
            cf_mock_write_json "$(cf_mock_a_record_json cccccccccccccccccccccccccccccccc registry.example.com 9.9.9.9 false)" ;;
          *)
            cf_mock_dns_empty ;;
        esac ;;
      *'/settings/ssl')
        cf_mock_write_json '{"success":true,"errors":[],"result":{"value":"strict"}}' ;;
      *'cloudflare-dns.com/dns-query?'*)
        if [[ ${CF_MOCK_REGISTRY_NXDOMAIN:-0} == 1 && $CF_MOCK_URL == *registry.example.com* ]]; then
          cf_mock_write_json '{"Status":3}'
        else
          cf_mock_write_json '{"Status":0,"Answer":[{"type":1,"data":"8.8.8.8"}]}'
        fi ;;
      *) printf 'unexpected curl URL: %s\n' "$CF_MOCK_URL" >&2; return 2 ;;
    esac
  }
  dig() {
    if [[ ${CF_MOCK_REGISTRY_NXDOMAIN:-0} == 1 && $1 == registry.example.com* ]]; then
      # An authoritative answer that never carries the validated record.
      return 0
    fi
    printf '%s. 300 IN A 8.8.8.8\n' "$1"
  }
  cloudflare_validate_and_verify
  cloudflare_zone_records_ssl_hook
  printf 'mode=%s registry-proxied=%s registry-source=%s\n' \
    "$INSTALLER_CLOUDFLARE_EDGE_MODE" "$CF_BUILD_REGISTRY_PROXIED" "$CF_BUILD_REGISTRY_DNS_SOURCE"
  dns_validation_hook
  printf 'dns-probe-ok\n'
}

test_builds_dns_preflight() {
  test_begin 'builds DNS preflight passes a resolving registry host and fails wrong or unresolvable state'
  local out="$TEST_TMP/cf-builds.out"
  local err="$TEST_TMP/cf-builds.err"
  local rc

  # Happy path: exact record matches the host and the name resolves.
  INSTALLER_TMPDIR="$TEST_TMP/cf-builds-ok"
  mkdir -p "$INSTALLER_TMPDIR"
  if ! ( run_cloudflare_mock_builds ) >"$out" 2>"$err"; then
    test_fail "builds DNS-only mock failed: $(cat "$err")"
    return 1
  fi
  assert_content_line "$(cat "$out")" 'mode=dns-only registry-proxied=false registry-source=exact' || return 1
  assert_content_line "$(cat "$out")" 'dns-probe-ok' || return 1

  # Wrong address: the exact registry record points somewhere else, which is
  # precisely the state an operator typo produces. Inspection fails before any
  # mutation.
  INSTALLER_TMPDIR="$TEST_TMP/cf-builds-wrongip"
  mkdir -p "$INSTALLER_TMPDIR"
  rc=0
  ( CF_MOCK_REGISTRY_RECORD=wrongip run_cloudflare_mock_builds ) >"$out" 2>"$err" || rc=$?
  if ((rc == 0)); then
    test_fail 'builds preflight passed with a wrong-IP registry record'
    return 1
  fi
  grep -Fq 'registry.example.com' "$err" || {
    test_fail "wrong-IP failure did not name the registry host: $(cat "$err")"
    return 1
  }

  # Unresolvable: Cloudflare state is correct but neither the authoritative
  # probe nor the recursive resolver ever answers the registry name.
  INSTALLER_TMPDIR="$TEST_TMP/cf-builds-nxdomain"
  mkdir -p "$INSTALLER_TMPDIR"
  rc=0
  ( CF_MOCK_REGISTRY_NXDOMAIN=1 run_cloudflare_mock_builds ) >"$out" 2>"$err" || rc=$?
  if ((rc == 0)); then
    test_fail 'builds preflight passed with an unresolvable registry host'
    return 1
  fi
  grep -Eq 'E_DNS_PROBE|registry\.example\.com' "$err" || {
    test_fail "unresolvable failure did not surface the registry probe error: $(cat "$err")"
    return 1
  }

  # Missing record: below the worker base domain a wildcard can cover the
  # registry host, but a registry name outside it has no such fallback. The
  # inspect then refuses the missing exact record before anything mutates.
  INSTALLER_TMPDIR="$TEST_TMP/cf-builds-missing"
  mkdir -p "$INSTALLER_TMPDIR"
  rc=0
  (
    cf_mock_prepare_common_inputs
    OPENFLARE_WORKER_BASE_DOMAIN=workers.example.com
    sleep() { :; }
    curl() {
      cf_mock_curl_common_args "$@" || return 2
      case $CF_MOCK_URL in
        *'/dns_records?type=AAAA'*|*'/dns_records?type=CNAME'*) cf_mock_dns_empty ;;
        *'/dns_records?type=A&name.exact=registry.example.com'*) cf_mock_dns_empty ;;
        *) printf 'unexpected curl URL: %s\n' "$CF_MOCK_URL" >&2; return 2 ;;
      esac
    }
    CF_WILDCARD_PROXIED=false
    CF_BASE_ZONE_ID=11111111111111111111111111111111
    CF_BASE_ZONE_NAME=example.com
    CF_BASE_ZONE_NAME_SERVERS=$'ada.ns.cloudflare.com\nbob.ns.cloudflare.com'
    CF_WORKER_ZONE_ID=22222222222222222222222222222222
    CF_WORKER_ZONE_NAME=workers.example.com
    CF_WORKER_ZONE_NAME_SERVERS=$'ada.ns.cloudflare.com\nbob.ns.cloudflare.com'
    cloudflare_inspect_exact_host_or_die registry.example.com
  ) >"$out" 2>"$err" || rc=$?
  if ((rc == 0)); then
    test_fail 'registry host without any covering record passed inspection'
    return 1
  fi
  grep -Fq 'missing required A record for registry.example.com' "$err" || {
    test_fail "missing-record refusal did not name the registry host: $(cat "$err")"
    return 1
  }
  set_valid_inputs
}

test_standalone_containers_inputs_env_and_compose() {
  test_begin 'standalone containers: requires containers, persists keys, layers its overlay'
  installer_init_defaults
  installer_parse_args --enable-containers --enable-standalone-containers --standalone-runtime runc --
  assert_eq 1 "$OPENFLARE_ENABLE_STANDALONE_CONTAINERS" 'enable flag parsing' || return 1
  assert_eq runc "$OPENFLARE_STANDALONE_RUNTIME" 'runtime flag parsing' || return 1
  installer_init_defaults
  installer_parse_args --trust-mode=shared --
  assert_eq shared "$OPENFLARE_TRUST_MODE" 'trust mode flag parsing' || return 1
  assert_eq 1 "${INPUT_EXPLICIT_OPENFLARE_TRUST_MODE:-0}" 'trust mode marked explicit' || return 1
  installer_init_defaults
  installer_parse_args --enable-containers --enable-standalone-containers --standalone-runtime runc --
  assert_eq 1 "${INPUT_EXPLICIT_OPENFLARE_ENABLE_STANDALONE_CONTAINERS:-0}" 'enable flag marked explicit' || return 1
  installer_init_defaults
  installer_parse_args --standalone-runtime=runsc --disable-standalone-containers --
  assert_eq 0 "$OPENFLARE_ENABLE_STANDALONE_CONTAINERS" 'disable flag parsing' || return 1
  assert_eq runsc "$OPENFLARE_STANDALONE_RUNTIME" 'runtime = form parsing' || return 1
  assert_eq 1 "${INPUT_EXPLICIT_OPENFLARE_STANDALONE_RUNTIME:-0}" 'runtime flag marked explicit' || return 1

  set_valid_inputs
  use_isolated_install_paths standalone
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
  expect_failure_with 'requires --enable-containers' validate_input_configuration || return 1
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=yes
  expect_failure_with 'OPENFLARE_ENABLE_STANDALONE_CONTAINERS' validate_input_configuration || return 1
  OPENFLARE_ENABLE_CONTAINERS=1
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
  OPENFLARE_STANDALONE_RUNTIME=kata
  expect_failure_with 'OPENFLARE_STANDALONE_RUNTIME must be runsc or runc' validate_input_configuration || return 1
  OPENFLARE_STANDALONE_RUNTIME=runc
  validate_input_configuration
  OPENFLARE_TRUST_MODE=shared
  expect_failure_with '--standalone-runtime runc is rejected with --trust-mode shared' validate_input_configuration || return 1
  OPENFLARE_STANDALONE_RUNTIME=runsc
  validate_input_configuration
  OPENFLARE_TRUST_MODE=badger
  expect_failure_with 'OPENFLARE_TRUST_MODE must be single-owner or shared' validate_input_configuration || return 1
  OPENFLARE_TRUST_MODE=single-owner
  OPENFLARE_STANDALONE_RUNTIME=runc
  validate_input_configuration

  # The edge wildcard is the exact production conflict: docker-proxy on
  # 0.0.0.0:80 covers future per-environment bridge gateways. Explicitly
  # insisting on it fails closed; leaving it unset resolves the primary egress
  # IPv4 and persists that specific bind in the installer-owned env file.
  OF_TLS_BIND=0.0.0.0
  expect_failure_with 'OF_TLS_BIND=0.0.0.0 conflicts with Standalone containers' validate_input_configuration || return 1
  OF_TLS_BIND='not-an-ip'
  expect_failure_with 'OF_TLS_BIND must be a specific IPv4 address' validate_input_configuration || return 1
  OF_TLS_BIND=''
  local resolved_file="$TEST_TMP/standalone-tls-bind"
  (
    detect_primary_egress_ipv4() { printf '192.0.2.20'; }
    tls_bind_address_is_local() { [[ $1 == 192.0.2.20 ]]; }
    resolve_tls_bind_or_die
    printf '%s' "$OF_TLS_BIND" >"$resolved_file"
  ) || { test_fail 'OF_TLS_BIND auto-detection failed'; return 1; }
  OF_TLS_BIND=$(cat "$resolved_file")
  assert_eq 192.0.2.20 "$OF_TLS_BIND" 'standalone auto-detects the edge bind address' || return 1

  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  collect_or_generate_secrets
  INSTALLER_DOCKER_SOCKET_GID=998
  local content
  content=$(render_env_content)
  validate_rendered_env_or_die "$content"
  assert_content_line "$content" 'OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1' || return 1
  assert_content_line "$content" 'OPENFLARE_TRUST_MODE=single-owner' || return 1
  assert_content_line "$content" 'OF_STANDALONE_RUNTIME=runc' || return 1
  assert_content_line "$content" 'OF_STANDALONE_ENFORCE_DISK_QUOTA=0' || return 1
  assert_content_line "$content" 'OF_TLS_BIND=192.0.2.20' || return 1
  assert_content_line "$content" 'COMPOSE_PROFILES=tls,containers' || return 1
  INSTALLER_STANDALONE_RUNTIME_FALLBACK=1
  content=$(render_env_content)
  assert_content_line "$content" 'OF_STANDALONE_RUNTIME_FALLBACK=1' || return 1
  INSTALLER_STANDALONE_RUNTIME_FALLBACK=0
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=0
  content=$(render_env_content)
  if printf '%s\n' "$content" | grep -Eq '^(OPENFLARE_ENABLE_STANDALONE_CONTAINERS|OF_STANDALONE_)'; then
    test_fail 'standalone keys rendered while the feature is disabled'
    return 1
  fi

  # Reconfigure keeps the stored flag and runtime without re-passing them.
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
  content=$(render_env_content)
  printf '%s\n' "$content" >"$OPENFLARE_ENV_FILE"
  chmod 600 "$OPENFLARE_ENV_FILE"
  set_valid_inputs
  use_isolated_install_paths standalone
  reset_tracked_input_marks
  local mark
  for mark in OPENFLARE_ENABLE_CONTAINERS OPENFLARE_CONTAINER_RUNTIME \
    OPENFLARE_ENABLE_STANDALONE_CONTAINERS OPENFLARE_STANDALONE_RUNTIME; do
    printf -v "INPUT_EXPLICIT_$mark" '%s' 0
  done
  INSTALLER_RECONFIGURE=1
  reconfigure_load_existing_nonsecrets
  assert_eq 1 "$OPENFLARE_ENABLE_CONTAINERS" 'reconfigure keeps containers' || return 1
  assert_eq 1 "$OPENFLARE_ENABLE_STANDALONE_CONTAINERS" 'reconfigure keeps standalone' || return 1
  assert_eq runc "$OPENFLARE_STANDALONE_RUNTIME" 'reconfigure keeps standalone runtime' || return 1
  assert_eq single-owner "$OPENFLARE_TRUST_MODE" 'reconfigure keeps trust mode' || return 1
  assert_eq 192.0.2.20 "$OF_TLS_BIND" 'reconfigure keeps the specific edge bind' || return 1
  validate_input_configuration

  # A runtime value produced by the automatic single-owner fallback is not
  # frozen as an expert choice: the next reconfigure prefers runsc again.
  printf 'OF_STANDALONE_RUNTIME_FALLBACK=1\n' >>"$OPENFLARE_ENV_FILE"
  set_valid_inputs
  use_isolated_install_paths standalone
  reset_tracked_input_marks
  for mark in OPENFLARE_ENABLE_CONTAINERS OPENFLARE_CONTAINER_RUNTIME     OPENFLARE_ENABLE_STANDALONE_CONTAINERS OPENFLARE_STANDALONE_RUNTIME; do
    printf -v "INPUT_EXPLICIT_$mark" '%s' 0
  done
  INSTALLER_RECONFIGURE=1
  reconfigure_load_existing_nonsecrets
  assert_eq runsc "$OPENFLARE_STANDALONE_RUNTIME" 'fallback runtime re-resolves to the runsc preference' || return 1

  # compose_command layers the standalone overlay after the containers one
  # and refuses a release that predates it.
  local log="$TEST_TMP/standalone-compose.log"
  mkdir -p "$OPENFLARE_INSTALL_DIR"
  : >"$OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.containers.yml"
  rm -f "$OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.standalone-containers.yml"
  expect_failure_with 'has no Standalone containers overlay' compose_command config || return 1
  : >"$OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.standalone-containers.yml"
  : >"$log"
  (
    compose_controlled_docker() { printf '%s ' "$@" >>"$TEST_TMP/standalone-compose.log"; echo >>"$TEST_TMP/standalone-compose.log"; }
    compose_command config
  ) || { test_fail 'compose_command failed with standalone enabled'; return 1; }
  grep -Fq -- "-f $OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.containers.yml -f $OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.standalone-containers.yml --profile containers" "$log" || {
    test_fail "standalone overlay not layered after the containers overlay: $(cat "$log")"
    return 1
  }

  # Enabled: the runner is kept; only plane-loopback is retired.
  : >"$log"
  (
    OPENFLARE_ENABLE_UPDATER=1
    OPENFLARE_ENABLE_GIT_DEPLOY=1
    INSTALLER_DRY_RUN=0
    compose_container_for_service() { printf 'ctr-%s\n' "$1"; }
    installer_controlled_docker() { printf '%s ' "$@" >>"$TEST_TMP/standalone-compose.log"; echo >>"$TEST_TMP/standalone-compose.log"; }
    compose_remove_disabled_feature_services_or_die
  ) || { test_fail 'standalone removal errored'; return 1; }
  assert_eq $'stop --time 50 -- ctr-build-runner \nrm -- ctr-build-runner \nrm -f -- ctr-build-registry \nrm -f -- ctr-build-registry-upstream \nrm -f -- ctr-plane-loopback \nrm -f -- ctr-worker-tcp-ingress ' "$(cat "$log")" 'standalone keeps the runner' || return 1

  # Preflight: an explicitly selected standalone runtime is an expert
  # override and must be registered even when the Containers dev runtime is
  # runc. (Without the explicit selection, single-owner mode falls back.)
  local sock="$TEST_TMP/sa.sock"
  python3 -c 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$sock"
  (
    INSTALLER_DOCKER_SOCKET_PATH=$sock
    OPENFLARE_CONTAINER_RUNTIME=runc
    OPENFLARE_CONTAINER_ALLOW_RUNC_DEV=1
    OPENFLARE_STANDALONE_RUNTIME=runsc
    INPUT_EXPLICIT_OPENFLARE_STANDALONE_RUNTIME=1
    installer_controlled_docker() { printf '{"runc":{}}\n'; }
    preflight_containers
  ) >/dev/null 2>"$TEST_TMP/standalone-preflight.err" && {
    test_fail 'preflight accepted standalone runsc without runsc registered'
    return 1
  }
  grep -Fq 'for Standalone containers' "$TEST_TMP/standalone-preflight.err" || {
    test_fail "unexpected standalone preflight failure: $(cat "$TEST_TMP/standalone-preflight.err")"
    return 1
  }
  set_valid_inputs
}

test_standalone_trust_preflight() {
  test_begin 'standalone trust tiers control runtime fallback and disk quota enforcement'
  set_valid_inputs
  OPENFLARE_ENABLE_CONTAINERS=1
  OPENFLARE_CONTAINER_RUNTIME=runc
  OPENFLARE_CONTAINER_ALLOW_RUNC_DEV=1
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
  local sock="$TEST_TMP/trust.sock"
  python3 -c 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$sock"
  local mounts="$TEST_TMP/trust.mounts"
  cat >"$mounts" <<'EOF'
/dev/root / ext4 rw,relatime 0 0
/dev/data /var/lib/docker xfs rw,relatime,pquota 0 0
EOF

  # Keep the docker stub inline in each subshell: eval through a local shell
  # variable is unnecessarily brittle in the test harness.
  (
    INSTALLER_DOCKER_SOCKET_PATH=$sock
    INSTALLER_STANDALONE_MOUNTS_FILE=$mounts
    INPUT_EXPLICIT_OPENFLARE_STANDALONE_RUNTIME=0
    RUNTIMES='{"runc":{}}'
    installer_controlled_docker() {
      case "$*" in
        *Runtimes*) printf '%s\n' "$RUNTIMES" ;;
        *DockerRootDir*) printf '/var/lib/docker\n' ;;
      esac
    }
    command_exists() { [[ $1 == docker ]]; }
    port_in_use() { return 1; }
    stat() { printf '998\n'; }
    preflight_containers
    printf '%s|%s|%s' "$OPENFLARE_STANDALONE_RUNTIME" "$INSTALLER_STANDALONE_RUNTIME_FALLBACK" "$INSTALLER_STANDALONE_ENFORCE_DISK_QUOTA" >"$TEST_TMP/trust-result"
  ) >/dev/null 2>"$TEST_TMP/trust-fallback.err" || {
    test_fail "single-owner fallback preflight failed: $(cat "$TEST_TMP/trust-fallback.err")"
    return 1
  }
  assert_eq 'runc|1|1' "$(cat "$TEST_TMP/trust-result")" 'single-owner falls back to runc and detects XFS pquota' || return 1

  (
    INSTALLER_DOCKER_SOCKET_PATH=$sock
    INSTALLER_STANDALONE_MOUNTS_FILE=$mounts
    OPENFLARE_TRUST_MODE=shared
    OPENFLARE_STANDALONE_RUNTIME=runsc
    RUNTIMES='{"runc":{}}'
    installer_controlled_docker() {
      case "$*" in
        *Runtimes*) printf '%s\n' "$RUNTIMES" ;;
        *DockerRootDir*) printf '/var/lib/docker\n' ;;
      esac
    }
    preflight_containers
  ) >/dev/null 2>"$TEST_TMP/trust-shared-runtime.err" && {
    test_fail 'shared mode accepted missing runsc'
    return 1
  }
  grep -Fq 'shared trust mode requires Docker with gVisor runsc' "$TEST_TMP/trust-shared-runtime.err" || {
    test_fail "unexpected shared runtime error: $(cat "$TEST_TMP/trust-shared-runtime.err")"
    return 1
  }

  cat >"$mounts" <<'EOF'
/dev/root / ext4 rw,relatime 0 0
/dev/data /var/lib/docker ext4 rw,relatime 0 0
EOF
  (
    INSTALLER_DOCKER_SOCKET_PATH=$sock
    INSTALLER_STANDALONE_MOUNTS_FILE=$mounts
    OPENFLARE_TRUST_MODE=shared
    OPENFLARE_STANDALONE_RUNTIME=runsc
    RUNTIMES='{"runsc":{"runtimeArgs":["--network=host"]},"runc":{}}'
    installer_controlled_docker() {
      case "$*" in
        *Runtimes*) printf '%s\n' "$RUNTIMES" ;;
        *DockerRootDir*) printf '/var/lib/docker\n' ;;
      esac
    }
    preflight_containers
  ) >/dev/null 2>"$TEST_TMP/trust-shared-quota.err" && {
    test_fail 'shared mode accepted a non-XFS Docker data root'
    return 1
  }
  grep -Fq 'E_CONTAINERS_DISK_QUOTA' "$TEST_TMP/trust-shared-quota.err" || {
    test_fail "unexpected shared quota error: $(cat "$TEST_TMP/trust-shared-quota.err")"
    return 1
  }

  (
    INSTALLER_DOCKER_SOCKET_PATH=$sock
    INSTALLER_STANDALONE_MOUNTS_FILE=$mounts
    OPENFLARE_TRUST_MODE=single-owner
    OPENFLARE_STANDALONE_RUNTIME=runsc
    INPUT_EXPLICIT_OPENFLARE_STANDALONE_RUNTIME=1
    RUNTIMES='{"runsc":{"runtimeArgs":["--network=host"]},"runc":{}}'
    installer_controlled_docker() {
      case "$*" in
        *Runtimes*) printf '%s\n' "$RUNTIMES" ;;
        *DockerRootDir*) printf '/var/lib/docker\n' ;;
      esac
    }
    command_exists() { [[ $1 == docker ]]; }
    port_in_use() { return 1; }
    stat() { printf '998\n'; }
    preflight_containers
    printf '%s' "$INSTALLER_STANDALONE_ENFORCE_DISK_QUOTA" >"$TEST_TMP/trust-quota-off"
  ) >/dev/null 2>"$TEST_TMP/trust-single-quota.err" || {
    test_fail "single-owner preflight failed without quota support: $(cat "$TEST_TMP/trust-single-quota.err")"
    return 1
  }
  assert_eq 0 "$(cat "$TEST_TMP/trust-quota-off")" 'single-owner continues without quota enforcement' || return 1
  grep -Fq 'container diskMb is not enforced' "$TEST_TMP/trust-single-quota.err" || {
    test_fail 'single-owner quota warning missing'
    return 1
  }
  set_valid_inputs
}

test_trust_tightening_preflight_leaves_env_untouched() {
  test_begin 'shared-tier preflight failure leaves the existing env file untouched'
  set_valid_inputs
  use_isolated_install_paths trust-preflight-untouched
  mkdir -p "$OPENFLARE_CONFIG_ROOT" "$OPENFLARE_INSTALL_DIR"
  chmod 770 "$OPENFLARE_CONFIG_ROOT"
  cat >"$OPENFLARE_ENV_FILE" <<EOF
OPENFLARE_IMAGE_TAG=v1.2.3
OPENFLARE_CONFIG_ROOT=$OPENFLARE_CONFIG_ROOT
OPENFLARE_ENV_FILE=$OPENFLARE_ENV_FILE
OPENFLARE_TRUST_MODE=single-owner
OPENFLARE_ENABLE_CONTAINERS=1
OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
OF_STANDALONE_RUNTIME=runsc
OF_STANDALONE_ENFORCE_DISK_QUOTA=0
COMPOSE_PROFILES=tls,containers
EOF
  chmod 600 "$OPENFLARE_ENV_FILE"
  cp "$OPENFLARE_ENV_FILE" "$TEST_TMP/trust-preflight.before"

  if (
    command_exists() { return 1; }
    resolve_tls_bind_or_die() { :; }
    preflight_platform_gate() { :; }
    preflight_all() { die_unavailable 'E_CONTAINERS_DISK_QUOTA' 'shared quota missing'; }
    write_env_configuration() { printf 'OPENFLARE_TRUST_MODE=shared\n' >>"$OPENFLARE_ENV_FILE"; }
    installer_main --non-interactive --stage configure --reconfigure --trust-mode shared --enable-containers --enable-standalone-containers
  ) >"$TEST_TMP/trust-preflight.out" 2>"$TEST_TMP/trust-preflight.err"; then
    test_fail 'shared-tier tightening unexpectedly passed a failing preflight'
    return 1
  fi
  grep -Fq 'E_CONTAINERS_DISK_QUOTA' "$TEST_TMP/trust-preflight.err" || {
    test_fail "unexpected preflight error: $(cat "$TEST_TMP/trust-preflight.err")"
    return 1
  }
  if ! cmp -s "$TEST_TMP/trust-preflight.before" "$OPENFLARE_ENV_FILE"; then
    test_fail 'env file changed even though shared-tier preflight failed'
    return 1
  fi
  set_valid_inputs
}

test_trust_switch_confirmation_and_noop_derivation() {
  test_begin 'trust tier switches require confirmation and report runner flag consequences'
  set_valid_inputs
  use_isolated_install_paths trust-switch
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  : >"$OPENFLARE_ENV_FILE"
  INSTALLER_RECONFIGURE=1
  INSTALLER_DRY_RUN=0
  OPENFLARE_ENABLE_CONTAINERS=1
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
  OPENFLARE_STANDALONE_RUNTIME=runsc
  INSTALLER_STANDALONE_ENFORCE_DISK_QUOTA=1
  installer_is_interactive() { return 1; }

  INSTALLER_STORED_TRUST_MODE=single-owner
  INSTALLER_STORED_STANDALONE_RUNTIME=runc
  INSTALLER_STORED_STANDALONE_ENFORCE_DISK_QUOTA=0
  OPENFLARE_TRUST_MODE=shared
  INSTALLER_ASSUME_YES=0
  expect_failure_with 'changing --trust-mode in non-interactive mode requires --yes' standalone_confirm_trust_switch_or_die || return 1
  INSTALLER_ASSUME_YES=1
  standalone_confirm_trust_switch_or_die 2>"$TEST_TMP/trust-tighten.err"
  assert_eq tightening "$INSTALLER_TRUST_SWITCH" 'single-owner to shared is tightening' || return 1
  assert_eq 0 "$INSTALLER_TRUST_RUNNER_FLAGS_UNCHANGED" 'runtime and quota derivation changes flags' || return 1
  grep -Fq 'every standalone app will be recreated' "$TEST_TMP/trust-tighten.err" || {
    test_fail "tightening did not explain app recreation: $(cat "$TEST_TMP/trust-tighten.err")"
    return 1
  }

  INSTALLER_STORED_TRUST_MODE=shared
  INSTALLER_STORED_STANDALONE_RUNTIME=runsc
  INSTALLER_STORED_STANDALONE_ENFORCE_DISK_QUOTA=1
  OPENFLARE_TRUST_MODE=single-owner
  INSTALLER_ASSUME_YES=0
  expect_failure_with 'changing --trust-mode in non-interactive mode requires --yes' standalone_confirm_trust_switch_or_die || return 1
  INSTALLER_ASSUME_YES=1
  standalone_confirm_trust_switch_or_die 2>"$TEST_TMP/trust-loosen.err"
  assert_eq loosening "$INSTALLER_TRUST_SWITCH" 'shared to single-owner is loosening' || return 1
  assert_eq 1 "$INSTALLER_TRUST_RUNNER_FLAGS_UNCHANGED" 'keeping runsc and quota leaves flags unchanged' || return 1
  grep -Fq 'runner flags do not change, so no app restarts are expected' "$TEST_TMP/trust-loosen.err" || {
    test_fail "loosening did not explain unchanged runner flags: $(cat "$TEST_TMP/trust-loosen.err")"
    return 1
  }
  grep -Fq 'no longer safe for mutually untrusted deployers' "$TEST_TMP/trust-loosen.err" || {
    test_fail 'loosening did not print the untrusted-deployer warning'
    return 1
  }

  OPENFLARE_TRUST_MODE=shared
  standalone_confirm_trust_switch_or_die
  assert_eq none "$INSTALLER_TRUST_SWITCH" 'same-tier reconfigure is a no-op' || return 1
  set_valid_inputs
}

# Helper for the fresh-install default tests: a clean parse from argv with the
# environment marks recomputed, on isolated paths with no env file.
fresh_defaults_probe() {
  local name=$1
  shift
  installer_mark_environment_inputs
  installer_init_defaults
  installer_parse_args "$@" --
  use_isolated_install_paths "$name"
  INSTALLER_RECONFIGURE=${PROBE_RECONFIGURE:-0}
  installer_apply_fresh_install_feature_defaults
  printf '%s|%s|%s|%s' "$OPENFLARE_ENABLE_CONTAINERS" "$OPENFLARE_ENABLE_STANDALONE_CONTAINERS" \
    "$OPENFLARE_ENABLE_BUILDS" "$INSTALLER_APPS_DEFAULTED"
}

test_fresh_install_defaults_apps_on() {
  test_begin 'a fresh install defaults Containers, Standalone and builds on; opt-outs and existing installs win'
  local out
  unset OPENFLARE_ENABLE_CONTAINERS OPENFLARE_ENABLE_STANDALONE_CONTAINERS OPENFLARE_ENABLE_BUILDS OPENFLARE_TRUST_MODE

  out=$( fresh_defaults_probe fresh-defaults ) || { test_fail 'fresh probe failed'; return 1; }
  assert_eq '1|1|1|1' "$out" 'fresh install turns the app bundle on' || return 1

  out=$( fresh_defaults_probe fresh-no-containers --disable-containers ) || return 1
  assert_eq '0|0|0|0' "$out" '--disable-containers turns the whole bundle off' || return 1

  out=$( fresh_defaults_probe fresh-no-builds --disable-builds ) || return 1
  assert_eq '1|1|0|1' "$out" '--disable-builds keeps Containers and Standalone' || return 1

  out=$( fresh_defaults_probe fresh-no-standalone --disable-standalone-containers ) || return 1
  assert_eq '1|0|1|1' "$out" '--disable-standalone-containers keeps Containers and builds' || return 1

  out=$( OPENFLARE_ENABLE_CONTAINERS=0; fresh_defaults_probe fresh-env-no-containers ) || return 1
  assert_eq '0|0|0|0' "$out" 'OPENFLARE_ENABLE_CONTAINERS=0 turns the whole bundle off' || return 1

  out=$( OPENFLARE_ENABLE_BUILDS=0; fresh_defaults_probe fresh-env-no-builds ) || return 1
  assert_eq '1|1|0|1' "$out" 'OPENFLARE_ENABLE_BUILDS=0 opts out of builds only' || return 1

  out=$( fresh_defaults_probe fresh-shared --trust-mode shared ) || return 1
  assert_eq '1|0|1|1' "$out" 'shared trust mode leaves Standalone an explicit choice' || return 1

  out=$( PROBE_RECONFIGURE=1; fresh_defaults_probe fresh-reconfigure ) || return 1
  assert_eq '0|0|0|0' "$out" '--reconfigure never turns the bundle on' || return 1

  # An existing install (env file present) keeps today's off defaults on a
  # plain rerun or upgrade, so nothing flips on behind the operator's back.
  out=$(
    installer_mark_environment_inputs
    installer_init_defaults
    installer_parse_args --
    use_isolated_install_paths fresh-existing
    mkdir -p "$OPENFLARE_CONFIG_ROOT"
    printf 'OPENFLARE_VERSION=v1.0.0\n' >"$OPENFLARE_ENV_FILE"
    installer_apply_fresh_install_feature_defaults
    printf '%s|%s|%s|%s' "$OPENFLARE_ENABLE_CONTAINERS" "$OPENFLARE_ENABLE_STANDALONE_CONTAINERS" \
      "$OPENFLARE_ENABLE_BUILDS" "$INSTALLER_APPS_DEFAULTED"
  ) || return 1
  assert_eq '0|0|0|0' "$out" 'an existing env file keeps the bundle off' || return 1

  # The usage text states the new default, not "opt-in".
  local usage
  usage=$(installer_usage 2>&1 || true)
  printf '%s\n' "$usage" | grep -Fq 'On by default for a new' || {
    test_fail 'usage text does not describe the new-install default'
    return 1
  }
  set_valid_inputs
}

test_defaulted_apps_skip_without_runsc() {
  test_begin 'a defaulted app bundle steps back without gVisor; explicit Containers still fails closed'
  set_valid_inputs
  local sock="$TEST_TMP/apps-skip.sock"
  python3 -c 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$sock"

  # Defaulted on a host with only runc and no runsc binary: everything steps
  # back, the install continues and the summary says how to enable later.
  (
    INSTALLER_DOCKER_SOCKET_PATH=$sock
    INSTALLER_RUNSC_BINARY="$TEST_TMP/missing-runsc"
    OPENFLARE_ENABLE_CONTAINERS=1
    OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
    OPENFLARE_ENABLE_BUILDS=1
    INSTALLER_APPS_DEFAULTED=1
    INPUT_EXPLICIT_OPENFLARE_ENABLE_CONTAINERS=0
    INPUT_EXPLICIT_OPENFLARE_ENABLE_STANDALONE_CONTAINERS=0
    INPUT_EXPLICIT_OPENFLARE_ENABLE_BUILDS=0
    installer_controlled_docker() { [[ $1 == info ]] && printf '{"runc":{"path":"runc"}}\n'; return 0; }
    preflight_runsc_runtime
    preflight_containers
    printf '%s|%s|%s|%s\n' "$OPENFLARE_ENABLE_CONTAINERS" "$OPENFLARE_ENABLE_STANDALONE_CONTAINERS" \
      "$OPENFLARE_ENABLE_BUILDS" "$INSTALLER_APPS_DEFAULT_SKIPPED" >"$TEST_TMP/apps-skip.result"
    OPENFLARE_CONSOLE_HOST=console.example.com
    integration_gaps_fail() { :; }
    print_host_change_backup_summary() { :; }
    print_install_summary >"$TEST_TMP/apps-skip.summary"
  ) >/dev/null 2>"$TEST_TMP/apps-skip.err" || {
    test_fail "defaulted bundle without runsc failed the install: $(cat "$TEST_TMP/apps-skip.err")"
    return 1
  }
  assert_eq '0|0|0|gVisor runsc is not installed on this host' "$(cat "$TEST_TMP/apps-skip.result")" 'defaulted bundle steps back' || return 1
  grep -Fq 'apps (Containers, Standalone containers, image builds) stay off' "$TEST_TMP/apps-skip.err" || {
    test_fail 'no loud warning when the defaulted bundle stepped back'
    return 1
  }
  grep -Fq 'install.sh --reconfigure --enable-containers --enable-standalone-containers --enable-builds' "$TEST_TMP/apps-skip.summary" || {
    test_fail "summary does not print the enablement command: $(cat "$TEST_TMP/apps-skip.summary")"
    return 1
  }

  # Docker deferred to a later --install-docker step in a dry run: the same
  # step back instead of the old hard failure.
  (
    DOCKER_INSTALL_DEFERRED=1
    OPENFLARE_ENABLE_CONTAINERS=1
    OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
    OPENFLARE_ENABLE_BUILDS=1
    INSTALLER_APPS_DEFAULTED=1
    INPUT_EXPLICIT_OPENFLARE_ENABLE_CONTAINERS=0
    INPUT_EXPLICIT_OPENFLARE_ENABLE_STANDALONE_CONTAINERS=0
    INPUT_EXPLICIT_OPENFLARE_ENABLE_BUILDS=0
    preflight_runsc_runtime
    preflight_containers
    printf '%s|%s|%s' "$OPENFLARE_ENABLE_CONTAINERS" "$OPENFLARE_ENABLE_STANDALONE_CONTAINERS" "$OPENFLARE_ENABLE_BUILDS" >"$TEST_TMP/apps-deferred.result"
  ) >/dev/null 2>&1 || { test_fail 'deferred Docker failed a defaulted bundle'; return 1; }
  assert_eq '0|0|0' "$(cat "$TEST_TMP/apps-deferred.result")" 'deferred Docker steps the bundle back' || return 1

  # Explicit --enable-containers on the same host still fails closed.
  (
    INSTALLER_DOCKER_SOCKET_PATH=$sock
    INSTALLER_RUNSC_BINARY="$TEST_TMP/missing-runsc"
    OPENFLARE_ENABLE_CONTAINERS=1
    INSTALLER_APPS_DEFAULTED=0
    INPUT_EXPLICIT_OPENFLARE_ENABLE_CONTAINERS=1
    installer_controlled_docker() { [[ $1 == info ]] && printf '{"runc":{"path":"runc"}}\n'; return 0; }
    preflight_runsc_runtime
    preflight_containers
  ) >/dev/null 2>"$TEST_TMP/apps-explicit.err" && {
    test_fail 'explicit Containers passed preflight without runsc'
    return 1
  }
  grep -Fq 'E_CONTAINERS_RUNTIME' "$TEST_TMP/apps-explicit.err" || {
    test_fail "unexpected explicit failure: $(cat "$TEST_TMP/apps-explicit.err")"
    return 1
  }
  set_valid_inputs
}

test_runsc_registration_adds_required_flags() {
  test_begin 'runsc registration merges --network=host and --allow-suid into daemon.json once, with a backup'
  set_valid_inputs
  local dir="$TEST_TMP/runsc-reg" runsc daemon state
  mkdir -p "$dir/etc/docker" "$dir/bin"
  runsc="$dir/bin/runsc"
  printf '#!/bin/sh\nexit 0\n' >"$runsc"
  chmod 0755 "$runsc"
  daemon="$dir/etc/docker/daemon.json"
  # An existing daemon.json with unrelated keys and runsc registered with
  # --network=host only (the containers-only setup from the docs).
  printf '{\n  "log-driver": "json-file",\n  "runtimes": {\n    "runsc": {"path": "%s", "runtimeArgs": ["--network=host"]}\n  }\n}\n' "$runsc" >"$daemon"
  chmod 0640 "$daemon"
  state="$dir/dockerd-runtimes"
  printf '{"runc":{"path":"runc"},"runsc":{"path":"%s","runtimeArgs":["--network=host"]}}' "$runsc" >"$state"

  # The stub dockerd re-reads daemon.json on reload, as the real one does.
  run_probe() {
    (
      INSTALLER_DRY_RUN=0
      INSTALLER_STAGE=install
      INSTALLER_RUNSC_BINARY=$runsc
      INSTALLER_DOCKER_DAEMON_JSON=$daemon
      INSTALLER_RUNSC_RELOAD_WAIT=0
      OPENFLARE_ENABLE_CONTAINERS=1
      OPENFLARE_ENABLE_BUILDS=${PROBE_BUILDS:-1}
      installer_controlled_docker() { [[ $1 == info ]] && cat "$state"; return 0; }
      systemctl() {
        printf '%s %s\n' "$1" "$2" >>"$dir/systemctl.log"
        python3 -I -c '
import json, sys
daemon = json.load(open(sys.argv[1]))
runtimes = {"runc": {"path": "runc"}}
runtimes.update(daemon.get("runtimes", {}))
open(sys.argv[2], "w").write(json.dumps(runtimes))
' "$daemon" "$state"
      }
      command_exists() { [[ $1 == systemctl || $1 == python3 ]] || command -v "$1" >/dev/null 2>&1; }
      preflight_runsc_runtime
    )
  }

  run_probe >/dev/null 2>"$dir/first.err" || { test_fail "registration failed: $(cat "$dir/first.err")"; return 1; }
  assert_eq '--network=host,--allow-suid' \
    "$(python3 -c 'import json,sys; print(",".join(json.load(open(sys.argv[1]))["runtimes"]["runsc"]["runtimeArgs"]))' "$daemon")" \
    'daemon.json carries both flags' || return 1
  assert_eq json-file "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["log-driver"])' "$daemon")" 'unrelated daemon.json keys survive' || return 1
  assert_eq 640 "$(file_mode "$daemon")" 'daemon.json mode is preserved' || return 1
  assert_eq 'reload docker' "$(cat "$dir/systemctl.log")" 'dockerd is reloaded, not restarted' || return 1
  local backups
  backups=$(find "$dir/etc/docker" -name 'daemon.json.openflare-backup-*' | wc -l | tr -d ' ')
  assert_eq 1 "$backups" 'the original daemon.json is backed up' || return 1
  grep -Fq '"--allow-suid"' "$(find "$dir/etc/docker" -name 'daemon.json.openflare-backup-*')" && {
    test_fail 'the backup holds the rewritten file instead of the original'
    return 1
  }

  # A rerun finds every flag registered and changes nothing.
  local before
  before=$(cat "$daemon")
  run_probe >/dev/null 2>"$dir/second.err" || { test_fail "rerun failed: $(cat "$dir/second.err")"; return 1; }
  assert_eq "$before" "$(cat "$daemon")" 'a rerun leaves daemon.json alone' || return 1
  assert_eq 1 "$(wc -l <"$dir/systemctl.log" | tr -d ' ')" 'a rerun does not reload dockerd' || return 1
  backups=$(find "$dir/etc/docker" -name 'daemon.json.openflare-backup-*' | wc -l | tr -d ' ')
  assert_eq 1 "$backups" 'a rerun takes no second backup' || return 1

  # runsc installed but never registered, no daemon.json yet: the entry is
  # created from scratch.
  rm -f "$daemon" "$dir"/etc/docker/daemon.json.openflare-backup-* "$dir/systemctl.log"
  printf '{"runc":{"path":"runc"}}' >"$state"
  run_probe >/dev/null 2>"$dir/fresh.err" || { test_fail "fresh registration failed: $(cat "$dir/fresh.err")"; return 1; }
  assert_eq "$runsc|--network=host,--allow-suid" \
    "$(python3 -c 'import json,sys; e=json.load(open(sys.argv[1]))["runtimes"]["runsc"]; print(e["path"]+"|"+",".join(e["runtimeArgs"]))' "$daemon")" \
    'a missing registration is created with both flags' || return 1

  # Containers without builds asks for --network=host only.
  rm -f "$daemon" "$dir/systemctl.log"
  printf '{"runc":{"path":"runc"}}' >"$state"
  PROBE_BUILDS=0 run_probe >/dev/null 2>"$dir/nobuilds.err" || { test_fail "containers-only registration failed: $(cat "$dir/nobuilds.err")"; return 1; }
  assert_eq '--network=host' \
    "$(python3 -c 'import json,sys; print(",".join(json.load(open(sys.argv[1]))["runtimes"]["runsc"]["runtimeArgs"]))' "$daemon")" \
    'containers without builds does not add --allow-suid' || return 1

  # A dry run plans the change without touching the host, and the Containers
  # preflight judges the host as it will be.
  rm -f "$daemon"
  printf '{"runc":{"path":"runc"}}' >"$state"
  (
    INSTALLER_DRY_RUN=1
    INSTALLER_RUNSC_BINARY=$runsc
    INSTALLER_DOCKER_DAEMON_JSON=$daemon
    OPENFLARE_ENABLE_CONTAINERS=1
    OPENFLARE_ENABLE_BUILDS=1
    installer_controlled_docker() { [[ $1 == info ]] && cat "$state"; return 0; }
    preflight_runsc_runtime
    docker_runtimes_json >"$dir/planned"
  ) >/dev/null 2>"$dir/dry.err" || { test_fail "dry-run registration failed: $(cat "$dir/dry.err")"; return 1; }
  [[ ! -e $daemon ]] || { test_fail 'a dry run wrote daemon.json'; return 1; }
  grep -Fq '"--allow-suid"' "$dir/planned" && grep -Fq '"--network=host"' "$dir/planned" || {
    test_fail "dry-run plan lacks the flags: $(cat "$dir/planned")"
    return 1
  }
  grep -Fq 'would register runsc' "$dir/dry.err" || { test_fail 'dry run did not print the plan'; return 1; }

  # Builds alone on a host without runsc builds under runc: nothing to do.
  rm -f "$daemon"
  (
    INSTALLER_DRY_RUN=0
    INSTALLER_RUNSC_BINARY="$dir/missing"
    INSTALLER_DOCKER_DAEMON_JSON=$daemon
    OPENFLARE_ENABLE_CONTAINERS=0
    OPENFLARE_ENABLE_BUILDS=1
    installer_controlled_docker() { [[ $1 == info ]] && printf '{"runc":{"path":"runc"}}'; return 0; }
    preflight_runsc_runtime
  ) >/dev/null 2>&1 || { test_fail 'builds-only without runsc failed'; return 1; }
  [[ ! -e $daemon ]] || { test_fail 'builds-only without runsc wrote daemon.json'; return 1; }

  # A daemon.json the installer cannot parse is never clobbered.
  printf '{ not json' >"$daemon"
  printf '{"runc":{"path":"runc"}}' >"$state"
  run_probe >/dev/null 2>"$dir/bad.err" && { test_fail 'registration accepted an unparsable daemon.json'; return 1; }
  assert_eq '{ not json' "$(cat "$daemon")" 'an unparsable daemon.json is left untouched' || return 1
  grep -Fq 'not a JSON object the installer can edit' "$dir/bad.err" || {
    test_fail "unexpected unparsable daemon.json failure: $(cat "$dir/bad.err")"
    return 1
  }
  set_valid_inputs
}

test_containers_preflight_fails_closed() {
  test_begin 'containers preflight fails closed without the sandbox runtime'
  set_valid_inputs
  OPENFLARE_ENABLE_CONTAINERS=1
  (
    installer_controlled_docker() { printf '{"io.containerd.runc.v2":{},"runc":{}}\n'; }
    preflight_containers
  ) >/dev/null 2>"$TEST_TMP/containers-preflight.err" && {
    test_fail 'preflight accepted a dockerd without runsc'
    return 1
  }
  grep -Fq 'E_CONTAINERS_RUNTIME' "$TEST_TMP/containers-preflight.err" || {
    test_fail "unexpected preflight failure: $(cat "$TEST_TMP/containers-preflight.err")"
    return 1
  }
  (
    installer_controlled_docker() { printf '{"runsc":{}}\n'; }
    preflight_containers
  ) >/dev/null 2>"$TEST_TMP/containers-preflight-net.err" && {
    test_fail 'preflight accepted runsc without host-network passthrough'
    return 1
  }
  grep -Fq -- '--network=host' "$TEST_TMP/containers-preflight-net.err" || {
    test_fail "unexpected runsc network failure: $(cat "$TEST_TMP/containers-preflight-net.err")"
    return 1
  }
  OPENFLARE_ENABLE_CONTAINERS=0
  (
    installer_controlled_docker() { return 1; }
    preflight_containers
  ) || { test_fail 'disabled containers preflight must be a no-op'; return 1; }
  set_valid_inputs
}

test_env_rendering() {
  test_begin 'env rendering writes compose mapping without raw Cloudflare tokens'
  set_valid_inputs
  validate_input_configuration
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  collect_or_generate_secrets
  local content
  content=$(render_env_content)
  validate_rendered_env_or_die "$content"

  # grep -q must never be fed by a printf pipeline here: its early close can
  # SIGPIPE printf and, under pipefail, falsely fail an otherwise valid large
  # render. Keep enough trailing bytes in this regression input to make that
  # failure deterministic if the pipe form returns.
  local large_content=$content filler_line
  for filler_line in $(seq 1 2048); do
    large_content+=$'\n# validation regression filler'
  done
  validate_rendered_env_or_die "$large_content"

  assert_content_line "$content" 'OPENFLARE_IMAGE_TAG=v1.2.3' || return 1
  assert_content_line "$content" 'OPENFLARE_REGISTRY=ghcr.io/becoolme' || return 1
  assert_content_line "$content" 'OPENFLARE_UPDATER_URL=http://updater:8790' || return 1
  assert_content_line "$content" 'WORKERS_DOMAIN=example.com' || return 1
  assert_content_line "$content" 'CONSOLE_HOST=console.example.com' || return 1
  assert_content_line "$content" 'PLANE_API_HOST=api.example.com' || return 1
  assert_content_line "$content" 'OF_TLS_EMAIL=admin@example.com' || return 1
  assert_content_line "$content" 'OF_PORT=8080' || return 1
  assert_content_line "$content" 'WORKERS_DNS_PORT=15353' || return 1
  assert_content_line "$content" 'COMPOSE_PROFILES=tls' || return 1
  assert_content_line "$content" 'OPENFLARE_UPDATE_CHANNEL=stable' || return 1
  assert_content_line "$content" 'OPENFLARE_CLOUDFLARE_EDGE_MODE=dns-only' || return 1
  assert_content_line "$content" 'OPENFLARE_TRAEFIK_TRUSTED_IPS=' || return 1
  assert_content_line "$content" "OPENFLARE_OFCTL_PATH=$TEST_TMP/bin/ofctl" || return 1
  local saved_ofctl_path=$OPENFLARE_OFCTL_PATH
  OPENFLARE_OFCTL_PATH='relative/ofctl'
  expect_failure_with 'OPENFLARE_OFCTL_PATH must be absolute' validate_input_configuration || return 1
  OPENFLARE_OFCTL_PATH='/usr/local/bin/operator'
  expect_failure_with 'OPENFLARE_OFCTL_PATH must name the /ofctl executable' validate_input_configuration || return 1
  OPENFLARE_OFCTL_PATH="$OPENFLARE_INSTALL_DIR/ofctl"
  expect_failure_with 'OPENFLARE_OFCTL_PATH must be outside the exact release checkout' validate_input_configuration || return 1
  OPENFLARE_OFCTL_PATH=$saved_ofctl_path
  assert_content_line "$content" 'OPENFLARE_SCALE_TO_ZERO=1' || return 1
  assert_content_line "$content" 'OPENFLARE_SCALE_TO_ZERO_IDLE_MS=600000' || return 1
  assert_content_line "$content" 'OPENFLARE_PLANE_CPUS=1.5' || return 1
  assert_content_line "$content" 'OPENFLARE_PLANE_MEMORY=1G' || return 1
  assert_content_line "$content" 'OPENFLARE_PLANE_PIDS_LIMIT=512' || return 1
  assert_content_line "$content" 'OPENFLARE_POSTGRES_CPUS=1.0' || return 1
  assert_content_line "$content" 'OPENFLARE_POSTGRES_MEMORY=1G' || return 1
  # of-host runs every tenant; its CPU and memory are unlimited by default.
  assert_content_line "$content" 'OPENFLARE_OF_HOST_CPUS=0' || return 1
  assert_content_line "$content" 'OPENFLARE_OF_HOST_MEMORY=0' || return 1
  assert_content_line "$content" 'OPENFLARE_OF_HOST_PIDS_LIMIT=1024' || return 1
  assert_content_line "$content" 'OPENFLARE_OF_CONTAINER_AGENT_MEMORY=512M' || return 1
  assert_content_line "$content" "OPENFLARE_BACKUP_AGE_RECIPIENTS=''" || return 1
  assert_content_line "$content" 'OPENFLARE_BACKUP_ALLOW_PLAINTEXT=0' || return 1
  assert_content_line "$content" 'OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS=3600000' || return 1
  assert_content_line "$content" 'OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS=21600000' || return 1
  assert_content_line "$content" 'OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS=30000' || return 1
  assert_content_line "$content" 'OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS=300000' || return 1
  assert_content_line "$content" 'OPENFLARE_BACKUP_JOB_TIMEOUT_MS=28800000' || return 1
  assert_content_line "$content" 'CF_ZONE_API_TOKEN_FILE=/run/secrets/cloudflare_zone_api_token' || return 1
  if printf '%s\n' "$content" | grep -Fq "$OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN"; then
    test_fail 'raw zone token present in rendered env'
    return 1
  fi
  if printf '%s\n' "$content" | grep -Fq "$OPENFLARE_CLOUDFLARE_DNS_API_TOKEN"; then
    test_fail 'raw DNS token present in rendered env'
    return 1
  fi
  if printf '%s\n' "$content" | grep -Eq '^(OPENFLARE_GITHUB_|GITHUB_)'; then
    test_fail 'GitHub integration keys rendered while gitdeploy is disabled'
    return 1
  fi

  OPENFLARE_API_HOST=''
  validate_input_configuration
  collect_or_generate_secrets
  content=$(render_env_content)
  if printf '%s\n' "$content" | grep -q '^PLANE_API_HOST='; then
    test_fail 'PLANE_API_HOST rendered although unset'
    return 1
  fi

  # Compose-supported port overrides are persisted into the env file: the
  # controlled Docker environment intentionally strips caller interpolation,
  # so rendering is the only way preflight and compose can agree on them.
  OF_PORT=18080
  WORKERS_DNS_PORT=15354
  validate_input_configuration
  collect_or_generate_secrets
  content=$(render_env_content)
  assert_content_line "$content" 'OF_PORT=18080' || return 1
  assert_content_line "$content" 'WORKERS_DNS_PORT=15354' || return 1

  # The cell runtime derives its client-IP policy from these exact persisted
  # values. Keep the proxied edge contract byte-shape stable: comma-separated
  # CIDRs, no whitespace, and the explicit mode beside them.
  INSTALLER_CLOUDFLARE_EDGE_MODE=proxied
  INSTALLER_TRAEFIK_TRUSTED_IPS=(104.16.0.0/13 2400:cb00::/32)
  content=$(render_env_content)
  assert_content_line "$content" 'OPENFLARE_CLOUDFLARE_EDGE_MODE=proxied' || return 1
  assert_content_line "$content" 'OPENFLARE_TRAEFIK_TRUSTED_IPS=104.16.0.0/13,2400:cb00::/32' || return 1

  # Scale-to-zero is explicit durable runtime policy: custom values render,
  # invalid values fail before a partial env can be written.
  OPENFLARE_SCALE_TO_ZERO=0
  OPENFLARE_SCALE_TO_ZERO_IDLE_MS=300000
  content=$(render_env_content)
  assert_content_line "$content" 'OPENFLARE_SCALE_TO_ZERO=0' || return 1
  assert_content_line "$content" 'OPENFLARE_SCALE_TO_ZERO_IDLE_MS=300000' || return 1
  OPENFLARE_SCALE_TO_ZERO=yes
  expect_failure_with 'OPENFLARE_SCALE_TO_ZERO must be 1 or 0' render_env_content || return 1
  OPENFLARE_SCALE_TO_ZERO=1
  OPENFLARE_SCALE_TO_ZERO_IDLE_MS=999
  expect_failure_with 'OPENFLARE_SCALE_TO_ZERO_IDLE_MS must be 1000..604800000' render_env_content || return 1
  OPENFLARE_SCALE_TO_ZERO_IDLE_MS=600000

  # Compose service resource limits are durable deployment policy: explicit
  # per-service values render and invalid values fail before the env write.
  local saved_plane_cpus=$OPENFLARE_PLANE_CPUS saved_plane_memory=$OPENFLARE_PLANE_MEMORY
  local saved_plane_pids=$OPENFLARE_PLANE_PIDS_LIMIT
  OPENFLARE_PLANE_CPUS=2.5
  OPENFLARE_PLANE_MEMORY=2G
  OPENFLARE_PLANE_PIDS_LIMIT=1024
  content=$(render_env_content)
  assert_content_line "$content" 'OPENFLARE_PLANE_CPUS=2.5' || return 1
  assert_content_line "$content" 'OPENFLARE_PLANE_MEMORY=2G' || return 1
  assert_content_line "$content" 'OPENFLARE_PLANE_PIDS_LIMIT=1024' || return 1
  OPENFLARE_PLANE_MEMORY=bad
  expect_failure_with 'OPENFLARE_PLANE_MEMORY must be 0 (no limit) or a Docker byte limit' render_env_content || return 1
  OPENFLARE_PLANE_MEMORY=2G
  OPENFLARE_PLANE_PIDS_LIMIT=16
  expect_failure_with 'OPENFLARE_PLANE_PIDS_LIMIT must be between 32 and 65536' render_env_content || return 1
  OPENFLARE_PLANE_PIDS_LIMIT=1024
  OPENFLARE_PLANE_CPUS=0.0
  expect_failure_with 'OPENFLARE_PLANE_CPUS must be 0 (no limit) or a positive decimal' render_env_content || return 1
  OPENFLARE_PLANE_MEMORY=0M
  OPENFLARE_PLANE_CPUS=1.5
  expect_failure_with 'OPENFLARE_PLANE_MEMORY must be 0 (no limit) or a Docker byte limit' render_env_content || return 1
  # An explicit 0 lifts the CPU or memory limit on any service.
  OPENFLARE_PLANE_CPUS=0
  OPENFLARE_PLANE_MEMORY=0
  content=$(render_env_content)
  assert_content_line "$content" 'OPENFLARE_PLANE_CPUS=0' || return 1
  assert_content_line "$content" 'OPENFLARE_PLANE_MEMORY=0' || return 1
  # Operators on shared hosts can still cap of-host explicitly.
  local saved_of_host_cpus=${OPENFLARE_OF_HOST_CPUS-} saved_of_host_memory=${OPENFLARE_OF_HOST_MEMORY-}
  OPENFLARE_OF_HOST_CPUS=3.5
  OPENFLARE_OF_HOST_MEMORY=6G
  content=$(render_env_content)
  assert_content_line "$content" 'OPENFLARE_OF_HOST_CPUS=3.5' || return 1
  assert_content_line "$content" 'OPENFLARE_OF_HOST_MEMORY=6G' || return 1
  OPENFLARE_OF_HOST_CPUS=$saved_of_host_cpus
  OPENFLARE_OF_HOST_MEMORY=$saved_of_host_memory
  OPENFLARE_PLANE_CPUS=$saved_plane_cpus
  OPENFLARE_PLANE_MEMORY=$saved_plane_memory
  OPENFLARE_PLANE_PIDS_LIMIT=$saved_plane_pids

  # Backup execution wedge bounds are durable deployment policy too: custom
  # values render canonically and invalid values fail before the env write.
  OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS=07200000
  OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS=43200000
  content=$(render_env_content)
  assert_content_line "$content" 'OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS=7200000' || return 1
  assert_content_line "$content" 'OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS=43200000' || return 1
  OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS=999
  expect_failure_with 'OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS must be 1000..86400000' render_env_content || return 1
  OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS=3600000
  OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS=21600000

  OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS=45000
  OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS=600000
  OPENFLARE_BACKUP_JOB_TIMEOUT_MS=7200000
  content=$(render_env_content)
  assert_content_line "$content" 'OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS=45000' || return 1
  assert_content_line "$content" 'OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS=600000' || return 1
  assert_content_line "$content" 'OPENFLARE_BACKUP_JOB_TIMEOUT_MS=7200000' || return 1
  OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS=601000
  expect_failure_with 'OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS must be 1000..600000' render_env_content || return 1
  OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS=30000
  OPENFLARE_BACKUP_JOB_TIMEOUT_MS=59999
  expect_failure_with 'OPENFLARE_BACKUP_JOB_TIMEOUT_MS must be 60000..604800000' render_env_content || return 1
  OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS=300000
  OPENFLARE_BACKUP_JOB_TIMEOUT_MS=28800000
}

test_backup_age_recipients() {
  test_begin 'backup age recipients are parsed, normalized, rendered, and identities refused'
  local age_a=age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p
  local age_b=age1lggyhqrw2nlhcxprm67z43rta597azn8gknawjehu9d9dl0jq3yqqvfafg
  installer_init_defaults
  installer_parse_args --backup-age-recipients "$age_a" --
  assert_eq "$age_a" "$OPENFLARE_BACKUP_AGE_RECIPIENTS" 'flag parsing' || return 1
  assert_eq 1 "$INPUT_EXPLICIT_OPENFLARE_BACKUP_AGE_RECIPIENTS" 'flag marks explicit input' || return 1

  set_valid_inputs
  OPENFLARE_BACKUP_AGE_RECIPIENTS=" $age_a , ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl ops@laptop ,$age_a,$age_b"
  validate_input_configuration
  assert_eq "$age_a,ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl,$age_b" \
    "$OPENFLARE_BACKUP_AGE_RECIPIENTS" 'trim, drop ssh comment, dedupe' || return 1
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  collect_or_generate_secrets
  local content
  content=$(render_env_content)
  validate_rendered_env_or_die "$content"
  assert_content_line "$content" "OPENFLARE_BACKUP_AGE_RECIPIENTS='$OPENFLARE_BACKUP_AGE_RECIPIENTS'" || return 1
  # Operators (and older restore.sh versions) source the env file with bash:
  # the ssh recipient's space must survive that, not run its key body.
  local sourced
  sourced=$(printf '%s\n' "$content" | grep '^OPENFLARE_BACKUP_AGE_RECIPIENTS=' | { set -a; . /dev/stdin; printf '%s' "$OPENFLARE_BACKUP_AGE_RECIPIENTS"; })
  assert_eq "$OPENFLARE_BACKUP_AGE_RECIPIENTS" "$sourced" 'env line survives bash sourcing' || return 1

  set_valid_inputs
  OPENFLARE_BACKUP_AGE_RECIPIENTS=AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ
  expect_failure_with 'public recipients only' validate_input_configuration || return 1

  set_valid_inputs
  OPENFLARE_BACKUP_AGE_RECIPIENTS=not-a-key
  expect_failure_with 'E_BACKUP_AGE' validate_input_configuration || return 1

  set_valid_inputs
  validate_input_configuration
  assert_eq '' "$OPENFLARE_BACKUP_AGE_RECIPIENTS" 'empty stays empty' || return 1
}

test_restore_never_sources_archive_env() {
  test_begin 'restore.sh hands the archived .env to compose as data and never sources it'
  local restore="$INSTALLER_ROOT/restore.sh"
  [[ -f $restore ]] || { test_fail "missing $restore"; return 1; }
  # Any `. file` / `source file` of the restored .env would execute $(...) a
  # tampered archive carried, as root.
  if grep -nE '^[^#]*(^|[;&|[:space:]])(\.|source)[[:space:]]+[^[:space:]]*\.env' "$restore"; then
    test_fail 'restore.sh sources an .env file'
    return 1
  fi
  grep -Fq -- '--env-file "$ENV_FILE"' "$restore" || {
    test_fail 'restore.sh must pass the restored .env via --env-file'
    return 1
  }
  if grep -nE '^[^#]*docker compose ' "$restore" | grep -v -- '--env-file'; then
    test_fail 'every compose call in restore.sh must use the --env-file array'
    return 1
  fi
}

test_restore_verifies_archive_checksum() {
  test_begin 'restore.sh verifies the archive sha256 before decrypting or extracting'
  local restore="$INSTALLER_ROOT/restore.sh"
  grep -Fq -- '--no-same-owner' "$INSTALLER_ROOT/install/lib/restorearchive.sh" || {
    test_fail 'safe extraction drops archive ownership'
    return 1
  }
  grep -Fq -- '--no-same-permissions' "$INSTALLER_ROOT/install/lib/restorearchive.sh" || {
    test_fail 'safe extraction drops archive permission control'
    return 1
  }
  grep -Fq 'COMPOSE_FILE="${REPO_ROOT}/docker-compose.all-in-one.yml"' "$restore" || {
    test_fail 'restore does not pin the release compose template'
    return 1
  }
  if grep -Fq 'COMPOSE_FILE="${CONFIG_ROOT}/docker-compose.yml"' "$restore"; then
    test_fail 'restore still selects the archive-supplied compose file'
    return 1
  fi
  local dir="$TEST_TMP/restore-checksum"
  local archive="$dir/openflare-backup-2026-01-01T00-00-00-000Z-manual-aaaaaaaaaaaaaaaaaaaaaaaaaa.tar.gz"
  local out="$dir/out" digest status
  mkdir -p "$dir"
  printf 'not really a tarball\n' >"$archive"
  if command -v sha256sum >/dev/null 2>&1; then
    digest=$(sha256sum -- "$archive" | awk '{print $1}')
  else
    digest=$(shasum -a 256 -- "$archive" | awk '{print $1}')
  fi

  # A matching sidecar alone refuses: the sidecar is stored next to
  # the archive (offsite copies share its S3 credentials and prefix), so it
  # can be replaced together with a substituted archive and is not a trust
  # gate by default.
  printf '%s  %s\n' "$digest" "$(basename -- "$archive")" >"$archive.sha256"
  status=0
  bash "$restore" "$archive" --verify-only >"$out" 2>&1 || status=$?
  assert_eq 1 "$status" 'matching sidecar alone refuses' || { cat "$out" >&2; return 1; }
  grep -Fq 'refusing to trust the adjacent checksum sidecar' "$out" || {
    test_fail 'sidecar refusal must be reported'
    cat "$out" >&2
    return 1
  }

  # Explicit trust downgrades the sidecar to a labelled corruption-only check.
  status=0
  bash "$restore" "$archive" --verify-only --trust-adjacent-sidecar >"$out" 2>&1 || status=$?
  assert_eq 0 "$status" 'trusted sidecar verifies as corruption check' || { cat "$out" >&2; return 1; }
  grep -Fq 'matches the adjacent sidecar only' "$out" || { test_fail 'sidecar-only result must be labelled'; return 1; }
  grep -Fq 'CORRUPTION-ONLY CHECK' "$out" || { test_fail 'corruption-only warning missing'; return 1; }

  # Substituted archive with a rewritten sidecar: the plane-recorded digest
  # (--sha256) still refuses it.
  printf 'substituted bytes\n' >"$archive"
  local substituted_digest
  if command -v sha256sum >/dev/null 2>&1; then
    substituted_digest=$(sha256sum -- "$archive" | awk '{print $1}')
  else
    substituted_digest=$(shasum -a 256 -- "$archive" | awk '{print $1}')
  fi
  printf '%s  %s\n' "$substituted_digest" "$(basename -- "$archive")" >"$archive.sha256"
  status=0
  bash "$restore" "$archive" --verify-only --sha256 "$digest" >"$out" 2>&1 || status=$?
  assert_eq 1 "$status" 'plane-recorded digest refuses substituted archive' || { cat "$out" >&2; return 1; }
  grep -Fq 'checksum MISMATCH' "$out" || { test_fail 'substitution mismatch must be reported'; return 1; }
  printf 'not really a tarball\n' >"$archive"

  # match via --sha256 (uppercase accepted) even with no sidecar
  rm -f -- "$archive.sha256"
  status=0
  bash "$restore" "$archive" --verify-only --sha256 "$(printf '%s' "$digest" | tr 'a-f' 'A-F')" >"$out" 2>&1 || status=$?
  assert_eq 0 "$status" '--sha256 verifies' || { cat "$out" >&2; return 1; }
  grep -Fq "archive sha256 verified ($digest, from --sha256" "$out" || { test_fail 'missing independently-supplied verified line'; return 1; }

  # mismatch: refuses, --skip-verify does not override a present checksum,
  # and --skip-verify does not authorize trusting the sidecar either
  printf '%064d  %s\n' 0 "$(basename -- "$archive")" >"$archive.sha256"
  status=0
  bash "$restore" "$archive" --verify-only --skip-verify --trust-adjacent-sidecar >"$out" 2>&1 || status=$?
  assert_eq 1 "$status" 'mismatching trusted sidecar refuses' || return 1
  grep -Fq 'checksum MISMATCH' "$out" || { test_fail 'mismatch must be reported'; return 1; }
  status=0
  bash "$restore" "$archive" --verify-only --skip-verify >"$out" 2>&1 || status=$?
  assert_eq 1 "$status" 'skip-verify does not authorize sidecar trust' || return 1
  grep -Fq 'refusing to trust the adjacent checksum sidecar' "$out" || { test_fail 'skip-verify sidecar refusal must be reported'; return 1; }
  status=0
  bash "$restore" "$archive" --verify-only --sha256 "${digest%?}x" >"$out" 2>&1 || status=$?
  assert_eq 1 "$status" 'malformed --sha256 refuses' || return 1

  # missing: refuses by default, escape hatch warns loudly
  rm -f -- "$archive.sha256"
  status=0
  bash "$restore" "$archive" --verify-only >"$out" 2>&1 || status=$?
  assert_eq 1 "$status" 'missing checksum refuses' || return 1
  grep -Fq 'refusing to restore an unverified archive' "$out" || { test_fail 'missing-checksum refusal text'; return 1; }
  status=0
  OPENFLARE_RESTORE_SKIP_VERIFY=1 bash "$restore" "$archive" --verify-only >"$out" 2>&1 || status=$?
  assert_eq 0 "$status" 'OPENFLARE_RESTORE_SKIP_VERIFY=1 allows verify-only inspection of a legacy archive' || return 1
  grep -Fq 'NO CHECKSUM VERIFICATION' "$out" || { test_fail 'skip-verify must warn loudly'; return 1; }

  # The archive-adjacent sidecar is never restore authorization, even when it
  # matches. This refusal happens before root, docker, decryption or extraction.
  printf '%s  %s\n' "$digest" "$(basename -- "$archive")" >"$archive.sha256"
  status=0
  bash "$restore" "$archive" >"$out" 2>&1 || status=$?
  assert_eq 1 "$status" 'matching sidecar alone does not restore' || return 1
  grep -Fq 'root restore requires --sha256 HEX' "$out" || { test_fail 'sidecar-only root refusal text'; return 1; }
  rm -f -- "$archive.sha256"
  status=0
  OPENFLARE_RESTORE_SKIP_VERIFY=1 bash "$restore" "$archive" >"$out" 2>&1 || status=$?
  assert_eq 1 "$status" 'skip-verify does not restore' || return 1
  grep -Fq -- '--skip-verify is accepted only with --verify-only' "$out" || { test_fail 'skip-verify root refusal text'; return 1; }

  # ordering: the check runs before any decrypt/extract step
  local verify_line extract_line
  verify_line=$(grep -n 'ACTUAL_SHA256="$(sha256_of' "$restore" | head -n 1 | cut -d: -f1)
  extract_line=$(grep -nE '^[^#]*(age --decrypt|tar -xzf)' "$restore" | head -n 1 | cut -d: -f1)
  [[ -n $verify_line && -n $extract_line && $verify_line -lt $extract_line ]] || {
    test_fail 'checksum verification must precede decryption and extraction'
    return 1
  }
}

test_atomic_writes() {
  test_begin 'atomic writes enforce modes, replacement, symlink refusal, and directory fsync'
  INSTALLER_DRY_RUN=0
  installer_init_core
  local target="$TEST_TMP/atomic/env"
  mkdir -p "$TEST_TMP/atomic"
  atomic_write_text "$target" 0600 $'one\n'
  assert_eq one "$(cat "$target")" 'atomic content' || return 1
  assert_eq 600 "$(file_mode "$target")" 'atomic mode' || return 1
  atomic_write_text "$target" 0600 $'two\n'
  assert_eq two "$(cat "$target")" 'atomic replacement' || return 1

  # Couple both atomic publish primitives to a directory fsync after rename.
  # The mock only observes the coupling; the real helper is also smoke-tested
  # against the temporary directory below.
  local fsync_log="$TEST_TMP/atomic-fsync.log"
  local fsync_dir="$TEST_TMP/atomic-fsync"
  mkdir -p "$fsync_dir"
  printf 'copy-source\n' >"$fsync_dir/source"
  (
    fsync_directory_or_die() {
      printf '%s|%s\n' "$1" "$2" >>"$fsync_log"
    }
    atomic_write_text "$fsync_dir/write" 0600 'write'
    atomic_copy_file "$fsync_dir/source" "$fsync_dir/copy" 0600
  )
  grep -Fqx "$fsync_dir|$fsync_dir/write" "$fsync_log" || {
    test_fail 'atomic_write_text did not fsync the containing directory'; return 1; }
  grep -Fqx "$fsync_dir|$fsync_dir/copy" "$fsync_log" || {
    test_fail 'atomic_copy_file did not fsync the containing directory'; return 1; }
  fsync_directory "$TEST_TMP" >/dev/null 2>&1 || {
    test_fail 'real directory fsync helper failed'; return 1; }

  # The bounded variant used for operator-supplied PEM/secret copies accepts
  # the exact boundary but never publishes an oversize prefix.
  printf 'abcd' >"$TEST_TMP/atomic/bounded-exact"
  atomic_copy_file_bounded "$TEST_TMP/atomic/bounded-exact" "$TEST_TMP/atomic/bounded-exact-copy" 0600 4
  cmp -s "$TEST_TMP/atomic/bounded-exact" "$TEST_TMP/atomic/bounded-exact-copy" || {
    test_fail 'exact-size bounded copy content differs'; return 1; }
  printf 'abcde' >"$TEST_TMP/atomic/bounded-oversize"
  expect_failure_with '4-byte copy limit'     atomic_copy_file_bounded "$TEST_TMP/atomic/bounded-oversize" "$TEST_TMP/atomic/bounded-oversize-copy" 0600 4 || return 1
  [[ ! -e $TEST_TMP/atomic/bounded-oversize-copy ]] || {
    test_fail 'oversize bounded copy published a truncated prefix'; return 1; }
  (
    cd "$TEST_TMP/atomic" || exit 1
    printf 'z' >./-dash-source
    atomic_copy_file_bounded '-dash-source' "$TEST_TMP/atomic/dash-copy" 0600 1
  ) || {
    test_fail 'bounded copy rejected a dash-leading relative source path'; return 1; }
  assert_eq z "$(cat "$TEST_TMP/atomic/dash-copy")" 'dash-leading bounded copy content' || return 1

  local symlink_target="$TEST_TMP/atomic/link"
  ln -s "$target" "$symlink_target"
  expect_failure_with 'E_CONFIG_PATH' atomic_write_text "$symlink_target" 0600 'bad' || return 1
}

test_stale_atomic_and_clone_temps_are_swept_under_lock() {
  test_begin 'stale atomic temps and clone staging are swept only under the install lock'
  INSTALLER_DRY_RUN=0
  local dir="$TEST_TMP/sweep"
  mkdir -p "$dir"
  printf '%s\n' "$$" >"$TEST_TMP/sweep.lock"
  INSTALLER_LOCK_DIR="$TEST_TMP/sweep.lock"

  # A killed run's atomic-write temp (a full secret-bearing copy beside the
  # target) is swept by the next locked write to the same target. Symlinks,
  # directories, and other targets' temps are never touched.
  printf 'stale-secret' >"$dir/.config.env.tmp.abc123"
  printf 'victim' >"$dir/victim"
  ln -s "$dir/victim" "$dir/.config.env.tmp.link12"
  mkdir -p "$dir/.config.env.tmp.dir123"
  printf 'other' >"$dir/.other.tmp.abc123"
  atomic_write_text "$dir/config.env" 0600 'fresh'
  assert_eq fresh "$(cat "$dir/config.env")" 'atomic write content after sweep' || return 1
  [[ ! -e $dir/.config.env.tmp.abc123 ]] || {
    test_fail 'stale atomic temp survived a locked write'
    return 1
  }
  [[ -L $dir/.config.env.tmp.link12 && $(cat "$dir/victim") == victim ]] || {
    test_fail 'sweep followed or removed a symlink temp'
    return 1
  }
  [[ -d $dir/.config.env.tmp.dir123 ]] || {
    test_fail 'sweep removed a directory temp'
    return 1
  }
  [[ -f $dir/.other.tmp.abc123 ]] || {
    test_fail 'sweep removed a temp belonging to another target'
    return 1
  }

  # The bounded-copy primitive sweeps its own target temps the same way.
  printf 'copy-source' >"$dir/copy-source"
  printf 'stale-copy' >"$dir/.copy.tmp.abc123"
  atomic_copy_file "$dir/copy-source" "$dir/copy" 0600
  [[ ! -e $dir/.copy.tmp.abc123 ]] || {
    test_fail 'stale bounded-copy temp survived a locked copy'
    return 1
  }
  assert_eq copy-source "$(cat "$dir/copy")" 'bounded copy content after sweep' || return 1

  # Without the lock a matching temp may belong to a live peer, so a
  # lockless caller sweeps nothing.
  printf 'peer-temp' >"$dir/.config.env.tmp.def456"
  INSTALLER_LOCK_DIR=''
  atomic_write_text "$dir/config.env" 0600 'fresher'
  [[ -f $dir/.config.env.tmp.def456 ]] || {
    test_fail 'lockless write swept a possible peer temp'
    return 1
  }

  # Clone staging from a killed clone is swept before the next clone under
  # the lock; symlinks and plain files with a matching name are preserved.
  local parent="$TEST_TMP/sweep-parent"
  mkdir -p "$parent/.openflare.clone.abc123/inner" "$parent/clone-target"
  printf 'partial' >"$parent/.openflare.clone.abc123/inner/file"
  ln -s "$parent/clone-target" "$parent/.openflare.clone.link1"
  printf 'file' >"$parent/.openflare.clone.file1"
  INSTALLER_LOCK_DIR="$TEST_TMP/sweep.lock"
  release_sweep_stale_clone_staging "$parent" 'openflare'
  [[ ! -e $parent/.openflare.clone.abc123 ]] || {
    test_fail 'stale clone staging survived the locked sweep'
    return 1
  }
  [[ -L $parent/.openflare.clone.link1 && -d $parent/clone-target ]] || {
    test_fail 'clone sweep removed a symlink staging entry'
    return 1
  }
  [[ -f $parent/.openflare.clone.file1 ]] || {
    test_fail 'clone sweep removed a plain file'
    return 1
  }
  mkdir -p "$parent/.openflare.clone.def456"
  INSTALLER_LOCK_DIR=''
  release_sweep_stale_clone_staging "$parent" 'openflare'
  [[ -d $parent/.openflare.clone.def456 ]] || {
    test_fail 'lockless clone sweep removed staging a peer may own'
    return 1
  }
  INSTALLER_LOCK_DIR=''
}

test_redaction_strips_terminal_controls() {
  test_begin 'redact_text strips C0 control bytes before secret substitution'
  installer_init_core
  register_secret_value 'supersecretvalue123'

  # ESC (title/OSC/cursor sequences), CR (overwrite spoofing) and BEL vanish;
  # the text they carried remains as harmless printable characters.
  local attack stripped
  attack=$(printf 'worker-\033]2;pwned\007name\r\033[2K over secret supersecretvalue123 end')
  stripped=$(redact_text "$attack")
  case $stripped in
    *$(printf '\033')*|*$(printf '\r')*|*$(printf '\007')*)
      test_fail 'control bytes survive redaction'; return 1 ;;
  esac
  [[ $stripped == *'[redacted]'* ]] || { test_fail 'secret substitution regressed'; return 1; }
  [[ $stripped == *'worker-'*' end' ]] || { test_fail 'printable content was damaged'; return 1; }

  # Tab is legitimate formatting and survives; multibyte UTF-8 is unaffected.
  local benign
  benign=$(printf 'col1\tcol2 caf\xc3\xa9')
  assert_eq 'col1	col2 café' "$(redact_text "$benign")" 'tab and UTF-8 survive' || return 1

  # The stream wrapper applies the same sanitization line by line.
  local streamed
  streamed=$(printf 'one\033[1m-x\ntwo\r-y\n' | redact_stream)
  case $streamed in
    *$(printf '\033')*|*$(printf '\r')*) test_fail 'redact_stream leaks controls'; return 1 ;;
  esac
  assert_eq "$(printf 'one[1m-x\ntwo-y')" "$streamed" 'stream content shape' || return 1
}

test_dotenv_secret_preservation() {
  test_begin 'existing secrets are preserved and duplicate keys fail closed'
  set_valid_inputs
  use_isolated_install_paths dotenv-secrets
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  local existing='existingtoken12345678901234567890123456789012'
  printf 'PLANE_ADMIN_TOKEN=%s\n' "$existing" >"$OPENFLARE_ENV_FILE"
  collect_or_generate_secrets
  assert_eq "$existing" "$SECRET_PLANE_ADMIN_TOKEN" 'existing plane admin token' || return 1

  printf 'PLANE_ADMIN_TOKEN=%s\nPLANE_ADMIN_TOKEN=%s\n' "$existing" "$existing" >"$OPENFLARE_ENV_FILE"
  expect_failure_with 'E_ENV_FILE' collect_or_generate_secrets || return 1
}

test_release_generated_secrets_from_manifest() {
  test_begin 'release generatedSecrets drive fresh-install generation by length and profile'
  set_valid_inputs
  use_isolated_install_paths generated-secrets
  mkdir -p "$OPENFLARE_INSTALL_DIR/apps/updater" "$OPENFLARE_CONFIG_ROOT"
  cat >"$OPENFLARE_INSTALL_DIR/apps/updater/release-requirements.json" <<'EOF'
{
  "schemaVersion": 1,
  "generatedSecrets": [
    { "key": "OF_FEATURE_TOKEN", "length": 64 },
    { "key": "OF_UPDATE_ONLY_TOKEN", "length": 48, "profiles": ["update"] },
    { "key": "OF_GIT_ONLY_TOKEN", "length": 32, "profiles": ["gitdeploy"] }
  ]
}
EOF

  collect_or_generate_secrets
  local content feature update git_value
  content=$(render_env_content)
  feature=$(printf '%s\n' "$content" | sed -n 's/^OF_FEATURE_TOKEN=//p')
  update=$(printf '%s\n' "$content" | sed -n 's/^OF_UPDATE_ONLY_TOKEN=//p')
  git_value=$(printf '%s\n' "$content" | sed -n 's/^OF_GIT_ONLY_TOKEN=//p')
  assert_eq 64 "${#feature}" 'unconditional generated secret uses declared length' || return 1
  [[ $feature =~ ^[0-9a-f]{64}$ ]] || { test_fail 'generated secret is not lowercase hex'; return 1; }
  assert_eq '' "$update" 'inactive update profile does not generate its secret' || return 1
  assert_eq '' "$git_value" 'inactive gitdeploy profile does not generate its secret' || return 1

  # Persisting the rendered env and rerunning must preserve the exact value.
  printf '%s\n' "$content" >"$OPENFLARE_ENV_FILE"
  chmod 600 "$OPENFLARE_ENV_FILE"
  collect_or_generate_secrets
  local after
  after=$(render_env_content)
  assert_eq "$feature" "$(printf '%s\n' "$after" | sed -n 's/^OF_FEATURE_TOKEN=//p')" \
    'existing generated secret is never rotated' || return 1

  # Add-only preserves an operator value even when it predates the declared
  # length; the installer must not treat an upgrade as an opportunity to
  # replace it.
  printf 'OF_FEATURE_TOKEN=operator-value\n' >"$OPENFLARE_ENV_FILE"
  collect_or_generate_secrets
  after=$(render_env_content)
  assert_eq 'operator-value' "$(printf '%s\n' "$after" | sed -n 's/^OF_FEATURE_TOKEN=//p')" \
    'short existing assignment is preserved instead of being padded or rotated' || return 1
  feature='operator-value'
  printf '%s\n' "$after" >"$OPENFLARE_ENV_FILE"

  # Enabling a gated profile adds only that profile's missing key; the
  # already-generated unconditional key stays stable.
  OPENFLARE_ENABLE_UPDATER=1
  collect_or_generate_secrets
  after=$(render_env_content)
  update=$(printf '%s\n' "$after" | sed -n 's/^OF_UPDATE_ONLY_TOKEN=//p')
  assert_eq 48 "${#update}" 'newly active profile generates its declared length' || return 1
  [[ $update =~ ^[0-9a-f]{48}$ ]] || { test_fail 'profile secret is not lowercase hex'; return 1; }
  assert_eq "$feature" "$(printf '%s\n' "$after" | sed -n 's/^OF_FEATURE_TOKEN=//p')" \
    'enabling a profile does not rotate another generated secret' || return 1
  assert_eq '' "$(printf '%s\n' "$after" | sed -n 's/^OF_GIT_ONLY_TOKEN=//p')" \
    'still-inactive profile stays absent' || return 1
  validate_rendered_env_or_die "$after" || return 1
}

test_release_generated_secret_overrides_builtin_length() {
  test_begin 'a manifest declaration controls the length of a built-in generated secret'
  set_valid_inputs
  use_isolated_install_paths generated-secrets-builtin
  mkdir -p "$OPENFLARE_INSTALL_DIR/apps/updater" "$OPENFLARE_CONFIG_ROOT"
  cat >"$OPENFLARE_INSTALL_DIR/apps/updater/release-requirements.json" <<'EOF'
{
  "schemaVersion": 1,
  "generatedSecrets": [{ "key": "POSTGRES_PASSWORD", "length": 64 }]
}
EOF

  collect_or_generate_secrets
  assert_eq 64 "${#SECRET_POSTGRES_PASSWORD}" 'built-in secret follows the declared manifest length' || return 1
  [[ $SECRET_POSTGRES_PASSWORD =~ ^[0-9a-f]{64}$ ]] || {
    test_fail 'built-in generated secret is not lowercase hex'
    return 1
  }

  printf 'POSTGRES_PASSWORD=%s\n' "$SECRET_POSTGRES_PASSWORD" >"$OPENFLARE_ENV_FILE"
  chmod 600 "$OPENFLARE_ENV_FILE"
  collect_or_generate_secrets
  assert_eq "$SECRET_POSTGRES_PASSWORD" \
    "$(sed -n 's/^POSTGRES_PASSWORD=//p' "$OPENFLARE_ENV_FILE")" \
    'declared built-in secret is preserved rather than rotated' || return 1
}

test_release_generated_secrets_fail_closed() {
  test_begin 'malformed or unsafe generatedSecrets stop the install instead of diverging'
  set_valid_inputs
  use_isolated_install_paths generated-secrets-invalid
  mkdir -p "$OPENFLARE_INSTALL_DIR/apps/updater" "$OPENFLARE_CONFIG_ROOT"
  local manifest="$OPENFLARE_INSTALL_DIR/apps/updater/release-requirements.json"

  printf '{"schemaVersion":1,"generatedSecrets":[{"key":"OF_ODD_TOKEN","length":33}]}\n' >"$manifest"
  expect_failure_with 'even integer between 32 and 512' collect_or_generate_secrets || return 1

  printf '{"schemaVersion":1,\n' >"$manifest"
  expect_failure_with 'not valid JSON' collect_or_generate_secrets || return 1

  printf '{"schemaVersion":1,"generatedSecrets":{}}\n' >"$manifest"
  expect_failure_with 'generatedSecrets must be an array' collect_or_generate_secrets || return 1

  printf '{"schemaVersion":1,"generatedSecrets":[{"key":"OF_FEATURE_TOKEN","length":64,"future":true}]}\n' >"$manifest"
  expect_failure_with 'unknown field: future' collect_or_generate_secrets || return 1

  printf '{"schemaVersion":1,"generatedSecrets":[{"key":"OF_FEATURE_TOKEN","length":32},{"key":"OF_FEATURE_TOKEN","length":64}]}\n' >"$manifest"
  expect_failure_with 'duplicate generatedSecrets key' collect_or_generate_secrets || return 1

  printf '{"schemaVersion":1,"requiredEnv":[{"key":"OF_PRIMARY_TOKEN","aliases":["OF_LEGACY_TOKEN"]}],"generatedSecrets":[{"key":"OF_LEGACY_TOKEN","length":64}]}\n' >"$manifest"
  expect_failure_with 'must not be a requiredEnv alias' collect_or_generate_secrets || return 1

  # Add-only includes an explicit empty assignment: it is never replaced, so
  # the install fails on the operator-provided value instead of rotating it.
  printf '{"schemaVersion":1,"generatedSecrets":[{"key":"OF_FEATURE_TOKEN","length":64}]}\n' >"$manifest"
  printf 'OF_FEATURE_TOKEN=\n' >"$OPENFLARE_ENV_FILE"
  chmod 600 "$OPENFLARE_ENV_FILE"
  expect_failure_with 'OF_FEATURE_TOKEN is empty' collect_or_generate_secrets || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'OF_FEATURE_TOKEN=' || return 1

  # A manifest may declare a built-in key, but the declaration must not
  # downgrade the built-in minimum to non-emptiness: a short pre-existing
  # PLANE_ADMIN_TOKEN is rejected, never silently preserved — while a
  # compliant value passes, and the add-only downgrade still applies to
  # non-built-in keys exactly as before.
  printf '{"schemaVersion":1,"generatedSecrets":[{"key":"PLANE_ADMIN_TOKEN","length":64}]}\n' >"$manifest"
  printf 'PLANE_ADMIN_TOKEN=short\n' >"$OPENFLARE_ENV_FILE"
  chmod 600 "$OPENFLARE_ENV_FILE"
  expect_failure_with 'PLANE_ADMIN_TOKEN must be at least 32 characters' collect_or_generate_secrets || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'PLANE_ADMIN_TOKEN=short' || return 1

  printf 'PLANE_ADMIN_TOKEN=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n' >"$OPENFLARE_ENV_FILE"
  chmod 600 "$OPENFLARE_ENV_FILE"
  collect_or_generate_secrets || return 1

  printf '{"schemaVersion":1,"generatedSecrets":[{"key":"OF_CUSTOM_TOKEN","length":64}]}\n' >"$manifest"
  printf 'OF_CUSTOM_TOKEN=x\n' >"$OPENFLARE_ENV_FILE"
  chmod 600 "$OPENFLARE_ENV_FILE"
  collect_or_generate_secrets || return 1
}

test_reconfigure_fallback_and_precedence() {
  test_begin 'reconfigure reads non-secret state without overriding explicit input'
  set_valid_inputs
  reset_tracked_input_marks
  INSTALLER_RECONFIGURE=1
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  cat >"$OPENFLARE_ENV_FILE" <<'EOF'
OPENFLARE_VERSION=v2.0.0
OPENFLARE_BASE_DOMAIN=stored.example
OPENFLARE_WORKER_BASE_DOMAIN=workers.stored.example
OPENFLARE_CONSOLE_HOST=console.stored.example
OPENFLARE_ACME_EMAIL=admin@stored.example
OPENFLARE_PUBLIC_IPV4=8.8.4.4
OPENFLARE_ENABLE_UPDATER=1
OPENFLARE_REGISTRY=registry.example.com:5000/openflare-mirror
OPENFLARE_UPDATER_URL=https://updater.internal:8790
GIT_RUNNER_ID=stored-runner
GIT_RUNNER_COMMIT_STATUS=false
PLANE_RESERVED_WORKER_LABELS=console,api,hooks
OPENFLARE_BACKUP_AGE_RECIPIENTS=age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p
OPENFLARE_BACKUP_ALLOW_PLAINTEXT=1
OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS=7200000
OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS=43200000
OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS=45000
OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS=600000
OPENFLARE_BACKUP_JOB_TIMEOUT_MS=7200000
OF_PORT=18080
WORKERS_DNS_PORT=15354
OPENFLARE_SCALE_TO_ZERO=0
OPENFLARE_SCALE_TO_ZERO_IDLE_MS=300000
OPENFLARE_TRUST_MODE=shared
EOF
  unset OPENFLARE_VERSION OPENFLARE_BASE_DOMAIN OPENFLARE_WORKER_BASE_DOMAIN OPENFLARE_CONSOLE_HOST OPENFLARE_ACME_EMAIL OPENFLARE_PUBLIC_IPV4
  OPENFLARE_ENABLE_UPDATER=0
  PLANE_RESERVED_WORKER_LABELS=console
  reconfigure_load_existing_nonsecrets
  assert_eq v2.0.0 "$OPENFLARE_VERSION" 'stored version' || return 1
  assert_eq stored.example "$OPENFLARE_BASE_DOMAIN" 'stored base domain' || return 1
  assert_eq workers.stored.example "$OPENFLARE_WORKER_BASE_DOMAIN" 'stored worker base' || return 1
  assert_eq 1 "$OPENFLARE_ENABLE_UPDATER" 'stored updater flag' || return 1
  assert_eq registry.example.com:5000/openflare-mirror "$OPENFLARE_REGISTRY" 'stored registry mirror' || return 1
  assert_eq https://updater.internal:8790 "$OPENFLARE_UPDATER_URL" 'stored updater URL' || return 1
  assert_eq stored-runner "$OPENFLARE_GIT_RUNNER_ID" 'stored runner id' || return 1
  assert_eq false "$OPENFLARE_GIT_RUNNER_COMMIT_STATUS" 'stored commit status' || return 1
  assert_eq console,api,hooks "$PLANE_RESERVED_WORKER_LABELS" 'stored reserved labels' || return 1
  assert_eq age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p "$OPENFLARE_BACKUP_AGE_RECIPIENTS" 'stored backup age recipients' || return 1
  assert_eq 1 "$OPENFLARE_BACKUP_ALLOW_PLAINTEXT" 'stored backup plaintext override' || return 1
  assert_eq 7200000 "$OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS" 'stored pg_dump timeout' || return 1
  assert_eq 43200000 "$OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS" 'stored archive timeout' || return 1
  assert_eq 45000 "$OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS" 'stored backup connect timeout' || return 1
  assert_eq 600000 "$OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS" 'stored backup lock timeout' || return 1
  assert_eq 7200000 "$OPENFLARE_BACKUP_JOB_TIMEOUT_MS" 'stored backup job timeout' || return 1
  assert_eq 18080 "$OF_PORT" 'stored of port override' || return 1
  assert_eq 15354 "$WORKERS_DNS_PORT" 'stored worker-dns port override' || return 1
  assert_eq 0 "$OPENFLARE_SCALE_TO_ZERO" 'stored scale-to-zero switch' || return 1
  assert_eq 300000 "$OPENFLARE_SCALE_TO_ZERO_IDLE_MS" 'stored scale-to-zero idle timeout' || return 1
  assert_eq shared "$OPENFLARE_TRUST_MODE" 'stored trust mode' || return 1

  OPENFLARE_BASE_DOMAIN=explicit.example
  INPUT_EXPLICIT_OPENFLARE_BASE_DOMAIN=1
  reconfigure_load_existing_nonsecrets
  assert_eq explicit.example "$OPENFLARE_BASE_DOMAIN" 'explicit input wins over stored state' || return 1
}

test_console_public_origin_override() {
  test_begin 'an explicit console origin is validated and survives reconfigure'
  set_valid_inputs
  use_isolated_install_paths console-origin
  reset_tracked_input_marks
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  collect_or_generate_secrets
  local content origin
  content=$(render_env_content)
  if grep -q '^CONSOLE_PUBLIC_ORIGIN=' <<<"$content"; then
    test_fail 'the derived default must stay out of the env file'
    return 1
  fi

  printf '%s\nCONSOLE_PUBLIC_ORIGIN=https://admin.example.net:8443\n' "$content" >"$OPENFLARE_ENV_FILE"
  validate_existing_env_keys_or_die
  INSTALLER_RECONFIGURE=1
  reconfigure_load_existing_nonsecrets
  validate_console_public_origin_or_die
  content=$(render_env_content)
  assert_content_line "$content" 'CONSOLE_PUBLIC_ORIGIN=https://admin.example.net:8443' || return 1

  for origin in https://console.example.com http://localhost:8788 https://a-b.c1.example.co/; do
    CONSOLE_PUBLIC_ORIGIN=$origin
    validate_console_public_origin_or_die
  done
  for origin in http://console.example.com https://203.0.113.7 https://console \
    https://console.example.com/settings https://user@console.example.com https:// console.example.com; do
    CONSOLE_PUBLIC_ORIGIN=$origin
    expect_failure_with 'E_CONSOLE_ORIGIN' validate_console_public_origin_or_die || return 1
  done
}

run_mocked_release_guard_configure_flow() {
  installation_foreign_stack_guard_or_die() { :; }
  preflight_platform_gate() {
    [[ -z ${RELEASE_GUARD_PREFLIGHT_MARKER:-} ]] || : >"$RELEASE_GUARD_PREFLIGHT_MARKER"
  }
  preflight_all() { :; }
  postgres_volume_recovery_guard_or_die() { :; }
  installer_updater_exclusion_check() { :; }
  detect_public_ipv4() { OPENFLARE_PUBLIC_IPV4=8.8.8.8; }
  cloudflare_validate_and_verify() { :; }
  cloudflare_zone_records_ssl_hook() { :; }
  ensure_exact_release_checkout() { :; }
  installer_main --non-interactive --dry-run --stage configure
}

test_release_upgrade_bypass_guard() {
  test_begin 'stored release pin blocks installer-driven upgrades in every mode'
  set_valid_inputs
  use_isolated_install_paths release-guard
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  chmod 770 "$OPENFLARE_CONFIG_ROOT"
  printf 'OPENFLARE_IMAGE_TAG=v1.2.3\n' >"$OPENFLARE_ENV_FILE"

  load_existing_release_version
  assert_eq v1.2.3 "$INSTALLER_STORED_OPENFLARE_VERSION" 'stored image tag loaded outside reconfigure' || return 1

  printf 'OPENFLARE_VERSION=v1.2.3\n' >"$OPENFLARE_ENV_FILE"
  load_existing_release_version
  assert_eq v1.2.3 "$INSTALLER_STORED_OPENFLARE_VERSION" 'legacy OPENFLARE_VERSION spelling is loaded' || return 1

  printf 'OPENFLARE_VERSION=v1.2.3\nOPENFLARE_IMAGE_TAG=v1.2.4\n' >"$OPENFLARE_ENV_FILE"
  expect_failure_with 'conflicting OPENFLARE_VERSION' load_existing_release_version || return 1

  printf 'OPENFLARE_IMAGE_TAG=v1.2.3\n' >"$OPENFLARE_ENV_FILE"
  load_existing_release_version
  OPENFLARE_VERSION=v1.2.3
  assert_release_version_matches_existing_or_die

  OPENFLARE_VERSION=v1.2.4
  expect_failure_with 'E_RELEASE_UPGRADE_BYPASS' assert_release_version_matches_existing_or_die || return 1
  expect_failure_with 'Use the updater release train' assert_release_version_matches_existing_or_die || return 1

  INSTALLER_RECONFIGURE=1
  expect_failure_with 'E_RELEASE_UPGRADE_BYPASS' assert_release_version_matches_existing_or_die || return 1
  INSTALLER_RECONFIGURE=0

  printf 'OPENFLARE_BASE_DOMAIN=example.com\n' >"$OPENFLARE_ENV_FILE"
  load_existing_release_version
  assert_eq '' "$INSTALLER_STORED_OPENFLARE_VERSION" 'env without a release pin has no guard' || return 1
  assert_release_version_matches_existing_or_die

  # End-to-end ordering negative control: a non-reconfigure run with a newer
  # explicit tag must die before platform preflight or any other mutation.
  printf 'OPENFLARE_IMAGE_TAG=v1.2.3\n' >"$OPENFLARE_ENV_FILE"
  OPENFLARE_VERSION=v1.2.4
  RELEASE_GUARD_PREFLIGHT_MARKER="$TEST_TMP/release-guard-preflight-called"
  rm -f -- "$RELEASE_GUARD_PREFLIGHT_MARKER"
  if ( run_mocked_release_guard_configure_flow ) >"$TEST_TMP/release-guard.out" \
      2>"$TEST_TMP/release-guard.err"; then
    test_fail 'non-reconfigure installer upgrade unexpectedly passed the mocked flow'
    return 1
  fi
  grep -Fq 'E_RELEASE_UPGRADE_BYPASS' "$TEST_TMP/release-guard.err" || {
    test_fail "mocked flow did not fail with the upgrade-bypass error: $(cat "$TEST_TMP/release-guard.err")"
    return 1
  }
  [[ ! -e $RELEASE_GUARD_PREFLIGHT_MARKER ]] || {
    test_fail 'upgrade-bypass guard ran after preflight instead of before host mutation gates'
    return 1
  }

  # Same-version repair/reconfigure remains allowed.
  OPENFLARE_VERSION=v1.2.3
  if ! ( run_mocked_release_guard_configure_flow ) >"$TEST_TMP/release-guard-same.out" \
      2>"$TEST_TMP/release-guard-same.err"; then
    test_fail "same-version installer rerun was blocked: $(cat "$TEST_TMP/release-guard-same.err")"
    return 1
  fi
  unset RELEASE_GUARD_PREFLIGHT_MARKER

  installer_usage | grep -Fq 'use the updater' || {
    test_fail 'usage text does not direct release changes to the updater'
    return 1
  }
  if installer_usage | grep -Fq -- '--force-reinstall'; then
    test_fail 'usage text advertises an unsupported force-reinstall escape hatch'
    return 1
  fi
}

test_legacy_checkout_env_migration_imports_values_and_preserves_secrets() {
  test_begin 'legacy checkout env migration imports supported values and preserves secrets exactly'
  set_valid_inputs
  use_isolated_install_paths legacy-migration-import
  reset_tracked_input_marks
  INSTALLER_DRY_RUN=0
  mkdir -p "$OPENFLARE_INSTALL_DIR"

  local legacy_env="$OPENFLARE_INSTALL_DIR/.env"
  local legacy_before="$TEST_TMP/legacy-env.before"
  local legacy_admin legacy_signing legacy_postgres legacy_updater
  legacy_admin=$(random_hex 32)
  legacy_signing=$(random_hex 32)
  legacy_postgres=$(random_hex 16)
  legacy_updater=$(random_hex 32)
  cat >"$legacy_env" <<EOF
# Generated by scripts/all-in-one-setup.mjs — never commit this file.
PLANE_ADMIN_TOKEN=$legacy_admin
PLANE_SIGNING_SECRET=$legacy_signing
POSTGRES_PASSWORD=$legacy_postgres
OPENFLARE_UPDATER_TOKEN=$legacy_updater
OPENFLARE_IMAGE_TAG=v1.2.3
WORKERS_DOMAIN=workers.legacy.example
CONSOLE_HOST=console.legacy.example
PLANE_API_HOST="api.legacy.example" # quoted compose value
OF_TLS_EMAIL=admin@legacy.example # unquoted inline comment
OPENFLARE_REGISTRY=registry.example.com:5000/openflare-mirror
OPENFLARE_UPDATER_URL=https://updater.internal:8790
GIT_RUNNER_ID=legacy-runner
GIT_RUNNER_COMMIT_STATUS=false
GIT_RUNNER_WORKSPACE_ROOT=/var/lib/openflare-gitrunner/workspace
GIT_RUNNER_VERIFY_PROBE=off
GIT_BUILDER_EGRESS=bridge
GIT_BUILDER_CPUS=2
GIT_BUILDER_MEMORY=1g
GIT_BUILDER_PIDS_LIMIT=256
GIT_BUILDER_TIMEOUT_MS=900000
GIT_RUNNER_NETWORK_IMAGE=ghcr.io/becoolme/openflare-git-runner@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
GIT_RUNNER_DNS_SERVERS=1.1.1.1,2606:4700:4700::1111
GIT_RUNNER_DENY_CIDRS=203.0.113.0/24,2001:db8:42::/48
OPENFLARE_CONFIG_ROOT=/var/lib/openflare
OPENFLARE_ENV_FILE=/var/lib/openflare/.env
OPENFLARE_GITHUB_APP_PRIVATE_KEY_SOURCE=/var/lib/openflare/secrets/github_app_private_key
OPENFLARE_GITHUB_WEBHOOK_SECRET_SOURCE=/var/lib/openflare/secrets/github_webhook_secret
OPENFLARE_GIT_RUNNER_TOKEN_SOURCE=/var/lib/openflare/secrets/git_runner_token
GITHUB_APP_PRIVATE_KEY_FILE=/run/secrets/github_app_private_key
GITHUB_WEBHOOK_SECRET_FILE=/run/secrets/github_webhook_secret
PLANE_GIT_RUNNER_TOKEN_FILE=/run/secrets/git_runner_token
GIT_RUNNER_TOKEN_FILE=/run/secrets/git_runner_token
COMPOSE_PROFILES=update
EOF
  cp "$legacy_env" "$legacy_before"

  unset OPENFLARE_VERSION OPENFLARE_WORKER_BASE_DOMAIN OPENFLARE_CONSOLE_HOST OPENFLARE_ACME_EMAIL
  OPENFLARE_API_HOST=''
  OPENFLARE_ENABLE_UPDATER=0
  legacy_checkout_env_migration_hook 2>/dev/null

  assert_eq v1.2.3 "$OPENFLARE_VERSION" 'legacy image tag imported as installer version' || return 1
  assert_eq workers.legacy.example "$OPENFLARE_WORKER_BASE_DOMAIN" 'legacy WORKERS_DOMAIN imported' || return 1
  assert_eq console.legacy.example "$OPENFLARE_CONSOLE_HOST" 'legacy CONSOLE_HOST imported' || return 1
  assert_eq api.legacy.example "$OPENFLARE_API_HOST" 'legacy PLANE_API_HOST imported' || return 1
  assert_eq admin@legacy.example "$OPENFLARE_ACME_EMAIL" 'legacy OF_TLS_EMAIL imported' || return 1
  assert_eq registry.example.com:5000/openflare-mirror "$OPENFLARE_REGISTRY" 'legacy registry mirror imported' || return 1
  assert_eq https://updater.internal:8790 "$OPENFLARE_UPDATER_URL" 'legacy updater URL imported' || return 1
  assert_eq legacy-runner "$OPENFLARE_GIT_RUNNER_ID" 'legacy runner id imported' || return 1
  assert_eq false "$OPENFLARE_GIT_RUNNER_COMMIT_STATUS" 'legacy commit status imported' || return 1
  assert_eq /var/lib/openflare-gitrunner/workspace "$OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE" 'legacy runner workspace imported' || return 1
  assert_eq off "$OPENFLARE_GIT_VERIFY_PROBE" 'legacy git verify probe imported' || return 1
  assert_eq bridge "$OPENFLARE_GIT_BUILDER_EGRESS" 'legacy builder egress imported' || return 1
  assert_eq 2 "$OPENFLARE_GIT_BUILDER_CPUS" 'legacy builder cpus imported' || return 1
  assert_eq 1g "$OPENFLARE_GIT_BUILDER_MEMORY" 'legacy builder memory imported' || return 1
  assert_eq 256 "$OPENFLARE_GIT_BUILDER_PIDS_LIMIT" 'legacy builder pids limit imported' || return 1
  assert_eq 900000 "$OPENFLARE_GIT_BUILDER_TIMEOUT_MS" 'legacy builder timeout imported' || return 1
  assert_eq 'ghcr.io/becoolme/openflare-git-runner@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' "$GIT_RUNNER_NETWORK_IMAGE" 'legacy network holder image imported' || return 1
  assert_eq '1.1.1.1,2606:4700:4700::1111' "$GIT_RUNNER_DNS_SERVERS" 'legacy network DNS servers imported' || return 1
  assert_eq '203.0.113.0/24,2001:db8:42::/48' "$GIT_RUNNER_DENY_CIDRS" 'legacy network deny CIDRs imported' || return 1
  assert_eq 1 "$OPENFLARE_ENABLE_UPDATER" 'legacy update compose profile imported' || return 1
  assert_eq 1 "$INSTALLER_LEGACY_MIGRATION_ACTIVE" 'legacy migration marked active' || return 1
  if ! cmp -s "$legacy_before" "$legacy_env"; then
    test_fail 'legacy env was rewritten during migration'
    return 1
  fi

  validate_input_configuration
  prepare_config_layout
  write_env_configuration
  validate_existing_env_keys_or_die
  assert_file_line "$OPENFLARE_ENV_FILE" "PLANE_ADMIN_TOKEN=$legacy_admin" || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" "PLANE_SIGNING_SECRET=$legacy_signing" || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" "POSTGRES_PASSWORD=$legacy_postgres" || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" "OPENFLARE_UPDATER_TOKEN=$legacy_updater" || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'OPENFLARE_IMAGE_TAG=v1.2.3' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'WORKERS_DOMAIN=workers.legacy.example' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'CONSOLE_HOST=console.legacy.example' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'OPENFLARE_API_HOST=api.legacy.example' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'PLANE_API_HOST=api.legacy.example' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'OF_TLS_EMAIL=admin@legacy.example' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'OPENFLARE_REGISTRY=registry.example.com:5000/openflare-mirror' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'OPENFLARE_UPDATER_URL=https://updater.internal:8790' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'COMPOSE_PROFILES=tls,update' || return 1
  legacy_migration_reset_state
  legacy_checkout_env_migration_hook 2>/dev/null
  cp "$OPENFLARE_ENV_FILE" "$TEST_TMP/legacy-migrated-env.before-repeat"
  write_env_configuration
  if ! cmp -s "$TEST_TMP/legacy-migrated-env.before-repeat" "$OPENFLARE_ENV_FILE"; then
    test_fail 'repeated migrated env write was not idempotent'
    return 1
  fi
  if ! cmp -s "$legacy_before" "$legacy_env"; then
    test_fail 'legacy env was rewritten while writing the external env'
    return 1
  fi
  legacy_migration_reset_state
}

test_legacy_checkout_env_migration_precedence() {
  test_begin 'legacy migration precedence is explicit input then external env then legacy env'
  set_valid_inputs
  use_isolated_install_paths legacy-migration-precedence
  reset_tracked_input_marks
  mkdir -p "$OPENFLARE_INSTALL_DIR" "$OPENFLARE_CONFIG_ROOT"

  cat >"$OPENFLARE_INSTALL_DIR/.env" <<'EOF'
OPENFLARE_IMAGE_TAG=v0.7.4
WORKERS_DOMAIN=legacy-workers.example
CONSOLE_HOST=console.legacy.example
OF_TLS_EMAIL=legacy@example.com
COMPOSE_PROFILES=update
EOF
  cat >"$OPENFLARE_ENV_FILE" <<'EOF'
OPENFLARE_IMAGE_TAG=v1.2.3
OPENFLARE_WORKER_BASE_DOMAIN=external-workers.example
WORKERS_DOMAIN=external-workers.example
OPENFLARE_ENABLE_UPDATER=0
COMPOSE_PROFILES=tls
EOF

  OPENFLARE_CONSOLE_HOST=console.explicit.example
  INPUT_EXPLICIT_OPENFLARE_CONSOLE_HOST=1
  OPENFLARE_ACME_EMAIL=explicit@example.com
  INPUT_EXPLICIT_OPENFLARE_ACME_EMAIL=1
  OPENFLARE_ENABLE_UPDATER=1
  legacy_checkout_env_migration_hook 2>/dev/null

  assert_eq v1.2.3 "$OPENFLARE_VERSION" 'external image tag wins over legacy tag' || return 1
  assert_eq external-workers.example "$OPENFLARE_WORKER_BASE_DOMAIN" 'external worker domain wins over legacy value' || return 1
  assert_eq console.explicit.example "$OPENFLARE_CONSOLE_HOST" 'explicit console host wins over legacy value' || return 1
  assert_eq explicit@example.com "$OPENFLARE_ACME_EMAIL" 'explicit ACME email wins over legacy alias' || return 1
  assert_eq 0 "$OPENFLARE_ENABLE_UPDATER" 'external updater setting wins over legacy update profile' || return 1

  OPENFLARE_ENABLE_UPDATER=1
  INPUT_EXPLICIT_OPENFLARE_ENABLE_UPDATER=1
  legacy_migration_reset_state
  legacy_checkout_env_migration_hook 2>/dev/null
  assert_eq 1 "$OPENFLARE_ENABLE_UPDATER" 'explicit updater enable wins over external and legacy state' || return 1
  reset_tracked_input_marks
  legacy_migration_reset_state
}

run_mocked_legacy_configure_migration() {
  installation_foreign_stack_guard_or_die() { :; }
  preflight_platform_gate() {
    if [[ -n ${LEGACY_TEST_MUTATION_MARKER:-} ]]; then
      : >"$LEGACY_TEST_MUTATION_MARKER"
    fi
  }
  preflight_all() { :; }
  postgres_volume_recovery_guard_or_die() { :; }
  installer_updater_exclusion_check() { :; }
  detect_public_ipv4() { OPENFLARE_PUBLIC_IPV4=8.8.8.8; }
  cloudflare_validate_and_verify() { :; }
  cloudflare_zone_records_ssl_hook() { :; }
  ensure_exact_release_checkout() { :; }
  installer_main --non-interactive --dry-run --stage configure
}

test_legacy_checkout_env_migration_feeds_missing_inputs_before_prompt() {
  test_begin 'legacy migration runs before non-interactive input collection and validation'
  set_valid_inputs
  use_isolated_install_paths legacy-migration-flow
  reset_tracked_input_marks
  mkdir -p "$OPENFLARE_INSTALL_DIR"
  INSTALLER_STAGE=configure
  INSTALLER_DRY_RUN=1

  cat >"$OPENFLARE_INSTALL_DIR/.env" <<'EOF'
OPENFLARE_IMAGE_TAG=v1.2.3
WORKERS_DOMAIN=workers.legacy.example
CONSOLE_HOST=console.legacy.example
OF_TLS_EMAIL=admin@legacy.example
EOF
  unset OPENFLARE_VERSION OPENFLARE_WORKER_BASE_DOMAIN OPENFLARE_CONSOLE_HOST OPENFLARE_ACME_EMAIL

  local out="$TEST_TMP/legacy-flow.out"
  local err="$TEST_TMP/legacy-flow.err"
  if ! ( run_mocked_legacy_configure_migration ) >"$out" 2>"$err"; then
    test_fail "mocked configure migration failed: $(cat "$err")"
    return 1
  fi
  if grep -Fq 'missing required input' "$err"; then
    test_fail 'migrated legacy inputs were not visible before input collection'
    return 1
  fi
  if grep -Fq 'legacy checkout .env migration and compose-validated reconcile' "$err"; then
    test_fail 'legacy migration is still reported as an integration gap'
    return 1
  fi
  legacy_migration_reset_state
}

test_legacy_checkout_env_migration_secret_conflict_fail_closed() {
  test_begin 'legacy secret conflicts fail before either env file is mutated'
  set_valid_inputs
  use_isolated_install_paths legacy-migration-conflict
  reset_tracked_input_marks
  mkdir -p "$OPENFLARE_INSTALL_DIR" "$OPENFLARE_CONFIG_ROOT"

  local legacy_admin external_admin
  legacy_admin=$(random_hex 32)
  external_admin=$(random_hex 32)
  printf 'PLANE_ADMIN_TOKEN=%s\n' "$legacy_admin" >"$OPENFLARE_INSTALL_DIR/.env"
  printf 'PLANE_ADMIN_TOKEN=%s\n' "$external_admin" >"$OPENFLARE_ENV_FILE"
  cp "$OPENFLARE_INSTALL_DIR/.env" "$TEST_TMP/legacy-conflict.before"
  cp "$OPENFLARE_ENV_FILE" "$TEST_TMP/external-conflict.before"

  expect_failure_with 'differ for secret PLANE_ADMIN_TOKEN' legacy_checkout_env_migration_hook || return 1
  if ! cmp -s "$TEST_TMP/legacy-conflict.before" "$OPENFLARE_INSTALL_DIR/.env"; then
    test_fail 'conflicting migration rewrote the legacy env'
    return 1
  fi
  if ! cmp -s "$TEST_TMP/external-conflict.before" "$OPENFLARE_ENV_FILE"; then
    test_fail 'conflicting migration rewrote the external env'
    return 1
  fi

  printf 'PLANE_ADMIN_TOKEN=%s\n' "$legacy_admin" >"$OPENFLARE_ENV_FILE"
  legacy_checkout_env_migration_hook 2>/dev/null
  collect_or_generate_secrets
  assert_eq "$legacy_admin" "$SECRET_PLANE_ADMIN_TOKEN" 'matching external and legacy secret preserved' || return 1
  legacy_migration_reset_state
}

test_legacy_checkout_env_migration_rejects_unknown_ambiguous_and_invalid_state() {
  test_begin 'legacy migration rejects unknown overrides, ambiguous aliases, duplicates, and invalid secrets'
  set_valid_inputs
  use_isolated_install_paths legacy-migration-negative
  reset_tracked_input_marks
  mkdir -p "$OPENFLARE_INSTALL_DIR"

  cat >"$OPENFLARE_INSTALL_DIR/.env" <<'EOF'
PLANE_ADMIN_TOKEN=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
OF_BIND=0.0.0.0
EOF
  expect_failure_with 'unsupported active key OF_BIND' legacy_checkout_env_migration_hook || return 1
  [[ ! -e $OPENFLARE_ENV_FILE ]] || { test_fail 'unknown-key migration created the external env'; return 1; }

  cat >"$OPENFLARE_INSTALL_DIR/.env" <<'EOF'
COMPOSE_PROFILES=update,failover
EOF
  expect_failure_with 'unsupported profile failover' legacy_checkout_env_migration_hook || return 1

  cat >"$OPENFLARE_INSTALL_DIR/.env" <<'EOF'
COMPOSE_PROFILES=update,
EOF
  expect_failure_with 'empty profile' legacy_checkout_env_migration_hook || return 1

  cat >"$OPENFLARE_INSTALL_DIR/.env" <<'EOF'
COMPOSE_PROFILES=update
OPENFLARE_ENABLE_UPDATER=0
EOF
  legacy_checkout_env_migration_hook 2>/dev/null
  assert_eq 0 "$OPENFLARE_ENABLE_UPDATER" 'direct updater setting wins over compose-profile derivation' || return 1
  legacy_migration_reset_state
  OPENFLARE_ENABLE_UPDATER=0

  cat >"$OPENFLARE_INSTALL_DIR/.env" <<'EOF'
OPENFLARE_CONSOLE_HOST=console.one.example
CONSOLE_HOST=console.two.example
EOF
  expect_failure_with 'OPENFLARE_CONSOLE_HOST and CONSOLE_HOST disagree' legacy_checkout_env_migration_hook || return 1

  cat >"$OPENFLARE_INSTALL_DIR/.env" <<'EOF'
PLANE_ADMIN_TOKEN=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
PLANE_ADMIN_TOKEN=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
EOF
  expect_failure_with 'duplicate active PLANE_ADMIN_TOKEN entries' legacy_checkout_env_migration_hook || return 1

  cat >"$OPENFLARE_INSTALL_DIR/.env" <<'EOF'
PLANE_ADMIN_TOKEN=short
EOF
  expect_failure_with 'E_SECRET' legacy_checkout_env_migration_hook || return 1

  cat >"$OPENFLARE_INSTALL_DIR/.env" <<'EOF'
NOT_A_DOTENV_ASSIGNMENT
EOF
  expect_failure_with 'unsupported dotenv line' legacy_checkout_env_migration_hook || return 1

  printf 'PLANE_ADMIN_TOKEN=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n' \
    >"$TEST_TMP/legacy-symlink-target"
  rm -f "$OPENFLARE_INSTALL_DIR/.env"
  ln -s "$TEST_TMP/legacy-symlink-target" "$OPENFLARE_INSTALL_DIR/.env"
  expect_failure_with 'must not be a symlink' legacy_checkout_env_migration_hook || return 1

  rm -f "$OPENFLARE_INSTALL_DIR/.env"
  cat >"$OPENFLARE_INSTALL_DIR/.env" <<'EOF'
OF_BIND=0.0.0.0
EOF
  LEGACY_TEST_MUTATION_MARKER="$TEST_TMP/legacy-preflight-called"
  if ( run_mocked_legacy_configure_migration ) >"$TEST_TMP/legacy-negative-flow.out" \
      2>"$TEST_TMP/legacy-negative-flow.err"; then
    test_fail 'unsupported legacy override unexpectedly passed the mocked installer flow'
    return 1
  fi
  if ! grep -Fq 'unsupported active key OF_BIND' "$TEST_TMP/legacy-negative-flow.err"; then
    test_fail "mocked installer flow did not fail with the legacy override error: $(cat "$TEST_TMP/legacy-negative-flow.err")"
    return 1
  fi
  [[ ! -e $LEGACY_TEST_MUTATION_MARKER ]] || {
    test_fail 'unsupported legacy migration reached preflight/host mutation'
    return 1
  }
  unset LEGACY_TEST_MUTATION_MARKER
  legacy_migration_reset_state
}

test_env_and_secret_file_writing() {
  test_begin 'env and Cloudflare secret files are atomic, mode-correct, and idempotent'
  set_valid_inputs
  INSTALLER_DRY_RUN=0
  validate_input_configuration
  prepare_config_layout
  write_env_configuration

  [[ -f $OPENFLARE_ENV_FILE ]] || { test_fail 'env file was not written'; return 1; }
  assert_eq 640 "$(file_mode "$OPENFLARE_ENV_FILE")" 'env file mode' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'OPENFLARE_IMAGE_TAG=v1.2.3' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'WORKERS_DOMAIN=example.com' || return 1

  local zone_file="$OPENFLARE_CONFIG_ROOT/secrets/cloudflare_zone_api_token"
  local dns_file="$OPENFLARE_CONFIG_ROOT/secrets/cloudflare_dns_api_token"
  assert_eq 640 "$(file_mode "$zone_file")" 'zone token file mode' || return 1
  assert_eq 640 "$(file_mode "$dns_file")" 'DNS token file mode' || return 1
  assert_eq "$OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN" "$(cat "$zone_file")" 'zone token file content' || return 1
  assert_eq "$OPENFLARE_CLOUDFLARE_DNS_API_TOKEN" "$(cat "$dns_file")" 'DNS token file content' || return 1

  cp "$OPENFLARE_ENV_FILE" "$TEST_TMP/env-before-repeat"
  write_env_configuration
  if ! cmp -s "$TEST_TMP/env-before-repeat" "$OPENFLARE_ENV_FILE"; then
    test_fail 'repeated env write was not idempotent'
    return 1
  fi

  OPENFLARE_CLOUDFLARE_DNS_API_TOKEN=dns_token_abcdefghijklmnopqrstuvwxyz0
  expect_failure_with 'E_SECRET_ROTATION' write_cloudflare_secret_files || return 1
}

test_database_url_secret_file() {
  test_begin 'database_url secret file derives from the persisted POSTGRES_PASSWORD and is rotation-safe'
  set_valid_inputs
  # Isolated config root: the rotation probe below leaves a tampered file on
  # disk, which must not leak into later tests sharing the default paths.
  use_isolated_install_paths database-url
  INSTALLER_DRY_RUN=0
  validate_input_configuration
  prepare_config_layout
  write_env_configuration

  local db_file="$OPENFLARE_CONFIG_ROOT/secrets/database_url"
  [[ -f $db_file ]] || { test_fail 'database_url secret file was not written'; return 1; }
  assert_eq 640 "$(file_mode "$db_file")" 'database_url file mode' || return 1

  local env_password
  env_password=$(grep -E '^POSTGRES_PASSWORD=' "$OPENFLARE_ENV_FILE" | head -1 | cut -d= -f2-)
  [[ -n $env_password ]] || { test_fail 'POSTGRES_PASSWORD missing from env file'; return 1; }
  local expected="postgresql://of:$env_password@postgres:5432/of_plane"
  assert_eq "$expected" "$(cat "$db_file")" 'database_url derives from the persisted POSTGRES_PASSWORD' || return 1

  # Repeat write: byte-identical — the password is re-read from the persisted
  # env file rather than regenerated, so reconfigure never rotates it.
  cp "$db_file" "$TEST_TMP/database-url-before-repeat"
  write_env_configuration
  cmp -s "$TEST_TMP/database-url-before-repeat" "$db_file" || {
    test_fail 'repeated database_url write was not idempotent'; return 1; }
  assert_eq "$env_password" "$(grep -E '^POSTGRES_PASSWORD=' "$OPENFLARE_ENV_FILE" | head -1 | cut -d= -f2-)" \
    'POSTGRES_PASSWORD stable across reconfigure' || return 1

  # Re-collecting secrets from the persisted env file reproduces the same
  # content: the derivation source is the persisted password, not run state.
  SECRET_POSTGRES_PASSWORD=''
  collect_or_generate_secrets
  assert_eq "$expected" "$(database_url_secret_content)" 'database_url re-derives from the persisted password' || return 1

  # A hand-edited/rotated file fails closed instead of being overwritten.
  printf '%s' 'postgresql://of:tampered-password@postgres:5432/of_plane' >"$db_file"
  expect_failure_with 'E_SECRET_ROTATION' write_database_url_secret_file || return 1
  set_valid_inputs
}

test_postgres_password_secret_file() {
  test_begin 'postgres_password secret file derives from persisted POSTGRES_PASSWORD and is rotation-safe'
  set_valid_inputs
  use_isolated_install_paths postgres-password
  INSTALLER_DRY_RUN=0
  validate_input_configuration
  prepare_config_layout
  write_env_configuration

  local password_file="$OPENFLARE_CONFIG_ROOT/secrets/postgres_password"
  [[ -f $password_file ]] || { test_fail 'postgres_password secret file was not written'; return 1; }
  assert_eq 640 "$(file_mode "$password_file")" 'postgres_password file mode' || return 1

  local env_password
  env_password=$(grep -E '^POSTGRES_PASSWORD=' "$OPENFLARE_ENV_FILE" | head -1 | cut -d= -f2-)
  [[ -n $env_password ]] || { test_fail 'POSTGRES_PASSWORD missing from env file'; return 1; }
  assert_eq "$env_password" "$(cat "$password_file")" 'postgres_password derives from the persisted POSTGRES_PASSWORD' || return 1

  cp "$password_file" "$TEST_TMP/postgres-password-before-repeat"
  write_env_configuration
  cmp -s "$TEST_TMP/postgres-password-before-repeat" "$password_file" || {
    test_fail 'repeated postgres_password write was not idempotent'; return 1; }

  SECRET_POSTGRES_PASSWORD=''
  collect_or_generate_secrets
  assert_eq "$env_password" "$(postgres_password_secret_content)" 'postgres_password re-derives from the persisted password' || return 1

  printf '%s' 'tampered-password' >"$password_file"
  expect_failure_with 'E_SECRET_ROTATION' write_postgres_password_secret_file || return 1
  set_valid_inputs
}

test_gitdeploy_env_and_secret_files() {
  test_begin 'gitdeploy env mapping and external secret files are file-backed and rotation-safe'
  set_valid_inputs
  INSTALLER_DRY_RUN=0
  OPENFLARE_ENABLE_GIT_DEPLOY=1
  OPENFLARE_GITHUB_APP_ID=123456
  OPENFLARE_GIT_RUNNER_ID=runner:colo-1
  OPENFLARE_GIT_RUNNER_COMMIT_STATUS=false
  mkdir -p "$TEST_TMP/gitdeploy-secrets"
  printf '%s\n' 'fixture-github-app-private-key' >"$TEST_TMP/gitdeploy-secrets/app.pem"
  printf '%s\n' 'fixture-github-webhook-secret-0123456789' >"$TEST_TMP/gitdeploy-secrets/webhook-secret"
  OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH="$TEST_TMP/gitdeploy-secrets/app.pem"
  OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH="$TEST_TMP/gitdeploy-secrets/webhook-secret"

  validate_input_configuration
  prepare_config_layout
  write_env_configuration

  assert_file_line "$OPENFLARE_ENV_FILE" 'COMPOSE_PROFILES=tls,gitdeploy' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'OPENFLARE_GITHUB_WEBHOOK_HOST=hooks.example.com' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'OPENFLARE_GITHUB_APP_ID=123456' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" "OPENFLARE_GITHUB_APP_PRIVATE_KEY_SOURCE=$OPENFLARE_CONFIG_ROOT/secrets/github_app_private_key" || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" "OPENFLARE_GITHUB_WEBHOOK_SECRET_SOURCE=$OPENFLARE_CONFIG_ROOT/secrets/github_webhook_secret" || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'GITHUB_APP_PRIVATE_KEY_FILE=/run/secrets/github_app_private_key' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'GITHUB_WEBHOOK_SECRET_FILE=/run/secrets/github_webhook_secret' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" "OPENFLARE_GIT_RUNNER_TOKEN_SOURCE=$OPENFLARE_CONFIG_ROOT/secrets/git_runner_token" || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'PLANE_GIT_RUNNER_TOKEN_FILE=/run/secrets/git_runner_token' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'GIT_RUNNER_TOKEN_FILE=/run/secrets/git_runner_token' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'GIT_RUNNER_ID=runner:colo-1' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'GIT_RUNNER_COMMIT_STATUS=false' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'GIT_BUILDER_EGRESS=internal' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'GIT_BUILDER_MEMORY=512m' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'GIT_RUNNER_VERIFY_PROBE=public' || return 1
  if grep -Eq '^GIT_RUNNER_TOKEN=|^PLANE_GIT_RUNNER_TOKEN=' "$OPENFLARE_ENV_FILE"; then
    test_fail 'raw scoped runner token rendered into env file'
    return 1
  fi

  local key_copy="$OPENFLARE_CONFIG_ROOT/secrets/github_app_private_key"
  local webhook_copy="$OPENFLARE_CONFIG_ROOT/secrets/github_webhook_secret"
  assert_eq 640 "$(file_mode "$key_copy")" 'GitHub App key copy mode' || return 1
  assert_eq 640 "$(file_mode "$webhook_copy")" 'GitHub webhook secret copy mode' || return 1
  cmp -s "$OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH" "$key_copy" || {
    test_fail 'GitHub App key copy content differs'; return 1; }
  # As root the installer hands both plane-read copies to uid 1000 (#810):
  # a root-owned 0600 key is unreadable by the plane container. Non-root
  # runs cannot chown and keep their own uid, so assert only under root.
  if [[ $(id -u) == 0 ]]; then
    if stat -c %u "$key_copy" >/dev/null 2>&1; then
      assert_eq 1000 "$(stat -c %u "$key_copy")" 'GitHub App key copy owner under root' || return 1
      assert_eq 1000 "$(stat -c %u "$webhook_copy")" 'GitHub webhook secret copy owner under root' || return 1
    fi
  fi
  cmp -s "$OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH" "$webhook_copy" || {
    test_fail 'GitHub webhook secret copy content differs'; return 1; }

  # Input validation is not the only bounded use point: a file replaced after
  # validation but before publication is validated again and the copy itself
  # is byte-capped, so the managed target keeps the last good secret.
  cp "$OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH" "$TEST_TMP/gitdeploy-secrets/webhook-secret.valid"
  dd if=/dev/null of="$OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH" bs=1 count=1 seek=1048577 >/dev/null 2>&1
  expect_failure_with 'GitHub webhook secret input exceeds the 1 MiB installer limit' write_github_secret_files || return 1
  cmp -s "$TEST_TMP/gitdeploy-secrets/webhook-secret.valid" "$webhook_copy" || {
    test_fail 'oversized post-validation input replaced the managed webhook secret'; return 1; }
  mv "$TEST_TMP/gitdeploy-secrets/webhook-secret.valid" "$OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH"

  local runner_token_copy="$OPENFLARE_CONFIG_ROOT/secrets/git_runner_token"
  assert_eq 640 "$(file_mode "$runner_token_copy")" 'git runner token file mode' || return 1
  local runner_token_value
  runner_token_value=$(cat "$runner_token_copy")
  ((${#runner_token_value} >= 32)) || { test_fail 'generated git runner token is too short'; return 1; }

  cp "$OPENFLARE_ENV_FILE" "$TEST_TMP/gitdeploy-env-before-repeat"
  write_env_configuration
  cmp -s "$TEST_TMP/gitdeploy-env-before-repeat" "$OPENFLARE_ENV_FILE" || {
    test_fail 'repeated gitdeploy env write was not idempotent'; return 1; }

  OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH="$TEST_TMP/gitdeploy-secrets/app.pem"
  OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH="$TEST_TMP/gitdeploy-secrets/webhook-secret"
  INSTALLER_RECONFIGURE=1
  reconfigure_load_existing_nonsecrets
  assert_eq "$TEST_TMP/gitdeploy-secrets/app.pem" "$OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH" 'explicit GitHub App key input preserved' || return 1
  assert_eq "$TEST_TMP/gitdeploy-secrets/webhook-secret" "$OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH" 'explicit GitHub webhook secret input preserved' || return 1

  cat >>"$OPENFLARE_ENV_FILE" <<'EOF'
GIT_RUNNER_NETWORK_IMAGE=ghcr.io/becoolme/openflare-git-runner@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
GIT_RUNNER_DNS_SERVERS=1.1.1.1,2606:4700:4700::1111
GIT_RUNNER_DENY_CIDRS=203.0.113.0/24,2001:db8:42::/48
EOF
  OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH=''
  OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH=''
  GIT_RUNNER_NETWORK_IMAGE=''
  GIT_RUNNER_DNS_SERVERS=''
  GIT_RUNNER_DENY_CIDRS=''
  reconfigure_load_existing_nonsecrets
  assert_eq "$key_copy" "$OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH" 'reconfigure GitHub App key input' || return 1
  assert_eq "$webhook_copy" "$OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH" 'reconfigure GitHub webhook secret input' || return 1
  assert_eq runner:colo-1 "$OPENFLARE_GIT_RUNNER_ID" 'reconfigure preserves runner id' || return 1
  assert_eq false "$OPENFLARE_GIT_RUNNER_COMMIT_STATUS" 'reconfigure preserves commit status' || return 1
  assert_eq 'ghcr.io/becoolme/openflare-git-runner@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' "$GIT_RUNNER_NETWORK_IMAGE" 'reconfigure preserves network holder image' || return 1
  assert_eq '1.1.1.1,2606:4700:4700::1111' "$GIT_RUNNER_DNS_SERVERS" 'reconfigure preserves network DNS servers' || return 1
  assert_eq '203.0.113.0/24,2001:db8:42::/48' "$GIT_RUNNER_DENY_CIDRS" 'reconfigure preserves network deny CIDRs' || return 1
  validate_input_configuration
  local reconfigured_env
  reconfigured_env=$(render_env_content)
  assert_content_line "$reconfigured_env" "GIT_RUNNER_NETWORK_IMAGE='ghcr.io/becoolme/openflare-git-runner@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'" || return 1
  assert_content_line "$reconfigured_env" "GIT_RUNNER_DNS_SERVERS='1.1.1.1,2606:4700:4700::1111'" || return 1
  assert_content_line "$reconfigured_env" "GIT_RUNNER_DENY_CIDRS='203.0.113.0/24,2001:db8:42::/48'" || return 1
  GIT_RUNNER_DNS_SERVERS=$'1.1.1.1\nGIT_BUILDER_EGRESS=bridge'
  expect_failure_with 'GIT_RUNNER_DNS_SERVERS must not contain control characters' render_env_content || return 1
  GIT_RUNNER_DNS_SERVERS="1.1.1.1'8.8.8.8"
  expect_failure_with 'GIT_RUNNER_DNS_SERVERS must not contain a single quote' render_env_content || return 1
  GIT_RUNNER_DNS_SERVERS='1.1.1.1,2606:4700:4700::1111'
  write_github_secret_files
  cmp -s "$key_copy" "$TEST_TMP/gitdeploy-secrets/app.pem" || {
    test_fail 'reconfigure rewrote the managed GitHub App key bytes'; return 1; }
  cmp -s "$webhook_copy" "$TEST_TMP/gitdeploy-secrets/webhook-secret" || {
    test_fail 'reconfigure rewrote the managed GitHub webhook secret bytes'; return 1; }
  INSTALLER_RECONFIGURE=0
  OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH="$TEST_TMP/gitdeploy-secrets/app.pem"
  OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH="$TEST_TMP/gitdeploy-secrets/webhook-secret"

  printf '%s\n' 'rotated-webhook-secret' >"$TEST_TMP/gitdeploy-secrets/webhook-secret"
  expect_failure_with 'E_SECRET_ROTATION' write_github_secret_files || return 1
  set_valid_inputs
}

write_test_ca_pem() {
  local path=$1
  openssl req -x509 -newkey rsa:2048 -keyout /dev/null -out "$path" \
    -days 1 -nodes -subj '/CN=openflare-test-ca' >/dev/null 2>&1
}

test_acme_ca_pem_copy_pipeline() {
  test_begin 'custom ACME CA PEMs are pinned in staging, copied atomically, and rendered as container paths'
  set_valid_inputs
  use_isolated_install_paths acme-ca-copy
  reset_tracked_input_marks
  INSTALLER_DRY_RUN=0
  local pem_one="$TEST_TMP/operator-pebble-ca.pem"
  local pem_two="$TEST_TMP/operator-second-ca.pem"
  local pem_one_expected="$TEST_TMP/operator-pebble-ca.expected"
  write_test_ca_pem "$pem_one"
  write_test_ca_pem "$pem_two"
  cp "$pem_one" "$pem_one_expected"
  OPENFLARE_ACME_CA_CERTIFICATES="$pem_one,$pem_two"
  INPUT_EXPLICIT_OPENFLARE_ACME_CA_CERTIFICATES=1

  validate_input_configuration
  assert_eq '/acme-ca/ca-0.pem' "${INSTALLER_ACME_CA_CERTIFICATES[0]}" 'first container path' || return 1
  assert_eq '/acme-ca/ca-1.pem' "${INSTALLER_ACME_CA_CERTIFICATES[1]}" 'second container path' || return 1
  assert_eq "$INSTALLER_TMPDIR/acme-ca-staging/ca-0.pem" "${INSTALLER_ACME_CA_HOST_CERTIFICATES[0]}" 'first staged path' || return 1
  assert_eq 700 "$(file_mode "$INSTALLER_TMPDIR/acme-ca-staging")" 'staging directory mode' || return 1
  assert_eq 600 "$(file_mode "${INSTALLER_ACME_CA_HOST_CERTIFICATES[0]}")" 'staged PEM mode' || return 1

  installer_prepare_tls_ca_bundle_or_die
  local staged_cert_marker
  staged_cert_marker=$(sed -n '2p' "${INSTALLER_ACME_CA_HOST_CERTIFICATES[0]}")
  grep -Fqx "$staged_cert_marker" "$INSTALLER_ACME_TLS_CA_BUNDLE" || {
    test_fail 'ACME TLS bundle does not contain the exact staged CA PEM bytes'; return 1; }
  if grep -Fqx "$staged_cert_marker" "$INSTALLER_TLS_CA_BUNDLE"; then
    test_fail 'staged ACME CA leaked into the system-only TLS bundle used for public downloads'
    return 1
  fi
  assert_eq 600 "$(file_mode "$INSTALLER_TLS_CA_BUNDLE")" 'installer TLS bundle mode' || return 1
  assert_eq 600 "$(file_mode "$INSTALLER_ACME_TLS_CA_BUNDLE")" 'installer ACME TLS bundle mode' || return 1

  # The operator path is validation/input only. Mutating or deleting it after
  # validation must not change the bytes later published into the config root.
  printf 'mutated after validation\n' >"$pem_one"
  rm -f -- "$pem_two"
  installer_prepare_tls_ca_bundle_or_die
  grep -Fqx "$staged_cert_marker" "$INSTALLER_ACME_TLS_CA_BUNDLE" || {
    test_fail 'ACME TLS bundle changed after operator PEM mutation/deletion'; return 1; }
  prepare_config_layout
  write_env_configuration

  local copy_zero="$OPENFLARE_CONFIG_ROOT/acme-ca/ca-0.pem"
  local copy_one="$OPENFLARE_CONFIG_ROOT/acme-ca/ca-1.pem"
  [[ -f $copy_zero && -f $copy_one ]] || { test_fail 'PEM copies missing from config root'; return 1; }
  assert_eq 640 "$(file_mode "$copy_zero")" 'copied PEM mode' || return 1
  assert_eq 750 "$(file_mode "$OPENFLARE_CONFIG_ROOT/acme-ca")" 'acme-ca directory mode' || return 1
  cmp -s "$pem_one_expected" "$copy_zero" || { test_fail 'copied PEM content differs'; return 1; }
  assert_file_line "$OPENFLARE_ENV_FILE" 'OPENFLARE_ACME_CA_CERTIFICATES=/acme-ca/ca-0.pem,/acme-ca/ca-1.pem' || return 1
  if grep -Fq "$pem_one" "$OPENFLARE_ENV_FILE"; then
    test_fail 'operator host PEM path leaked into the generated env'
    return 1
  fi

  cp "$OPENFLARE_ENV_FILE" "$TEST_TMP/env-before-ca-repeat"
  write_env_configuration
  cmp -s "$TEST_TMP/env-before-ca-repeat" "$OPENFLARE_ENV_FILE" || {
    test_fail 'repeated CA copy/env write was not idempotent'; return 1; }

  printf 'stale\n' >"$OPENFLARE_CONFIG_ROOT/acme-ca/ca-7.pem"
  printf 'keep\n' >"$OPENFLARE_CONFIG_ROOT/acme-ca/operator-notes.pem"
  write_env_configuration
  [[ ! -e $OPENFLARE_CONFIG_ROOT/acme-ca/ca-7.pem ]] || {
    test_fail 'stale installer-managed PEM copy was not removed'; return 1; }
  [[ -f $OPENFLARE_CONFIG_ROOT/acme-ca/operator-notes.pem ]] || {
    test_fail 'unmanaged file in acme-ca directory was removed'; return 1; }
}

test_acme_ca_pem_managed_reference_reconfigure() {
  test_begin 'reconfigure reloads installer-managed CA container references without operator input'
  set_valid_inputs
  # Real (non-dry-run) env writes: keep them off the shared default config
  # root, which earlier cases in the same shard may leave in any state.
  use_isolated_install_paths acme-ca-reconfigure
  reset_tracked_input_marks
  INSTALLER_DRY_RUN=0
  local pem="$TEST_TMP/reconfigure-ca.pem"
  write_test_ca_pem "$pem"
  OPENFLARE_ACME_CA_CERTIFICATES="$pem"
  INPUT_EXPLICIT_OPENFLARE_ACME_CA_CERTIFICATES=1

  validate_input_configuration
  prepare_config_layout
  write_env_configuration
  local copy_zero="$OPENFLARE_CONFIG_ROOT/acme-ca/ca-0.pem"
  [[ -f $copy_zero ]] || { test_fail 'initial PEM copy missing'; return 1; }

  # Reconfigure without operator input: the env-file container paths are
  # managed references backed by the existing config-root copies.
  INPUT_EXPLICIT_OPENFLARE_ACME_CA_CERTIFICATES=0
  OPENFLARE_ACME_CA_CERTIFICATES=''
  INSTALLER_RECONFIGURE=1
  reconfigure_load_existing_nonsecrets
  assert_eq '/acme-ca/ca-0.pem' "$OPENFLARE_ACME_CA_CERTIFICATES" 'stored container path reloaded' || return 1
  validate_input_configuration
  assert_eq "$INSTALLER_TMPDIR/acme-ca-staging/ca-0.pem" "${INSTALLER_ACME_CA_HOST_CERTIFICATES[0]}" 'managed reference is pinned into staging' || return 1
  write_env_configuration
  cmp -s "$pem" "$copy_zero" || { test_fail 'managed reference copy content changed'; return 1; }
  assert_file_line "$OPENFLARE_ENV_FILE" 'OPENFLARE_ACME_CA_CERTIFICATES=/acme-ca/ca-0.pem' || return 1

  # A missing backing copy must fail closed with an operator-actionable error.
  rm -f -- "$copy_zero"
  OPENFLARE_ACME_CA_CERTIFICATES=''
  reconfigure_load_existing_nonsecrets
  expect_failure_with 'installer-copied ACME CA certificate is missing' validate_input_configuration || return 1
  INSTALLER_RECONFIGURE=0
}

test_acme_ca_pem_fail_closed() {
  test_begin 'missing, malformed, and key-bearing ACME CA PEMs fail closed'
  set_valid_inputs
  reset_tracked_input_marks
  INPUT_EXPLICIT_OPENFLARE_ACME_CA_CERTIFICATES=1

  OPENFLARE_ACME_CA_CERTIFICATES="$TEST_TMP/missing-ca.pem"
  expect_failure_with 'does not exist' validate_input_configuration || return 1

  printf 'not a pem at all\n' >"$TEST_TMP/garbage.pem"
  OPENFLARE_ACME_CA_CERTIFICATES="$TEST_TMP/garbage.pem"
  expect_failure_with 'no PEM certificate block' validate_input_configuration || return 1

  dd if=/dev/null of="$TEST_TMP/oversized-ca.pem" bs=1 count=1 seek=33554433 >/dev/null 2>&1
  OPENFLARE_ACME_CA_CERTIFICATES="$TEST_TMP/oversized-ca.pem"
  expect_failure_with 'OPENFLARE_ACME_CA_CERTIFICATES exceeds the 32 MiB installer limit' validate_input_configuration || return 1

  cat >"$TEST_TMP/corrupt.pem" <<'EOF'
-----BEGIN CERTIFICATE-----
!!!!invalid-base64!!!!
-----END CERTIFICATE-----
EOF
  OPENFLARE_ACME_CA_CERTIFICATES="$TEST_TMP/corrupt.pem"
  expect_failure_with 'not a parseable PEM certificate bundle' validate_input_configuration || return 1

  openssl req -x509 -newkey rsa:2048 -keyout "$TEST_TMP/ca-key.pem" -out /dev/null \
    -days 1 -nodes -subj '/CN=key-bearing' >/dev/null 2>&1
  write_test_ca_pem "$TEST_TMP/cert-only.pem"
  cat "$TEST_TMP/cert-only.pem" "$TEST_TMP/ca-key.pem" >"$TEST_TMP/cert-with-key.pem"
  OPENFLARE_ACME_CA_CERTIFICATES="$TEST_TMP/cert-with-key.pem"
  expect_failure_with 'private key material' validate_input_configuration || return 1

  ln -sf "$TEST_TMP/cert-only.pem" "$TEST_TMP/ca-link.pem"
  OPENFLARE_ACME_CA_CERTIFICATES="$TEST_TMP/ca-link.pem"
  expect_failure_with 'must not be a symlink' validate_input_configuration || return 1

  # Explicit input is always host-path input, even when it happens to look
  # like an installer-managed container path.
  OPENFLARE_ACME_CA_CERTIFICATES='/acme-ca/ca-0.pem'
  expect_failure_with 'does not exist: /acme-ca/ca-0.pem' validate_input_configuration || return 1
}

test_acme_ca_server_name_tls_rewrite() {
  test_begin 'private ACME CA probes use caServerName TLS rewrite and the installer CA bundle'
  set_valid_inputs

  installer_acme_ca_curl_target_or_die 'https://127.0.0.1:1443/dir' pebble
  assert_eq 'https://pebble:1443/dir' "$INSTALLER_ACME_CURL_URL" 'rewritten ACME probe URL' || return 1
  assert_eq 'pebble:1443:127.0.0.1:1443' "$INSTALLER_ACME_CURL_CONNECT_TO" 'ACME probe connect-to mapping' || return 1

  installer_acme_ca_curl_target_or_die 'https://ca.example.test/dir' ''
  assert_eq 'https://ca.example.test/dir' "$INSTALLER_ACME_CURL_URL" 'unrewritten ACME probe URL' || return 1
  assert_eq '' "$INSTALLER_ACME_CURL_CONNECT_TO" 'empty connect-to without server name' || return 1

  local curl_args_log="$TEST_TMP/acme-curl.args"
  (
    curl() {
      local rendered='' arg
      for arg in "$@"; do
        if [[ -z $rendered ]]; then
          rendered=$arg
        else
          rendered+=" $arg"
        fi
      done
      printf '%s\n' "$rendered" >"$curl_args_log"
      printf '200'
    }
    preflight_http_connectivity 'ACME CA' 'https://127.0.0.1:1443/dir' pebble acme
  )
  grep -Eq -- '--cacert .*/installer-acme-ca-bundle.pem' "$curl_args_log" || {
    test_fail 'ACME preflight probe did not use the ACME-augmented CA bundle'; return 1; }
  grep -Fq -- '--connect-to pebble:1443:127.0.0.1:1443' "$curl_args_log" || {
    test_fail 'ACME preflight probe did not use the caServerName connect-to mapping'; return 1; }
  grep -Fq -- 'https://pebble:1443/dir' "$curl_args_log" || {
    test_fail 'ACME preflight probe did not use caServerName as URL/SNI/verification host'; return 1; }

  # Scope separation: a non-ACME probe — even one aimed at the very same
  # private-CA host — must verify against the system-only bundle, so a staged
  # private CA can never extend trust to public-internet downloads.
  (
    curl() {
      local rendered='' arg
      for arg in "$@"; do
        if [[ -z $rendered ]]; then
          rendered=$arg
        else
          rendered+=" $arg"
        fi
      done
      printf '%s
' "$rendered" >"$curl_args_log"
      printf '200'
    }
    preflight_http_connectivity Docker 'https://download.docker.com/'
  )
  grep -Eq -- '--cacert .*/installer-ca-bundle.pem' "$curl_args_log" || {
    test_fail 'non-ACME preflight probe did not use the system-only CA bundle'; return 1; }
  if grep -Eq -- '--cacert .*/installer-acme-ca-bundle.pem' "$curl_args_log"; then
    test_fail 'non-ACME preflight probe trusted the ACME-augmented CA bundle'
    return 1
  fi
}

test_preflight_network_endpoint_trust_scopes() {
  test_begin 'network probes use the ACME-augmented bundle only for the ACME server'
  set_valid_inputs
  OPENFLARE_ACME_CA_SERVER='https://ca.example.test/directory'
  local curl_log="$TEST_TMP/preflight-endpoints.log"
  (
    curl() {
      local url='' cacert='' prev='' arg
      for arg in "$@"; do
        case $prev in
          --cacert) cacert=$arg ;;
        esac
        case $arg in
          http*) url=$arg ;;
        esac
        prev=$arg
      done
      printf '%s cacert=%s\n' "$url" "$cacert" >>"$curl_log"
      printf '200'
    }
    preflight_network_endpoints
  )
  local url
  for url in 'https://github.com/' 'https://ghcr.io/v2/' 'https://api.cloudflare.com/client/v4/'; do
    grep -Fqx "$url cacert=$INSTALLER_TMPDIR/installer-ca-bundle.pem" "$curl_log" || {
      test_fail "public endpoint probe did not use the system-only bundle: $url"; return 1; }
  done
  grep -Fqx "https://ca.example.test/directory cacert=$INSTALLER_TMPDIR/installer-acme-ca-bundle.pem" "$curl_log" || {
    test_fail 'ACME server probe did not use the ACME-augmented bundle'; return 1; }
  if grep -q 'installer-acme-ca-bundle' < <(grep -v '^https://ca.example.test' "$curl_log"); then
    test_fail 'a non-ACME probe trusted the ACME-augmented bundle'
    return 1
  fi
}

test_edge_certificate_structural_san_matching() {
  test_begin 'certificate SAN matching uses delimited exact names and one-label wildcards'
  EDGE_CERT_OUTPUT=$'issuer=CN=Test\nX509v3 Subject Alternative Name: \n    DNS:console.example.com.evil.test\nCertificate will not expire\n'
  if edge_certificate_covers_host console.example.com; then
    test_fail 'suffix SAN substring falsely matched exact host'
    return 1
  fi

  EDGE_CERT_OUTPUT=$'issuer=CN=Test\nX509v3 Subject Alternative Name: \n    DNS:other.test, DNS:console.example.com, DNS:console.example.com.evil.test\nCertificate will not expire\n'
  edge_certificate_covers_host console.example.com || {
    test_fail 'comma-delimited exact SAN did not match exact host'; return 1; }

  EDGE_CERT_OUTPUT=$'issuer=CN=Test\nX509v3 Subject Alternative Name: \n    DNS:*.example.com\nCertificate will not expire\n'
  edge_certificate_covers_host foo.example.com || {
    test_fail 'wildcard SAN did not match exactly one label'; return 1; }
  if edge_certificate_covers_host deep.foo.example.com; then
    test_fail 'wildcard SAN matched multiple labels'
    return 1
  fi
  if edge_certificate_covers_host example.com; then
    test_fail 'wildcard SAN matched the bare base domain'
    return 1
  fi
  if edge_certificate_covers_host foo.example.com.evil.test; then
    test_fail 'wildcard SAN matched a suffix lookalike domain'
    return 1
  fi

  local unknown='install-probe-unknown-abc123.example.com'
  EDGE_CERT_OUTPUT=$'issuer=CN=Test\nX509v3 Subject Alternative Name: \n    DNS:install-probe-unknown-abc123.example.com.evil.test\nCertificate will not expire\n'
  if edge_certificate_has_exact_dns_name "$unknown"; then
    test_fail 'exact SAN helper substring-matched a longer DNS field'
    return 1
  fi
  EDGE_CERT_OUTPUT=$'issuer=CN=Test\nX509v3 Subject Alternative Name: \n    DNS:*.example.com, DNS:install-probe-unknown-abc123.example.com\nCertificate will not expire\n'
  edge_certificate_has_exact_dns_name "$unknown" || {
    test_fail 'exact SAN helper did not match a complete DNS field'; return 1; }
}

test_acme_ca_renderer_rejects_non_managed_paths() {
  test_begin 'Traefik renderer refuses ACME CA paths outside the managed /acme-ca contract'
  set_valid_inputs
  validate_input_configuration
  INSTALLER_ACME_CA_CERTIFICATES=(/run/secrets/pebble-ca.pem)
  expect_failure_with 'installer-managed under /acme-ca/' prepare_traefik_template_values_or_die || return 1

  INSTALLER_ACME_CA_CERTIFICATES=(/acme-ca/ca-0.pem)
  prepare_traefik_template_values_or_die 2>/dev/null || {
    test_fail 'managed container path rejected by renderer input preparation'; return 1; }
}

test_preflight_ports_repeat_install_idempotency() {
  test_begin 'port preflight covers edge and fixed loopback ports, tcp/udp, overrides, and ownership'
  local out="$TEST_TMP/ports-repeat.out"
  local err="$TEST_TMP/ports-repeat.err"
  local port_log="$TEST_TMP/ports-checked.log"
  local all_project_ports='0.0.0.0:80->80/tcp, 0.0.0.0:443->443/tcp, 127.0.0.1:8787->8787/tcp, 127.0.0.1:8788->8788/tcp, 127.0.0.1:8080->8080/tcp, 127.0.0.1:15353->5353/tcp, 127.0.0.1:15353->5353/udp, 127.0.0.1:18080->8080/tcp, 127.0.0.1:15354->5353/tcp, 127.0.0.1:15354->5353/udp'

  # Same-project ownership tolerates a plain repeat install across the full
  # published set. The worker-dns container port is 5353 even though its host
  # port is 15353, and custom OF/WORKERS_DNS ports are honored.
  : >"$port_log"
  if ! (
    INSTALLER_RECONFIGURE=0
    OF_PORT=18080
    WORKERS_DNS_PORT=15354
    port_in_use() {
      printf '%s/%s\n' "$2" "$1" >>"$port_log"
      return 0
    }
    installer_controlled_docker() {
      if [[ ${1:-} == ps ]]; then
        printf '%s\n' "$all_project_ports"
      fi
    }
    preflight_ports
  ) >"$out" 2>"$err"; then
    test_fail "same-project port ownership failed preflight: $(cat "$err")"
    return 1
  fi
  for expected in tcp/80 tcp/443 tcp/8787 tcp/8788 tcp/18080 tcp/15354 udp/15354; do
    grep -Fqx "$expected" "$port_log" || {
      test_fail "preflight did not check $expected: $(cat "$port_log")"
      return 1
    }
  done

  # Foreign owner of the fixed plane loopback port fails with the service and
  # protocol in the error rather than waiting for compose up.
  if (
    INSTALLER_RECONFIGURE=0
    port_in_use() { [[ $1 == 8787 && $2 == tcp ]]; }
    installer_controlled_docker() { printf '\n'; }
    preflight_ports
  ) >"$out" 2>"$err"; then
    test_fail 'foreign plane port owner unexpectedly passed preflight'
    return 1
  fi
  grep -Fq 'tcp/8787 required by plane is already in use' "$err" || {
    test_fail "plane port conflict error is imprecise: $(cat "$err")"
    return 1
  }

  # UDP must be checked independently: tcp ownership/free state must not mask
  # a foreign datagram socket on worker-dns.
  if (
    INSTALLER_RECONFIGURE=0
    port_in_use() { [[ $1 == 15353 && $2 == udp ]]; }
    installer_controlled_docker() {
      if [[ ${1:-} == ps ]]; then
        printf '127.0.0.1:15353->5353/tcp\n'
      fi
    }
    preflight_ports
  ) >"$out" 2>"$err"; then
    test_fail 'foreign worker-dns udp owner unexpectedly passed preflight'
    return 1
  fi
  grep -Fq 'udp/15353 required by worker-dns is already in use' "$err" || {
    test_fail "worker-dns udp conflict error is imprecise: $(cat "$err")"
    return 1
  }

  # The project existing but not publishing the busy port means the owner is
  # foreign and remains fatal.
  if (
    INSTALLER_RECONFIGURE=0
    port_in_use() { return 0; }
    installer_controlled_docker() {
      if [[ ${1:-} == ps ]]; then
        printf '127.0.0.1:8787->8787/tcp\n'
      fi
    }
    preflight_ports
  ) >"$out" 2>"$err"; then
    test_fail 'port owned outside the compose project unexpectedly passed preflight'
    return 1
  fi
  grep -Fq 'E_PORT_BUSY' "$err" || {
    test_fail "unpublished project port did not fail with E_PORT_BUSY: $(cat "$err")"
    return 1
  }

  # Free ports pass regardless of Docker state.
  if ! (
    OF_PORT=8080
    WORKERS_DNS_PORT=15353
    port_in_use() { return 1; }
    preflight_ports
  ) >"$out" 2>"$err"; then
    test_fail "free ports failed preflight: $(cat "$err")"
    return 1
  fi
}


test_docker_engine_minimum_version() {
  test_begin 'Docker preflight enforces Engine v23+ before compose version checks'
  INSTALLER_TMPDIR="$TEST_TMP/docker-version-test"
  mkdir -p "$INSTALLER_TMPDIR"

  mock_docker_versioned() {
    installer_controlled_docker() {
      case ${1:-} in
        info)
          printf 'Server Version: %s\n' "$MOCK_ENGINE_FALLBACK"
          ;;
        version)
          printf '%s\n' "$MOCK_ENGINE_VERSION"
          ;;
        compose)
          printf 'Docker Compose version v2.24.0\n'
          ;;
      esac
    }
  }

  if ! (
    MOCK_ENGINE_VERSION=24.0.7
    MOCK_ENGINE_FALLBACK=24.0.7
    mock_docker_versioned
    verify_docker_installation
  ) 2>"$TEST_TMP/docker-version.err"; then
    test_fail "Engine v24 was rejected: $(cat "$TEST_TMP/docker-version.err")"
    return 1
  fi

  # If the formatted version query is empty, the daemon info output is a
  # deterministic fallback rather than a capability guess.
  if ! (
    MOCK_ENGINE_VERSION=''
    MOCK_ENGINE_FALLBACK=23.0.1
    mock_docker_versioned
    installer_controlled_docker() {
      case ${1:-} in
        info) printf 'Server Version: 23.0.1\n' ;;
        version) printf '\n' ;;
        compose) printf 'Docker Compose version v2.24.0\n' ;;
      esac
    }
    verify_docker_installation
  ) 2>"$TEST_TMP/docker-version-fallback.err"; then
    test_fail "Engine v23 fallback was rejected: $(cat "$TEST_TMP/docker-version-fallback.err")"
    return 1
  fi

  for bad_version in 20.10.24 garbage; do
    if (
      installer_controlled_docker() {
        case ${1:-} in
          info) printf 'Server Version: %s\n' "$bad_version" ;;
          version) printf '%s\n' "$bad_version" ;;
          compose) printf 'Docker Compose version v2.24.0\n' ;;
        esac
      }
      verify_docker_installation
    ) 2>"$TEST_TMP/docker-version-bad.err"; then
      test_fail "Docker Engine version unexpectedly accepted: $bad_version"
      return 1
    fi
    grep -Fq 'E_DOCKER_ENGINE' "$TEST_TMP/docker-version-bad.err" || {
      test_fail "bad Engine version $bad_version did not fail with E_DOCKER_ENGINE: $(cat "$TEST_TMP/docker-version-bad.err")"
      return 1
    }
  done
}

test_compose_controlled_environment() {
  test_begin 'controlled docker environment strips caller pollution and preserves deliberate secrets'
  set_valid_inputs
  local fakebin="$TEST_TMP/controlled-bin"
  local env_log="$TEST_TMP/controlled.env"
  local args_log="$TEST_TMP/controlled.args"
  mkdir -p "$fakebin"
  cat >"$fakebin/docker" <<EOF
#!/bin/sh
/usr/bin/env | sort >'$env_log'
printf '%s\n' "\$@" >'$args_log'
EOF
  chmod 755 "$fakebin/docker"

  (
    export PATH="$fakebin:$PATH"
    export HOME="$TEST_TMP/controlled-home"
    export DOCKER_HOST=tcp://evil.invalid:2375
    export DOCKER_CONTEXT=evil-context
    export COMPOSE_PROJECT_NAME=evil-project
    export OPENFLARE_REGISTRY=evil.invalid/registry
    export OPENFLARE_IMAGE_TAG=evil-tag
    export WORKERS_DOMAIN=evil.invalid
    export OF_TLS_EMAIL=evil@example.invalid
    export POSTGRES_PASSWORD=wrongsecret
    export PLANE_ADMIN_TOKEN=stale-caller-secret
    unset SECRET_PLANE_ADMIN_TOKEN
    SECRET_POSTGRES_PASSWORD=correctsecret
    compose_controlled_docker compose --env-file /tmp/generated.env config
  )

  grep -Fqx "HOME=$TEST_TMP/controlled-home" "$env_log" || {
    test_fail 'controlled docker child did not preserve HOME'; return 1; }
  grep -Eq "^PATH=.*controlled-bin" "$env_log" || {
    test_fail 'controlled docker child did not preserve PATH'; return 1; }
  grep -Fqx 'POSTGRES_PASSWORD=correctsecret' "$env_log" || {
    test_fail 'deliberate compose secret missing or polluted in controlled docker child'; return 1; }
  if grep -Eq '^(DOCKER_HOST|DOCKER_CONTEXT|COMPOSE_PROJECT_NAME|OPENFLARE_REGISTRY|OPENFLARE_IMAGE_TAG|WORKERS_DOMAIN|OF_TLS_EMAIL|PLANE_ADMIN_TOKEN|SECRET_POSTGRES_PASSWORD)=' "$env_log"; then
    test_fail 'caller-controlled docker/compose interpolation variable leaked into controlled docker child'
    return 1
  fi
  assert_eq compose "$(sed -n '1p' "$args_log")" 'controlled docker subcommand' || return 1
  assert_eq --env-file "$(sed -n '2p' "$args_log")" 'controlled compose env-file flag' || return 1
  assert_eq config "$(sed -n '4p' "$args_log")" 'controlled compose action' || return 1
}

test_compose_up_bounded_wait() {
  test_begin 'compose startup uses bounded wait timeout'
  set_valid_inputs
  INSTALLER_DRY_RUN=0
  local wait_log="$TEST_TMP/compose-up.args"
  (
    compose_controlled_docker() {
      local rendered='' arg
      for arg in "$@"; do
        if [[ -z $rendered ]]; then
          rendered=$arg
        else
          rendered+=" $arg"
        fi
      done
      printf '%s\n' "$rendered" >>"$wait_log"
      for arg in "$@"; do
        if [[ $arg == --services ]]; then
          printf 'plane\n'
        fi
      done
      return 0
    }
    compose_container_for_service() { printf 'ctr-%s\n' "$1"; }
    installer_controlled_docker() {
      case ${3:-} in
        '{{.State.Status}}') printf 'running\n' ;;
        '{{if .State.Health}}{{.State.Health.Status}}{{end}}') printf 'healthy\n' ;;
        '{{.State.ExitCode}}') printf '0\n' ;;
      esac
    }
    compose_up_or_die
  ) || {
    test_fail 'compose_up_or_die failed with mocked healthy stack'
    return 1
  }
  # The up itself must not delegate waiting to compose --wait: one-shot init
  # tasks exit 0 and their already-exited state can fail --wait depending on
  # the exact compose version. The explicit state machine owns readiness.
  grep -Eq '^compose .* up -d$' "$wait_log" || {
    test_fail "compose up command missing or malformed: $(cat "$wait_log")"
    return 1
  }
  if grep -q -- '--wait' "$wait_log"; then
    test_fail "compose up must not use --wait: $(cat "$wait_log")"
    return 1
  fi
  # Readiness enumeration must happen through the project services list, and
  # the default timeout stays bounded.
  grep -q -- 'config --services' "$wait_log" || {
    test_fail "wait state machine did not enumerate services: $(cat "$wait_log")"
    return 1
  }
  [[ ${COMPOSE_WAIT_TIMEOUT_SECONDS:-300} -le 600 ]] || {
    test_fail "compose wait timeout is unbounded or excessive: ${COMPOSE_WAIT_TIMEOUT_SECONDS:-300}"
    return 1
  }
}

test_integration_gap_fails_closed() {
  test_begin 'integration gaps fail closed outside dry-run'
  INSTALLER_DRY_RUN=0
  INTEGRATION_GAPS=()
  expect_failure_with 'E_INTEGRATION_GAP' integration_gap 'test feature' 'M3' || return 1

  INSTALLER_DRY_RUN=1
  INTEGRATION_GAPS=()
  integration_gap 'test feature' 'M3' >/dev/null 2>&1
  assert_eq 1 "${#INTEGRATION_GAPS[@]}" 'dry-run integration gap recording' || return 1
  expect_failure_with 'dry-run plan is incomplete' integration_gaps_fail || return 1
  INTEGRATION_GAPS=()

  # The runner/build service contract is wired; requesting gitdeploy must no
  # longer be rejected as the old M6 missing-service integration gap.
  INSTALLER_DRY_RUN=0
  OPENFLARE_ENABLE_GIT_DEPLOY=1
  assert_requested_feature_hooks
  OPENFLARE_ENABLE_GIT_DEPLOY=0
}

run_mocked_full_dry_run() {
  installation_foreign_stack_guard_or_die() { :; }
  preflight_platform_gate() { :; }
  preflight_all() { :; }
  postgres_volume_recovery_guard_or_die() { :; }
  installer_updater_exclusion_check() { :; }
  detect_public_ipv4() { OPENFLARE_PUBLIC_IPV4=8.8.8.8; }
  cloudflare_validate_and_verify() { :; }
  cloudflare_zone_records_ssl_hook() { :; }
  cloudflare_apply_wildcard_plan_or_die() { :; }
  dns_validation_hook() { :; }
  ensure_exact_release_checkout() { :; }
  compose_verify_runnability_or_die() { :; }
  compose_start_install_or_die() { :; }
  installer_main --non-interactive --dry-run
}

test_full_dry_run_enumerates_integration_gaps() {
  test_begin 'full dry-run enumerates integration gaps instead of pretending success'
  set_valid_inputs
  use_isolated_install_paths full-dry-run
  INSTALLER_STAGE=install
  INSTALLER_DRY_RUN=1
  OPENFLARE_INSTALLER_RELEASE_TAG=dev
  INTEGRATION_GAPS=()
  mkdir -p "$OPENFLARE_INSTALL_DIR/deploy/docker/all-in-one/traefik"
  cp "$INSTALLER_ROOT/../deploy/docker/all-in-one/traefik/traefik.template.yml" \
    "$OPENFLARE_INSTALL_DIR/deploy/docker/all-in-one/traefik/traefik.template.yml"
  cp "$INSTALLER_ROOT/../deploy/docker/all-in-one/traefik/edge-routes.template.yml" \
    "$OPENFLARE_INSTALL_DIR/deploy/docker/all-in-one/traefik/edge-routes.template.yml"

  local out="$TEST_TMP/full-dry-run.out"
  local err="$TEST_TMP/full-dry-run.err"
  if ( run_mocked_full_dry_run ) >"$out" 2>"$err"; then
    test_fail 'full dry-run unexpectedly succeeded'
    return 1
  fi
  for expected in \
    'dry-run plan is incomplete' \
    'M5: installer/compose/image release-version alignment'; do
    if ! grep -Fq -- "$expected" "$err"; then
      test_fail "missing dry-run integration gap: $expected"
      return 1
    fi
  done
  for unexpected in \
    'M3: Traefik static/dynamic configuration rendering' \
    'M4: Cloudflare zone state, permission, record, CAA, Universal SSL, and SSL-mode validation' \
    'M3: file-provider Traefik templates'; do
    if grep -Fq -- "$unexpected" "$err"; then
      test_fail "removed integration gap is still emitted: $unexpected"
      return 1
    fi
  done

  # The dry-run promise is no host changes: the full rehearsal must not
  # leave even an empty config root (or a lock inside it) behind.
  [[ ! -e $OPENFLARE_CONFIG_ROOT ]] || {
    test_fail "full dry-run mutated the host: $OPENFLARE_CONFIG_ROOT exists"
    return 1
  }
}


render_fixture_case() {
  local case_name=$1
  local outdir=$2
  (
    set_valid_inputs
    INSTALLER_DRY_RUN=0
    INSTALLER_TMPDIR="$outdir/tmp"
    mkdir -p "$INSTALLER_TMPDIR"
    OPENFLARE_INSTALL_DIR=$(cd "$INSTALLER_ROOT/.." && pwd -P)
    OPENFLARE_TRAEFIK_STATIC_CONFIG="$outdir/traefik.yml"
    OPENFLARE_TRAEFIK_DYNAMIC_DIR="$outdir/dynamic"
    mkdir -p "$OPENFLARE_TRAEFIK_DYNAMIC_DIR"

    case $case_name in
      proxiedWithApi)
        INSTALLER_TRAEFIK_TRUSTED_IPS=(
          173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22
          141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20
          197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13
          104.24.0.0/14 172.64.0.0/13 131.0.72.0/22 2400:cb00::/32
          2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32
          2a06:98c0::/29 2c0f:f248::/32
        )
        ;;
      dnsOnlyNoApiIndependentWorkerZone)
        OPENFLARE_API_HOST=''
        OPENFLARE_WORKER_BASE_DOMAIN=exampleapps.com
        ;;
      gitDeployWebhook)
        OPENFLARE_ENABLE_GIT_DEPLOY=1
        OPENFLARE_GITHUB_WEBHOOK_HOST=ghooks.example.com
        ;;
      pebbleTestCa)
        OPENFLARE_ACME_CA_SERVER=https://pebble:14000/dir
        INSTALLER_ACME_CA_CERTIFICATES=(/acme-ca/ca-0.pem)
        OPENFLARE_ACME_CA_SERVER_NAME=pebble
        TRAEFIK_LOG_LEVEL=DEBUG
        OPENFLARE_ENABLE_BUILDS=1
        PLANE_BUILD_REGISTRY_HOST=registry.example.com
        ;;
      buildsRegistry)
        OPENFLARE_ENABLE_BUILDS=1
        PLANE_BUILD_REGISTRY_HOST=registry.example.com
        ;;
      *)
        return 2
        ;;
    esac
    render_traefik_configuration
  )
}

test_traefik_renderer_fixture_parity() {
  test_begin 'pure-Bash Traefik renderer matches Node fixture output byte-for-byte'
  if ! command_exists node; then
    test_fail 'node is required for fixture parity tests'
    return 1
  fi
  local node_out="$TEST_TMP/node-rendered"
  local bash_out="$TEST_TMP/bash-rendered"
  mkdir -p "$node_out" "$bash_out"
  if ! node "$INSTALLER_ROOT/../deploy/docker/all-in-one/traefik/validate-templates.mjs" --emit "$node_out" >"$TEST_TMP/node-render.out" 2>"$TEST_TMP/node-render.err"; then
    test_fail 'Node fixture renderer failed'
    return 1
  fi

  local case_name file_pair expected actual
  for case_name in proxiedWithApi dnsOnlyNoApiIndependentWorkerZone gitDeployWebhook pebbleTestCa buildsRegistry; do
    mkdir -p "$bash_out/$case_name"
    if ! render_fixture_case "$case_name" "$bash_out/$case_name" 2>"$TEST_TMP/render-$case_name.err"; then
      test_fail "Bash renderer failed for $case_name: $(cat "$TEST_TMP/render-$case_name.err")"
      return 1
    fi
    local relative_output
    for relative_output in traefik.yml edge-routes.yml github-webhook.yml build-registry.yml; do
      case $relative_output in
        traefik.yml)
          actual="$bash_out/$case_name/traefik.yml"
          ;;
        edge-routes.yml|github-webhook.yml|build-registry.yml)
          actual="$bash_out/$case_name/dynamic/$relative_output"
          ;;
      esac
      expected="$node_out/$case_name/$relative_output"
      if [[ ! -e $expected ]]; then
        if [[ -e $actual ]]; then
          test_fail "unexpected rendered output exists for $case_name/$relative_output"
          return 1
        fi
        continue
      fi
      if ! cmp -s "$expected" "$actual"; then
        test_fail "rendered output differs for $case_name/$relative_output"
        diff -u "$expected" "$actual" >&2 || true
        return 1
      fi
    done
  done
}

test_github_webhook_route_rendering_and_disable_cleanup() {
  test_begin 'GitHub webhook route is exact-host exact-path POST-only and removed when disabled'
  set_valid_inputs
  INSTALLER_DRY_RUN=0
  INSTALLER_TMPDIR="$TEST_TMP/github-webhook-render-tmp"
  mkdir -p "$INSTALLER_TMPDIR"
  use_isolated_install_paths github-webhook-render
  OPENFLARE_INSTALL_DIR=$(cd "$INSTALLER_ROOT/.." && pwd -P)
  mkdir -p "$OPENFLARE_CONFIG_ROOT/config" "$OPENFLARE_TRAEFIK_DYNAMIC_DIR"
  OPENFLARE_ENABLE_GIT_DEPLOY=1
  OPENFLARE_GITHUB_WEBHOOK_HOST=ghooks.example.com

  render_traefik_configuration
  local route_file="$OPENFLARE_TRAEFIK_DYNAMIC_DIR/github-webhook.yml"
  local edge_file="$OPENFLARE_TRAEFIK_DYNAMIC_DIR/edge-routes.yml"
  [[ -f $route_file ]] || { test_fail 'enabled webhook route was not rendered'; return 1; }
  grep -Fq 'Host(`ghooks.example.com`) && Path(`/api/integrations/github/webhook`) && Method(`POST`)' "$route_file" || {
    test_fail 'webhook route is not exact-host/exact-path/POST-only'; return 1; }
  grep -Fq 'Host(`ghooks.example.com`) && PathRegexp(`^/api/integrations/gitlab/webhook/gc[a-z0-9]{24}$`) && Method(`POST`)' "$route_file" || {
    test_fail 'gitlab webhook route is not exact-host/connection-path/POST-only'; return 1; }
  grep -Fq 'Host(`ghooks.example.com`) && PathRegexp(`^/api/integrations/gitea/webhook/gc[a-z0-9]{24}$`) && Method(`POST`)' "$route_file" || {
    test_fail 'gitea webhook route is not exact-host/connection-path/POST-only'; return 1; }
  grep -Fq '/api/v1' "$route_file" && {
    test_fail 'webhook route exposes the management API path'; return 1; }
  grep -Fq 'PathPrefix(' "$route_file" && {
    test_fail 'webhook route uses a prefix match'; return 1; }
  grep -Fq '&& !Host(`ghooks.example.com`)' "$edge_file" || {
    test_fail 'tenant wildcard does not exclude the exact hooks host'; return 1; }

  OPENFLARE_ENABLE_GIT_DEPLOY=0
  render_traefik_configuration
  [[ ! -e $route_file ]] || { test_fail 'disabled webhook route was not removed'; return 1; }
  set_valid_inputs
}

test_github_webhook_validation_failure_does_not_partially_publish_traefik() {
  test_begin 'invalid webhook renders fail before static or dynamic Traefik config is published'
  set_valid_inputs
  INSTALLER_DRY_RUN=0
  INSTALLER_TMPDIR="$TEST_TMP/github-webhook-atomicity-tmp"
  mkdir -p "$INSTALLER_TMPDIR"
  use_isolated_install_paths github-webhook-atomicity
  mkdir -p "$OPENFLARE_CONFIG_ROOT/config" "$OPENFLARE_TRAEFIK_DYNAMIC_DIR"

  local release="$TEST_TMP/github-webhook-atomicity-release"
  local template_dir="$release/deploy/docker/all-in-one/traefik"
  mkdir -p "$template_dir"
  cp "$INSTALLER_ROOT/../deploy/docker/all-in-one/traefik/traefik.template.yml" "$template_dir/traefik.template.yml"
  cp "$INSTALLER_ROOT/../deploy/docker/all-in-one/traefik/edge-routes.template.yml" "$template_dir/edge-routes.template.yml"
  printf 'broken webhook render\n' >"$template_dir/github-webhook.template.yml"
  OPENFLARE_INSTALL_DIR=$release
  OPENFLARE_ENABLE_GIT_DEPLOY=1
  OPENFLARE_GITHUB_WEBHOOK_HOST=ghooks.example.com

  printf 'previous static config\n' >"$OPENFLARE_TRAEFIK_STATIC_CONFIG"
  printf 'previous dynamic config\n' >"$OPENFLARE_TRAEFIK_DYNAMIC_DIR/edge-routes.yml"
  printf 'previous webhook config\n' >"$OPENFLARE_TRAEFIK_DYNAMIC_DIR/github-webhook.yml"

  expect_failure_with 'exact POST webhook path' render_traefik_configuration || return 1
  assert_eq 'previous static config' "$(cat "$OPENFLARE_TRAEFIK_STATIC_CONFIG")" 'static config remains unpublished after webhook validation failure' || return 1
  assert_eq 'previous dynamic config' "$(cat "$OPENFLARE_TRAEFIK_DYNAMIC_DIR/edge-routes.yml")" 'dynamic config remains unpublished after webhook validation failure' || return 1
  assert_eq 'previous webhook config' "$(cat "$OPENFLARE_TRAEFIK_DYNAMIC_DIR/github-webhook.yml")" 'webhook config remains unchanged after webhook validation failure' || return 1

  # The missing-template failure mode from the reliability report has the
  # same ordering contract: nothing in the three-file set may be published.
  rm -f -- "$template_dir/github-webhook.template.yml"
  printf 'second previous static config\n' >"$OPENFLARE_TRAEFIK_STATIC_CONFIG"
  printf 'second previous dynamic config\n' >"$OPENFLARE_TRAEFIK_DYNAMIC_DIR/edge-routes.yml"
  printf 'second previous webhook config\n' >"$OPENFLARE_TRAEFIK_DYNAMIC_DIR/github-webhook.yml"
  expect_failure_with 'github-webhook.template.yml' render_traefik_configuration || return 1
  assert_eq 'second previous static config' "$(cat "$OPENFLARE_TRAEFIK_STATIC_CONFIG")" 'static config remains unpublished when the webhook template is missing' || return 1
  assert_eq 'second previous dynamic config' "$(cat "$OPENFLARE_TRAEFIK_DYNAMIC_DIR/edge-routes.yml")" 'dynamic config remains unpublished when the webhook template is missing' || return 1
  assert_eq 'second previous webhook config' "$(cat "$OPENFLARE_TRAEFIK_DYNAMIC_DIR/github-webhook.yml")" 'webhook config remains unchanged when the webhook template is missing' || return 1
  set_valid_inputs
}

test_template_renderer_escaping_and_fail_closed() {
  test_begin 'template renderer escapes scalars and fails closed on malformed input'
  local dir="$TEST_TMP/template-engine"
  local template="$dir/input.yml"
  local output="$dir/output.yml"
  mkdir -p "$dir"
  cat >"$template" <<'EOF'
scalar: '{{OPENFLARE_API_HOST}}'
# @template:if OPENFLARE_ACME_CA_SERVER_NAME
server_name: '{{OPENFLARE_ACME_CA_SERVER_NAME}}'
# @template:endif OPENFLARE_ACME_CA_SERVER_NAME
# @template:each OPENFLARE_ACME_CA_CERTIFICATES
cert: '{{.}}'
# @template:endeach OPENFLARE_ACME_CA_CERTIFICATES
EOF

  template_reset_values
  template_set_scalar OPENFLARE_API_HOST "api'quote"
  template_set_scalar OPENFLARE_ACME_CA_SERVER_NAME pebble
  template_set_array OPENFLARE_ACME_CA_CERTIFICATES /run/secrets/a.pem /run/secrets/b.pem
  template_render_file_or_die "$template" "$output"
  assert_file_line "$output" "scalar: 'api''quote'" || return 1
  assert_file_line "$output" "server_name: 'pebble'" || return 1
  assert_file_line "$output" "cert: '/run/secrets/a.pem'" || return 1
  assert_file_line "$output" "cert: '/run/secrets/b.pem'" || return 1
  if grep -Fq '@template:' "$output"; then
    test_fail 'template marker emitted in output'
    return 1
  fi

  template_reset_values
  template_set_scalar OPENFLARE_API_HOST $'bad\nvalue'
  template_set_scalar OPENFLARE_ACME_CA_SERVER_NAME pebble
  template_set_array OPENFLARE_ACME_CA_CERTIFICATES /run/secrets/a.pem
  expect_failure_with 'control character' template_render_file_or_die "$template" "$output" || return 1

  template_reset_values
  template_set_scalar OPENFLARE_API_HOST api.example.com
  template_set_array OPENFLARE_ACME_CA_CERTIFICATES /run/secrets/a.pem
  expect_failure_with 'missing template value: OPENFLARE_ACME_CA_SERVER_NAME' template_render_file_or_die "$template" "$output" || return 1

  cat >"$template" <<'EOF'
# @template:if OPENFLARE_API_HOST
value: '{{OPENFLARE_API_HOST}}'
EOF
  template_reset_values
  template_set_scalar OPENFLARE_API_HOST api.example.com
  expect_failure_with 'unclosed template block' template_render_file_or_die "$template" "$output" || return 1
  template_reset_values
}

test_traefik_exclusion_suffix_order_and_dedupe() {
  test_begin 'tenant host exclusions preserve contract order and dedupe exact hosts'
  set_valid_inputs
  validate_input_configuration
  build_tenant_host_exclusions
  local expected=' && !Host(`console.example.com`) && !Host(`api.example.com`) && !Host(`www.example.com`) && !Host(`mail.example.com`)'
  # The default reserved list contains console/api first; because those exact
  # hosts are already inserted in positions one and two, dedupe preserves the
  # first occurrence rather than repeating them.
  expected+=' && !Host(`smtp.example.com`) && !Host(`imap.example.com`) && !Host(`pop.example.com`)'
  expected+=' && !Host(`auth.example.com`) && !Host(`admin.example.com`) && !Host(`status.example.com`)'
  expected+=' && !Host(`traefik.example.com`) && !Host(`dashboard.example.com`) && !Host(`hooks.example.com`)'
  assert_eq "$expected" "$OPENFLARE_TENANT_HOST_EXCLUSIONS" 'tenant exclusion suffix' || return 1
}


cf_mock_write_json() {
  local body=$1
  local status=${2:-200}
  printf '%s' "$body" >"$CF_MOCK_OUTFILE"
  printf '%s' "$status"
}

cf_mock_curl_common_args() {
  CF_MOCK_OUTFILE=''
  CF_MOCK_URL=''
  CF_MOCK_METHOD=GET
  CF_MOCK_DATA_FILE=''
  local -a args=("$@")
  local index
  for ((index = 0; index < ${#args[@]}; index++)); do
    case ${args[$index]} in
      -o)
        index=$((index + 1))
        CF_MOCK_OUTFILE=${args[$index]}
        ;;
      --request)
        index=$((index + 1))
        CF_MOCK_METHOD=${args[$index]}
        ;;
      --data-binary)
        index=$((index + 1))
        CF_MOCK_DATA_FILE=${args[$index]#@}
        ;;
      http://*|https://*)
        CF_MOCK_URL=${args[$index]}
        ;;
    esac
  done
  [[ -n $CF_MOCK_OUTFILE ]] || return 2
  printf '%s %s\n' "$CF_MOCK_METHOD" "$CF_MOCK_URL" >>"$CF_MOCK_LOG"
}

cf_mock_verify_response() {
  cf_mock_write_json '{"success":true,"errors":[],"result":{"id":"abc","status":"active"}}'
}

cf_mock_dns_empty() {
  cf_mock_write_json '{"success":true,"errors":[],"result":[],"result_info":{"total_count":0}}'
}

cf_mock_a_record_json() {
  local id=$1
  local name=$2
  local content=$3
  local proxied=$4
  local ttl=${5:-1}
  printf '{"success":true,"errors":[],"result":[{"id":"%s","type":"A","name":"%s","content":"%s","ttl":%s,"proxied":%s}],"result_info":{"total_count":1}}' \
    "$id" "$name" "$content" "$ttl" "$proxied"
}

cf_mock_zone_json() {
  local id=$1
  local name=$2
  printf '{"success":true,"errors":[],"result":[{"id":"%s","name":"%s","status":"active","type":"full","paused":false,"name_servers":["ada.ns.cloudflare.com","bob.ns.cloudflare.com"]}]}' \
    "$id" "$name"
}

cf_mock_prepare_common_inputs() {
  INSTALLER_DRY_RUN=0
  INSTALLER_VERBOSE=0
  INSTALLER_NON_INTERACTIVE=1
  INSTALLER_ASSUME_YES=0
  OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN=zone_token_abcdefghijklmnopqrstuvwxyz
  OPENFLARE_CLOUDFLARE_DNS_API_TOKEN=dns_token_abcdefghijklmnopqrstuvwxyz
  OPENFLARE_BASE_DOMAIN=example.com
  OPENFLARE_WORKER_BASE_DOMAIN=example.com
  OPENFLARE_CONSOLE_HOST=console.example.com
  OPENFLARE_API_HOST=''
  OPENFLARE_PUBLIC_IPV4=8.8.8.8
  OPENFLARE_CREATE_DNS_RECORDS=0
  OPENFLARE_ACME_CA_SERVER=https://acme-v02.api.letsencrypt.org/directory
  INSTALLER_ACME_CA_CERTIFICATES=()
  INSTALLER_ACME_CA_HOST_CERTIFICATES=()
  INSTALLER_TRAEFIK_TRUSTED_IPS=()
  CF_MOCK_LOG="$INSTALLER_TMPDIR/cf-mock-urls.log"
  : >"$CF_MOCK_LOG"
}

# Handles the disposable DNS Write proof for the standard single-zone mocks.
# The probe name is random in production, so matching is endpoint-shaped rather
# than name-shaped. Successful create/delete responses mean the production
# ambiguity re-read path is not exercised here; dedicated negative tests cover
# refusal before any ACME-adjacent validation.
cf_mock_write_probe_endpoint() {
  if [[ $CF_MOCK_METHOD == POST && $CF_MOCK_URL == *'/zones/'*'/dns_records' && -n ${CF_MOCK_DATA_FILE:-} ]] && \
     grep -Fq '"type":"TXT"' "$CF_MOCK_DATA_FILE" 2>/dev/null; then
    cf_mock_write_json '{"success":true,"errors":[],"result":{"id":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"}}'
    return 0
  fi
  if [[ $CF_MOCK_METHOD == DELETE && $CF_MOCK_URL == *'/zones/'*'/dns_records/'* ]]; then
    cf_mock_write_json '{"success":true,"errors":[],"result":{"id":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"}}'
    return 0
  fi
  if [[ $CF_MOCK_METHOD == GET && $CF_MOCK_URL == *'/dns_records?type=TXT&name.exact=_ofw-'* ]]; then
    cf_mock_dns_empty
    return 0
  fi
  return 1
}

run_cloudflare_mock_dns_only() {
  cf_mock_prepare_common_inputs
  curl() {
    cf_mock_curl_common_args "$@" || return 2
    if cf_mock_write_probe_endpoint; then return 0; fi
    case $CF_MOCK_URL in
      *'/user/tokens/verify') cf_mock_verify_response ;;
      *'/zones?name=example.com') cf_mock_write_json "$(cf_mock_zone_json 11111111111111111111111111111111 example.com)" ;;
      *'/dns_records?type=AAAA'*|*'/dns_records?type=CNAME'*|*'/dns_records?type=CAA'*) cf_mock_dns_empty ;;
      *'/dns_records?type=A&name.exact=%2A.example.com'*)
        cf_mock_write_json "$(cf_mock_a_record_json aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa '*.example.com' 8.8.8.8 false)" ;;
      *'/dns_records?type=A&name.exact=console.example.com'*)
        cf_mock_write_json "$(cf_mock_a_record_json bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb console.example.com 8.8.8.8 false)" ;;
      *'/settings/ssl')
        cf_mock_write_json "{\"success\":true,\"errors\":[],\"result\":{\"value\":\"${CF_MOCK_SSL_MODE:-strict}\"}}" ;;
      *'cloudflare-dns.com/dns-query?'*)
        cf_mock_write_json '{"Status":0,"Answer":[{"type":1,"data":"8.8.8.8"}]}' ;;
      *) printf 'unexpected curl URL: %s\n' "$CF_MOCK_URL" >&2; return 2 ;;
    esac
  }
  dig() { printf '%s. 300 IN A 8.8.8.8\n' "$1"; }
  cloudflare_validate_and_verify
  cloudflare_zone_records_ssl_hook
  printf 'mode=%s trusted=%s wildcard=%s console=%s\n' \
    "$INSTALLER_CLOUDFLARE_EDGE_MODE" "${#INSTALLER_TRAEFIK_TRUSTED_IPS[@]}" \
    "$CF_WILDCARD_PROXIED" "$CF_CONSOLE_PROXIED"
  dns_validation_hook
  printf 'dns-probe-ok\n'
}

run_cloudflare_mock_proxied() {
  cf_mock_prepare_common_inputs
  curl() {
    cf_mock_curl_common_args "$@" || return 2
    if cf_mock_write_probe_endpoint; then return 0; fi
    case $CF_MOCK_URL in
      *'/user/tokens/verify') cf_mock_verify_response ;;
      *'/zones?name=example.com') cf_mock_write_json "$(cf_mock_zone_json 11111111111111111111111111111111 example.com)" ;;
      *'/dns_records?type=AAAA'*|*'/dns_records?type=CNAME'*|*'/dns_records?type=CAA'*) cf_mock_dns_empty ;;
      *'/dns_records?type=A&name.exact=%2A.example.com'*)
        cf_mock_write_json "$(cf_mock_a_record_json aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa '*.example.com' 8.8.8.8 true)" ;;
      *'/dns_records?type=A&name.exact=console.example.com'*)
        cf_mock_write_json "$(cf_mock_a_record_json bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb console.example.com 8.8.8.8 true)" ;;
      *'/ssl/universal/settings')
        cf_mock_write_json '{"success":true,"errors":[],"result":{"enabled":true}}' ;;
      *'/ssl/certificate_packs?'*)
        cf_mock_write_json '{"success":true,"errors":[],"result":[{"type":"universal","status":"active"}]}' ;;
      *'/settings/ssl')
        cf_mock_write_json '{"success":true,"errors":[],"result":{"value":"strict"}}' ;;
      'https://www.cloudflare.com/ips-v4')
        printf '173.245.48.0/20\n103.21.244.0/22\n103.22.200.0/22\n103.31.4.0/22\n141.101.64.0/18\n108.162.192.0/18\n190.93.240.0/20\n188.114.96.0/20\n197.234.240.0/22\n198.41.128.0/17\n162.158.0.0/15\n104.16.0.0/13\n104.24.0.0/14\n172.64.0.0/13\n131.0.72.0/22\n' >"$CF_MOCK_OUTFILE" ;;
      'https://www.cloudflare.com/ips-v6')
        printf '2400:cb00::/32\n2606:4700::/32\n2803:f800::/32\n2405:b500::/32\n2405:8100::/32\n2a06:98c0::/29\n2c0f:f248::/32\n' >"$CF_MOCK_OUTFILE" ;;
      *'cloudflare-dns.com/dns-query?'*)
        cf_mock_write_json '{"Status":0,"Answer":[{"type":1,"data":"104.16.1.1"}]}' ;;
      *) printf 'unexpected curl URL: %s\n' "$CF_MOCK_URL" >&2; return 2 ;;
    esac
  }
  dig() { printf '%s. 300 IN A 104.16.1.1\n' "$1"; }
  cloudflare_validate_and_verify
  cloudflare_zone_records_ssl_hook
  printf 'mode=%s trusted=%s wildcard=%s console=%s\n' \
    "$INSTALLER_CLOUDFLARE_EDGE_MODE" "${#INSTALLER_TRAEFIK_TRUSTED_IPS[@]}" \
    "$CF_WILDCARD_PROXIED" "$CF_CONSOLE_PROXIED"
  dns_validation_hook
  printf 'dns-probe-ok\n'
}

test_cloudflare_mocked_dns_only_and_proxied_preflight() {
  test_begin 'mocked Cloudflare preflight handles DNS-only and proxied modes'
  INSTALLER_TMPDIR="$TEST_TMP/cf-mock-dns-only"
  mkdir -p "$INSTALLER_TMPDIR"
  local out="$TEST_TMP/cf-dns-only.out"
  local err="$TEST_TMP/cf-dns-only.err"
  if ! ( run_cloudflare_mock_dns_only ) >"$out" 2>"$err"; then
    test_fail "DNS-only Cloudflare mock failed: $(cat "$err")"
    return 1
  fi
  assert_content_line "$(cat "$out")" 'mode=dns-only trusted=0 wildcard=false console=false' || return 1
  assert_content_line "$(cat "$out")" 'dns-probe-ok' || return 1
  grep -Eq '^POST .*/zones/11111111111111111111111111111111/dns_records$' "$INSTALLER_TMPDIR/cf-mock-urls.log" || {
    test_fail 'DNS Write proof did not create its disposable probe record'
    return 1
  }
  grep -Eq '^DELETE .*/zones/11111111111111111111111111111111/dns_records/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee$' "$INSTALLER_TMPDIR/cf-mock-urls.log" || {
    test_fail 'DNS Write proof did not delete its disposable probe record'
    return 1
  }

  # Full (strict) is enforced for DNS-only installs too.
  INSTALLER_TMPDIR="$TEST_TMP/cf-mock-dns-only-flexible"
  mkdir -p "$INSTALLER_TMPDIR"
  if ( CF_MOCK_SSL_MODE=flexible run_cloudflare_mock_dns_only ) >"$out" 2>"$err"; then
    test_fail "DNS-only install passed with SSL mode flexible"
    return 1
  fi
  grep -Fq 'Full (strict) is required' "$err" || { test_fail "unexpected flexible-mode error: $(cat "$err")"; return 1; }

  INSTALLER_TMPDIR="$TEST_TMP/cf-mock-proxied"
  mkdir -p "$INSTALLER_TMPDIR"
  out="$TEST_TMP/cf-proxied.out"
  err="$TEST_TMP/cf-proxied.err"
  if ! ( run_cloudflare_mock_proxied ) >"$out" 2>"$err"; then
    test_fail "proxied Cloudflare mock failed: $(cat "$err")"
    return 1
  fi
  if ! printf '%s\n' "$(cat "$out")" | grep -Fqx 'mode=proxied trusted=22 wildcard=true console=true'; then
    test_fail "unexpected proxied result: $(cat "$out")"
    return 1
  fi
  assert_content_line "$(cat "$out")" 'dns-probe-ok' || return 1

  INSTALLER_TMPDIR="$TEST_TMP/cf-mock-proxied-skip-ssl"
  mkdir -p "$INSTALLER_TMPDIR"
  out="$TEST_TMP/cf-proxied-skip-ssl.out"
  err="$TEST_TMP/cf-proxied-skip-ssl.err"
  if ! ( INSTALLER_SKIP_CLOUDFLARE_SSL_CHECK=1 run_cloudflare_mock_proxied ) >"$out" 2>"$err"; then
    test_fail "proxied Cloudflare mock with explicit SSL-check skip failed: $(cat "$err")"
    return 1
  fi
  assert_content_line "$(cat "$out")" 'mode=proxied trusted=22 wildcard=true console=true' || return 1
  if grep -Eq '/ssl/universal/settings|/ssl/certificate_packs|/settings/ssl' "$INSTALLER_TMPDIR/cf-mock-urls.log"; then
    test_fail 'explicit SSL-check skip still queried Cloudflare SSL endpoints'
    return 1
  fi
  grep -Fq 'CLOUDFLARE_SSL_CHECK_SKIPPED' "$err" || {
    test_fail "explicit SSL-check skip did not emit a durable warning: $(cat "$err")"
    return 1
  }
}

cf_edge_fetch_case() {
  local v4_file=$1
  local v6_file=$2
  curl() {
    local outfile='' url='' arg index
    local -a curl_args=("$@")
    for ((index = 0; index < ${#curl_args[@]}; index++)); do
      arg=${curl_args[$index]}
      case $arg in
        -o)
          index=$((index + 1))
          outfile=${curl_args[$index]}
          ;;
        http://*|https://*) url=$arg ;;
      esac
    done
    [[ -n $outfile && -n $url ]] || return 2
    case $url in
      *'ips-v4') cat "$v4_file" >"$outfile" ;;
      *'ips-v6') cat "$v6_file" >"$outfile" ;;
      *) return 2 ;;
    esac
  }
  INSTALLER_TMPDIR="$TEST_TMP/cf-edge-fetch"
  mkdir -p "$INSTALLER_TMPDIR"
  cloudflare_fetch_edge_ip_ranges_or_die
  local last_index=$((${#INSTALLER_TRAEFIK_TRUSTED_IPS[@]} - 1))
  printf 'trusted=%s first=%s last=%s\n' "${#INSTALLER_TRAEFIK_TRUSTED_IPS[@]}" \
    "${INSTALLER_TRAEFIK_TRUSTED_IPS[0]}" "${INSTALLER_TRAEFIK_TRUSTED_IPS[$last_index]}"
}

test_cloudflare_edge_ranges_pinned_and_bounded() {
  test_begin 'fetched Cloudflare edge ranges must be pinned, floored, and complete'
  local dir="$TEST_TMP/cf-edge-ranges"
  mkdir -p "$dir"
  # Independent copy of the published ranges (www.cloudflare.com/ips-v4 and
  # ips-v6): the pinned set in cloudflare.sh must match this list, so a typo
  # in either copy fails closed here instead of silently trusting a gap.
  cat >"$dir/ips-v4.txt" <<'EOF'
173.245.48.0/20
103.21.244.0/22
103.22.200.0/22
103.31.4.0/22
141.101.64.0/18
108.162.192.0/18
190.93.240.0/20
188.114.96.0/20
197.234.240.0/22
198.41.128.0/17
162.158.0.0/15
104.16.0.0/13
104.24.0.0/14
172.64.0.0/13
131.0.72.0/22
EOF
  cat >"$dir/ips-v6.txt" <<'EOF'
2400:cb00::/32
2606:4700::/32
2803:f800::/32
2405:b500::/32
2405:8100::/32
2a06:98c0::/29
2c0f:f248::/32
EOF

  if ! ( trap - EXIT; cf_edge_fetch_case "$dir/ips-v4.txt" "$dir/ips-v6.txt" ) >"$dir/out" 2>"$dir/err"; then
    test_fail "pinned Cloudflare edge fetch failed: $(cat "$dir/err")"
    return 1
  fi
  assert_eq 'trusted=22 first=173.245.48.0/20 last=2c0f:f248::/32' "$(cat "$dir/out")" 'pinned edge fetch result' || return 1

  # An attacker-chosen single-host CIDR appended to an otherwise complete
  # response must be refused before it can become a trusted proxy range.
  cp "$dir/ips-v4.txt" "$dir/ips-v4-attacker.txt"
  printf '203.0.113.7/32\n' >>"$dir/ips-v4-attacker.txt"
  expect_failure_with 'not in the pinned expected Cloudflare range set' \
    cf_edge_fetch_case "$dir/ips-v4-attacker.txt" "$dir/ips-v6.txt" || return 1

  # A broad /8 passes the prefix floor (prefix >= 8) but is not a pinned
  # Cloudflare range, so it is refused by the membership check.
  cp "$dir/ips-v4.txt" "$dir/ips-v4-broad.txt"
  printf '1.0.0.0/8\n' >>"$dir/ips-v4-broad.txt"
  expect_failure_with 'not in the pinned expected Cloudflare range set' \
    cf_edge_fetch_case "$dir/ips-v4-broad.txt" "$dir/ips-v6.txt" || return 1

  # A range broader than the /8 IPv4 floor is refused by the floor check.
  cp "$dir/ips-v4.txt" "$dir/ips-v4-overbroad.txt"
  printf '1.0.0.0/7\n' >>"$dir/ips-v4-overbroad.txt"
  expect_failure_with 'refusing over-broad fetched Cloudflare edge IPv4 range' \
    cf_edge_fetch_case "$dir/ips-v4-overbroad.txt" "$dir/ips-v6.txt" || return 1

  # A duplicate pinned entry cannot inflate the distinct-range counts.
  cp "$dir/ips-v4.txt" "$dir/ips-v4-duplicate.txt"
  printf '173.245.48.0/20\n' >>"$dir/ips-v4-duplicate.txt"
  expect_failure_with 'duplicate fetched Cloudflare edge range' \
    cf_edge_fetch_case "$dir/ips-v4-duplicate.txt" "$dir/ips-v6.txt" || return 1

  # A truncated response with only token entries is incomplete, even though
  # every entry it contains is a real pinned range.
  printf '104.16.0.0/13\n' >"$dir/ips-v4-truncated.txt"
  printf '2400:cb00::/32\n' >"$dir/ips-v6-truncated.txt"
  expect_failure_with 'Cloudflare edge IP range response was incomplete' \
    cf_edge_fetch_case "$dir/ips-v4-truncated.txt" "$dir/ips-v6-truncated.txt" || return 1

  # The response body is capped while streaming, before range parsing or any
  # post-transfer check has a chance to run.
  cp "$dir/ips-v4.txt" "$dir/ips-v4-oversize.txt"
  head -c 20000 /dev/zero | tr '\0' 'x' >>"$dir/ips-v4-oversize.txt"
  expect_failure_with 'exceeded the 16 KiB installer bound' \
    cf_edge_fetch_case "$dir/ips-v4-oversize.txt" "$dir/ips-v6.txt" || return 1
}

test_cloudflare_name_server_validation_fails_closed() {
  test_begin 'Cloudflare zone name_servers are validated before any dig probe uses them'
  local invalid_name_server valid_name_server rc out err long_label
  local -a invalid_name_servers=(
    ''
    'ada.ns.cloudflare.com#5353'
    'ada.ns.cloudflare.com:5353'
    '8.8.8.8#53'
    '8.8.8.8:53'
    '[2001:db8::53]'
    '2001:db8::53'
    '-ada.ns.cloudflare.com'
    '--help'
    'ada ns.cloudflare.com'
    $'ada\tns.cloudflare.com'
    $'ada.ns.cloudflare.com\ninjected.example.com'
    'ada..ns.cloudflare.com'
    '.ada.ns.cloudflare.com'
    'ada.ns.cloudflare.com..'
    'ada_ns.cloudflare.com'
    '*.ns.cloudflare.com'
    'ada@ns.cloudflare.com'
    'ada/ns.cloudflare.com'
    'localhost'
    '999.1.1.1'
    '2130706433'
    '01.2.3.4'
    'ada-.ns.cloudflare.com'
    'ada.-ns.cloudflare.com'
  )
  long_label=$(printf 'a%.0s' {1..64})
  invalid_name_servers+=("${long_label}.example.com")

  for invalid_name_server in "${invalid_name_servers[@]}"; do
    if cloudflare_name_server_syntax_valid "$invalid_name_server"; then
      test_fail "accepted invalid name server: [$invalid_name_server]"
      return 1
    fi
  done
  for valid_name_server in \
    'ada.ns.cloudflare.com' \
    'ADA.NS.CLOUDFLARE.COM' \
    'ada.ns.cloudflare.com.' \
    'ada-bob.ns.cloudflare.com' \
    'ns1.example.com' \
    '1ns.example.com' \
    '8.8.8.8'; do
    if ! cloudflare_name_server_syntax_valid "$valid_name_server"; then
      test_fail "rejected valid name server: [$valid_name_server]"
      return 1
    fi
  done

  # Zone-lookup path: a 'host#port' name server (the dig server form) must be
  # refused while the zone response is collected, before any later
  # DNS-record lookup happens and before dig is ever called.
  INSTALLER_TMPDIR="$TEST_TMP/cf-bad-name-server"
  mkdir -p "$INSTALLER_TMPDIR"
  out="$TEST_TMP/cf-bad-name-server.out"
  err="$TEST_TMP/cf-bad-name-server.err"
  rc=0
  if (
    cf_mock_prepare_common_inputs
    curl() {
      cf_mock_curl_common_args "$@" || return 2
      case $CF_MOCK_URL in
        *'/zones?name=example.com')
          cf_mock_write_json '{"success":true,"errors":[],"result":[{"id":"11111111111111111111111111111111","name":"example.com","status":"active","type":"full","paused":false,"name_servers":["ada.ns.cloudflare.com#5353","bob.ns.cloudflare.com"]}]}' ;;
        *) printf 'unexpected curl URL: %s\n' "$CF_MOCK_URL" >&2; return 2 ;;
      esac
    }
    dig() { printf '%s\n' "$1" >>"$INSTALLER_TMPDIR/dig-calls.log"; printf 'x. 300 IN A 8.8.8.8\n'; }
    cloudflare_lookup_zone_or_die example.com
  ) >"$out" 2>"$err"; then
    rc=0
  else
    rc=$?
  fi
  if ((rc == 0)); then
    test_fail 'zone with a host#port name server unexpectedly passed lookup'
    return 1
  fi
  grep -Fq 'invalid name server' "$err" || {
    test_fail "host#port name server was not refused as invalid: $(cat "$err")"
    return 1
  }
  if [[ -e "$INSTALLER_TMPDIR/dig-calls.log" ]]; then
    test_fail 'dig was called before name server validation refused the zone response'
    return 1
  fi
  if grep -Fq 'dns_records' "$INSTALLER_TMPDIR/cf-mock-urls.log"; then
    test_fail 'zone lookup continued to DNS-record queries after refusing a bad name server'
    return 1
  fi

  # A zone response with no name servers at all is likewise refused at
  # collection time instead of reaching the authoritative dig probe empty.
  INSTALLER_TMPDIR="$TEST_TMP/cf-empty-name-servers"
  mkdir -p "$INSTALLER_TMPDIR"
  out="$TEST_TMP/cf-empty-name-servers.out"
  err="$TEST_TMP/cf-empty-name-servers.err"
  rc=0
  if (
    cf_mock_prepare_common_inputs
    curl() {
      cf_mock_curl_common_args "$@" || return 2
      case $CF_MOCK_URL in
        *'/zones?name=example.com')
          cf_mock_write_json '{"success":true,"errors":[],"result":[{"id":"11111111111111111111111111111111","name":"example.com","status":"active","type":"full","paused":false,"name_servers":[]}]}' ;;
        *) printf 'unexpected curl URL: %s\n' "$CF_MOCK_URL" >&2; return 2 ;;
      esac
    }
    cloudflare_lookup_zone_or_die example.com
  ) >"$out" 2>"$err"; then
    rc=0
  else
    rc=$?
  fi
  if ((rc == 0)); then
    test_fail 'zone with no name servers unexpectedly passed lookup'
    return 1
  fi
  grep -Fq 'no name servers' "$err" || {
    test_fail "empty name server list was not refused at collection: $(cat "$err")"
    return 1
  }

  # Dig sink: even if a bad value reaches the probe list directly, dig must
  # never be invoked with it; a valid sibling entry is still used.
  INSTALLER_TMPDIR="$TEST_TMP/cf-dig-name-server"
  mkdir -p "$INSTALLER_TMPDIR"
  out="$TEST_TMP/cf-dig-name-server.out"
  err="$TEST_TMP/cf-dig-name-server.err"
  if ! (
    cf_mock_prepare_common_inputs
    dig() {
      printf '%s\n' "$1" >>"$INSTALLER_TMPDIR/dig-calls.log"
      printf 'probe.example.com. 300 IN A 8.8.8.8\n'
    }
    rc=0
    cloudflare_dig_authoritative_probe probe.example.com false \
      $'ada.ns.cloudflare.com#5353\n-ada.ns.cloudflare.com' || rc=$?
    printf 'bad-only-rc=%s\n' "$rc"
    cloudflare_dig_authoritative_probe probe.example.com false \
      $'ada.ns.cloudflare.com#5353\nada.ns.cloudflare.com'
    printf 'mixed-ok\n'
  ) >"$out" 2>"$err"; then
    test_fail "dig sink name server guard failed: $(cat "$err")"
    return 1
  fi
  assert_content_line "$(cat "$out")" 'bad-only-rc=1' || return 1
  assert_content_line "$(cat "$out")" 'mixed-ok' || return 1
  assert_eq 1 "$(grep -c . "$INSTALLER_TMPDIR/dig-calls.log")" 'dig call count with mixed name servers' || return 1
  assert_file_line "$INSTALLER_TMPDIR/dig-calls.log" '@ada.ns.cloudflare.com' || return 1
  if grep -Fq '#5353' "$INSTALLER_TMPDIR/dig-calls.log"; then
    test_fail 'dig was invoked with a host#port name server'
    return 1
  fi
}

test_cloudflare_caa_fail_closed() {
  test_begin 'CAA restrictions fail closed unless the ACME CA is authorized'
  CF_DNS_QUERY_COUNT=1
  CF_DNS_QUERY_IDS=(aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)
  CF_DNS_QUERY_TYPES=(CAA)
  CF_DNS_QUERY_NAMES=(example.com)
  CF_DNS_QUERY_CONTENTS=('0 issue "other-ca.example"')
  CF_DNS_QUERY_PROXIED=('')
  CF_DNS_QUERY_FLAT="$TEST_TMP/caa.flat"
  cat >"$CF_DNS_QUERY_FLAT" <<'EOF'
/result	array
/result/0	object
/result/0/data	object
/result/0/data/flags	number	0
/result/0/data/tag	string	issue
/result/0/data/value	string	other-ca.example
EOF
  expect_failure_with 'E_CLOUDFLARE_CAA' cloudflare_process_caa_rrset_or_die example.com 1 letsencrypt.org || return 1

  sed -i '' 's/other-ca.example/letsencrypt.org/g' "$CF_DNS_QUERY_FLAT" 2>/dev/null || \
    sed -i 's/other-ca.example/letsencrypt.org/g' "$CF_DNS_QUERY_FLAT"
  if ! cloudflare_process_caa_rrset_or_die example.com 1 letsencrypt.org 2>"$TEST_TMP/caa-ok.err"; then
    test_fail "matching CAA policy failed: $(cat "$TEST_TMP/caa-ok.err")"
    return 1
  fi

  CF_DNS_QUERY_FLAT="$TEST_TMP/caa-critical.flat"
  cat >"$CF_DNS_QUERY_FLAT" <<'EOF'
/result	array
/result/0	object
/result/0/data	object
/result/0/data/flags	number	128
/result/0/data/tag	string	tbs
/result/0/data/value	string	x
EOF
  expect_failure_with 'critical unknown tag' cloudflare_process_caa_rrset_or_die example.com 1 letsencrypt.org || return 1

  # RFC 8657 parameters restrict the authorization to an account or method
  # the installer cannot prove, so a parameterized match alone must fail
  # closed while a sibling parameter-free record still authorizes.
  CF_DNS_QUERY_FLAT="$TEST_TMP/caa-parameterized.flat"
  cat >"$CF_DNS_QUERY_FLAT" <<'EOF'
/result	array
/result/0	object
/result/0/data	object
/result/0/data/flags	number	0
/result/0/data/tag	string	issue
/result/0/data/value	string	letsencrypt.org; accounturi=https://acme-v02.api.letsencrypt.org/acme/acct/123
EOF
  expect_failure_with 'cannot evaluate' cloudflare_process_caa_rrset_or_die example.com 0 letsencrypt.org || return 1

  CF_DNS_QUERY_COUNT=2
  CF_DNS_QUERY_FLAT="$TEST_TMP/caa-mixed.flat"
  cat >"$CF_DNS_QUERY_FLAT" <<'EOF'
/result	array
/result/0	object
/result/0/data	object
/result/0/data/flags	number	0
/result/0/data/tag	string	issue
/result/0/data/value	string	letsencrypt.org; accounturi=https://acme-v02.api.letsencrypt.org/acme/acct/123
/result/1	object
/result/1/data	object
/result/1/data/flags	number	0
/result/1/data/tag	string	issue
/result/1/data/value	string	letsencrypt.org
EOF
  CF_DNS_QUERY_COUNT=2
  if ! cloudflare_process_caa_rrset_or_die example.com 0 letsencrypt.org 2>"$TEST_TMP/caa-mixed.err"; then
    test_fail "parameter-free sibling CAA record must still authorize: $(cat "$TEST_TMP/caa-mixed.err")"
    return 1
  fi
  CF_DNS_QUERY_COUNT=1
}


test_cloudflare_response_and_dns_answer_negative_paths() {
  test_begin 'Cloudflare API and recursive DNS answers fail closed precisely'
  local body="$TEST_TMP/cf-error.json"
  local flat="$TEST_TMP/cf-error.flat"
  printf '%s' '{"success":false,"errors":[{"code":9109,"message":"cannot access zone"}]}' >"$body"
  CF_HTTP_STATUS=403
  expect_failure_with 'E_CLOUDFLARE_PERMISSION' \
    cloudflare_response_flat_or_die "$body" 'test context' "$flat" 'DNS Read or DNS Write' || return 1

  printf '%s' '<html>not json</html>' >"$body"
  CF_HTTP_STATUS=200
  expect_failure_with 'malformed JSON' \
    cloudflare_response_flat_or_die "$body" 'test context' "$flat" || return 1

  local doh_flat="$TEST_TMP/doh.flat"
  cat >"$doh_flat" <<'EOF'
	object
/Status	number	0
/Answer	array
/Answer/0	object
/Answer/0/type	number	1
/Answer/0/data	string	9.9.9.9
EOF
  OPENFLARE_PUBLIC_IPV4=8.8.8.8
  expect_failure_with 'does not resolve exactly' \
    cloudflare_validate_dns_answer_or_die "$doh_flat" console.example.com false test || return 1
  sed -i '' 's/9[.]9[.]9[.]9/8.8.8.8/' "$doh_flat" 2>/dev/null || \
    sed -i 's/9[.]9[.]9[.]9/8.8.8.8/' "$doh_flat"
  INSTALLER_TRAEFIK_TRUSTED_IPS=(104.16.0.0/13)
  expect_failure_with 'resolves to the origin IPv4' \
    cloudflare_validate_dns_answer_or_die "$doh_flat" console.example.com true test || return 1

  cat >"$doh_flat" <<'EOF'
	object
/Status	number	3
EOF
  expect_failure_with 'DNS status 3' \
    cloudflare_validate_dns_answer_or_die "$doh_flat" console.example.com false test || return 1
}

cf_mock_aaaa_record_json() {
  local id=$1
  local name=$2
  printf '{"success":true,"errors":[],"result":[{"id":"%s","type":"AAAA","name":"%s","content":"2001:db8::1","ttl":1,"proxied":false}],"result_info":{"total_count":1}}' \
    "$id" "$name"
}

test_cloudflare_ipv6_unsupported_fail_closed() {
  test_begin 'wildcard and exact AAAA records fail closed with deliberate E_IPV6_UNSUPPORTED'
  local out err

  # Case 1: a wildcard AAAA record must fail the preflight deliberately.
  INSTALLER_TMPDIR="$TEST_TMP/cf-ipv6-wildcard"
  mkdir -p "$INSTALLER_TMPDIR"
  out="$TEST_TMP/cf-ipv6-wildcard.out"
  err="$TEST_TMP/cf-ipv6-wildcard.err"
  if (
    cf_mock_prepare_common_inputs
    curl() {
      cf_mock_curl_common_args "$@" || return 2
      if cf_mock_write_probe_endpoint; then return 0; fi
      case $CF_MOCK_URL in
        *'/user/tokens/verify') cf_mock_verify_response ;;
        *'/zones?name=example.com') cf_mock_write_json "$(cf_mock_zone_json 11111111111111111111111111111111 example.com)" ;;
        *'/dns_records?type=AAAA'*) cf_mock_write_json "$(cf_mock_aaaa_record_json cccccccccccccccccccccccccccccccc '*.example.com')" ;;
        *'/dns_records?type=CNAME'*|*'/dns_records?type=CAA'*) cf_mock_dns_empty ;;
        *'/dns_records?type=A&name.exact=%2A.example.com'*)
          cf_mock_write_json "$(cf_mock_a_record_json aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa '*.example.com' 8.8.8.8 false)" ;;
        *'/dns_records?type=A'*) cf_mock_dns_empty ;;
        *) printf 'unexpected curl URL: %s\n' "$CF_MOCK_URL" >&2; return 2 ;;
      esac
    }
    cloudflare_validate_and_verify
    cloudflare_zone_records_ssl_hook
  ) >"$out" 2>"$err"; then
    test_fail 'wildcard AAAA record unexpectedly passed preflight'
    return 1
  fi
  if ! grep -Fq 'E_IPV6_UNSUPPORTED' "$err"; then
    test_fail "wildcard AAAA did not fail with E_IPV6_UNSUPPORTED: $(cat "$err")"
    return 1
  fi

  # Case 2: the wildcard is clean but the exact console host carries an AAAA
  # record — same deliberate failure, distinct name in the message.
  INSTALLER_TMPDIR="$TEST_TMP/cf-ipv6-exact"
  mkdir -p "$INSTALLER_TMPDIR"
  out="$TEST_TMP/cf-ipv6-exact.out"
  err="$TEST_TMP/cf-ipv6-exact.err"
  if (
    cf_mock_prepare_common_inputs
    curl() {
      cf_mock_curl_common_args "$@" || return 2
      if cf_mock_write_probe_endpoint; then return 0; fi
      case $CF_MOCK_URL in
        *'/user/tokens/verify') cf_mock_verify_response ;;
        *'/zones?name=example.com') cf_mock_write_json "$(cf_mock_zone_json 11111111111111111111111111111111 example.com)" ;;
        *'/dns_records?type=AAAA&name.exact=console.example.com'*)
          cf_mock_write_json "$(cf_mock_aaaa_record_json dddddddddddddddddddddddddddddddd console.example.com)" ;;
        *'/dns_records?type=AAAA'*|*'/dns_records?type=CNAME'*|*'/dns_records?type=CAA'*) cf_mock_dns_empty ;;
        *'/dns_records?type=A&name.exact=%2A.example.com'*)
          cf_mock_write_json "$(cf_mock_a_record_json aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa '*.example.com' 8.8.8.8 false)" ;;
        *'/dns_records?type=A'*) cf_mock_dns_empty ;;
        *) printf 'unexpected curl URL: %s\n' "$CF_MOCK_URL" >&2; return 2 ;;
      esac
    }
    cloudflare_validate_and_verify
    cloudflare_zone_records_ssl_hook
  ) >"$out" 2>"$err"; then
    test_fail 'exact-host AAAA record unexpectedly passed preflight'
    return 1
  fi
  if ! grep -Fq 'E_IPV6_UNSUPPORTED' "$err"; then
    test_fail "exact-host AAAA did not fail with E_IPV6_UNSUPPORTED: $(cat "$err")"
    return 1
  fi
  if ! grep -Fq 'console.example.com' "$err"; then
    test_fail "exact-host AAAA error did not name the offending host: $(cat "$err")"
    return 1
  fi
}

test_cloudflare_api_rate_limit_retry() {
  test_begin 'Cloudflare GET requests retry rate limits with bounded backoff'
  local out="$TEST_TMP/cf-retry.out"
  local err="$TEST_TMP/cf-retry.err"
  if ! (
    sleep() { :; }
    curl() {
      local -a args=("$@")
      local index output=''
      for ((index = 0; index < ${#args[@]}; index++)); do
        if [[ ${args[$index]} == -o ]]; then
          index=$((index + 1))
          output=${args[$index]}
        fi
      done
      local count_file="$INSTALLER_TMPDIR/retry-count"
      local count=0
      [[ -f $count_file ]] && count=$(cat "$count_file")
      count=$((count + 1))
      printf '%s' "$count" >"$count_file"
      if ((count == 1)); then
        printf '%s' '{"success":false,"errors":[{"code":429,"message":"slow down"}]}' >"$output"
        printf '429'
      else
        printf '%s' '{"success":true,"errors":[],"result":{}}' >"$output"
        printf '200'
      fi
    }
    cloudflare_api_request token GET '/test' "$INSTALLER_TMPDIR/retry.json"
    printf 'status=%s count=%s\n' "$CF_HTTP_STATUS" "$(cat "$INSTALLER_TMPDIR/retry-count")"
  ) >"$out" 2>"$err"; then
    test_fail "retry mock failed: $(cat "$err")"
    return 1
  fi
  assert_content_line "$(cat "$out")" 'status=200 count=2' || return 1

  # An oversized API body is refused after one attempt: it is neither retried
  # nor allowed to grow past the streaming sink's one-byte detection margin.
  INSTALLER_TMPDIR="$TEST_TMP/cf-oversize"
  mkdir -p "$INSTALLER_TMPDIR"
  local oversize_err="$TEST_TMP/cf-oversize.err"
  if (
    sleep() { :; }
    curl() {
      local -a args=("$@")
      local index output=''
      for ((index = 0; index < ${#args[@]}; index++)); do
        if [[ ${args[$index]} == -o ]]; then
          index=$((index + 1))
          output=${args[$index]}
        fi
      done
      [[ -n $output ]] || return 2
      local count=0
      [[ -f $INSTALLER_TMPDIR/oversize-count ]] && count=$(cat "$INSTALLER_TMPDIR/oversize-count")
      count=$((count + 1))
      printf '%s' "$count" >"$INSTALLER_TMPDIR/oversize-count"
      head -c 1100000 /dev/zero | tr '\0' 'x' >"$output"
      printf '200'
    }
    cloudflare_api_request token GET '/oversize' "$INSTALLER_TMPDIR/oversize.json"
  ) >"$out" 2>"$oversize_err"; then
    test_fail 'oversized Cloudflare API body was accepted'
    return 1
  fi
  assert_eq 1 "$(cat "$INSTALLER_TMPDIR/oversize-count")" 'oversized Cloudflare API body is not retried' || return 1
  assert_eq 1048577 "$(installer_file_size_bytes "$INSTALLER_TMPDIR/oversize.json")" 'oversized Cloudflare API body stops at bound plus one' || return 1
  grep -Fq 'exceeded the 1 MiB installer bound' "$INSTALLER_TMPDIR/cloudflare-curl.err" || {
    test_fail 'oversized Cloudflare API refusal did not name the byte bound'
    return 1
  }
}

run_cloudflare_create_dns_mock() {
  cf_mock_prepare_common_inputs
  OPENFLARE_CREATE_DNS_RECORDS=1
  CF_WORKER_ZONE_ID=11111111111111111111111111111111
  curl() {
    cf_mock_curl_common_args "$@" || return 2
    case $CF_MOCK_URL in
      *'/dns_records?type=AAAA'*|*'/dns_records?type=CNAME'*) cf_mock_dns_empty ;;
      *'/dns_records?type=A&name.exact=%2A.example.com'*)
        if [[ -f "$INSTALLER_TMPDIR/cf-record-created" ]]; then
          # Echo back the proxied state the mutation actually posted — the
          # re-read must reflect server-side truth, not a hardcoded value.
          if grep -q '"proxied":true' "$INSTALLER_TMPDIR/cf-post-body" 2>/dev/null; then
            cf_mock_write_json "$(cf_mock_a_record_json aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa '*.example.com' 8.8.8.8 true)"
          else
            cf_mock_write_json "$(cf_mock_a_record_json aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa '*.example.com' 8.8.8.8 false)"
          fi
        else
          cf_mock_dns_empty
        fi
        ;;
      *'/zones/11111111111111111111111111111111/dns_records')
        [[ $CF_MOCK_METHOD == POST ]] || return 2
        cp "$CF_MOCK_DATA_FILE" "$INSTALLER_TMPDIR/cf-post-body"
        : >"$INSTALLER_TMPDIR/cf-record-created"
        cf_mock_write_json '{"success":true,"errors":[],"result":{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}' ;;
      *) printf 'unexpected curl URL: %s\n' "$CF_MOCK_URL" >&2; return 2 ;;
    esac
  }
  expect_failure_with '--create-dns in non-interactive mode requires --yes' cloudflare_reconcile_wildcard_or_die || return 1
  [[ ! -f $INSTALLER_TMPDIR/cf-post-body ]] || return 1
  INSTALLER_ASSUME_YES=1
  cloudflare_reconcile_wildcard_or_die 2>/dev/null
  printf 'post-body=%s\n' "$(cat "$INSTALLER_TMPDIR/cf-post-body")"
  printf 'proxied=%s\n' "$CF_WILDCARD_PROXIED"
}


run_cloudflare_update_dns_mock() {
  cf_mock_prepare_common_inputs
  OPENFLARE_CREATE_DNS_RECORDS=1
  INSTALLER_ASSUME_YES=1
  CF_WORKER_ZONE_ID=11111111111111111111111111111111
  curl() {
    cf_mock_curl_common_args "$@" || return 2
    case $CF_MOCK_URL in
      *'/dns_records?type=AAAA'*|*'/dns_records?type=CNAME'*) cf_mock_dns_empty ;;
      *'/dns_records?type=A&name.exact=%2A.example.com'*)
        if [[ -f "$INSTALLER_TMPDIR/cf-record-updated" ]]; then
          cf_mock_write_json "$(cf_mock_a_record_json aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa '*.example.com' 8.8.8.8 true 3600)"
        else
          cf_mock_write_json "$(cf_mock_a_record_json aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa '*.example.com' 9.9.9.9 true 3600)"
        fi
        ;;
      *'/zones/11111111111111111111111111111111/dns_records/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
        [[ $CF_MOCK_METHOD == PATCH ]] || return 2
        cp "$CF_MOCK_DATA_FILE" "$INSTALLER_TMPDIR/cf-patch-body"
        : >"$INSTALLER_TMPDIR/cf-record-updated"
        cf_mock_write_json '{"success":true,"errors":[],"result":{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}' ;;
      *) printf 'unexpected curl URL: %s\n' "$CF_MOCK_URL" >&2; return 2 ;;
    esac
  }
  cloudflare_reconcile_wildcard_or_die 2>/dev/null
  printf 'patch-body=%s\n' "$(cat "$INSTALLER_TMPDIR/cf-patch-body")"
  printf 'proxied=%s\n' "$CF_WILDCARD_PROXIED"
}

test_cloudflare_update_dns_preserves_proxy_and_ttl() {
  test_begin '--create-dns update preserves proxied state and TTL'
  INSTALLER_TMPDIR="$TEST_TMP/cf-update-dns"
  mkdir -p "$INSTALLER_TMPDIR"
  local out="$TEST_TMP/cf-update.out"
  local err="$TEST_TMP/cf-update.err"
  if ! ( run_cloudflare_update_dns_mock ) >"$out" 2>"$err"; then
    test_fail "update-dns mock failed: $(cat "$err")"
    return 1
  fi
  assert_content_line "$(cat "$out")" 'patch-body={"type":"A","name":"*.example.com","content":"8.8.8.8","ttl":3600,"proxied":true}' || return 1
  assert_content_line "$(cat "$out")" 'proxied=true' || return 1
}

test_cloudflare_create_dns_confirmation_and_scope() {
  test_begin '--create-dns requires explicit confirmation and only mutates the wildcard A record'
  INSTALLER_TMPDIR="$TEST_TMP/cf-create-dns"
  mkdir -p "$INSTALLER_TMPDIR"
  local out="$TEST_TMP/cf-create.out"
  local err="$TEST_TMP/cf-create.err"
  if ! ( run_cloudflare_create_dns_mock ) >"$out" 2>"$err"; then
    test_fail "create-dns mock failed: $(cat "$err")"
    return 1
  fi
  # The installer-created wildcard record defaults to proxied — Cloudflare
  # edge protection is the fresh-install expectation. --edge-mode=dns-only
  # opts out (covered by the dns-only variant test below).
  assert_content_line "$(cat "$out")" 'post-body={"type":"A","name":"*.example.com","content":"8.8.8.8","ttl":1,"proxied":true}' || return 1
  assert_content_line "$(cat "$out")" 'proxied=true' || return 1
  if grep -F 'console.example.com' "$INSTALLER_TMPDIR/cf-mock-urls.log" >/dev/null 2>&1; then
    test_fail 'create-dns reconciliation touched an exact console record'
    return 1
  fi
}

test_cloudflare_create_dns_edge_mode_dns_only() {
  test_begin '--edge-mode=dns-only creates the wildcard record without proxying'
  INSTALLER_TMPDIR="$TEST_TMP/cf-create-dns-only"
  mkdir -p "$INSTALLER_TMPDIR"
  local out="$TEST_TMP/cf-create-dns-only.out"
  local err="$TEST_TMP/cf-create-dns-only.err"
  if ! ( OPENFLARE_EDGE_MODE_CHOICE=dns-only; run_cloudflare_create_dns_mock ) >"$out" 2>"$err"; then
    test_fail "create-dns dns-only mock failed: $(cat "$err")"
    return 1
  fi
  assert_content_line "$(cat "$out")" 'post-body={"type":"A","name":"*.example.com","content":"8.8.8.8","ttl":1,"proxied":false}' || return 1
  assert_content_line "$(cat "$out")" 'proxied=false' || return 1
}

test_cloudflare_write_probe_fails_before_acme_prereqs() {
  test_begin 'DNS Write probe fails before exact-host, CAA, SSL, or ACME-adjacent validation'
  INSTALLER_TMPDIR="$TEST_TMP/cf-write-probe-denied"
  mkdir -p "$INSTALLER_TMPDIR"
  local out="$TEST_TMP/cf-write-probe-denied.out"
  local err="$TEST_TMP/cf-write-probe-denied.err"
  if (
    cf_mock_prepare_common_inputs
    curl() {
      cf_mock_curl_common_args "$@" || return 2
      if [[ $CF_MOCK_METHOD == POST && $CF_MOCK_URL == *'/zones/'*'/dns_records' ]]; then
        cf_mock_write_json '{"success":false,"errors":[{"code":9109,"message":"cannot access zone"}]}' 403
        return 0
      fi
      case $CF_MOCK_URL in
        *'/user/tokens/verify') cf_mock_verify_response ;;
        *'/zones?name=example.com') cf_mock_write_json "$(cf_mock_zone_json 11111111111111111111111111111111 example.com)" ;;
        *'/dns_records?type=AAAA'*|*'/dns_records?type=CNAME'*) cf_mock_dns_empty ;;
        *'/dns_records?type=A&name.exact=%2A.example.com'*)
          cf_mock_write_json "$(cf_mock_a_record_json aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa '*.example.com' 8.8.8.8 false)" ;;
        *) printf 'unexpected curl URL: %s\n' "$CF_MOCK_URL" >&2; return 2 ;;
      esac
    }
    cloudflare_validate_and_verify
    cloudflare_zone_records_ssl_hook
  ) >"$out" 2>"$err"; then
    test_fail 'read-only DNS token unexpectedly passed the write-permission probe'
    return 1
  fi
  grep -Fq 'E_CLOUDFLARE_PERMISSION' "$err" || {
    test_fail "write-probe refusal did not fail as a permission error: $(cat "$err")"
    return 1
  }
  grep -Fq 'DNS write-permission probe' "$err" || {
    test_fail "write-probe refusal did not identify the probe: $(cat "$err")"
    return 1
  }
  if grep -Fq 'name.exact=console.example.com' "$INSTALLER_TMPDIR/cf-mock-urls.log"; then
    test_fail 'write-permission failure happened after exact-host inspection instead of before it'
    return 1
  fi
  if grep -Eq '/settings/ssl|/dns_records\?type=CAA' "$INSTALLER_TMPDIR/cf-mock-urls.log"; then
    test_fail 'write-permission failure happened after CAA/SSL validation instead of before it'
    return 1
  fi
}

test_dns_mutation_happens_after_release_runnability_verification() {
  test_begin 'traffic-bearing DNS mutation is ordered after checkout, release evidence verification, render, compose validation, and image pull'
  set_valid_inputs
  use_isolated_install_paths dns-ordering
  local order="$TEST_TMP/dns-ordering.log"
  local expected="$TEST_TMP/dns-ordering.expected"
  local out="$TEST_TMP/dns-ordering.out"
  local err="$TEST_TMP/dns-ordering.err"
  : >"$order"
  if ! (
    assert_full_install_integrations() { :; }
    installation_foreign_stack_guard_or_die() { :; }
    preflight_platform_gate() { :; }
    preflight_all() { :; }
    installer_updater_exclusion_check() { :; }
    postgres_volume_recovery_guard_or_die() { :; }
    detect_public_ipv4() { OPENFLARE_PUBLIC_IPV4=8.8.8.8; }
    cloudflare_validate_and_verify() { printf 'cf-token-verify\n' >>"$order"; }
    cloudflare_zone_records_ssl_hook() {
      printf 'dns-plan-and-write-probe\n' >>"$order"
      CF_WILDCARD_MUTATION_PENDING=1
    }
    ensure_exact_release_checkout() { printf 'release-checkout\n' >>"$order"; }
    release_assert_m3_template_inputs() { :; }
    compose_fetch_release_image_digests_early_or_die() { printf 'release-evidence-verify\n' >>"$order"; }
    prepare_config_layout() { printf 'config-layout\n' >>"$order"; }
    write_env_configuration() { printf 'env-write\n' >>"$order"; }
    write_journald_cap_or_die() { :; }
    render_traefik_configuration() { printf 'traefik-render\n' >>"$order"; }
    compose_verify_runnability_or_die() { printf 'compose-static-and-image-pull\n' >>"$order"; }
    cloudflare_apply_wildcard_plan_or_die() {
      printf 'traffic-bearing-dns-mutation\n' >>"$order"
      CF_WILDCARD_MUTATION_PENDING=0
    }
    dns_validation_hook() { printf 'dns-propagation-validation\n' >>"$order"; }
    compose_start_install_or_die() { printf 'compose-start\n' >>"$order"; }
    print_install_summary() { printf 'summary\n' >>"$order"; }
    installer_main --non-interactive --stage install
  ) >"$out" 2>"$err"; then
    test_fail "mocked full install ordering flow failed: $(cat "$err")"
    return 1
  fi
  cat >"$expected" <<'EOF'
cf-token-verify
dns-plan-and-write-probe
release-checkout
release-evidence-verify
config-layout
env-write
traefik-render
compose-static-and-image-pull
traffic-bearing-dns-mutation
dns-propagation-validation
compose-start
summary
EOF
  if ! cmp -s "$expected" "$order"; then
    test_fail "unexpected full-install ordering:\n$(cat "$order")"
    diff -u "$expected" "$order" >&2 || true
    return 1
  fi
}

# Mutation-retry harness. The mock curl runs inside command substitution, so
# all mutation state lives in files under INSTALLER_TMPDIR:
#   mm-state      — absent|old|new|conflict, the server-side record state
#   mm-mutations  — one line per observed mutation attempt
# CF_MM_BEHAVIOR selects how mutation requests behave; CF_MM_NEW_PROXIED is
# the proxied value an applied mutation converges to.
cf_mm_write_state_record() {
  local state=$1
  case $state in
    absent) cf_mock_dns_empty ;;
    old) cf_mock_write_json "$(cf_mock_a_record_json aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa '*.example.com' 9.9.9.9 true 3600)" ;;
    new) cf_mock_write_json "$(cf_mock_a_record_json aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa '*.example.com' 8.8.8.8 "$CF_MM_NEW_PROXIED" 3600)" ;;
    conflict) cf_mock_write_json "$(cf_mock_a_record_json aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa '*.example.com' 9.9.9.9 false 3600)" ;;
  esac
}

cf_mm_mutation_count() {
  local count=0
  [[ -f $INSTALLER_TMPDIR/mm-mutations ]] && count=$(wc -l <"$INSTALLER_TMPDIR/mm-mutations" | tr -d ' ')
  printf '%s' "$count"
}

cf_mm_mock_curl() {
  cf_mock_curl_common_args "$@" || return 2
  local state_file="$INSTALLER_TMPDIR/mm-state"
  local state
  state=$(cat "$state_file" 2>/dev/null || printf 'absent')
  case $CF_MOCK_URL in
    *'/dns_records?type=A&name.exact=%2A.example.com'*)
      cf_mm_write_state_record "$state"
      ;;
    *'/dns_records'*)
      if [[ $CF_MOCK_METHOD != PATCH && $CF_MOCK_METHOD != POST ]]; then
        printf 'unexpected non-mutation dns_records request: %s %s\n' "$CF_MOCK_METHOD" "$CF_MOCK_URL" >&2
        return 2
      fi
      printf '%s\n' "$CF_MOCK_METHOD" >>"$INSTALLER_TMPDIR/mm-mutations"
      local count
      count=$(cf_mm_mutation_count)
      case $CF_MM_BEHAVIOR in
        fail-once-then-succeed)
          if ((count == 1)); then
            return 7
          fi
          printf 'new' >"$state_file"
          cf_mock_write_json '{"success":true,"errors":[],"result":{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}'
          ;;
        lose-response)
          # Applied server-side, but the installer never observes the result.
          if ((count == 1)); then
            printf 'new' >"$state_file"
            return 7
          fi
          printf 'new' >"$state_file"
          cf_mock_write_json '{"success":true,"errors":[],"result":{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}'
          ;;
        apply-error500)
          printf 'new' >"$state_file"
          cf_mock_write_json '{"success":false,"errors":[{"code":5000,"message":"server error"}]}' 500
          ;;
        conflict-during-create)
          # A conflicting record appears concurrently while the create
          # response is lost.
          printf 'conflict' >"$state_file"
          return 7
          ;;
        always-fail)
          return 7
          ;;
        *)
          printf 'unknown CF_MM_BEHAVIOR: %s\n' "$CF_MM_BEHAVIOR" >&2
          return 2
          ;;
      esac
      ;;
    *)
      printf 'unexpected curl URL: %s\n' "$CF_MOCK_URL" >&2
      return 2
      ;;
  esac
}

cf_mm_prepare() {
  local behavior=$1
  local initial_state=$2
  local new_proxied=$3
  cf_mock_prepare_common_inputs
  INSTALLER_ASSUME_YES=1
  CF_WORKER_ZONE_ID=11111111111111111111111111111111
  CF_WILDCARD_NAME='*.example.com'
  CF_WILDCARD_OLD_CONTENT=9.9.9.9
  CF_MM_BEHAVIOR=$behavior
  CF_MM_NEW_PROXIED=$new_proxied
  printf '%s' "$initial_state" >"$INSTALLER_TMPDIR/mm-state"
  : >"$INSTALLER_TMPDIR/mm-mutations"
  sleep() { :; }
  curl() { cf_mm_mock_curl "$@"; }
}

test_cloudflare_mutation_retry_re_reads_state() {
  test_begin 'ambiguous Cloudflare mutations re-read state before bounded retries'
  local out err rc

  # Update: first PATCH lost in the network without applying; the re-read
  # shows a diverged record, so the idempotent PATCH is safely repeated.
  INSTALLER_TMPDIR="$TEST_TMP/cf-mm-update-retry"
  mkdir -p "$INSTALLER_TMPDIR"
  out="$TEST_TMP/cf-mm-update-retry.out"; err="$TEST_TMP/cf-mm-update-retry.err"
  if ! (
    cf_mm_prepare fail-once-then-succeed old true
    cloudflare_apply_wildcard_mutation_or_die update aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa true 3600
    printf 'mutations=%s\n' "$(cf_mm_mutation_count)"
  ) >"$out" 2>"$err"; then
    test_fail "update retry scenario failed: $(cat "$err")"
    return 1
  fi
  assert_content_line "$(cat "$out")" 'mutations=2' || return 1

  # Update: first PATCH applied server-side but the response was lost; the
  # re-read proves convergence and no second mutation is sent.
  INSTALLER_TMPDIR="$TEST_TMP/cf-mm-update-converged"
  mkdir -p "$INSTALLER_TMPDIR"
  out="$TEST_TMP/cf-mm-update-converged.out"; err="$TEST_TMP/cf-mm-update-converged.err"
  if ! (
    cf_mm_prepare lose-response old true
    cloudflare_apply_wildcard_mutation_or_die update aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa true 3600
    printf 'mutations=%s\n' "$(cf_mm_mutation_count)"
  ) >"$out" 2>"$err"; then
    test_fail "update converged scenario failed: $(cat "$err")"
    return 1
  fi
  assert_content_line "$(cat "$out")" 'mutations=1' || return 1

  # Update: a 500 after the server applied the change is ambiguous; the
  # re-read proves convergence and the mutation is not repeated.
  INSTALLER_TMPDIR="$TEST_TMP/cf-mm-update-500"
  mkdir -p "$INSTALLER_TMPDIR"
  out="$TEST_TMP/cf-mm-update-500.out"; err="$TEST_TMP/cf-mm-update-500.err"
  if ! (
    cf_mm_prepare apply-error500 old true
    cloudflare_apply_wildcard_mutation_or_die update aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa true 3600
    printf 'mutations=%s\n' "$(cf_mm_mutation_count)"
  ) >"$out" 2>"$err"; then
    test_fail "update 500 scenario failed: $(cat "$err")"
    return 1
  fi
  assert_content_line "$(cat "$out")" 'mutations=1' || return 1

  # Create: first POST lost without applying; the record is still absent, so
  # re-posting cannot duplicate anything.
  INSTALLER_TMPDIR="$TEST_TMP/cf-mm-create-retry"
  mkdir -p "$INSTALLER_TMPDIR"
  out="$TEST_TMP/cf-mm-create-retry.out"; err="$TEST_TMP/cf-mm-create-retry.err"
  if ! (
    cf_mm_prepare fail-once-then-succeed absent false
    cloudflare_apply_wildcard_mutation_or_die create '' false
    printf 'mutations=%s\n' "$(cf_mm_mutation_count)"
  ) >"$out" 2>"$err"; then
    test_fail "create retry scenario failed: $(cat "$err")"
    return 1
  fi
  assert_content_line "$(cat "$out")" 'mutations=2' || return 1

  # Create: first POST applied but the response was lost; the re-read proves
  # convergence and no duplicate create is sent.
  INSTALLER_TMPDIR="$TEST_TMP/cf-mm-create-converged"
  mkdir -p "$INSTALLER_TMPDIR"
  out="$TEST_TMP/cf-mm-create-converged.out"; err="$TEST_TMP/cf-mm-create-converged.err"
  if ! (
    cf_mm_prepare lose-response absent false
    cloudflare_apply_wildcard_mutation_or_die create '' false
    printf 'mutations=%s\n' "$(cf_mm_mutation_count)"
  ) >"$out" 2>"$err"; then
    test_fail "create converged scenario failed: $(cat "$err")"
    return 1
  fi
  assert_content_line "$(cat "$out")" 'mutations=1' || return 1

  # Create: a conflicting record appears while the response is lost — retrying
  # could fight a concurrent operator change, so this fails closed.
  INSTALLER_TMPDIR="$TEST_TMP/cf-mm-create-conflict"
  mkdir -p "$INSTALLER_TMPDIR"
  out="$TEST_TMP/cf-mm-create-conflict.out"; err="$TEST_TMP/cf-mm-create-conflict.err"
  rc=0
  if (
    cf_mm_prepare conflict-during-create absent false
    cloudflare_apply_wildcard_mutation_or_die create '' false
  ) >"$out" 2>"$err"; then
    test_fail 'conflicting create unexpectedly succeeded'
    return 1
  else
    rc=$?
  fi
  if ! grep -Fq 'conflicting A record appeared' "$err"; then
    test_fail "conflicting create did not fail closed precisely: $(cat "$err")"
    return 1
  fi

  # Update: persistent network failure is bounded and ends in an
  # operator-actionable error instead of an infinite loop.
  INSTALLER_TMPDIR="$TEST_TMP/cf-mm-exhausted"
  mkdir -p "$INSTALLER_TMPDIR"
  out="$TEST_TMP/cf-mm-exhausted.out"; err="$TEST_TMP/cf-mm-exhausted.err"
  rc=0
  if (
    cf_mm_prepare always-fail old true
    cloudflare_apply_wildcard_mutation_or_die update aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa true 3600
  ) >"$out" 2>"$err"; then
    test_fail 'persistently failing mutation unexpectedly succeeded'
    return 1
  else
    rc=$?
  fi
  if ! grep -Fq 'did not complete after 3 attempts' "$err"; then
    test_fail "exhausted mutation did not fail precisely: $(cat "$err")"
    return 1
  fi
}

test_cloudflare_dns_probe_propagation_polling() {
  test_begin 'DNS probes poll bounded propagation instead of failing on the first stale answer'
  local out err rc

  # dig answers inconsistently twice before converging; the DoH resolver
  # serves NXDOMAIN twice before the record propagates. Both must be retried.
  INSTALLER_TMPDIR="$TEST_TMP/cf-probe-poll"
  mkdir -p "$INSTALLER_TMPDIR"
  out="$TEST_TMP/cf-probe-poll.out"; err="$TEST_TMP/cf-probe-poll.err"
  if ! (
    cf_mock_prepare_common_inputs
    sleep() { :; }
    dig() {
      local count_file="$INSTALLER_TMPDIR/dig-count"
      local count=0
      [[ -f $count_file ]] && count=$(cat "$count_file")
      count=$((count + 1))
      printf '%s' "$count" >"$count_file"
      if ((count <= 2)); then
        printf 'probe.example.com. 300 IN A 9.9.9.9\n'
      else
        printf 'probe.example.com. 300 IN A 8.8.8.8\n'
      fi
    }
    curl() {
      cf_mock_curl_common_args "$@" || return 2
      case $CF_MOCK_URL in
        *'cloudflare-dns.com/dns-query?'*)
          local count_file="$INSTALLER_TMPDIR/doh-count"
          local count=0
          [[ -f $count_file ]] && count=$(cat "$count_file")
          count=$((count + 1))
          printf '%s' "$count" >"$count_file"
          if ((count <= 2)); then
            cf_mock_write_json '{"Status":3}'
          else
            cf_mock_write_json '{"Status":0,"Answer":[{"type":1,"data":"8.8.8.8"}]}'
          fi
          ;;
        *) printf 'unexpected curl URL: %s\n' "$CF_MOCK_URL" >&2; return 2 ;;
      esac
    }
    cloudflare_probe_dns_name_or_die probe.example.com false $'ada.ns.cloudflare.com'
    printf 'dig=%s doh=%s\n' "$(cat "$INSTALLER_TMPDIR/dig-count")" "$(cat "$INSTALLER_TMPDIR/doh-count")"
  ) >"$out" 2>"$err"; then
    test_fail "propagation polling probe failed: $(cat "$err")"
    return 1
  fi
  assert_content_line "$(cat "$out")" 'dig=3 doh=3' || return 1

  # Persistent NXDOMAIN exhausts the bounded attempts and reproduces the
  # underlying validation failure exactly: same message, same exit status.
  INSTALLER_TMPDIR="$TEST_TMP/cf-probe-exhausted"
  mkdir -p "$INSTALLER_TMPDIR"
  out="$TEST_TMP/cf-probe-exhausted.out"; err="$TEST_TMP/cf-probe-exhausted.err"
  rc=0
  if (
    cf_mock_prepare_common_inputs
    sleep() { :; }
    dig() { printf 'probe.example.com. 300 IN A 8.8.8.8\n'; }
    curl() {
      cf_mock_curl_common_args "$@" || return 2
      case $CF_MOCK_URL in
        *'cloudflare-dns.com/dns-query?'*) cf_mock_write_json '{"Status":3}' ;;
        *) printf 'unexpected curl URL: %s\n' "$CF_MOCK_URL" >&2; return 2 ;;
      esac
    }
    cloudflare_probe_dns_name_or_die probe.example.com false $'ada.ns.cloudflare.com'
  ) >"$out" 2>"$err"; then
    :
  else
    rc=$?
  fi
  if ((rc == 0)); then
    test_fail 'persistently failing probe unexpectedly succeeded'
    return 1
  fi
  if [[ $rc != "$INSTALLER_EXIT_DATAERR" ]]; then
    test_fail "probe failure exit status changed: got $rc want $INSTALLER_EXIT_DATAERR"
    return 1
  fi
  if ! grep -Fq 'error[E_DNS_PROBE]: probe.example.com recursive resolution failed with DNS status 3 (public recursive probe)' "$err"; then
    test_fail "probe failure did not preserve exact error semantics: $(cat "$err")"
    return 1
  fi
}

run_mocked_updater_active_configure_flow() {
  command_exists() { [[ $1 == docker ]]; }
  preflight_platform_gate() { :; }
  preflight_all() { :; }
  postgres_volume_recovery_guard_or_die() { :; }
  compose_container_for_service() {
    [[ $1 == updater ]] && printf 'updater-ctr\n' || printf '\n'
  }
  installer_controlled_docker() {
    case ${1:-} in
      inspect) printf 'running\n' ;;
      exec) printf 'ACTIVE|RUNNING|job123|v1.2.4\n' ;;
    esac
  }
  detect_public_ipv4() { OPENFLARE_PUBLIC_IPV4=8.8.8.8; }
  cloudflare_validate_and_verify() { :; }
  cloudflare_zone_records_ssl_hook() { :; }
  ensure_exact_release_checkout() { :; }
  installer_main --non-interactive --dry-run --stage configure
}

test_updater_exclusion_active_interrupted_and_unknown() {
  test_begin 'installer excludes active updater jobs and fails closed when updater state is unknown'

  # No updater container in the fixed project means there is no actor that can
  # be mutating this checkout/env/compose state.
  if ! (
    command_exists() { [[ $1 == docker ]]; }
    compose_container_for_service() { printf '\n'; }
    installer_updater_exclusion_check
  ) 2>"$TEST_TMP/updater-none.err"; then
    test_fail "missing updater container blocked the installer: $(cat "$TEST_TMP/updater-none.err")"
    return 1
  fi

  # A running container whose status API reports no active job is safe to
  # proceed. The state query is a function seam; the docker-exec shape is
  # tested separately below.
  if ! (
    command_exists() { [[ $1 == docker ]]; }
    compose_container_for_service() { printf 'updater-ctr\n'; }
    installer_controlled_docker() {
      [[ ${1:-} == inspect ]] && printf 'running\n'
    }
    updater_query_job_state() { printf 'INACTIVE\n'; }
    installer_updater_exclusion_check
  ) 2>"$TEST_TMP/updater-inactive.err"; then
    test_fail "inactive updater blocked the installer: $(cat "$TEST_TMP/updater-inactive.err")"
    return 1
  fi

  for state_line in \
    'ACTIVE|RUNNING|job123|v1.2.4' \
    'ACTIVE|QUEUED|job124|v1.2.4'; do
    if (
      command_exists() { [[ $1 == docker ]]; }
      compose_container_for_service() { printf 'updater-ctr\n'; }
      installer_controlled_docker() {
        [[ ${1:-} == inspect ]] && printf 'running\n'
      }
      updater_query_job_state() { printf '%s\n' "$state_line"; }
      installer_updater_exclusion_check
    ) 2>"$TEST_TMP/updater-active.err"; then
      test_fail "active updater state unexpectedly passed: $state_line"
      return 1
    fi
    grep -Fq 'E_UPDATER_ACTIVE' "$TEST_TMP/updater-active.err" || {
      test_fail "active updater state did not fail with E_UPDATER_ACTIVE: $(cat "$TEST_TMP/updater-active.err")"
      return 1
    }
  done

  if (
    command_exists() { [[ $1 == docker ]]; }
    compose_container_for_service() { printf 'updater-ctr\n'; }
    installer_controlled_docker() {
      [[ ${1:-} == inspect ]] && printf 'running\n'
    }
    updater_query_job_state() { printf 'INTERRUPTED|job125|v1.2.4\n'; }
    installer_updater_exclusion_check
  ) 2>"$TEST_TMP/updater-interrupted.err"; then
    test_fail 'unacknowledged interrupted updater job unexpectedly passed'
    return 1
  fi
  grep -Fq 'E_UPDATER_INTERRUPTED' "$TEST_TMP/updater-interrupted.err" || {
    test_fail "interrupted updater job did not fail with E_UPDATER_INTERRUPTED: $(cat "$TEST_TMP/updater-interrupted.err")"
    return 1
  }

  # Unknown state is fail-closed in both probe-failure and malformed-output
  # shapes; there is no interactive override for a state the installer cannot
  # truthfully classify.
  for failure_shape in probe-fails probe-empty probe-garbage restarting; do
    if (
      command_exists() { [[ $1 == docker ]]; }
      compose_container_for_service() { printf 'updater-ctr\n'; }
      installer_controlled_docker() {
        if [[ $failure_shape == restarting ]]; then
          printf 'restarting\n'
        else
          printf 'running\n'
        fi
      }
      case $failure_shape in
        probe-fails) updater_query_job_state() { return 2; } ;;
        probe-empty) updater_query_job_state() { printf '\n'; } ;;
        probe-garbage) updater_query_job_state() { printf 'not-a-state\n'; } ;;
        *) updater_query_job_state() { printf 'INACTIVE\n'; } ;;
      esac
      installer_updater_exclusion_check
    ) 2>"$TEST_TMP/updater-unknown.err"; then
      test_fail "unknown updater state unexpectedly passed: $failure_shape"
      return 1
    fi
    grep -Fq 'E_UPDATER_STATE_UNKNOWN' "$TEST_TMP/updater-unknown.err" || {
      test_fail "unknown updater state $failure_shape did not fail closed: $(cat "$TEST_TMP/updater-unknown.err")"
      return 1
    }
  done

  # The real query enters the updater container and uses the container-local
  # secret file. It must never serialize a host-side token into docker argv.
  local docker_args="$TEST_TMP/updater-docker-exec.args"
  if ! (
    installer_controlled_docker() {
      printf '%s\n' "$*" >"$docker_args"
      printf 'INACTIVE\n'
    }
    updater_query_job_state updater-ctr >/dev/null
  ); then
    test_fail 'updater query wrapper failed with mocked docker exec'
    return 1
  fi
  assert_eq exec "$(sed -n '1p' "$docker_args")" 'updater query uses docker exec' || return 1
  assert_eq updater-ctr "$(sed -n '2p' "$docker_args")" 'updater query targets the updater container' || return 1
  assert_eq node "$(sed -n '3p' "$docker_args")" 'updater query uses node' || return 1
  assert_eq -e "$(sed -n '4p' "$docker_args")" 'updater query passes an eval script' || return 1
  grep -Fq '/run/secrets/openflare_updater_token' "$docker_args" || {
    test_fail 'updater probe does not read the container-local token secret'
    return 1
  }
  if grep -Fq 'updater-secret-value-0123456789' "$docker_args"; then
    test_fail 'updater token value leaked into docker exec argv'
    return 1
  fi

  # Flow integration negative control: without the post-preflight hook this
  # same mocked configure rehearsal would continue, so E_UPDATER_ACTIVE proves
  # installer_main actually performs the exclusion check before mutations.
  set_valid_inputs
  use_isolated_install_paths updater-flow
  if ( run_mocked_updater_active_configure_flow ) >"$TEST_TMP/updater-flow.out" \
      2>"$TEST_TMP/updater-flow.err"; then
    test_fail 'installer flow unexpectedly proceeded during an active updater job'
    return 1
  fi
  grep -Fq 'E_UPDATER_ACTIVE' "$TEST_TMP/updater-flow.err" || {
    test_fail "installer flow did not surface the active-updater error: $(cat "$TEST_TMP/updater-flow.err")"
    return 1
  }
  set_valid_inputs
}

test_compose_wait_state_machine() {
  test_begin 'compose wait accepts exited-zero init tasks and fails nonzero ones'
  use_isolated_install_paths composewait

  # Mock seam: two services, plane (long-running) and silo-init (one-shot).
  # The one-shot has already exited by the time the wait loop evaluates it.
  mock_wait_environment() {
    compose_command() { printf 'plane\nsilo-init\n'; }
    compose_container_for_service() { printf 'ctr-%s\n' "$1"; }
    compose_print_failure_diagnostics() { :; }
    installer_controlled_docker() {
      local fmt=${3:-} ctr=${4:-}
      local state health exit_code
      case $ctr in
        ctr-silo-init)
          state=$MOCK_SILO_STATE; health=''; exit_code=$MOCK_SILO_EXIT ;;
        *)
          state=running; health=healthy; exit_code=0 ;;
      esac
      case $fmt in
        '{{.State.Status}}') printf '%s\n' "$state" ;;
        '{{if .State.Health}}{{.State.Health.Status}}{{end}}') printf '%s\n' "$health" ;;
        '{{.State.ExitCode}}') printf '%s\n' "$exit_code" ;;
      esac
    }
  }

  # Case A: silo-init exited 0 before evaluation — the wait must succeed.
  if ! (
    mock_wait_environment
    MOCK_SILO_STATE=exited MOCK_SILO_EXIT=0
    COMPOSE_WAIT_TIMEOUT_SECONDS=10
    compose_wait_for_stack_or_die
  ) 2>"$TEST_TMP/wait-a.err"; then
    test_fail "exited-zero one-shot task failed the wait: $(cat "$TEST_TMP/wait-a.err")"
    return 1
  fi

  # Case B: silo-init exits nonzero — the wait must fail fast and name it.
  if (
    mock_wait_environment
    MOCK_SILO_STATE=exited MOCK_SILO_EXIT=1
    COMPOSE_WAIT_TIMEOUT_SECONDS=10
    compose_wait_for_stack_or_die
  ) 2>"$TEST_TMP/wait-b.err"; then
    test_fail 'nonzero one-shot exit unexpectedly passed the wait'
    return 1
  fi
  grep -Fq 'E_COMPOSE_UP' "$TEST_TMP/wait-b.err" || {
    test_fail "nonzero one-shot exit did not fail with E_COMPOSE_UP: $(cat "$TEST_TMP/wait-b.err")"
    return 1
  }
  grep -Fq 'silo-init' "$TEST_TMP/wait-b.err" || {
    test_fail "failure does not name the failed one-shot service: $(cat "$TEST_TMP/wait-b.err")"
    return 1
  }

  # Case C: a long-running service that exits is a failure even with code 0.
  if (
    mock_wait_environment
    MOCK_SILO_STATE=exited MOCK_SILO_EXIT=0
    COMPOSE_WAIT_TIMEOUT_SECONDS=10
    installer_controlled_docker() {
      local fmt=${3:-} ctr=${4:-}
      case $fmt in
        '{{.State.Status}}') printf 'exited\n' ;;
        '{{if .State.Health}}{{.State.Health.Status}}{{end}}') printf '\n' ;;
        '{{.State.ExitCode}}') printf '0\n' ;;
      esac
    }
    compose_wait_for_stack_or_die
  ) 2>"$TEST_TMP/wait-c.err"; then
    test_fail 'exited long-running service unexpectedly passed the wait'
    return 1
  fi
  grep -Fq 'plane' "$TEST_TMP/wait-c.err" || {
    test_fail "failure does not name the exited long-running service: $(cat "$TEST_TMP/wait-c.err")"
    return 1
  }
}

test_compose_feature_removal_and_traefik_recreate() {
  test_begin 'disabled feature containers are removed and static change force-recreates traefik'
  set_valid_inputs
  INSTALLER_DRY_RUN=0
  use_isolated_install_paths featremove

  # P1-6: disabling a feature must stop its running container even though the
  # compose model simply drops the profile.
  local log="$TEST_TMP/docker-calls.log"
  if ! (
    OPENFLARE_ENABLE_UPDATER=0
    OPENFLARE_ENABLE_GIT_DEPLOY=1
    compose_container_for_service() {
      case $1 in updater) printf 'ctr-updater\n' ;; *) printf '\n' ;; esac
    }
    installer_controlled_docker() {
      local joined='' a
      for a in "$@"; do joined+=${joined:+ }$a; done
      printf '%s\n' "$joined" >>"$TEST_TMP/docker-calls.log"
    }
    compose_remove_disabled_feature_services_or_die
  ); then
    test_fail 'feature removal errored'
    return 1
  fi
  grep -Fq 'rm -f -- ctr-updater' "$log" || {
    test_fail "disabled updater container was not force-removed: $(cat "$log" 2>/dev/null)"
    return 1
  }

  # Enabled features are never touched.
  : >"$log"
  if ! (
    OPENFLARE_ENABLE_UPDATER=1
    OPENFLARE_ENABLE_GIT_DEPLOY=1
    OPENFLARE_ENABLE_CONTAINERS=1
    compose_container_for_service() { printf 'ctr-%s\n' "$1"; }
    installer_controlled_docker() {
      local joined='' a
      for a in "$@"; do joined+=${joined:+ }$a; done
      printf '%s\n' "$joined" >>"$TEST_TMP/docker-calls.log"
    }
    compose_remove_disabled_feature_services_or_die
  ); then
    test_fail 'feature removal errored for enabled features'
    return 1
  fi
  # With containers on, the remaining removals are the disabled builds
  # profile (the runner is stopped gracefully before removal), the retired
  # plane-loopback and the Standalone runner, gateway and TCP ingress
  # (Standalone stays off).
  [[ $(cat "$log") == $'stop --time 50 -- ctr-build-runner\nrm -- ctr-build-runner\nrm -f -- ctr-build-registry\nrm -f -- ctr-build-registry-upstream\nrm -f -- ctr-plane-loopback\nrm -f -- ctr-of-container-runner\nrm -f -- ctr-of-container-gateway\nrm -f -- ctr-of-tcp-ingress\nrm -f -- ctr-worker-tcp-ingress' ]] || {
    test_fail "enabled feature containers were touched: $(cat "$log")"
    return 1
  }

  # P1-5: a static config content change force-recreates only traefik.
  : >"$log"
  if ! (
    INSTALLER_TRAEFIK_STATIC_CHANGED=1
    INSTALLER_DRY_RUN=0
    compose_container_for_service() { printf 'ctr-traefik\n'; }
    compose_command() {
      local joined='' a
      for a in "$@"; do joined+=${joined:+ }$a; done
      printf 'compose %s\n' "$joined" >>"$TEST_TMP/docker-calls.log"
    }
    compose_recreate_traefik_if_static_changed_or_die
  ); then
    test_fail 'traefik recreate errored'
    return 1
  fi
  grep -Fq -- 'up -d --force-recreate --no-deps traefik' "$log" || {
    test_fail "traefik was not force-recreated after static change: $(cat "$log" 2>/dev/null)"
    return 1
  }

  # Unchanged static content never recreates.
  : >"$log"
  if ! (
    INSTALLER_TRAEFIK_STATIC_CHANGED=0
    compose_container_for_service() { printf 'ctr-traefik\n'; }
    compose_command() {
      local joined='' a
      for a in "$@"; do joined+=${joined:+ }$a; done
      printf 'compose %s\n' "$joined" >>"$TEST_TMP/docker-calls.log"
    }
    compose_recreate_traefik_if_static_changed_or_die
  ); then
    test_fail 'unchanged static content errored'
    return 1
  fi
  [[ ! -s $log ]] || {
    test_fail "traefik recreated without a static content change: $(cat "$log")"
    return 1
  }
}

test_dry_run_never_chowns_secret_files() {
  test_begin 'dry-run secret writes never invoke chown'
  use_isolated_install_paths drychown
  mkdir -p "$OPENFLARE_CONFIG_ROOT/secrets"

  # Fresh install rehearsal: the file does not exist. chown is shadowed by a
  # shell function so any invocation is recorded — shell functions take
  # precedence over the binary inside the test subshell.
  if ! (
    INSTALLER_DRY_RUN=1
    SECRET_POSTGRES_PASSWORD='dry-run-password'
    chown() { printf 'chown %s\n' "$*" >>"$TEST_TMP/chown.log"; }
    write_database_url_secret_file
  ) 2>"$TEST_TMP/drychown.err"; then
    test_fail "dry-run secret write failed: $(cat "$TEST_TMP/drychown.err")"
    return 1
  fi
  [[ ! -e $TEST_TMP/chown.log ]] || {
    test_fail "dry-run invoked chown on a fresh install rehearsal: $(cat "$TEST_TMP/chown.log")"
    return 1
  }

  # Existing-credential rehearsal: a pre-seeded file must keep its metadata
  # untouched through the dry run.
  printf 'postgresql://of:dry-run-password@postgres:5432/of_plane' >"$OPENFLARE_CONFIG_ROOT/secrets/database_url"
  chmod 0600 "$OPENFLARE_CONFIG_ROOT/secrets/database_url"
  local before after
  before=$(file_mode "$OPENFLARE_CONFIG_ROOT/secrets/database_url")
  if ! (
    INSTALLER_DRY_RUN=1
    SECRET_POSTGRES_PASSWORD='dry-run-password'
    chown() { printf 'chown %s\n' "$*" >>"$TEST_TMP/chown.log"; }
    write_database_url_secret_file
  ) 2>"$TEST_TMP/drychown2.err"; then
    test_fail "dry-run rewrite rehearsal failed: $(cat "$TEST_TMP/drychown2.err")"
    return 1
  fi
  [[ ! -e $TEST_TMP/chown.log ]] || {
    test_fail "dry-run invoked chown with an existing credential: $(cat "$TEST_TMP/chown.log")"
    return 1
  }
  after=$(file_mode "$OPENFLARE_CONFIG_ROOT/secrets/database_url")
  [[ $before == "$after" ]] || {
    test_fail "dry-run altered secret file mode: $before -> $after"
    return 1
  }
}

test_public_ip_consensus_detection() {
  test_begin 'public IPv4 consensus detection is noise-free and detects ambiguity'
  INSTALLER_DRY_RUN=0

  # Consensus case: every endpoint agrees. The arithmetic comparison must not
  # emit bash syntax noise (string values are not arithmetic expressions) and
  # the detected value must win.
  local out err rc
  out=$(
    OPENFLARE_PUBLIC_IPV4=''
    fetch_public_ipv4_endpoint() { printf '1.1.1.1\n'; }
    assert_not_unacknowledged_nat() { return 0; }
    detect_public_ipv4 2>/"$TEST_TMP/consensus.err"
    printf 'ip=%s source=%s' "$OPENFLARE_PUBLIC_IPV4" "$INSTALLER_PUBLIC_IPV4_SOURCE"
  )
  [[ $out == *'ip=1.1.1.1'* && $out == *'source=detected'* ]] || {
    test_fail "consensus detection did not detect the agreed address: $out"
    return 1
  }
  if [[ -s $TEST_TMP/consensus.err ]]; then
    test_fail "consensus detection emitted stderr noise: $(cat "$TEST_TMP/consensus.err")"
    return 1
  fi

  # No-consensus case: three distinct answers must fail closed with
  # E_PUBLIC_IP rather than picking an arbitrary winner. (A perfect tie is
  # impossible with three endpoints, so distinctness is the fail-closed path
  # that also exercises the arithmetic comparison branch.)
  (
    OPENFLARE_PUBLIC_IPV4=''
    fetch_public_ipv4_endpoint() {
      case $1 in
        *ipify*)     printf '%s\n' '1.1.1.1' ;;
        *icanhazip*) printf '%s\n' '8.8.8.8' ;;
        *)           printf '%s\n' '9.9.9.9' ;;
      esac
    }
    assert_not_unacknowledged_nat() { return 0; }
    detect_public_ipv4
  ) 2>"$TEST_TMP/ambiguous.err" && rc=0 || rc=$?
  [[ $rc -ne 0 ]] || {
    test_fail 'no-consensus detection unexpectedly succeeded'
    return 1
  }
  grep -q 'E_PUBLIC_IP' "$TEST_TMP/ambiguous.err" || {
    test_fail "no-consensus failure is not the public-IP error: $(cat "$TEST_TMP/ambiguous.err")"
    return 1
  }
  if grep -q 'syntax error' "$TEST_TMP/ambiguous.err"; then
    test_fail "no-consensus detection emitted arithmetic syntax noise: $(cat "$TEST_TMP/ambiguous.err")"
    return 1
  fi
}

test_installer_forces_deterministic_locale() {
  test_begin 'installer forces a deterministic locale before input validation'
  # glibc UTF-8 locales (notably en_US.UTF-8) order punctuation through
  # collation rather than byte value, silently corrupting bracket ranges like
  # [!-~] in the input validators. macOS/BSD libc and C.UTF-8 CI images never
  # reproduce it, so this is a static contract: install.sh must export
  # LC_ALL=C before sourcing any lib that validates input.
  local entry=$INSTALLER_ROOT/install.sh
  local export_line source_line
  export_line=$(grep -n '^export LC_ALL=C$' "$entry" 2>/dev/null | head -1 | cut -d: -f1 || true)
  [[ -n $export_line ]] || {
    test_fail 'install.sh does not export LC_ALL=C'
    return 1
  }
  source_line=$(grep -n '^\. ' "$entry" 2>/dev/null | head -1 | cut -d: -f1 || true)
  if [[ -n $source_line && $export_line -gt $source_line ]]; then
    test_fail 'LC_ALL=C export appears after the first lib sourcing'
    return 1
  fi
}

test_release_checkout_normalizes_permissions() {
  test_begin 'checkout permission normalization covers git-tracked content only and never untracked secrets'
  # The installer runs with umask 077, so a fresh git clone leaves files
  # mode 600 and directories 700. Non-root container users (worker-dns et
  # al.) bind-mount checkout content and fail with permission denied. But
  # the checkout is not exclusively public content: legacy migrations leave
  # an untracked mode-0600 .env with master secrets and untracked
  # .aio-config/secrets material inside it. Normalization must reach every
  # tracked file and its parent directories while leaving untracked content
  # byte-for-byte untouched.
  use_isolated_install_paths permnorm
  INSTALLER_TMPDIR="$TEST_TMP/permnorm-work"
  mkdir -p "$INSTALLER_TMPDIR"
  git init -q "$OPENFLARE_INSTALL_DIR"

  (
    umask 077
    mkdir -p "$OPENFLARE_INSTALL_DIR/nested/deep"
    printf 'public\n' >"$OPENFLARE_INSTALL_DIR/tracked.txt"
    printf 'public\n' >"$OPENFLARE_INSTALL_DIR/nested/name with space.txt"
    printf 'public\n' >"$OPENFLARE_INSTALL_DIR/nested/deep/tracked.sh"
    chmod 700 "$OPENFLARE_INSTALL_DIR/nested/deep/tracked.sh"
    printf 'master-secret\n' >"$OPENFLARE_INSTALL_DIR/.env"
    chmod 600 "$OPENFLARE_INSTALL_DIR/.env"
    mkdir -p "$OPENFLARE_INSTALL_DIR/.aio-config/secrets"
    printf 'postgresql://secret\n' >"$OPENFLARE_INSTALL_DIR/.aio-config/secrets/database_url"
    chmod 600 "$OPENFLARE_INSTALL_DIR/.aio-config/secrets/database_url"
  )
  # A tracked symlink into untracked secret material must not become a chmod
  # vector: symlinks carry no permission bits of their own.
  ln -s .env "$OPENFLARE_INSTALL_DIR/tracked-link"
  git -C "$OPENFLARE_INSTALL_DIR" add tracked.txt 'nested/name with space.txt' nested/deep/tracked.sh tracked-link
  git -C "$OPENFLARE_INSTALL_DIR" -c user.name=Test -c user.email=test@example.com commit -qm fixture

  release_normalize_checkout_permissions_or_die

  assert_eq 644 "$(file_mode "$OPENFLARE_INSTALL_DIR/tracked.txt")" 'tracked file is world-readable' || return 1
  assert_eq 644 "$(file_mode "$OPENFLARE_INSTALL_DIR/nested/name with space.txt")" 'tracked file with whitespace in its name is world-readable' || return 1
  assert_eq 755 "$(file_mode "$OPENFLARE_INSTALL_DIR/nested/deep/tracked.sh")" 'tracked executable keeps its execute bit' || return 1
  assert_eq 755 "$(file_mode "$OPENFLARE_INSTALL_DIR/nested")" 'tracked parent directory is traversable' || return 1
  assert_eq 755 "$(file_mode "$OPENFLARE_INSTALL_DIR/nested/deep")" 'nested tracked parent directory is traversable' || return 1
  assert_eq 755 "$(file_mode "$OPENFLARE_INSTALL_DIR")" 'checkout top-level directory is traversable' || return 1
  assert_eq 600 "$(file_mode "$OPENFLARE_INSTALL_DIR/.env")" 'untracked secret env keeps mode 0600' || return 1
  assert_eq 700 "$(file_mode "$OPENFLARE_INSTALL_DIR/.aio-config")" 'untracked secret directory is not opened' || return 1
  assert_eq 700 "$(file_mode "$OPENFLARE_INSTALL_DIR/.aio-config/secrets")" 'untracked nested secret directory is not opened' || return 1
  assert_eq 600 "$(file_mode "$OPENFLARE_INSTALL_DIR/.aio-config/secrets/database_url")" 'untracked database_url secret keeps mode 0600' || return 1
  [[ -L $OPENFLARE_INSTALL_DIR/tracked-link ]] || {
    test_fail 'tracked symlink was replaced during normalization'
    return 1
  }

  # Enumeration failure is fail-closed: a non-checkout must die rather than
  # fall back to any recursive normalization.
  local not_a_repo="$TEST_TMP/permnorm-not-a-repo"
  mkdir -p "$not_a_repo"
  printf 'secret\n' >"$not_a_repo/untracked-secret"
  chmod 600 "$not_a_repo/untracked-secret"
  local saved_install_dir=$OPENFLARE_INSTALL_DIR
  OPENFLARE_INSTALL_DIR=$not_a_repo
  expect_failure_with 'E_CHECKOUT' release_normalize_checkout_permissions_or_die || return 1
  OPENFLARE_INSTALL_DIR=$saved_install_dir
  assert_eq 600 "$(file_mode "$not_a_repo/untracked-secret")" 'failed enumeration changed no permissions' || return 1

  # Static contract: the normalization must run inside the checkout flow
  # after the exact tag checkout completes, and no recursive chmod fallback
  # may survive anywhere in the release module.
  local flow
  flow=$(sed -n '/release_fetch_tag_or_die/,/exact release checkout ready/p' "$INSTALLER_ROOT/install/lib/release.sh")
  [[ $flow == *'release_normalize_checkout_permissions_or_die'* ]] || {
    test_fail 'checkout flow does not invoke the tracked-only permission normalization'
    return 1
  }
  if grep -q 'chmod -R' "$INSTALLER_ROOT/install/lib/release.sh"; then
    test_fail 'release module still contains a recursive chmod'
    return 1
  fi
}

test_git_network_operations_are_bounded_and_noninteractive() {
  test_begin 'release git network operations are noninteractive, stall-bounded, and wall-clock-bounded'
  local rc=0
  ( trap - EXIT; installer_exec_with_timeout 1 sh -c 'sleep 5' ) >/dev/null 2>&1 || rc=$?
  assert_eq 124 "$rc" 'timeout helper returns the conventional timeout status' || return 1

  # A BusyBox-shaped timeout applet must not be trusted for the 124 contract:
  # if it is used here it exits 143 immediately, while the Python fallback is
  # expected to enforce the one-second deadline itself and return 124.
  if command_exists python3; then
    local timeout_python_bin="$TEST_TMP/timeout-python-bin"
    mkdir -p "$timeout_python_bin"
    ln -s "$(command -v python3)" "$timeout_python_bin/python3"
    ln -s "$(command -v sh)" "$timeout_python_bin/sh"
    cat >"$timeout_python_bin/timeout" <<'EOF_BUSYBOX_TIMEOUT'
#!/bin/sh
if [ "${1:-}" = '--version' ]; then
  echo 'timeout: unrecognized option: version'
  exit 1
fi
exit 143
EOF_BUSYBOX_TIMEOUT
    chmod 755 "$timeout_python_bin/timeout"
    rc=0
    (
      trap - EXIT
      PATH=$timeout_python_bin installer_exec_with_timeout 1 sh -c 'while :; do :; done'
    ) >/dev/null 2>&1 || rc=$?
    assert_eq 124 "$rc" 'non-GNU timeout applets are bypassed for a bounded interpreter fallback' || return 1
  fi

  local fakebin="$TEST_TMP/fake-git-bin"
  local git_log="$TEST_TMP/fake-git.log"
  mkdir -p "$fakebin"
  cat >"$fakebin/git" <<'EOF_FAKE_GIT'
#!/bin/sh
{
  printf 'terminal=%s\n' "${GIT_TERMINAL_PROMPT-unset}"
  printf 'gitaskpass=%s\n' "${GIT_ASKPASS-unset}"
  printf 'sshaskpass=%s\n' "${SSH_ASKPASS-unset}"
  printf 'ssh=%s\n' "${GIT_SSH_COMMAND-unset}"
  printf 'args='
  for arg in "$@"; do
    printf '<%s>' "$arg"
  done
  printf '\n'
} >>"${FAKE_GIT_LOG:?}"
EOF_FAKE_GIT
  chmod 755 "$fakebin/git"
  (
    export PATH="$fakebin:$PATH"
    export FAKE_GIT_LOG=$git_log
    release_git_network_exec -C /tmp fetch origin refs/tags/v1.2.3:refs/tags/v1.2.3
  ) >/dev/null 2>&1 || {
    test_fail 'fake bounded git invocation failed'
    return 1
  }
  grep -Fqx 'terminal=0' "$git_log" || {
    test_fail 'git credential prompting was not disabled'; return 1; }
  grep -Fqx 'gitaskpass=' "$git_log" || {
    test_fail 'Git askpass prompting was not disabled'; return 1; }
  grep -Fqx 'sshaskpass=' "$git_log" || {
    test_fail 'SSH askpass prompting was not disabled'; return 1; }
  grep -Fqx 'ssh=ssh -o BatchMode=yes' "$git_log" || {
    test_fail 'SSH batch mode was not enabled for git network operations'; return 1; }
  grep -Fq 'args=<-c><credential.interactive=false><-c><http.lowSpeedLimit=1><-c><http.lowSpeedTime=30><-C></tmp><fetch>' "$git_log" || {
    test_fail "git noninteractive credential or low-speed stall bounds missing from invocation: $(cat "$git_log")"; return 1; }

  grep -Fq 'release_git_network_exec -C "$OPENFLARE_INSTALL_DIR" fetch' "$INSTALLER_ROOT/install/lib/release.sh" || {
    test_fail 'release fetch does not use the bounded network wrapper'; return 1; }
  grep -Fq 'release_git_network_exec clone --no-checkout' "$INSTALLER_ROOT/install/lib/release.sh" || {
    test_fail 'release clone does not use the bounded network wrapper'; return 1; }
  grep -Fq 'release_git_network_exec -C "$OPENFLARE_INSTALL_DIR" checkout --detach' "$INSTALLER_ROOT/install/lib/release.sh" || {
    test_fail 'partial-clone checkout backfill does not use the bounded network wrapper'; return 1; }
}

test_exact_release_checkout() {
  test_begin 'exact release checkout uses tags and rejects tracked modifications'
  INSTALLER_DRY_RUN=0
  local remote="$TEST_TMP/remote-repo"
  local checkout="$TEST_TMP/release-checkout"
  mkdir -p "$remote"
  git -C "$remote" init -q
  printf 'one\n' >"$remote/file.txt"
  git -C "$remote" add file.txt
  git -C "$remote" -c user.name=Test -c user.email=test@example.com commit -qm initial
  git -C "$remote" -c user.name=Test -c user.email=test@example.com tag -a v1.2.3 -m release
  printf 'two\n' >"$remote/file.txt"
  git -C "$remote" add file.txt
  git -C "$remote" -c user.name=Test -c user.email=test@example.com commit -qm later

  OPENFLARE_REPO_URL=$remote
  OPENFLARE_INSTALL_DIR=$checkout
  OPENFLARE_VERSION=v1.2.3
  ensure_exact_release_checkout
  local head target
  head=$(git -C "$checkout" rev-parse HEAD)
  target=$(git -C "$remote" rev-parse 'refs/tags/v1.2.3^{commit}')
  assert_eq "$target" "$head" 'HEAD equals tag commit' || return 1
  assert_eq one "$(cat "$checkout/file.txt")" 'tag content checked out' || return 1

  printf 'untracked\n' >"$checkout/untrusted-artifact"
  chmod 600 "$checkout/untrusted-artifact"
  ensure_exact_release_checkout
  # The repeat-install normalization pass must open up tracked content for
  # non-root container users while leaving the untracked artifact exactly as
  # restrictive as the operator left it.
  assert_eq 644 "$(file_mode "$checkout/file.txt")" 'tracked checkout file is world-readable after repeat install' || return 1
  assert_eq 600 "$(file_mode "$checkout/untrusted-artifact")" 'untracked artifact keeps mode 0600 after repeat install' || return 1

  printf 'dirty\n' >"$checkout/file.txt"
  expect_failure_with 'E_CHECKOUT_DIRTY' ensure_exact_release_checkout || return 1

  # A pre-existing plaintext HTTP origin must never be canonicalized into the
  # equivalent HTTPS repository and then used for the release fetch.
  local http_checkout="$TEST_TMP/http-origin-checkout"
  git clone -q "$remote" "$http_checkout"
  git -C "$http_checkout" remote set-url origin http://git.example.com/becool/openflare-control.git
  OPENFLARE_REPO_URL=https://git.example.com/becool/openflare-control.git
  OPENFLARE_INSTALL_DIR=$http_checkout
  expect_failure_with 'plaintext HTTP' ensure_exact_release_checkout || return 1

  # Secure spelling differences for the same repository remain equivalent.
  git -C "$http_checkout" remote set-url origin git@git.example.com:becool/openflare-control.git
  release_verify_remote_or_die
  git -C "$http_checkout" remote set-url origin ssh://git@git.example.com/becool/openflare-control.git
  release_verify_remote_or_die

  # A source-shaped non-git directory is interrupted-clone evidence. It is
  # quarantined (never deleted), then a fresh checkout is built at the real
  # target. Operator material survives in the sibling quarantine directory.
  OPENFLARE_REPO_URL=$remote
  local partial="$TEST_TMP/partial-clone"
  mkdir -p "$partial/scripts" "$partial/apps"
  printf 'compose\n' >"$partial/docker-compose.all-in-one.yml"
  printf 'operator-data\n' >"$partial/keep-me"
  OPENFLARE_INSTALL_DIR=$partial
  ensure_exact_release_checkout
  git -C "$partial" rev-parse --is-inside-work-tree >/dev/null 2>&1 || {
    test_fail 'interrupted clone was not rebuilt as a usable checkout'; return 1; }
  local quarantine_count=0 quarantined='' candidate
  for candidate in "$TEST_TMP/.partial-clone.incomplete-clone."*; do
    [[ -d $candidate ]] || continue
    if [[ -f $candidate/keep-me ]]; then
      quarantined=$candidate
      quarantine_count=$((quarantine_count + 1))
    fi
  done
  assert_eq 1 "$quarantine_count" 'interrupted clone was quarantined exactly once' || return 1
  assert_eq operator-data "$(cat "$quarantined/keep-me")" 'partial clone operator contents were preserved' || return 1

  # A corrupt .git is the other interrupted-clone shape and receives the same
  # non-destructive quarantine-and-rebuild treatment.
  local corrupt="$TEST_TMP/corrupt-clone"
  mkdir -p "$corrupt/.git"
  printf 'corrupt\n' >"$corrupt/.git/HEAD"
  OPENFLARE_INSTALL_DIR=$corrupt
  ensure_exact_release_checkout
  git -C "$corrupt" rev-parse --is-inside-work-tree >/dev/null 2>&1 || {
    test_fail 'corrupt clone was not rebuilt as a usable checkout'; return 1; }

  # A failed initial clone cleans its private staging directory and leaves the
  # configured target absent, so the retry starts from a publishable path.
  local failed_target="$TEST_TMP/failed-target"
  OPENFLARE_REPO_URL="$TEST_TMP/no-such-remote"
  OPENFLARE_INSTALL_DIR=$failed_target
  expect_failure_with 'unable to clone release repository' ensure_exact_release_checkout || return 1
  [[ ! -e $failed_target && ! -L $failed_target ]] || {
    test_fail 'failed clone poisoned the configured target path'
    return 1
  }
  if compgen -G "$TEST_TMP/.failed-target.clone.*" >/dev/null; then
    test_fail 'failed clone left private staging debris behind'
    return 1
  fi
}


test_config_root_exclusive_dir_contract() {
  test_begin 'config layout validates existing directory owner/mode and never chmods shared pre-existing directories'
  set_valid_inputs
  use_isolated_install_paths config-contract
  INSTALLER_DRY_RUN=0

  prepare_config_layout
  assert_eq 770 "$(file_mode "$OPENFLARE_CONFIG_ROOT")" 'fresh config root mode' || return 1
  assert_eq 750 "$(file_mode "$OPENFLARE_CONFIG_ROOT/secrets")" 'fresh secrets directory mode' || return 1
  assert_eq 775 "$(file_mode "$OPENFLARE_CONFIG_ROOT/config")" 'fresh generated config directory mode' || return 1
  assert_eq 750 "$(file_mode "$OPENFLARE_CONFIG_ROOT/acme-ca")" 'fresh ACME CA directory mode' || return 1
  assert_eq 775 "$(file_mode "$OPENFLARE_TRAEFIK_DYNAMIC_DIR")" 'fresh Traefik dynamic directory mode' || return 1
  prepare_config_layout

  use_isolated_install_paths shared-config-root
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  chmod 755 "$OPENFLARE_CONFIG_ROOT"
  expect_failure_with 'must be mode 0770' prepare_config_layout || return 1
  assert_eq 755 "$(file_mode "$OPENFLARE_CONFIG_ROOT")" 'shared config-root mode was not chmodded' || return 1

  use_isolated_install_paths drifted-secret-dir
  mkdir -p "$OPENFLARE_CONFIG_ROOT/secrets"
  chmod 770 "$OPENFLARE_CONFIG_ROOT"
  chmod 755 "$OPENFLARE_CONFIG_ROOT/secrets"
  expect_failure_with 'config secrets directory must be mode 0750' prepare_config_layout || return 1
  assert_eq 755 "$(file_mode "$OPENFLARE_CONFIG_ROOT/secrets")" 'drifted secrets directory mode was not chmodded' || return 1

  # Ownership is independent evidence from mode. The mock is subshell-scoped
  # through expect_failure_with and lets the no-root harness exercise the same
  # rule production applies for root-owned directories.
  use_isolated_install_paths owner-contract
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  chmod 700 "$OPENFLARE_CONFIG_ROOT"
  owner_mismatch_validation() {
    directory_owner_uid() { printf '999999\n'; }
    validate_existing_exclusive_dir_or_die "$OPENFLARE_CONFIG_ROOT" 0700 'config root'
  }
  expect_failure_with 'E_CONFIG_OWNERSHIP' owner_mismatch_validation || return 1
  expect_failure_with 'owner uid 999999' owner_mismatch_validation || return 1

  use_isolated_install_paths workspace-contract
  OPENFLARE_ENABLE_GIT_DEPLOY=1
  OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE="$TEST_TMP/workspace-contract/workspace"
  mkdir -p "$OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE"
  chmod 755 "$OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE"
  expect_failure_with 'git runner workspace must be mode 0700' prepare_git_runner_workspace || return 1
  assert_eq 755 "$(file_mode "$OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE")" 'pre-existing workspace mode was not chmodded' || return 1
  chmod 700 "$OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE"
  prepare_git_runner_workspace
  assert_eq 700 "$(file_mode "$OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE")" 'compliant pre-existing workspace accepted unchanged' || return 1

  # Dry-run can inspect an existing path but must not create a missing one.
  use_isolated_install_paths config-contract-dry
  INSTALLER_DRY_RUN=1
  prepare_config_layout
  [[ ! -e $OPENFLARE_CONFIG_ROOT ]] || {
    test_fail 'dry-run created config root during exclusive-directory validation'
    return 1
  }
  INSTALLER_DRY_RUN=0
  set_valid_inputs
}

postgres_guard_with_mock_volume() {
  docker() { return 0; }
  installer_controlled_docker() {
    if [[ ${1:-} == volume && ${2:-} == ls ]]; then
      printf 'openflare-all-in-one_plane-db\n'
      return 0
    fi
    if [[ ${1:-} == volume && ${2:-} == inspect && -n ${POSTGRES_GUARD_MOUNTPOINT:-} ]]; then
      printf '%s\n' "$POSTGRES_GUARD_MOUNTPOINT"
      return 0
    fi
    return 1
  }
  postgres_volume_recovery_guard_or_die
}

test_postgres_volume_recovery_guard() {
  test_begin 'orphaned postgres volume fails closed unless persisted recovery material exists'
  set_valid_inputs
  use_isolated_install_paths postgres-guard
  INSTALLER_STAGE=install
  INSTALLER_LEGACY_SECRET_POSTGRES_PASSWORD=''
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  chmod 700 "$OPENFLARE_CONFIG_ROOT"
  rm -f -- "$OPENFLARE_ENV_FILE"
  local initialized_volume="$TEST_TMP/postgres-volume-initialized"
  local empty_volume="$TEST_TMP/postgres-volume-empty"
  mkdir -p "$initialized_volume" "$empty_volume"
  printf '16\n' >"$initialized_volume/PG_VERSION"
  POSTGRES_GUARD_MOUNTPOINT=$initialized_volume

  expect_failure_with 'E_POSTGRES_VOLUME_ORPHAN' postgres_guard_with_mock_volume || return 1
  expect_failure_with 'docker volume rm openflare-all-in-one_plane-db' postgres_guard_with_mock_volume || return 1

  # A verifiably empty volume is the safe first-install shape: postgres will
  # initialize it with the password generated by this run.
  POSTGRES_GUARD_MOUNTPOINT=$empty_volume
  if ! postgres_guard_with_mock_volume 2>"$TEST_TMP/postgres-guard-empty.err"; then
    test_fail "verifiably empty postgres volume blocked a fresh install: $(cat "$TEST_TMP/postgres-guard-empty.err")"
    return 1
  fi

  # If the mountpoint cannot be inspected, the guard must admit uncertainty
  # instead of silently treating the volume as safe.
  POSTGRES_GUARD_MOUNTPOINT="$TEST_TMP/postgres-volume-missing"
  expect_failure_with 'E_POSTGRES_VOLUME_UNKNOWN' postgres_guard_with_mock_volume || return 1
  POSTGRES_GUARD_MOUNTPOINT=$initialized_volume

  printf 'POSTGRES_PASSWORD=recovered-password\n' >"$OPENFLARE_ENV_FILE"
  if ! postgres_guard_with_mock_volume 2>"$TEST_TMP/postgres-guard-env.err"; then
    test_fail "persisted config-root password did not bypass the orphan guard: $(cat "$TEST_TMP/postgres-guard-env.err")"
    return 1
  fi

  rm -f -- "$OPENFLARE_ENV_FILE"
  INSTALLER_LEGACY_SECRET_POSTGRES_PASSWORD=legacy-password
  if ! postgres_guard_with_mock_volume 2>"$TEST_TMP/postgres-guard-legacy.err"; then
    test_fail "legacy recovered password did not bypass the orphan guard: $(cat "$TEST_TMP/postgres-guard-legacy.err")"
    return 1
  fi
  INSTALLER_LEGACY_SECRET_POSTGRES_PASSWORD=''

  # No volume means the first-install shape remains allowed even without an
  # env password; postgres will initialize the fresh volume with generated state.
  docker() { return 0; }
  installer_controlled_docker() { return 1; }
  if ! postgres_volume_recovery_guard_or_die 2>"$TEST_TMP/postgres-guard-none.err"; then
    test_fail "absent postgres volume blocked a fresh install: $(cat "$TEST_TMP/postgres-guard-none.err")"
    return 1
  fi
  POSTGRES_GUARD_MOUNTPOINT=''
  unset -f docker installer_controlled_docker 2>/dev/null || true
  set_valid_inputs
}


setup_edge_postcheck_mocks() {
  set_valid_inputs
  INSTALLER_DRY_RUN=0
  INSTALLER_EDGE_POST_CHECK_ATTEMPTS=2
  INSTALLER_EDGE_POST_CHECK_INTERVAL_SECONDS=0
  INSTALLER_TMPDIR="$TEST_TMP/edge-postcheck-work"
  mkdir -p "$INSTALLER_TMPDIR"
  SECRET_PLANE_ADMIN_TOKEN='plane-admin-token-0123456789abcdef'
  register_secret_value "$SECRET_PLANE_ADMIN_TOKEN"
  INSTALLER_CLOUDFLARE_EDGE_MODE=dns-only
  OPENFLARE_API_HOST=api.example.com
  OPENFLARE_PUBLIC_IPV4=8.8.8.8
  INSTALLER_EDGE_PROBE_RESIDUAL=''
  INSTALLER_EDGE_CHECK_ORIGIN_ONLY=0
  EDGE_MOCK_LOG="$TEST_TMP/edge-postcheck-calls.log"
  EDGE_MOCK_PUBLIC_CONSOLE_FAIL=0
  EDGE_MOCK_PROBE_HTTPS_FAIL=0
  EDGE_MOCK_API_STATUS=404
  EDGE_MOCK_DELETE_WORKER_FAIL=0
  EDGE_MOCK_CERT_EXACT_UNKNOWN=0
  : >"$EDGE_MOCK_LOG"

  edge_sleep() { :; }
  edge_host_has_public_ipv4() { return 0; }
  installer_controlled_docker() {
    case ${1:-} in
      ps)
        case "$*" in
          *'com.docker.compose.service=plane'*) printf 'plane-container\n' ;;
          *'com.docker.compose.service=traefik'*) printf 'traefik-container\n' ;;
          *) return 0 ;;
        esac
        ;;
      cp)
        printf '{"le":{"account":{}}}\n' >"$3"
        ;;
      logs)
        return 0
        ;;
      inspect)
        printf 'running\n'
        ;;
      port)
        case ${2:-} in
          plane-container) printf '127.0.0.1:8787\n[::1]:8787\n127.0.0.1:9999\n[::1]:9999\n' ;;
        esac
        ;;
      *)
        return 0
        ;;
    esac
  }
  edge_curl() {
    local method=GET out='' url='' resolve='' cacert='' status=000 body='' rc=0
    while (($#)); do
      case $1 in
        -o)
          out=$2; shift 2
          ;;
        -w)
          shift 2
          ;;
        -X)
          method=$2; shift 2
          ;;
        --cacert)
          cacert=$2; shift 2
          ;;
        --data-binary|-H|--connect-timeout|--max-time|--config)
          shift 2
          ;;
        --resolve)
          resolve=$2; shift 2
          ;;
        -*)
          shift
          ;;
        *)
          url=$1; shift
          ;;
      esac
    done
    if [[ $url == https://* && $cacert != */installer-acme-ca-bundle.pem ]]; then
      printf 'HTTPS edge probe missing installer ACME CA bundle: %s\n' "$url" >&2
      return 2
    fi
    printf '%s %s resolve=%s\n' "$method" "$url" "${resolve:-none}" >>"$EDGE_MOCK_LOG"

    case $url in
      http://127.0.0.1:8787/api/v1/teams)
        status=201; body='{"data":{"team":{}}}'
        ;;
      http://127.0.0.1:8787/api/v1/cells/local/workers)
        status=201; body='{"data":{"worker":{}}}'
        ;;
      http://127.0.0.1:8787/api/v1/cells/local/teams/*/workers/*/deploy-source)
        status=201; body='{"data":{"activated":true}}'
        ;;
      http://127.0.0.1:8787/api/v1/cells/local/teams/*/workers/*)
        if [[ $method == DELETE ]]; then
          if [[ $EDGE_MOCK_DELETE_WORKER_FAIL == 1 ]]; then
            status=500; body='{"error":"delete failed"}'
          else
            status=200; body='{"data":{"deleted":true}}'
          fi
        fi
        ;;
      http://127.0.0.1:8787/api/v1/teams/*)
        if [[ $method == DELETE ]]; then
          status=200; body='{"data":{"deleted":true}}'
        fi
        ;;
      https://console.example.com/console-healthz)
        if [[ $EDGE_MOCK_PUBLIC_CONSOLE_FAIL == 1 && -z $resolve ]]; then
          rc=7; status=000; body=''
        else
          status=200; body='{"ok":true}'
        fi
        ;;
      https://install-probe-unknown-*.example.com/)
        status=404; body='not found'
        ;;
      https://api.example.com/api/v1/workers)
        status=$EDGE_MOCK_API_STATUS; body='api probe'
        ;;
      https://install-probe-*.example.com/)
        if [[ $EDGE_MOCK_PROBE_HTTPS_FAIL == 1 ]]; then
          status=503; body='not ready'
        else
          status=200; body='openflare-install-probe-ok'
        fi
        ;;
      *)
        status=599; body='unmocked URL'
        ;;
    esac
    [[ -n $out ]] && printf '%s' "$body" >"$out"
    printf '%s' "$status"
    return "$rc"
  }
  edge_openssl() {
    if [[ ${1:-} == s_client ]]; then
      local servername='' verify_hostname='' cafile=''
      while (($#)); do
        case $1 in
          -servername)
            servername=$2
            shift 2
            ;;
          -verify_hostname)
            verify_hostname=$2
            shift 2
            ;;
          -CAfile)
            cafile=$2
            shift 2
            ;;
          *)
            shift
            ;;
        esac
      done
      printf 'openssl-sclient sni=%s verify=%s cafile=%s\n' "$servername" "$verify_hostname" "$cafile" >>"$EDGE_MOCK_LOG"
      printf 'sni=%s\n' "$servername"
      return 0
    fi
    if [[ ${1:-} == x509 ]]; then
      local input host
      input=$(cat)
      host=${input#sni=}
      host=${host%%$'\n'*}
      printf 'issuer=C=US, O=OpenFlare Test CA, CN=Install Test Issuer\n'
      printf 'X509v3 Subject Alternative Name: \n'
      if [[ $EDGE_MOCK_CERT_EXACT_UNKNOWN == 1 && $host == install-probe-unknown-* ]]; then
        printf '    DNS:%s, DNS:*.example.com\n' "$host"
      else
        printf '    DNS:*.example.com, DNS:console.example.com\n'
      fi
      printf 'Certificate will not expire\n'
      return 0
    fi
    return 1
  }
}

test_edge_postcheck_success_and_cleanup() {
  test_begin 'edge post-check verifies HTTPS/probe/unknown/API and deletes probe resources'
  setup_edge_postcheck_mocks
  compose_edge_post_check_hook
  local log="$EDGE_MOCK_LOG"
  grep -Eq '^GET https://console\.example\.com/console-healthz resolve=none$' "$log" || {
    test_fail 'external console HTTPS probe missing'; return 1; }
  grep -Eq '^GET https://install-probe-[0-9a-f]+\.example\.com/ resolve=none$' "$log" || {
    test_fail 'probe worker HTTPS probe missing'; return 1; }
  grep -Eq '^GET https://install-probe-unknown-[0-9a-f]+\.example\.com/ resolve=none$' "$log" || {
    test_fail 'unknown-host HTTPS probe missing'; return 1; }
  grep -Eq '^GET https://api\.example\.com/api/v1/workers resolve=none$' "$log" || {
    test_fail 'plane management API exposure probe missing'; return 1; }
  grep -Eq '^openssl-sclient sni=install-probe-unknown-[^ ]+ verify=install-probe-unknown-[^ ]+ cafile=.*/installer-acme-ca-bundle.pem$' "$log" || {
    test_fail 'origin certificate check did not use verify_hostname plus the installer ACME CA bundle'; return 1; }
  local worker_deletes team_deletes
  worker_deletes=$(grep -Ec '^DELETE http://127\.0\.0\.1:8787/api/v1/cells/local/teams/install-probe-[0-9a-f]+/workers/install-probe-[0-9a-f]+ resolve=none$' "$log" || true)
  team_deletes=$(grep -Ec '^DELETE http://127\.0\.0\.1:8787/api/v1/teams/install-probe-[0-9a-f]+ resolve=none$' "$log" || true)
  assert_eq 1 "$worker_deletes" 'probe worker deleted exactly once' || return 1
  assert_eq 1 "$team_deletes" 'probe team deleted exactly once' || return 1
  [[ -z ${INSTALLER_EDGE_PROBE_RESIDUAL:-} ]] || {
    test_fail "unexpected residual probe marker: $INSTALLER_EDGE_PROBE_RESIDUAL"; return 1; }
}

test_edge_postcheck_probe_failure_still_cleans_up() {
  test_begin 'edge post-check probe HTTPS failure is fail-closed and still cleans up'
  setup_edge_postcheck_mocks
  EDGE_MOCK_PROBE_HTTPS_FAIL=1
  expect_failure_with 'E_EDGE_POST_CHECK' compose_edge_post_check_hook || return 1
  local worker_deletes team_deletes
  worker_deletes=$(grep -Ec '^DELETE http://127\.0\.0\.1:8787/api/v1/cells/local/teams/.+/workers/.+ resolve=none$' "$EDGE_MOCK_LOG" || true)
  team_deletes=$(grep -Ec '^DELETE http://127\.0\.0\.1:8787/api/v1/teams/install-probe-[0-9a-f]+ resolve=none$' "$EDGE_MOCK_LOG" || true)
  assert_eq 1 "$worker_deletes" 'failed probe worker deleted' || return 1
  assert_eq 1 "$team_deletes" 'failed probe team deleted' || return 1
}

test_edge_postcheck_api_exposure_fails_closed() {
  test_begin 'edge post-check refuses a publicly reachable plane management API path'
  setup_edge_postcheck_mocks
  EDGE_MOCK_API_STATUS=401
  expect_failure_with 'must not be public' compose_edge_post_check_hook || return 1
  grep -Eq '^DELETE http://127\.0\.0\.1:8787/api/v1/cells/local/teams/.+/workers/.+ resolve=none$' "$EDGE_MOCK_LOG" || {
    test_fail 'API-exposure failure did not clean up probe worker'; return 1; }
}

test_edge_postcheck_unknown_exact_certificate_fails_closed() {
  test_begin 'edge post-check rejects an exact certificate minted for an unknown host'
  setup_edge_postcheck_mocks
  EDGE_MOCK_CERT_EXACT_UNKNOWN=1
  expect_failure_with 'exact per-host certificate' compose_edge_post_check_hook || return 1
}

test_edge_postcheck_residual_cleanup_warning_is_explicit() {
  test_begin 'edge post-check surfaces probe residual resources when deletion fails'
  setup_edge_postcheck_mocks
  EDGE_MOCK_DELETE_WORKER_FAIL=1
  local out="$TEST_TMP/edge-residual.out"
  local err="$TEST_TMP/edge-residual.err"
  local rc=0
  if compose_edge_post_check_hook >"$out" 2>"$err"; then
    rc=0
  else
    rc=$?
  fi
  assert_eq 0 "$rc" 'post-check succeeds despite residual cleanup warning' || return 1
  grep -Fq 'EDGE_PROBE_RESIDUAL' "$err" || {
    test_fail "residual warning missing: $(cat "$err")"; return 1; }
  [[ -n ${INSTALLER_EDGE_PROBE_RESIDUAL:-} ]] || {
    test_fail 'residual marker was not retained for the final summary'; return 1; }
}

test_edge_postcheck_hairpin_fallback_is_explicit() {
  test_begin 'edge post-check uses origin-local HTTPS only for a NAT host without hairpin'
  setup_edge_postcheck_mocks
  EDGE_MOCK_PUBLIC_CONSOLE_FAIL=1
  edge_host_has_public_ipv4() { return 1; }
  compose_edge_post_check_hook
  assert_eq 1 "$INSTALLER_EDGE_CHECK_ORIGIN_ONLY" 'origin-only result marker' || return 1
  grep -Eq '^GET https://console\.example\.com/console-healthz resolve=console\.example\.com:443:127\.0\.0\.1$' "$EDGE_MOCK_LOG" || {
    test_fail 'origin-local console probe with SNI resolution missing'; return 1; }
  grep -Eq '^GET https://install-probe-[0-9a-f]+\.example\.com/ resolve=install-probe-[0-9a-f]+\.example\.com:443:127\.0\.0\.1$' "$EDGE_MOCK_LOG" || {
    test_fail 'origin-local probe worker HTTPS request missing'; return 1; }
}

test_plane_api_base_is_loopback_only() {
  test_begin 'plane API base override is loopback-only and never carries the admin token elsewhere'
  # Every plane probe request attaches SECRET_PLANE_ADMIN_TOKEN as a bearer
  # credential, and the installer advises sudo -E — so a base URL surviving
  # in the operator environment is a token exfiltration vector unless it is
  # pinned to loopback. The mock-server contract used throughout the edge
  # post-check tests (127.0.0.1) must keep working.
  setup_edge_postcheck_mocks
  : >"$TEST_TMP/plane-base-urls.log"

  plane_probe_with_base() (
    INSTALLER_PLANE_API_BASE=$1
    edge_plane_api_request GET /api/v1/teams
  )

  local base
  for base in \
    'http://evil.example.com' \
    'http://127.0.0.1@evil.example.com' \
    'http://169.254.169.254/latest/meta-data' \
    'http://127.0.0.1.evil.example.com' \
    '127.0.0.1:8787'; do
    expect_failure_with 'E_PLANE_API_BASE' plane_probe_with_base "$base" || return 1
  done
  # The rejection happens before curl is even invoked: the mock edge_curl
  # logs every request it sees, and it must have seen none.
  [[ ! -s $EDGE_MOCK_LOG ]] || {
    test_fail "a rejected base still reached curl: $(cat "$EDGE_MOCK_LOG")"
    return 1
  }

  (
    edge_curl() {
      local arg last=''
      for arg in "$@"; do last=$arg; done
      printf '%s\n' "$last" >>"$TEST_TMP/plane-base-urls.log"
      printf '200'
    }
    INSTALLER_PLANE_API_BASE='http://127.0.0.1:8787' edge_plane_api_request GET /api/v1/teams >/dev/null
    INSTALLER_PLANE_API_BASE='http://localhost:9999' edge_plane_api_request GET /api/v1/teams >/dev/null
    INSTALLER_PLANE_API_BASE='http://[::1]:8787' edge_plane_api_request GET /api/v1/teams >/dev/null
    INSTALLER_PLANE_API_BASE='http://LOCALHOST:8787' edge_plane_api_request GET /api/v1/teams >/dev/null
  ) 2>"$TEST_TMP/plane-base-accept.err" || {
    test_fail "loopback base rejected: $(cat "$TEST_TMP/plane-base-accept.err")"
    return 1
  }
  assert_file_line "$TEST_TMP/plane-base-urls.log" 'http://127.0.0.1:8787/api/v1/teams' || return 1
  assert_file_line "$TEST_TMP/plane-base-urls.log" 'http://localhost:9999/api/v1/teams' || return 1
  assert_file_line "$TEST_TMP/plane-base-urls.log" 'http://[::1]:8787/api/v1/teams' || return 1
  assert_file_line "$TEST_TMP/plane-base-urls.log" 'http://LOCALHOST:8787/api/v1/teams' || return 1
  unset -f plane_probe_with_base
}

test_plane_api_listener_identity_fails_closed() {
  test_begin 'plane admin token is refused unless the running plane container owns the loopback port'
  use_isolated_install_paths plane-listener
  setup_edge_postcheck_mocks
  local curl_log="$TEST_TMP/plane-listener-curl.log"
  local err="$TEST_TMP/plane-listener.err"
  local probe_err="$TEST_TMP/plane-listener-probe.err"
  local rc

  # A stopped plane container leaves its published loopback port free for any
  # local user to claim. The request must fail before curl ever runs, because
  # writing the bearer token to the curl config is the disclosure step.
  : >"$curl_log"
  if (
    installer_controlled_docker() {
      case $1 in
        ps) printf 'plane-container\n' ;;
        inspect) printf 'exited\n' ;;
        *) return 0 ;;
      esac
    }
    edge_curl() { printf '%s\n' "$*" >>"$curl_log"; printf '200'; }
    if edge_plane_api_request GET /api/v1/teams; then
      exit 0
    else
      rc=$?
      printf '%s\n' "${EDGE_PLANE_ERROR:-}" >&2
      exit "$rc"
    fi
  ) >/dev/null 2>"$err"; then
    test_fail 'plane API request was sent while the plane container was stopped'
    return 1
  else
    rc=$?
  fi
  assert_eq 98 "$rc" 'stopped plane refusal code' || return 1
  grep -Fq 'not running' "$err" || {
    test_fail "stopped plane refusal did not explain the listener identity: $(cat "$err")"
    return 1
  }
  [[ ! -s $curl_log ]] || {
    test_fail "the token-bearing request reached a listener while the plane was stopped: $(cat "$curl_log")"
    return 1
  }

  # A running plane is still not enough if the requested loopback port is not
  # the one Docker publishes for it.
  : >"$curl_log"
  if (
    installer_controlled_docker() {
      case $1 in
        ps) printf 'plane-container\n' ;;
        inspect) printf 'running\n' ;;
        port) printf '127.0.0.1:8787\n' ;;
        *) return 0 ;;
      esac
    }
    edge_curl() { printf '%s\n' "$*" >>"$curl_log"; printf '200'; }
    INSTALLER_PLANE_API_BASE='http://127.0.0.1:9999' edge_plane_api_request GET /api/v1/teams || rc=$?
    printf '%s\n' "${EDGE_PLANE_ERROR:-}" >&2
    exit "${rc:-0}"
  ) >/dev/null 2>"$err"; then
    test_fail 'plane API request was sent to an unpublished loopback port'
    return 1
  else
    rc=$?
  fi
  assert_eq 98 "$rc" 'unpublished port refusal code' || return 1
  grep -Fq 'does not publish' "$err" || {
    test_fail "unpublished port refusal did not explain the port mapping: $(cat "$err")"
    return 1
  }
  [[ ! -s $curl_log ]] || {
    test_fail "the token-bearing request reached an unpublished port: $(cat "$curl_log")"
    return 1
  }

  # The containers-disable guard probes the tenant projection before the env
  # rewrite. With a stopped plane and an attacker holding the loopback port,
  # that lookup must be refused before any tenant allocation or deletion can
  # be read or acted on.
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  printf 'OPENFLARE_ENABLE_CONTAINERS=1\n' >"$OPENFLARE_ENV_FILE"
  : >"$curl_log"
  if (
    OPENFLARE_ENABLE_CONTAINERS=0
    installer_controlled_docker() {
      case $1 in
        ps) printf 'plane-container\n' ;;
        inspect) printf 'exited\n' ;;
        *) return 0 ;;
      esac
    }
    edge_curl() { printf '%s\n' "$*" >>"$curl_log"; printf '200'; }
    containers_disable_guard_or_die
  ) >/dev/null 2>"$err"; then
    test_fail 'containers-disable guard accepted an unverified plane listener'
    return 1
  fi
  grep -Fq 'E_CONTAINERS_ROLLBACK_UNKNOWN' "$err" || {
    test_fail "containers-disable guard did not fail closed: $(cat "$err")"
    return 1
  }
  grep -Fq 'not running' "$err" || {
    test_fail "containers-disable guard did not report the listener identity: $(cat "$err")"
    return 1
  }
  [[ ! -s $curl_log ]] || {
    test_fail "containers-disable guard queried a foreign listener: $(cat "$curl_log")"
    return 1
  }

  # The edge post-check allocates a dummy probe tenant before deleting it. A
  # foreign listener must not receive that allocation (or any later delete).
  : >"$curl_log"
  : >"$probe_err"
  if (
    installer_controlled_docker() {
      case $1 in
        ps) printf 'plane-container\n' ;;
        inspect) printf 'exited\n' ;;
        *) return 0 ;;
      esac
    }
    edge_curl() { printf '%s\n' "$*" >>"$curl_log"; printf '200'; }
    if ! edge_create_probe_resources; then
      printf '%s\n' "$EDGE_PROBE_ERROR" >"$probe_err"
      exit 1
    fi
  ) >/dev/null 2>&1; then
    test_fail 'probe resources were allocated while the plane was stopped'
    return 1
  fi
  grep -Fq 'not running' "$probe_err" || {
    test_fail "probe allocation was not refused on listener identity: $(cat "$probe_err")"
    return 1
  }
  [[ ! -s $curl_log ]] || {
    test_fail "probe allocation or cleanup reached a foreign listener: $(cat $curl_log)"
    return 1
  }
}

wait_for_post_exec_ready() {
  # The child shell truncates the output file while setting up redirections,
  # before exec. Only the target program writes the marker, so observing it is
  # proof that the fork/exec window is over. A timeout or dead child is a test
  # failure at the call site, never an implicit pass.
  local ready_file=$1 pid=$2
  local attempt line
  for ((attempt = 0; attempt < 200; attempt++)); do
    line=''
    if [[ -e $ready_file ]]; then
      IFS= read -r line <"$ready_file" 2>/dev/null || true
    fi
    [[ $line == ready ]] && return 0
    kill -0 "$pid" 2>/dev/null || return 1
    sleep 0.05
  done
  return 1
}

start_foreign_lock_process() {
  # The fork/exec ambiguity is a fixture race, not a production state a real
  # lock holder can publish: installer code writes its pid only after it is
  # already running. Keep production fail-closed and synchronize this fixture
  # instead. `tail` is unambiguously foreign to the installer. It emits the
  # pre-seeded input only after exec and then stays alive following the file,
  # giving the test a post-exec synchronization point instead of a guessed delay.
  local dir
  dir=$(mktemp -d "$TEST_TMP/foreign-lock-process.XXXXXX") || return 1
  printf 'ready\n' >"$dir/input"
  tail -n 1 -f "$dir/input" >"$dir/ready" 2>/dev/null &
  FOREIGN_LOCK_PROCESS_PID=$!
  if ! wait_for_post_exec_ready "$dir/ready" "$FOREIGN_LOCK_PROCESS_PID"; then
    kill "$FOREIGN_LOCK_PROCESS_PID" 2>/dev/null || true
    FOREIGN_LOCK_PROCESS_PID=''
    return 1
  fi
  return 0
}

start_installer_named_lock_holder() {
  # Positive install.sh identity can only be tested where /proc exposes the
  # holder cmdline. On macOS and other /proc-less development hosts there is
  # no portable way to distinguish a live installer from any other process;
  # production deliberately treats that as ambiguous and fails closed, so
  # the harness shell itself is sufficient: it is a live owned process, and the
  # missing cmdline evidence must fail closed as ambiguous.
  if [[ ! -r /proc/1/cmdline ]]; then
    INSTALLER_HOLDER_PID=$$
    return 0
  fi
  local dir
  dir=$(mktemp -d "$TEST_TMP/installer-lock-holder.XXXXXX") || return 1
  cat >"$dir/install.sh" <<'EOF'
#!/usr/bin/env bash
printf 'ready\n'
while :; do
  sleep 1
done
EOF
  chmod 755 "$dir/install.sh"
  "$dir/install.sh" >"$dir/ready" 2>/dev/null &
  INSTALLER_HOLDER_PID=$!
  if ! wait_for_post_exec_ready "$dir/ready" "$INSTALLER_HOLDER_PID"; then
    stop_installer_named_lock_holder "$INSTALLER_HOLDER_PID"
    INSTALLER_HOLDER_PID=''
    return 1
  fi
  return 0
}

stop_installer_named_lock_holder() {
  local pid=$1
  # The shell may already have reaped a fast-exiting child by the time cleanup
  # runs; waiting here is therefore not portable. SIGTERM is sufficient for
  # the bounded helper process. The harness shell is the no-/proc sentinel.
  [[ $pid == $$ ]] && return 0
  kill "$pid" 2>/dev/null || true
}

test_dry_run_install_lock_is_read_only() {
  test_begin 'dry-run install lock check creates nothing and still reports live contention'
  use_isolated_install_paths drylock

  if ! (
    INSTALLER_DRY_RUN=1
    installer_acquire_install_lock
  ) 2>"$TEST_TMP/drylock-fresh.err"; then
    test_fail "dry-run lock check failed on a fresh host: $(cat "$TEST_TMP/drylock-fresh.err")"
    return 1
  fi
  [[ ! -e $OPENFLARE_CONFIG_ROOT ]] || {
    test_fail 'dry-run lock acquisition created the config root on a fresh host'
    return 1
  }

  # A live holder whose cmdline is install.sh is contention under both the
  # current file layout and the legacy directory layout. On hosts without
  # /proc the same live pid is ambiguous and must still fail closed.
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  local holder_pid
  start_installer_named_lock_holder || {
    test_fail 'installer-shaped lock holder did not signal post-exec readiness'
    return 1
  }
  holder_pid=$INSTALLER_HOLDER_PID
  printf '%s\n' "$holder_pid" >"$OPENFLARE_CONFIG_ROOT/.install.lock"
  INSTALLER_DRY_RUN=1
  expect_failure_with 'E_INSTALL_LOCK' installer_acquire_install_lock || {
    stop_installer_named_lock_holder "$holder_pid"
    return 1
  }

  rm -f -- "$OPENFLARE_CONFIG_ROOT/.install.lock"
  mkdir -p "$OPENFLARE_CONFIG_ROOT/.install.lock"
  printf '%s\n' "$holder_pid" >"$OPENFLARE_CONFIG_ROOT/.install.lock/pid"
  expect_failure_with 'E_INSTALL_LOCK' installer_acquire_install_lock || {
    stop_installer_named_lock_holder "$holder_pid"
    return 1
  }
  stop_installer_named_lock_holder "$holder_pid"
  rm -f -- "$OPENFLARE_CONFIG_ROOT/.install.lock/pid"
  rmdir -- "$OPENFLARE_CONFIG_ROOT/.install.lock"

  # A stale lock neither blocks the rehearsal nor gets reclaimed: read-only
  # means the dead lock is exactly where the failed run left it.
  printf '%s\n' '999999' >"$OPENFLARE_CONFIG_ROOT/.install.lock"
  if ! (
    INSTALLER_DRY_RUN=1
    installer_acquire_install_lock
  ) 2>"$TEST_TMP/drylock-stale.err"; then
    test_fail "dry-run was blocked by a stale lock: $(cat "$TEST_TMP/drylock-stale.err")"
    return 1
  fi
  [[ -f $OPENFLARE_CONFIG_ROOT/.install.lock ]] || {
    test_fail 'dry-run reclaimed the stale lock instead of treating it as read-only'
    return 1
  }
  assert_eq 999999 "$(cat "$OPENFLARE_CONFIG_ROOT/.install.lock")" 'stale lock content unchanged by dry-run' || return 1
  INSTALLER_DRY_RUN=0
}

test_install_lock_concurrency_and_stale_reclaim() {
  test_begin 'install lock validates holder identity, blocks live installers, and reclaims stale locks'
  use_isolated_install_paths locktest
  mkdir -p "$OPENFLARE_CONFIG_ROOT"

  # Classification is deterministic: malformed/dead pids are stale, missing
  # cmdline evidence is ambiguous fail-closed, and a non-installer live Linux
  # process is foreign pid reuse rather than contention.
  assert_eq stale "$(installer_lock_pid_state garbage)" 'malformed pid is stale' || return 1
  assert_eq stale "$(installer_lock_pid_state 999999)" 'dead pid is stale' || return 1
  installer_lock_process_args_are_installer bash scripts/install.sh --yes || {
    test_fail 'bash scripts/install.sh argv was not recognized as installer'; return 1; }
  installer_lock_process_args_are_installer /usr/bin/env bash /opt/openflare/scripts/install.sh || {
    test_fail 'env bash install.sh argv was not recognized as installer'; return 1; }
  if installer_lock_process_args_are_installer vim install.sh; then
    test_fail 'editor argv containing install.sh was misclassified as installer'; return 1; fi
  if installer_lock_process_args_are_installer bash -c install.sh; then
    test_fail 'bash -c argv was misclassified as installer'; return 1; fi
  if [[ -r /proc/1/cmdline ]]; then
    local foreign_pid
    start_foreign_lock_process || {
      test_fail 'foreign lock process did not signal post-exec readiness'
      return 1
    }
    foreign_pid=$FOREIGN_LOCK_PROCESS_PID
    assert_eq foreign "$(installer_lock_pid_state "$foreign_pid")" 'foreign helper process is foreign' || {
      kill "$foreign_pid" 2>/dev/null || true
      return 1
    }
    kill "$foreign_pid" 2>/dev/null || true
  else
    assert_eq ambiguous "$(installer_lock_pid_state "$$")" 'live pid without /proc evidence is ambiguous' || return 1
  fi

  # Live fail-closed contention is preserved under either cmdline ambiguity
  # (portable assertion here) or positive installer identity on Linux.
  printf '%s\n' "$$" >"$OPENFLARE_CONFIG_ROOT/.install.lock"
  if [[ -r /proc/1/cmdline ]]; then
    # The harness is not install.sh on Linux, so it is reclaimed there; use a
    # bounded shell whose argv positively contains install.sh. The helper does
    # not return until the interpreter has execed and emitted its marker.
    local holder_pid
    start_installer_named_lock_holder || {
      test_fail 'installer-shaped lock holder did not signal post-exec readiness'
      return 1
    }
    holder_pid=$INSTALLER_HOLDER_PID
    printf '%s\n' "$holder_pid" >"$OPENFLARE_CONFIG_ROOT/.install.lock"
    expect_failure_with 'E_INSTALL_LOCK' installer_acquire_install_lock || {
      stop_installer_named_lock_holder "$holder_pid"
      return 1
    }
    if touch -d '10 minutes ago' "$OPENFLARE_CONFIG_ROOT/.install.lock" 2>/dev/null; then
      assert_eq reused "$(installer_lock_pid_state "$holder_pid" "$OPENFLARE_CONFIG_ROOT/.install.lock")" 'backdated lock before installer-shaped pid is pid-reuse evidence' || {
        stop_installer_named_lock_holder "$holder_pid"
        return 1
      }
      # Reuse evidence is fail-closed, not an automatic reclaim signal: clock
      # correction or a copied lock can produce the same shape.
      expect_failure_with 'predates installer-shaped pid' installer_acquire_install_lock || {
        stop_installer_named_lock_holder "$holder_pid"
        return 1
      }
    fi
    stop_installer_named_lock_holder "$holder_pid"
  else
    expect_failure_with 'E_INSTALL_LOCK' installer_acquire_install_lock || return 1
  fi

  # Dead and foreign pid-reuse artifacts are reclaimed; cleanup releases the
  # resulting lock.
  printf '%s\n' '999999' >"$OPENFLARE_CONFIG_ROOT/.install.lock"
  installer_acquire_install_lock
  INSTALLER_LOCK_DIR="$OPENFLARE_CONFIG_ROOT/.install.lock"
  local saved_tmpdir=$INSTALLER_TMPDIR
  INSTALLER_TMPDIR=''
  installer_cleanup
  INSTALLER_TMPDIR=$saved_tmpdir
  INSTALLER_LOCK_DIR=''
  [[ ! -e $OPENFLARE_CONFIG_ROOT/.install.lock ]] || {
    test_fail 'installer_cleanup did not release the install lock'
    return 1
  }

  # Legacy directory layout is reclaimed rather than fatal.
  mkdir -p "$OPENFLARE_CONFIG_ROOT/.install.lock"
  printf '%s\n' '999999' >"$OPENFLARE_CONFIG_ROOT/.install.lock/pid"
  installer_acquire_install_lock
  rm -f -- "$OPENFLARE_CONFIG_ROOT/.install.lock"
  INSTALLER_LOCK_DIR=''

  # Cleanup releases only a lock that still names this process; a lock a
  # peer has since claimed at the same path is left exactly where it is.
  local saved_lock_tmpdir=$INSTALLER_TMPDIR
  printf '%s\n' '999999' >"$OPENFLARE_CONFIG_ROOT/.install.lock"
  INSTALLER_LOCK_DIR="$OPENFLARE_CONFIG_ROOT/.install.lock"
  INSTALLER_TMPDIR=''
  installer_cleanup
  INSTALLER_TMPDIR=$saved_lock_tmpdir
  INSTALLER_LOCK_DIR=''
  [[ -f $OPENFLARE_CONFIG_ROOT/.install.lock ]] || {
    test_fail 'installer_cleanup deleted a lock naming another pid'
    return 1
  }
  rm -f -- "$OPENFLARE_CONFIG_ROOT/.install.lock"
  mkdir -p "$OPENFLARE_CONFIG_ROOT/.install.lock"
  printf '%s\n' '999999' >"$OPENFLARE_CONFIG_ROOT/.install.lock/pid"
  INSTALLER_LOCK_DIR="$OPENFLARE_CONFIG_ROOT/.install.lock"
  INSTALLER_TMPDIR=''
  installer_cleanup
  INSTALLER_TMPDIR=$saved_lock_tmpdir
  INSTALLER_LOCK_DIR=''
  assert_eq 999999 "$(cat "$OPENFLARE_CONFIG_ROOT/.install.lock/pid")" 'installer_cleanup kept a legacy lock naming another pid' || return 1
  rm -f -- "$OPENFLARE_CONFIG_ROOT/.install.lock/pid"
  rmdir -- "$OPENFLARE_CONFIG_ROOT/.install.lock"

  # Delayed-contender reclaim: under the reclaim guard the helper re-reads
  # the lock and deletes it only if it still names the classified pid. When a
  # peer has already re-acquired (a different pid now at the path), the
  # peer's lock is left in place — same inode, never moved aside, so the
  # lockpath is never vacated for a third contender to claim.
  local lockfile="$OPENFLARE_CONFIG_ROOT/.install.lock" inode_before inode_after
  printf '%s\n' '424242' >"$lockfile"
  inode_before=$(ls -i "$lockfile" | awk '{print $1}')
  installer_reclaim_stale_lock "$lockfile" '999999'
  inode_after=$(ls -i "$lockfile" | awk '{print $1}')
  assert_eq 424242 "$(cat "$lockfile")" 'peer lock kept after raced reclaim' || return 1
  assert_eq "$inode_before" "$inode_after" 'peer lock never moved during raced reclaim' || return 1
  if compgen -G "$lockfile.stale.*" >/dev/null || [[ -e $lockfile.reclaim ]]; then
    test_fail 'raced reclaim left a stale lock or reclaim guard behind'
    return 1
  fi
  rm -f -- "$lockfile"

  mkdir -p "$lockfile"
  printf '%s\n' '424242' >"$lockfile/pid"
  installer_reclaim_stale_lock "$lockfile" '999999'
  assert_eq 424242 "$(cat "$lockfile/pid")" 'legacy peer lock kept after raced reclaim' || return 1
  [[ ! -e $lockfile.reclaim ]] || { test_fail 'legacy raced reclaim left its guard behind'; return 1; }
  rm -f -- "$lockfile/pid"
  rmdir -- "$lockfile"

  # A reclaim guard held by a live peer means that peer is mid-reclaim: this
  # contender leaves both the lock and the guard alone and lets the caller's
  # retry loop re-read the outcome.
  printf '%s\n' '999999' >"$lockfile"
  printf '%s\n' "$$" >"$lockfile.reclaim"
  installer_reclaim_stale_lock "$lockfile" '999999'
  assert_eq 999999 "$(cat "$lockfile")" 'lock untouched while a live peer holds the reclaim guard' || return 1
  assert_eq "$$" "$(cat "$lockfile.reclaim")" 'live peer reclaim guard untouched' || return 1
  rm -f -- "$lockfile.reclaim"

  # A guard naming a dead pid is an interrupted reclaim: fail closed, keep
  # the lock and the guard for the operator to verify.
  printf '%s\n' '999999' >"$lockfile.reclaim"
  expect_failure_with 'reclaim guard' installer_reclaim_stale_lock "$lockfile" '999999' || return 1
  assert_eq 999999 "$(cat "$lockfile")" 'lock kept behind an interrupted reclaim guard' || return 1
  [[ -f $lockfile.reclaim ]] || { test_fail 'interrupted reclaim guard was removed automatically'; return 1; }
  rm -f -- "$lockfile.reclaim" "$lockfile"

  # Cleanup releases a reclaim guard this process still holds (an exit
  # mid-reclaim), but never a guard that names another pid.
  local saved_guard_tmpdir=$INSTALLER_TMPDIR
  printf '%s\n' "$$" >"$lockfile.reclaim"
  INSTALLER_LOCK_RECLAIM_GUARD="$lockfile.reclaim"
  INSTALLER_TMPDIR=''
  installer_cleanup
  [[ ! -e $lockfile.reclaim ]] || { INSTALLER_TMPDIR=$saved_guard_tmpdir; test_fail 'installer_cleanup kept its own reclaim guard'; return 1; }
  printf '%s\n' '424242' >"$lockfile.reclaim"
  INSTALLER_LOCK_RECLAIM_GUARD="$lockfile.reclaim"
  installer_cleanup
  INSTALLER_TMPDIR=$saved_guard_tmpdir
  assert_eq 424242 "$(cat "$lockfile.reclaim")" 'installer_cleanup kept a reclaim guard naming another pid' || return 1
  rm -f -- "$lockfile.reclaim"
}


test_install_lock_reclaim_delayed_contender() {
  test_begin 'a contender delayed during stale reclaim cannot delete the winner lock'
  use_isolated_install_paths lockrace
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  printf '%s\n' '999999' >"$OPENFLARE_CONFIG_ROOT/.install.lock"

  local race_dir="$TEST_TMP/lock-race"
  mkdir -p "$race_dir"
  local real_ln
  real_ln=$(command -v ln) || {
    test_fail 'ln not found for lock race fixture'
    return 1
  }
  # The delayed contender pauses after stale classification, just before it
  # claims the reclaim guard — the exact window the old unconditional rm -f
  # raced in. Only the guard link is delayed; the lock link itself is not.
  # It signals through a marker file so the winner starts deterministically
  # inside that window instead of racing to it.
  cat >"$race_dir/ln" <<EOF_RACE_LN
#!/bin/sh
for last; do :; done
case \$last in
  *.install.lock.reclaim)
    : >"$race_dir/ln-entered"
    sleep 2
    ;;
esac
exec "$real_ln" "\$@"
EOF_RACE_LN
  chmod 755 "$race_dir/ln"

  local racer='
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation hostbackup flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    installer_init_core
    OPENFLARE_CONFIG_ROOT=$2
    installer_acquire_install_lock
    printf "%s\n" "$$" >"$3"
    sleep "$4"
  '
  rm -f -- "$race_dir/ln-entered" "$race_dir/loser.result" "$race_dir/winner.result"
  ( PATH="$race_dir:$PATH" bash -c "$racer" _ "$INSTALLER_ROOT" "$OPENFLARE_CONFIG_ROOT" "$race_dir/loser.result" 0 ) \
    >"$race_dir/loser.out" 2>"$race_dir/loser.err" &
  local loser_pid=$!
  local waited=0
  while [[ ! -f $race_dir/ln-entered && $waited -lt 100 ]]; do
    sleep 0.1
    waited=$((waited + 1))
  done
  if [[ ! -f $race_dir/ln-entered ]]; then
    kill "$loser_pid" 2>/dev/null || true
    wait "$loser_pid" 2>/dev/null || true
    test_fail 'delayed contender never reached the reclaim guard'
    return 1
  fi
  ( bash -c "$racer" _ "$INSTALLER_ROOT" "$OPENFLARE_CONFIG_ROOT" "$race_dir/winner.result" 5 ) \
    >"$race_dir/winner.out" 2>"$race_dir/winner.err" &
  local winner_pid=$!
  local loser_rc=0 winner_rc=0
  wait "$loser_pid" || loser_rc=$?
  wait "$winner_pid" || winner_rc=$?

  assert_eq 0 "$winner_rc" "winning contender acquired the lock cleanly: $(cat "$race_dir/winner.err")" || return 1
  [[ -f $race_dir/winner.result ]] || {
    test_fail 'winning contender did not record its lock acquisition'
    return 1
  }
  if ((loser_rc == 0)); then
    test_fail 'delayed contender also acquired the lock; both installers would now mutate concurrently'
    return 1
  fi
  [[ ! -f $race_dir/loser.result ]] || {
    test_fail 'delayed contender recorded a lock acquisition'
    return 1
  }
  grep -Fq 'E_INSTALL_LOCK' "$race_dir/loser.err" || {
    test_fail "delayed contender failed for an unexpected reason: $(cat "$race_dir/loser.err")"
    return 1
  }
  if compgen -G "$OPENFLARE_CONFIG_ROOT/.install.lock.stale.*" >/dev/null || [[ -e $OPENFLARE_CONFIG_ROOT/.install.lock.reclaim ]]; then
    test_fail 'lock race left a displaced lock or reclaim guard behind'
    return 1
  fi
}

test_s_client_probes_are_time_bounded() {
  test_begin 'openssl s_client probes are wall-clock bounded and fail closed'
  local fakebin="$TEST_TMP/fake-openssl-bin"
  mkdir -p "$fakebin"
  local rc=0 start elapsed

  # Fast path first: a responsive peer still succeeds through the wrapper,
  # and the local-file x509 parse stays unbounded-but-instant.
  cat >"$fakebin/openssl" <<'EOF_OPENSSL_FAST'
#!/bin/sh
printf 'fake-openssl-cert\n'
exit 0
EOF_OPENSSL_FAST
  chmod 755 "$fakebin/openssl"
  (
    trap - EXIT
    export PATH="$fakebin:$PATH"
    EDGE_OPENSSL_S_CLIENT_TIMEOUT_SECONDS=5
    edge_openssl s_client -connect 127.0.0.1:443 -servername example.com </dev/null \
      >"$TEST_TMP/sclient-fast.scan" 2>"$TEST_TMP/sclient-fast.err" || exit 1
    edge_openssl x509 -noout -enddate <"$TEST_TMP/sclient-fast.scan" >/dev/null || exit 1
  ) || {
    test_fail 'bounded edge_openssl broke the responsive-peer path'
    return 1
  }

  # Hung peer: the listener accepts TCP (the fake openssl is already past
  # connect) but never answers. Every s_client surface must cut it with the
  # one-second deadline instead of waiting out the fake's 15s sleep.
  cat >"$fakebin/openssl" <<'EOF_OPENSSL_HUNG'
#!/bin/sh
if [ "${1:-}" = s_client ]; then
  sleep 15
fi
exit 0
EOF_OPENSSL_HUNG
  chmod 755 "$fakebin/openssl"
  export PATH="$fakebin:$PATH"
  EDGE_OPENSSL_S_CLIENT_TIMEOUT_SECONDS=1

  start=$(date +%s); rc=0
  edge_openssl s_client -connect 127.0.0.1:443 -servername example.com \
    </dev/null >"$TEST_TMP/sclient-hung.scan" 2>"$TEST_TMP/sclient-hung.err" || rc=$?
  elapsed=$(( $(date +%s) - start ))
  assert_eq 124 "$rc" 'hung s_client returns the timeout status' || return 1
  ((elapsed <= 5)) || {
    test_fail "hung s_client took ${elapsed}s; the deadline is not enforced"
    return 1
  }
  grep -Fq 'timed out after 1 seconds' "$TEST_TMP/sclient-hung.err" || {
    test_fail 'hung s_client produced no timeout note on stderr'
    return 1
  }

  installer_prepare_tls_ca_bundle_or_die() { :; }
  INSTALLER_ACME_OPENSSL_CA_ARGS=()
  start=$(date +%s); rc=0
  edge_certificate_inspect example.com || rc=$?
  elapsed=$(( $(date +%s) - start ))
  assert_eq 1 "$rc" 'edge certificate inspect fails closed on a hung handshake' || return 1
  ((elapsed <= 5)) || {
    test_fail "edge certificate inspect took ${elapsed}s on a hung handshake"
    return 1
  }
  [[ $EDGE_CERT_OUTPUT == *'timed out after 1 seconds'* ]] || {
    test_fail "edge certificate failure did not report the timeout: $EDGE_CERT_OUTPUT"
    return 1
  }

  DOCTOR_CONSOLE_HOST=console.example.com
  DOCTOR_API_HOST=''
  DOCTOR_WEBHOOK_HOST=''
  DOCTOR_WORKER_BASE=example.com
  DOCTOR_FAIL=0
  start=$(date +%s)
  doctor_check_tls >"$TEST_TMP/doctor-hung.out" 2>&1
  elapsed=$(( $(date +%s) - start ))
  ((elapsed <= 8)) || {
    test_fail "doctor TLS check took ${elapsed}s on a hung handshake; later checks would never run"
    return 1
  }
  assert_eq 2 "$DOCTOR_FAIL" 'doctor reports FAIL for both hung TLS hosts' || return 1
  grep -Fq 'FAIL  tls' "$TEST_TMP/doctor-hung.out" || {
    test_fail "doctor hung-handshake output lacks the FAIL tls line: $(cat "$TEST_TMP/doctor-hung.out")"
    return 1
  }
  grep -Fq 'timed out after 1 seconds' "$TEST_TMP/doctor-hung.out" || {
    test_fail "doctor FAIL line does not explain the timeout: $(cat "$TEST_TMP/doctor-hung.out")"
    return 1
  }

  OFCTL_CERT_PROBE_TIMEOUT_SECONDS=1
  start=$(date +%s); rc=0
  local cert_out
  cert_out=$(ofctl_certificate_not_after example.com 2>/dev/null) || rc=$?
  elapsed=$(( $(date +%s) - start ))
  assert_eq 1 "$rc" 'ofctl certificate probe fails closed on a hung handshake' || return 1
  [[ -z $cert_out ]] || {
    test_fail "ofctl certificate probe returned data for a hung handshake: $cert_out"
    return 1
  }
  ((elapsed <= 5)) || {
    test_fail "ofctl certificate probe took ${elapsed}s on a hung handshake"
    return 1
  }
}

test_docker_apt_key_fingerprint_pinning() {
  test_begin 'Docker APT key acceptance requires the pinned primary-key fingerprint'
  local key_file="$TEST_TMP/docker-repo.asc"
  : >"$key_file"

  if ! (
    gpg() {
      printf '%s\n' \
        'pub:-:4096:1:8D81803C0EBFCD88:1487788586:::-:::escaESCA::::::23::0:' \
        "fpr:::::::::${DOCKER_APT_REPOSITORY_KEY_FINGERPRINT}:" \
        'uid:-::::1487792064::::::::::::::::0:' \
        'sub:-:4096:1:7EA0A9C3F273FCD8:1487788586::::::s::::::23:' \
        'fpr:::::::::1111111111111111111111111111111111111111:'
    }
    verify_docker_apt_key_or_die "$key_file"
  ); then
    test_fail 'the pinned Docker APT primary key was rejected'
    return 1
  fi

  docker_key_subkey_cannot_satisfy_pin_fixture() {
    gpg() {
      printf '%s\n' \
        'pub:-:4096:1:8D81803C0EBFCD88:1487788586:::-:::escaESCA::::::23::0:' \
        'fpr:::::::::2222222222222222222222222222222222222222:' \
        'sub:-:4096:1:7EA0A9C3F273FCD8:1487788586::::::s::::::23:' \
        "fpr:::::::::${DOCKER_APT_REPOSITORY_KEY_FINGERPRINT}:"
    }
    verify_docker_apt_key_or_die "$key_file"
  }
  expect_failure_with 'fingerprint mismatch' docker_key_subkey_cannot_satisfy_pin_fixture || return 1

  docker_key_multiple_primaries_fixture() {
    gpg() {
      printf '%s\n' \
        'pub:-:4096:1:8D81803C0EBFCD88:1487788586:::-:::escaESCA::::::23::0:' \
        "fpr:::::::::${DOCKER_APT_REPOSITORY_KEY_FINGERPRINT}:" \
        'pub:-:4096:1:AAAAAAAAAAAAAAAA:1487788586:::-:::escaESCA::::::23::0:' \
        'fpr:::::::::3333333333333333333333333333333333333333:'
    }
    verify_docker_apt_key_or_die "$key_file"
  }
  expect_failure_with 'exactly one is required' docker_key_multiple_primaries_fixture || return 1

  docker_key_unparseable_fixture() {
    gpg() {
      printf '%s\n' 'gpg: error reading key: no valid OpenPGP data found' >&2
      return 2
    }
    verify_docker_apt_key_or_die "$key_file"
  }
  expect_failure_with 'unable to parse the downloaded Docker APT repository key' \
    docker_key_unparseable_fixture || return 1

  docker_key_malformed_fingerprint_fixture() {
    gpg() {
      printf '%s\n' \
        'pub:-:4096:1:8D81803C0EBFCD88:1487788586:::-:::escaESCA::::::23::0:' \
        'fpr:::::::::not-a-fingerprint:'
    }
    verify_docker_apt_key_or_die "$key_file"
  }
  expect_failure_with 'malformed primary-key fingerprint' \
    docker_key_malformed_fingerprint_fixture || return 1

  docker_key_gpg_missing_fixture() {
    command_exists() {
      [[ $1 != gpg ]]
    }
    verify_docker_apt_key_or_die "$key_file"
  }
  expect_failure_with 'gpg is required' docker_key_gpg_missing_fixture || return 1
}

test_release_image_digest_enforcement() {
  test_begin 'release digest evidence is complete, exact, enforced after pull, and all RepoDigests are recorded'
  local digest_a digest_b name asset_dir
  digest_a=$(printf 'a%.0s' $(seq 1 64))
  digest_b=$(printf 'b%.0s' $(seq 1 64))
  asset_dir="$TEST_TMP/release-digests"
  mkdir -p "$asset_dir/config"
  INSTALLER_TMPDIR="$asset_dir/tmp"
  mkdir -p "$INSTALLER_TMPDIR"
  OPENFLARE_CONFIG_ROOT="$asset_dir/config"
  OPENFLARE_VERSION=v9.9.9
  OPENFLARE_ENABLE_GIT_DEPLOY=0
  OPENFLARE_ENABLE_CONTAINERS=0
  INSTALLER_DRY_RUN=0

  write_release_digest_fixture() {
    local file=$1 image
    : >"$file"
    for image in \
      host provider sql cell-controller container-agent plane console updater \
      git-builder git-runner cell-router backup-runner build-runner; do
      printf 'ghcr.io/becoolme/openflare-%s@sha256:%s\n' "$image" "$digest_a" >>"$file"
    done
  }
  write_release_digest_fixture "$asset_dir/complete.txt"
  if ! compose_validate_release_image_digest_asset_or_die "$asset_dir/complete.txt"; then
    test_fail 'complete thirteen-image release digest evidence was rejected'
    return 1
  fi

  # Multi-platform evidence keeps the same index lines and adds comment-only
  # platform records. Validation requires a record for every image/platform;
  # verification selects the running platform and checks its config digest.
  local platform_config platform_manifest
  platform_config=$(printf 'c%.0s' $(seq 1 64))
  platform_manifest=$(printf 'd%.0s' $(seq 1 64))
  write_multi_platform_digest_fixture() {
    local file=$1 image
    {
      printf '# platforms: linux/amd64,linux/arm64\n'
      while IFS= read -r image; do
        [[ -n $image ]] || continue
        printf '%s\n' "$image"
      done <"$asset_dir/complete.txt"
      for image in \
        host provider sql cell-controller container-agent plane console updater \
        git-builder git-runner cell-router backup-runner build-runner; do
        printf '# platform-digest: linux/amd64 openflare-%s manifest=sha256:%s config=sha256:%s\n' \
          "$image" "$digest_a" "$digest_a"
        printf '# platform-digest: linux/arm64 openflare-%s manifest=sha256:%s config=sha256:%s\n' \
          "$image" "$platform_manifest" "$platform_config"
      done
    } >"$file"
  }
  write_multi_platform_digest_fixture "$asset_dir/multi.txt"
  if ! compose_validate_release_image_digest_asset_or_die "$asset_dir/multi.txt"; then
    test_fail 'complete multi-platform release digest evidence was rejected'
    return 1
  fi
  if [[ $(compose_release_platforms "$asset_dir/multi.txt") != 'linux/amd64,linux/arm64' ]]; then
    test_fail 'multi-platform header was not parsed'
    return 1
  fi
  grep -v 'linux/arm64 openflare-plane' "$asset_dir/multi.txt" >"$asset_dir/multi-missing-plane.txt"
  expect_failure_with 'missing linux/arm64 for first-party image openflare-plane' \
    compose_validate_release_image_digest_asset_or_die "$asset_dir/multi-missing-plane.txt" || return 1

  multi_docker_fixture() {
    installer_controlled_docker() {
      case "$*" in
        *RepoDigests*) printf 'ghcr.io/becoolme/openflare-plane@sha256:%s\n' "$digest_a" ;;
        *'{{.Os}}/{{.Architecture}}'*) printf 'linux/arm64\n' ;;
        *'{{.Id}}'*) printf 'sha256:%s\n' "$platform_config" ;;
        *) return 1 ;;
      esac
    }
  }
  if ! (
    multi_docker_fixture
    compose_verify_first_party_image_digest_or_die \
      "ghcr.io/becoolme/openflare-plane:$OPENFLARE_VERSION" "sha256:$digest_a" \
      "sha256:$platform_manifest" "sha256:$platform_config" linux/arm64
  ); then
    test_fail 'matching multi-platform image evidence was rejected'
    return 1
  fi
  if (
    multi_docker_fixture
    installer_controlled_docker() {
      case "$*" in
        *RepoDigests*) printf 'ghcr.io/becoolme/openflare-plane@sha256:%s\n' "$digest_a" ;;
        *'{{.Os}}/{{.Architecture}}'*) printf 'linux/arm64\n' ;;
        *'{{.Id}}'*) printf 'sha256:%s\n' "$digest_b" ;;
        *) return 1 ;;
      esac
    }
    compose_verify_first_party_image_digest_or_die \
      "ghcr.io/becoolme/openflare-plane:$OPENFLARE_VERSION" "sha256:$digest_a" \
      "sha256:$platform_manifest" "sha256:$platform_config" linux/arm64
  ); then
    test_fail 'platform image ID mismatch was accepted'
    return 1
  fi
  # Containerd image store: {{.Id}} is the pulled manifest list (pull by tag)
  # or the platform image manifest (pull by digest), not the config digest.
  # Both are signed digests for the running platform and must verify.
  local containerd_id
  for containerd_id in "$digest_a" "$platform_manifest"; do
    if ! (
      multi_docker_fixture
      installer_controlled_docker() {
        case "$*" in
          *RepoDigests*) printf 'ghcr.io/becoolme/openflare-plane@sha256:%s\n' "$digest_a" ;;
          *'{{.Os}}/{{.Architecture}}'*) printf 'linux/arm64\n' ;;
          *'{{.Id}}'*) printf 'sha256:%s\n' "$containerd_id" ;;
          *) return 1 ;;
        esac
      }
      compose_verify_first_party_image_digest_or_die \
        "ghcr.io/becoolme/openflare-plane:$OPENFLARE_VERSION" "sha256:$digest_a" \
        "sha256:$platform_manifest" "sha256:$platform_config" linux/arm64
    ); then
      test_fail "containerd-style image ID sha256:$containerd_id was rejected"
      return 1
    fi
  done
  # A malformed image ID still fails closed on either store.
  if (
    multi_docker_fixture
    installer_controlled_docker() {
      case "$*" in
        *RepoDigests*) printf 'ghcr.io/becoolme/openflare-plane@sha256:%s\n' "$digest_a" ;;
        *'{{.Os}}/{{.Architecture}}'*) printf 'linux/arm64\n' ;;
        *'{{.Id}}'*) printf 'sha256:abc\n' ;;
        *) return 1 ;;
      esac
    }
    compose_verify_first_party_image_digest_or_die \
      "ghcr.io/becoolme/openflare-plane:$OPENFLARE_VERSION" "sha256:$digest_a" \
      "sha256:$platform_manifest" "sha256:$platform_config" linux/arm64
  ) 2>/dev/null; then
    test_fail 'malformed image ID was accepted'
    return 1
  fi
  if (
    multi_docker_fixture
    compose_running_platform_or_die() { printf 'linux/s390x'; }
    cp "$asset_dir/multi.txt" "$INSTALLER_TMPDIR/release-image-digests.txt"
    compose_verify_release_image_digests_or_die
  ); then
    test_fail 'unsupported running platform was accepted'
    return 1
  fi
  grep -v 'openflare-container-agent@' "$asset_dir/complete.txt" >"$asset_dir/truncated.txt"
  expect_failure_with 'missing openflare-container-agent' \
    compose_validate_release_image_digest_asset_or_die "$asset_dir/truncated.txt" || return 1
  printf 'ghcr.io/becoolme/openflare-plane:latest\n' >>"$asset_dir/mutable.txt"
  cp "$asset_dir/complete.txt" "$asset_dir/mutable.txt"
  printf 'ghcr.io/becoolme/openflare-plane:latest\n' >>"$asset_dir/mutable.txt"
  expect_failure_with 'malformed release image digest evidence line' \
    compose_validate_release_image_digest_asset_or_die "$asset_dir/mutable.txt" || return 1

  # A missing release asset is the same operator-facing failure as any other
  # unverifiable evidence: no pull may proceed on a silent empty/default file.
  compose_fetch_release_image_digests_missing_asset_fixture() {
    curl() {
      printf '%s\n' 'curl: (22) The requested URL returned error: 404' >&2
      return 22
    }
    compose_fetch_release_image_digests_or_die
  }
  expect_failure_with 'unable to download the release image digest evidence' \
    compose_fetch_release_image_digests_missing_asset_fixture || return 1
  if ! grep -Fq 'refusing to pull unverifiable release images' "$TEST_TMP/expect.err"; then
    test_fail 'missing release asset failure does not explain the fail-closed operator decision'
    return 1
  fi

  # curl's --max-filesize is decorative for chunked responses: a peer that
  # streams past the 64 KiB bound must be refused by the byte-capped sink
  # instead of filling the installer tempdir before verification ever runs.
  compose_fetch_release_image_digests_oversize_fixture() {
    curl() {
      local out=''
      while (($#)); do
        case $1 in
          -o) out=$2; shift 2 ;;
          *) shift ;;
        esac
      done
      [[ -n $out ]] || return 2
      head -c 262144 /dev/zero | tr '\0' 'x' >"$out"
      return 0
    }
    compose_fetch_release_image_digests_or_die
  }
  expect_failure_with 'exceeded the 64 KiB installer bound' \
    compose_fetch_release_image_digests_oversize_fixture || return 1
  local capped_size
  capped_size=$(stat -c %s "$INSTALLER_TMPDIR/release-image-digests.download" 2>/dev/null || stat -f %z "$INSTALLER_TMPDIR/release-image-digests.download" 2>/dev/null || echo 0)
  if (( capped_size > 65537 )); then
    test_fail "byte-capped sink wrote $capped_size bytes — the tempdir fill the bound exists to prevent"
    return 1
  fi

  assert_eq 'openflare-plane' \
    "$(compose_image_repo_name "ghcr.io/becoolme/openflare-plane:$OPENFLARE_VERSION@sha256:$digest_a")" \
    'tag+digest image basename parsing' || return 1

  # Static rendering accepts the release-time tag+digest form only when the
  # digest matches the authenticated evidence; a wrong or malformed stamped
  # digest fails before any pull.
  cp "$asset_dir/complete.txt" "$INSTALLER_TMPDIR/release-image-digests.txt"
  if ! (
    compose_command() {
      if [[ ${1:-} == config && ${2:-} == --images ]]; then
        printf '%s\n' "ghcr.io/becoolme/openflare-plane:$OPENFLARE_VERSION@sha256:$digest_a" "postgres:16@sha256:$digest_a"
      else
        printf '%s\n' 'services: {}'
      fi
    }
    compose_validate_static_or_die
  ); then
    test_fail 'matching tag+digest first-party compose image was rejected'
    return 1
  fi
  stamped_wrong_digest_fixture() {
    compose_command() {
      if [[ ${1:-} == config && ${2:-} == --images ]]; then
        printf '%s\n' "ghcr.io/becoolme/openflare-plane:$OPENFLARE_VERSION@sha256:$digest_b" "postgres:16@sha256:$digest_a"
      else
        printf '%s\n' 'services: {}'
      fi
    }
    compose_validate_static_or_die
  }
  expect_failure_with 'does not match release evidence' stamped_wrong_digest_fixture || return 1
  stamped_malformed_digest_fixture() {
    compose_command() {
      if [[ ${1:-} == config && ${2:-} == --images ]]; then
        printf '%s\n' "ghcr.io/becoolme/openflare-plane:$OPENFLARE_VERSION@sha256:abc" "postgres:16@sha256:$digest_a"
      else
        printf '%s\n' 'services: {}'
      fi
    }
    compose_validate_static_or_die
  }
  expect_failure_with 'malformed digest suffix' stamped_malformed_digest_fixture || return 1
  stamped_double_digest_fixture() {
    compose_command() {
      if [[ ${1:-} == config && ${2:-} == --images ]]; then
        printf '%s\n' "ghcr.io/becoolme/openflare-plane:$OPENFLARE_VERSION@sha256:$digest_a@sha256:$digest_a" "postgres:16@sha256:$digest_a"
      else
        printf '%s\n' 'services: {}'
      fi
    }
    compose_validate_static_or_die
  }
  expect_failure_with 'malformed digest suffix' stamped_double_digest_fixture || return 1

  # Static rendering fails before any pull when a third-party mutable tag
  # enters the compose model.
  if ! (
    compose_command() {
      if [[ ${1:-} == config && ${2:-} == --images ]]; then
        printf '%s\n' "ghcr.io/becoolme/openflare-plane:$OPENFLARE_VERSION" 'postgres:16'
      else
        printf '%s\n' 'services: {}'
      fi
    }
    compose_validate_static_or_die
  ); then
    :
  else
    test_fail 'mutable third-party compose image was accepted'
    return 1
  fi
  if ! (
    compose_command() {
      if [[ ${1:-} == config && ${2:-} == --images ]]; then
        printf '%s\n' "ghcr.io/becoolme/openflare-plane:$OPENFLARE_VERSION" "postgres:16@sha256:$digest_a"
      else
        printf '%s\n' 'services: {}'
      fi
    }
    compose_validate_static_or_die
  ); then
    test_fail 'digest-pinned third-party compose image was rejected'
    return 1
  fi

  # Post-pull admission: the same basename at a different digest is a hard
  # mismatch, while the release digest passes and is recorded with every alias.
  cp "$asset_dir/complete.txt" "$INSTALLER_TMPDIR/release-image-digests.txt"
  compose_command() {
    if [[ ${1:-} == config && ${2:-} == --images ]]; then
      printf '%s\n' "ghcr.io/becoolme/openflare-plane:$OPENFLARE_VERSION"
    else
      printf '%s\n' 'services: {}'
    fi
  }
  installer_controlled_docker() {
    printf 'ghcr.io/becoolme/openflare-plane@sha256:%s\n' "$digest_b"
  }
  expect_failure_with 'pulled digest mismatch' compose_verify_release_image_digests_or_die || return 1
  installer_controlled_docker() {
    printf '%s\n' \
      "ghcr.io/becoolme/openflare-plane@sha256:$digest_a" \
      "mirror.local/openflare-plane@sha256:$digest_a"
  }
  if ! compose_verify_release_image_digests_or_die; then
    test_fail 'matching post-pull release digest evidence was rejected'
    return 1
  fi
  if ! compose_record_image_digests_or_die; then
    test_fail 'digest recording failed for multiple RepoDigest aliases'
    return 1
  fi
  assert_file_line "$OPENFLARE_CONFIG_ROOT/image-digests.txt" \
    "ghcr.io/becoolme/openflare-plane:$OPENFLARE_VERSION ghcr.io/becoolme/openflare-plane@sha256:$digest_a" || return 1
  assert_file_line "$OPENFLARE_CONFIG_ROOT/image-digests.txt" \
    "ghcr.io/becoolme/openflare-plane:$OPENFLARE_VERSION mirror.local/openflare-plane@sha256:$digest_a" || return 1

  # Early evidence fetch: dry-run never touches the network, a missing
  # asset fails before the flag is set, and a successful fetch marks the
  # evidence verified so the pull path reuses it instead of re-downloading.
  if ! (
    curl() { return 99; }
    INSTALLER_DRY_RUN=1
    compose_fetch_release_image_digests_early_or_die
  ); then
    test_fail 'early evidence fetch attempted a network fetch in dry-run'
    return 1
  fi
  early_fetch_missing_asset_fixture() {
    curl() {
      printf '%s\n' 'curl: (22) The requested URL returned error: 404' >&2
      return 22
    }
    INSTALLER_DRY_RUN=0
    compose_fetch_release_image_digests_early_or_die
  }
  expect_failure_with 'unable to download the release image digest evidence' \
    early_fetch_missing_asset_fixture || return 1
  if ! (
    compose_fetch_release_image_digests_or_die() { :; }
    INSTALLER_DRY_RUN=0
    INSTALLER_RELEASE_DIGESTS_VERIFIED=0
    compose_fetch_release_image_digests_early_or_die || exit 1
    [[ $INSTALLER_RELEASE_DIGESTS_VERIFIED == 1 ]] || exit 1
  ); then
    test_fail 'successful early evidence fetch did not mark the evidence verified'
    return 1
  fi
  if ! (
    # exit, not return: expect_failure/assert contexts suppress set -e, and
    # the real fetch dies rather than returning on failure.
    compose_fetch_release_image_digests_or_die() {
      printf '%s\n' 'evidence re-fetch attempted' >&2
      exit 99
    }
    INSTALLER_RELEASE_DIGESTS_VERIFIED=1
    compose_pull_images_or_die
  ); then
    test_fail 'pull path re-fetched evidence the early fetch already verified'
    return 1
  fi
  pull_without_early_evidence_fixture() {
    compose_fetch_release_image_digests_or_die() {
      printf '%s\n' 'evidence fetch attempted' >&2
      exit 99
    }
    INSTALLER_RELEASE_DIGESTS_VERIFIED=0
    compose_pull_images_or_die
  }
  expect_failure_with 'evidence fetch attempted' \
    pull_without_early_evidence_fixture || return 1
}


test_repair_updater() {
  test_begin 'repair-updater validates the existing install and recreates only updater'

  use_isolated_install_paths repair-updater
  INSTALLER_TMPDIR="$TEST_TMP/repair-installer-work"
  mkdir -p "$INSTALLER_TMPDIR" "$OPENFLARE_INSTALL_DIR" "$OPENFLARE_CONFIG_ROOT"
  : >"$OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.yml"
  : >"$OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.containers.yml"
  : >"$OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.standalone-containers.yml"
  cat >"$OPENFLARE_ENV_FILE" <<EOF_REPAIR
OPENFLARE_INSTALL_DIR=$OPENFLARE_INSTALL_DIR
OPENFLARE_CONFIG_ROOT=$OPENFLARE_CONFIG_ROOT
OPENFLARE_ENV_FILE=$OPENFLARE_ENV_FILE
OPENFLARE_IMAGE_TAG=v1.2.3
OPENFLARE_ENABLE_UPDATER=1
OPENFLARE_ENABLE_CONTAINERS=1
OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
OPENFLARE_REGISTRY=ghcr.io/becoolme
OF_DOCKER_SOCKET_GID=998
COMPOSE_PROFILES=tls,update,containers
EOF_REPAIR
  chmod 600 "$OPENFLARE_ENV_FILE"

  local log="$TEST_TMP/repair-compose.log"
  : >"$log"
  if ! (
    INSTALLER_DRY_RUN=0
    REPAIR_CONTAINERS_ENABLED=1
    REPAIR_STANDALONE_CONTAINERS_ENABLED=1
    installer_controlled_environment_exec() {
      printf 'keys=%s\n' "$1" >>"$log"
      printf 'profiles=%s\n' "${COMPOSE_PROFILES:-}" >>"$log"
      printf '%s\n' "$@" >>"$log"
      printf 'OPENFLARE_IMAGE_TAG=%s\n' "${OPENFLARE_IMAGE_TAG:-missing}" >>"$log"
    }
    repair_write_compose_override_or_die
    repair_compose_command v1.2.4 config --services
  ); then
    test_fail 'repair compose command construction failed'
    return 1
  fi
  grep -Fqx -- "$OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.containers.yml" "$log" || {
    test_fail "repair compose omitted the containers overlay: $(cat "$log")"
    return 1
  }
  grep -Fqx -- "$OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.standalone-containers.yml" "$log" || {
    test_fail "repair compose omitted the standalone overlay: $(cat "$log")"
    return 1
  }
  grep -Fqx -- 'profiles=update,containers' "$log" || {
    test_fail "repair compose did not enable exactly the updater and containers profiles: $(cat "$log")"
    return 1
  }
  grep -Fq 'keys=COMPOSE_PROFILES:OPENFLARE_IMAGE_TAG' "$log" || {
    test_fail "repair compose did not deliberately pass the target tag override: $(cat "$log")"
    return 1
  }
  grep -Fq 'OPENFLARE_IMAGE_TAG=v1.2.4' "$log" || {
    test_fail "repair compose target override missing: $(cat "$log")"
    return 1
  }
  grep -Fqx -- "$INSTALLER_TMPDIR/repair-updater-compose.yml" "$log" || {
    test_fail "repair compose omitted the temporary updater compatibility override: $(cat "$log")"
    return 1
  }
  grep -Fqx -- "    cap_drop: ['ALL']" "$INSTALLER_TMPDIR/repair-updater-compose.yml" || {
    test_fail "repair override did not retain updater capability hardening: $(cat "$INSTALLER_TMPDIR/repair-updater-compose.yml")"
    return 1
  }
  grep -Fqx -- "    security_opt: ['no-new-privileges:true']" "$INSTALLER_TMPDIR/repair-updater-compose.yml" || {
    test_fail "repair override did not retain no-new-privileges hardening: $(cat "$INSTALLER_TMPDIR/repair-updater-compose.yml")"
    return 1
  }
  grep -Fqx -- "    group_add: ['998', '10002']" "$INSTALLER_TMPDIR/repair-updater-compose.yml" || {
    test_fail "repair override did not grant the socket and state groups: $(cat "$INSTALLER_TMPDIR/repair-updater-compose.yml")"
    return 1
  }
  grep -Fqx -- "      OPENFLARE_REPO_DIR: '$OPENFLARE_INSTALL_DIR'" "$INSTALLER_TMPDIR/repair-updater-compose.yml" || {
    test_fail "repair override did not use the host checkout path inside the updater: $(cat "$INSTALLER_TMPDIR/repair-updater-compose.yml")"
    return 1
  }
  grep -Fqx -- "      OPENFLARE_ENV_FILE: '$OPENFLARE_ENV_FILE'" "$INSTALLER_TMPDIR/repair-updater-compose.yml" || {
    test_fail "repair override did not use the host env-file path inside the updater: $(cat "$INSTALLER_TMPDIR/repair-updater-compose.yml")"
    return 1
  }
  grep -Fqx -- "      OPENFLARE_CONFIG_ROOT: '$OPENFLARE_CONFIG_ROOT'" "$INSTALLER_TMPDIR/repair-updater-compose.yml" || {
    test_fail "repair override did not use the host config-root path inside the updater: $(cat "$INSTALLER_TMPDIR/repair-updater-compose.yml")"
    return 1
  }
  grep -Fqx -- "        target: '$OPENFLARE_INSTALL_DIR'" "$INSTALLER_TMPDIR/repair-updater-compose.yml" || {
    test_fail "repair override did not mount the checkout at its host path: $(cat "$INSTALLER_TMPDIR/repair-updater-compose.yml")"
    return 1
  }
  grep -Fqx -- "        target: '$OPENFLARE_CONFIG_ROOT'" "$INSTALLER_TMPDIR/repair-updater-compose.yml" || {
    test_fail "repair override did not mount the config root at its host path: $(cat "$INSTALLER_TMPDIR/repair-updater-compose.yml")"
    return 1
  }

  cp "$OPENFLARE_ENV_FILE" "$TEST_TMP/repair-valid.env"
  local bad_gid
  for bad_gid in abc 0998 4294967295; do
    sed "s/^OF_DOCKER_SOCKET_GID=998$/OF_DOCKER_SOCKET_GID=$bad_gid/" \
      "$TEST_TMP/repair-valid.env" >"$OPENFLARE_ENV_FILE"
    expect_failure_with 'OF_DOCKER_SOCKET_GID in the env file is not a numeric group id' \
      repair_docker_socket_gid_or_die || return 1
  done
  grep -v '^OF_DOCKER_SOCKET_GID=' "$TEST_TMP/repair-valid.env" >"$OPENFLARE_ENV_FILE"
  local repair_sock="$TEST_TMP/repair-docker.sock" detected_gid=''
  python3 -c 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$repair_sock"
  if ! detected_gid=$(
    INSTALLER_DOCKER_SOCKET_PATH=$repair_sock
    stat() {
      [[ ${1:-} == -L ]] || return 1
      printf '977\n'
    }
    repair_docker_socket_gid_or_die
  ); then
    test_fail 'repair did not detect the Docker socket group when the env file had no record'
    return 1
  fi
  assert_eq 977 "$detected_gid" 'repair detected Docker socket group' || return 1
  cat "$TEST_TMP/repair-valid.env" >"$OPENFLARE_ENV_FILE"

  local repair_log="$TEST_TMP/repair-flow.log"
  : >"$repair_log"
  if ! (
    INSTALLER_RECONFIGURE=0
    INSTALLER_DRY_RUN=0
    OPENFLARE_INSTALLER_RELEASE_TAG=dev
    OPENFLARE_VERSION=v1.2.4
    command_exists() { [[ $1 == docker || $1 == curl ]]; }
    installer_updater_exclusion_check() { printf 'exclusion\n' >>"$repair_log"; }
    repair_compose_command() {
      local target=$1
      shift
      printf 'target=%s\n' "$target" >>"$repair_log"
      printf '%s\n' "$@" >>"$repair_log"
      if [[ ${1:-} == config ]]; then
        printf '%s\n' updater
      fi
    }
    compose_fetch_release_image_digests_or_die() {
      cat >"$INSTALLER_TMPDIR/release-image-digests.txt" <<'EOF_DIGESTS'
ghcr.io/becoolme/openflare-host@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
ghcr.io/becoolme/openflare-provider@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
ghcr.io/becoolme/openflare-sql@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
ghcr.io/becoolme/openflare-cell-controller@sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd
ghcr.io/becoolme/openflare-container-agent@sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee
ghcr.io/becoolme/openflare-plane@sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff
ghcr.io/becoolme/openflare-console@sha256:1111111111111111111111111111111111111111111111111111111111111111
ghcr.io/becoolme/openflare-updater@sha256:2222222222222222222222222222222222222222222222222222222222222222
ghcr.io/becoolme/openflare-git-builder@sha256:3333333333333333333333333333333333333333333333333333333333333333
ghcr.io/becoolme/openflare-git-runner@sha256:4444444444444444444444444444444444444444444444444444444444444444
ghcr.io/becoolme/openflare-cell-router@sha256:5555555555555555555555555555555555555555555555555555555555555555
ghcr.io/becoolme/openflare-backup-runner@sha256:6666666666666666666666666666666666666666666666666666666666666666
EOF_DIGESTS
    }
    compose_verify_first_party_image_digest_or_die() {
      printf 'verify-image=%s digest=%s\n' "$1" "$2" >>"$repair_log"
    }
    installer_controlled_docker() {
      if [[ ${1:-} == run ]]; then
        printf 'normalize\n' >>"$repair_log"
      fi
      local arg
      for arg in "$@"; do
        printf 'docker:%s\n' "$arg" >>"$repair_log"
      done
    }
    repair_wait_for_updater_or_die() { printf '%s\n' updater-ctr; }
    installer_repair_updater_or_die
  ) 2>"$TEST_TMP/repair-success.err"; then
    test_fail "repair success path failed: $(cat "$TEST_TMP/repair-success.err")"
    return 1
  fi
  grep -Fq 'exclusion' "$repair_log" || {
    test_fail "repair did not check updater job exclusion: $(cat "$repair_log")"
    return 1
  }
  grep -Fqx 'config' "$repair_log" || {
    test_fail "repair did not validate the compose model first: $(cat "$repair_log")"
    return 1
  }
  grep -Fqx 'pull' "$repair_log" || {
    test_fail "repair did not pull only updater: $(cat "$repair_log")"
    return 1
  }
  grep -Fq 'verify-image=ghcr.io/becoolme/openflare-updater:v1.2.4 digest=sha256:2222222222222222222222222222222222222222222222222222222222222222' "$repair_log" || {
    test_fail "repair did not verify the updater digest: $(cat "$repair_log")"
    return 1
  }
  grep -Fqx -- '--no-deps' "$repair_log" || {
    test_fail "repair did not recreate only updater: $(cat "$repair_log")"
    return 1
  }
  grep -Fqx 'normalize' "$repair_log" || {
    test_fail "repair did not normalize legacy updater storage: $(cat "$repair_log")"
    return 1
  }
  grep -Fqx 'docker:ghcr.io/becoolme/openflare-updater:v1.2.4' "$repair_log" || {
    test_fail "repair storage helper did not use the verified target image: $(cat "$repair_log")"
    return 1
  }
  grep -Fqx 'docker:/app/lib/storage-init.mjs' "$repair_log" || {
    test_fail "repair did not run the target image's storage helper: $(cat "$repair_log")"
    return 1
  }
  grep -Fqx 'docker:--updater-repair' "$repair_log" || {
    test_fail "repair did not select the updater-only storage normalization: $(cat "$repair_log")"
    return 1
  }
  grep -Fqx "docker:type=bind,source=$OPENFLARE_INSTALL_DIR,target=/checkout" "$repair_log" || {
    test_fail "repair storage helper did not mount the checkout: $(cat "$repair_log")"
    return 1
  }
  grep -Fqx "docker:type=bind,source=$OPENFLARE_CONFIG_ROOT,target=/config-root" "$repair_log" || {
    test_fail "repair storage helper did not mount the config root: $(cat "$repair_log")"
    return 1
  }
  grep -Fqx 'docker:type=volume,source=openflare-all-in-one_updater-state,target=/state' "$repair_log" || {
    test_fail "repair storage helper did not mount the updater state volume: $(cat "$repair_log")"
    return 1
  }
  local pull_line verify_line normalize_line up_line
  pull_line=$(grep -n '^pull$' "$repair_log" | head -n 1 | cut -d: -f1)
  verify_line=$(grep -n '^verify-image=' "$repair_log" | head -n 1 | cut -d: -f1)
  normalize_line=$(grep -n '^normalize$' "$repair_log" | head -n 1 | cut -d: -f1)
  up_line=$(grep -n '^up$' "$repair_log" | head -n 1 | cut -d: -f1)
  if [[ -z $pull_line || -z $verify_line || -z $normalize_line || -z $up_line ]] || \
      ((pull_line >= verify_line || verify_line >= normalize_line || normalize_line >= up_line)); then
    test_fail "repair did not order pull, digest verification, storage normalization and recreate: $(cat "$repair_log")"
    return 1
  fi
  for expected in \
    'docker:--pull' \
    'docker:never' \
    'docker:--network' \
    'docker:none' \
    'docker:--user' \
    'docker:0:0' \
    'docker:--cap-drop' \
    'docker:ALL' \
    'docker:--cap-add' \
    'docker:CHOWN' \
    'docker:DAC_OVERRIDE' \
    'docker:DAC_READ_SEARCH' \
    'docker:FOWNER' \
    'docker:--security-opt' \
    'docker:no-new-privileges:true' \
    'docker:--read-only'; do
    grep -Fqx "$expected" "$repair_log" || {
      test_fail "repair storage helper missed hardening argument ${expected#docker:}: $(cat "$repair_log")"
      return 1
    }
  done

  if (
    installer_controlled_docker() { return 1; }
    repair_normalize_updater_storage_or_die ghcr.io/becoolme/openflare-updater:v1.2.4
  ) 2>"$TEST_TMP/repair-storage-failure.err"; then
    test_fail 'repair continued when legacy storage normalization failed'
    return 1
  fi
  grep -Fq 'E_REPAIR_UPDATER_STORAGE' "$TEST_TMP/repair-storage-failure.err" || {
    test_fail "storage normalization failure did not fail closed with the repair error: $(cat "$TEST_TMP/repair-storage-failure.err")"
    return 1
  }

  if (
    INSTALLER_RECONFIGURE=0
    INSTALLER_DRY_RUN=0
    OPENFLARE_INSTALLER_RELEASE_TAG=dev
    OPENFLARE_VERSION=v1.2.4
    command_exists() { [[ $1 == docker || $1 == curl ]]; }
    installer_updater_exclusion_check() { :; }
    sed -e '/^OPENFLARE_ENABLE_UPDATER=/d' \
      -e 's/^COMPOSE_PROFILES=.*/COMPOSE_PROFILES=tls,containers/' \
      "$OPENFLARE_ENV_FILE" >"$TEST_TMP/repair-disabled.env"
    cat "$TEST_TMP/repair-disabled.env" >"$OPENFLARE_ENV_FILE"
    installer_repair_updater_or_die
  ) 2>"$TEST_TMP/repair-disabled.err"; then
    test_fail 'repair implicitly enabled a disabled updater'
    return 1
  fi
  grep -Fq 'E_REPAIR_UPDATER_DISABLED' "$TEST_TMP/repair-disabled.err" || {
    test_fail "disabled updater did not fail closed: $(cat "$TEST_TMP/repair-disabled.err")"
    return 1
  }
}

DOCTOR_TEST_TOKEN='doctor-admin-token-5f2c9e1a7b'
DOCTOR_TEST_DB_PASSWORD='doctor-db-password-81d0c3'
# Sat, 05 Dec 2026 12:00:00 GMT
DOCTOR_TEST_NOW=1796472000

# The host paths docker compose mounts without creating them
# (scripts/upgrade/host-state.json), as a fresh install leaves them.
doctor_test_host_state() {
  local root=$1 secret
  mkdir -p "$root/acme-ca" "$root/secrets" "$root/config/traefik-dynamic"
  : >"$root/config/traefik.yml"
  for secret in database_url postgres_password cloudflare_zone_api_token cloudflare_dns_api_token git_runner_token; do
    printf 'fixture\n' >"$root/secrets/$secret"
  done
}

doctor_test_fixture() {
  local name=$1
  use_isolated_install_paths "$name"
  INSTALLER_TMPDIR="$TEST_TMP/$name/work"
  mkdir -p "$INSTALLER_TMPDIR" "$OPENFLARE_INSTALL_DIR" "$OPENFLARE_CONFIG_ROOT"
  cat >"$OPENFLARE_ENV_FILE" <<EOF_DOCTOR
OPENFLARE_IMAGE_TAG=v1.2.3
OPENFLARE_INSTALL_DIR=$OPENFLARE_INSTALL_DIR
OPENFLARE_CONSOLE_HOST=console.example.com
OPENFLARE_API_HOST=api.example.com
OPENFLARE_WORKER_BASE_DOMAIN=example.com
OPENFLARE_PUBLIC_IPV4=203.0.113.10
OPENFLARE_CLOUDFLARE_EDGE_MODE=dns-only
OPENFLARE_TRAEFIK_TRUSTED_IPS=
COMPOSE_PROFILES=tls,gitdeploy
PLANE_ADMIN_TOKEN=$DOCTOR_TEST_TOKEN
POSTGRES_PASSWORD="$DOCTOR_TEST_DB_PASSWORD"
OPENFLARE_BACKUP_AGE_RECIPIENTS="age1qyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqs3290gq"
EOF_DOCTOR
  chmod 600 "$OPENFLARE_ENV_FILE"
  doctor_test_host_state "$OPENFLARE_CONFIG_ROOT"
  DOCTOR_TEST_MEMINFO="$TEST_TMP/$name/meminfo"
  printf 'MemTotal:        4028248 kB\nMemFree:          512000 kB\nMemAvailable:    2048000 kB\n' >"$DOCTOR_TEST_MEMINFO"

  DOCTOR_TEST_CELL_CONFIG_DIR="$TEST_TMP/$name/cell-config"
  mkdir -p "$DOCTOR_TEST_CELL_CONFIG_DIR"
  cat >"$DOCTOR_TEST_CELL_CONFIG_DIR/of-host.toml" <<'EOF_DOCTOR_HOST'
cellId = "local"
listenAddr = "0.0.0.0:8080"

[ingress.clientIp]
trustedCidrs = ["172.31.42.250/32", "172.31.42.248/32"]
EOF_DOCTOR_HOST
  : >"$DOCTOR_TEST_CELL_CONFIG_DIR/of-provider.toml"
  : >"$DOCTOR_TEST_CELL_CONFIG_DIR/of-sql.toml"
  : >"$DOCTOR_TEST_CELL_CONFIG_DIR/cell-controller.toml"
  local doctor_template_dir="$OPENFLARE_INSTALL_DIR/deploy/docker/all-in-one/config"
  mkdir -p "$doctor_template_dir"
  : >"$doctor_template_dir/of-host.toml"
  : >"$doctor_template_dir/of-provider.toml"
  : >"$doctor_template_dir/of-sql.toml"
  : >"$doctor_template_dir/cell-controller.toml"
  touch -t 202001010000 "$doctor_template_dir"/*.toml

  DOCTOR_TEST_PS='postgres|oa-postgres-1|running|Up 2 hours (healthy)
plane|oa-plane-1|running|Up 2 hours (healthy)
console|oa-console-1|running|Up 2 hours (healthy)
of-host|oa-of-host-1|running|Up 2 hours (healthy)
cell-controller|oa-cell-controller-1|running|Up 2 hours
plane-loopback|oa-plane-loopback-1|running|Up 2 hours
cell-router|oa-cell-router-1|running|Up 2 hours (healthy)
backup-runner|oa-backup-runner-1|running|Up 2 hours
git-runner|oa-git-runner-1|running|Up 2 hours
traefik|oa-traefik-1|running|Up 2 hours (healthy)
cell-init|oa-cell-init-1|exited|Exited (0) 2 hours ago'
  DOCTOR_TEST_DNS=203.0.113.10
  DOCTOR_TEST_CERT_SOON=0
  DOCTOR_TEST_PUBLICATIONS='{"data":{"publications":[{"revision":42,"ackStatus":"ACKED","issuedAt":"2026-12-05T11:55:00.000Z"}]}}'
  DOCTOR_TEST_BACKUPS='{"data":{"backups":[{"id":"b2","kind":"scheduled","status":"done","requestedAt":"2026-12-05T06:00:00.000Z","finishedAt":"2026-12-05T06:01:00.000Z","uploads":[{"destinationId":"d1","name":"r2","status":"done"}]},{"id":"b1","status":"done","requestedAt":"2026-12-04T06:00:00.000Z","finishedAt":"2026-12-04T06:01:00.000Z","uploads":[]}]}}'
  DOCTOR_TEST_DESTINATIONS='{"data":{"destinations":[{"id":"d1","name":"r2","type":"s3","endpoint":"https://***@r2.example.com","bucket":"of-backups","accessKey":"AKIAEXAMPLE","enabled":true}]}}'
  DOCTOR_TEST_BUCKETS='{"data":{"buckets":[]}}'
  DOCTOR_TEST_R2_STATS='{"data":{"operations":[]}}'
  DOCTOR_TEST_PLANE_PROBE_RC=0
  DOCTOR_TEST_DOCKER_IMAGES=''
  DOCTOR_TEST_IMAGE_SIZES=''
}

# Runs doctor against the fixture with every host probe mocked. Prints the
# report to $DOCTOR_TEST_OUT and sets DOCTOR_TEST_RC.
doctor_test_run() {
  DOCTOR_TEST_OUT="$INSTALLER_TMPDIR/../doctor.out"
  DOCTOR_TEST_CALLS="$INSTALLER_TMPDIR/../doctor.calls"
  : >"$DOCTOR_TEST_CALLS"
  if (
    SECRET_PLANE_ADMIN_TOKEN=''
    SECRET_REDACTION_VALUES=()
    DOCTOR_MEMINFO_FILE=$DOCTOR_TEST_MEMINFO
    installer_prepare_tls_ca_bundle_or_die() {
      INSTALLER_CURL_CA_ARGS=()
      INSTALLER_OPENSSL_CA_ARGS=()
    }
    installer_controlled_docker() {
      local IFS=' '
      printf 'docker %s\n' "$*" >>"$DOCTOR_TEST_CALLS"
      case $1 in
        ps)
          case "$*" in
            *'{{.Label'*) printf '%s\n' "$DOCTOR_TEST_PS" ;;
            *'com.docker.compose.service=plane'*) printf 'oa-plane-1\n' ;;
            *'com.docker.compose.service=traefik'*) printf 'oa-traefik-1\n' ;;
            *) return 0 ;;
          esac
          ;;
        info)
          if [[ $* == *Runtimes* ]]; then
            printf '%s\n' "${DOCTOR_TEST_RUNTIMES:-{\"runc\":{}}}"
          else
            printf '/var/lib/docker\n'
          fi
          ;;
        image)
          if [[ $2 == ls ]]; then
            [[ -n ${DOCTOR_TEST_DOCKER_IMAGES:-} ]] && printf '%s\n' "$DOCTOR_TEST_DOCKER_IMAGES"
            return 0
          elif [[ $2 == inspect ]]; then
            local wanted_id=$3 size
            size=$(awk -F'|' -v wanted="$wanted_id" '$1 == wanted {print $2; exit}' <<<"${DOCTOR_TEST_IMAGE_SIZES:-}")
            [[ -n $size ]] || return 1
            printf '%s\n' "$size"
            return 0
          fi
          ;;
        inspect)
          if [[ $* == *NetworkSettings.Networks* ]]; then
            case $* in
              *oa-cell-router-1*) printf '%s\n' "${DOCTOR_TEST_ROUTER_IP:-172.31.42.248}" ;;
              *oa-traefik-1*) printf '%s\n' "${DOCTOR_TEST_TRAEFIK_IP:-172.31.42.250}" ;;
            esac
          else
            printf 'running\n'
          fi
          ;;
        volume)
          if [[ $* == *cell-config* ]]; then
            printf '%s\n' "$DOCTOR_TEST_CELL_CONFIG_DIR"
          fi
          ;;
        port)
          printf '127.0.0.1:8787\n'
          ;;
        exec)
          case "$*" in
            *'test -w /backups'*) return 0 ;;
            *node*) [[ $DOCTOR_TEST_PLANE_PROBE_RC == 0 ]] || { printf 'ECONNREFUSED\n' >&2; return 1; } ;;
          esac
          ;;
      esac
    }
    edge_curl() {
      local out='' url='' head=0
      while (($#)); do
        case $1 in
          -o) out=$2; shift ;;
          -I) head=1 ;;
          --resolve) printf 'resolve %s\n' "$2" >>"$DOCTOR_TEST_CALLS"; shift ;;
          *) url=$1 ;;
        esac
        shift
      done
      printf 'curl %s\n' "$url" >>"$DOCTOR_TEST_CALLS"
      if ((head)); then
        printf 'HTTP/2 200\r\ndate: Sat, 05 Dec 2026 12:00:04 GMT\r\n\r\n'
        return 0
      fi
      case $url in
        https://openflare-doctor-probe.example.com/) printf '404 page not found\n' >"$out"; printf 404 ;;
        */api/v1/cells/local/publications*) printf '%s' "$DOCTOR_TEST_PUBLICATIONS" >"$out"; printf 200 ;;
        */api/v1/cells/local/r2/buckets*) printf '%s' "$DOCTOR_TEST_BUCKETS" >"$out"; printf 200 ;;
        */api/v1/cells) printf '{"data":{"cells":[{"cellId":"local","status":"ACTIVE"}]}}' >"$out"; printf 200 ;;
        */api/v1/observability/operations*) printf '%s' "$DOCTOR_TEST_R2_STATS" >"$out"; printf 200 ;;
        */api/v1/backups) printf '%s' "$DOCTOR_TEST_BACKUPS" >"$out"; printf 200 ;;
        */api/v1/backup-destinations) printf '%s' "$DOCTOR_TEST_DESTINATIONS" >"$out"; printf 200 ;;
        *) printf 'unexpected url %s\n' "$url" >&2; return 7 ;;
      esac
    }
    edge_openssl() {
      local IFS=' '
      case $1 in
        s_client)
          printf 'openssl %s\n' "$*" >>"$DOCTOR_TEST_CALLS"
          printf -- '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n'
          ;;
        x509)
          case "$*" in
            *-enddate*) printf 'notAfter=Feb 20 12:00:00 2027 GMT\n' ;;
            *'-checkend 0'*) return 0 ;;
            *-checkend*) [[ $DOCTOR_TEST_CERT_SOON == 0 ]] ;;
          esac
          ;;
      esac
    }
    doctor_have_dig() { return 0; }
    doctor_dig() {
      local name=${*: -1}
      printf 'dig %s\n' "$name" >>"$DOCTOR_TEST_CALLS"
      printf '%s\n' "$DOCTOR_TEST_DNS"
    }
    doctor_now_epoch() { printf '%s\n' "$DOCTOR_TEST_NOW"; }
    doctor_df_free_kib() { printf '52428800\n'; }
    doctor_df_usage_kib() { printf '%s\n' "${DOCTOR_TEST_DISK_USAGE:-52428800 0 52428800}"; }
    doctor_reclaimable_old_release_images_bytes() { printf '%s\n' "${DOCTOR_TEST_RECLAIM_IMAGES:-0}"; }
    doctor_journal_usage_bytes() { printf '%s\n' "${DOCTOR_TEST_RECLAIM_JOURNAL:-0}"; }
    doctor_reclaimable_snapshot_staging_bytes() { printf '%s\n' "${DOCTOR_TEST_RECLAIM_STAGING:-0}"; }
    installer_doctor_run
  ) >"$DOCTOR_TEST_OUT" 2>&1; then
    DOCTOR_TEST_RC=0
  else
    DOCTOR_TEST_RC=$?
  fi
}

doctor_test_expect_line() {
  local pattern=$1
  if ! grep -Eq -- "$pattern" "$DOCTOR_TEST_OUT"; then
    test_fail "doctor report lacks /$pattern/: $(cat "$DOCTOR_TEST_OUT")"
    return 1
  fi
}

doctor_test_assert_no_secrets() {
  if grep -Fq -- "$DOCTOR_TEST_TOKEN" "$DOCTOR_TEST_OUT" || grep -Fq -- "$DOCTOR_TEST_DB_PASSWORD" "$DOCTOR_TEST_OUT"; then
    test_fail "doctor printed a secret: $(cat "$DOCTOR_TEST_OUT")"
    return 1
  fi
}

test_doctor_reports_disk_pressure_and_reclaimable() {
  test_begin 'doctor warns above 85% disk usage and lists largest reclaimable items'
  doctor_test_fixture doctor-disk-pressure
  # 100 GiB total, 90 GiB used (90%), 10 GiB free: above 85% but not the
  # existing 10 GiB free warning floor, so only the percent check warns.
  DOCTOR_TEST_DISK_USAGE='104857600 94371840 10485760'
  DOCTOR_TEST_RECLAIM_IMAGES='1073741824'
  DOCTOR_TEST_RECLAIM_JOURNAL='536870912'
  DOCTOR_TEST_RECLAIM_STAGING='67108864'
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "disk pressure warning keeps exit 0 ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^WARN  disk +.*: 90% used, 10 GiB free' || return 1
  doctor_test_expect_line '^INFO  reclaimable +old release images: 1\.0 GiB$' || return 1
  doctor_test_expect_line '^INFO  reclaimable +journal: 512\.0 MiB$' || return 1
  doctor_test_expect_line '^INFO  reclaimable +orphaned snapshot staging: 64\.0 MiB$' || return 1
  local reclaim_order
  reclaim_order=$(grep '^INFO  reclaimable' "$DOCTOR_TEST_OUT" | sed -n 's/.*reclaimable  *//p' | cut -d: -f1 | paste -sd, -)
  assert_eq 'old release images,journal,orphaned snapshot staging' "$reclaim_order" 'reclaimable items sorted largest first' || return 1

  doctor_test_fixture doctor-disk-full
  DOCTOR_TEST_DISK_USAGE='104857600 104857600 0'
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "full disk fails doctor ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  disk +.*: only 0 MiB free \(100% used\)' || return 1

  assert_eq 1610612736 "$(doctor_human_bytes_to_int 1.5 G)" 'human size parser' || return 1
  local image_bytes
  image_bytes=$(
    DOCTOR_DOCKER_OK=1
    INSTALLER_TMPDIR="$TEST_TMP/doctor-images"
    mkdir -p "$INSTALLER_TMPDIR"
    installer_controlled_docker() {
      case "$1 $2" in
        'image ls')
          printf '%s\n' \
            'sha256:old|ghcr.io/becoolme/openflare-plane|v0.1.0|1.0GB' \
            'sha256:old|ghcr.io/becoolme/openflare-plane|v0.1.1|1.0GB' \
            'sha256:active|ghcr.io/becoolme/openflare-console|v0.2.0|2.0GB' \
            'sha256:other|alpine|latest|5MB'
          ;;
        'ps -aq') printf 'ctr1\n' ;;
        inspect*) printf 'sha256:active\n' ;;
        *) return 1 ;;
      esac
    }
    doctor_reclaimable_old_release_images_bytes
  ) || { test_fail 'reclaimable image scan failed'; return 1; }
  assert_eq 1073741824 "$image_bytes" 'old release images skip active and non-OpenFlare images and dedupe ids' || return 1
}

test_journald_dropin_written() {
  test_begin 'installer writes the journald SystemMaxUse drop-in and keeps it idempotent'
  local dropin_dir="$TEST_TMP/journald-dropin"
  local dropin="$dropin_dir/60-openflare.conf"
  INSTALLER_JOURNALD_DROPIN_PATH=$dropin
  INSTALLER_DRY_RUN=0
  write_journald_cap_or_die || { test_fail 'journald drop-in write failed'; return 1; }
  assert_file_line "$dropin" '[Journal]' || return 1
  assert_file_line "$dropin" 'SystemMaxUse=1G' || return 1
  assert_eq 644 "$(file_mode "$dropin")" 'journald drop-in mode' || return 1

  # A second install/reconfigure leaves identical content in place.
  printf 'stale
' >"$dropin"
  write_journald_cap_or_die || { test_fail 'journald drop-in rewrite failed'; return 1; }
  assert_file_line "$dropin" 'SystemMaxUse=1G' || return 1
  if grep -Fqx 'stale' "$dropin"; then
    test_fail 'journald drop-in kept stale content'
    return 1
  fi

  local dry="$TEST_TMP/journald-dry/60-openflare.conf"
  INSTALLER_JOURNALD_DROPIN_PATH=$dry
  INSTALLER_DRY_RUN=1
  write_journald_cap_or_die || { test_fail 'dry-run journald drop-in failed'; return 1; }
  [[ ! -e $dry ]] || { test_fail 'dry-run created the journald drop-in'; return 1; }

  INSTALLER_DRY_RUN=0
  INSTALLER_JOURNALD_DROPIN_PATH=/60-openflare.conf
  expect_failure_with 'must be inside a dedicated directory' write_journald_cap_or_die || return 1
  unset INSTALLER_JOURNALD_DROPIN_PATH INSTALLER_DRY_RUN
}

test_doctor_cli_parsing() {
  test_begin 'doctor is selected by --doctor or the doctor subcommand and refuses mutating modes'
  installer_init_defaults
  installer_parse_args --doctor --config-root "$TEST_TMP/doctor-cli"
  assert_eq 1 "$INSTALLER_DOCTOR" '--doctor parsing' || return 1
  installer_init_defaults
  installer_parse_args doctor
  assert_eq 1 "$INSTALLER_DOCTOR" 'doctor subcommand parsing' || return 1
  installer_init_defaults
  assert_eq 0 "$INSTALLER_DOCTOR" 'doctor default' || return 1
  installer_usage | grep -Fq 'install.sh doctor' || {
    test_fail 'usage does not mention install.sh doctor'
    return 1
  }
  INSTALLER_DOCTOR=1
  INSTALLER_REPAIR_UPDATER=1
  expect_failure_with '--doctor cannot be combined' installer_doctor_or_exit || return 1
  INSTALLER_REPAIR_UPDATER=0
  INSTALLER_RECONFIGURE=1
  expect_failure_with '--doctor cannot be combined' installer_doctor_or_exit || return 1
  INSTALLER_RECONFIGURE=0
  INSTALLER_DOCTOR=0
}

test_doctor_reports_standalone_public_tcp() {
  test_begin 'doctor reports standalone public TCP state and the firewall reminder'
  doctor_test_fixture doctor-standalone-tcp
  printf 'OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1\nOF_STANDALONE_PUBLIC_TCP_ADDRESS=203.0.113.10\nOF_STANDALONE_PUBLIC_TCP_PORTS=21000-21099\n' >>"$OPENFLARE_ENV_FILE"
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "standalone public TCP doctor exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^PASS  standalone-tcp +public TCP 203.0.113.10 ports 21000-21099 \(allow this TCP range in the host firewall / cloud security group\)' || return 1

  doctor_test_fixture doctor-standalone-tcp-off
  printf 'OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1\nOF_STANDALONE_PUBLIC_TCP_ADDRESS=off\n' >>"$OPENFLARE_ENV_FILE"
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "standalone public TCP opt-out exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^PASS  standalone-tcp +public TCP off \(operator opt-out\)' || return 1

  doctor_test_fixture doctor-standalone-tcp-empty
  printf 'OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1\n' >>"$OPENFLARE_ENV_FILE"
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "standalone public TCP off exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^WARN  standalone-tcp +public TCP is off' || return 1
  doctor_test_expect_line 'standalone-public-tcp-address <address>' || return 1
}

test_doctor_reports_builds_profile() {
  test_begin 'doctor validates the builds profile registry settings and expects its services'
  # Healthy builds profile: settings present, secret/TLS files non-empty,
  # and dockerd provides runsc.
  doctor_test_fixture doctor-builds
  DOCTOR_TEST_RUNTIMES='{"runc":{},"runsc":{}}'
  sed -i.bak 's/^COMPOSE_PROFILES=.*/COMPOSE_PROFILES=tls,gitdeploy,builds/' "$OPENFLARE_ENV_FILE"
  rm -f "$OPENFLARE_ENV_FILE.bak"
  DOCTOR_TEST_PS+=$'\nbuild-registry|oa-build-registry-1|running|Up 2 hours (healthy)'
  DOCTOR_TEST_PS+=$'\nbuild-registry-upstream|oa-build-registry-upstream-1|running|Up 2 hours'
  DOCTOR_TEST_PS+=$'\nbuild-runner|oa-build-runner-1|running|Up 2 hours'
  mkdir -p "$OPENFLARE_CONFIG_ROOT/secrets"
  printf 'build-runner-token-for-doctor-test\n' >"$OPENFLARE_CONFIG_ROOT/secrets/build_runner_token"
  printf 'registry-credential-secret-for-doctor-test\n' >"$OPENFLARE_CONFIG_ROOT/secrets/build_registry_credential_secret"
  printf 'registry-tls-cert-for-doctor-test\n' >"$OPENFLARE_CONFIG_ROOT/secrets/build_registry_tls_cert"
  printf 'registry-tls-key-for-doctor-test\n' >"$OPENFLARE_CONFIG_ROOT/secrets/build_registry_tls_key"
  cat >>"$OPENFLARE_ENV_FILE" <<EOF_BUILDS
PLANE_IMAGE_BUILDS=1
PLANE_BUILD_REGISTRY_HOST=registry.example.com
PLANE_BUILD_RUNNER_TOKEN_FILE=/run/secrets/build_runner_token
PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE=/run/secrets/build_registry_credential_secret
OPENFLARE_BUILD_RUNNER_TOKEN_SOURCE=$OPENFLARE_CONFIG_ROOT/secrets/build_runner_token
OPENFLARE_BUILD_REGISTRY_CREDENTIAL_SECRET_SOURCE=$OPENFLARE_CONFIG_ROOT/secrets/build_registry_credential_secret
OPENFLARE_BUILD_REGISTRY_TLS_CERT_SOURCE=$OPENFLARE_CONFIG_ROOT/secrets/build_registry_tls_cert
OPENFLARE_BUILD_REGISTRY_TLS_KEY_SOURCE=$OPENFLARE_CONFIG_ROOT/secrets/build_registry_tls_key
BUILD_REGISTRY_TEAM_STORAGE_QUOTA_BYTES=1073741824
EOF_BUILDS
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "builds doctor exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^PASS  builds +registry host registry\.example\.com: token, credential secret and TLS material present \(team quota 1073741824 bytes\)' || return 1
  doctor_test_expect_line '^PASS  runner-plane +build-runner reaches' || return 1
  doctor_test_expect_line '^PASS  builds-runtime +dockerd provides runsc' || return 1
  if grep -Fq 'registry-credential-secret-for-doctor-test' "$DOCTOR_TEST_OUT" || grep -Fq 'registry-tls-key-for-doctor-test' "$DOCTOR_TEST_OUT"; then
    test_fail "doctor printed a builds secret: $(cat "$DOCTOR_TEST_OUT")"
    return 1
  fi

  # An explicit :port is the documented form when the shim listens on a
  # non-443 port; it needs the bare-name alias in PLANE_BUILD_REGISTRY_HOSTNAME.
  sed -i.bak 's/^PLANE_BUILD_REGISTRY_HOST=.*/PLANE_BUILD_REGISTRY_HOST=registry.example.com:5000/' "$OPENFLARE_ENV_FILE"
  rm -f "$OPENFLARE_ENV_FILE.bak"
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "builds host:port without hostname exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  builds +PLANE_BUILD_REGISTRY_HOST carries a port \(registry\.example\.com:5000\) but PLANE_BUILD_REGISTRY_HOSTNAME is empty' || return 1
  printf 'PLANE_BUILD_REGISTRY_HOSTNAME=registry.other.example\n' >>"$OPENFLARE_ENV_FILE"
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "builds host:port mismatched hostname exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  builds +PLANE_BUILD_REGISTRY_HOSTNAME \(registry\.other\.example\) does not match' || return 1
  sed -i.bak 's/^PLANE_BUILD_REGISTRY_HOSTNAME=.*/PLANE_BUILD_REGISTRY_HOSTNAME=Registry.Example.com/' "$OPENFLARE_ENV_FILE"
  rm -f "$OPENFLARE_ENV_FILE.bak"
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "builds host:port with hostname exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^PASS  builds +registry host registry\.example\.com:5000: token' || return 1
  for bad_host in 'https://registry.example.com' 'registry.example.com:0' 'registry.example.com:70000' 'registry.example.com:' '-registry.example.com'; do
    sed -i.bak "s|^PLANE_BUILD_REGISTRY_HOST=.*|PLANE_BUILD_REGISTRY_HOST=$bad_host|" "$OPENFLARE_ENV_FILE"
    rm -f "$OPENFLARE_ENV_FILE.bak"
    doctor_test_run
    assert_eq 1 "$DOCTOR_TEST_RC" "builds invalid host $bad_host exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
    doctor_test_expect_line '^FAIL  builds +PLANE_BUILD_REGISTRY_HOST is not a hostname with an optional port' || return 1
  done
  sed -i.bak -e 's/^PLANE_BUILD_REGISTRY_HOST=.*/PLANE_BUILD_REGISTRY_HOST=registry.example.com/' -e '/^PLANE_BUILD_REGISTRY_HOSTNAME=/d' "$OPENFLARE_ENV_FILE"
  rm -f "$OPENFLARE_ENV_FILE.bak"

  # Single-owner without runsc warns but does not fail doctor.
  DOCTOR_TEST_RUNTIMES='{"runc":{}}'
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "builds single-owner missing runsc exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^WARN  builds-runtime +dockerd has no runsc runtime' || return 1

  # Shared trust mode without runsc fails closed.
  printf 'OPENFLARE_TRUST_MODE=shared\n' >>"$OPENFLARE_ENV_FILE"
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "builds shared missing runsc exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  builds-runtime +shared trust mode requires the gVisor runsc runtime for image builds, but dockerd has no runsc runtime' || return 1

  # Shared trust mode also requires the explicit runsc setting even when
  # dockerd offers runsc, so a later runtime removal cannot silently fall back.
  DOCTOR_TEST_RUNTIMES='{"runc":{},"runsc":{}}'
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "builds shared auto runtime exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  builds-runtime +shared trust mode requires BUILD_RUNNER_RUNTIME=runsc for image builds \(got auto\)' || return 1

  # An invalid runtime value fails even when dockerd provides runsc.
  sed -i.bak -e 's/^OPENFLARE_TRUST_MODE=.*/OPENFLARE_TRUST_MODE=single-owner/' "$OPENFLARE_ENV_FILE"
  rm -f "$OPENFLARE_ENV_FILE.bak"
  printf 'BUILD_RUNNER_RUNTIME=kata\n' >>"$OPENFLARE_ENV_FILE"
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "builds invalid runtime exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  builds-runtime +BUILD_RUNNER_RUNTIME must be runsc, auto or runc \(got kata\)' || return 1

  # Builds profile on but the required settings missing: every gap fails.
  doctor_test_fixture doctor-builds-missing
  sed -i.bak 's/^COMPOSE_PROFILES=.*/COMPOSE_PROFILES=tls,gitdeploy,builds/' "$OPENFLARE_ENV_FILE"
  rm -f "$OPENFLARE_ENV_FILE.bak"
  DOCTOR_TEST_PS+=$'\nbuild-registry|oa-build-registry-1|running|Up 2 hours (healthy)'
  DOCTOR_TEST_PS+=$'\nbuild-registry-upstream|oa-build-registry-upstream-1|running|Up 2 hours'
  DOCTOR_TEST_PS+=$'\nbuild-runner|oa-build-runner-1|running|Up 2 hours'
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "builds-missing doctor exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  builds +PLANE_BUILD_REGISTRY_HOST is empty' || return 1
  doctor_test_expect_line '^FAIL  builds +PLANE_IMAGE_BUILDS is not 1' || return 1
  doctor_test_expect_line 'PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE does not point at /run/secrets/build_registry_credential_secret' || return 1
  doctor_test_expect_line 'OPENFLARE_BUILD_RUNNER_TOKEN_SOURCE does not point at a non-empty secret file' || return 1
  doctor_test_expect_line 'OPENFLARE_BUILD_REGISTRY_TLS_CERT_SOURCE does not point at a non-empty TLS file' || return 1

  # Builds profile off is a clean PASS with no demands on the settings.
  doctor_test_fixture doctor-builds-off
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "builds-off doctor exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^PASS  builds +builds profile off' || return 1
}

test_doctor_reports_feature_defaults() {
  test_begin 'doctor names new-install features an upgraded install lacks, with the enable command, without failing'
  doctor_test_fixture doctor-features-off
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "features-off doctor exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^INFO  features +Containers, Standalone containers and image builds off on this install \(new installs turn them on; upgrades keep them off\)$' || return 1
  doctor_test_expect_line 'enable with: install\.sh --reconfigure --enable-containers --enable-standalone-containers --enable-builds$' || return 1
  doctor_test_expect_line ' 0 failed$' || return 1
  # INFO never counts as a warning.
  if grep -Eq '^WARN  features' "$DOCTOR_TEST_OUT"; then
    test_fail "feature defaults reported as a warning: $(cat "$DOCTOR_TEST_OUT")"
    return 1
  fi

  # Shared trust mode never defaults Standalone, so it is not suggested.
  doctor_test_fixture doctor-features-shared
  printf 'OPENFLARE_TRUST_MODE=shared\nOPENFLARE_ENABLE_CONTAINERS=1\n' >>"$OPENFLARE_ENV_FILE"
  doctor_test_run
  doctor_test_expect_line '^INFO  features +image builds off on this install' || return 1
  doctor_test_expect_line 'enable with: install\.sh --reconfigure --enable-builds$' || return 1
  if grep -Fq -- '--enable-standalone-containers' "$DOCTOR_TEST_OUT"; then
    test_fail "shared trust mode suggested Standalone: $(cat "$DOCTOR_TEST_OUT")"
    return 1
  fi

  doctor_test_fixture doctor-features-builds-only
  printf 'OPENFLARE_ENABLE_CONTAINERS=1\nOPENFLARE_ENABLE_STANDALONE_CONTAINERS=1\n' >>"$OPENFLARE_ENV_FILE"
  doctor_test_run
  doctor_test_expect_line '^INFO  features +image builds off on this install' || return 1

  doctor_test_fixture doctor-features-on
  printf 'OPENFLARE_ENABLE_CONTAINERS=1\nOPENFLARE_ENABLE_STANDALONE_CONTAINERS=1\nOPENFLARE_ENABLE_BUILDS=1\n' >>"$OPENFLARE_ENV_FILE"
  doctor_test_run
  doctor_test_expect_line '^PASS  features +Containers, Standalone containers and image builds match the new-install defaults$' || return 1
  if grep -Eq '^INFO  features' "$DOCTOR_TEST_OUT"; then
    test_fail "all-on install still got a feature hint: $(cat "$DOCTOR_TEST_OUT")"
    return 1
  fi
}

test_doctor_reports_release_images() {
  test_begin 'doctor dry-run lists old release images an upgrade would prune'
  doctor_test_fixture doctor-release-images
  DOCTOR_TEST_DOCKER_IMAGES='ghcr.io/becoolme/openflare-plane|v1.0.0|sha256:1111111111111111111111111111111111111111111111111111111111111111
ghcr.io/becoolme/openflare-console|v1.1.0|sha256:2222222222222222222222222222222222222222222222222222222222222222
ghcr.io/becoolme/openflare-plane|v1.2.3|sha256:3333333333333333333333333333333333333333333333333333333333333333
ghcr.io/becoolme/openflare-plane|v1.2.4|sha256:4444444444444444444444444444444444444444444444444444444444444444
ghcr.io/becoolme/openflare-plane|latest|sha256:5555555555555555555555555555555555555555555555555555555555555555
ghcr.io/tenant/app|v1.0.0|sha256:6666666666666666666666666666666666666666666666666666666666666666'
  DOCTOR_TEST_IMAGE_SIZES='sha256:1111111111111111111111111111111111111111111111111111111111111111|500
sha256:2222222222222222222222222222222222222222222222222222222222222222|1000'
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "release-images doctor exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^INFO  release-images +next upgrade would remove 2 old release image\(s\) \(1500 bytes, 1\.4 KiB\): ghcr\.io/becoolme/openflare-plane:v1\.0\.0, ghcr\.io/becoolme/openflare-console:v1\.1\.0$' || return 1
  doctor_test_expect_line 'run ofctl upgrade --keep-images to skip release image pruning' || return 1
  if grep -Eq 'docker image (rm|prune)|(^| )(-f|--force)( |$)' "$DOCTOR_TEST_CALLS"; then
    test_fail "doctor release-image dry-run issued a mutating command: $(cat "$DOCTOR_TEST_CALLS")"
    return 1
  fi

  doctor_test_fixture doctor-release-images-none
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "release-images empty exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^PASS  release-images +no unused release images older than v1\.2\.3$' || return 1

  doctor_test_fixture doctor-release-images-dev
  sed -i.bak 's/^OPENFLARE_IMAGE_TAG=.*/OPENFLARE_IMAGE_TAG=dev/' "$OPENFLARE_ENV_FILE"
  rm -f "$OPENFLARE_ENV_FILE.bak"
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "release-images dev exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^PASS  release-images +installed tag dev is not a release tag; release image pruning does not apply$' || return 1
}

test_doctor_healthy_install_passes() {
  test_begin 'doctor reports PASS on a healthy install, exits 0 and never prints secrets'
  doctor_test_fixture doctor-healthy
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "healthy doctor exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^PASS  containers +11 containers running or healthy' || return 1
  doctor_test_expect_line '^PASS  cell-render +trustedCidrs pin the live cell-router IP 172\.31\.42\.248/32' || return 1
  doctor_test_expect_line '^PASS  cell-render +trustedCidrs trust the live Traefik IP 172\.31\.42\.250' || return 1
  doctor_test_expect_line '^PASS  cell-render +rendered trustedCidrs include pinned OF_TRUSTED_CIDR entries \[172\.31\.42\.250/32\]' || return 1
  doctor_test_expect_line '^PASS  cell-render +trustedCidrs contain no entries beyond the pinned proxies' || return 1
  doctor_test_expect_line '^PASS  cell-render +cellId local matches OF_CELL_ID' || return 1
  doctor_test_expect_line '^PASS  cell-render +listenAddr 0\.0\.0\.0:8080 matches the base compose endpoint' || return 1
  doctor_test_expect_line '^PASS  render-mtime +rendered configs are no older than the checkout templates' || return 1
  doctor_test_expect_line '^PASS  trust +mode single-owner \(Standalone containers disabled\)' || return 1
  doctor_test_expect_line '^PASS  memory ' || return 1
  doctor_test_expect_line '^PASS  disk ' || return 1
  doctor_test_expect_line '^PASS  reclaimable +no reclaimable disk items found' || return 1
  doctor_test_expect_line '^PASS  release-images +no unused release images older than v1\.2\.3$' || return 1
  doctor_test_expect_line '^PASS  host-state +8 host paths docker compose mounts are present' || return 1
  doctor_test_expect_line '^PASS  clock +clock skew 4s' || return 1
  doctor_test_expect_line '^PASS  dns +console console.example.com -> 203.0.113.10 \(this host\)' || return 1
  doctor_test_expect_line '^PASS  dns +worker wildcard openflare-doctor-probe.example.com' || return 1
  doctor_test_expect_line '^PASS  tls +api api.example.com: valid until' || return 1
  doctor_test_expect_line '^PASS  edge-cell ' || return 1
  doctor_test_expect_line '^PASS  plane-api ' || return 1
  doctor_test_expect_line '^PASS  r2-stats +no unresolved R2 stats failures across 0 buckets' || return 1
  doctor_test_expect_line '^PASS  cell-plane +cell local acknowledged revision 42' || return 1
  doctor_test_expect_line '^PASS  runner-plane +backup-runner reaches' || return 1
  doctor_test_expect_line '^PASS  runner-plane +git-runner reaches' || return 1
  doctor_test_expect_line '^PASS  backup-jobs +last successful backup finished 5h ago' || return 1
  doctor_test_expect_line '^PASS  backup-dest +offsite r2 \(bucket of-backups\): last upload succeeded' || return 1
  doctor_test_expect_line ' 0 failed$' || return 1
  if grep -Eq '^(WARN|FAIL)' "$DOCTOR_TEST_OUT"; then
    test_fail "healthy install produced findings: $(cat "$DOCTOR_TEST_OUT")"
    return 1
  fi
  doctor_test_assert_no_secrets || return 1
  # Read-only: doctor never mutates through the plane API or compose.
  if grep -Eq 'docker (compose|rm|restart|start|stop|run)' "$DOCTOR_TEST_CALLS"; then
    test_fail "doctor issued a mutating docker command: $(cat "$DOCTOR_TEST_CALLS")"
    return 1
  fi
  if grep -Fq 'POST' "$DOCTOR_TEST_CALLS"; then
    test_fail 'doctor issued a POST'
    return 1
  fi
}

test_doctor_reports_r2_stats() {
  test_begin 'doctor surfaces persistent R2 stats failures and legacy bucket identities'
  local physical='of-aaaaaaaaaaaaaaaaaaaaaaaaaa'

  doctor_test_fixture doctor-r2-stats-healthy
  DOCTOR_TEST_BUCKETS="{\"data\":{\"buckets\":[{\"bucket_name\":\"media\",\"bucket_id\":\"$physical\",\"team_id\":\"team\",\"cluster_id\":\"local\"}]}}"
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "R2 stats healthy exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^PASS  r2-stats +no unresolved R2 stats failures across 1 buckets' || return 1

  doctor_test_fixture doctor-r2-stats-auth
  DOCTOR_TEST_BUCKETS="{\"data\":{\"buckets\":[{\"bucket_name\":\"media\",\"bucket_id\":\"$physical\",\"team_id\":\"team\",\"cluster_id\":\"local\"}]}}"
  DOCTOR_TEST_R2_STATS='{"data":{"operations":[{"id":"op-1","kind":"R2_STATS","status":"FAILED","error":"R2_PROVIDER_AUTH","resource":{"type":"r2","id":"media","name":"media"}}]}}'
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "R2 stats auth exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  r2-stats +bucket media: R2 provider credentials were rejected \(R2_PROVIDER_AUTH\)' || return 1
  doctor_test_expect_line '-> update the bucket backend credentials' || return 1

  doctor_test_fixture doctor-r2-stats-legacy
  DOCTOR_TEST_BUCKETS='{"data":{"buckets":[{"bucket_name":"old-media","bucket_id":"vrt-aaaaaaaaaaaaaaaaaaaaaaaaaa","team_id":"team","cluster_id":"local"}]}}'
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "R2 stats legacy exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  r2-stats +bucket old-media uses legacy physical id vrt-aaaaaaaaaaaaaaaaaaaaaaaaaa' || return 1
}

test_doctor_reports_host_state() {
  test_begin 'doctor FAILs on host paths docker compose mounts but never creates'

  doctor_test_fixture doctor-host-state-reconcile
  rmdir -- "$OPENFLARE_CONFIG_ROOT/acme-ca"
  rm -f -- "$OPENFLARE_CONFIG_ROOT/secrets/postgres_password"
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "missing reconciled paths exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  host-state +missing host paths an upgrade creates: acme-ca, secrets/postgres_password$' || return 1
  doctor_test_expect_line '-> the next ofctl upgrade \(reconcile\) creates them' || return 1
  if grep -Eq '^FAIL  host-state +missing host paths docker compose mounts' "$DOCTOR_TEST_OUT"; then
    test_fail "reconciled paths were reported as operator-restored: $(cat "$DOCTOR_TEST_OUT")"
    return 1
  fi

  doctor_test_fixture doctor-host-state-required
  rm -f -- "$OPENFLARE_CONFIG_ROOT/secrets/database_url" "$OPENFLARE_CONFIG_ROOT/config/traefik.yml"
  rm -rf -- "$OPENFLARE_CONFIG_ROOT/acme-ca"
  ln -s "$OPENFLARE_CONFIG_ROOT/config" "$OPENFLARE_CONFIG_ROOT/acme-ca"
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "missing required paths exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  host-state +missing host paths docker compose mounts: secrets/database_url, OPENFLARE_TRAEFIK_STATIC_CONFIG$' || return 1
  doctor_test_expect_line '-> restore them from a backup of the config root' || return 1
  doctor_test_expect_line '^FAIL  host-state +missing host paths an upgrade creates: acme-ca$' || return 1

  # The git runner token is only mounted from the config root on git-deploy installs.
  doctor_test_fixture doctor-host-state-no-gitdeploy
  sed -i.bak -e 's/^COMPOSE_PROFILES=.*/COMPOSE_PROFILES=tls/' "$OPENFLARE_ENV_FILE"
  rm -f -- "$OPENFLARE_CONFIG_ROOT/secrets/git_runner_token"
  doctor_test_run
  doctor_test_expect_line '^PASS  host-state +7 host paths docker compose mounts are present' || return 1
}

test_doctor_rendered_cell_config_drift() {
  test_begin 'doctor detects rendered cell config drift against the live topology'

  # CIDR membership must compare the masked network bits, not the raw host
  # bits modulo the prefix width. Broad-but-valid persisted ranges (the
  # renderer accepts any prefix from /1) must still contain the proxy.
  doctor_ipv4_cidr_contains '172.31.42.0/24' '172.31.42.250' || {
    test_fail 'a /24 did not contain an address in its subnet'
    return 1
  }
  doctor_ipv4_cidr_contains '128.0.0.0/1' '200.0.0.0' || {
    test_fail 'a /1 did not contain an address in its half of the space'
    return 1
  }
  doctor_ipv4_cidr_contains '0.0.0.0/0' '203.0.113.10' || {
    test_fail 'a /0 did not contain an arbitrary address'
    return 1
  }
  if doctor_ipv4_cidr_contains '172.31.42.0/25' '172.31.42.250'; then
    test_fail 'a /25 contained an address outside its subnet'
    return 1
  fi

  # The incident shape: the rendered list still trusts pinned/stale addresses,
  # but none of its CIDRs contains the router address Docker actually assigned.
  doctor_test_fixture doctor-render-router-drift
  sed -i.bak 's/172\.31\.42\.248\/32/172.31.42.251\/32/' "$DOCTOR_TEST_CELL_CONFIG_DIR/of-host.toml"
  rm -f "$DOCTOR_TEST_CELL_CONFIG_DIR/of-host.toml.bak"
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "router drift doctor exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  cell-render +rendered trustedCidrs \[172\.31\.42\.250/32,172\.31\.42\.251/32\] do not pin the live cell-router IP 172\.31\.42\.248/32' || return 1
  doctor_test_expect_line '-> re-run cell-init with the container' || return 1

  # Exactness matters as well as reachability. Appending the live router /32
  # must not hide a stale proxy or an over-broad subnet that cell-init would
  # never render, since either one would still be trusted as a client-IP hop.
  doctor_test_fixture doctor-render-router-cidr
  sed -i.bak 's/172\.31\.42\.248\/32/172.31.42.248\/32", "172.31.42.251\/32", "172.31.42.0\/24/' "$DOCTOR_TEST_CELL_CONFIG_DIR/of-host.toml"
  rm -f "$DOCTOR_TEST_CELL_CONFIG_DIR/of-host.toml.bak"
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "extra trusted CIDR doctor exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  cell-render +rendered trustedCidrs contain entries cell-init would not render: \[172\.31\.42\.251/32,172\.31\.42\.0/24\]' || return 1

  # The persisted pinned proxy CIDR must survive cell-init's render exactly;
  # trusting only the router would hide a stale or hand-edited Traefik entry.
  doctor_test_fixture doctor-render-pinned-drift
  printf 'OF_TRUSTED_CIDR=198.51.100.10/32\n' >>"$OPENFLARE_ENV_FILE"
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "pinned CIDR drift doctor exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  cell-render +rendered trustedCidrs \[172\.31\.42\.250/32,172\.31\.42\.248/32\] lack pinned OF_TRUSTED_CIDR entries \[198\.51\.100\.10/32\]' || return 1

  # The pinned Traefik hop is part of the same trust chain: removing its
  # address makes client identity stop at the wrong proxy even when the
  # cell-router itself is trusted.
  doctor_test_fixture doctor-render-traefik-drift
  sed -i.bak 's/"172\.31\.42\.250\/32", //' "$DOCTOR_TEST_CELL_CONFIG_DIR/of-host.toml"
  rm -f "$DOCTOR_TEST_CELL_CONFIG_DIR/of-host.toml.bak"
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "Traefik drift doctor exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  cell-render +rendered trustedCidrs \[172\.31\.42\.248/32\] do not contain the live Traefik IP 172\.31\.42\.250' || return 1

  # Cell identity is compose-resolved from OF_CELL_ID (default local) and must
  # match the of-host config cell-init rendered.
  doctor_test_fixture doctor-render-cell-drift
  sed -i.bak 's/cellId = "local"/cellId = "stale-cell"/' "$DOCTOR_TEST_CELL_CONFIG_DIR/of-host.toml"
  rm -f "$DOCTOR_TEST_CELL_CONFIG_DIR/of-host.toml.bak"
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "cell id drift doctor exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  cell-render +rendered cellId stale-cell does not match OF_CELL_ID local' || return 1

  # With Containers on, of-host must bind the compose-resolved gateway and
  # port. The defaults are not hard-coded into the assertion: custom persisted
  # values are part of the expected endpoint.
  doctor_test_fixture doctor-render-listen-drift
  cat >>"$OPENFLARE_ENV_FILE" <<'EOF_RENDER_CONTAINERS'
OPENFLARE_ENABLE_CONTAINERS=1
OF_CONTAINERS_HOST_ADDR=172.31.42.10
OF_CONTAINERS_HOST_PORT=19001
EOF_RENDER_CONTAINERS
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "listen drift doctor exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  cell-render +rendered listenAddr 0\.0\.0\.0:8080 does not match the Containers overlay endpoint 172\.31\.42\.10:19001' || return 1

  sed -i.bak 's/listenAddr = "0\.0\.0\.0:8080"/listenAddr = "172.31.42.10:19001"/' "$DOCTOR_TEST_CELL_CONFIG_DIR/of-host.toml"
  rm -f "$DOCTOR_TEST_CELL_CONFIG_DIR/of-host.toml.bak"
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "correct containers listen doctor exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^PASS  cell-render +listenAddr 172\.31\.42\.10:19001 matches the Containers overlay endpoint' || return 1

  # A template newer than the rendered output is the staleness signal: the
  # checkout moved forward but cell-init never re-ran. Use a non-of-host file
  # so the test covers the whole rendered set, not just the file parsed above.
  doctor_test_fixture doctor-render-stale
  touch -t 201901010000 "$DOCTOR_TEST_CELL_CONFIG_DIR/cell-controller.toml"
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "stale render doctor exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  render-mtime +rendered config is older than checkout templates: cell-controller\.toml \(' || return 1
  doctor_test_expect_line '-> re-run cell-init with the container' || return 1
}

test_doctor_failures_exit_nonzero() {
  test_begin 'doctor FAILs with a hint and exits nonzero for broken containers, DNS, certificates and backups'

  doctor_test_fixture doctor-unhealthy
  DOCTOR_TEST_PS=${DOCTOR_TEST_PS/'oa-plane-1|running|Up 2 hours (healthy)'/'oa-plane-1|running|Up 2 hours (unhealthy)'}
  DOCTOR_TEST_PS=${DOCTOR_TEST_PS/$'\ngit-runner|oa-git-runner-1|running|Up 2 hours'/}
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" 'unhealthy container exit code' || return 1
  doctor_test_expect_line '^FAIL  containers +plane \(oa-plane-1\): unhealthy' || return 1
  doctor_test_expect_line '^FAIL  containers +git-runner: container does not exist' || return 1
  doctor_test_expect_line '^ +-> inspect: docker logs --tail 100 oa-plane-1' || return 1
  doctor_test_expect_line '^FAIL  runner-plane +git-runner: no container' || return 1

  doctor_test_fixture doctor-dns
  DOCTOR_TEST_DNS=198.51.100.7
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" 'DNS mismatch exit code' || return 1
  doctor_test_expect_line '^FAIL  dns +console console.example.com resolves to 198.51.100.7, not to this host' || return 1
  doctor_test_expect_line '-> point an A record for the name at 203.0.113.10' || return 1

  doctor_test_fixture doctor-cert
  DOCTOR_TEST_CERT_SOON=1
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" 'expiring certificate exit code' || return 1
  doctor_test_expect_line '^FAIL  tls +console console.example.com: certificate expires within 14 days' || return 1

  doctor_test_fixture doctor-backup-stuck
  DOCTOR_TEST_BACKUPS='{"data":{"backups":[{"id":"b3","status":"pending","requestedAt":"2026-12-05T10:00:00.000Z","uploads":[]}]}}'
  DOCTOR_TEST_PUBLICATIONS='{"data":{"publications":[{"revision":43,"ackStatus":"PENDING","issuedAt":"2026-12-05T11:00:00.000Z"}]}}'
  DOCTOR_TEST_PLANE_PROBE_RC=1
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" 'stuck backup exit code' || return 1
  doctor_test_expect_line '^FAIL  backup-jobs +backup job pending for 2h; backup-runner is not claiming jobs' || return 1
  doctor_test_expect_line '^FAIL  cell-plane +cell local has not acknowledged revision 43 for 60m' || return 1
  doctor_test_expect_line '^FAIL  runner-plane +backup-runner cannot reach http://plane:8787/healthz: ECONNREFUSED' || return 1
  doctor_test_expect_line '^WARN  backup-dest +offsite r2 \(bucket of-backups\): no upload recorded yet' || return 1

  doctor_test_fixture doctor-upload-failed
  DOCTOR_TEST_BACKUPS="{\"data\":{\"backups\":[{\"id\":\"b2\",\"status\":\"done\",\"finishedAt\":\"2026-12-05T06:01:00.000Z\",\"uploads\":[{\"destinationId\":\"d1\",\"status\":\"failed\",\"error\":\"AccessDenied for $DOCTOR_TEST_TOKEN\"}]}]}}"
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" 'failed upload exit code' || return 1
  doctor_test_expect_line '^FAIL  backup-dest +offsite r2 \(bucket of-backups\): last upload failed: AccessDenied for \[redacted\]' || return 1
  doctor_test_assert_no_secrets || return 1
}

test_doctor_containers_overlay_retires_plane_loopback() {
  test_begin 'doctor does not require the plane-loopback the Containers overlay retires, and its hints carry the overlays'

  # Base topology: a missing plane-loopback is still a failure, and the hint
  # recreates it from the base file only.
  doctor_test_fixture doctor-base-loopback
  DOCTOR_TEST_PS=${DOCTOR_TEST_PS/$'\nplane-loopback|oa-plane-loopback-1|running|Up 2 hours'/}
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" "missing plane-loopback without the overlay fails ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^FAIL  containers +plane-loopback: container does not exist' || return 1
  if grep -Fq 'containers.yml' "$DOCTOR_TEST_OUT"; then
    test_fail "base-topology hint names an overlay: $(cat "$DOCTOR_TEST_OUT")"
    return 1
  fi

  # Containers overlay: plane-loopback is retired, so its absence passes.
  doctor_test_fixture doctor-containers-loopback
  sed -i.bak 's/^COMPOSE_PROFILES=.*/COMPOSE_PROFILES=tls,gitdeploy,containers/' "$OPENFLARE_ENV_FILE"
  rm -f "$OPENFLARE_ENV_FILE.bak"
  printf 'OPENFLARE_ENABLE_CONTAINERS=1\n' >>"$OPENFLARE_ENV_FILE"
  sed -i.bak 's/listenAddr = "0\.0\.0\.0:8080"/listenAddr = "172.31.42.1:18080"/' "$DOCTOR_TEST_CELL_CONFIG_DIR/of-host.toml"
  rm -f "$DOCTOR_TEST_CELL_CONFIG_DIR/of-host.toml.bak"
  DOCTOR_TEST_PS=${DOCTOR_TEST_PS/$'\nplane-loopback|oa-plane-loopback-1|running|Up 2 hours'/}
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "retired plane-loopback must not fail doctor ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  if grep -Fq 'plane-loopback' "$DOCTOR_TEST_OUT"; then
    test_fail "overlay doctor still mentions plane-loopback: $(cat "$DOCTOR_TEST_OUT")"
    return 1
  fi

  # A genuinely missing service gets a recreate hint with every overlay, and
  # a stalled cell points at cell-controller only.
  printf 'OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1\n' >>"$OPENFLARE_ENV_FILE"
  DOCTOR_TEST_PS=${DOCTOR_TEST_PS/$'\ncell-router|oa-cell-router-1|running|Up 2 hours (healthy)'/}
  DOCTOR_TEST_PUBLICATIONS='{"data":{"publications":[{"revision":43,"ackStatus":"PENDING","issuedAt":"2026-12-05T11:00:00.000Z"}]}}'
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" 'missing cell-router fails doctor' || return 1
  doctor_test_expect_line '^FAIL  containers +cell-router: container does not exist' || return 1
  doctor_test_expect_line "-f $OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.yml -f $OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.containers.yml -f $OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.standalone-containers.yml up -d cell-router" || return 1
  doctor_test_expect_line 'the cell cannot pull from the plane: check the cell-controller container and its logs' || return 1
  if grep -Fq 'plane-loopback' "$DOCTOR_TEST_OUT"; then
    test_fail "overlay doctor hints mention plane-loopback: $(cat "$DOCTOR_TEST_OUT")"
    return 1
  fi
}

test_doctor_probes_the_traefik_bind_address() {
  test_begin 'doctor probes TLS and the edge on the OF_TLS_BIND address Traefik publishes, loopback otherwise'

  doctor_test_fixture doctor-edge-loopback
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "default bind doctor exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  grep -Fq 'openssl s_client -connect 127.0.0.1:443 -servername console.example.com' "$DOCTOR_TEST_CALLS" || {
    test_fail "default bind TLS probe did not use loopback: $(cat "$DOCTOR_TEST_CALLS")"; return 1; }
  grep -Fq 'resolve openflare-doctor-probe.example.com:443:127.0.0.1' "$DOCTOR_TEST_CALLS" || {
    test_fail "default bind edge probe did not use loopback: $(cat "$DOCTOR_TEST_CALLS")"; return 1; }

  doctor_test_fixture doctor-edge-bind
  printf 'OF_TLS_BIND=203.0.113.10\n' >>"$OPENFLARE_ENV_FILE"
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "pinned bind doctor exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  grep -Fq 'openssl s_client -connect 203.0.113.10:443 -servername console.example.com' "$DOCTOR_TEST_CALLS" || {
    test_fail "pinned bind TLS probe did not use OF_TLS_BIND: $(cat "$DOCTOR_TEST_CALLS")"; return 1; }
  grep -Fq 'resolve openflare-doctor-probe.example.com:443:203.0.113.10' "$DOCTOR_TEST_CALLS" || {
    test_fail "pinned bind edge probe did not use OF_TLS_BIND: $(cat "$DOCTOR_TEST_CALLS")"; return 1; }
  if grep -Fq '127.0.0.1:443' "$DOCTOR_TEST_CALLS"; then
    test_fail "pinned bind still probes loopback: $(cat "$DOCTOR_TEST_CALLS")"
    return 1
  fi

  doctor_test_fixture doctor-edge-wildcard
  printf 'OF_TLS_BIND=0.0.0.0\n' >>"$OPENFLARE_ENV_FILE"
  doctor_test_run
  grep -Fq 'openssl s_client -connect 127.0.0.1:443 ' "$DOCTOR_TEST_CALLS" || {
    test_fail "wildcard bind TLS probe did not use loopback: $(cat "$DOCTOR_TEST_CALLS")"; return 1; }
}

test_doctor_standalone_trust_reporting() {
  test_begin 'doctor reports standalone trust mode, sandbox and quota enforcement'
  doctor_test_fixture doctor-trust
  sed -i.bak 's/^COMPOSE_PROFILES=.*/COMPOSE_PROFILES=tls,gitdeploy,containers/' "$OPENFLARE_ENV_FILE"
  cat >>"$OPENFLARE_ENV_FILE" <<'EOF'
OPENFLARE_ENABLE_CONTAINERS=1
OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
OPENFLARE_TRUST_MODE=shared
OF_STANDALONE_RUNTIME=runsc
OF_STANDALONE_ENFORCE_DISK_QUOTA=1
EOF
  rm -f "$OPENFLARE_ENV_FILE.bak"
  sed -i.bak 's/listenAddr = "0\.0\.0\.0:8080"/listenAddr = "172.31.42.1:18080"/' "$DOCTOR_TEST_CELL_CONFIG_DIR/of-host.toml"
  rm -f "$DOCTOR_TEST_CELL_CONFIG_DIR/of-host.toml.bak"
  local mounts="$TEST_TMP/doctor-trust.mounts"
  cat >"$mounts" <<'EOF'
/dev/root / ext4 rw,relatime 0 0
/dev/data /var/lib/docker xfs rw,relatime,pquota 0 0
EOF
  INSTALLER_STANDALONE_MOUNTS_FILE=$mounts
  DOCTOR_TEST_RUNTIMES='{"runsc":{},"runc":{}}'
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "shared trust doctor exit code ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^PASS  trust +mode shared; effective flags: --runtime runsc --enforce-disk-quota' || return 1

  sed -i.bak 's/^OF_STANDALONE_ENFORCE_DISK_QUOTA=.*/OF_STANDALONE_ENFORCE_DISK_QUOTA=0/' "$OPENFLARE_ENV_FILE"
  rm -f "$OPENFLARE_ENV_FILE.bak"
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" 'missing shared quota proof fails doctor' || return 1
  doctor_test_expect_line '^FAIL  standalone-quota +shared trust mode lacks the installer disk-quota proof' || return 1

  sed -i.bak -e 's/^OPENFLARE_TRUST_MODE=.*/OPENFLARE_TRUST_MODE=single-owner/' -e 's/^OF_STANDALONE_RUNTIME=.*/OF_STANDALONE_RUNTIME=runc/' "$OPENFLARE_ENV_FILE"
  rm -f "$OPENFLARE_ENV_FILE.bak"
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" 'single-owner runc is a warning, not a doctor failure' || return 1
  doctor_test_expect_line '^PASS  trust +mode single-owner; effective flags: --runtime runc --allow-runc-single-owner' || return 1
  doctor_test_expect_line '^WARN  standalone-runtime +single-owner host uses runc' || return 1
  unset INSTALLER_STANDALONE_MOUNTS_FILE
}

test_doctor_warnings_and_missing_env() {
  test_begin 'doctor WARNs without failing on soft findings and FAILs on an unreadable env file'

  doctor_test_fixture doctor-warn
  sed -i.bak -e 's/^OPENFLARE_BACKUP_AGE_RECIPIENTS=.*/OPENFLARE_BACKUP_AGE_RECIPIENTS=/' \
    -e 's/^OPENFLARE_CLOUDFLARE_EDGE_MODE=.*/OPENFLARE_CLOUDFLARE_EDGE_MODE=proxied/' \
    -e 's#^OPENFLARE_TRAEFIK_TRUSTED_IPS=.*#OPENFLARE_TRAEFIK_TRUSTED_IPS=104.16.0.0/13,172.64.0.0/13#' "$OPENFLARE_ENV_FILE"
  DOCTOR_TEST_DNS=104.16.1.1
  DOCTOR_TEST_DESTINATIONS='{"data":{"destinations":[]}}'
  printf 'MemTotal:        1536000 kB\nMemAvailable:     900000 kB\n' >"$DOCTOR_TEST_MEMINFO"
  doctor_test_run
  assert_eq 0 "$DOCTOR_TEST_RC" "warnings alone keep exit 0 ($(cat "$DOCTOR_TEST_OUT"))" || return 1
  doctor_test_expect_line '^PASS  dns +console console.example.com -> 104.16.1.1 \(Cloudflare edge\)' || return 1
  doctor_test_expect_line '^WARN  memory +total memory 1500 MiB is below the recommended 2 GiB' || return 1
  doctor_test_expect_line '^WARN  backup-dest +OPENFLARE_BACKUP_AGE_RECIPIENTS is empty' || return 1
  doctor_test_expect_line '^WARN  backup-dest +no enabled offsite destination' || return 1

  doctor_test_fixture doctor-noenv
  rm -f -- "$OPENFLARE_ENV_FILE"
  doctor_test_run
  assert_eq 1 "$DOCTOR_TEST_RC" 'missing env exit code' || return 1
  doctor_test_expect_line '^FAIL  config +env file is not readable' || return 1
  if grep -Fq 'docker ps' "$DOCTOR_TEST_CALLS"; then
    test_fail 'doctor probed docker without a config'
    return 1
  fi
}


test_sigstore_verification() {
  test_begin 'sigstore verification: commit bindings, bundle shape, fake-cosign classification, pin enforcement, hatch'
  local work="$TEST_TMP/sigstore"
  mkdir -p "$work"
  INSTALLER_TMPDIR="$work/tmp"
  mkdir -p "$INSTALLER_TMPDIR"
  OPENFLARE_VERSION=v9.9.9

  # --- commit binding extraction: positive, absent, duplicated, malformed
  local commit40
  commit40=$(printf 'a%.0s' $(seq 1 40))
  printf '# commit: %s\nghcr.io/becoolme/openflare-plane@sha256:%s\n' "$commit40" "$(printf 'b%.0s' $(seq 1 64))" >"$work/bound.txt"
  local extracted
  extracted=$(sigstore_extract_record_commit_or_die "$work/bound.txt") || {
    test_fail 'well-formed commit binding was rejected'
    return 1
  }
  assert_eq "$commit40" "$extracted" 'commit binding extraction' || return 1
  printf 'no binding here\n' >"$work/unbound.txt"
  expect_failure_with 'exactly one is required'     sigstore_extract_record_commit_or_die "$work/unbound.txt" || return 1
  printf '# commit: %s\n# commit: %s\n' "$commit40" "$commit40" >"$work/dupe.txt"
  expect_failure_with 'exactly one is required'     sigstore_extract_record_commit_or_die "$work/dupe.txt" || return 1
  printf '# commit: zzz\n' >"$work/malformed.txt"
  expect_failure_with 'malformed'     sigstore_extract_record_commit_or_die "$work/malformed.txt" || return 1

  # --- bundle shape gate: positive, unparseable, wrong media type
  printf '%s\n' '{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json","verificationMaterial":{}}' >"$work/bundle.json"
  sigstore_validate_bundle_shape_or_die "$work/bundle.json" 'test evidence' || {
    test_fail 'shape-valid bundle was rejected'
    return 1
  }
  printf 'not json at all' >"$work/junk.json"
  expect_failure_with 'E_RELEASE_SIGNATURE_ASSET'     sigstore_validate_bundle_shape_or_die "$work/junk.json" 'test evidence' || return 1
  printf '%s\n' '{"mediaType":"application/json"}' >"$work/wrongmedia.json"
  expect_failure_with 'unexpected media type'     sigstore_validate_bundle_shape_or_die "$work/wrongmedia.json" 'test evidence' || return 1

  # --- fake cosign: real executable, honestly sha256-pinned through the same
  # acquisition path as the real verifier. Classification uses cosign's real
  # error strings (mirrored by scripts/test/sigstore-verification.test.mjs
  # against the genuine binary).
  cat >"$work/fake-cosign" <<'EOF_FAKE_COSIGN'
#!/bin/sh
if [ "$1" = "version" ]; then
  echo "fixture cosign v0.0.0"
  exit 0
fi
[ "$1" = "verify-blob" ] || { echo "unexpected subcommand" >&2; exit 9; }
bundle="$3"
identity="$5"
issuer="$7"
shift 7
if [ "$1" = "--trusted-root" ]; then shift 2; fi
artifact="$1"
case "$identity" in
  https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main) ;;
  *) echo "unexpected identity $identity" >&2; exit 9 ;;
esac
[ "$issuer" = "https://token.actions.githubusercontent.com" ] || { echo "unexpected issuer" >&2; exit 9; }
[ -s "$bundle" ] || { echo "missing bundle" >&2; exit 9; }
if grep -q WRONGIDENTITY "$artifact" 2>/dev/null; then
  echo "error: no matching CertificateIdentity found" >&2
  exit 1
fi
if grep -q TAMPERED "$artifact" 2>/dev/null; then
  echo "error: invalid signature when validating ASN.1 encoded signature" >&2
  exit 1
fi
if grep -q TRUSTFAIL "$artifact" 2>/dev/null; then
  echo "error: some other verification failure" >&2
  exit 1
fi
echo "Verified OK"
exit 0
EOF_FAKE_COSIGN
  chmod 755 "$work/fake-cosign"
  local fake_sha
  fake_sha=$(sigstore_sha256_of "$work/fake-cosign")

  # pin mismatch on the pre-staged binary is fatal before any execution
  OPENFLARE_COSIGN_BIN="$work/fake-cosign"
  OPENFLARE_COSIGN_SHA256=$(printf '0%.0s' $(seq 1 64))
  SIGSTORE_COSIGN_BIN_RESOLVED=''
  expect_failure_with 'E_COSIGN_PIN_MISMATCH'     sigstore_acquire_cosign_or_die || return 1

  # correct pin acquires successfully
  OPENFLARE_COSIGN_SHA256=$fake_sha
  SIGSTORE_COSIGN_BIN_RESOLVED=''
  sigstore_acquire_cosign_or_die || {
    test_fail 'pin-correct pre-staged cosign was rejected'
    return 1
  }

  # The mirror-downloaded acquisition path streams through the shared capped
  # sink and is pin-verified exactly like the pre-staged binary.
  sigstore_downloaded_cosign_fixture() {
    curl() {
      local out=''
      while (($#)); do
        case $1 in
          -o) out=$2; shift 2 ;;
          *) shift ;;
        esac
      done
      [[ -n $out ]] || return 2
      cat "$work/fake-cosign" >"$out"
      return 0
    }
    unset OPENFLARE_COSIGN_BIN
    OPENFLARE_COSIGN_URL='https://mirror.example.test/cosign'
    OPENFLARE_COSIGN_SHA256=$fake_sha
    SIGSTORE_COSIGN_BIN_RESOLVED=''
    sigstore_acquire_cosign_or_die
  }
  if ! ( trap - EXIT; sigstore_downloaded_cosign_fixture ) >"$work/downloaded-cosign.out" 2>"$work/downloaded-cosign.err"; then
    test_fail "pin-correct mirror-downloaded cosign was rejected: $(cat "$work/downloaded-cosign.err")"
    return 1
  fi

  # The acquisition smoke check is bounded too. This timeout double returns
  # the conventional status immediately, so the test exercises classification
  # rather than waiting for either real deadline.
  mkdir -p "$work/timeout-bin"
  cat >"$work/timeout-bin/timeout" <<'EOF_TIMEOUT_DOUBLE'
#!/bin/sh
if [ "${1:-}" = '--version' ]; then
  echo 'timeout (GNU coreutils) 9.5'
  exit 0
fi
exit 124
EOF_TIMEOUT_DOUBLE
  chmod 755 "$work/timeout-bin/timeout"
  sigstore_acquire_with_timeout_double() {
    PATH="$work/timeout-bin:$PATH" sigstore_acquire_cosign_or_die
  }
  SIGSTORE_COSIGN_BIN_RESOLVED=''
  expect_failure_with 'smoke check within 30 seconds'     sigstore_acquire_with_timeout_double || return 1
  unset -f sigstore_acquire_with_timeout_double
  SIGSTORE_COSIGN_BIN_RESOLVED=''
  sigstore_acquire_cosign_or_die || {
    test_fail 'pin-correct pre-staged cosign was rejected after the smoke timeout case'
    return 1
  }

  # positive verification passes and logs the exact identity
  printf 'clean evidence\n' >"$work/clean.txt"
  sigstore_verify_blob_or_die "$work/clean.txt" "$work/bundle.json" v9.9.9 'test evidence' || {
    test_fail 'clean evidence was rejected by the fake cosign path'
    return 1
  }

  # wrong signer identity, content tampering and other failures classify distinctly
  printf 'WRONGIDENTITY\n' >"$work/wrongid.txt"
  SIGSTORE_COSIGN_BIN_RESOLVED=''
  expect_failure_with 'E_RELEASE_SIGNATURE_IDENTITY'     sigstore_verify_blob_or_die "$work/wrongid.txt" "$work/bundle.json" v9.9.9 'test evidence' || return 1
  printf 'TAMPERED\n' >"$work/tampered.txt"
  SIGSTORE_COSIGN_BIN_RESOLVED=''
  expect_failure_with 'E_RELEASE_SIGNATURE_CONTENT'     sigstore_verify_blob_or_die "$work/tampered.txt" "$work/bundle.json" v9.9.9 'test evidence' || return 1
  printf 'TRUSTFAIL\n' >"$work/trustfail.txt"
  SIGSTORE_COSIGN_BIN_RESOLVED=''
  expect_failure_with 'E_RELEASE_SIGNATURE_VERIFY'     sigstore_verify_blob_or_die "$work/trustfail.txt" "$work/bundle.json" v9.9.9 'test evidence' || return 1

  # A stalled verifier is classified as a verification timeout, not as an
  # identity/content rejection or an indefinite installer hang. The timeout
  # double sits behind the same installer_exec_with_timeout seam and returns
  # the conventional GNU-timeout status immediately.
  sigstore_verify_with_timeout_double() {
    PATH="$work/timeout-bin:$PATH" sigstore_verify_blob_or_die \
      "$work/clean.txt" "$work/bundle.json" v9.9.9 'test evidence'
  }
  SIGSTORE_COSIGN_BIN_RESOLVED=''
  sigstore_acquire_cosign_or_die || {
    test_fail 'pin-correct pre-staged cosign was rejected before timeout classification'
    return 1
  }
  expect_failure_with 'sigstore verification timed out after 120 seconds' \
    sigstore_verify_with_timeout_double || return 1
  unset -f sigstore_verify_with_timeout_double

  # When no bounded executor exists at all, the verifier must fail closed with
  # that precise reason rather than a misleading cosign execution failure.
  mkdir -p "$work/restricted-bin"
  local restricted_tool restricted_path
  for restricted_tool in sed head cat tail tr; do
    restricted_path=$(command -v "$restricted_tool") || {
      test_fail "test host lacks $restricted_tool for the restricted-PATH fixture"; return 1; }
    ln -s "$restricted_path" "$work/restricted-bin/$restricted_tool"
  done
  sigstore_verify_without_bounded_executor() {
    PATH="$work/restricted-bin" sigstore_verify_blob_or_die \
      "$work/clean.txt" "$work/bundle.json" v9.9.9 'test evidence'
  }
  expect_failure_with 'unable to bound sigstore verification' \
    sigstore_verify_without_bounded_executor || return 1
  unset -f sigstore_verify_without_bounded_executor

  # a missing bundle never reaches cosign at all
  SIGSTORE_COSIGN_BIN_RESOLVED=''
  expect_failure_with 'E_RELEASE_SIGNATURE_ASSET'     sigstore_verify_blob_or_die "$work/clean.txt" "$work/absent-bundle.json" v9.9.9 'test evidence' || return 1

  printf 'clean evidence\n' >"$INSTALLER_TMPDIR/release-image-digests.txt"
  sigstore_bundle_download_success_fixture() {
    curl() {
      local out=''
      while (($#)); do
        case $1 in
          -o)
            out=$2
            shift 2
            ;;
          *)
            shift
            ;;
        esac
      done
      if [[ -n $out ]]; then
        printf '%s\n' '{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json","verificationMaterial":{}}' >"$out"
      else
        printf '%s\n' '{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json","verificationMaterial":{}}'
      fi
      return 0
    }
    sigstore_verify_release_digest_evidence_or_die 1
  }
  if ! ( trap - EXIT; sigstore_bundle_download_success_fixture ) >"$work/bundle-download.out" 2>"$work/bundle-download.err"; then
    test_fail "in-bound sigstore bundle download was rejected: $(cat "$work/bundle-download.err")"
    return 1
  fi

  sigstore_bundle_download_oversize_fixture() {
    curl() {
      local out=''
      while (($#)); do
        case $1 in
          -o)
            out=$2
            shift 2
            ;;
          *)
            shift
            ;;
        esac
      done
      if [[ -n $out ]]; then
        {
          printf '%s' '{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json","verificationMaterial":{}}'
          head -c 1048576 /dev/zero | tr '\0' ' '
        } >"$out"
      else
        printf '%s' '{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json","verificationMaterial":{}}'
        head -c 1048576 /dev/zero | tr '\0' ' '
      fi
    }
    sigstore_verify_release_digest_evidence_or_die 1
  }
  expect_failure_with 'exceeded the 256 KiB installer bound' \
    sigstore_bundle_download_oversize_fixture || return 1
  local capped_bundle_size
  capped_bundle_size=$(stat -c %s "$INSTALLER_TMPDIR/release-image-digests.txt.sigstore.download" 2>/dev/null || stat -f %z "$INSTALLER_TMPDIR/release-image-digests.txt.sigstore.download" 2>/dev/null || echo 0)
  assert_eq 262145 "$capped_bundle_size" 'oversized sigstore bundle must stop at the byte-capped sink' || return 1

  # --- checkout commit binding: match passes, mismatch dies with the typed error
  local repodir="$work/repo"
  mkdir -p "$repodir"
  git -C "$repodir" init -q
  git -C "$repodir" config user.email test@example.com
  git -C "$repodir" config user.name test
  printf 'x\n' >"$repodir/f"
  git -C "$repodir" add f
  git -C "$repodir" commit -qm init
  git -C "$repodir" tag v9.9.9
  local actual_commit
  actual_commit=$(git -C "$repodir" rev-parse 'refs/tags/v9.9.9^{commit}')
  printf '# commit: %s\n' "$actual_commit" >"$work/bound-checkout.txt"
  OPENFLARE_INSTALL_DIR="$repodir"
  sigstore_verify_checkout_commit_binding_or_die "$work/bound-checkout.txt" || {
    test_fail 'matching checkout commit binding was rejected'
    return 1
  }
  printf '# commit: %s\n' "$commit40" >"$work/mismatched-checkout.txt"
  expect_failure_with 'E_RELEASE_COMMIT_MISMATCH'     sigstore_verify_checkout_commit_binding_or_die "$work/mismatched-checkout.txt" || return 1

  # --- hatch: verification skips with a warning and never requires the bundle
  local hatchout
  hatchout=$(
    OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1 sigstore_verify_release_digest_evidence_or_die 2>&1
  ) || {
    test_fail 'hatch path failed'
    return 1
  }
  case $hatchout in
    *'OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1'*) ;;
    *)
      test_fail "hatch path did not log the loud warning: $hatchout"
      return 1
      ;;
  esac

  unset OPENFLARE_COSIGN_BIN OPENFLARE_COSIGN_SHA256 OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS
  SIGSTORE_COSIGN_BIN_RESOLVED=''
  return 0
}

# A restored backup or a compromised neighbouring container can plant these
# overrides in the persisted env file. They are re-rendered into that same
# file, which disaster-recovery flows source with bash, so every value must
# be refused unless it is plain data (a normalized absolute path or a plain
# URL) and must be rendered quoted so sourcing can never execute it.
test_sigstore_override_env_safety() {
  test_begin 'sigstore overrides are refused unless env-file-safe and render quoted'
  local work="$TEST_TMP/sigstore-overrides"
  local trusted_root="$work/trusted-root.json"
  local cosign_bin="$work/cosign"
  local pwned="$work/pwned"
  # This test runs directly before the ofctl block, which does not call
  # set_valid_inputs. Restore the installer mode so the leaked dry-run and
  # reconfigure switches cannot change a later test's expected invocation.
  local saved_installer_dry_run=${INSTALLER_DRY_RUN:-0}
  mkdir -p "$work"
  printf '{}\n' >"$trusted_root"
  local content sourced malicious invalid_case

  set_valid_inputs
  use_isolated_install_paths sigstore-override-validate

  for malicious in \
    "$cosign_bin;touch $pwned" \
    "$cosign_bin\$(touch $pwned)" \
    "$cosign_bin\`touch $pwned\`" \
    "$cosign_bin'touch $pwned" \
    "$cosign_bin"$'\n'"touch $pwned"; do
    OPENFLARE_COSIGN_BIN=$malicious
    expect_failure_with 'OPENFLARE_COSIGN_BIN' validate_input_configuration || return 1
    unset OPENFLARE_COSIGN_BIN
  done
  OPENFLARE_COSIGN_BIN='relative/cosign'
  expect_failure_with 'OPENFLARE_COSIGN_BIN must be absolute' validate_input_configuration || return 1
  unset OPENFLARE_COSIGN_BIN

  for malicious in \
    "$trusted_root;touch $pwned" \
    "$trusted_root\$(touch $pwned)" \
    "$trusted_root\`touch $pwned\`" \
    "$trusted_root'touch $pwned" \
    "$trusted_root"$'\n'"touch $pwned"; do
    OPENFLARE_SIGSTORE_TRUSTED_ROOT=$malicious
    expect_failure_with 'OPENFLARE_SIGSTORE_TRUSTED_ROOT' validate_input_configuration || return 1
    unset OPENFLARE_SIGSTORE_TRUSTED_ROOT
  done

  for malicious in \
    "https://mirror.example/cosign;touch $pwned" \
    "https://mirror.example/cosign\$(touch $pwned)" \
    "https://mirror.example/cosign\`touch $pwned\`" \
    "https://mirror.example/cosign'touch $pwned" \
    "https://mirror.example/cosign"$'\n'"touch $pwned" \
    "file://$work/cosign\$(touch $pwned)" \
    'http://mirror.example/cosign'; do
    OPENFLARE_COSIGN_URL=$malicious
    expect_failure_with 'OPENFLARE_COSIGN_URL' validate_input_configuration || return 1
    unset OPENFLARE_COSIGN_URL
  done
  [[ ! -e $pwned ]] || {
    test_fail 'a sigstore override reached a shell before validation'
    return 1
  }

  # The supported operator forms still validate: the pin-verified pre-staged
  # binary, an https mirror, and the file:// drill source.
  set_valid_inputs
  use_isolated_install_paths sigstore-override-forms
  OPENFLARE_COSIGN_BIN=$cosign_bin
  validate_input_configuration
  unset OPENFLARE_COSIGN_BIN
  OPENFLARE_COSIGN_URL='https://mirror.example/cosign?arch=amd64'
  validate_input_configuration
  unset OPENFLARE_COSIGN_URL
  OPENFLARE_COSIGN_URL="file://$cosign_bin"
  validate_input_configuration
  unset OPENFLARE_COSIGN_URL

  # A validated override renders as one single-quoted line that survives bash
  # sourcing as the exact same data.
  set_valid_inputs
  use_isolated_install_paths sigstore-override-render-bin
  OPENFLARE_COSIGN_BIN=$cosign_bin
  validate_input_configuration
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  collect_or_generate_secrets
  content=$(render_env_content)
  validate_rendered_env_or_die "$content"
  assert_content_line "$content" "OPENFLARE_COSIGN_BIN='$cosign_bin'" || return 1
  sourced=$(printf '%s\n' "$content" | grep '^OPENFLARE_COSIGN_BIN=' | { set -a; . /dev/stdin; printf '%s' "$OPENFLARE_COSIGN_BIN"; })
  assert_eq "$cosign_bin" "$sourced" 'rendered cosign binary survives bash sourcing' || return 1
  printf '%s\n' "$content" >"$work/rendered.env"
  dotenv_get "$work/rendered.env" OPENFLARE_COSIGN_BIN
  assert_eq "$cosign_bin" "$DOTENV_VALUE" 'dotenv reader strips the protective quotes' || return 1
  unset OPENFLARE_COSIGN_BIN

  set_valid_inputs
  use_isolated_install_paths sigstore-override-render-root
  OPENFLARE_SIGSTORE_TRUSTED_ROOT=$trusted_root
  OPENFLARE_COSIGN_URL="file://$cosign_bin"
  validate_input_configuration
  collect_or_generate_secrets
  content=$(render_env_content)
  validate_rendered_env_or_die "$content"
  assert_content_line "$content" "OPENFLARE_SIGSTORE_TRUSTED_ROOT='$trusted_root'" || return 1
  assert_content_line "$content" "OPENFLARE_COSIGN_URL='file://$cosign_bin'" || return 1

  # The reconfigure path is the attack path from the finding: the value is
  # loaded from the existing env file and must fail before it is rendered
  # again, not execute when the file is sourced.
  set_valid_inputs
  use_isolated_install_paths sigstore-override-reconfigure
  reset_tracked_input_marks
  INSTALLER_RECONFIGURE=1
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  for invalid_case in \
    "OPENFLARE_COSIGN_BIN=$cosign_bin\$(touch $pwned)" \
    "OPENFLARE_SIGSTORE_TRUSTED_ROOT=$trusted_root;touch $pwned" \
    "OPENFLARE_COSIGN_URL=https://mirror.example/cosign\$(touch $pwned)"; do
    printf '%s\n' "$invalid_case" >"$OPENFLARE_ENV_FILE"
    unset OPENFLARE_COSIGN_BIN OPENFLARE_SIGSTORE_TRUSTED_ROOT OPENFLARE_COSIGN_URL
    reconfigure_load_existing_nonsecrets
    expect_failure_with "${invalid_case%%=*}" validate_input_configuration || return 1
  done
  [[ ! -e $pwned ]] || {
    test_fail 'a stored sigstore override executed while reconfigure refused it'
    return 1
  }

  unset OPENFLARE_COSIGN_BIN OPENFLARE_SIGSTORE_TRUSTED_ROOT OPENFLARE_COSIGN_URL
  INSTALLER_RECONFIGURE=0
  INSTALLER_DRY_RUN=$saved_installer_dry_run
}

test_ofctl_fixture_installation() {
  local name=$1
  local config_name=${2:-config}
  local root="$TEST_TMP/$name"
  mkdir -p "$root/install" "$root/$config_name"
  chmod 770 "$root/$config_name"
  : >"$root/install/docker-compose.all-in-one.yml"
  : >"$root/install/docker-compose.all-in-one.containers.yml"
  : >"$root/install/docker-compose.all-in-one.standalone-containers.yml"
  cat >"$root/$config_name/.env" <<EOF
OPENFLARE_IMAGE_TAG=v1.2.3
OPENFLARE_INSTALL_DIR=$root/install
OPENFLARE_CONFIG_ROOT=$root/$config_name
OPENFLARE_ENV_FILE=$root/$config_name/.env
OPENFLARE_CONSOLE_HOST=console.example.com
OPENFLARE_ENABLE_UPDATER=1
OPENFLARE_ENABLE_GIT_DEPLOY=0
OPENFLARE_ENABLE_CONTAINERS=1
OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
COMPOSE_PROFILES=tls,update
EOF
  chmod 600 "$root/$config_name/.env"
  printf '%s' "$root"
}

test_ofctl_version_and_shim_dispatch() {
  test_begin 'ofctl version and install.sh subcommand shim'
  local out
  out=$(OPENFLARE_INSTALLER_RELEASE_TAG=v1.2.3 ofctl_print_version)
  assert_eq 'v1.2.3' "$out" 'ofctl --version prints the embedded release tag'
  if ! installer_ofctl_subcommand install; then
    test_fail 'install is not recognised as an ofctl subcommand'
    return 1
  fi
  if ! installer_ofctl_subcommand status; then
    test_fail 'status is not recognised as an ofctl subcommand'
    return 1
  fi
  if ! installer_ofctl_subcommand upgrade; then
    test_fail 'upgrade is not recognised as an ofctl subcommand'
    return 1
  fi
  if ! installer_ofctl_subcommand rollback; then
    test_fail 'rollback is not recognised as an ofctl subcommand'
    return 1
  fi
  if ! installer_ofctl_subcommand ext; then
    test_fail 'ext is not recognised as an ofctl subcommand'
    return 1
  fi
  if ! installer_ofctl_subcommand config; then
    test_fail 'config is not recognised as an ofctl subcommand'
    return 1
  fi
  if ! installer_ofctl_subcommand backup; then
    test_fail 'backup is not recognised as an ofctl subcommand'
    return 1
  fi
  if ! installer_ofctl_subcommand restore; then
    test_fail 'restore is not recognised as an ofctl subcommand'
    return 1
  fi
  if installer_ofctl_subcommand '--release-tag'; then
    test_fail 'a historical installer flag was misread as a subcommand'
    return 1
  fi
}

test_ofctl_config_file_replay() {
  test_begin 'ofctl install --config replays non-secret answers and refuses secrets'
  local answer="$TEST_TMP/ofctl-answer.env"
  cat >"$answer" <<'EOF'
OPENFLARE_IMAGE_TAG=v1.2.3
OPENFLARE_BASE_DOMAIN=example.com
OPENFLARE_CONSOLE_HOST=console.example.com
OPENFLARE_ACME_EMAIL=admin@example.com
OPENFLARE_ENABLE_UPDATER=1
OPENFLARE_ENABLE_CONTAINERS=0
OPENFLARE_TRUST_MODE=shared
OPENFLARE_CONFIG_ROOT=/srv/openflare
OPENFLARE_PLANE_MEMORY=2G
EOF
  local out
  out=$(
    unset OPENFLARE_CONFIG_ROOT OPENFLARE_ENV_FILE OPENFLARE_INSTALL_DIR OPENFLARE_PLANE_MEMORY
    installer_init_defaults
    installer_parse_args --config "$answer" --non-interactive
    installer_resolve_derived_paths
    printf '%s|%s|%s|%s|%s|%s|%s|%s' \
      "$OPENFLARE_VERSION" "$OPENFLARE_BASE_DOMAIN" "$OPENFLARE_CONSOLE_HOST" \
      "$OPENFLARE_ENABLE_UPDATER" "$OPENFLARE_TRUST_MODE" "$OPENFLARE_CONFIG_ROOT" "$OPENFLARE_ENV_FILE" \
      "$OPENFLARE_PLANE_MEMORY"
  )
  assert_eq 'v1.2.3|example.com|console.example.com|1|shared|/srv/openflare|/srv/openflare/.env|2G' "$out" \
    'answer file values were not applied'

  printf 'OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN=fixture-token\n' >"$answer"
  expect_failure_with 'must not contain secret key' \
    bash -c '
      INSTALLER_ROOT=$1
      for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation hostbackup flow restorearchive cli; do
        . "$INSTALLER_ROOT/install/lib/$module.sh"
      done
      installer_init_core
      installer_init_defaults
      installer_parse_args --config "$2"
    ' _ "$INSTALLER_ROOT" "$answer"

  printf 'OPENFLARE_UNKNOWN_INPUT=1\n' >"$answer"
  expect_failure_with 'unknown answer-file key' \
    bash -c '
      INSTALLER_ROOT=$1
      for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation hostbackup flow restorearchive cli; do
        . "$INSTALLER_ROOT/install/lib/$module.sh"
      done
      installer_init_core
      installer_init_defaults
      installer_parse_args --config "$2"
    ' _ "$INSTALLER_ROOT" "$answer"
}

test_ofctl_compose_resolution() {
  test_begin 'ofctl resolves the same compose root, env file, overlays and profiles'
  local root
  root=$(test_ofctl_fixture_installation ofctl-compose)
  local out
  out=$(
    OPENFLARE_CONFIG_ROOT="$root/config"
    OPENFLARE_ENV_FILE="$root/config/.env"
    installation_load_or_die
    installation_resolve_overlays_or_die
    installation_compose_argv
    printf '%s\n' "${INSTALLATION_COMPOSE_ARGS[@]}"
    printf 'profiles=%s\n' "$(installation_effective_profiles)"
  )
  local expected
  expected=$(cat <<EOF
--project-directory
$root/install
--env-file
$root/config/.env
-f
$root/install/docker-compose.all-in-one.yml
-f
$root/install/docker-compose.all-in-one.containers.yml
-f
$root/install/docker-compose.all-in-one.standalone-containers.yml
profiles=tls,update,containers
EOF
)
  assert_eq "$expected" "$out" 'compose resolution drifted from the env-file contract'
}

test_ofctl_compose_resolution_parity_with_updater() {
  test_begin 'ofctl compose resolution matches the updater resolver for every overlay combination'
  if ! command_exists node; then
    test_fail 'node is required for fixture parity tests'
    return 1
  fi
  # The Node side reads the same fixture env file through the updater's own
  # resolver (apps/updater/lib/dockerCompose.mjs) and prints the same shape
  # as the Bash side: one argv token per line, then the profiles line.
  local parity_helper="$TEST_TMP/compose-parity.mjs"
  cat >"$parity_helper" <<'EOF'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const [modulePath, repoDir, envFile] = process.argv.slice(2)
const { composeArgs, composeOverlaysForEnv, composeProfilesForEnv } = await import(
  pathToFileURL(modulePath).href
)
const envText = readFileSync(envFile, 'utf8')
const argv = composeArgs(
  repoDir,
  'docker-compose.all-in-one.yml',
  envFile,
  composeOverlaysForEnv(envText)
)
for (const arg of argv) {
  process.stdout.write(`${arg}\n`)
}
process.stdout.write(`profiles=${composeProfilesForEnv(envText).join(',')}\n`)
EOF
  local updater_module
  updater_module="$(cd -- "$INSTALLER_ROOT/.." >/dev/null 2>&1 && pwd -P)/apps/updater/lib/dockerCompose.mjs"
  # case|containers|standalone|gitdeploy|COMPOSE_PROFILES
  local -a cases=(
    'base|0|0|0|tls,update'
    'containers|1|0|0|tls,update'
    'containers-standalone|1|1|0|tls,update'
    'standalone-alone|0|1|0|tls,update'
    'gitdeploy|0|0|1|tls,update,gitdeploy'
    'containers-listed|1|0|0|tls,containers,update'
  )
  local spec case_name containers standalone gitdeploy profiles root bash_out node_out
  for spec in "${cases[@]}"; do
    IFS='|' read -r case_name containers standalone gitdeploy profiles <<<"$spec"
    root=$(test_ofctl_fixture_installation "ofctl-compose-parity-$case_name")
    sed -e "s/^OPENFLARE_ENABLE_CONTAINERS=.*/OPENFLARE_ENABLE_CONTAINERS=$containers/" \
      -e "s/^OPENFLARE_ENABLE_STANDALONE_CONTAINERS=.*/OPENFLARE_ENABLE_STANDALONE_CONTAINERS=$standalone/" \
      -e "s/^OPENFLARE_ENABLE_GIT_DEPLOY=.*/OPENFLARE_ENABLE_GIT_DEPLOY=$gitdeploy/" \
      -e "s/^COMPOSE_PROFILES=.*/COMPOSE_PROFILES=$profiles/" \
      "$root/config/.env" >"$root/config/.env.next"
    mv -f -- "$root/config/.env.next" "$root/config/.env"
    chmod 600 "$root/config/.env"

    bash_out=$(
      OPENFLARE_CONFIG_ROOT="$root/config"
      OPENFLARE_ENV_FILE="$root/config/.env"
      installation_load_or_die
      installation_resolve_overlays_or_die
      installation_compose_argv
      printf '%s\n' "${INSTALLATION_COMPOSE_ARGS[@]}"
      printf 'profiles=%s\n' "$(installation_effective_profiles)"
    )
    if ! node_out=$(node "$parity_helper" "$updater_module" "$root/install" "$root/config/.env" 2>"$TEST_TMP/compose-parity-$case_name.err"); then
      test_fail "updater resolver failed for $case_name: $(cat "$TEST_TMP/compose-parity-$case_name.err")"
      return 1
    fi
    assert_eq "$bash_out" "$node_out" \
      "compose resolution drifted between ofctl and the updater for $case_name" || return 1
  done
}

test_ofctl_status_json_and_shim() {
  test_begin 'ofctl status is read-only and install.sh forwards to it'
  local root
  root=$(test_ofctl_fixture_installation ofctl-status)
  local out
  local ofctl_test_root=$root
  out=$(
    installer_controlled_docker() {
      case $1 in
        ps)
          if printf '%s\n' "$@" | grep -q 'com.docker.compose.service=updater'; then
            return 0
          fi
          printf 'plane|ctr-plane|running|Up 1 minute (healthy)\n'
          ;;
        *) return 0 ;;
      esac
    }
    ofctl_certificate_not_after() { printf 'Jan  1 00:00:00 2030 GMT'; }
    installer_main status --json --config-root "$ofctl_test_root/config" --env-file "$ofctl_test_root/config/.env"
  )
  if [[ $out != *'"releaseTag":"v1.2.3"'* || $out != *'"service":"plane"'* || $out != *'"health":"healthy"'* ]]; then
    test_fail "status JSON is incomplete: $out"
    return 1
  fi
  if [[ $out != *'"backups":{"encrypted":false'* || $out != *'OPENFLARE_BACKUP_AGE_RECIPIENTS is not set'* ]]; then
    test_fail "status JSON does not warn about unencrypted backups: $out"
    return 1
  fi
  if [[ $out == *fixture-secret* ]]; then
    test_fail 'status leaked a secret value'
    return 1
  fi

  # The plane answers the installation identity read: the id lands in the
  # JSON and human output. The exec mock answers for any node script run
  # inside the plane container.
  local with_id
  with_id=$(
    installer_controlled_docker() {
      case $1 in
        ps)
          if printf '%s\n' "$@" | grep -q 'com.docker.compose.service=updater'; then
            return 0
          fi
          printf 'plane|ctr-plane|running|Up 1 minute (healthy)\n'
          ;;
        exec)
          printf '%s' '{"data":{"id":"inst_00000000-1111-4222-8333-444444444444","createdAt":"2026-01-02T03:04:05.000Z","version":"v1.2.3"}}'
          ;;
        *) return 0 ;;
      esac
    }
    ofctl_certificate_not_after() { printf 'Jan  1 00:00:00 2030 GMT'; }
    installer_main status --json --config-root "$ofctl_test_root/config" --env-file "$ofctl_test_root/config/.env"
  )
  if [[ $with_id != *'"installation":{"id":"inst_00000000-1111-4222-8333-444444444444","createdAt":"2026-01-02T03:04:05.000Z","version":"v1.2.3"}'* ]]; then
    test_fail "status JSON does not carry the installation identity: $with_id"
    return 1
  fi
  local human
  human=$(
    installer_controlled_docker() {
      case $1 in
        ps)
          if printf '%s\n' "$@" | grep -q 'com.docker.compose.service=updater'; then
            return 0
          fi
          printf 'plane|ctr-plane|running|Up 1 minute (healthy)\n'
          ;;
        exec)
          printf '%s' '{"data":{"id":"inst_00000000-1111-4222-8333-444444444444","createdAt":"2026-01-02T03:04:05.000Z","version":"v1.2.3"}}'
          ;;
        *) return 0 ;;
      esac
    }
    ofctl_certificate_not_after() { printf 'Jan  1 00:00:00 2030 GMT'; }
    installer_main status --config-root "$ofctl_test_root/config" --env-file "$ofctl_test_root/config/.env"
  )
  if [[ $human != *'installation: inst_00000000-1111-4222-8333-444444444444'* ]]; then
    test_fail "human status does not print the installation id: $human"
    return 1
  fi

  # A plane that does not answer (stopped container, failing exec) must not
  # fail the read-only status command: the field degrades to null.
  local degraded
  degraded=$(
    installer_controlled_docker() {
      case $1 in
        ps)
          if printf '%s\n' "$@" | grep -q 'com.docker.compose.service=updater'; then
            return 0
          fi
          printf 'plane|ctr-plane|running|Up 1 minute (healthy)\n'
          ;;
        exec) return 1 ;;
        *) return 0 ;;
      esac
    }
    ofctl_certificate_not_after() { printf 'Jan  1 00:00:00 2030 GMT'; }
    installer_main status --json --config-root "$ofctl_test_root/config" --env-file "$ofctl_test_root/config/.env"
  )
  if [[ $degraded != *'"installation":null'* ]]; then
    test_fail "status JSON does not degrade the installation field: $degraded"
    return 1
  fi

  local text_out
  text_out=$(
    installer_controlled_docker() {
      case $1 in
        ps)
          if printf '%s\n' "$@" | grep -q 'com.docker.compose.service=updater'; then
            return 0
          fi
          printf 'plane|ctr-plane|running|Up 1 minute (healthy)\n'
          ;;
        *) return 0 ;;
      esac
    }
    ofctl_certificate_not_after() { printf 'Jan  1 00:00:00 2030 GMT'; }
    installer_main status --config-root "$ofctl_test_root/config" --env-file "$ofctl_test_root/config/.env"
  )
  if [[ $text_out != *'backups: WARNING - unencrypted'* || $text_out != *'OPENFLARE_BACKUP_AGE_RECIPIENTS is not set'* ]]; then
    test_fail "status text does not warn about unencrypted backups: $text_out"
    return 1
  fi

  # Once a public recipient is configured, status reports encrypted backups
  # and no warning in both formats.
  printf "OPENFLARE_BACKUP_AGE_RECIPIENTS='age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p'\n" \
    >>"$ofctl_test_root/config/.env"
  out=$(
    installer_controlled_docker() {
      case $1 in
        ps)
          if printf '%s\n' "$@" | grep -q 'com.docker.compose.service=updater'; then
            return 0
          fi
          printf 'plane|ctr-plane|running|Up 1 minute (healthy)\n'
          ;;
        *) return 0 ;;
      esac
    }
    ofctl_certificate_not_after() { printf 'Jan  1 00:00:00 2030 GMT'; }
    installer_main status --json --config-root "$ofctl_test_root/config" --env-file "$ofctl_test_root/config/.env"
  )
  if [[ $out != *'"backups":{"encrypted":true,"warning":null}'* ]]; then
    test_fail "status JSON with recipients does not report encrypted backups: $out"
    return 1
  fi
  text_out=$(
    installer_controlled_docker() {
      case $1 in
        ps)
          if printf '%s\n' "$@" | grep -q 'com.docker.compose.service=updater'; then
            return 0
          fi
          printf 'plane|ctr-plane|running|Up 1 minute (healthy)\n'
          ;;
        *) return 0 ;;
      esac
    }
    ofctl_certificate_not_after() { printf 'Jan  1 00:00:00 2030 GMT'; }
    installer_main status --config-root "$ofctl_test_root/config" --env-file "$ofctl_test_root/config/.env"
  )
  if [[ $text_out != *'backups: encrypted'* || $text_out == *'WARNING - unencrypted'* ]]; then
    test_fail "status text with recipients does not report encrypted backups: $text_out"
    return 1
  fi
}

test_ofctl_release_alignment_guard() {
  test_begin 'ofctl refuses day-2 actions across releases'
  local root
  root=$(test_ofctl_fixture_installation ofctl-alignment)
  expect_failure_with 'installation is pinned to v1.2.3' \
    bash -c '
      INSTALLER_ROOT=$1
      for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation hostbackup flow restorearchive cli; do
        . "$INSTALLER_ROOT/install/lib/$module.sh"
      done
      OPENFLARE_INSTALLER_RELEASE_TAG=v1.2.4
      OPENFLARE_CONFIG_ROOT=$2/config
      OPENFLARE_ENV_FILE=$2/config/.env
      installation_load_or_die
      installation_require_alignment_or_die
    ' _ "$INSTALLER_ROOT" "$root"
  (
    INSTALLATION_STORED_VERSION=v1.2.3
    OPENFLARE_INSTALLER_RELEASE_TAG=v1.2.3
    installation_require_alignment_or_die
  )
  # upgrade is the deliberate cross-release path
  (
    installation_require_alignment_or_die() { die_input 'E_RELEASE_MISMATCH' 'alignment must not run for upgrade'; }
    installer_acquire_install_lock() { return 0; }
    installer_updater_exclusion_check() { return 0; }
    ofctl_begin_cross_release_mutation
  )
}

test_ofctl_foreign_stack_guard() {
  test_begin 'foreign compose project is refused before any mutation'
  local root="$TEST_TMP/ofctl-foreign"
  mkdir -p "$root/config"
  chmod 700 "$root/config"
  expect_failure_with 'E_FOREIGN_STACK' \
    bash -c '
      INSTALLER_ROOT=$1
      for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation hostbackup flow restorearchive cli; do
        . "$INSTALLER_ROOT/install/lib/$module.sh"
      done
      installer_controlled_docker() {
        if [[ $1 == ps ]]; then printf "deadbeef\n"; return 0; fi
        return 0
      }
      command_exists() { [[ $1 == docker ]] && return 0; command -v "$1" >/dev/null 2>&1; }
      OPENFLARE_CONFIG_ROOT=$2/config
      OPENFLARE_ENV_FILE=$2/config/.env
      installation_foreign_stack_guard_or_die
    ' _ "$INSTALLER_ROOT" "$root"
  : >"$root/config/.env"
  (
    installer_controlled_docker() {
      if [[ $1 == ps ]]; then printf 'deadbeef\n'; return 0; fi
      return 0
    }
    command_exists() { [[ $1 == docker ]] && return 0; command -v "$1" >/dev/null 2>&1; }
    OPENFLARE_CONFIG_ROOT="$root/config"
    OPENFLARE_ENV_FILE="$root/config/.env"
    installation_foreign_stack_guard_or_die
  )

  # A failed docker ps (daemon restarting or unreachable) is not an empty
  # project: the guard must fail closed with E_DOCKER instead of reporting
  # "no foreign containers", which is the window that let a later compose
  # run recreate a foreign project against its existing volumes. This holds
  # with no env file present — exactly the foreign-stack scenario.
  local noenv_root="$TEST_TMP/ofctl-foreign-noenv"
  mkdir -p "$noenv_root/config"
  chmod 700 "$noenv_root/config"
  expect_failure_with 'E_DOCKER' \
    bash -c '
      INSTALLER_ROOT=$1
      for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation hostbackup flow restorearchive cli; do
        . "$INSTALLER_ROOT/install/lib/$module.sh"
      done
      installer_controlled_docker() { return 1; }
      command_exists() { [[ $1 == docker ]] && return 0; command -v "$1" >/dev/null 2>&1; }
      OPENFLARE_CONFIG_ROOT=$2/config
      OPENFLARE_ENV_FILE=$2/config/.env
      installation_foreign_stack_guard_or_die
    ' _ "$INSTALLER_ROOT" "$noenv_root"
  [[ ! -e $noenv_root/config/.env ]] || {
    test_fail 'docker-failure guard case unexpectedly had an env file'
    return 1
  }
}

test_ofctl_embedded_fetch_requests_are_time_bounded() {
  test_begin 'embedded ofctl plane/updater fetch requests carry an abort deadline'
  local plane_script updater_script
  plane_script=$(ofctl_plane_request_script)
  updater_script=$(ofctl_updater_request_script)
  [[ $plane_script == *'signal: AbortSignal.timeout(30000)'* ]] || {
    test_fail 'plane request script has no fetch timeout'
    return 1
  }
  [[ $updater_script == *'signal: AbortSignal.timeout(30000)'* ]] || {
    test_fail 'updater request script has no fetch timeout'
    return 1
  }

  # Behavioral check where the tools exist: a loopback listener that accepts
  # and never answers — or answers headers and then stalls the body — must
  # abort the request instead of hanging. The shipped
  # 30s deadline is shortened to 1s in the copied script under test so the
  # suite stays fast; the static assertions above pin the production value.
  # A port that is already occupied in the test environment skips only the
  # behavioral half for that service.
  if ! command_exists node; then
    log_verbose 'node unavailable; behavioral fetch deadline check skipped'
    return 0
  fi
  if ! command_exists python3; then
    log_verbose 'python3 unavailable; behavioral fetch deadline check skipped'
    return 0
  fi
  local holder="$TEST_TMP/fetch-holder.py"
  cat >"$holder" <<'EOF_FETCH_HOLDER'
import socket, sys, time
port = int(sys.argv[1])
ready = sys.argv[2]
mode = sys.argv[3] if len(sys.argv) > 3 else "hang"
server = socket.socket()
server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
server.bind(("127.0.0.1", port))
server.listen(4)
with open(ready, "w") as fh:
    fh.write("ready\n")
conn, _addr = server.accept()
if mode == "partial":
    # Headers plus a partial body, then silence: fetch resolves but the
    # response-body read must still be cut by the same deadline.
    conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial")
time.sleep(20)
EOF_FETCH_HOLDER
  printf 'test-token\n' >"$TEST_TMP/fetch-token"

  local spec name port env_name mode ready server_pid waited script rc start elapsed
  for spec in \
    'plane 8787 PLANE_ADMIN_TOKEN_FILE hang' \
    'plane-partial 8787 PLANE_ADMIN_TOKEN_FILE partial' \
    'updater 8790 OPENFLARE_UPDATER_TOKEN_FILE hang' \
    'updater-partial 8790 OPENFLARE_UPDATER_TOKEN_FILE partial'; do
    IFS=' ' read -r name port env_name mode <<<"$spec"
    case $name in
      plane*) script=$(ofctl_plane_request_script) ;;
      *) script=$(ofctl_updater_request_script) ;;
    esac
    script=$(printf '%s' "$script" | sed 's/AbortSignal.timeout(30000)/AbortSignal.timeout(1000)/')
    ready="$TEST_TMP/fetch-ready.$name"
    rm -f -- "$ready"
    python3 "$holder" "$port" "$ready" "$mode" 2>"$TEST_TMP/fetch-holder.$name.err" &
    server_pid=$!
    waited=0
    while [[ ! -f $ready && $waited -lt 30 ]] && kill -0 "$server_pid" 2>/dev/null; do
      sleep 0.1
      waited=$((waited + 1))
    done
    if [[ ! -f $ready ]]; then
      kill "$server_pid" 2>/dev/null || true
      wait "$server_pid" 2>/dev/null || true
      log_verbose "loopback port $port unavailable; behavioral fetch check for $name skipped"
      continue
    fi
    start=$(date +%s); rc=0
    env "$env_name=$TEST_TMP/fetch-token" node -e "$script" GET /test '' \
      >"$TEST_TMP/fetch.$name.out" 2>"$TEST_TMP/fetch.$name.err" || rc=$?
    elapsed=$(( $(date +%s) - start ))
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
    assert_eq 2 "$rc" "$name fetch exits 2 when the peer never answers" || return 1
    ((elapsed <= 8)) || {
      test_fail "$name fetch took ${elapsed}s against a hung peer; the deadline is not enforced"
      return 1
    }
  done
}

test_ofctl_uninstall_dry_run_keeps_data() {
  test_begin 'ofctl uninstall --dry-run prints the plan and keeps volumes and config'
  local root
  root=$(test_ofctl_fixture_installation ofctl-uninstall)
  local out
  local ofctl_test_root=$root
  out=$(
    exec 2>&1
    installer_updater_exclusion_check() { return 0; }
    ofctl_cmd_uninstall --dry-run --config-root "$ofctl_test_root/config" --env-file "$ofctl_test_root/config/.env"
  )
  if [[ $out != *'docker compose'* || $out != *'down --remove-orphans'* ]]; then
    test_fail "dry-run did not print the compose down plan: $out"
    return 1
  fi
  [[ -f $root/config/.env ]] || {
    test_fail 'dry-run removed the config root'
    return 1
  }
}

test_ofctl_uninstall_reinstall_adopts_existing_state() {
  test_begin 'a real uninstall keeps volumes and config, and reinstall adopts them'
  local root
  root=$(test_ofctl_fixture_installation ofctl-uninstall-reinstall)
  # Match the inputs the reinstall below supplies, so this test observes
  # adoption rather than a deliberate feature rollback.
  sed -e 's/^OPENFLARE_ENABLE_UPDATER=.*/OPENFLARE_ENABLE_UPDATER=0/' \
    -e 's/^OPENFLARE_ENABLE_CONTAINERS=.*/OPENFLARE_ENABLE_CONTAINERS=0/' \
    -e 's/^OPENFLARE_ENABLE_STANDALONE_CONTAINERS=.*/OPENFLARE_ENABLE_STANDALONE_CONTAINERS=0/' \
    -e 's/^COMPOSE_PROFILES=.*/COMPOSE_PROFILES=tls/' \
    "$root/config/.env" >"$root/config/.env.next"
  mv -f "$root/config/.env.next" "$root/config/.env"
  chmod 600 "$root/config/.env"
  local password='0123456789abcdef0123456789abcdef'
  printf 'POSTGRES_PASSWORD=%s\n' "$password" >>"$root/config/.env"
  local env_before
  env_before=$(sha256_hex "$root/config/.env")

  # `compose down` without `-v` in the real Docker engine leaves named
  # volumes attached to the project. Represent that leftover volume with a
  # real initialized data directory; the uninstall must not touch it.
  local volume="$root/volume-plane-db"
  mkdir -p "$volume"
  printf '16\n' >"$volume/PG_VERSION"

  local calls="$root/docker-calls"
  : >"$calls"
  local out
  out=$(
    exec 2>&1
    INSTALLER_DRY_RUN=0
    unset OPENFLARE_INSTALLER_DRY_RUN
    CALLS=$calls
    installer_controlled_docker() { return 0; }
    installer_controlled_environment_exec() {
      local IFS=' '
      printf '%s\n' "$*" >>"$CALLS"
      return 0
    }
    ofctl_cmd_uninstall --config-root "$root/config" --env-file "$root/config/.env"
  ) || {
    test_fail "a real uninstall failed: $out"
    return 1
  }
  if [[ $out != *'stack removed; volumes and the config root were kept'* ]]; then
    test_fail "uninstall did not report the data-preserving result: $out"
    return 1
  fi
  grep -Fq -- 'down --remove-orphans' "$calls" || {
    test_fail "uninstall did not run compose down: $(cat "$calls")"
    return 1
  }
  if grep -Eq -- '(^| )(--volumes|-v)( |$)' "$calls"; then
    test_fail "uninstall passed a volume-removal flag: $(cat "$calls")"
    return 1
  fi
  [[ -s $volume/PG_VERSION ]] || {
    test_fail 'uninstall removed the volume data'
    return 1
  }
  [[ -f $root/config/.env ]] || {
    test_fail 'uninstall removed the env file'
    return 1
  }
  assert_eq "$env_before" "$(sha256_hex "$root/config/.env")" \
    'uninstall changed the env file' || return 1
  [[ -d $root/config ]] || {
    test_fail 'uninstall removed the config root'
    return 1
  }
  # The uninstall ran in a command substitution, so the installer's EXIT
  # cleanup did not remove the lock it created.
  rm -f -- "$root/config/.install.lock"

  # The following install targets the same release. Docker still reports the
  # project's container and the leftover data volume; the existing env is the
  # proof that this tool owns the stack and the volume credential.
  local reinstall_log="$root/reinstall.log"
  local reinstall_err="$root/reinstall.err"
  : >"$reinstall_log"
  local reinstall_rc=0
  (
    trap - EXIT
    set_valid_inputs
    unset OPENFLARE_INSTALLER_DRY_RUN
    OPENFLARE_INSTALL_DIR="$root/install"
    OPENFLARE_CONFIG_ROOT="$root/config"
    OPENFLARE_ENV_FILE="$root/config/.env"
    OPENFLARE_TRAEFIK_STATIC_CONFIG="$root/config/config/traefik.yml"
    OPENFLARE_TRAEFIK_DYNAMIC_DIR="$root/config/config/traefik-dynamic"
    REINSTALL_LOG=$reinstall_log
    REINSTALL_VOLUME=$volume
    assert_full_install_integrations() { :; }
    preflight_platform_gate() { :; }
    preflight_all() { :; }
    installer_updater_exclusion_check() { :; }
    detect_public_ipv4() { OPENFLARE_PUBLIC_IPV4=8.8.8.8; }
    cloudflare_validate_and_verify() { :; }
    cloudflare_zone_records_ssl_hook() { :; }
    cloudflare_apply_wildcard_plan_or_die() { :; }
    ensure_exact_release_checkout() { :; }
    release_assert_m3_template_inputs() { :; }
    compose_fetch_release_image_digests_early_or_die() { INSTALLER_RELEASE_DIGESTS_VERIFIED=1; }
    render_traefik_configuration() { :; }
    compose_verify_runnability_or_die() { printf 'verify\n' >>"$REINSTALL_LOG"; }
    compose_start_install_or_die() { printf 'start\n' >>"$REINSTALL_LOG"; }
    dns_validation_hook() { :; }
    print_install_summary() { :; }
    installer_controlled_docker() {
      local IFS=' '
      printf '%s\n' "$*" >>"$REINSTALL_LOG"
      case $1 in
        ps) printf 'aaaaaaaaaaaa\n' ;;
        volume)
          case $2 in
            ls) printf 'openflare-all-in-one_plane-db\n' ;;
            inspect) printf '%s\n' "$REINSTALL_VOLUME" ;;
          esac
          ;;
        inspect) printf 'running\n' ;;
      esac
      return 0
    }
    command_exists() { [[ $1 == docker ]] && return 0; command -v "$1" >/dev/null 2>&1; }
    ofctl_cmd_install --non-interactive --stage install
  ) >/dev/null 2>"$reinstall_err" || reinstall_rc=$?
  if ((reinstall_rc != 0)); then
    test_fail "reinstall over the kept state failed: $(cat "$reinstall_err")"
    return 1
  fi
  grep -Fq -- 'ps -aq --filter label=com.docker.compose.project=openflare-all-in-one' \
    "$reinstall_log" || {
    test_fail "reinstall did not run the foreign-stack guard: $(cat "$reinstall_log")"
    return 1
  }
  [[ -d $volume ]] || {
    test_fail 'reinstall removed the volume'
    return 1
  }
  assert_file_line "$root/config/.env" "POSTGRES_PASSWORD=$password" || \
    { test_fail 'reinstall rotated the database password the existing volume needs'; return 1; }
  assert_eq 640 "$(file_mode "$root/config/.env")" \
    'reinstall changed the env file mode' || return 1
}

test_ofctl_install_pull_failure_leaves_stack_untouched() {
  test_begin 'a failed compose pull exits with E_COMPOSE_PULL and never runs up, stop or down'
  local calls="$TEST_TMP/pull-failure.calls"
  local err="$TEST_TMP/pull-failure.err"
  : >"$calls"
  local rc=0
  (
    trap - EXIT
    set_valid_inputs
    use_isolated_install_paths ofctl-pull-failure
    PULL_CALLS=$calls
    assert_full_install_integrations() { :; }
    installation_foreign_stack_guard_or_die() { :; }
    preflight_platform_gate() { :; }
    preflight_all() { :; }
    installer_updater_exclusion_check() { :; }
    postgres_volume_recovery_guard_or_die() { :; }
    detect_public_ipv4() { OPENFLARE_PUBLIC_IPV4=8.8.8.8; }
    cloudflare_validate_and_verify() { :; }
    cloudflare_zone_records_ssl_hook() { :; }
    ensure_exact_release_checkout() { :; }
    release_assert_m3_template_inputs() { :; }
    compose_fetch_release_image_digests_early_or_die() { INSTALLER_RELEASE_DIGESTS_VERIFIED=1; }
    prepare_config_layout() { :; }
    write_env_configuration() { :; }
    render_traefik_configuration() { :; }
    compose_validate_static_or_die() { :; }
    compose_print_failure_diagnostics() { :; }
    compose_command() {
      local IFS=' '
      printf '%s\n' "$*" >>"$PULL_CALLS"
      case $1 in
        pull) return 1 ;;
      esac
      return 0
    }
    compose_start_install_or_die() { printf 'start\n' >>"$PULL_CALLS"; }
    cloudflare_apply_wildcard_plan_or_die() { :; }
    dns_validation_hook() { :; }
    print_install_summary() { :; }
    ofctl_cmd_install --non-interactive --stage install
  ) >/dev/null 2>"$err" || rc=$?
  assert_eq 69 "$rc" 'a failed pull exits as unavailable' || return 1
  grep -Fq 'E_COMPOSE_PULL' "$err" || {
    test_fail "pull failure did not report E_COMPOSE_PULL: $(cat "$err")"
    return 1
  }
  grep -Fqx 'pull' "$calls" || {
    test_fail "install never reached compose pull: $(cat "$calls")"
    return 1
  }
  if grep -Eq -- '(^| )(up|stop|down)( |$)' "$calls"; then
    test_fail "a failed pull still mutated the stack: $(cat "$calls")"
    return 1
  fi
}

test_ofctl_upgrade_delegates_to_updater() {
  test_begin 'ofctl upgrade starts and streams the updater job'
  local root
  root=$(test_ofctl_fixture_installation ofctl-upgrade)
  local counter="$root/status-count"
  : >"$counter"
  local out
  local ofctl_test_root=$root
  OFCTL_TEST_COUNTER=$counter
  out=$(
    installer_updater_exclusion_check() { return 0; }
    ofctl_updater_require_container_or_die() { OFCTL_UPDATER_CONTAINER=ctr-updater; }
    ofctl_updater_request() {
      case "$1 $2" in
        'POST /v1/update')
          printf '{"data":{"job":{"id":"job1","status":"QUEUED","targetVersion":"v1.2.4"}}}'
          ;;
        'GET /v1/jobs/job1')
          local count
          count=$(wc -l <"$OFCTL_TEST_COUNTER" 2>/dev/null || printf 0)
          if [[ $count -eq 0 ]]; then
            printf '{"data":{"job":{"id":"job1","status":"RUNNING","step":"preflight"}}}'
          else
            printf '{"data":{"job":{"id":"job1","status":"SUCCEEDED","step":"done"}}}'
          fi
          printf 'x\n' >>"$OFCTL_TEST_COUNTER"
          ;;
        *) return 1 ;;
      esac
    }
    OFCTL_POLL_INTERVAL=0
    ofctl_cmd_upgrade --to v1.2.4 --config-root "$ofctl_test_root/config" --env-file "$ofctl_test_root/config/.env"
  )
  if [[ $out != *'upgrade v1.2.4: RUNNING (preflight)'* || $out != *'upgrade v1.2.4 succeeded'* ]]; then
    test_fail "upgrade did not stream the updater job: $out"
    return 1
  fi
  rm -f -- "$root/config/.install.lock"

  expect_failure_with 'E_UPGRADE_FAILED' \
    bash -c '
      INSTALLER_ROOT=$1
      for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation hostbackup flow restorearchive cli; do
        . "$INSTALLER_ROOT/install/lib/$module.sh"
      done
      installer_updater_exclusion_check() { return 0; }
      ofctl_updater_require_container_or_die() { OFCTL_UPDATER_CONTAINER=ctr-updater; }
      ofctl_updater_request() {
        case "$1 $2" in
          "POST /v1/update") printf "{\"data\":{\"job\":{\"id\":\"job2\",\"status\":\"QUEUED\"}}}" ;;
          "GET /v1/jobs/job2") printf "{\"data\":{\"job\":{\"id\":\"job2\",\"status\":\"FAILED\",\"step\":\"pull\",\"error\":\"fixture pull failed\"}}}" ;;
          *) return 1 ;;
        esac
      }
      OFCTL_POLL_INTERVAL=0
      ofctl_cmd_upgrade --to v1.2.4 --config-root "$2/config" --env-file "$2/config/.env"
    ' _ "$INSTALLER_ROOT" "$root"
}

test_ofctl_upgrade_keep_images_and_summary() {
  test_begin 'ofctl upgrade --keep-images forwards the opt-out and prints bytes reclaimed'
  local root
  root=$(test_ofctl_fixture_installation ofctl-upgrade-keep-images)
  local ofctl_test_root=$root
  local post_body="$root/post-body" out counter="$root/status-count"
  : >"$counter"
  out=$(
    installer_updater_exclusion_check() { return 0; }
    ofctl_updater_require_container_or_die() { OFCTL_UPDATER_CONTAINER=ctr-updater; }
    ofctl_updater_request() {
      case "$1 $2" in
        'POST /v1/update')
          printf '%s' "$3" >"$post_body"
          printf '{"data":{"job":{"id":"job-keep","status":"QUEUED","targetVersion":"v1.2.4"}}}'
          ;;
        'GET /v1/jobs/job-keep')
          local count
          count=$(wc -l <"$OFCTL_TEST_COUNTER" 2>/dev/null || printf 0)
          if [[ $count -eq 0 ]]; then
            printf '{"data":{"job":{"id":"job-keep","status":"RUNNING","step":"preflight"}}}'
          else
            printf '{"data":{"job":{"id":"job-keep","status":"SUCCEEDED","step":"done","result":{"imagePrune":{"ran":true,"bytesReclaimed":4096}}}}}'
          fi
          printf 'x\n' >>"$OFCTL_TEST_COUNTER"
          ;;
        *) return 1 ;;
      esac
    }
    OFCTL_POLL_INTERVAL=0
    OFCTL_TEST_COUNTER=$counter
    ofctl_cmd_upgrade --keep-images --to v1.2.4 --config-root "$ofctl_test_root/config" --env-file "$ofctl_test_root/config/.env"
  )
  assert_eq '{"targetVersion":"v1.2.4","confirmTarget":"v1.2.4","keepImages":true}' \
    "$(cat "$post_body" 2>/dev/null || printf '')" \
    '--keep-images was not forwarded in the updater job request' || return 1
  if [[ $out != *'upgrade v1.2.4 succeeded (4096 bytes reclaimed)'* ]]; then
    test_fail "upgrade summary did not report reclaimed bytes: $out"
    return 1
  fi
  rm -f -- "$root/config/.install.lock"

  # The default request does not carry the opt-out.
  local root_default
  root_default=$(test_ofctl_fixture_installation ofctl-upgrade-default-images)
  local ofctl_test_root_default=$root_default
  local post_body_default="$root_default/post-body"
  out=$(
    installer_updater_exclusion_check() { return 0; }
    ofctl_updater_require_container_or_die() { OFCTL_UPDATER_CONTAINER=ctr-updater; }
    ofctl_updater_request() {
      case "$1 $2" in
        'POST /v1/update')
          printf '%s' "$3" >"$post_body_default"
          printf '{"data":{"job":{"id":"job-default","status":"QUEUED","step":"queued"}}}'
          ;;
        'GET /v1/jobs/job-default')
          printf '{"data":{"job":{"id":"job-default","status":"SUCCEEDED","step":"done"}}}'
          ;;
        *) return 1 ;;
      esac
    }
    OFCTL_POLL_INTERVAL=0
    ofctl_cmd_upgrade --to v1.2.4 --config-root "$ofctl_test_root_default/config" --env-file "$ofctl_test_root_default/config/.env"
  )
  assert_eq '{"targetVersion":"v1.2.4","confirmTarget":"v1.2.4"}' \
    "$(cat "$post_body_default" 2>/dev/null || printf '')" \
    'default upgrade request unexpectedly enabled --keep-images' || return 1
  if [[ $out != *'upgrade v1.2.4 succeeded'* || $out == *'bytes reclaimed'* ]]; then
    test_fail "upgrade summary without prune evidence was wrong: $out"
    return 1
  fi
}

test_ofctl_upgrade_concurrent_job_refusal() {
  test_begin 'ofctl upgrade reports another running upgrade on a 409 and changes nothing'
  local root
  root=$(test_ofctl_fixture_installation ofctl-upgrade-concurrent)
  # Run the command in a fresh process with errexit active, exactly like the
  # installed CLI: the refused job start must abort the command instead of
  # falling through to job polling.
  local driver="$TEST_TMP/ofctl-upgrade-concurrent-driver.sh"
  cat >"$driver" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
INSTALLER_ROOT=$1
ROOT=$2
CALLS=$3
for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation hostbackup flow restorearchive cli; do
  . "$INSTALLER_ROOT/install/lib/$module.sh"
done
installer_updater_exclusion_check() { return 0; }
ofctl_updater_require_container_or_die() { OFCTL_UPDATER_CONTAINER=ctr-updater; }
ofctl_updater_request() {
  printf '%s %s\n' "$1" "$2" >>"$CALLS"
  case "$1 $2" in
    'POST /v1/update')
      printf '{"error":{"code":"JOB_ALREADY_RUNNING","message":"an update or edge-mode job is already active"}}'
      return 1
      ;;
    *) return 1 ;;
  esac
}
ofctl_cmd_upgrade --to v1.2.4 --config-root "$ROOT/config" --env-file "$ROOT/config/.env"
EOF
  local env_before="$TEST_TMP/ofctl-upgrade-concurrent.env.before"
  local calls="$TEST_TMP/ofctl-upgrade-concurrent.calls"
  local err="$TEST_TMP/ofctl-upgrade-concurrent.err"
  cp -- "$root/config/.env" "$env_before"
  : >"$calls"
  local rc=0
  bash "$driver" "$INSTALLER_ROOT" "$root" "$calls" >/dev/null 2>"$err" || rc=$?
  assert_eq 69 "$rc" 'a concurrent upgrade refusal exits non-zero (unavailable)' || return 1
  grep -Fq 'another upgrade is already running' "$err" || {
    test_fail "the refusal did not say another upgrade is running: $(cat "$err")"
    return 1
  }
  grep -Fq 'E_JOB_ALREADY_RUNNING' "$err" || {
    test_fail "the refusal did not carry the JOB_ALREADY_RUNNING code: $(cat "$err")"
    return 1
  }
  cmp -s "$env_before" "$root/config/.env" || {
    test_fail 'the refused upgrade changed the env file'
    return 1
  }
  assert_eq 'POST /v1/update' "$(cat "$calls")" \
    'ofctl made further updater calls after the 409 refusal' || return 1
  [[ ! -e $root/config/.install.lock ]] || {
    test_fail 'the refused upgrade left the install lock behind'
    return 1
  }
}

test_ofctl_rollback_delegates_to_updater() {
  test_begin 'ofctl rollback previews admission and streams the updater rollback job'
  local root
  root=$(test_ofctl_fixture_installation ofctl-rollback)
  local ofctl_test_root=$root
  local counter="$root/status-count" post_body="$root/post-body" out
  : >"$counter"
  out=$(
    INSTALLER_DRY_RUN=0
    installer_updater_exclusion_check() { return 0; }
    ofctl_updater_require_container_or_die() { OFCTL_UPDATER_CONTAINER=ctr-updater; }
    ofctl_updater_request() {
      case "$1 $2" in
        'GET /v1/rollback')
          printf '{"data":{"targetVersion":"v1.2.2","fromVersion":"v1.2.3","sourceJobId":"job-update"}}'
          ;;
        'POST /v1/rollback')
          printf '%s' "$3" >"$OFCTL_TEST_POST_BODY"
          printf '{"data":{"job":{"id":"job-rb","status":"QUEUED","targetVersion":"v1.2.2"}}}'
          ;;
        'GET /v1/jobs/job-rb')
          local count
          count=$(wc -l <"$OFCTL_TEST_COUNTER" 2>/dev/null || printf 0)
          if [[ $count -eq 0 ]]; then
            printf '{"data":{"job":{"id":"job-rb","status":"RUNNING","step":"rollback"}}}'
          else
            printf '{"data":{"job":{"id":"job-rb","status":"SUCCEEDED","step":"done"}}}'
          fi
          printf 'x\n' >>"$OFCTL_TEST_COUNTER"
          ;;
        *) return 1 ;;
      esac
    }
    OFCTL_POLL_INTERVAL=0
    OFCTL_TEST_COUNTER=$counter
    OFCTL_TEST_POST_BODY=$post_body
    ofctl_cmd_rollback --config-root "$ofctl_test_root/config" --env-file "$ofctl_test_root/config/.env"
  )
  if [[ $out != *'rollback v1.2.2: RUNNING (rollback)'* || $out != *'rollback v1.2.2 succeeded'* ]]; then
    test_fail "rollback did not stream the updater job: $out"
    return 1
  fi
  assert_eq '{"targetVersion":"v1.2.2","confirmTarget":"v1.2.2"}' \
    "$(cat "$post_body" 2>/dev/null || printf '')" \
    'rollback did not confirm the previewed target' || return 1
  rm -f -- "$root/config/.install.lock"

  # A refused preview is the same refusal a real run would show. It exits 69
  # (unavailable) and never starts a job.
  rollback_refusal() {
    INSTALLER_DRY_RUN=0
    installer_updater_exclusion_check() { return 0; }
    ofctl_updater_require_container_or_die() { OFCTL_UPDATER_CONTAINER=ctr-updater; }
    ofctl_updater_request() {
      [[ $1 == GET && $2 == /v1/rollback ]] || return 1
      printf '{"error":{"code":"ROLLBACK_UNAVAILABLE","message":"no succeeded update job is recorded"}}'
      return 1
    }
    ofctl_cmd_rollback --config-root "$ofctl_test_root/config" --env-file "$ofctl_test_root/config/.env"
  }
  local refusal_err="$TEST_TMP/rollback-refusal.err" rc=0
  ( trap - EXIT; rollback_refusal ) >/dev/null 2>"$refusal_err" || rc=$?
  assert_eq 69 "$rc" 'a refused rollback exits unavailable' || return 1
  grep -Fq 'no succeeded update job is recorded' "$refusal_err" || {
    test_fail "the refusal did not reach stderr: $(cat "$refusal_err")"
    return 1
  }
  rm -f -- "$root/config/.install.lock"

  # A rollback job that ends FAILED makes the command exit non-zero.
  rollback_failed() {
    INSTALLER_DRY_RUN=0
    installer_updater_exclusion_check() { return 0; }
    ofctl_updater_require_container_or_die() { OFCTL_UPDATER_CONTAINER=ctr-updater; }
    ofctl_updater_request() {
      case "$1 $2" in
        'GET /v1/rollback')
          printf '{"data":{"targetVersion":"v1.2.2","fromVersion":"v1.2.3","sourceJobId":"job-update"}}'
          ;;
        'POST /v1/rollback')
          printf '{"data":{"job":{"id":"job-rb-failed","status":"QUEUED"}}}'
          ;;
        'GET /v1/jobs/job-rb-failed')
          printf '{"data":{"job":{"id":"job-rb-failed","status":"FAILED","step":"rollback","error":"fixture rollback failed"}}}'
          ;;
        *) return 1 ;;
      esac
    }
    OFCTL_POLL_INTERVAL=0
    ofctl_cmd_rollback --config-root "$ofctl_test_root/config" --env-file "$ofctl_test_root/config/.env"
  }
  local failure_err="$TEST_TMP/rollback-failure.err" failure_rc=0
  ( trap - EXIT; rollback_failed ) >/dev/null 2>"$failure_err" || failure_rc=$?
  assert_eq 69 "$failure_rc" 'a failed rollback job exits non-zero' || return 1
  grep -Fq 'E_ROLLBACK_FAILED' "$failure_err" || {
    test_fail "a failed rollback job did not report E_ROLLBACK_FAILED: $(cat "$failure_err")"
    return 1
  }
  rm -f -- "$root/config/.install.lock"

  # --dry-run performs the same read-only preview and prints the planned
  # action without starting a job.
  local dry_post="$root/dry-post" dry_out=''
  dry_out=$(
    exec 2>&1
    installer_updater_exclusion_check() { return 0; }
    ofctl_updater_require_container_or_die() { OFCTL_UPDATER_CONTAINER=ctr-updater; }
    ofctl_updater_request() {
      case "$1 $2" in
        'GET /v1/rollback')
          printf '{"data":{"targetVersion":"v1.2.2","fromVersion":"v1.2.3","sourceJobId":"job-update"}}'
          ;;
        *)
          printf 'called\n' >"$OFCTL_TEST_DRY_POST"
          return 1
          ;;
      esac
    }
    OFCTL_TEST_DRY_POST=$dry_post
    ofctl_cmd_rollback --dry-run --config-root "$ofctl_test_root/config" --env-file "$ofctl_test_root/config/.env"
  )
  if [[ $dry_out != *'dry-run: would start the updater rollback job from v1.2.3 to v1.2.2 and stream it to completion'* ]]; then
    test_fail "rollback --dry-run did not print the planned action: $dry_out"
    return 1
  fi
  [[ ! -e $dry_post ]] || {
    test_fail 'rollback --dry-run started a job'
    return 1
  }
  rm -f -- "$root/config/.install.lock"

  # --dry-run repeats the target refusal and a refused preview.
  rollback_dry_refusal() {
    installer_updater_exclusion_check() { return 0; }
    ofctl_updater_require_container_or_die() { OFCTL_UPDATER_CONTAINER=ctr-updater; }
    ofctl_updater_request() {
      printf '{"data":{"targetVersion":"v1.2.2","fromVersion":"v1.2.3","sourceJobId":"job-update"}}'
    }
    ofctl_cmd_rollback --dry-run --to v9.9.9 \
      --config-root "$ofctl_test_root/config" --env-file "$ofctl_test_root/config/.env"
  }
  local dry_refusal_err="$TEST_TMP/rollback-dry-refusal.err" dry_refusal_rc=0
  ( trap - EXIT; rollback_dry_refusal ) >/dev/null 2>"$dry_refusal_err" || dry_refusal_rc=$?
  assert_eq 65 "$dry_refusal_rc" 'a dry-run arbitrary target exits as invalid input' || return 1
  grep -Fq 'the only admitted rollback target is v1.2.2' "$dry_refusal_err" || {
    test_fail "rollback --dry-run did not repeat the target refusal: $(cat "$dry_refusal_err")"
    return 1
  }
  rm -f -- "$root/config/.install.lock"

  rollback_dry_preview_refusal() {
    installer_updater_exclusion_check() { return 0; }
    ofctl_updater_require_container_or_die() { OFCTL_UPDATER_CONTAINER=ctr-updater; }
    ofctl_updater_request() {
      printf '{"error":{"code":"ROLLBACK_REQUIRES_BACKUP","message":"refusing to roll back: the plane schema moved"}}'
      return 1
    }
    ofctl_cmd_rollback --dry-run \
      --config-root "$ofctl_test_root/config" --env-file "$ofctl_test_root/config/.env"
  }
  local dry_preview_err="$TEST_TMP/rollback-dry-preview.err" dry_preview_rc=0
  ( trap - EXIT; rollback_dry_preview_refusal ) >/dev/null 2>"$dry_preview_err" || dry_preview_rc=$?
  assert_eq 69 "$dry_preview_rc" 'a dry-run admission refusal exits unavailable' || return 1
  grep -Fq 'the plane schema moved' "$dry_preview_err" || {
    test_fail "rollback --dry-run did not repeat the admission refusal: $(cat "$dry_preview_err")"
    return 1
  }
  rm -f -- "$root/config/.install.lock"

  # Without the updater profile the command refuses before any job request.
  local disabled_root
  disabled_root=$(test_ofctl_fixture_installation ofctl-rollback-disabled)
  sed -e 's/^OPENFLARE_ENABLE_UPDATER=.*/OPENFLARE_ENABLE_UPDATER=0/' \
    -e 's/^COMPOSE_PROFILES=.*/COMPOSE_PROFILES=tls/' \
    "$disabled_root/config/.env" >"$disabled_root/config/.env.next"
  mv -f "$disabled_root/config/.env.next" "$disabled_root/config/.env"
  chmod 600 "$disabled_root/config/.env"
  local disabled_err="$TEST_TMP/rollback-disabled.err" disabled_rc=0
  (
    trap - EXIT
    ofctl_updater_request() { printf 'called\n'; return 1; }
    ofctl_cmd_rollback --dry-run \
      --config-root "$disabled_root/config" --env-file "$disabled_root/config/.env"
  ) >/dev/null 2>"$disabled_err" || disabled_rc=$?
  assert_eq 65 "$disabled_rc" 'rollback without the updater profile exits as invalid input' || return 1
  grep -Fq 'E_UPDATER_DISABLED' "$disabled_err" || {
    test_fail "rollback without the updater profile did not refuse: $(cat "$disabled_err")"
    return 1
  }
}

test_ofctl_ext_delegates_to_updater() {
  test_begin 'ofctl ext install/upgrade/remove/list drive updater jobs with validated JSON'
  local root digest image_a image_b
  root=$(test_ofctl_fixture_installation ofctl-ext)
  # Request bodies can carry registry passwords and env values; they must go
  # over stdin instead of appearing in host/container argv.
  local request_definition updater_script
  request_definition=$(declare -f ofctl_updater_request)
  if [[ $request_definition != *'exec -i'* || $request_definition != *'stdin'* ]]; then
    test_fail 'ofctl_updater_request no longer passes request bodies via stdin'
    return 1
  fi
  updater_script=$(ofctl_updater_request_script)
  if [[ $updater_script != *"readFileSync(0, 'utf8')"* ]]; then
    test_fail 'the embedded updater request script does not read stdin bodies'
    return 1
  fi
  digest=$(printf 'a%.0s' {1..64})
  image_a="registry.example.test/example/ext@sha256:$digest"
  image_b="registry.example.test/example/ext@sha256:$(printf 'b%.0s' {1..64})"
  local counter="$root/counter" post_body="$root/post-body" out
  : >"$counter"
  out=$(
    installer_updater_exclusion_check() { return 0; }
    ofctl_updater_require_container_or_die() { OFCTL_UPDATER_CONTAINER=ctr-updater; }
    ofctl_updater_request() {
      case "$1 $2" in
        'POST /v1/extensions/install')
          printf '%s' "$3" >"$OFCTL_TEST_POST_BODY"
          printf '{"data":{"job":{"id":"ext-job-1","status":"QUEUED","kind":"extension.install"}}}'
          ;;
        'GET /v1/jobs/ext-job-1')
          local count
          count=$(wc -l <"$OFCTL_TEST_COUNTER" 2>/dev/null || printf 0)
          if [[ $count -eq 0 ]]; then
            printf '{"data":{"job":{"id":"ext-job-1","status":"RUNNING","step":"pull"}}}'
          else
            printf '{"data":{"job":{"id":"ext-job-1","status":"SUCCEEDED","step":"done"}}}'
          fi
          printf 'x\n' >>"$OFCTL_TEST_COUNTER"
          ;;
        *) return 1 ;;
      esac
    }
    OFCTL_TEST_COUNTER=$counter
    OFCTL_TEST_POST_BODY=$post_body
    OFCTL_POLL_INTERVAL=0
    ofctl_cmd_ext install sample-ext "$image_a" \
      --scope kv:read,workers:write --scope kv:read \
      --env FOO=bar \
      --registry-username robot --registry-password-stdin \
      --registry-server registry.example.test \
      --config-root "$root/config" --env-file "$root/config/.env" <<<'registry-secret'
  )
  if [[ $out != *'extension install sample-ext: RUNNING (pull)'* || $out != *'extension install sample-ext succeeded'* ]]; then
    test_fail "ext install did not stream the updater job: $out"
    return 1
  fi
  if [[ $out == *registry-secret* ]]; then
    test_fail 'ext install echoed the registry password'
    return 1
  fi
  assert_eq \
    "{\"id\":\"sample-ext\",\"image\":\"$image_a\",\"scopes\":[\"kv:read\",\"workers:write\"],\"env\":{\"FOO\":\"bar\"},\"registryAuth\":{\"username\":\"robot\",\"password\":\"registry-secret\",\"server\":\"registry.example.test\"}}" \
    "$(cat "$post_body" 2>/dev/null || printf '')" \
    'ext install did not send the exact install input' || return 1
  rm -f -- "$root/config/.install.lock"

  local list_json
  list_json=$(
    ofctl_updater_require_container_or_die() { OFCTL_UPDATER_CONTAINER=ctr-updater; }
    compose_container_for_service() { [[ $1 == plane ]] && printf 'ctr-plane'; }
    ofctl_updater_request() {
      [[ $1 == GET && $2 == /v1/extensions ]] || return 1
      printf '{"data":{"extensions":[{"id":"sample-ext","image":"%s","version":"0.2.0","scopes":["kv:read"],"service":"ext-sample-ext","installedAt":null,"updatedAt":null,"cleanupPending":null},{"id":"local-only","image":"%s","version":null,"scopes":[],"service":"ext-local-only","installedAt":null,"updatedAt":null,"cleanupPending":null}]}}' "$OFCTL_TEST_IMAGE" "$OFCTL_TEST_IMAGE"
    }
    ofctl_plane_request() {
      case "$1 $2" in
        'GET /api/v1/system/extensions?limit=500')
          printf '{"data":{"extensions":[{"id":"sample-ext","status":"healthy","version":"0.2.0","lastSeenAt":"2026-01-01T00:01:00.000Z","identityKeyId":"cred-sample"}],"hasMore":true,"nextCursor":"plane-only"}}'
          ;;
        'GET /api/v1/system/extensions?limit=500&cursor=plane-only')
          printf '{"data":{"extensions":[{"id":"plane-only","status":"degraded","version":"1.0.0","lastSeenAt":"2026-01-01T00:02:00.000Z","identityKeyId":"cred-plane"}],"hasMore":false,"nextCursor":null}}'
          ;;
        *) return 1 ;;
      esac
    }
    OFCTL_TEST_IMAGE=$image_a
    ofctl_cmd_ext list --json --config-root "$root/config" --env-file "$root/config/.env"
  )
  if [[ $list_json != *'"id":"sample-ext"'* || $list_json != *'"state":"healthy"'* ||
    $list_json != *'"identityKeyId":"cred-sample"'* ||
    $list_json != *'"installedVersion":"0.2.0"'* ||
    $list_json != *'"id":"local-only"'* ||
    $list_json != *'"state":"installed_unregistered"'* ||
    $list_json != *'"id":"plane-only"'* ||
    $list_json != *'"state":"registered_uninstalled"'* ]]; then
    test_fail "ext list --json did not merge install and registration state: $list_json"
    return 1
  fi
  if [[ $list_json == *credential_secret* || $list_json == *registry-password-secret* ]]; then
    test_fail "ext list --json leaked install secret material: $list_json"
    return 1
  fi
  local list_text
  list_text=$(
    ofctl_updater_require_container_or_die() { OFCTL_UPDATER_CONTAINER=ctr-updater; }
    compose_container_for_service() { [[ $1 == plane ]] && printf 'ctr-plane'; }
    ofctl_updater_request() {
      printf '{"data":{"extensions":[{"id":"local-only","image":"%s","version":null,"scopes":[]}]}}' "$OFCTL_TEST_IMAGE"
    }
    ofctl_plane_request() {
      printf '{"data":{"extensions":[{"id":"plane-only","status":"offline","version":"1.0.0","lastSeenAt":null,"identityKeyId":null}],"hasMore":false,"nextCursor":null}}'
    }
    OFCTL_TEST_IMAGE=$image_a
    ofctl_cmd_ext list --config-root "$root/config" --env-file "$root/config/.env"
  )
  if [[ $list_text != *$'local-only\tinstalled_unregistered\tnot registered\t\t\t'$image_a* ||
    $list_text != *$'plane-only\tregistered_uninstalled\toffline\t\t\t\t'* ]]; then
    test_fail "ext list text output did not show install and registration state side by side: $list_text"
    return 1
  fi

  : >"$counter"
  out=$(
    installer_updater_exclusion_check() { return 0; }
    ofctl_updater_require_container_or_die() { OFCTL_UPDATER_CONTAINER=ctr-updater; }
    ofctl_updater_request() {
      case "$1 $2" in
        'POST /v1/extensions/upgrade')
          printf '%s' "$3" >"$OFCTL_TEST_POST_BODY"
          printf '{"data":{"job":{"id":"ext-job-2","status":"QUEUED"}}}'
          ;;
        'GET /v1/jobs/ext-job-2')
          printf '{"data":{"job":{"id":"ext-job-2","status":"SUCCEEDED","step":"done"}}}\n'
          ;;
        *) return 1 ;;
      esac
    }
    OFCTL_TEST_POST_BODY=$post_body
    OFCTL_POLL_INTERVAL=0
    ofctl_cmd_ext upgrade sample-ext "$image_b" \
      --config-root "$root/config" --env-file "$root/config/.env"
  )
  [[ $out == *'extension upgrade sample-ext succeeded'* ]] || {
    test_fail "ext upgrade did not stream the job: $out"
    return 1
  }
  assert_eq "{\"id\":\"sample-ext\",\"image\":\"$image_b\"}" \
    "$(cat "$post_body" 2>/dev/null || printf '')" \
    'ext upgrade body drifted' || return 1
  rm -f -- "$root/config/.install.lock"

  out=$(
    installer_updater_exclusion_check() { return 0; }
    ofctl_updater_require_container_or_die() { OFCTL_UPDATER_CONTAINER=ctr-updater; }
    ofctl_updater_request() {
      case "$1 $2" in
        'POST /v1/extensions/remove')
          printf '%s' "$3" >"$OFCTL_TEST_POST_BODY"
          printf '{"data":{"job":{"id":"ext-job-3","status":"QUEUED"}}}'
          ;;
        'GET /v1/jobs/ext-job-3')
          printf '{"data":{"job":{"id":"ext-job-3","status":"SUCCEEDED","step":"done"}}}\n'
          ;;
        *) return 1 ;;
      esac
    }
    OFCTL_TEST_POST_BODY=$post_body
    OFCTL_POLL_INTERVAL=0
    ofctl_cmd_ext remove sample-ext --purge \
      --config-root "$root/config" --env-file "$root/config/.env"
  )
  [[ $out == *'extension remove sample-ext succeeded'* ]] || {
    test_fail "ext remove did not stream the job: $out"
    return 1
  }
  assert_eq '{"id":"sample-ext","purge":true}' \
    "$(cat "$post_body" 2>/dev/null || printf '')" \
    'ext remove body drifted' || return 1
  rm -f -- "$root/config/.install.lock"

  # Validation refuses malformed input before contacting the updater.
  local err="$TEST_TMP/ofctl-ext-invalid.err" rc=0
  (
    trap - EXIT
    ofctl_updater_request() { printf 'called\n' >"$TEST_TMP/ofctl-ext-invalid.called"; return 1; }
    ofctl_cmd_ext install sample-ext "$image_a" \
      --scope 'not a scope' \
      --config-root "$root/config" --env-file "$root/config/.env"
  ) >/dev/null 2>"$err" || rc=$?
  assert_eq 65 "$rc" 'invalid scope exits as invalid input' || return 1
  [[ ! -e "$TEST_TMP/ofctl-ext-invalid.called" ]] || {
    test_fail 'a malformed ext install reached the updater'
    return 1
  }
  grep -Fq 'invalid extension scope' "$err" || {
    test_fail "invalid scope error missing: $(cat "$err")"
    return 1
  }
  rm -f -- "$root/config/.install.lock"

  # A failed extension job exits non-zero with E_EXTENSION_FAILED.
  local failure_err="$TEST_TMP/ofctl-ext-failure.err" failure_rc=0
  (
    trap - EXIT
    installer_updater_exclusion_check() { return 0; }
    ofctl_updater_require_container_or_die() { OFCTL_UPDATER_CONTAINER=ctr-updater; }
    ofctl_updater_request() {
      case "$1 $2" in
        'POST /v1/extensions/install')
          printf '{"data":{"job":{"id":"ext-job-fail","status":"QUEUED"}}}'
          ;;
        'GET /v1/jobs/ext-job-fail')
          printf '{"data":{"job":{"id":"ext-job-fail","status":"FAILED","step":"register","error":"did not register"}}}\n'
          ;;
        *) return 1 ;;
      esac
    }
    OFCTL_POLL_INTERVAL=0
    ofctl_cmd_ext install sample-ext "$image_a" --scope kv:read \
      --config-root "$root/config" --env-file "$root/config/.env"
  ) >/dev/null 2>"$failure_err" || failure_rc=$?
  assert_eq 69 "$failure_rc" 'a failed extension job exits unavailable' || return 1
  grep -Fq 'E_EXTENSION_FAILED' "$failure_err" || {
    test_fail "failed extension job did not report E_EXTENSION_FAILED: $(cat "$failure_err")"
    return 1
  }
  rm -f -- "$root/config/.install.lock"
}

test_ofctl_json_field_parsing() {
  test_begin 'ofctl reads updater JSON without greedy nested-key matches'
  local out
  out=$(
    body='{"data":{"job":{"status":"RUNNING","step":"preflight"}},"decoy":{"status":"FAILED"},"id":"abc"}'
    ofctl_json_string_field "$body" status || printf '<absent>'
    printf '|'
    ofctl_json_string_field "$body" step || printf '<absent>'
    printf '|'
    ofctl_json_string_field "$body" id || printf '<absent>'
  )
  assert_eq 'RUNNING|preflight|abc' "$out" 'a decoy nested key won over the response envelope'

  if ofctl_json_string_field 'this is not json' status; then
    test_fail 'unparseable JSON was treated as a readable field'
    return 1
  fi
  if ofctl_json_string_field '{"data":{"job":{"status":"RUNNING"}}}' missing; then
    test_fail 'an absent field was reported as success'
    return 1
  fi
}

test_ofctl_config_get_and_set() {
  test_begin 'ofctl config reads and writes only non-secret day-2 configuration'
  local root
  root=$(test_ofctl_fixture_installation ofctl-config)
  printf 'OPENFLARE_BASE_DOMAIN=old.example.com\n' >>"$root/config/.env"
  local out

  out=$(
    ofctl_cmd_config get OPENFLARE_BASE_DOMAIN \
      --config-root "$root/config" --env-file "$root/config/.env"
  )
  assert_eq 'old.example.com' "$out" 'config get reads the stored value' || return 1
  out=$(
    ofctl_cmd_config get OPENFLARE_VERSION \
      --config-root "$root/config" --env-file "$root/config/.env"
  )
  assert_eq 'v1.2.3' "$out" 'config get accepts the OPENFLARE_IMAGE_TAG alias' || return 1
  out=$(
    ofctl_cmd_config get CONSOLE_HOST --json \
      --config-root "$root/config" --env-file "$root/config/.env"
  )
  assert_eq '{"key":"OPENFLARE_CONSOLE_HOST","value":"console.example.com"}' "$out" \
    'config get --json output' || return 1

  expect_failure_with 'E_CONFIG_SECRET' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_config get POSTGRES_PASSWORD --config-root "$2/config" --env-file "$2/config/.env"
  ' _ "$INSTALLER_ROOT" "$root" || return 1
  expect_failure_with 'E_CONFIG_KEY' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_config get OPENFLARE_NOT_SETTABLE --config-root "$2/config" --env-file "$2/config/.env"
  ' _ "$INSTALLER_ROOT" "$root" || return 1
  expect_failure_with 'E_CONFIG_SECRET' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_config set POSTGRES_PASSWORD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --config-root "$2/config" --env-file "$2/config/.env"
  ' _ "$INSTALLER_ROOT" "$root" || return 1
  expect_failure_with 'E_CONFIG_VERSION' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_config set OPENFLARE_VERSION v9.9.9 --config-root "$2/config" --env-file "$2/config/.env"
  ' _ "$INSTALLER_ROOT" "$root" || return 1
  expect_failure_with 'E_CONFIG_IDENTITY' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_config set OPENFLARE_CONFIG_ROOT /srv/elsewhere --config-root "$2/config" --env-file "$2/config/.env"
  ' _ "$INSTALLER_ROOT" "$root" || return 1
  expect_failure_with 'E_CONFIG_KEY' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_config set OPENFLARE_NOT_SETTABLE value --config-root "$2/config" --env-file "$2/config/.env"
  ' _ "$INSTALLER_ROOT" "$root" || return 1
  expect_failure_with 'must be proxied or dns-only' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_config set OPENFLARE_CLOUDFLARE_EDGE_MODE mixed --config-root "$2/config" --env-file "$2/config/.env"
  ' _ "$INSTALLER_ROOT" "$root" || return 1

  local captured="$root/config-set-probe"
  out=$(
    CAPTURE=$captured
    installer_run_install() {
      printf '%s|%s|%s' "$*" "$OPENFLARE_BASE_DOMAIN" "${INSTALLER_DRY_RUN:-0}" >"$CAPTURE"
    }
    ofctl_cmd_config set OPENFLARE_BASE_DOMAIN new.example.com \
      --config-root "$root/config" --env-file "$root/config/.env"
  )
  assert_eq '--reconfigure|new.example.com|0' "$(cat "$captured")" \
    'config set reaches the installer reconfigure path with the new value' || return 1

  out=$(
    CAPTURE=$captured
    installer_run_install() {
      printf '%s|%s' "$*" "$OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS" >"$CAPTURE"
    }
    ofctl_cmd_config set OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS 43200000 \
      --config-root "$root/config" --env-file "$root/config/.env"
  )
  assert_eq '--reconfigure|43200000' "$(cat "$captured")" \
    'config set accepts the backup archive timeout key' || return 1

  out=$(
    CAPTURE=$captured
    installer_run_install() {
      printf '%s|%s' "$*" "$OPENFLARE_BACKUP_JOB_TIMEOUT_MS" >"$CAPTURE"
    }
    ofctl_cmd_config set OPENFLARE_BACKUP_JOB_TIMEOUT_MS 7200000 \
      --config-root "$root/config" --env-file "$root/config/.env"
  )
  assert_eq '--reconfigure|7200000' "$(cat "$captured")" \
    'config set accepts the backup job timeout key' || return 1

  if grep -q 'new.example.com' "$root/config/.env"; then
    test_fail 'config set bypassed the reconfigure path and wrote the env file itself'
    return 1
  fi

  out=$(
    CAPTURE=$captured
    installer_run_install() {
      printf '%s|%s|%s' "$*" "$OPENFLARE_BASE_DOMAIN" "${INSTALLER_DRY_RUN:-0}" >"$CAPTURE"
    }
    ofctl_cmd_config set OPENFLARE_BASE_DOMAIN dry.example.com --dry-run \
      --config-root "$root/config" --env-file "$root/config/.env"
  )
  assert_eq '--reconfigure|dry.example.com|1' "$(cat "$captured")" \
    'config set --dry-run still reaches the installer reconfigure validation' || return 1
}

test_ofctl_backup_delegates_to_plane() {
  test_begin 'ofctl backup enqueues the existing job and verifies the copied artifact'
  local root
  root=$(test_ofctl_fixture_installation ofctl-backup)
  local artifact='openflare-backup-2026-01-01T00-00-00-000Z-manual-aaaaaaaaaaaaaaaaaaaaaaaaaa.tar.gz'
  local source="$root/artifact-src"
  printf 'artifact-bytes\n' >"$source"
  local sha
  sha=$(sha256_hex "$source")
  # Regression coverage for the predictable, permissively-modeled backup
  # temp file: a permissive source artifact and umask (below), plus symlinks
  # pre-planted at the old predictable temp paths in a shared output
  # directory. The copy must neither expose the artifact bytes through a
  # world-readable temp file nor follow those symlinks.
  chmod 644 "$source"
  mkdir -p "$root/backups"
  printf 'victim\n' >"$root/victim"
  ln -s "$root/victim" "$root/backups/.$artifact.part.$$"
  ln -s "$root/victim" "$root/backups/$artifact.sha256.part.$$"
  local out
  out=$(
    umask 022
    ROOT=$root ARTIFACT="$artifact" SHA=$sha
    ofctl_begin_mutation() { return 0; }
    compose_container_for_service() { printf 'ctr-plane'; }
    ofctl_plane_request() {
      case "$1 $2" in
        'POST /api/v1/backups')
          printf '{"data":{"id":"job1","status":"pending"}}'
          ;;
        'GET /api/v1/backups/job1')
          printf '{"data":{"backup":{"id":"job1","status":"done","artifactFile":"%s","artifactSha256":"%s"}}}' \
            "$ARTIFACT" "$SHA"
          ;;
        *) return 1 ;;
      esac
    }
    installer_controlled_docker() {
      if [[ $1 == exec && $3 == cat ]]; then
        local found
        found=$(find "$ROOT/backups" -type f 2>/dev/null | head -n 1)
        if [[ -n $found ]]; then
          printf '%s %s' "$(file_mode "$found")" "$(file_mode "$(dirname "$found")")" \
            >"$ROOT/copy-tmp-mode"
        fi
        cat "$ROOT/artifact-src"
        return 0
      fi
      return 0
    }
    OFCTL_POLL_INTERVAL=0
    ofctl_cmd_backup --output "$ROOT/backups" \
      --config-root "$ROOT/config" --env-file "$ROOT/config/.env"
  )
  if [[ $out != *"backup job1 complete: $root/backups/$artifact"* ]]; then
    test_fail "backup did not report the verified artifact: $out"
    return 1
  fi
  [[ -f "$root/backups/$artifact" ]] || {
    test_fail 'backup did not copy the artifact'
    return 1
  }
  [[ "$(sha256_hex "$root/backups/$artifact")" == "$sha" ]] || {
    test_fail 'copied artifact bytes changed'
    return 1
  }
  assert_eq "$sha  $artifact" "$(cat "$root/backups/$artifact.sha256")" \
    'backup writes a sidecar from the verified local bytes' || return 1
  assert_eq '600 700' "$(cat "$root/copy-tmp-mode")" \
    'backup temp file is mode 0600 in a mode 0700 staging directory during the copy' || return 1
  assert_eq '600' "$(file_mode "$root/backups/$artifact")" \
    'copied backup artifact is mode 0600 when published' || return 1
  assert_eq '600' "$(file_mode "$root/backups/$artifact.sha256")" \
    'backup sidecar is mode 0600 when published' || return 1
  assert_eq 'victim' "$(cat "$root/victim")" \
    'pre-planted predictable temp symlink target is not overwritten' || return 1
  [[ -L "$root/backups/.$artifact.part.$$" && -L "$root/backups/$artifact.sha256.part.$$" ]] || {
    test_fail 'pre-planted predictable temp symlinks were replaced'
    return 1
  }
  if compgen -G "$root/backups/.openflare-backup.*" >/dev/null; then
    test_fail 'backup staging directory was left behind after a successful copy'
    return 1
  fi

  expect_failure_with 'E_BACKUP_FAILED' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_begin_mutation() { return 0; }
    compose_container_for_service() { printf "ctr-plane"; }
    ofctl_plane_request() {
      case "$1 $2" in
        "POST /api/v1/backups") printf "{\"data\":{\"id\":\"job3\",\"status\":\"pending\"}}" ;;
        "GET /api/v1/backups/job3") printf "{\"data\":{\"backup\":{\"id\":\"job3\",\"status\":\"failed\",\"error\":\"fixture failure\"}}}" ;;
        *) return 1 ;;
      esac
    }
    OFCTL_POLL_INTERVAL=0
    ofctl_cmd_backup --output "$2/backups-failed" --config-root "$2/config" --env-file "$2/config/.env"
  ' _ "$INSTALLER_ROOT" "$root" || return 1

  # The copy is verified against the job's digest and a mismatch is fatal.
  expect_failure_with 'E_BACKUP_VERIFY' bash -c '
    INSTALLER_ROOT=$1
    ROOT=$2 ARTIFACT=$3
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    printf "different-bytes\n" >"$ROOT/wrong-src"
    ofctl_begin_mutation() { return 0; }
    compose_container_for_service() { printf "ctr-plane"; }
    ofctl_plane_request() {
      case "$1 $2" in
        "POST /api/v1/backups") printf "{\"data\":{\"id\":\"job4\",\"status\":\"pending\"}}" ;;
        "GET /api/v1/backups/job4") printf "{\"data\":{\"backup\":{\"id\":\"job4\",\"status\":\"done\",\"artifactFile\":\"%s\",\"artifactSha256\":\"%s\"}}}" "$ARTIFACT" "$(printf "%064d" 0)" ;;
        *) return 1 ;;
      esac
    }
    installer_controlled_docker() {
      if [[ $1 == exec && $3 == cat ]]; then cat "$ROOT/wrong-src"; return 0; fi
      return 0
    }
    OFCTL_POLL_INTERVAL=0
    ofctl_cmd_backup --output "$ROOT/backups-wrong" --config-root "$ROOT/config" --env-file "$ROOT/config/.env"
  ' _ "$INSTALLER_ROOT" "$root" "$artifact" || return 1
  [[ ! -e "$root/backups-wrong/$artifact" ]] || {
    test_fail 'digest-mismatch backup published an artifact'
    return 1
  }
  if compgen -G "$root/backups-wrong/.openflare-backup.*" >/dev/null; then
    test_fail 'backup staging directory was left behind after a digest mismatch'
    return 1
  fi

  # --dry-run never talks to the plane.
  out=$(
    ROOT=$root
    ofctl_begin_mutation() { return 0; }
    ofctl_plane_request() { printf 'PLANE_WAS_CALLED'; return 1; }
    ofctl_cmd_backup --dry-run --output "$ROOT/backups-dry" \
      --config-root "$ROOT/config" --env-file "$ROOT/config/.env" 2>&1
  )
  if [[ $out == *PLANE_WAS_CALLED* || $out != *'would enqueue one manual backup job'* ]]; then
    test_fail "backup --dry-run did not stay read-only: $out"
    return 1
  fi
}

test_ofctl_ext_config_set_streams_file() {
  test_begin 'ofctl ext config set streams exact file bytes into the plane container'
  local root
  root=$(test_ofctl_fixture_installation ofctl-ext-config)
  local source="$root/ext-config.bin"
  # NUL, non-UTF8 and newline bytes must survive exactly: shell variables never
  # carry the upload body.
  printf 'a\0b\377c\n' >"$source"
  local out
  out=$(
    ROOT=$root
    ofctl_begin_mutation() { return 0; }
    compose_container_for_service() { printf 'ctr-plane'; }
    installer_controlled_docker() {
      if [[ $1 == exec && $2 == -i && $3 == ctr-plane && $4 == node && $5 == -e ]]; then
        printf '%s|%s|%s\n' "$7" "$8" "$9" >"$ROOT/docker-args"
        cat >"$ROOT/stdin-capture"
        printf '{"extensionId":"ext-one","key":"cfg","revision":"3","contentType":"application/x-test","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","bytes":"6"}\n'
        return 0
      fi
      return 1
    }
    ofctl_cmd_ext config set ext-one cfg --file "$ROOT/ext-config.bin" \
      --content-type application/x-test --config-root "$ROOT/config" --env-file "$ROOT/config/.env"
  )
  assert_eq 'extension config ext-one/cfg stored at revision 3 (6 bytes, sha256 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)' "$out" \
    'ext config set reports the stored revision and size' || return 1
  assert_eq 'ext-one|cfg|application/x-test' "$(cat "$root/docker-args")" \
    'ext config set passes id, key and content type to the plane helper' || return 1
  cmp -s "$source" "$root/stdin-capture" || {
    test_fail 'ext config set changed the binary upload bytes'
    return 1
  }

  local big="$root/too-large.bin"
  dd if=/dev/zero of="$big" bs=65537 count=1 >/dev/null 2>&1
  expect_failure_with '64 KiB' ofctl_cmd_ext config set ext-one cfg --file "$big" || return 1
}

write_restore_fixture_archive() {
  local dir=$1
  mkdir -p "$dir/payload/state" "$dir/payload/bundles" "$dir/payload/assets"
  cat >"$dir/payload/manifest.json" <<'EOF'
{
  "format": 1,
  "jobId": "aaaaaaaaaaaaaaaaaaaaaaaaaa",
  "kind": "manual",
  "startedAt": "2026-01-01T00:00:00.000Z",
  "database": "of_plane",
  "entries": ["plane.pgdump", "bundles", "assets", "state"]
}
EOF
  printf 'PGDMP fixture custom-format dump\n' >"$dir/payload/plane.pgdump"
  cat >"$dir/payload/state/.env" <<'EOF'
OPENFLARE_IMAGE_TAG=v1.2.3
OPENFLARE_CONFIG_ROOT=/var/lib/openflare
OPENFLARE_ENV_FILE=/var/lib/openflare/.env
POSTGRES_PASSWORD=0123456789abcdef0123456789abcdef
PLANE_SECRETS_KEY=0123456789abcdef0123456789abcdef
PLANE_SIGNING_SECRET=0123456789abcdef0123456789abcdef
EOF
  COPYFILE_DISABLE=1 tar -czf "$dir/backup.tar.gz" -C "$dir/payload" .
  local sha
  sha=$(sha256_hex "$dir/backup.tar.gz")
  printf '%s  backup.tar.gz\n' "$sha" >"$dir/backup.tar.gz.sha256"
  printf '%s' "$sha"
}

test_ofctl_restore_prepare_and_confirm() {
  test_begin 'ofctl restore validates into staging and applies only an unchanged plan'
  # Earlier tests leave OPENFLARE_ENV_FILE exported in this shell; restore
  # refuses an env-file override, so shadow it for this test and its children.
  local OPENFLARE_ENV_FILE=''
  local root="$TEST_TMP/ofctl-restore"
  mkdir -p "$root"
  local sha plan="$root/plan.json"
  sha=$(write_restore_fixture_archive "$root")
  # The fixture's adjacent sidecar matches the archive bytes, but prepare
  # must refuse it as a trust gate by default: the sidecar can be replaced
  # together with a substituted archive in the same storage.
  expect_failure_with 'corruption detection only, not restore authorization' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_restore --prepare "$2/backup.tar.gz" --plan-out "$2/plan.json" --config-root "$2/newconfig"
  ' _ "$INSTALLER_ROOT" "$root" || return 1
  [[ ! -e $plan ]] || {
    test_fail 'sidecar-only prepare wrote a plan'
    return 1
  }
  local out
  out=$(
    exec 2>&1
    ofctl_cmd_restore --prepare "$root/backup.tar.gz" --sha256 "$sha" --plan-out "$plan" \
      --config-root "$root/newconfig"
  )
  [[ -f $plan ]] || {
    test_fail 'prepare did not write a restore plan'
    return 1
  }
  if [[ $out != *'nothing on the host was changed'* ]]; then
    test_fail "prepare did not announce its read-only result: $out"
    return 1
  fi
  if [[ -e "$root/newconfig" ]]; then
    test_fail 'prepare created the restore target config root'
    return 1
  fi
  grep -Fq "\"archiveSha256\": \"$sha\"" "$plan" || {
    test_fail 'plan does not record the verified archive digest'
    return 1
  }
  grep -Fq '"checksumSource": "sha256-flag"' "$plan" || {
    test_fail 'plan does not record the independently supplied checksum source'
    return 1
  }

  # Explicit sidecar trust is bounded to verify-only inspection in restore.sh;
  # it can never prepare a root restore.
  local sidecar_plan="$root/plan-sidecar.json"
  expect_failure_with '--trust-adjacent-sidecar is limited to restore.sh --verify-only' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_restore --prepare "$2/backup.tar.gz" --trust-adjacent-sidecar --plan-out "$2/plan-sidecar.json" --config-root "$2/newconfig"
  ' _ "$INSTALLER_ROOT" "$root" || return 1
  [[ ! -e $sidecar_plan ]] || {
    test_fail 'sidecar-trusted prepare wrote a plan'
    return 1
  }

  local fake="$root/fake-restore.sh" applied="$root/applied"
  cat >"$fake" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >"$FAKE_RESTORE_OUT"
EOF
  chmod 755 "$fake"
  (
    export FAKE_RESTORE_OUT=$applied
    OPENFLARE_RESTORE_SCRIPT=$fake
    ofctl_cmd_restore --confirm --plan "$plan" --config-root "$root/newconfig"
  ) || {
    test_fail 'restore --confirm did not apply the prepared plan'
    return 1
  }
  assert_eq "$root/backup.tar.gz --sha256 $sha" "$(cat "$applied")" \
    'confirm passes the archive and its prepared digest to restore.sh' || return 1

  expect_failure_with 'already exists' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_restore --prepare "$2/backup.tar.gz" --sha256 "$3" --plan-out "$2/plan.json" --config-root "$2/newconfig"
  ' _ "$INSTALLER_ROOT" "$root" "$sha" || return 1

  # The plan is bound to the exact archive bytes.
  printf 'x' >>"$root/backup.tar.gz"
  expect_failure_with 'E_RESTORE_CHECKSUM' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_restore --confirm --plan "$2/plan.json" --config-root "$2/newconfig"
  ' _ "$INSTALLER_ROOT" "$root" || return 1

  # An archive-adjacent checksum is not restore authorization; prepare never writes.
  local unsafedir="$root/unverified"
  mkdir -p "$unsafedir/payload/state"
  printf '{"format":1}\n' >"$unsafedir/payload/manifest.json"
  printf 'PGDMP fixture\n' >"$unsafedir/payload/plane.pgdump"
  cat >"$unsafedir/payload/state/.env" <<'EOF'
OPENFLARE_IMAGE_TAG=v1.2.3
OPENFLARE_CONFIG_ROOT=/var/lib/openflare
OPENFLARE_ENV_FILE=/var/lib/openflare/.env
POSTGRES_PASSWORD=0123456789abcdef0123456789abcdef
PLANE_SECRETS_KEY=0123456789abcdef0123456789abcdef
PLANE_SIGNING_SECRET=0123456789abcdef0123456789abcdef
EOF
  COPYFILE_DISABLE=1 tar -czf "$unsafedir/backup.tar.gz" -C "$unsafedir/payload" .
  printf '%s  backup.tar.gz\n' "$(sha256_hex "$unsafedir/backup.tar.gz")" >"$unsafedir/backup.tar.gz.sha256"
  expect_failure_with 'corruption detection only' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_restore --prepare "$2/backup.tar.gz" --plan-out "$2/plan.json" --config-root "$2/newconfig"
  ' _ "$INSTALLER_ROOT" "$unsafedir" || return 1
  expect_failure_with '--skip-verify cannot prepare a root restore' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_restore --prepare "$2/backup.tar.gz" --skip-verify --plan-out "$2/plan.json" --config-root "$2/newconfig"
  ' _ "$INSTALLER_ROOT" "$unsafedir" || return 1

  # Payload shape is validated, not just the checksum.
  local badmagic="$root/badmagic"
  mkdir -p "$badmagic/payload/state"
  printf '{"format":1}\n' >"$badmagic/payload/manifest.json"
  printf 'NOTPG\n' >"$badmagic/payload/plane.pgdump"
  cp "$unsafedir/payload/state/.env" "$badmagic/payload/state/.env"
  COPYFILE_DISABLE=1 tar -czf "$badmagic/backup.tar.gz" -C "$badmagic/payload" .
  printf '%s  backup.tar.gz\n' "$(sha256_hex "$badmagic/backup.tar.gz")" >"$badmagic/backup.tar.gz.sha256"
  expect_failure_with 'not a PostgreSQL custom-format dump' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_restore --prepare "$2/backup.tar.gz" --sha256 "$3" --plan-out "$2/plan.json" --config-root "$2/newconfig"
  ' _ "$INSTALLER_ROOT" "$badmagic" "$(sha256_hex "$badmagic/backup.tar.gz")" || return 1

  # ofctl uses the same non-extracting member boundary: archive links never
  # reach the staging filesystem even when their digest is correct.
  local linked="$root/linkmember"
  mkdir -p "$linked/payload/state"
  cp "$unsafedir/payload/manifest.json" "$linked/payload/manifest.json"
  cp "$unsafedir/payload/plane.pgdump" "$linked/payload/plane.pgdump"
  cp "$unsafedir/payload/state/.env" "$linked/payload/state/.env"
  ln -s /etc/passwd "$linked/payload/state/escape"
  COPYFILE_DISABLE=1 tar -czf "$linked/backup.tar.gz" -C "$linked/payload" .
  expect_failure_with 'not a regular file or directory' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_restore --prepare "$2/backup.tar.gz" --sha256 "$3" --plan-out "$2/plan.json" --config-root "$2/newconfig"
  ' _ "$INSTALLER_ROOT" "$linked" "$(sha256_hex "$linked/backup.tar.gz")" || return 1
  [[ ! -e $linked/plan.json ]] || { test_fail 'link-member archive wrote a restore plan'; return 1; }

  local bounded="$root/restore-bounds"
  mkdir -p "$bounded"
  local bounded_sha
  bounded_sha=$(write_restore_fixture_archive "$bounded")
  expect_failure_with 'more than 3 members' \
    env OPENFLARE_RESTORE_MAX_MEMBERS=3 bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_restore --prepare "$2/backup.tar.gz" --sha256 "$3" --plan-out "$2/plan-members.json" --config-root "$2/newconfig"
  ' _ "$INSTALLER_ROOT" "$bounded" "$bounded_sha" || return 1
  [[ ! -e $bounded/plan-members.json ]] || {
    test_fail 'member-count-bound archive wrote a restore plan'
    return 1
  }

  expect_failure_with 'per-member limit' \
    env OPENFLARE_RESTORE_MAX_MEMBER_BYTES=64 bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_restore --prepare "$2/backup.tar.gz" --sha256 "$3" --plan-out "$2/plan-member-size.json" --config-root "$2/newconfig"
  ' _ "$INSTALLER_ROOT" "$bounded" "$bounded_sha" || return 1
  [[ ! -e $bounded/plan-member-size.json ]] || {
    test_fail 'member-size-bound archive wrote a restore plan'
    return 1
  }

  expect_failure_with 'restore limit' \
    env OPENFLARE_RESTORE_MAX_TOTAL_BYTES=120 bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_restore --prepare "$2/backup.tar.gz" --sha256 "$3" --plan-out "$2/plan-size.json" --config-root "$2/newconfig"
  ' _ "$INSTALLER_ROOT" "$bounded" "$bounded_sha" || return 1
  [[ ! -e $bounded/plan-size.json ]] || {
    test_fail 'expansion-bound archive wrote a restore plan'
    return 1
  }

  expect_failure_with 'extraction must leave at least 999999999999999999 bytes free' \
    env OPENFLARE_RESTORE_MIN_FREE_BYTES=999999999999999999 bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_restore --prepare "$2/backup.tar.gz" --sha256 "$3" --plan-out "$2/plan-quota.json" --config-root "$2/newconfig"
  ' _ "$INSTALLER_ROOT" "$bounded" "$bounded_sha" || return 1
  [[ ! -e $bounded/plan-quota.json ]] || {
    test_fail 'filesystem-quota-bound archive wrote a restore plan'
    return 1
  }

  # A non-empty target is refused before anything is staged or applied.
  mkdir -p "$root/full"
  printf 'occupied\n' >"$root/full/existing"
  expect_failure_with 'E_RESTORE_TARGET_NOT_EMPTY' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_restore --prepare "$2/backup.tar.gz" --sha256 "$4" --plan-out "$2/full-plan.json" --config-root "$3"
  ' _ "$INSTALLER_ROOT" "$root" "$root/full" "$sha" || return 1

  # An age header without an identity is refused before decrypting.
  local aged="$root/aged"
  mkdir -p "$aged"
  printf 'age-encryption.org/v1\nnot-a-real-age-file\n' >"$aged/backup.tar.gz.age"
  printf '%s  x\n' "$(sha256_hex "$aged/backup.tar.gz.age")" >"$aged/backup.tar.gz.age.sha256"
  expect_failure_with 'E_RESTORE_DECRYPT' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_cmd_restore --prepare "$2/backup.tar.gz.age" --sha256 "$3" --plan-out "$2/plan.json" --config-root "$2/newconfig"
  ' _ "$INSTALLER_ROOT" "$aged" "$(sha256_hex "$aged/backup.tar.gz.age")" || return 1
}

test_ofctl_restore_script_trust_boundary() {
  test_begin 'ofctl restore never selects a restore script from the current directory'
  # Earlier tests leave OPENFLARE_ENV_FILE exported in this shell; restore
  # refuses an env-file override, so shadow it for this test and its children.
  local OPENFLARE_ENV_FILE=''
  local root="$TEST_TMP/ofctl-restore-script-trust"
  mkdir -p "$root"
  local sha plan="$root/plan.json"
  sha=$(write_restore_fixture_archive "$root")
  ofctl_cmd_restore --prepare "$root/backup.tar.gz" --sha256 "$sha" \
    --plan-out "$plan" --config-root "$root/newconfig" >/dev/null 2>&1 || {
    test_fail 'failed to prepare the restore fixture plan'
    return 1
  }

  local planted="$root/planted-cwd"
  local install_dir="$root/release-checkout"
  local planted_marker="$root/planted-ran"
  local trusted_marker="$root/trusted-ran"
  mkdir -p "$planted/scripts" "$install_dir/scripts"
  cat >"$planted/scripts/restore.sh" <<'EOF'
#!/usr/bin/env bash
printf 'planted\n' >"$PLANTED_RESTORE_MARK"
EOF
  chmod 755 "$planted/scripts/restore.sh"

  # A fresh recovery host has no release checkout yet. The operator's working
  # directory must not become a root code-execution search path.
  expect_failure_with 'E_RESTORE_SCRIPT' bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    unset OPENFLARE_ENV_FILE OPENFLARE_RESTORE_SCRIPT
    export OPENFLARE_INSTALL_DIR=$4
    export PLANTED_RESTORE_MARK=$5
    cd "$3"
    ofctl_cmd_restore --confirm --plan "$2/plan.json" --config-root "$2/newconfig"
  ' _ "$INSTALLER_ROOT" "$root" "$planted" "$install_dir" "$planted_marker" || return 1
  [[ ! -e $planted_marker ]] || {
    test_fail 'restore executed a planted scripts/restore.sh from the working directory'
    return 1
  }

  # With a release checkout configured, that trusted copy wins even while the
  # working directory contains a planted script.
  cat >"$install_dir/scripts/restore.sh" <<'EOF'
#!/usr/bin/env bash
printf 'trusted\n' >"$TRUSTED_RESTORE_MARK"
EOF
  chmod 755 "$install_dir/scripts/restore.sh"
  (
    unset OPENFLARE_ENV_FILE OPENFLARE_RESTORE_SCRIPT
    export OPENFLARE_INSTALL_DIR=$install_dir
    export PLANTED_RESTORE_MARK=$planted_marker
    export TRUSTED_RESTORE_MARK=$trusted_marker
    cd "$planted"
    ofctl_cmd_restore --confirm --plan "$plan" --config-root "$root/newconfig"
  ) >/dev/null 2>&1 || {
    test_fail 'restore did not use the configured release checkout script'
    return 1
  }
  assert_eq 'trusted' "$(cat "$trusted_marker" 2>/dev/null)" \
    'restore applies through the configured release checkout' || return 1
  [[ ! -e $planted_marker ]] || {
    test_fail 'restore executed a planted scripts/restore.sh from the working directory'
    return 1
  }
}

test_ofctl_purge_guard_and_confirmation() {
  test_begin 'ofctl purge requires an explicit confirmation and refuses unsafe roots'
  local root
  root=$(test_ofctl_fixture_installation ofctl-purge openflare)

  local dangerous
  for dangerous in '' '/' '/etc' '/var' '/var/lib' '/srv/data' '/var/lib/openflare/../openflare'; do
    expect_failure_with 'E_CONFIG_PATH' bash -c '
      INSTALLER_ROOT=$1
      for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation hostbackup flow restorearchive cli; do
        . "$INSTALLER_ROOT/install/lib/$module.sh"
      done
      ofctl_assert_purge_root_safe_or_die "$2"
    ' _ "$INSTALLER_ROOT" "$dangerous" || return 1
  done

  bash -c '
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation hostbackup flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    ofctl_assert_purge_root_safe_or_die "$2"
  ' _ "$INSTALLER_ROOT" "$root/openflare" || {
    test_fail 'a dedicated OpenFlare config root was refused'
    return 1
  }

  # --yes answers ordinary prompts, never a purge, and a non-TTY run has no
  # typed confirmation either.
  expect_failure_with 'E_CONFIRMATION_REQUIRED' bash -c '
    exec </dev/null
    INSTALLER_ROOT=$1
    for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation hostbackup flow restorearchive cli; do
      . "$INSTALLER_ROOT/install/lib/$module.sh"
    done
    installer_updater_exclusion_check() { return 0; }
    installation_compose_run() { printf "COMPOSE_RAN\n"; }
    ofctl_cmd_uninstall --purge-data --yes --config-root "$2/openflare" --env-file "$2/openflare/.env"
  ' _ "$INSTALLER_ROOT" "$root" || return 1
  [[ -d $root/openflare ]] || {
    test_fail 'a refused purge removed the config root'
    return 1
  }

  # The explicit separate flag is the scripted path.
  local out
  out=$(
    installer_updater_exclusion_check() { return 0; }
    installation_compose_run() { printf 'COMPOSE_RAN\n'; }
    ofctl_cmd_uninstall --purge-data --confirm-purge \
      --config-root "$root/openflare" --env-file "$root/openflare/.env"
  ) || {
    test_fail '--purge-data --confirm-purge failed'
    return 1
  }
  if [[ $out != *'COMPOSE_RAN'* ]]; then
    test_fail "purge did not run compose down: $out"
    return 1
  fi
  [[ ! -e $root/openflare ]] || {
    test_fail 'confirmed purge left the config root in place'
    return 1
  }
}

test_ofctl_upgrade_enable_updater_holds_lock() {
  test_begin 'ofctl upgrade --enable-updater holds one lock across reconfigure and job'
  local root
  root=$(test_ofctl_fixture_installation ofctl-upgrade-enable)
  sed -e 's/^OPENFLARE_ENABLE_UPDATER=.*/OPENFLARE_ENABLE_UPDATER=0/' \
    -e 's/^COMPOSE_PROFILES=.*/COMPOSE_PROFILES=tls/' \
    "$root/config/.env" >"$root/config/.env.next"
  mv -f "$root/config/.env.next" "$root/config/.env"
  chmod 600 "$root/config/.env"

  local probe="$root/lock-probe" reconfigured="$root/reconfigure-probe"
  (
    installer_run_install() {
      installer_acquire_install_lock
      printf 'reconfigured\n' >"$reconfigured"
    }
    installer_updater_exclusion_check() { return 0; }
    ofctl_updater_require_container_or_die() { OFCTL_UPDATER_CONTAINER=ctr-updater; }
    ofctl_updater_start_job_or_die() {
      if [[ -n ${INSTALLER_LOCK_DIR:-} && -f $INSTALLER_LOCK_DIR ]]; then
        printf 'locked\n' >"$probe"
      else
        printf 'unlocked\n' >"$probe"
      fi
      printf 'job1'
    }
    ofctl_updater_stream_job_or_die() { printf 'streamed %s\n' "$1"; }
    ofctl_cmd_upgrade --enable-updater --to v1.2.4 \
      --config-root "$root/config" --env-file "$root/config/.env"
  ) || {
    test_fail 'upgrade --enable-updater failed'
    return 1
  }
  assert_eq 'reconfigured' "$(cat "$reconfigured" 2>/dev/null || printf '')" \
    'the reconfigure path did not run'
  assert_eq 'locked' "$(cat "$probe" 2>/dev/null || printf '')" \
    'the lock was not held when the upgrade job started'
}

test_ofctl_config_root_default_without_env() {
  test_begin 'ofctl entry points establish the shared config-root default when OPENFLARE_CONFIG_ROOT is unset'
  local root
  root=$(test_ofctl_fixture_installation ofctl-config-root-default)

  # ofctl_init establishes the exact shared default, whichever path
  # established it first. Establishment only assigns the variable: init
  # creates its scratch directory, never the default config root.
  local out
  out=$(
    unset OPENFLARE_CONFIG_ROOT OPENFLARE_ENV_FILE
    ofctl_init
    printf '%s' "$OPENFLARE_CONFIG_ROOT"
  ) || true
  assert_eq '/var/lib/openflare' "$out" 'ofctl_init did not establish the shared default config root' || return 1

  out=$(
    unset OPENFLARE_CONFIG_ROOT OPENFLARE_ENV_FILE
    installer_init_defaults
    printf '%s' "$OPENFLARE_CONFIG_ROOT"
  ) || true
  assert_eq '/var/lib/openflare' "$out" 'installer defaults do not share the config root default' || return 1

  # An explicit value always wins over the establishment.
  out=$(
    OPENFLARE_CONFIG_ROOT="$root/config"
    ofctl_init
    printf '%s' "$OPENFLARE_CONFIG_ROOT"
  ) || true
  assert_eq "$root/config" "$out" 'ofctl_init overrode an explicit config root' || return 1

  # The remaining cases point the shared default at the fixture, so the
  # unset-variable paths resolve the fixture installation exactly as an
  # installed host resolves /var/lib/openflare, without the test
  # touching the host default path.
  out=$(
    unset OPENFLARE_CONFIG_ROOT OPENFLARE_ENV_FILE
    OPENFLARE_DEFAULT_CONFIG_ROOT="$root/config"
    INSTALLER_DRY_RUN=1
    installer_acquire_install_lock
    printf '%s' "$OPENFLARE_CONFIG_ROOT"
  ) || true
  assert_eq "$root/config" "$out" 'install lock did not establish the config root default' || return 1
  [[ ! -e $root/config/.install.lock ]] || {
    test_fail 'dry-run lock check created a lock file'
    return 1
  }

  out=$(
    unset OPENFLARE_CONFIG_ROOT OPENFLARE_ENV_FILE
    OPENFLARE_DEFAULT_CONFIG_ROOT="$root/config"
    installation_load_or_die
    printf '%s' "$OPENFLARE_CONFIG_ROOT"
  ) || true
  assert_eq "$root/config" "$out" 'installation load did not establish the config root default' || return 1

  # The reported failure: `ofctl upgrade` with no environment config
  # root (and no --config-root) must reach the lock and beyond instead
  # of dying on the unbound variable.
  local upgrade_out
  upgrade_out=$(
    exec 2>&1
    unset OPENFLARE_CONFIG_ROOT OPENFLARE_ENV_FILE OPENFLARE_INSTALL_DIR
    OPENFLARE_DEFAULT_CONFIG_ROOT="$root/config"
    installer_updater_exclusion_check() { return 0; }
    ofctl_cmd_upgrade --dry-run --to v1.2.4
  ) || {
    test_fail "upgrade with OPENFLARE_CONFIG_ROOT unset failed: $upgrade_out"
    return 1
  }
  [[ $upgrade_out == *'dry-run: would start the updater job for v1.2.4'* ]] || {
    test_fail "upgrade with OPENFLARE_CONFIG_ROOT unset did not reach the updater dry-run: $upgrade_out"
    return 1
  }
  [[ $upgrade_out != *'unbound variable'* ]] || {
    test_fail "upgrade with OPENFLARE_CONFIG_ROOT unset died on an unbound variable: $upgrade_out"
    return 1
  }

  # uninstall takes the same lock through ofctl_begin_mutation.
  local uninstall_out
  uninstall_out=$(
    exec 2>&1
    unset OPENFLARE_CONFIG_ROOT OPENFLARE_ENV_FILE OPENFLARE_INSTALL_DIR
    OPENFLARE_DEFAULT_CONFIG_ROOT="$root/config"
    installer_updater_exclusion_check() { return 0; }
    ofctl_cmd_uninstall --dry-run
  ) || {
    test_fail "uninstall with OPENFLARE_CONFIG_ROOT unset failed: $uninstall_out"
    return 1
  }
  [[ $uninstall_out == *'down --remove-orphans'* ]] || {
    test_fail "uninstall with OPENFLARE_CONFIG_ROOT unset did not reach the compose down plan: $uninstall_out"
    return 1
  }
  [[ $uninstall_out != *'unbound variable'* ]] || {
    test_fail "uninstall with OPENFLARE_CONFIG_ROOT unset died on an unbound variable: $uninstall_out"
    return 1
  }
  [[ -f $root/config/.env ]] || {
    test_fail 'dry-run entry points with a defaulted config root removed the fixture env file'
    return 1
  }
  [[ ! -e $root/config/.install.lock ]] || {
    test_fail 'dry-run entry points created an install lock'
    return 1
  }
}

test_ofctl_bootstrap_installs_and_execs() {
  test_begin 'one-line bootstrap verifies sha256 and sigstore bundle, installs ofctl and runs install'
  local root="$TEST_TMP/ofctl-bootstrap"
  local tmpdir="$root/tmpdir"
  mkdir -p "$root/releases" "$root/bin" "$tmpdir"

  write_fake_ofctl_asset "$root/releases/v9.9.9"
  printf '%s  ofctl\n' "$(sha256_hex "$root/releases/v9.9.9/ofctl")" \
    >"$root/releases/v9.9.9/ofctl.sha256"

  # The sha256-only path remains reachable only through the explicit
  # unsigned-assets hatch; signature verification below is the default.
  local out
  out=$(
    TMPDIR="$tmpdir" \
      OPENFLARE_VERSION=v9.9.9 \
      OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1 \
      OPENFLARE_RELEASE_BASE_URL="file://$root/releases" \
      OPENFLARE_OFCTL_INSTALL_DIR="$root/bin" \
      sh "$INSTALLER_ROOT/install-bootstrap.sh" --base-domain example.com
  )
  if [[ $out != *'FAKE_OFCTL:v9.9.9:install --base-domain example.com'* ]]; then
    test_fail "bootstrap did not install and run ofctl install: $out"
    return 1
  fi
  [[ -x $root/bin/ofctl ]] || {
    test_fail 'bootstrap did not install an executable ofctl'
    return 1
  }
  local leftovers
  leftovers=$(find "$root/bin" -maxdepth 1 -name 'ofctl.new.*' -print)
  [[ -z $leftovers ]] || {
    test_fail "bootstrap left a staged install behind: $leftovers"
    return 1
  }
  [[ -z $(ls -A "$tmpdir") ]] || {
    test_fail 'bootstrap leaked its temporary directory'
    return 1
  }

  # A checksum file holding only the digest is accepted.
  write_fake_ofctl_asset "$root/releases/v9.9.8"
  printf '%s\n' "$(sha256_hex "$root/releases/v9.9.8/ofctl")" \
    >"$root/releases/v9.9.8/ofctl.sha256"
  out=$(
    TMPDIR="$tmpdir" \
      OPENFLARE_VERSION=v9.9.8 \
      OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1 \
      OPENFLARE_RELEASE_BASE_URL="file://$root/releases" \
      OPENFLARE_OFCTL_INSTALL_DIR="$root/bin" \
      sh "$INSTALLER_ROOT/install-bootstrap.sh"
  )
  [[ $out == *'FAKE_OFCTL:v9.9.8:install'* ]] || {
    test_fail "hash-only checksum file was rejected: $out"
    return 1
  }

  # Sigstore verification is the default: without the hatch a release with
  # no bundle fails closed before anything is installed or executed.
  write_fake_ofctl_asset "$root/releases/v9.9.5"
  printf '%s  ofctl\n' "$(sha256_hex "$root/releases/v9.9.5/ofctl")" \
    >"$root/releases/v9.9.5/ofctl.sha256"
  mkdir -p "$root/bin-unsigned"
  expect_failure_with 'unable to download the ofctl sigstore bundle' \
    env TMPDIR="$tmpdir" OPENFLARE_VERSION=v9.9.5 \
      OPENFLARE_RELEASE_BASE_URL="file://$root/releases" \
      OPENFLARE_OFCTL_INSTALL_DIR="$root/bin-unsigned" \
      sh "$INSTALLER_ROOT/install-bootstrap.sh" || return 1
  [[ ! -e $root/bin-unsigned/ofctl ]] || {
    test_fail 'bootstrap installed ofctl from an unsigned release'
    return 1
  }

  # A pin-verified cosign (staged binary, honestly hashed through the same
  # OPENFLARE_COSIGN_SHA256 override the installer supports) verifies the
  # bundle with the exact per-tag identity before execution.
  write_fake_ofctl_asset "$root/releases/v9.9.6"
  printf '%s  ofctl\n' "$(sha256_hex "$root/releases/v9.9.6/ofctl")" \
    >"$root/releases/v9.9.6/ofctl.sha256"
  printf '%s\n' '{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json"}' \
    >"$root/releases/v9.9.6/ofctl.sigstore.json"
  cat >"$root/fake-cosign" <<'EOF_FAKE_BOOTSTRAP_COSIGN'
#!/bin/sh
if [ "$1" = "version" ]; then
  echo "fixture cosign v0.0.0"
  exit 0
fi
printf '%s\n' "$*" >>"$FAKE_COSIGN_LOG"
[ "${FAKE_COSIGN_REJECT:-0}" != 1 ]
EOF_FAKE_BOOTSTRAP_COSIGN
  chmod 755 "$root/fake-cosign"
  local fake_cosign_sha
  fake_cosign_sha=$(sha256_hex "$root/fake-cosign")
  local cosign_log="$root/cosign.log"
  : >"$cosign_log"
  out=$(
    TMPDIR="$tmpdir" \
      FAKE_COSIGN_LOG="$cosign_log" \
      OPENFLARE_VERSION=v9.9.6 \
      OPENFLARE_COSIGN_BIN="$root/fake-cosign" \
      OPENFLARE_COSIGN_SHA256="$fake_cosign_sha" \
      OPENFLARE_RELEASE_BASE_URL="file://$root/releases" \
      OPENFLARE_OFCTL_INSTALL_DIR="$root/bin" \
      sh "$INSTALLER_ROOT/install-bootstrap.sh" 2>"$root/bootstrap.err"
  )
  [[ $out == *'FAKE_OFCTL:v9.9.6:install'* ]] || {
    test_fail "sigstore-verified bootstrap did not install and run ofctl: $out"
    return 1
  }
  grep -Fq 'verified ofctl sigstore bundle for v9.9.6' "$root/bootstrap.err" || {
    test_fail "bootstrap did not report sigstore verification: $(cat "$root/bootstrap.err")"
    return 1
  }
  grep -Fq -- '--certificate-identity https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main' "$cosign_log" || {
    test_fail "bootstrap did not require the exact release identity for the tag: $(cat "$cosign_log")"
    return 1
  }
  grep -Fq -- '--certificate-oidc-issuer https://token.actions.githubusercontent.com' "$cosign_log" || {
    test_fail "bootstrap did not require the GitHub Actions OIDC issuer: $(cat "$cosign_log")"
    return 1
  }
  grep -Fq -- '--bundle ' "$cosign_log" || {
    test_fail "bootstrap did not pass the sigstore bundle to cosign: $(cat "$cosign_log")"
    return 1
  }

  # The downloaded-verifier path (mirror URL) is pin-verified identically.
  rm -f "$root/bin/ofctl"
  out=$(
    TMPDIR="$tmpdir" \
      FAKE_COSIGN_LOG="$cosign_log" \
      OPENFLARE_VERSION=v9.9.6 \
      OPENFLARE_COSIGN_URL="file://$root/fake-cosign" \
      OPENFLARE_COSIGN_SHA256="$fake_cosign_sha" \
      OPENFLARE_RELEASE_BASE_URL="file://$root/releases" \
      OPENFLARE_OFCTL_INSTALL_DIR="$root/bin" \
      sh "$INSTALLER_ROOT/install-bootstrap.sh"
  )
  [[ $out == *'FAKE_OFCTL:v9.9.6:install'* ]] || {
    test_fail "mirror-downloaded pinned cosign path was rejected: $out"
    return 1
  }

  # A verifier whose bytes do not match the pin never executes, and a
  # rejected bundle leaves the install directory untouched.
  mkdir -p "$root/bin-reject"
  expect_failure_with 'cosign verifier sha256 mismatch' \
    env TMPDIR="$tmpdir" FAKE_COSIGN_LOG="$cosign_log" OPENFLARE_VERSION=v9.9.6 \
      OPENFLARE_COSIGN_BIN="$root/fake-cosign" \
      OPENFLARE_RELEASE_BASE_URL="file://$root/releases" \
      OPENFLARE_OFCTL_INSTALL_DIR="$root/bin-reject" \
      sh "$INSTALLER_ROOT/install-bootstrap.sh" || return 1
  expect_failure_with 'sigstore verification failed' \
    env TMPDIR="$tmpdir" FAKE_COSIGN_LOG="$cosign_log" FAKE_COSIGN_REJECT=1 \
      OPENFLARE_VERSION=v9.9.6 \
      OPENFLARE_COSIGN_BIN="$root/fake-cosign" \
      OPENFLARE_COSIGN_SHA256="$fake_cosign_sha" \
      OPENFLARE_RELEASE_BASE_URL="file://$root/releases" \
      OPENFLARE_OFCTL_INSTALL_DIR="$root/bin-reject" \
      sh "$INSTALLER_ROOT/install-bootstrap.sh" || return 1
  [[ ! -e $root/bin-reject/ofctl ]] || {
    test_fail 'bootstrap installed ofctl after a failed signature verification'
    return 1
  }

  # A checksum that names another file is refused instead of verified.
  write_fake_ofctl_asset "$root/releases/v9.9.7"
  printf '%s  not-ofctl\n' "$(sha256_hex "$root/releases/v9.9.7/ofctl")" \
    >"$root/releases/v9.9.7/ofctl.sha256"
  expect_failure_with 'not the ofctl asset' \
    env TMPDIR="$tmpdir" OPENFLARE_VERSION=v9.9.7 \
      OPENFLARE_RELEASE_BASE_URL="file://$root/releases" \
      OPENFLARE_OFCTL_INSTALL_DIR="$root/bin" \
      sh "$INSTALLER_ROOT/install-bootstrap.sh" || return 1

  # Malformed checksum files fail closed before any execution.
  printf 'deadbeef  ofctl\n' >"$root/releases/v9.9.7/ofctl.sha256"
  expect_failure_with '64-character sha256 digest' \
    env TMPDIR="$tmpdir" OPENFLARE_VERSION=v9.9.7 \
      OPENFLARE_RELEASE_BASE_URL="file://$root/releases" \
      OPENFLARE_OFCTL_INSTALL_DIR="$root/bin" \
      sh "$INSTALLER_ROOT/install-bootstrap.sh" || return 1
  printf '%s  ofctl\n%s  ofctl\n' \
    "$(sha256_hex "$root/releases/v9.9.7/ofctl")" \
    "$(sha256_hex "$root/releases/v9.9.7/ofctl")" \
    >"$root/releases/v9.9.7/ofctl.sha256"
  expect_failure_with 'more than one entry' \
    env TMPDIR="$tmpdir" OPENFLARE_VERSION=v9.9.7 \
      OPENFLARE_RELEASE_BASE_URL="file://$root/releases" \
      OPENFLARE_OFCTL_INSTALL_DIR="$root/bin" \
      sh "$INSTALLER_ROOT/install-bootstrap.sh" || return 1

  # A digest that does not match the downloaded bytes is fatal.
  printf 'not the asset\n' >"$root/other-asset"
  printf '%s  ofctl\n' "$(sha256_hex "$root/other-asset")" \
    >"$root/releases/v9.9.7/ofctl.sha256"
  expect_failure_with 'sha256 verification failed' \
    env TMPDIR="$tmpdir" OPENFLARE_VERSION=v9.9.7 \
      OPENFLARE_RELEASE_BASE_URL="file://$root/releases" \
      OPENFLARE_OFCTL_INSTALL_DIR="$root/bin" \
      sh "$INSTALLER_ROOT/install-bootstrap.sh" || return 1

  # Trust-root env invariants: a leaked non-canonical OPENFLARE_RELEASE_REPO
  # must not re-trust a fork signer, and the cosign override pairing /
  # mutual-exclusion rules mirror the installer's validation. All refusals
  # happen before anything is downloaded or installed.
  expect_failure_with 'refusing OPENFLARE_RELEASE_REPO=attacker/openflare-control' \
    env TMPDIR="$tmpdir" OPENFLARE_VERSION=v9.9.9 \
      OPENFLARE_RELEASE_REPO=attacker/openflare-control \
      OPENFLARE_RELEASE_BASE_URL="file://$root/releases" \
      OPENFLARE_OFCTL_INSTALL_DIR="$root/bin" \
      sh "$INSTALLER_ROOT/install-bootstrap.sh" || return 1
  expect_failure_with 'OPENFLARE_COSIGN_SHA256 only makes sense together' \
    env TMPDIR="$tmpdir" OPENFLARE_VERSION=v9.9.9 \
      OPENFLARE_COSIGN_SHA256=0000000000000000000000000000000000000000000000000000000000000000 \
      OPENFLARE_RELEASE_BASE_URL="file://$root/releases" \
      OPENFLARE_OFCTL_INSTALL_DIR="$root/bin" \
      sh "$INSTALLER_ROOT/install-bootstrap.sh" || return 1
  expect_failure_with 'OPENFLARE_COSIGN_URL and OPENFLARE_COSIGN_BIN are mutually exclusive' \
    env TMPDIR="$tmpdir" OPENFLARE_VERSION=v9.9.6 \
      OPENFLARE_COSIGN_BIN="$root/fake-cosign" \
      OPENFLARE_COSIGN_URL="file://$root/fake-cosign" \
      OPENFLARE_COSIGN_SHA256="$fake_cosign_sha" \
      OPENFLARE_RELEASE_BASE_URL="file://$root/releases" \
      OPENFLARE_OFCTL_INSTALL_DIR="$root/bin" \
      sh "$INSTALLER_ROOT/install-bootstrap.sh" || return 1

  # Explicit mirror mode is the only unlock for a non-canonical repo: the
  # sigstore identity then follows the mirror slug the operator named.
  : >"$cosign_log"
  out=$(
    TMPDIR="$tmpdir" \
      FAKE_COSIGN_LOG="$cosign_log" \
      OPENFLARE_VERSION=v9.9.6 \
      OPENFLARE_RELEASE_REPO=attacker/openflare-control \
      OPENFLARE_ALLOW_MIRROR_RELEASE_REPO=1 \
      OPENFLARE_COSIGN_BIN="$root/fake-cosign" \
      OPENFLARE_COSIGN_SHA256="$fake_cosign_sha" \
      OPENFLARE_RELEASE_BASE_URL="file://$root/releases" \
      OPENFLARE_OFCTL_INSTALL_DIR="$root/bin" \
      sh "$INSTALLER_ROOT/install-bootstrap.sh" 2>"$root/bootstrap-mirror.err"
  )
  [[ $out == *'FAKE_OFCTL:v9.9.6:install'* ]] || {
    test_fail "mirror-mode bootstrap did not install and run ofctl: $out ($(cat "$root/bootstrap-mirror.err"))"
    return 1
  }
  grep -Fq -- '--certificate-identity https://github.com/attacker/openflare-control/.github/workflows/release-images.yml@refs/heads/main' "$cosign_log" || {
    test_fail "mirror-mode bootstrap did not require the mirror identity: $(cat "$cosign_log")"
    return 1
  }

  # Base URL allow-list: plain http is only for an explicitly ported loopback
  # authority, and userinfo is always refused.
  expect_failure_with 'refusing an insecure release base URL' \
    env OPENFLARE_VERSION=v9.9.9 OPENFLARE_RELEASE_BASE_URL=http://example.com/releases \
      sh "$INSTALLER_ROOT/install-bootstrap.sh" || return 1
  expect_failure_with 'refusing an insecure release base URL' \
    env OPENFLARE_VERSION=v9.9.9 OPENFLARE_RELEASE_BASE_URL=http://127.0.0.1/releases \
      sh "$INSTALLER_ROOT/install-bootstrap.sh" || return 1
  expect_failure_with 'refusing an insecure release base URL' \
    env OPENFLARE_VERSION=v9.9.9 OPENFLARE_RELEASE_BASE_URL=http://127.0.0.1.evil:8080/releases \
      sh "$INSTALLER_ROOT/install-bootstrap.sh" || return 1
  expect_failure_with 'refusing a release base URL that embeds userinfo' \
    env OPENFLARE_VERSION=v9.9.9 OPENFLARE_RELEASE_BASE_URL=https://user@example.com/releases \
      sh "$INSTALLER_ROOT/install-bootstrap.sh"
}

# Every test case, in run order. CI splits this list across parallel jobs with
# INSTALLER_TEST_SHARD=<index>/<count> (1-based, round-robin); unset runs all.
INSTALLER_TESTS=(
  test_cli_precedence
  test_capped_download_streaming
  test_edge_https_probe_enforces_body_size_bound
  test_cli_token_refusal_never_echoes_value
  test_validation_and_normalization
  test_gitdeploy_input_validation
  test_env_rendering
  test_backup_age_recipients
  test_restore_never_sources_archive_env
  test_restore_verifies_archive_checksum
  test_atomic_writes
  test_stale_atomic_and_clone_temps_are_swept_under_lock
  test_redaction_strips_terminal_controls
  test_dotenv_secret_preservation
  test_release_generated_secrets_from_manifest
  test_release_generated_secret_overrides_builtin_length
  test_release_generated_secrets_fail_closed
  test_containers_inputs_env_and_compose
  test_builds_runtime_inputs_env_and_compose
  test_builds_bootstrap_inputs_and_validation
  test_builds_legacy_registry_port_migrates_on_reconfigure
  test_builds_secret_generation_and_preservation
  test_standalone_trust_preflight
  test_trust_tightening_preflight_leaves_env_untouched
  test_trust_switch_confirmation_and_noop_derivation
  test_containers_preflight_fails_closed
  test_standalone_containers_inputs_env_and_compose
  test_standalone_public_tcp_inputs_and_env
  test_tcp_ingress_ports_inputs_and_env
  test_fresh_install_defaults_apps_on
  test_defaulted_apps_skip_without_runsc
  test_runsc_registration_adds_required_flags
  test_host_change_backup_flag_changes
  test_host_change_backup_invocation_and_failure
  test_host_change_backup_skip_confirmation
  test_standalone_public_tcp_default_and_opt_out
  test_install_summary_reports_standalone_public_tcp
  test_containers_enable_on_existing_install
  test_containers_disable_guard
  test_reconfigure_fallback_and_precedence
  test_console_public_origin_override
  test_release_upgrade_bypass_guard
  test_legacy_checkout_env_migration_imports_values_and_preserves_secrets
  test_legacy_checkout_env_migration_precedence
  test_legacy_checkout_env_migration_feeds_missing_inputs_before_prompt
  test_legacy_checkout_env_migration_secret_conflict_fail_closed
  test_legacy_checkout_env_migration_rejects_unknown_ambiguous_and_invalid_state
  test_env_and_secret_file_writing
  test_journald_dropin_written
  test_database_url_secret_file
  test_postgres_password_secret_file
  test_gitdeploy_env_and_secret_files
  test_acme_ca_pem_copy_pipeline
  test_acme_ca_pem_managed_reference_reconfigure
  test_acme_ca_pem_fail_closed
  test_acme_ca_server_name_tls_rewrite
  test_preflight_network_endpoint_trust_scopes
  test_edge_certificate_structural_san_matching
  test_acme_ca_renderer_rejects_non_managed_paths
  test_preflight_ports_repeat_install_idempotency
  test_docker_apt_key_fingerprint_pinning
  test_docker_engine_minimum_version
  test_compose_controlled_environment
  test_compose_up_bounded_wait
  test_integration_gap_fails_closed
  test_full_dry_run_enumerates_integration_gaps
  test_traefik_renderer_fixture_parity
  test_github_webhook_route_rendering_and_disable_cleanup
  test_github_webhook_validation_failure_does_not_partially_publish_traefik
  test_build_registry_tls_bootstrap_early_exits
  test_build_registry_route_rendering_and_disable_cleanup
  test_build_registry_validation_failure_does_not_partially_publish_traefik
  test_template_renderer_escaping_and_fail_closed
  test_traefik_exclusion_suffix_order_and_dedupe
  test_cloudflare_mocked_dns_only_and_proxied_preflight
  test_cloudflare_edge_ranges_pinned_and_bounded
  test_cloudflare_name_server_validation_fails_closed
  test_cloudflare_caa_fail_closed
  test_cloudflare_response_and_dns_answer_negative_paths
  test_cloudflare_ipv6_unsupported_fail_closed
  test_cloudflare_api_rate_limit_retry
  test_cloudflare_update_dns_preserves_proxy_and_ttl
  test_cloudflare_create_dns_confirmation_and_scope
  test_cloudflare_create_dns_edge_mode_dns_only
  test_cloudflare_write_probe_fails_before_acme_prereqs
  test_dns_mutation_happens_after_release_runnability_verification
  test_cloudflare_mutation_retry_re_reads_state
  test_cloudflare_dns_probe_propagation_polling
  test_builds_dns_preflight
  test_edge_postcheck_success_and_cleanup
  test_edge_postcheck_probe_failure_still_cleans_up
  test_edge_postcheck_api_exposure_fails_closed
  test_edge_postcheck_unknown_exact_certificate_fails_closed
  test_edge_postcheck_residual_cleanup_warning_is_explicit
  test_edge_postcheck_hairpin_fallback_is_explicit
  test_plane_api_base_is_loopback_only
  test_plane_api_listener_identity_fails_closed
  test_dry_run_install_lock_is_read_only
  test_install_lock_concurrency_and_stale_reclaim
  test_install_lock_reclaim_delayed_contender
  test_s_client_probes_are_time_bounded
  test_updater_exclusion_active_interrupted_and_unknown
  test_repair_updater
  test_doctor_cli_parsing
  test_doctor_reports_disk_pressure_and_reclaimable
  test_doctor_healthy_install_passes
  test_doctor_reports_release_images
  test_doctor_reports_feature_defaults
  test_doctor_reports_r2_stats
  test_doctor_reports_host_state
  test_doctor_rendered_cell_config_drift
  test_doctor_reports_standalone_public_tcp
  test_doctor_reports_builds_profile
  test_doctor_failures_exit_nonzero
  test_doctor_containers_overlay_retires_plane_loopback
  test_doctor_probes_the_traefik_bind_address
  test_doctor_standalone_trust_reporting
  test_doctor_warnings_and_missing_env
  test_compose_wait_state_machine
  test_compose_feature_removal_and_traefik_recreate
  test_dry_run_never_chowns_secret_files
  test_public_ip_consensus_detection
  test_installer_forces_deterministic_locale
  test_release_checkout_normalizes_permissions
  test_git_network_operations_are_bounded_and_noninteractive
  test_exact_release_checkout
  test_config_root_exclusive_dir_contract
  test_postgres_volume_recovery_guard
  test_release_image_digest_enforcement
  test_sigstore_verification
  test_sigstore_override_env_safety
  test_ofctl_version_and_shim_dispatch
  test_ofctl_config_file_replay
  test_ofctl_compose_resolution
  test_ofctl_compose_resolution_parity_with_updater
  test_ofctl_status_json_and_shim
  test_ofctl_release_alignment_guard
  test_ofctl_foreign_stack_guard
  test_ofctl_embedded_fetch_requests_are_time_bounded
  test_ofctl_uninstall_dry_run_keeps_data
  test_ofctl_uninstall_reinstall_adopts_existing_state
  test_ofctl_install_pull_failure_leaves_stack_untouched
  test_ofctl_json_field_parsing
  test_ofctl_config_get_and_set
  test_ofctl_backup_delegates_to_plane
  test_ofctl_ext_config_set_streams_file
  test_ofctl_restore_prepare_and_confirm
  test_ofctl_restore_script_trust_boundary
  test_ofctl_purge_guard_and_confirmation
  test_ofctl_upgrade_enable_updater_holds_lock
  test_ofctl_config_root_default_without_env
  test_ofctl_upgrade_delegates_to_updater
  test_ofctl_upgrade_keep_images_and_summary
  test_ofctl_upgrade_concurrent_job_refusal
  test_ofctl_rollback_delegates_to_updater
  test_ofctl_ext_delegates_to_updater
  test_ofctl_bootstrap_installs_and_execs
  test_acme_json_import_inputs
)

main() {
  local shard=${INSTALLER_TEST_SHARD:-1/1}
  if [[ ! $shard =~ ^([1-9][0-9]*)/([1-9][0-9]*)$ ]] ||
    ((BASH_REMATCH[1] > BASH_REMATCH[2])); then
    printf 'INSTALLER_TEST_SHARD must be <index>/<count> with 1 <= index <= count, got [%s]\n' "$shard" >&2
    return 64
  fi
  local pick=$((BASH_REMATCH[1] - 1)) count=${BASH_REMATCH[2]} index=0 test_case rc
  local -a failed=()
  for test_case in "${INSTALLER_TESTS[@]}"; do
    if ((index % count == pick)); then
      # Each case runs in its own subshell, so variables, functions, traps
      # and shell options it sets cannot leak into the next case: a shard
      # runs a different subset than the full suite, and a case must pass
      # whichever cases ran before it. Errexit stays on inside the subshell
      # (it is not in a conditional), and a failing case no longer stops the
      # rest of the run.
      set +e
      (
        trap - EXIT
        set -e
        # A case may record a failure and still return 0; count it.
        TESTS_FAILED=0
        # Installer code stages files under INSTALLER_TMPDIR. Cases that need
        # a specific one set it; the rest get a fresh, private directory
        # instead of whatever an earlier case left behind.
        INSTALLER_TMPDIR="$TEST_TMP/case-$index"
        mkdir -m 700 -- "$INSTALLER_TMPDIR"
        "$test_case"
        ((TESTS_FAILED == 0))
      )
      rc=$?
      set -e
      TESTS_RUN=$((TESTS_RUN + 1))
      if ((rc != 0)); then
        TESTS_FAILED=$((TESTS_FAILED + 1))
        failed+=("$test_case (exit $rc)")
      fi
    fi
    index=$((index + 1))
  done

  printf 'tests: %d, failures: %d (shard %s)\n' "$TESTS_RUN" "$TESTS_FAILED" "$shard"
  if ((${#failed[@]})); then
    printf '  failed: %s\n' "${failed[@]}"
  fi
  ((TESTS_FAILED == 0))
}

test_acme_json_import_inputs() {
  test_begin 'acme.json import flags parse and validate read-only input'
  set_valid_inputs
  INSTALLER_STAGE=install
  local source="$TEST_TMP/acme.json"
  printf '{"le":{"Certificates":[]}}\n' >"$source"
  installer_init_defaults
  installer_parse_args --import-acme-json "$source" --import-acme-json-dry-run
  assert_eq "$source" "$OPENFLARE_IMPORT_ACME_JSON" 'acme.json path parsing' || return 1
  assert_eq 1 "$OPENFLARE_IMPORT_ACME_JSON_DRY_RUN" 'acme.json dry-run parsing' || return 1
  validate_acme_import_input_or_die

  set_valid_inputs
  INSTALLER_STAGE=install
  OPENFLARE_IMPORT_ACME_JSON="$TEST_TMP/missing.json"
  expect_failure_with 'E_ACME_IMPORT' validate_acme_import_input_or_die || return 1

  set_valid_inputs
  INSTALLER_STAGE=install
  ln -s "$source" "$TEST_TMP/acme-link.json"
  OPENFLARE_IMPORT_ACME_JSON="$TEST_TMP/acme-link.json"
  expect_failure_with 'must not be a symlink' validate_acme_import_input_or_die || return 1

  set_valid_inputs
  INSTALLER_STAGE=install
  : >"$TEST_TMP/empty-acme.json"
  OPENFLARE_IMPORT_ACME_JSON="$TEST_TMP/empty-acme.json"
  expect_failure_with 'must not be empty' validate_acme_import_input_or_die || return 1
}

main "$@"
