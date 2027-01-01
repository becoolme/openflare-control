# shellcheck shell=bash
# CLI/environment parsing, defaults, and interactive input collection.

if [[ -n ${OPENFLARE_INSTALL_ARGS_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_ARGS_SH=1

# Per-service container resource limits (CPU, memory, pids), in the same
# order and spelling as the Compose services. Every value is a default; the
# installer accepts an explicit OPENFLARE_<SERVICE>_CPUS / _MEMORY /
# _PIDS_LIMIT override through the environment or --config answer file and
# persists it in .env. The Compose file repeats the same fallbacks so an
# existing env file without these keys upgrades without operator action.
INSTALLER_SERVICE_LIMITS=(
  'POSTGRES|1.0|1G|512'
  'PLANE|1.5|1G|512'
  'CONSOLE|1.0|512M|256'
  'GIT_RUNNER|1.0|512M|256'
  'BUILD_REGISTRY_UPSTREAM|0.5|256M|128'
  'BUILD_REGISTRY|1.0|512M|256'
  'BUILD_RUNNER|1.0|512M|256'
  'STORAGE_INIT|0.5|256M|128'
  'UPDATER|1.0|512M|256'
  'CELL_INIT|0.5|512M|256'
  'OF_HOST|0|0|1024'
  'CELL_CONTROLLER|1.0|512M|512'
  'PLANE_LOOPBACK|0.25|64M|64'
  'OF_PROVIDER|1.0|512M|512'
  'OF_SQL|1.0|1G|512'
  'OF_SQL_FOLLOWER|1.0|512M|512'
  'WORKER_DNS|0.25|128M|128'
  'REDIS|1.0|512M|256'
  'SILO|1.0|1G|512'
  'SILO_INIT|0.5|256M|128'
  'CELL_ROUTER|1.0|512M|512'
  'BACKUP_RUNNER|1.0|512M|256'
  'TLS_MATERIALIZER|0.5|256M|256'
  'TRAEFIK|1.0|512M|512'
  'OF_INGRESS_LOOPBACK|0.25|64M|64'
  'OF_CONTAINER_AGENT|1.0|512M|512'
  'OF_CONTAINER_RUNNER|1.0|512M|512'
  'OF_CONTAINER_GATEWAY|0.5|256M|256'
  'OF_TCP_INGRESS|0.5|256M|256'
  'WORKER_TCP_INGRESS|0.5|256M|256'
)

# Egress interceptor every tenant container is fronted by when Containers is
# enabled. Digest-pinned: of-host and the supervisor's platform allowlist
# both refuse a mutable tag.
INSTALLER_DEFAULT_CONTAINER_INTERCEPTOR_IMAGE='cloudflare/proxy-everything@sha256:2ad982cde47939c10567677746361c7d5cccd029c75a4ab109860e2323bc7608'

installer_usage() {
  cat <<'USAGE'
Usage: install.sh --release-tag vX.Y.Z --base-domain example.com --acme-email admin@example.com [options]
       install.sh --repair-updater [--install-dir PATH] [--config-root PATH] [--env-file PATH]
       install.sh doctor [--install-dir PATH] [--config-root PATH] [--env-file PATH]

Required unless supplied by environment:
  --release-tag TAG             exact release tag (env OPENFLARE_VERSION)
  --base-domain DOMAIN          installation base domain
  --acme-email EMAIL            ACME account email
  (Cloudflare tokens: env OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN /
   OPENFLARE_CLOUDFLARE_DNS_API_TOKEN or interactive prompt only —
   command-line token flags are deliberately refused)

Common options:
  --worker-base-domain DOMAIN   default: base domain
  --console-host HOST           default: console.<base-domain>
  --api-host HOST | --no-api-host
  --public-ipv4 ADDRESS         override public IPv4 detection
  --install-dir PATH            default: /opt/openflare
  --config-root PATH            default: /var/lib/openflare
  --env-file PATH               default: <config-root>/.env
  --create-dns | --create-dns-records | --no-create-dns-records
  --edge-mode MODE              proxied (default) or dns-only — the proxied
                                state of an installer-created wildcard record;
                                pre-existing records are always preserved
  --yes                         confirm DNS mutation in non-interactive mode
  --enable-updater | --disable-updater
  --enable-git-deploy | --disable-git-deploy
  --enable-containers | --disable-containers
                                Container template support (needs gVisor runsc
                                registered with dockerd; see docs). On by
                                default for a new install when runsc is present;
                                existing installs keep their stored choice
  --enable-builds | --disable-builds
                                first-party image-build registry and
                                build-runner (shared trust mode requires gVisor
                                runsc; see docs). On by default for a new
                                install with Containers; existing installs keep
                                their stored choice
  --build-registry-host HOST    public hostname for the first-party image-build
                                registry; required when builds are enabled and
                                not already stored. Bare hostname only: remote
                                cells use the HTTPS edge on port 443, while the
                                local runner uses the same name internally
  --enable-standalone-containers | --disable-standalone-containers
                                long-running Standalone containers (own
                                domains); requires --enable-containers. On by
                                default for a new single-owner install with
                                Containers; existing installs keep their choice
  --trust-mode MODE             single-owner (default) or shared; shared keeps
                                Standalone containers fail-closed on gVisor and
                                enforced disk quotas
  --standalone-runtime RUNTIME  runsc (default) or runc; runc has no sandbox
                                and is for single-owner hosts only
  --standalone-public-tcp-address ADDR
                                public TCP for Standalone containers (e.g.
                                databases): the IP or host name tenants dial.
                                A fresh Standalone install defaults it to the
                                detected public IPv4; pass `off` to keep it
                                disabled. --reconfigure keeps the stored value
                                (empty means off), so pass this flag to enable
                                it later
  --standalone-public-tcp-ports MIN-MAX
                                host port pool (default 20000-20999, >= 1024)
  --tcp-ingress-ports MIN-MAX|off
                                host port range for Worker TCP routes (labs
                                feature tcpIngress; off by default, >= 1024,
                                at most 8192 ports). Starts the
                                worker-tcp-ingress listener; open the range in
                                the host firewall / cloud security group
  --reconfigure                 update non-secret configuration only; the
                                requested release must equal the stored release
                                (a runner-flag change first backs up every live
                                standalone volume)
  --host-change-backup MODE     stop (default) or live: back up standalone
                                volumes with the app stopped at rest, or live
  --skip-host-change-backup     skip that backup; requires confirmation and is
                                called out in the final summary
  --config FILE                 replay non-secret answers from FILE (dotenv
                                syntax); secrets are refused and must come from
                                the environment or an interactive prompt
  --repair-updater              repair only the updater container using this
                                installer's embedded release tag, then exit
  --doctor | doctor             read-only post-install health report (DNS,
                                TLS, edge/cell/plane links, backups, clock,
                                disk, memory, containers); exits 1 on FAIL
  --skip-dns-check              mark result DNS_CHECK_SKIPPED
  --skip-cloudflare-ssl-check   operator attestation for reconfigure/recovery
                                when the token cannot read Cloudflare SSL state
  --install-docker              allow Docker installation on supported Debian/Ubuntu
                                (Docker APT key pinned by primary-key fingerprint)
  --stage STAGE                 preflight, checkout, configure, install (default)
  --preflight-only              equivalent to --stage preflight
  --configure-only              equivalent to --stage configure
  --dry-run                     print writes/commands without changing the host
  --verbose                     debug logging
  --non-interactive             never prompt
  --installer-version           print installer build
  --help                        show this help

Advanced options:
  --repo-url URL                release git remote
  --traefik-static-config PATH
  --traefik-dynamic-dir PATH
  --acme-ca-server URL
  --acme-ca-certificates LIST   comma-separated host PEM paths copied into the
                                installation for a private/test CA
  --acme-ca-server-name HOST    TLS server name override for a private/test CA
  --import-acme-json PATH       import certificates from an existing Traefik
                                acme.json after a successful install; the file
                                is read-only input and is never modified
  --import-acme-json-dry-run    report what --import-acme-json would import
                                without storing certificates
  --traefik-log-level LEVEL     DEBUG, INFO, WARN, or ERROR (default WARN)
  --reserved-worker-labels LIST
  --backup-age-recipients LIST  comma-separated age public keys (age1... or
                                ssh-ed25519/ssh-rsa); backups are encrypted to
                                them. Keep the identity offline. Empty disables.
  --github-webhook-host HOST
  --github-app-id ID
  --github-app-private-key-path PATH
  --github-webhook-secret-path PATH
  --git-builder-egress MODE       internal (default) or bridge
  --git-builder-cpus N            default 1, max 16
  --git-builder-memory LIMIT      default 512m
  --git-builder-pids-limit N      default 128
  --git-builder-timeout-ms MS     default 600000
  --git-verify-probe MODE       public (default) or off
  --container-interceptor-image REF
                                digest-pinned egress interceptor (repo@sha256:...)
  --container-runtime RUNTIME   runsc (default) or runc
  --container-allow-runc-dev    DEV ONLY: permit runc (no sandbox)

Environment-only advanced knobs:
  OF_PORT                      of-host loopback port (default 8080)
  WORKERS_DNS_PORT              worker-dns loopback port (default 15353)
  OF_TLS_BIND                   Traefik 80/443 bind address. With Standalone
                                containers this must be a specific local IPv4;
                                unset auto-detects the primary egress address.
  CONSOLE_PUBLIC_ORIGIN         console origin as browsers open it, for passkeys
                                and emailed links (default https://CONSOLE_HOST)
  OPENFLARE_SCALE_TO_ZERO       1 (default) or 0: hibernate idle tenants
  OPENFLARE_SCALE_TO_ZERO_IDLE_MS
                                idle milliseconds before hibernation (default 600000)
  OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS
                                pg_dump wedge bound in milliseconds (default 3600000)
  OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS
                                tar/age wedge bound in milliseconds (default 21600000)
  OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS
                                pg_dump connect fast-fail in milliseconds (default 30000)
  OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS
                                pg_dump lock-wait fast-fail in milliseconds (default 300000)
  OPENFLARE_BACKUP_JOB_TIMEOUT_MS
                                whole local backup job bound in milliseconds (default 28800000)
  COMPOSE_WAIT_TIMEOUT_SECONDS  compose readiness timeout, 30-3600 (default 300)
  OPENFLARE_<SERVICE>_CPUS / _MEMORY / _PIDS_LIMIT
                                per-service container limits; <SERVICE> is the
                                Compose service name uppercased with '-' -> '_'
                                (e.g. OPENFLARE_PLANE_MEMORY=2G)

Flags override environment variables. Secret tokens should be supplied through
the environment rather than command-line arguments.

Repeat installs must target the exact release stored in the existing env file.
A different release is an upgrade/downgrade and is refused: use the updater so
backup, staged rollout, digest recording, and rollback semantics apply. There
is no force-reinstall flag; disaster recovery means backing up first and then
deliberately moving/removing the existing env file before a fresh install.

Operator subcommands are forwarded to ofctl: install, status, doctor, start,
stop, restart, logs, upgrade, rollback, config, backup, restore,
repair-updater, ext and uninstall.
USAGE
}

installer_service_limit_key_is_known() {
  local key=$1 entry service
  for entry in "${INSTALLER_SERVICE_LIMITS[@]}"; do
    service=${entry%%|*}
    case $key in
      "OPENFLARE_${service}_CPUS"|"OPENFLARE_${service}_MEMORY"|"OPENFLARE_${service}_PIDS_LIMIT")
        return 0
        ;;
    esac
  done
  return 1
}

installer_init_service_limit_defaults() {
  local entry service default_cpus default_memory default_pids v_cpus v_memory v_pids
  for entry in "${INSTALLER_SERVICE_LIMITS[@]}"; do
    IFS='|' read -r service default_cpus default_memory default_pids <<<"$entry"
    v_cpus="OPENFLARE_${service}_CPUS"
    v_memory="OPENFLARE_${service}_MEMORY"
    v_pids="OPENFLARE_${service}_PIDS_LIMIT"
    [[ -n ${!v_cpus:-} ]] || printf -v "$v_cpus" '%s' "$default_cpus"
    [[ -n ${!v_memory:-} ]] || printf -v "$v_memory" '%s' "$default_memory"
    [[ -n ${!v_pids:-} ]] || printf -v "$v_pids" '%s' "$default_pids"
  done
}

installer_mark_environment_inputs() {
  local var explicit_var
  local tracked=(
    OPENFLARE_VERSION OPENFLARE_BASE_DOMAIN OPENFLARE_WORKER_BASE_DOMAIN
    OPENFLARE_CONSOLE_HOST OPENFLARE_API_HOST OPENFLARE_ACME_EMAIL
    OPENFLARE_ACME_CA_SERVER OPENFLARE_ACME_CA_CERTIFICATES OPENFLARE_ACME_CA_SERVER_NAME
    TRAEFIK_LOG_LEVEL OPENFLARE_PUBLIC_IPV4 OPENFLARE_CREATE_DNS_RECORDS
    OPENFLARE_ENABLE_UPDATER OPENFLARE_UPDATE_CHANNEL OPENFLARE_ENABLE_GIT_DEPLOY
    OPENFLARE_REGISTRY OPENFLARE_UPDATER_URL
    OPENFLARE_ENABLE_CONTAINERS OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE
    OPENFLARE_CONTAINER_RUNTIME OPENFLARE_CONTAINER_ALLOW_RUNC_DEV
    OPENFLARE_ENABLE_BUILDS PLANE_BUILD_REGISTRY_HOST
    OPENFLARE_ENABLE_STANDALONE_CONTAINERS OPENFLARE_STANDALONE_RUNTIME
    OPENFLARE_TRUST_MODE
    OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS
    OPENFLARE_TCP_INGRESS_PORTS
    PLANE_RESERVED_WORKER_LABELS OPENFLARE_BACKUP_AGE_RECIPIENTS OPENFLARE_BACKUP_ALLOW_PLAINTEXT
    OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS
    OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS
    OPENFLARE_BACKUP_JOB_TIMEOUT_MS
    OPENFLARE_GITHUB_WEBHOOK_HOST OPENFLARE_GITHUB_APP_ID
    OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE OPENFLARE_GIT_RUNNER_ID OPENFLARE_GIT_RUNNER_COMMIT_STATUS
    OPENFLARE_GIT_BUILDER_EGRESS OPENFLARE_GIT_BUILDER_CPUS OPENFLARE_GIT_BUILDER_MEMORY
    OPENFLARE_GIT_BUILDER_PIDS_LIMIT OPENFLARE_GIT_BUILDER_TIMEOUT_MS OPENFLARE_GIT_VERIFY_PROBE
    OF_PORT WORKERS_DNS_PORT OF_TLS_BIND CONSOLE_PUBLIC_ORIGIN OPENFLARE_SCALE_TO_ZERO OPENFLARE_SCALE_TO_ZERO_IDLE_MS
  )

  for var in "${tracked[@]}"; do
    explicit_var="INPUT_EXPLICIT_$var"
    if declare -p "$var" >/dev/null 2>&1; then
      printf -v "$explicit_var" '%s' 1
    else
      printf -v "$explicit_var" '%s' 0
    fi
  done

  local limit_entry limit_service limit_suffix limit_key
  for limit_entry in "${INSTALLER_SERVICE_LIMITS[@]}"; do
    limit_service=${limit_entry%%|*}
    for limit_suffix in CPUS MEMORY PIDS_LIMIT; do
      limit_key="OPENFLARE_${limit_service}_${limit_suffix}"
      explicit_var="INPUT_EXPLICIT_$limit_key"
      if declare -p "$limit_key" >/dev/null 2>&1; then
        printf -v "$explicit_var" '%s' 1
      else
        printf -v "$explicit_var" '%s' 0
      fi
    done
  done
}

installer_init_defaults() {
  installer_mark_environment_inputs
  INSTALLER_DRY_RUN=${OPENFLARE_INSTALLER_DRY_RUN:-0}
  INSTALLER_VERBOSE=${OPENFLARE_INSTALLER_VERBOSE:-0}
  INSTALLER_NON_INTERACTIVE=${OPENFLARE_INSTALLER_NON_INTERACTIVE:-0}
  INSTALLER_RECONFIGURE=${OPENFLARE_RECONFIGURE:-0}
  INSTALLER_HOST_CHANGE_BACKUP_MODE=${OPENFLARE_HOST_CHANGE_BACKUP_MODE:-stop}
  INSTALLER_SKIP_HOST_CHANGE_BACKUP=${OPENFLARE_SKIP_HOST_CHANGE_BACKUP:-0}
  INSTALLER_REPAIR_UPDATER=${OPENFLARE_REPAIR_UPDATER:-0}
  INSTALLER_DOCTOR=${OPENFLARE_DOCTOR:-0}
  INSTALLER_STAGE=${OPENFLARE_INSTALLER_STAGE:-install}
  INSTALLER_SKIP_DNS_CHECK=${OPENFLARE_SKIP_DNS_CHECK:-0}
  INSTALLER_SKIP_CLOUDFLARE_SSL_CHECK=${OPENFLARE_SKIP_CLOUDFLARE_SSL_CHECK:-0}
  INSTALLER_ASSUME_YES=${OPENFLARE_INSTALLER_ASSUME_YES:-0}
  INSTALLER_DNS_CHECK_SKIPPED=0
  INSTALLER_ACME_CA_CERTIFICATES=()
  INSTALLER_ACME_CA_HOST_CERTIFICATES=()
  INSTALLER_TRAEFIK_TRUSTED_IPS=()

  OPENFLARE_INSTALL_DIR=${OPENFLARE_INSTALL_DIR:-/opt/openflare}
  OPENFLARE_OFCTL_PATH=${OPENFLARE_OFCTL_PATH:-/usr/local/bin/ofctl}
  OPENFLARE_REPO_URL=${OPENFLARE_REPO_URL:-https://github.com/becoolme/openflare-control.git}
  # Shared with the ofctl/installation resolver; see installation.sh.
  installation_ensure_config_root_default
  OPENFLARE_INSTALL_DOCKER=${OPENFLARE_INSTALL_DOCKER:-0}
  OPENFLARE_CREATE_DNS_RECORDS=${OPENFLARE_CREATE_DNS_RECORDS:-0}
  OPENFLARE_ENABLE_UPDATER=${OPENFLARE_ENABLE_UPDATER:-0}
  OPENFLARE_ENABLE_GIT_DEPLOY=${OPENFLARE_ENABLE_GIT_DEPLOY:-0}
  OPENFLARE_REGISTRY=${OPENFLARE_REGISTRY:-ghcr.io/becoolme}
  OPENFLARE_UPDATER_URL=${OPENFLARE_UPDATER_URL:-http://updater:8790}
  OPENFLARE_ENABLE_CONTAINERS=${OPENFLARE_ENABLE_CONTAINERS:-0}
  OPENFLARE_ENABLE_BUILDS=${OPENFLARE_ENABLE_BUILDS:-0}
  PLANE_BUILD_REGISTRY_HOST=${PLANE_BUILD_REGISTRY_HOST:-}
  INSTALLER_ALLOW_DISABLE_CONTAINERS_WITH_ACTIVE_WORKERS=${OPENFLARE_ALLOW_DISABLE_CONTAINERS_WITH_ACTIVE_WORKERS:-0}
  OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE=${OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE:-$INSTALLER_DEFAULT_CONTAINER_INTERCEPTOR_IMAGE}
  OPENFLARE_CONTAINER_RUNTIME=${OPENFLARE_CONTAINER_RUNTIME:-runsc}
  OPENFLARE_CONTAINER_ALLOW_RUNC_DEV=${OPENFLARE_CONTAINER_ALLOW_RUNC_DEV:-0}
  OPENFLARE_ENABLE_STANDALONE_CONTAINERS=${OPENFLARE_ENABLE_STANDALONE_CONTAINERS:-0}
  OPENFLARE_TRUST_MODE=${OPENFLARE_TRUST_MODE:-single-owner}
  OPENFLARE_STANDALONE_RUNTIME=${OPENFLARE_STANDALONE_RUNTIME:-runsc}
  INSTALLER_STANDALONE_RUNTIME_FALLBACK=0
  INSTALLER_STANDALONE_ENFORCE_DISK_QUOTA=0
  INSTALLER_APPS_DEFAULTED=0
  INSTALLER_APPS_DEFAULT_SKIPPED=''
  INSTALLER_STORED_TRUST_MODE=''
  INSTALLER_STORED_STANDALONE_RUNTIME=''
  INSTALLER_STORED_STANDALONE_ENFORCE_DISK_QUOTA=''
  INSTALLER_STORED_STANDALONE_RUNTIME_FALLBACK=0
  INSTALLER_TRUST_SWITCH=none
  INSTALLER_TRUST_RUNNER_FLAGS_UNCHANGED=0
  OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=${OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS:-}
  OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS=${OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS:-20000-20999}
  OPENFLARE_TCP_INGRESS_PORTS=${OPENFLARE_TCP_INGRESS_PORTS:-}
  OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE=${OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE:-/var/lib/openflare-gitrunner/workspace}
  OPENFLARE_GIT_RUNNER_ID=${OPENFLARE_GIT_RUNNER_ID:-all-in-one}
  OPENFLARE_GIT_RUNNER_COMMIT_STATUS=${OPENFLARE_GIT_RUNNER_COMMIT_STATUS:-1}
  OPENFLARE_GIT_BUILDER_EGRESS=${OPENFLARE_GIT_BUILDER_EGRESS:-internal}
  OPENFLARE_GIT_BUILDER_CPUS=${OPENFLARE_GIT_BUILDER_CPUS:-1}
  OPENFLARE_GIT_BUILDER_MEMORY=${OPENFLARE_GIT_BUILDER_MEMORY:-512m}
  OPENFLARE_GIT_BUILDER_PIDS_LIMIT=${OPENFLARE_GIT_BUILDER_PIDS_LIMIT:-128}
  OPENFLARE_GIT_BUILDER_TIMEOUT_MS=${OPENFLARE_GIT_BUILDER_TIMEOUT_MS:-600000}
  OPENFLARE_GIT_VERIFY_PROBE=${OPENFLARE_GIT_VERIFY_PROBE:-public}
  # These are persisted compose keys, not installer input aliases. Start empty
  # so accidental process-environment exports cannot become policy; reconfigure
  # and legacy migration deliberately load the exact keys from env files below.
  GIT_RUNNER_NETWORK_IMAGE=''
  GIT_RUNNER_DNS_SERVERS=''
  GIT_RUNNER_DENY_CIDRS=''
  OF_PORT=${OF_PORT:-8080}
  WORKERS_DNS_PORT=${WORKERS_DNS_PORT:-15353}
  OF_TLS_BIND=${OF_TLS_BIND:-}
  CONSOLE_PUBLIC_ORIGIN=${CONSOLE_PUBLIC_ORIGIN:-}
  OPENFLARE_SCALE_TO_ZERO=${OPENFLARE_SCALE_TO_ZERO:-1}
  OPENFLARE_SCALE_TO_ZERO_IDLE_MS=${OPENFLARE_SCALE_TO_ZERO_IDLE_MS:-600000}
  installer_init_service_limit_defaults
  OPENFLARE_ACME_CA_SERVER=${OPENFLARE_ACME_CA_SERVER:-https://acme-v02.api.letsencrypt.org/directory}
  OPENFLARE_ACME_CA_CERTIFICATES=${OPENFLARE_ACME_CA_CERTIFICATES:-}
  OPENFLARE_ACME_CA_SERVER_NAME=${OPENFLARE_ACME_CA_SERVER_NAME:-}
  OPENFLARE_IMPORT_ACME_JSON=${OPENFLARE_IMPORT_ACME_JSON:-}
  OPENFLARE_IMPORT_ACME_JSON_DRY_RUN=${OPENFLARE_IMPORT_ACME_JSON_DRY_RUN:-0}
  TRAEFIK_LOG_LEVEL=${TRAEFIK_LOG_LEVEL:-WARN}
  OPENFLARE_BACKUP_AGE_RECIPIENTS=${OPENFLARE_BACKUP_AGE_RECIPIENTS:-}
  OPENFLARE_BACKUP_ALLOW_PLAINTEXT=${OPENFLARE_BACKUP_ALLOW_PLAINTEXT:-}
  OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS=${OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS:-3600000}
  OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS=${OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS:-21600000}
  OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS=${OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS:-30000}
  OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS=${OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS:-300000}
  OPENFLARE_BACKUP_JOB_TIMEOUT_MS=${OPENFLARE_BACKUP_JOB_TIMEOUT_MS:-28800000}
  PLANE_RESERVED_WORKER_LABELS=${PLANE_RESERVED_WORKER_LABELS:-console,api,www,mail,smtp,imap,pop,auth,admin,status,traefik,dashboard,hooks}

  INSTALLER_ENV_FILE_EXPLICIT=0
  INSTALLER_TRAEFIK_STATIC_EXPLICIT=0
  INSTALLER_TRAEFIK_DYNAMIC_EXPLICIT=0
  if [[ -n ${OPENFLARE_ENV_FILE+x} ]]; then
    INSTALLER_ENV_FILE_EXPLICIT=1
  fi
  if [[ -n ${OPENFLARE_TRAEFIK_STATIC_CONFIG+x} ]]; then
    INSTALLER_TRAEFIK_STATIC_EXPLICIT=1
  fi
  if [[ -n ${OPENFLARE_TRAEFIK_DYNAMIC_DIR+x} ]]; then
    INSTALLER_TRAEFIK_DYNAMIC_EXPLICIT=1
  fi

  INSTALLER_PUBLIC_IPV4_EXPLICIT=0
  if [[ -n ${OPENFLARE_PUBLIC_IPV4:-} ]]; then
    INSTALLER_PUBLIC_IPV4_EXPLICIT=1
  fi
}

installer_resolve_derived_paths() {
  if [[ $INSTALLER_ENV_FILE_EXPLICIT == 0 ]]; then
    OPENFLARE_ENV_FILE="$OPENFLARE_CONFIG_ROOT/.env"
  fi
  if [[ $INSTALLER_TRAEFIK_STATIC_EXPLICIT == 0 ]]; then
    OPENFLARE_TRAEFIK_STATIC_CONFIG="$OPENFLARE_CONFIG_ROOT/config/traefik.yml"
  fi
  if [[ $INSTALLER_TRAEFIK_DYNAMIC_EXPLICIT == 0 ]]; then
    OPENFLARE_TRAEFIK_DYNAMIC_DIR="$OPENFLARE_CONFIG_ROOT/config/traefik-dynamic"
  fi
}

installer_mark_cli_inputs() {
  local arg
  for arg in "$@"; do
    case $arg in
      --release-tag|--release-tag=*|--openflare-version|--openflare-version=*)
        INPUT_EXPLICIT_OPENFLARE_VERSION=1 ;;
      --base-domain|--base-domain=*)
        INPUT_EXPLICIT_OPENFLARE_BASE_DOMAIN=1 ;;
      --worker-base-domain|--worker-base-domain=*)
        INPUT_EXPLICIT_OPENFLARE_WORKER_BASE_DOMAIN=1 ;;
      --console-host|--console-host=*)
        INPUT_EXPLICIT_OPENFLARE_CONSOLE_HOST=1 ;;
      --api-host|--api-host=*|--no-api-host)
        INPUT_EXPLICIT_OPENFLARE_API_HOST=1 ;;
      --acme-email|--acme-email=*)
        INPUT_EXPLICIT_OPENFLARE_ACME_EMAIL=1 ;;
      --acme-ca-server|--acme-ca-server=*)
        INPUT_EXPLICIT_OPENFLARE_ACME_CA_SERVER=1 ;;
      --acme-ca-certificates|--acme-ca-certificates=*)
        INPUT_EXPLICIT_OPENFLARE_ACME_CA_CERTIFICATES=1 ;;
      --acme-ca-server-name|--acme-ca-server-name=*)
        INPUT_EXPLICIT_OPENFLARE_ACME_CA_SERVER_NAME=1 ;;
      --traefik-log-level|--traefik-log-level=*)
        INPUT_EXPLICIT_TRAEFIK_LOG_LEVEL=1 ;;
      --public-ipv4|--public-ipv4=*)
        INPUT_EXPLICIT_OPENFLARE_PUBLIC_IPV4=1 ;;
      --create-dns|--create-dns-records|--no-create-dns-records)
        INPUT_EXPLICIT_OPENFLARE_CREATE_DNS_RECORDS=1 ;;
      --enable-updater|--disable-updater)
        INPUT_EXPLICIT_OPENFLARE_ENABLE_UPDATER=1 ;;
      --enable-git-deploy|--disable-git-deploy)
        INPUT_EXPLICIT_OPENFLARE_ENABLE_GIT_DEPLOY=1 ;;
      --enable-containers|--disable-containers)
        INPUT_EXPLICIT_OPENFLARE_ENABLE_CONTAINERS=1 ;;
      --enable-builds|--disable-builds)
        INPUT_EXPLICIT_OPENFLARE_ENABLE_BUILDS=1 ;;
      --build-registry-host|--build-registry-host=*)
        INPUT_EXPLICIT_PLANE_BUILD_REGISTRY_HOST=1 ;;
      --container-interceptor-image|--container-interceptor-image=*)
        INPUT_EXPLICIT_OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE=1 ;;
      --container-runtime|--container-runtime=*)
        INPUT_EXPLICIT_OPENFLARE_CONTAINER_RUNTIME=1 ;;
      --container-allow-runc-dev)
        INPUT_EXPLICIT_OPENFLARE_CONTAINER_ALLOW_RUNC_DEV=1 ;;
      --enable-standalone-containers|--disable-standalone-containers)
        INPUT_EXPLICIT_OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1 ;;
      --standalone-runtime|--standalone-runtime=*)
        INPUT_EXPLICIT_OPENFLARE_STANDALONE_RUNTIME=1 ;;
      --trust-mode|--trust-mode=*)
        INPUT_EXPLICIT_OPENFLARE_TRUST_MODE=1 ;;
      --standalone-public-tcp-address|--standalone-public-tcp-address=*)
        INPUT_EXPLICIT_OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=1 ;;
      --standalone-public-tcp-ports|--standalone-public-tcp-ports=*)
        INPUT_EXPLICIT_OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS=1 ;;
      --tcp-ingress-ports|--tcp-ingress-ports=*)
        INPUT_EXPLICIT_OPENFLARE_TCP_INGRESS_PORTS=1 ;;
      --reserved-worker-labels|--reserved-worker-labels=*)
        INPUT_EXPLICIT_PLANE_RESERVED_WORKER_LABELS=1 ;;
      --backup-age-recipients|--backup-age-recipients=*)
        INPUT_EXPLICIT_OPENFLARE_BACKUP_AGE_RECIPIENTS=1 ;;
      --github-webhook-host|--github-webhook-host=*)
        INPUT_EXPLICIT_OPENFLARE_GITHUB_WEBHOOK_HOST=1 ;;
      --github-app-id|--github-app-id=*)
        INPUT_EXPLICIT_OPENFLARE_GITHUB_APP_ID=1 ;;
      --git-builder-egress|--git-builder-egress=*)
        INPUT_EXPLICIT_OPENFLARE_GIT_BUILDER_EGRESS=1 ;;
      --git-builder-cpus|--git-builder-cpus=*)
        INPUT_EXPLICIT_OPENFLARE_GIT_BUILDER_CPUS=1 ;;
      --git-builder-memory|--git-builder-memory=*)
        INPUT_EXPLICIT_OPENFLARE_GIT_BUILDER_MEMORY=1 ;;
      --git-builder-pids-limit|--git-builder-pids-limit=*)
        INPUT_EXPLICIT_OPENFLARE_GIT_BUILDER_PIDS_LIMIT=1 ;;
      --git-builder-timeout-ms|--git-builder-timeout-ms=*)
        INPUT_EXPLICIT_OPENFLARE_GIT_BUILDER_TIMEOUT_MS=1 ;;
      --git-verify-probe|--git-verify-probe=*)
        INPUT_EXPLICIT_OPENFLARE_GIT_VERIFY_PROBE=1 ;;
    esac
  done
}

