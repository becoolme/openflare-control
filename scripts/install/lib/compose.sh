# shellcheck shell=bash
# Docker Compose validation, startup, digest recording, and failure diagnostics.

if [[ -n ${OPENFLARE_INSTALL_COMPOSE_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_COMPOSE_SH=1

compose_export_secret_environment() {
  local key var_name value
  for key in "${INSTALLER_SECRET_KEY_LIST[@]}"; do
    var_name="SECRET_$key"
    value=${!var_name:-}
    [[ -n $value ]] || continue
    export "$key=$value"
  done
}

compose_command() {
  local compose_file="$OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.yml"
  local -a cmd=(docker compose --env-file "$OPENFLARE_ENV_FILE" -f "$compose_file" --profile tls)

  if [[ $OPENFLARE_ENABLE_UPDATER == 1 ]]; then
    cmd+=(--profile update)
  fi
  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY == 1 ]]; then
    cmd+=(--profile gitdeploy)
  fi

  compose_export_secret_environment
  "${cmd[@]}" "$@"
}

compose_validate_static_or_die() {
  local out err images image found_plane=0
  out="$INSTALLER_TMPDIR/compose-config.yml"
  err="$INSTALLER_TMPDIR/compose-config.err"

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info 'dry-run: would run docker compose config validation'
    return 0
  fi

  if ! compose_command config >"$out" 2>"$err"; then
    print_file_tail_sanitized "$err" 80 >&2
    die_unavailable 'E_COMPOSE_CONFIG' 'docker compose static validation failed'
  fi

  if grep -Eq '\$\{|<cloudflare-ip-range>|REPLACE_ME' "$out"; then
    die_input 'E_COMPOSE_CONFIG' 'compose rendering contains an unresolved placeholder'
  fi
  if grep -q 'api.invalid' "$out"; then
    die_input 'E_COMPOSE_CONFIG' 'compose rendering still contains api.invalid'
  fi
  if grep -Eq 'Host\(`?localhost`?\).*cert[Rr]esolver|cert[Rr]esolver.*Host\(`?localhost`?\)' "$out"; then
    die_input 'E_COMPOSE_CONFIG' 'compose rendering contains localhost with an ACME cert resolver'
  fi
  if grep -Eq 'PathPrefix\(`?/`?\)' "$out"; then
    die_input 'E_COMPOSE_CONFIG' 'compose rendering contains a PathPrefix(/) tenant catch-all'
  fi
  if grep -q -- '--providers.docker' "$out"; then
    die_input 'E_COMPOSE_CONFIG' 'compose rendering still enables the Traefik Docker provider'
  fi

  if ! images=$(compose_command config --images 2>"$err"); then
    print_file_tail_sanitized "$err" 40 >&2
    die_unavailable 'E_COMPOSE_CONFIG' 'unable to list compose images'
  fi
  while IFS= read -r image; do
    case $image in
      *openflare-plane:"$OPENFLARE_VERSION") found_plane=1 ;;
    esac
  done <<<"$images"
  if [[ $found_plane != 1 ]]; then
    die_input 'E_COMPOSE_CONFIG' "compose images do not include openflare-plane:$OPENFLARE_VERSION"
  fi

  log_verbose 'docker compose static validation passed'
}

compose_pull_images_or_die() {
  local err
  err="$INSTALLER_TMPDIR/compose-pull.err"
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info 'dry-run: would pull compose images'
    return 0
  fi
  if ! compose_command pull >"$INSTALLER_TMPDIR/compose-pull.out" 2>"$err"; then
    print_file_tail_sanitized "$err" 80 >&2
    compose_print_failure_diagnostics
    die_unavailable 'E_COMPOSE_PULL' 'image pull failed'
  fi
}

