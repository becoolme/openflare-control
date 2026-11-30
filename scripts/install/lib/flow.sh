# shellcheck shell=bash
# Installer orchestration.

if [[ -n ${OPENFLARE_INSTALL_FLOW_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_FLOW_SH=1

assert_requested_feature_hooks() {
  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY == 1 ]]; then
    integration_gap \
      'GitHub push auto-deploy git-runner/build execution integration' \
      'M6' \
      'webhook ingress preparation exists, but this build has no safe git-runner or isolated build service; OPENFLARE_ENABLE_GIT_DEPLOY=1 remains fail-closed'
  fi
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

installer_main() {
  installer_init_core
  installer_init_defaults
  installer_parse_args "$@"
  installer_resolve_derived_paths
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