installer_set_config_input() {
  local var_name=$1
  local value=$2
  printf -v "$var_name" '%s' "$value"
  printf -v "INPUT_EXPLICIT_$var_name" '%s' 1
}

installer_config_bool_or_die() {
  local key=$1
  local value=$2
  case $value in
    0|1) ;;
    *)
      die_input 'E_CONFIG_FILE' \
        "$key must be 0 or 1 in the answer file (got: $value)"
      ;;
  esac
}

# Apply one non-secret answer. Secrets are deliberately refused: an answer
# file is easy to copy around, and tokens/passwords belong in the environment
# or an interactive hidden prompt.
installer_apply_config_key_or_die() {
  local key=$1
  local value=$2
  case $key in
    *TOKEN*|*PASSWORD*|*SECRET*|*PRIVATE*|*CREDENTIAL*|*_KEY|*_KEY_*)
      die_input 'E_CONFIG_FILE' \
        "answer file must not contain secret key $key; supply it through the environment or an interactive prompt"
      ;;
    OPENFLARE_VERSION|OPENFLARE_IMAGE_TAG)
      installer_set_config_input OPENFLARE_VERSION "$value"
      ;;
    OPENFLARE_BASE_DOMAIN)
      installer_set_config_input OPENFLARE_BASE_DOMAIN "$value"
      ;;
    OPENFLARE_WORKER_BASE_DOMAIN|WORKERS_DOMAIN)
      installer_set_config_input OPENFLARE_WORKER_BASE_DOMAIN "$value"
      ;;
    OPENFLARE_CONSOLE_HOST|CONSOLE_HOST)
      installer_set_config_input OPENFLARE_CONSOLE_HOST "$value"
      ;;
    OPENFLARE_API_HOST|PLANE_API_HOST)
      installer_set_config_input OPENFLARE_API_HOST "$value"
      ;;
    OPENFLARE_ACME_EMAIL|OF_TLS_EMAIL)
      installer_set_config_input OPENFLARE_ACME_EMAIL "$value"
      ;;
    OPENFLARE_ACME_CA_SERVER)
      installer_set_config_input OPENFLARE_ACME_CA_SERVER "$value"
      ;;
    OPENFLARE_ACME_CA_CERTIFICATES)
      installer_set_config_input OPENFLARE_ACME_CA_CERTIFICATES "$value"
      ;;
    OPENFLARE_ACME_CA_SERVER_NAME)
      installer_set_config_input OPENFLARE_ACME_CA_SERVER_NAME "$value"
      ;;
    TRAEFIK_LOG_LEVEL)
      installer_set_config_input TRAEFIK_LOG_LEVEL "$value"
      ;;
    OPENFLARE_PUBLIC_IPV4)
      installer_set_config_input OPENFLARE_PUBLIC_IPV4 "$value"
      INSTALLER_PUBLIC_IPV4_EXPLICIT=1
      ;;
    OPENFLARE_CREATE_DNS_RECORDS)
      installer_config_bool_or_die "$key" "$value"
      installer_set_config_input OPENFLARE_CREATE_DNS_RECORDS "$value"
      ;;
    OPENFLARE_ENABLE_UPDATER)
      installer_config_bool_or_die "$key" "$value"
      installer_set_config_input OPENFLARE_ENABLE_UPDATER "$value"
      ;;
    OPENFLARE_ENABLE_GIT_DEPLOY)
      installer_config_bool_or_die "$key" "$value"
      installer_set_config_input OPENFLARE_ENABLE_GIT_DEPLOY "$value"
      ;;
    OPENFLARE_ENABLE_CONTAINERS)
      installer_config_bool_or_die "$key" "$value"
      installer_set_config_input OPENFLARE_ENABLE_CONTAINERS "$value"
      ;;
    OPENFLARE_ENABLE_BUILDS)
      installer_config_bool_or_die "$key" "$value"
      installer_set_config_input OPENFLARE_ENABLE_BUILDS "$value"
      ;;
    PLANE_BUILD_REGISTRY_HOST)
      installer_set_config_input PLANE_BUILD_REGISTRY_HOST "$value"
      ;;
    OPENFLARE_ENABLE_STANDALONE_CONTAINERS)
      installer_config_bool_or_die "$key" "$value"
      installer_set_config_input OPENFLARE_ENABLE_STANDALONE_CONTAINERS "$value"
      ;;
    OPENFLARE_CONTAINER_ALLOW_RUNC_DEV)
      installer_config_bool_or_die "$key" "$value"
      installer_set_config_input OPENFLARE_CONTAINER_ALLOW_RUNC_DEV "$value"
      ;;
    OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE)
      installer_set_config_input OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE "$value"
      ;;
    OPENFLARE_CONTAINER_RUNTIME)
      installer_set_config_input OPENFLARE_CONTAINER_RUNTIME "$value"
      ;;
    OPENFLARE_STANDALONE_RUNTIME)
      installer_set_config_input OPENFLARE_STANDALONE_RUNTIME "$value"
      ;;
    OPENFLARE_TRUST_MODE)
      installer_set_config_input OPENFLARE_TRUST_MODE "$value"
      ;;
    OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS)
      installer_set_config_input OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS "$value"
      ;;
    OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS)
      installer_set_config_input OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS "$value"
      ;;
    OPENFLARE_TCP_INGRESS_PORTS)
      installer_set_config_input OPENFLARE_TCP_INGRESS_PORTS "$value"
      ;;
    OPENFLARE_CLOUDFLARE_EDGE_MODE)
      OPENFLARE_EDGE_MODE_CHOICE=$value
      ;;
    OPENFLARE_REGISTRY)
      installer_set_config_input OPENFLARE_REGISTRY "$value"
      ;;
    OPENFLARE_UPDATE_CHANNEL)
      installer_set_config_input OPENFLARE_UPDATE_CHANNEL "$value"
      ;;
    OPENFLARE_UPDATER_URL)
      installer_set_config_input OPENFLARE_UPDATER_URL "$value"
      ;;
    OPENFLARE_INSTALL_DIR)
      installer_set_config_input OPENFLARE_INSTALL_DIR "$value"
      ;;
    OPENFLARE_CONFIG_ROOT)
      installer_set_config_input OPENFLARE_CONFIG_ROOT "$value"
      ;;
    OPENFLARE_ENV_FILE)
      installer_set_config_input OPENFLARE_ENV_FILE "$value"
      INSTALLER_ENV_FILE_EXPLICIT=1
      ;;
    OPENFLARE_TRAEFIK_STATIC_CONFIG)
      installer_set_config_input OPENFLARE_TRAEFIK_STATIC_CONFIG "$value"
      INSTALLER_TRAEFIK_STATIC_EXPLICIT=1
      ;;
    OPENFLARE_TRAEFIK_DYNAMIC_DIR)
      installer_set_config_input OPENFLARE_TRAEFIK_DYNAMIC_DIR "$value"
      INSTALLER_TRAEFIK_DYNAMIC_EXPLICIT=1
      ;;
    OPENFLARE_BACKUP_AGE_RECIPIENTS)
      installer_set_config_input OPENFLARE_BACKUP_AGE_RECIPIENTS "$value"
      ;;
    OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS)
      installer_set_config_input OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS "$value"
      ;;
    OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS)
      installer_set_config_input OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS "$value"
      ;;
    OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS)
      installer_set_config_input OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS "$value"
      ;;
    OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS)
      installer_set_config_input OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS "$value"
      ;;
    OPENFLARE_BACKUP_JOB_TIMEOUT_MS)
      installer_set_config_input OPENFLARE_BACKUP_JOB_TIMEOUT_MS "$value"
      ;;
    OPENFLARE_GITHUB_WEBHOOK_HOST)
      installer_set_config_input OPENFLARE_GITHUB_WEBHOOK_HOST "$value"
      ;;
    OPENFLARE_GITHUB_APP_ID)
      installer_set_config_input OPENFLARE_GITHUB_APP_ID "$value"
      ;;
    OPENFLARE_GIT_BUILDER_EGRESS)
      installer_set_config_input OPENFLARE_GIT_BUILDER_EGRESS "$value"
      ;;
    OPENFLARE_GIT_BUILDER_CPUS)
      installer_set_config_input OPENFLARE_GIT_BUILDER_CPUS "$value"
      ;;
    OPENFLARE_GIT_BUILDER_MEMORY)
      installer_set_config_input OPENFLARE_GIT_BUILDER_MEMORY "$value"
      ;;
    OPENFLARE_GIT_BUILDER_PIDS_LIMIT)
      installer_set_config_input OPENFLARE_GIT_BUILDER_PIDS_LIMIT "$value"
      ;;
    OPENFLARE_GIT_BUILDER_TIMEOUT_MS)
      installer_set_config_input OPENFLARE_GIT_BUILDER_TIMEOUT_MS "$value"
      ;;
    OPENFLARE_GIT_VERIFY_PROBE)
      installer_set_config_input OPENFLARE_GIT_VERIFY_PROBE "$value"
      ;;
    PLANE_RESERVED_WORKER_LABELS)
      installer_set_config_input PLANE_RESERVED_WORKER_LABELS "$value"
      ;;
    OF_PORT)
      installer_set_config_input OF_PORT "$value"
      ;;
    WORKERS_DNS_PORT)
      installer_set_config_input WORKERS_DNS_PORT "$value"
      ;;
    OF_TLS_BIND)
      installer_set_config_input OF_TLS_BIND "$value"
      ;;
    CONSOLE_PUBLIC_ORIGIN)
      installer_set_config_input CONSOLE_PUBLIC_ORIGIN "$value"
      ;;
    OPENFLARE_SCALE_TO_ZERO)
      installer_set_config_input OPENFLARE_SCALE_TO_ZERO "$value"
      ;;
    OPENFLARE_SCALE_TO_ZERO_IDLE_MS)
      installer_set_config_input OPENFLARE_SCALE_TO_ZERO_IDLE_MS "$value"
      ;;
    *)
      if installer_service_limit_key_is_known "$key"; then
        installer_set_config_input "$key" "$value"
      else
        die_input 'E_CONFIG_FILE' "unknown answer-file key: $key"
      fi
      ;;
  esac
}

