#!/usr/bin/env bash
# Focused unit tests for the bash installer foundation. These tests do not
# require Docker, root, Linux, Cloudflare, or the public network.

set -Eeuo pipefail
IFS=$'\n\t'
umask 077

TEST_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd -P)
INSTALLER_ROOT=$(cd -- "$TEST_DIR/../.." >/dev/null 2>&1 && pwd -P)
# shellcheck source=/dev/null
for module in core args validation preflight network cloudflare release config compose flow; do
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
  if ! grep -Fqx "$line" "$file"; then
    test_fail "missing line in $file: $line"
    return 1
  fi
}

assert_content_line() {
  local content=$1
  local line=$2
  if ! printf '%s\n' "$content" | grep -Fqx "$line"; then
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

  if ( "$@" ) >"$out" 2>"$err"; then
    test_fail "expected failure containing [$expected], but command succeeded"
    return 1
  else
    rc=$?
  fi
  if ! grep -Fq "$expected" "$err"; then
    test_fail "expected stderr containing [$expected]; rc=$rc stderr=$(cat "$err")"
    return 1
  fi
  return 0
}

file_mode() {
  if stat -f %Lp "$1" >/dev/null 2>&1; then
    stat -f %Lp "$1"
  else
    stat -c %a "$1"
  fi
}

reset_tracked_input_marks() {
  local var
  for var in \
    OPENFLARE_VERSION OPENFLARE_BASE_DOMAIN OPENFLARE_WORKER_BASE_DOMAIN \
    OPENFLARE_CONSOLE_HOST OPENFLARE_API_HOST OPENFLARE_ACME_EMAIL \
    OPENFLARE_ACME_CA_SERVER OPENFLARE_PUBLIC_IPV4 OPENFLARE_CREATE_DNS_RECORDS \
    OPENFLARE_ENABLE_UPDATER OPENFLARE_ENABLE_GIT_DEPLOY \
    PLANE_RESERVED_WORKER_LABELS OPENFLARE_GITHUB_WEBHOOK_HOST; do
    printf -v "INPUT_EXPLICIT_$var" '%s' 0
  done
}

set_valid_inputs() {
  INSTALLER_DRY_RUN=1
  INSTALLER_VERBOSE=0
  INSTALLER_NON_INTERACTIVE=1
  INSTALLER_RECONFIGURE=0
  INSTALLER_SKIP_DNS_CHECK=0
  INSTALLER_DNS_CHECK_SKIPPED=0
  INSTALLER_STAGE=configure
  OPENFLARE_INSTALL_DOCKER=0
  OPENFLARE_CREATE_DNS_RECORDS=0
  OPENFLARE_ENABLE_UPDATER=0
  OPENFLARE_ENABLE_GIT_DEPLOY=0
  OPENFLARE_VERSION=v1.2.3
  OPENFLARE_BASE_DOMAIN=example.com
  OPENFLARE_WORKER_BASE_DOMAIN=example.com
  OPENFLARE_CONSOLE_HOST=console.example.com
  OPENFLARE_API_HOST=api.example.com
  OPENFLARE_ACME_EMAIL=admin@example.com
  OPENFLARE_ACME_CA_SERVER=https://acme-v02.api.letsencrypt.org/directory
  OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN=zone_token_abcdefghijklmnopqrstuvwxyz
  OPENFLARE_CLOUDFLARE_DNS_API_TOKEN=dns_token_abcdefghijklmnopqrstuvwxyz
  OPENFLARE_PUBLIC_IPV4=8.8.8.8
  OPENFLARE_INSTALL_DIR="$TEST_TMP/install"
  OPENFLARE_CONFIG_ROOT="$TEST_TMP/config"
  OPENFLARE_ENV_FILE="$OPENFLARE_CONFIG_ROOT/.env"
  OPENFLARE_TRAEFIK_STATIC_CONFIG="$OPENFLARE_CONFIG_ROOT/config/traefik.yml"
  OPENFLARE_TRAEFIK_DYNAMIC_DIR="$OPENFLARE_CONFIG_ROOT/config/traefik-dynamic"
  PLANE_RESERVED_WORKER_LABELS=console,api,www,mail,smtp,imap,pop,auth,admin,status,traefik,dashboard,hooks
}

