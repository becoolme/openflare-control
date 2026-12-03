# shellcheck shell=bash
# Installer orchestration.

if [[ -n ${OPENFLARE_INSTALL_FLOW_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_FLOW_SH=1

assert_requested_feature_hooks() {
  # The gitdeploy service contract is wired in this installer build. Supply-chain
  # availability of the artifact-capable CLI pin is enforced by the release image
  # build/pull path, not by pretending the compose/runner integration is absent.
  return 0
}

finish_stage() {
  local stage=$1
  integration_gaps_fail
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run complete: $stage (no host changes)"
  else
    log_info "stage complete: $stage"
  fi
  exit 0
}

print_install_summary() {
  integration_gaps_fail
  printf 'Console: https://%s\n' "$OPENFLARE_CONSOLE_HOST"
  printf 'User: admin\n'
  printf 'Password variable: CONSOLE_AUTH_PASSWORD in %s\n' "$OPENFLARE_ENV_FILE"
  printf 'Worker base: *.%s\n' "$OPENFLARE_WORKER_BASE_DOMAIN"
  if [[ $INSTALLER_DNS_CHECK_SKIPPED == 1 ]]; then
    printf 'DNS_CHECK_SKIPPED\n'
  fi
  if [[ ${INSTALLER_EDGE_CHECK_ORIGIN_ONLY:-0} == 1 ]]; then
    printf 'EDGE_CHECK_ORIGIN_ONLY\n'
  fi
  if [[ -n ${INSTALLER_EDGE_PROBE_RESIDUAL:-} ]]; then
    printf 'EDGE_PROBE_RESIDUAL: %s\n' "$INSTALLER_EDGE_PROBE_RESIDUAL"
  fi
}

# Concurrent installer invocations (two operator sessions, or an operator
# racing a reconfigure) interleave .env writes, secret generation, and compose
# mutations into a state neither run intended. mkdir is the portable atomic
# primitive — flock does not exist on macOS dev hosts — and the lock directory
# lives inside the config root so independent installations never block each
# other. A stale lock whose pid is gone is reclaimed; a live holder fails the
# second run before any mutation.
INSTALLER_LOCK_DIR=''

installer_acquire_install_lock() {
  local lockpath="$OPENFLARE_CONFIG_ROOT/.install.lock"
  local staging="$lockpath.$$.tmp"
  local holder_pid='' attempt

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    # Dry-run promises no host changes, and a mutation-free run has nothing
    # to protect: creating the config root or a lock file would itself break
    # that promise on a fresh host. The check stays read-only — a lock held
    # by a live installer still fails the run, because a plan drawn from
    # state a concurrent mutation is rewriting is no plan at all — but a
    # stale lock is left in place rather than reclaimed.
    if [[ -d $lockpath ]]; then
      holder_pid=$(cat "$lockpath/pid" 2>/dev/null || printf '')
    elif [[ -e $lockpath ]]; then
      holder_pid=$(cat "$lockpath" 2>/dev/null || printf '')
    fi
    if [[ $holder_pid =~ ^[0-9]+$ ]] && kill -0 "$holder_pid" 2>/dev/null; then
      die_input 'E_INSTALL_LOCK' "another installer run (pid $holder_pid) holds $lockpath; wait for it to finish before rehearsing a plan"
    fi
    log_verbose 'dry-run: read-only install lock check complete'
    return 0
  fi

  if ! mkdir -p -- "$OPENFLARE_CONFIG_ROOT" 2>/dev/null; then
    # Permission problems surface with proper errors in prepare_config_layout;
    # a lock we cannot create must not mask the real failure here.
    log_verbose "install lock unavailable: cannot create $OPENFLARE_CONFIG_ROOT"
    return 0
  fi

  for attempt in 1 2; do
    # Atomic publish: the hard link creation is the single operation that both
    # claims the lock and publishes the holder pid. A peer either observes the
    # fully populated lock or no lock at all — there is no window in which the
    # lock exists without its owner, so an initializing holder can never be
    # mistaken for a stale one.
    # The directory guard matters: ln into an existing directory target
    # succeeds by creating the link INSIDE it, which would both steal the lock
    # under a live legacy holder and leave the stale layout in place.
    if [[ ! -d $lockpath ]] && printf '%s\n' "$$" >"$staging" 2>/dev/null && ln -- "$staging" "$lockpath" 2>/dev/null; then
      rm -f -- "$staging" 2>/dev/null || true
      INSTALLER_LOCK_DIR=$lockpath
      return 0
    fi
    rm -f -- "$staging" 2>/dev/null || true

    if [[ -d $lockpath ]]; then
      # Legacy layout: the pid lived inside the directory.
      holder_pid=$(cat "$lockpath/pid" 2>/dev/null || printf '')
    else
      holder_pid=$(cat "$lockpath" 2>/dev/null || printf '')
    fi
    if [[ $holder_pid =~ ^[0-9]+$ ]] && kill -0 "$holder_pid" 2>/dev/null; then
      die_input 'E_INSTALL_LOCK' "another installer run (pid $holder_pid) holds $lockpath; wait for it to finish or remove the lock after verifying it exited"
    fi
    if ((attempt == 1)); then
      log_verbose "reclaiming stale install lock at $lockpath"
      # Current layout is a plain file; the pre-hardening layout was a
      # directory holding a pid file. Reclaim either, never recursively.
      if [[ -d $lockpath ]]; then
        rm -f -- "$lockpath/pid" 2>/dev/null || true
        rmdir -- "$lockpath" 2>/dev/null || {
          die_input 'E_INSTALL_LOCK' "cannot reclaim stale install lock at $lockpath; remove it manually after verifying no installer is running"
        }
      else
        rm -f -- "$lockpath" 2>/dev/null || {
          die_input 'E_INSTALL_LOCK' "cannot reclaim stale install lock at $lockpath; remove it manually after verifying no installer is running"
        }
      fi
    fi
  done

  die_input 'E_INSTALL_LOCK' "cannot acquire install lock at $lockpath"
}

installer_main() {
  installer_init_core
  installer_init_defaults
  installer_parse_args "$@"
  installer_resolve_derived_paths
  installer_acquire_install_lock
  legacy_checkout_env_migration_hook
  validate_existing_env_keys_or_die
  reconfigure_load_existing_nonsecrets
  load_existing_cloudflare_tokens
  installer_prompt_missing_inputs
  validate_input_configuration
  preflight_platform_gate

  if [[ $INSTALLER_SKIP_DNS_CHECK == 1 ]]; then
    INSTALLER_DNS_CHECK_SKIPPED=1
  fi

  assert_requested_feature_hooks
  if [[ $INSTALLER_RECONFIGURE == 1 && -n ${INSTALLER_STORED_OPENFLARE_VERSION:-} && \
        $OPENFLARE_VERSION != "$INSTALLER_STORED_OPENFLARE_VERSION" ]]; then
    integration_gap \
      'installer-driven release upgrade and updater reconcile' \
      'M5' \
      "stored version is $INSTALLER_STORED_OPENFLARE_VERSION, requested $OPENFLARE_VERSION"
  fi

  # Full installation must fail before checkout, Docker installation, or any
  # other host mutation when mandatory integration contracts are absent. In
  # dry-run these hooks are recorded and the plan continues so all gaps can be
  # enumerated without changing the host.
  if [[ $INSTALLER_STAGE == install ]]; then
    assert_full_install_integrations
  fi
  preflight_all
  detect_public_ipv4
  validate_public_ipv4_or_die "$OPENFLARE_PUBLIC_IPV4"
  cloudflare_validate_and_verify
  if [[ $INSTALLER_STAGE == preflight || $INSTALLER_STAGE == configure || $INSTALLER_STAGE == install ]]; then
    cloudflare_zone_records_ssl_hook
  fi
  if [[ $INSTALLER_STAGE == preflight || $INSTALLER_STAGE == install ]]; then
    dns_validation_hook
  fi

  if [[ $INSTALLER_STAGE == preflight ]]; then
    finish_stage preflight
  fi

  ensure_exact_release_checkout
  if [[ $INSTALLER_STAGE == install ]]; then
    release_assert_m3_template_inputs
  fi
  if [[ $INSTALLER_STAGE == checkout ]]; then
    finish_stage checkout
  fi

  prepare_config_layout
  write_env_configuration
  if [[ $INSTALLER_STAGE == configure ]]; then
    finish_stage configure
  fi

  render_traefik_configuration
  compose_run_install_or_die
  print_install_summary
}