installer_apply_config_file_or_die() {
  local file=$1
  local line key value
  [[ -f $file && -r $file ]] || \
    die_input 'E_CONFIG_FILE' "answer file is not readable: $file"
  [[ ! -L $file ]] || \
    die_input 'E_CONFIG_FILE' "refusing symlink answer file: $file"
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
      die_input 'E_CONFIG_FILE' "answer file line is not KEY=VALUE: $line"
    key=${line%%=*}
    value=${line#*=}
    key=${key//[[:space:]]/}
    value=$(trim_dotenv_whitespace "$value")
    value=$(strip_dotenv_inline_comment "$value")
    value=$(trim_dotenv_whitespace "$value")
    if [[ ${#value} -ge 2 && ${value:0:1} == '"' && ${value: -1} == '"' ]]; then
      value=${value:1:${#value}-2}
    elif [[ ${#value} -ge 2 && ${value:0:1} == "'" && ${value: -1} == "'" ]]; then
      value=${value:1:${#value}-2}
    fi
    [[ -n $key ]] || die_input 'E_CONFIG_FILE' 'answer file has an empty key'
    installer_apply_config_key_or_die "$key" "$value"
  done <"$file"
}

installer_parse_args() {
  installer_mark_cli_inputs "$@"
  while (($#)); do
    local arg=$1
    case $arg in
      --help|-h)
        installer_usage
        exit 0
        ;;
      --installer-version)
        printf '%s\n' "${OPENFLARE_INSTALLER_VERSION:-dev}"
        exit 0
        ;;
      --release-tag|--openflare-version)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_VERSION=$1
        ;;
      --release-tag=*|--openflare-version=*)
        OPENFLARE_VERSION=${arg#*=}
        ;;
      --install-dir)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_INSTALL_DIR=$1
        ;;
      --install-dir=*)
        OPENFLARE_INSTALL_DIR=${arg#*=}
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
        INSTALLER_ENV_FILE_EXPLICIT=1
        ;;
      --env-file=*)
        OPENFLARE_ENV_FILE=${arg#*=}
        INSTALLER_ENV_FILE_EXPLICIT=1
        ;;
      --traefik-static-config)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_TRAEFIK_STATIC_CONFIG=$1
        INSTALLER_TRAEFIK_STATIC_EXPLICIT=1
        ;;
      --traefik-static-config=*)
        OPENFLARE_TRAEFIK_STATIC_CONFIG=${arg#*=}
        INSTALLER_TRAEFIK_STATIC_EXPLICIT=1
        ;;
      --traefik-dynamic-dir)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_TRAEFIK_DYNAMIC_DIR=$1
        INSTALLER_TRAEFIK_DYNAMIC_EXPLICIT=1
        ;;
      --traefik-dynamic-dir=*)
        OPENFLARE_TRAEFIK_DYNAMIC_DIR=${arg#*=}
        INSTALLER_TRAEFIK_DYNAMIC_EXPLICIT=1
        ;;
      --base-domain)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_BASE_DOMAIN=$1
        ;;
      --base-domain=*)
        OPENFLARE_BASE_DOMAIN=${arg#*=}
        ;;
      --worker-base-domain)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_WORKER_BASE_DOMAIN=$1
        ;;
      --worker-base-domain=*)
        OPENFLARE_WORKER_BASE_DOMAIN=${arg#*=}
        ;;
      --console-host)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_CONSOLE_HOST=$1
        ;;
      --console-host=*)
        OPENFLARE_CONSOLE_HOST=${arg#*=}
        ;;
      --api-host)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_API_HOST=$1
        ;;
      --api-host=*)
        OPENFLARE_API_HOST=${arg#*=}
        ;;
      --no-api-host)
        OPENFLARE_API_HOST=''
        ;;
      --acme-email)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_ACME_EMAIL=$1
        ;;
      --acme-email=*)
        OPENFLARE_ACME_EMAIL=${arg#*=}
        ;;
      --acme-ca-server)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_ACME_CA_SERVER=$1
        ;;
      --acme-ca-server=*)
        OPENFLARE_ACME_CA_SERVER=${arg#*=}
        ;;
      --acme-ca-certificates)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_ACME_CA_CERTIFICATES=$1
        ;;
      --acme-ca-certificates=*)
        OPENFLARE_ACME_CA_CERTIFICATES=${arg#*=}
        ;;
      --acme-ca-server-name)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_ACME_CA_SERVER_NAME=$1
        ;;
      --acme-ca-server-name=*)
        OPENFLARE_ACME_CA_SERVER_NAME=${arg#*=}
        ;;
      --import-acme-json)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_IMPORT_ACME_JSON=$1
        ;;
      --import-acme-json=*)
        OPENFLARE_IMPORT_ACME_JSON=${arg#*=}
        ;;
      --import-acme-json-dry-run)
        OPENFLARE_IMPORT_ACME_JSON_DRY_RUN=1
        ;;
      --no-import-acme-json-dry-run)
        OPENFLARE_IMPORT_ACME_JSON_DRY_RUN=0
        ;;
      --traefik-log-level)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        TRAEFIK_LOG_LEVEL=$1
        ;;
      --traefik-log-level=*)
        TRAEFIK_LOG_LEVEL=${arg#*=}
        ;;
      --public-ipv4)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_PUBLIC_IPV4=$1
        INSTALLER_PUBLIC_IPV4_EXPLICIT=1
        ;;
      --public-ipv4=*)
        OPENFLARE_PUBLIC_IPV4=${arg#*=}
        INSTALLER_PUBLIC_IPV4_EXPLICIT=1
        ;;
      --cloudflare-zone-api-token|--cloudflare-zone-api-token=*|--cloudflare-dns-api-token|--cloudflare-dns-api-token=*)
        # Refuse tokens on the command line: argv is world-readable in
        # /proc/pid/cmdline for the entire multi-minute install. Use the
        # OPENFLARE_CLOUDFLARE_*_API_TOKEN environment variables or the
        # interactive hidden prompt instead.
        # The refusal names only the flag: interpolating the raw argument
        # would copy the token from transient /proc/pid/cmdline exposure
        # into persistent scrollback and captured logs.
        die_usage 'E_CLI' "${arg%%=*} is refused because tokens in argv are world-readable; use the environment variable or interactive prompt"
        ;;
      --create-dns|--create-dns-records)
        OPENFLARE_CREATE_DNS_RECORDS=1
        ;;
      --no-create-dns-records)
        OPENFLARE_CREATE_DNS_RECORDS=0
        ;;
      --edge-mode)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_EDGE_MODE_CHOICE=$1
        ;;
      --edge-mode=*)
        OPENFLARE_EDGE_MODE_CHOICE=${arg#*=}
        ;;
      --yes|--assume-yes)
        INSTALLER_ASSUME_YES=1
        ;;
      --enable-updater)
        OPENFLARE_ENABLE_UPDATER=1
        ;;
      --disable-updater)
        OPENFLARE_ENABLE_UPDATER=0
        ;;
      --enable-git-deploy)
        OPENFLARE_ENABLE_GIT_DEPLOY=1
        ;;
      --disable-git-deploy)
        OPENFLARE_ENABLE_GIT_DEPLOY=0
        ;;
      --enable-containers)
        OPENFLARE_ENABLE_CONTAINERS=1
        ;;
      --disable-containers)
        OPENFLARE_ENABLE_CONTAINERS=0
        ;;
      --enable-builds)
        OPENFLARE_ENABLE_BUILDS=1
        ;;
      --build-registry-host)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        PLANE_BUILD_REGISTRY_HOST=$1
        ;;
      --build-registry-host=*)
        PLANE_BUILD_REGISTRY_HOST=${arg#*=}
        ;;
      --disable-builds)
        OPENFLARE_ENABLE_BUILDS=0
        ;;
      --disable-containers-with-active-workers)
        INSTALLER_ALLOW_DISABLE_CONTAINERS_WITH_ACTIVE_WORKERS=1
        ;;
      --container-interceptor-image)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE=$1
        ;;
      --container-interceptor-image=*)
        OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE=${arg#*=}
        ;;
      --container-runtime)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_CONTAINER_RUNTIME=$1
        ;;
      --container-runtime=*)
        OPENFLARE_CONTAINER_RUNTIME=${arg#*=}
        ;;
      --container-allow-runc-dev)
        OPENFLARE_CONTAINER_ALLOW_RUNC_DEV=1
        ;;
      --enable-standalone-containers)
        OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
        ;;
      --disable-standalone-containers)
        OPENFLARE_ENABLE_STANDALONE_CONTAINERS=0
        ;;
      --trust-mode)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_TRUST_MODE=$1
        ;;
      --trust-mode=*)
        OPENFLARE_TRUST_MODE=${arg#*=}
        ;;
      --standalone-runtime)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_STANDALONE_RUNTIME=$1
        ;;
      --standalone-runtime=*)
        OPENFLARE_STANDALONE_RUNTIME=${arg#*=}
        ;;
      --standalone-public-tcp-address)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=$1
        ;;
      --standalone-public-tcp-address=*)
        OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=${arg#*=}
        ;;
      --standalone-public-tcp-ports)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS=$1
        ;;
      --standalone-public-tcp-ports=*)
        OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS=${arg#*=}
        ;;
      --tcp-ingress-ports)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_TCP_INGRESS_PORTS=$1
        ;;
      --tcp-ingress-ports=*)
        OPENFLARE_TCP_INGRESS_PORTS=${arg#*=}
        ;;
      --github-webhook-host)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_GITHUB_WEBHOOK_HOST=$1
        ;;
      --github-webhook-host=*)
        OPENFLARE_GITHUB_WEBHOOK_HOST=${arg#*=}
        ;;
      --github-app-id)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_GITHUB_APP_ID=$1
        ;;
      --github-app-id=*)
        OPENFLARE_GITHUB_APP_ID=${arg#*=}
        ;;
      --github-app-private-key-path)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH=$1
        ;;
      --github-app-private-key-path=*)
        OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH=${arg#*=}
        ;;
      --github-webhook-secret-path)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH=$1
        ;;
      --github-webhook-secret-path=*)
        OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH=${arg#*=}
        ;;
      --git-builder-egress)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_GIT_BUILDER_EGRESS=$1
        ;;
      --git-builder-egress=*)
        OPENFLARE_GIT_BUILDER_EGRESS=${arg#*=}
        ;;
      --git-builder-cpus)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_GIT_BUILDER_CPUS=$1
        ;;
      --git-builder-cpus=*)
        OPENFLARE_GIT_BUILDER_CPUS=${arg#*=}
        ;;
      --git-builder-memory)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_GIT_BUILDER_MEMORY=$1
        ;;
      --git-builder-memory=*)
        OPENFLARE_GIT_BUILDER_MEMORY=${arg#*=}
        ;;
      --git-builder-pids-limit)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_GIT_BUILDER_PIDS_LIMIT=$1
        ;;
      --git-builder-pids-limit=*)
        OPENFLARE_GIT_BUILDER_PIDS_LIMIT=${arg#*=}
        ;;
      --git-builder-timeout-ms)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_GIT_BUILDER_TIMEOUT_MS=$1
        ;;
      --git-builder-timeout-ms=*)
        OPENFLARE_GIT_BUILDER_TIMEOUT_MS=${arg#*=}
        ;;
      --git-verify-probe)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_GIT_VERIFY_PROBE=$1
        ;;
      --git-verify-probe=*)
        OPENFLARE_GIT_VERIFY_PROBE=${arg#*=}
        ;;
      --reserved-worker-labels)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        PLANE_RESERVED_WORKER_LABELS=$1
        ;;
      --reserved-worker-labels=*)
        PLANE_RESERVED_WORKER_LABELS=${arg#*=}
        ;;
      --backup-age-recipients)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_BACKUP_AGE_RECIPIENTS=$1
        ;;
      --backup-age-recipients=*)
        OPENFLARE_BACKUP_AGE_RECIPIENTS=${arg#*=}
        ;;
      --repo-url)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        OPENFLARE_REPO_URL=$1
        ;;
      --repo-url=*)
        OPENFLARE_REPO_URL=${arg#*=}
        ;;
      --stage)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        INSTALLER_STAGE=$1
        ;;
      --stage=*)
        INSTALLER_STAGE=${arg#*=}
        ;;
      --preflight-only)
        INSTALLER_STAGE=preflight
        ;;
      --configure-only)
        INSTALLER_STAGE=configure
        ;;
      --reconfigure)
        INSTALLER_RECONFIGURE=1
        ;;
      --host-change-backup)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        INSTALLER_HOST_CHANGE_BACKUP_MODE=$1
        ;;
      --host-change-backup=*)
        INSTALLER_HOST_CHANGE_BACKUP_MODE=${arg#*=}
        ;;
      --skip-host-change-backup)
        INSTALLER_SKIP_HOST_CHANGE_BACKUP=1
        ;;
      --config)
        shift
        (($#)) || die_usage 'E_CLI' "$arg requires a value"
        installer_apply_config_file_or_die "$1"
        ;;
      --config=*)
        installer_apply_config_file_or_die "${arg#*=}"
        ;;
      --repair-updater)
        INSTALLER_REPAIR_UPDATER=1
        ;;
      --doctor|doctor)
        INSTALLER_DOCTOR=1
        ;;
      --skip-dns-check)
        INSTALLER_SKIP_DNS_CHECK=1
        ;;
      --skip-cloudflare-ssl-check)
        INSTALLER_SKIP_CLOUDFLARE_SSL_CHECK=1
        ;;
      --install-docker)
        OPENFLARE_INSTALL_DOCKER=1
        ;;
      --no-install-docker)
        OPENFLARE_INSTALL_DOCKER=0
        ;;
      --dry-run)
        INSTALLER_DRY_RUN=1
        ;;
      --verbose|-v)
        INSTALLER_VERBOSE=1
        ;;
      --non-interactive)
        INSTALLER_NON_INTERACTIVE=1
        ;;
      --)
        shift
        (($# == 0)) || die_usage 'E_CLI' "unexpected positional argument: $1"
        break
        ;;
      --*)
        # Strip any =<value> here too: a misspelled secret flag like
        # --cloudflare-zone-api-tokn=<value> lands in this branch, and the
        # refusal must not copy the value into scrollback and logs either.
        die_usage 'E_CLI' "unknown option: ${arg%%=*}"
        ;;
      *)
        die_usage 'E_CLI' "unexpected positional argument: $arg"
        ;;
    esac
    shift
  done

  if [[ -n ${OPENFLARE_EDGE_MODE_CHOICE:-} && ${OPENFLARE_EDGE_MODE_CHOICE} != proxied && ${OPENFLARE_EDGE_MODE_CHOICE} != dns-only ]]; then
    die_usage 'E_CLI' "--edge-mode must be proxied or dns-only (got ${OPENFLARE_EDGE_MODE_CHOICE})"
  fi
}