test_cli_precedence() {
  test_begin 'CLI flags override environment values'
  OPENFLARE_BASE_DOMAIN=env.example
  installer_init_defaults
  installer_parse_args --base-domain flag.example --api-host api.flag.example --create-dns --dry-run --
  assert_eq flag.example "$OPENFLARE_BASE_DOMAIN" 'base domain precedence' || return 1
  assert_eq api.flag.example "$OPENFLARE_API_HOST" 'API host parsing' || return 1
  assert_eq 1 "$OPENFLARE_CREATE_DNS_RECORDS" 'create-dns alias parsing' || return 1
  assert_eq 1 "$INSTALLER_DRY_RUN" 'dry-run parsing' || return 1
  unset OPENFLARE_BASE_DOMAIN OPENFLARE_API_HOST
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
  OPENFLARE_CONFIG_ROOT="$OPENFLARE_INSTALL_DIR/generated"
  OPENFLARE_ENV_FILE="$OPENFLARE_CONFIG_ROOT/.env"
  OPENFLARE_TRAEFIK_STATIC_CONFIG="$OPENFLARE_CONFIG_ROOT/config/traefik.yml"
  OPENFLARE_TRAEFIK_DYNAMIC_DIR="$OPENFLARE_CONFIG_ROOT/config/traefik-dynamic"
  expect_failure_with 'E_CONFIG_PATH' validate_input_configuration || return 1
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

  assert_content_line "$content" 'OPENFLARE_IMAGE_TAG=v1.2.3' || return 1
  assert_content_line "$content" 'WORKERS_DOMAIN=example.com' || return 1
  assert_content_line "$content" 'CONSOLE_HOST=console.example.com' || return 1
  assert_content_line "$content" 'PLANE_API_HOST=api.example.com' || return 1
  assert_content_line "$content" 'VRT_TLS_EMAIL=admin@example.com' || return 1
  assert_content_line "$content" 'COMPOSE_PROFILES=tls' || return 1
  assert_content_line "$content" 'CF_ZONE_API_TOKEN_FILE=/run/secrets/cloudflare_zone_api_token' || return 1
  if printf '%s\n' "$content" | grep -Fq "$OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN"; then
    test_fail 'raw zone token present in rendered env'
    return 1
  fi
  if printf '%s\n' "$content" | grep -Fq "$OPENFLARE_CLOUDFLARE_DNS_API_TOKEN"; then
    test_fail 'raw DNS token present in rendered env'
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
}

test_atomic_writes() {
  test_begin 'atomic writes enforce modes, replacement, and symlink refusal'
  INSTALLER_DRY_RUN=0
  installer_init_core
  local target="$TEST_TMP/atomic/env"
  mkdir -p "$TEST_TMP/atomic"
  atomic_write_text "$target" 0600 $'one\n'
  assert_eq one "$(cat "$target")" 'atomic content' || return 1
  assert_eq 600 "$(file_mode "$target")" 'atomic mode' || return 1
  atomic_write_text "$target" 0600 $'two\n'
  assert_eq two "$(cat "$target")" 'atomic replacement' || return 1

  local symlink_target="$TEST_TMP/atomic/link"
  ln -s "$target" "$symlink_target"
  expect_failure_with 'E_CONFIG_PATH' atomic_write_text "$symlink_target" 0600 'bad' || return 1
}

test_dotenv_secret_preservation() {
  test_begin 'existing secrets are preserved and duplicate keys fail closed'
  set_valid_inputs
  mkdir -p "$OPENFLARE_CONFIG_ROOT"
  local existing='existingtoken12345678901234567890123456789012'
  printf 'PLANE_ADMIN_TOKEN=%s\n' "$existing" >"$OPENFLARE_ENV_FILE"
  collect_or_generate_secrets
  assert_eq "$existing" "$SECRET_PLANE_ADMIN_TOKEN" 'existing plane admin token' || return 1

  printf 'PLANE_ADMIN_TOKEN=%s\nPLANE_ADMIN_TOKEN=%s\n' "$existing" "$existing" >"$OPENFLARE_ENV_FILE"
  expect_failure_with 'E_ENV_FILE' collect_or_generate_secrets || return 1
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
PLANE_RESERVED_WORKER_LABELS=console,api,hooks
EOF
  unset OPENFLARE_VERSION OPENFLARE_BASE_DOMAIN OPENFLARE_WORKER_BASE_DOMAIN OPENFLARE_CONSOLE_HOST OPENFLARE_ACME_EMAIL OPENFLARE_PUBLIC_IPV4
  OPENFLARE_ENABLE_UPDATER=0
  PLANE_RESERVED_WORKER_LABELS=console
  reconfigure_load_existing_nonsecrets
  assert_eq v2.0.0 "$OPENFLARE_VERSION" 'stored version' || return 1
  assert_eq stored.example "$OPENFLARE_BASE_DOMAIN" 'stored base domain' || return 1
  assert_eq workers.stored.example "$OPENFLARE_WORKER_BASE_DOMAIN" 'stored worker base' || return 1
  assert_eq 1 "$OPENFLARE_ENABLE_UPDATER" 'stored updater flag' || return 1
  assert_eq console,api,hooks "$PLANE_RESERVED_WORKER_LABELS" 'stored reserved labels' || return 1

  OPENFLARE_BASE_DOMAIN=explicit.example
  INPUT_EXPLICIT_OPENFLARE_BASE_DOMAIN=1
  reconfigure_load_existing_nonsecrets
  assert_eq explicit.example "$OPENFLARE_BASE_DOMAIN" 'explicit input wins over stored state' || return 1
}