compose_record_image_digests_or_die() {
  local images image digest content='' err
  err="$INSTALLER_TMPDIR/image-digests.err"

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would record image digests in $OPENFLARE_CONFIG_ROOT/image-digests.txt"
    return 0
  fi

  if ! images=$(compose_command config --images 2>"$err"); then
    print_file_tail_sanitized "$err" 40 >&2
    die_unavailable 'E_IMAGE_DIGEST' 'unable to list compose images for digest recording'
  fi

  while IFS= read -r image; do
    [[ -n $image ]] || continue
    digest=$(docker image inspect "$image" --format '{{if .RepoDigests}}{{index .RepoDigests 0}}{{end}}' 2>/dev/null || true)
    if [[ -z $digest ]]; then
      die_unavailable 'E_IMAGE_DIGEST' "no repository digest recorded for image: $image"
    fi
    content+="$image $digest"$'\n'
  done <<<"$images"

  [[ -n $content ]] || die_unavailable 'E_IMAGE_DIGEST' 'compose image list was empty'
  atomic_write_text "$OPENFLARE_CONFIG_ROOT/image-digests.txt" 0644 "$content"
}

compose_up_or_die() {
  local err
  err="$INSTALLER_TMPDIR/compose-up.err"
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info 'dry-run: would start the compose stack'
    return 0
  fi
  if ! compose_command up -d --wait >"$INSTALLER_TMPDIR/compose-up.out" 2>"$err"; then
    print_file_tail_sanitized "$err" 100 >&2
    compose_print_failure_diagnostics
    die_unavailable 'E_COMPOSE_UP' 'compose startup failed'
  fi
}

compose_container_for_service() {
  local service=$1
  docker ps -a \
    --filter label=com.docker.compose.project=openflare-all-in-one \
    --filter "label=com.docker.compose.service=$service" \
    --format '{{.Names}}' 2>/dev/null | head -n 1
}

compose_service_ready() {
  local service=$1
  local container state health
  container=$(compose_container_for_service "$service")
  [[ -n $container ]] || return 1
  state=$(docker inspect --format '{{.State.Status}}' "$container" 2>/dev/null) || return 1
  health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$container" 2>/dev/null || true)

  if [[ -n $health ]]; then
    [[ $health == healthy ]]
  else
    [[ $state == running ]]
  fi
}

compose_assert_cell_init_or_die() {
  local container exit_code status attempt
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    return 0
  fi

  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    container=$(compose_container_for_service cell-init)
    if [[ -z $container ]]; then
      compose_print_failure_diagnostics
      die_unavailable 'E_CELL_INIT' 'cell-init container was not created'
    fi
    status=$(docker inspect --format '{{.State.Status}}' "$container" 2>/dev/null || printf 'missing')
    exit_code=$(docker inspect --format '{{.State.ExitCode}}' "$container" 2>/dev/null || printf 'missing')
    if [[ $status == exited ]]; then
      break
    fi
    if ((attempt < 20)); then
      sleep 3
    fi
  done

  if [[ $status != exited || $exit_code != 0 ]]; then
    printf '%s\n' 'cell-init logs (tail):' >&2
    docker logs --tail 100 "$container" 2>&1 | redact_stream >&2 || true
    die_unavailable 'E_CELL_INIT' "cell-init status=$status exit=$exit_code"
  fi
}

compose_assert_service_health_or_die() {
  local -a services=(postgres plane vrt-host console traefik)
  local service attempt pending

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    return 0
  fi

  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    pending=''
    for service in "${services[@]}"; do
      if ! compose_service_ready "$service"; then
        pending+="$service "
      fi
    done
    [[ -z $pending ]] && return 0
    if ((attempt < 10)); then
      sleep 3
    fi
  done

  compose_print_failure_diagnostics
  die_unavailable 'E_SERVICE_HEALTH' "service health check failed: ${pending% }"
}

compose_print_failure_diagnostics() {
  local -a services=(postgres plane cell-init vrt-host console traefik)
  local service container

  if ! command_exists docker; then
    return 0
  fi
  for service in "${services[@]}"; do
    container=$(compose_container_for_service "$service")
    [[ -n $container ]] || continue
    printf '%s\n' "--- $service logs (tail) ---" >&2
    docker logs --tail 60 "$container" 2>&1 | redact_stream >&2 || true
  done
}

compose_edge_post_check_hook() {
  integration_gap \
    'ACME-storage verification, edge HTTPS probe-worker post-check, and unknown-host verification' \
    'M3' \
    'service health may be known, but no HTTPS success is inferred without edge post-checks'
}

compose_run_install_or_die() {
  compose_validate_static_or_die
  compose_pull_images_or_die
  compose_record_image_digests_or_die
  compose_up_or_die
  compose_assert_cell_init_or_die
  compose_assert_service_health_or_die
  compose_edge_post_check_hook
}