installer_is_interactive() {
  [[ $INSTALLER_NON_INTERACTIVE != 1 ]] || return 1
  [[ -t 0 || -t 1 || -t 2 ]] || return 1
  [[ -r /dev/tty && -w /dev/tty ]] || return 1
  return 0
}

installer_prompt_value() {
  local var_name=$1
  local label=$2
  local default_value=${3:-}
  local secret=${4:-0}
  local current input prompt

  current=${!var_name:-}
  [[ -z $current ]] || return 0

  prompt="$label"
  if [[ -n $default_value ]]; then
    prompt="$prompt [$default_value]"
  fi
  prompt="$prompt: "

  printf '%s' "$prompt" >/dev/tty
  if [[ $secret == 1 ]]; then
    IFS= read -r -s input </dev/tty || return 1
    printf '\n' >/dev/tty
  else
    IFS= read -r input </dev/tty || return 1
  fi
  if [[ -z $input ]]; then
    input=$default_value
  fi
  printf -v "$var_name" '%s' "$input"
  return 0
}

# A new install comes up with the app bundle on: Containers, Standalone
# containers and image builds, so GitHub import and build-from-source work
# after one command. Only a fresh install (no env file, no --reconfigure) gets
# these defaults. An existing install keeps what it stored or what this run
# passed, so an upgrade, a plain rerun or a reconfigure never turns the bundle
# on behind the operator's back. An explicit flag or OPENFLARE_ENABLE_*=0
# always wins. Standalone and builds follow Containers, so --disable-containers
# alone turns the whole bundle off. Standalone is defaulted only in
# single-owner trust mode: shared mode needs enforced disk quotas, which a
# stock host lacks, so it stays an explicit choice there.
installer_apply_fresh_install_feature_defaults() {
  INSTALLER_APPS_DEFAULTED=0
  [[ ${INSTALLER_RECONFIGURE:-0} != 1 ]] || return 0
  [[ ! -e ${OPENFLARE_ENV_FILE:-} ]] || return 0

  if ! input_is_explicit OPENFLARE_ENABLE_CONTAINERS; then
    OPENFLARE_ENABLE_CONTAINERS=1
    INSTALLER_APPS_DEFAULTED=1
  fi
  local follow=${OPENFLARE_ENABLE_CONTAINERS:-0}
  if ! input_is_explicit OPENFLARE_ENABLE_STANDALONE_CONTAINERS; then
    if [[ ${OPENFLARE_TRUST_MODE:-single-owner} == single-owner ]]; then
      OPENFLARE_ENABLE_STANDALONE_CONTAINERS=$follow
    else
      OPENFLARE_ENABLE_STANDALONE_CONTAINERS=0
    fi
  fi
  if ! input_is_explicit OPENFLARE_ENABLE_BUILDS; then
    OPENFLARE_ENABLE_BUILDS=$follow
  fi
}