test_env_and_secret_file_writing() {
  test_begin 'env and Cloudflare secret files are atomic, mode-correct, and idempotent'
  set_valid_inputs
  INSTALLER_DRY_RUN=0
  validate_input_configuration
  prepare_config_layout
  write_env_configuration

  [[ -f $OPENFLARE_ENV_FILE ]] || { test_fail 'env file was not written'; return 1; }
  assert_eq 600 "$(file_mode "$OPENFLARE_ENV_FILE")" 'env file mode' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'OPENFLARE_IMAGE_TAG=v1.2.3' || return 1
  assert_file_line "$OPENFLARE_ENV_FILE" 'WORKERS_DOMAIN=example.com' || return 1

  local zone_file="$OPENFLARE_CONFIG_ROOT/secrets/cloudflare_zone_api_token"
  local dns_file="$OPENFLARE_CONFIG_ROOT/secrets/cloudflare_dns_api_token"
  assert_eq 600 "$(file_mode "$zone_file")" 'zone token file mode' || return 1
  assert_eq 600 "$(file_mode "$dns_file")" 'DNS token file mode' || return 1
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
}

run_mocked_full_dry_run() {
  preflight_platform_gate() { :; }
  preflight_all() { :; }
  detect_public_ipv4() { OPENFLARE_PUBLIC_IPV4=8.8.8.8; }
  cloudflare_validate_and_verify() { :; }
  ensure_exact_release_checkout() { :; }
  installer_main --non-interactive --dry-run
}

test_full_dry_run_enumerates_integration_gaps() {
  test_begin 'full dry-run enumerates integration gaps instead of pretending success'
  set_valid_inputs
  INSTALLER_STAGE=install
  INSTALLER_DRY_RUN=1
  OPENFLARE_INSTALLER_RELEASE_TAG=dev
  INTEGRATION_GAPS=()

  local out="$TEST_TMP/full-dry-run.out"
  local err="$TEST_TMP/full-dry-run.err"
  if ( run_mocked_full_dry_run ) >"$out" 2>"$err"; then
    test_fail 'full dry-run unexpectedly succeeded'
    return 1
  fi
  for expected in \
    'dry-run plan is incomplete' \
    'M5: installer/compose/image release-version alignment' \
    'M3: Traefik static/dynamic configuration rendering' \
    'M4: Cloudflare zone state, permission, record, CAA, Universal SSL, and SSL-mode validation' \
    'M3: file-provider Traefik templates'; do
    if ! grep -Fq -- "$expected" "$err"; then
      test_fail "missing dry-run integration gap: $expected"
      return 1
    fi
  done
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
  ensure_exact_release_checkout

  printf 'dirty\n' >"$checkout/file.txt"
  expect_failure_with 'E_CHECKOUT_DIRTY' ensure_exact_release_checkout || return 1
}

main() {
  test_cli_precedence
  test_validation_and_normalization
  test_env_rendering
  test_atomic_writes
  test_dotenv_secret_preservation
  test_reconfigure_fallback_and_precedence
  test_env_and_secret_file_writing
  test_integration_gap_fails_closed
  test_full_dry_run_enumerates_integration_gaps
  test_exact_release_checkout

  printf 'tests: %d, failures: %d\n' "$TESTS_RUN" "$TESTS_FAILED"
  ((TESTS_FAILED == 0))
}

main "$@"