# Called once preflight knows whether dockerd has gVisor. A bundle that only
# the fresh-install default turned on must not fail the whole install on a
# host without runsc: Containers needs runsc and Standalone needs Containers,
# so the defaulted pieces step back to off with a loud warning and the summary
# prints the one command that enables them later. Anything the operator asked
# for explicitly is left alone, so preflight still fails closed on it.
installer_skip_defaulted_apps_bundle() {
  local reason=$1
  [[ ${INSTALLER_APPS_DEFAULTED:-0} == 1 ]] || return 1
  input_is_explicit OPENFLARE_ENABLE_STANDALONE_CONTAINERS && \
    [[ ${OPENFLARE_ENABLE_STANDALONE_CONTAINERS:-0} == 1 ]] && return 1
  OPENFLARE_ENABLE_CONTAINERS=0
  input_is_explicit OPENFLARE_ENABLE_STANDALONE_CONTAINERS || OPENFLARE_ENABLE_STANDALONE_CONTAINERS=0
  input_is_explicit OPENFLARE_ENABLE_BUILDS || OPENFLARE_ENABLE_BUILDS=0
  INSTALLER_APPS_DEFAULTED=0
  INSTALLER_APPS_DEFAULT_SKIPPED=$reason
  log_warn "apps (Containers, Standalone containers, image builds) stay off: $reason; install gVisor and rerun with --reconfigure --enable-containers --enable-standalone-containers --enable-builds"
  return 0
}

installer_prompt_missing_inputs() {
  if ! installer_is_interactive; then
    local missing=()
    [[ -n ${OPENFLARE_VERSION:-} ]] || missing+=(OPENFLARE_VERSION)
    [[ -n ${OPENFLARE_BASE_DOMAIN:-} ]] || missing+=(OPENFLARE_BASE_DOMAIN)
    [[ -n ${OPENFLARE_ACME_EMAIL:-} ]] || missing+=(OPENFLARE_ACME_EMAIL)
    [[ -n ${OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN:-} ]] || missing+=(OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN)
    [[ -n ${OPENFLARE_CLOUDFLARE_DNS_API_TOKEN:-} ]] || missing+=(OPENFLARE_CLOUDFLARE_DNS_API_TOKEN)
    if ((${#missing[@]})); then
      local joined
      joined=$(printf '%s ' "${missing[@]}")
      die_input 'E_INPUT_REQUIRED' "missing required input: ${joined% }" "$INSTALLER_EXIT_NOINPUT"
    fi
    return 0
  fi

  installer_prompt_value OPENFLARE_VERSION 'Release tag' '' 0 || \
    die_input 'E_INPUT_REQUIRED' 'missing required input: OPENFLARE_VERSION' "$INSTALLER_EXIT_NOINPUT"
  installer_prompt_value OPENFLARE_BASE_DOMAIN 'Base domain' '' 0 || \
    die_input 'E_INPUT_REQUIRED' 'missing required input: OPENFLARE_BASE_DOMAIN' "$INSTALLER_EXIT_NOINPUT"

  local default_worker=${OPENFLARE_WORKER_BASE_DOMAIN:-${OPENFLARE_BASE_DOMAIN:-}}
  installer_prompt_value OPENFLARE_WORKER_BASE_DOMAIN 'Worker base domain' "$default_worker" 0 || \
    die_input 'E_INPUT_REQUIRED' 'missing required input: OPENFLARE_WORKER_BASE_DOMAIN' "$INSTALLER_EXIT_NOINPUT"

  local default_console=${OPENFLARE_CONSOLE_HOST:-}
  if [[ -z $default_console && -n ${OPENFLARE_BASE_DOMAIN:-} ]]; then
    default_console="console.${OPENFLARE_BASE_DOMAIN}"
  fi
  installer_prompt_value OPENFLARE_CONSOLE_HOST 'Console host' "$default_console" 0 || \
    die_input 'E_INPUT_REQUIRED' 'missing required input: OPENFLARE_CONSOLE_HOST' "$INSTALLER_EXIT_NOINPUT"

  local default_email=''
  if [[ -n ${OPENFLARE_BASE_DOMAIN:-} ]]; then
    default_email="admin@${OPENFLARE_BASE_DOMAIN}"
  fi
  installer_prompt_value OPENFLARE_ACME_EMAIL 'ACME email' "$default_email" 0 || \
    die_input 'E_INPUT_REQUIRED' 'missing required input: OPENFLARE_ACME_EMAIL' "$INSTALLER_EXIT_NOINPUT"

  installer_prompt_value OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN 'Cloudflare Zone Read token' '' 1 || \
    die_input 'E_INPUT_REQUIRED' 'missing required input: OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN' "$INSTALLER_EXIT_NOINPUT"
  installer_prompt_value OPENFLARE_CLOUDFLARE_DNS_API_TOKEN 'Cloudflare DNS Edit token' '' 1 || \
    die_input 'E_INPUT_REQUIRED' 'missing required input: OPENFLARE_CLOUDFLARE_DNS_API_TOKEN' "$INSTALLER_EXIT_NOINPUT"

  if [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]]; then
    local default_registry=${PLANE_BUILD_REGISTRY_HOST:-}
    if [[ -z $default_registry && -n ${OPENFLARE_WORKER_BASE_DOMAIN:-} ]]; then
      default_registry="registry.${OPENFLARE_WORKER_BASE_DOMAIN}"
    fi
    installer_prompt_value PLANE_BUILD_REGISTRY_HOST 'Build registry host' "$default_registry" 0 || \
      die_input 'E_INPUT_REQUIRED' 'missing required input: PLANE_BUILD_REGISTRY_HOST' "$INSTALLER_EXIT_NOINPUT"
  fi
}
