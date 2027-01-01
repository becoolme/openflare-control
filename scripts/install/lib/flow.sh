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


# Trust-tier transitions change the runner flag vector. The runner hashes
# those flags into every standalone instance spec, so a real flag change means
# recreation on the next reconcile. Confirm after preflight (when the effective
# fallback and quota probe are known) but before DNS, env, checkout or compose
# mutations.
standalone_confirm_trust_switch_or_die() {
  [[ ${INSTALLER_RECONFIGURE:-0} == 1 ]] || return 0
  [[ -n ${INSTALLER_STORED_TRUST_MODE:-} || -f ${OPENFLARE_ENV_FILE:-/nonexistent} ]] || return 0

  local stored=${INSTALLER_STORED_TRUST_MODE:-single-owner}
  local target=${OPENFLARE_TRUST_MODE:-single-owner}
  [[ $stored != "$target" ]] || {
    INSTALLER_TRUST_SWITCH=none
    INSTALLER_TRUST_RUNNER_FLAGS_UNCHANGED=0
    return 0
  }

  local standalone_enabled=${OPENFLARE_ENABLE_STANDALONE_CONTAINERS:-0}
  local stored_runtime=${INSTALLER_STORED_STANDALONE_RUNTIME:-runsc}
  local stored_quota=${INSTALLER_STORED_STANDALONE_ENFORCE_DISK_QUOTA:-0}
  local new_flags stored_flags reply
  new_flags=$(standalone_runner_flags_for "${OPENFLARE_STANDALONE_RUNTIME:-runsc}" "${INSTALLER_STANDALONE_ENFORCE_DISK_QUOTA:-0}")
  stored_flags=$(standalone_runner_flags_for "$stored_runtime" "$stored_quota")
  INSTALLER_TRUST_RUNNER_FLAGS_UNCHANGED=0
  [[ $new_flags == "$stored_flags" ]] && INSTALLER_TRUST_RUNNER_FLAGS_UNCHANGED=1

  if [[ $target == shared ]]; then
    INSTALLER_TRUST_SWITCH=tightening
    log_warn "trust mode change: $stored -> shared tightens Standalone container isolation"
    if [[ $standalone_enabled != 1 ]]; then
      log_info 'Standalone containers are disabled, so no application recreation is needed for this switch'
    elif ((INSTALLER_TRUST_RUNNER_FLAGS_UNCHANGED)); then
      log_info "effective runner flags already match the shared tier ($new_flags); no standalone app recreation is expected"
    else
      log_warn 'every standalone app will be recreated; apps with volumes will restart briefly, and images relying on kernel features gVisor lacks may fail to start'
    fi
  else
    INSTALLER_TRUST_SWITCH=loosening
    log_warn "trust mode change: $stored -> single-owner is a security downgrade"
    log_warn 'after this switch the host is no longer safe for mutually untrusted deployers'
    if [[ $standalone_enabled != 1 ]]; then
      log_info 'Standalone containers are disabled, so no application recreation is needed for this switch'
    elif ((INSTALLER_TRUST_RUNNER_FLAGS_UNCHANGED)); then
      log_info "runsc and quota enforcement remain effective ($new_flags); runner flags do not change, so no app restarts are expected"
    else
      log_warn 'every standalone app will be recreated; apps with volumes will restart briefly'
    fi
  fi

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info 'dry-run: would require confirmation for the trust mode switch'
    return 0
  fi
  if installer_is_interactive; then
    printf 'Apply trust mode change from %s to %s? type yes: ' "$stored" "$target" >/dev/tty
    IFS= read -r reply </dev/tty || reply=''
    [[ $reply == yes ]] || \
      die_input 'E_TRUST_SWITCH_CONFIRMATION' 'trust mode change was not confirmed; nothing was applied' "$INSTALLER_EXIT_NOINPUT"
    return 0
  fi
  [[ ${INSTALLER_ASSUME_YES:-0} == 1 ]] || \
    die_input 'E_TRUST_SWITCH_CONFIRMATION' 'changing --trust-mode in non-interactive mode requires --yes; nothing was applied' "$INSTALLER_EXIT_NOINPUT"
}

print_install_summary() {
  integration_gaps_fail
  printf 'Console: https://%s\n' "$OPENFLARE_CONSOLE_HOST"
  printf 'User: admin\n'
  printf 'Password variable: CONSOLE_AUTH_PASSWORD in %s\n' "$OPENFLARE_ENV_FILE"
  printf 'Worker base: *.%s\n' "$OPENFLARE_WORKER_BASE_DOMAIN"
  printf 'Trust mode: %s\n' "${OPENFLARE_TRUST_MODE:-single-owner}"
  if [[ -n ${INSTALLER_APPS_DEFAULT_SKIPPED:-} ]]; then
    printf 'Apps: off (%s). Install gVisor, then enable with: install.sh --reconfigure --enable-containers --enable-standalone-containers --enable-builds\n' \
      "$INSTALLER_APPS_DEFAULT_SKIPPED"
  elif [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]]; then
    printf 'Image builds: on (registry %s)\n' "${PLANE_BUILD_REGISTRY_HOST:-}"
  fi
  if [[ ${OPENFLARE_ENABLE_STANDALONE_CONTAINERS:-0} == 1 ]]; then
    printf 'Standalone runtime: %s\n' "${OPENFLARE_STANDALONE_RUNTIME:-runsc}"
    printf 'Standalone runner flags: %s\n' "$(standalone_runner_flags_for "${OPENFLARE_STANDALONE_RUNTIME:-runsc}" "${INSTALLER_STANDALONE_ENFORCE_DISK_QUOTA:-0}")"
    if [[ ${INSTALLER_STANDALONE_RUNTIME_FALLBACK:-0} == 1 ]]; then
      printf 'WARNING: gVisor runsc is not registered; Standalone containers use runc without a sandbox (single-owner only).\n'
    fi
    if [[ ${INSTALLER_STANDALONE_ENFORCE_DISK_QUOTA:-0} == 1 ]]; then
      printf 'Standalone disk quota: enforced\n'
    else
      printf 'WARNING: Standalone container diskMb is not enforced on this Docker data root.\n'
    fi
    if [[ ${INSTALLER_TRUST_SWITCH:-none} == loosening ]]; then
      printf 'WARNING: trust mode is now single-owner; this host is no longer safe for untrusted deployers.\n'
      if [[ ${INSTALLER_TRUST_RUNNER_FLAGS_UNCHANGED:-0} == 1 ]]; then
        printf 'Runner flags did not change; no standalone app restarts are expected from the tier switch.\n'
      fi
    elif [[ ${INSTALLER_TRUST_SWITCH:-none} == tightening && ${INSTALLER_TRUST_RUNNER_FLAGS_UNCHANGED:-0} == 0 ]]; then
      printf 'Standalone apps will be recreated by the runner because the effective runtime flags changed.\n'
    fi
    local public_tcp_address=${OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS:-}
    local public_tcp_ports=${OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS:-20000-20999}
    if [[ -n $public_tcp_address && $public_tcp_address != off ]]; then
      printf 'Public TCP: %s ports %s (allow this TCP range in the host firewall / cloud security group)\n' \
        "$public_tcp_address" "$public_tcp_ports"
    else
      printf 'Public TCP: off (enable with install.sh --reconfigure --standalone-public-tcp-address <address>)\n'
    fi
  fi
  if [[ -n ${OPENFLARE_TCP_INGRESS_PORTS:-} && ${OPENFLARE_TCP_INGRESS_PORTS:-} != off ]]; then
    printf 'Worker TCP ports: %s (allow this TCP range in the host firewall / cloud security group; turn the tcpIngress feature on in the console)\n' \
      "$OPENFLARE_TCP_INGRESS_PORTS"
  fi
  if [[ $INSTALLER_DNS_CHECK_SKIPPED == 1 ]]; then
    printf 'DNS_CHECK_SKIPPED\n'
  fi
  if [[ ${INSTALLER_EDGE_CHECK_ORIGIN_ONLY:-0} == 1 ]]; then
    printf 'EDGE_CHECK_ORIGIN_ONLY\n'
  fi
  print_host_change_backup_summary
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

# A pid existing is not proof that the installer still holds the lock: pid
# reuse can attach a stale numeric lock to an unrelated long-lived process and
# deadlock every future install. Linux /proc gives a positive process identity
# signal. A clearly unrelated process means the lock is stale; an unreadable
# or absent cmdline is ambiguous and must still fail closed rather than being
# reclaimed from under a possibly-live installer.
installer_lock_process_args_are_installer() {
  (($# > 0)) || return 1
  local argv0=$1 script_index=0 shell arg base

  base=${argv0##*/}
  case $base in
    install.sh|openflare-installer)
      return 0
      ;;
  esac

  # A shebang execution normally appears as `bash /path/install.sh` in
  # /proc/pid/cmdline; an explicit `bash scripts/install.sh` has the same
  # shape. `/usr/bin/env bash /path/install.sh` is the equivalent env form.
  # The script path must be the shell's immediate script operand. Accepting
  # the string anywhere in argv would misclassify editors and inspection
  # commands such as `vim install.sh` as lock holders.
  case $base in
    bash|sh)
      script_index=2
      ;;
    env)
      (($# >= 3)) || return 1
      shell=$2
      case ${shell##*/} in
        bash|sh) ;;
        *) return 1 ;;
      esac
      script_index=3
      ;;
    *)
      return 1
      ;;
  esac
  (($# >= script_index)) || return 1

  # Do not try to interpret the full shell option grammar. The supported
  # installer entrypoints do not use shell options; anything else is not
  # positive proof and remains foreign/ambiguous rather than being trusted.
  arg=${!script_index}
  [[ -n $arg ]] || return 1
  case $arg in
    -*)
      return 1
      ;;
  esac
  case ${arg##*/} in
    install.sh|openflare-installer)
      return 0
      ;;
  esac
  return 1
}

# Conservative inverse of positive identification: shells (or env launching a
# shell) may still be an installer even when their option grammar is outside
# the small positive shape above. They must remain ambiguous rather than being
# reclaimed as foreign. Only clearly non-shell processes are foreign evidence.
installer_lock_process_args_could_be_installer() {
  (($# > 0)) || return 1
  case ${1##*/} in
    install.sh|openflare-installer|bash|sh|env) return 0 ;;
  esac
  return 1
}

path_mtime_epoch() {
  stat -c '%Y' "$1" 2>/dev/null || stat -f '%m' "$1" 2>/dev/null
}

installer_lock_mtime_epoch() {
  local lockpath=$1
  if [[ -f $lockpath/pid ]]; then
    path_mtime_epoch "$lockpath/pid"
  else
    path_mtime_epoch "$lockpath"
  fi
}

# Positive installer identity is still not enough when the lock predates the
# process: a new installer can inherit the dead holder's pid. Compare coarse
# ages with a one-second tolerance. Missing platform data never "proves"
# reuse; it merely skips this extra signal and keeps the cmdline verdict.
installer_lock_pid_started_after_lock() {
  local pid=$1 lockpath=$2
  local lock_mtime now lock_age elapsed
  lock_mtime=$(installer_lock_mtime_epoch "$lockpath" 2>/dev/null) || return 1
  [[ $lock_mtime =~ ^[0-9]+$ ]] || return 1
  now=$(date +%s 2>/dev/null) || return 1
  [[ $now =~ ^[0-9]+$ ]] || return 1
  lock_age=$((now - lock_mtime))
  ((lock_age >= 0)) || return 1
  elapsed=$(ps -o etimes= -p "$pid" 2>/dev/null | tr -d '[:space:]') || return 1
  [[ $elapsed =~ ^[0-9]+$ ]] || return 1
  ((elapsed + 1 < lock_age))
}

installer_lock_pid_state() {
  local pid=$1
  local lockpath=${2:-}
  local arg
  local -a argv=()

  [[ $pid =~ ^[0-9]+$ ]] || {
    printf 'stale'
    return 0
  }
  if ! kill -0 "$pid" 2>/dev/null; then
    printf 'stale'
    return 0
  fi
  if [[ ! -r /proc/$pid/cmdline ]]; then
    printf 'ambiguous'
    return 0
  fi
  while IFS= read -r -d '' arg; do
    argv+=("$arg")
  done <"/proc/$pid/cmdline" 2>/dev/null
  if ((${#argv[@]} == 0)); then
    printf 'ambiguous'
    return 0
  fi
  if ! installer_lock_process_args_are_installer "${argv[@]}"; then
    if installer_lock_process_args_could_be_installer "${argv[@]}"; then
      printf 'ambiguous'
    else
      printf 'foreign'
    fi
    return 0
  fi
  if [[ -n $lockpath ]] && installer_lock_pid_started_after_lock "$pid" "$lockpath"; then
    printf 'reused'
    return 0
  fi
  printf 'installer'
}

installer_lock_contention_or_die() {
  local lockpath=$1
  local holder_pid=$2
  local holder_state=$3
  local context=$4

  case $holder_state in
    installer)
      die_input 'E_INSTALL_LOCK' "another installer run (pid $holder_pid) holds $lockpath; wait for it to finish or remove the lock after verifying it exited$context"
      ;;
    ambiguous)
      die_input 'E_INSTALL_LOCK' "lock $lockpath names live pid $holder_pid, but /proc cannot verify whether that pid is an installer; failing closed. Inspect the pid and remove the lock only after verifying no installer is running$context"
      ;;
    reused)
      # The process is installer-shaped but started after the lock timestamp.
      # That is strong evidence of pid reuse, not proof safe enough for
      # deletion: wall-clock correction or an operator-copied lock can produce
      # the same shape. Fail closed and make the human verify the holder.
      die_input 'E_INSTALL_LOCK' "lock $lockpath predates installer-shaped pid $holder_pid, consistent with pid reuse; inspect the pid and remove the lock only after verifying no installer is running$context"
      ;;
  esac
}

# Reclaim a lock already classified stale (or a foreign pid-reuse artifact)
# without the check-then-delete race an unconditional rm would leave. A
# reclaimer first takes a short-lived guard (`$lockpath.reclaim`, claimed by
# the same atomic hard-link publish as the lock itself), then re-reads the
# lock and deletes it in place only if it still names the classified pid.
# Holding the guard closes every window: no peer can remove the lockpath
# without the guard (the dead or foreign holder never releases it), and no
# peer can create it while it still exists. The lock is never moved aside,
# so a live peer's lock is never vacated — a contender delayed between
# classification and reclaim re-reads the peer's pid, leaves the lock where
# it is, and the caller's retry loop fails closed on that live holder.
installer_release_lock_reclaim_guard() {
  local guard=${INSTALLER_LOCK_RECLAIM_GUARD:-}
  [[ -n $guard ]] || return 0
  if [[ -f $guard && ! -L $guard ]] && [[ $(cat "$guard" 2>/dev/null || printf '') == "$$" ]]; then
    rm -f -- "$guard" 2>/dev/null || true
  fi
  INSTALLER_LOCK_RECLAIM_GUARD=''
}

installer_reclaim_stale_lock() {
  local lockpath=$1 holder_pid=$2
  local guard="$lockpath.reclaim"
  local guard_staging="$guard.$$.tmp"
  local guard_pid='' current_pid=''

  if [[ ! -d $guard ]] && printf '%s\n' "$$" >"$guard_staging" 2>/dev/null && ln -- "$guard_staging" "$guard" 2>/dev/null; then
    rm -f -- "$guard_staging" 2>/dev/null || true
    INSTALLER_LOCK_RECLAIM_GUARD=$guard
  else
    rm -f -- "$guard_staging" 2>/dev/null || true
    guard_pid=$(cat "$guard" 2>/dev/null || printf '')
    if [[ $guard_pid =~ ^[0-9]+$ ]] && kill -0 "$guard_pid" 2>/dev/null; then
      # A peer is mid-reclaim; the retry loop re-reads whatever it leaves.
      log_verbose "install lock at $lockpath is being reclaimed by pid $guard_pid; retrying acquisition"
      return 0
    fi
    if [[ ! -e $guard && ! -L $guard ]]; then
      log_verbose "install lock reclaim guard at $guard was released while reclaiming; retrying acquisition"
      return 0
    fi
    # The guard is only held for the few operations below, and installer
    # cleanup releases it on every exit path, so a guard naming a dead pid
    # means a reclaimer was killed outright. Removing it automatically would
    # need a guard of its own; fail closed and let the operator verify.
    die_input 'E_INSTALL_LOCK' "stale-lock reclaim guard $guard was left by an interrupted installer (pid ${guard_pid:-unknown}); verify no installer is running, then remove $guard and retry"
  fi

  if [[ -d $lockpath ]]; then
    current_pid=$(cat "$lockpath/pid" 2>/dev/null || printf '')
  elif [[ -e $lockpath || -L $lockpath ]]; then
    current_pid=$(cat "$lockpath" 2>/dev/null || printf '')
  else
    installer_release_lock_reclaim_guard
    log_verbose "install lock at $lockpath vanished while reclaiming it; retrying acquisition"
    return 0
  fi

  if [[ $current_pid != "$holder_pid" ]]; then
    # A peer reclaimed and re-acquired before this contender got the guard.
    # Its lock is live and stays exactly where it is.
    installer_release_lock_reclaim_guard
    log_verbose "install lock at $lockpath was re-acquired by pid ${current_pid:-unknown} while reclaiming it; retrying acquisition"
    return 0
  fi

  # Still the classified stale lock; delete it in place. The legacy layout is
  # emptied file-by-file and rmdir'd, never recursed.
  if [[ -d $lockpath ]]; then
    rm -f -- "$lockpath/pid" 2>/dev/null || true
    rmdir -- "$lockpath" 2>/dev/null || {
      installer_release_lock_reclaim_guard
      die_input 'E_INSTALL_LOCK' "cannot reclaim stale install lock at $lockpath; remove it manually after verifying no installer is running"
    }
  else
    rm -f -- "$lockpath" 2>/dev/null || {
      installer_release_lock_reclaim_guard
      die_input 'E_INSTALL_LOCK' "cannot reclaim stale install lock at $lockpath; remove it manually after verifying no installer is running"
    }
  fi
  installer_release_lock_reclaim_guard
}

installer_acquire_install_lock() {
  # The lock lives in the config root. Establish its shared default here
  # as well: mutation paths that never ran installer_init_defaults (the
  # ofctl commands) reach this helper with the variable possibly unset.
  installation_ensure_config_root_default
  local lockpath="$OPENFLARE_CONFIG_ROOT/.install.lock"
  local staging="$lockpath.$$.tmp"
  local holder_pid='' holder_state='' attempt

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    # Validate an existing root read-only before trusting it as the lock
    # location. Creation remains forbidden in dry-run.
    if [[ -e $OPENFLARE_CONFIG_ROOT || -L $OPENFLARE_CONFIG_ROOT ]]; then
      validate_existing_exclusive_dir_or_die "$OPENFLARE_CONFIG_ROOT" 0770 'config root' 0700
    fi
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
    if [[ -n $holder_pid ]]; then
      holder_state=$(installer_lock_pid_state "$holder_pid" "$lockpath")
      installer_lock_contention_or_die "$lockpath" "$holder_pid" "$holder_state" '; the plan would otherwise observe state being rewritten concurrently'
    fi
    log_verbose 'dry-run: read-only install lock check complete'
    return 0
  fi

  # The lock lives inside the config root, so the same exclusivity contract
  # applies before the lock file is written. A shared directory must fail here,
  # not after the installer has already dropped a lock into it.
  ensure_exclusive_dir "$OPENFLARE_CONFIG_ROOT" 0770 'config root' 0700

  # A command sequence that delegates back into the installer flow (ofctl
  # upgrade --enable-updater runs a reconfigure and then keeps mutating) must
  # hold one lock throughout. Re-entering the acquisition while this process
  # already owns the lock is a no-op, not contention with itself.
  if installer_holds_install_lock; then
    log_verbose "install lock already held by this process: $INSTALLER_LOCK_DIR"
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
    if [[ -n $holder_pid ]]; then
      holder_state=$(installer_lock_pid_state "$holder_pid" "$lockpath")
      installer_lock_contention_or_die "$lockpath" "$holder_pid" "$holder_state" ''
      if [[ $holder_state == foreign ]]; then
        log_verbose "install lock at $lockpath names live non-installer pid $holder_pid; treating it as a stale pid-reuse artifact"
      fi
    fi
    if ((attempt == 1)); then
      log_verbose "reclaiming stale install lock at $lockpath"
      installer_reclaim_stale_lock "$lockpath" "$holder_pid"
    fi
  done

  die_input 'E_INSTALL_LOCK' "cannot acquire install lock at $lockpath"
}

# The updater keeps job state in its container-internal `/state` volume by
# design, so the host installer cannot inspect job files directly. When the
# compose project's updater container is running, probe its narrow localhost
# API from inside that container instead; the probe reads the bearer token
# from the container secret and never places it in host argv. This is the
# strongest point-in-time exclusion available without updater participation in
# the installer lock: a job can still start immediately after the probe, which
# is why the remaining race is documented rather than hidden.
updater_status_probe_script() {
  cat <<'JS'
const { readFileSync } = require('node:fs')

const clean = (value) => String(value ?? '').replace(/[|\r\n\t]/g, '_') || 'unknown'

async function main() {
  const token = readFileSync('/run/secrets/openflare_updater_token', 'utf8').trim()
  if (!token) throw new Error('updater token secret is empty')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 2500)
  try {
    const response = await fetch('http://127.0.0.1:8790/v1/status', {
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(`updater status returned ${response.status}`)
    const payload = await response.json()
    if (!payload || typeof payload !== 'object' || !payload.data || typeof payload.data !== 'object') {
      throw new Error('updater status payload has an unexpected shape')
    }
    const job = payload.data.job
    if (job === null) {
      console.log('INACTIVE')
      return
    }
    if (!job || typeof job !== 'object' || typeof job.status !== 'string' || typeof job.id !== 'string') {
      throw new Error('updater job summary has an unexpected shape')
    }
    const terminal = new Set(['SUCCEEDED', 'FAILED', 'INTERRUPTED'])
    if (!terminal.has(job.status)) {
      console.log(`ACTIVE|${clean(job.status)}|${clean(job.id)}|${clean(job.targetVersion)}`)
    } else if (job.status === 'INTERRUPTED' && !job.interruptionAcknowledgedAt) {
      console.log(`INTERRUPTED|${clean(job.id)}|${clean(job.targetVersion)}`)
    } else {
      console.log('INACTIVE')
    }
  } finally {
    clearTimeout(timer)
  }
}

main().catch(() => process.exit(2))
JS
}

updater_query_job_state() {
  local container=$1
  local script
  script=$(updater_status_probe_script)
  installer_controlled_docker exec "$container" node -e "$script" 2>/dev/null | head -n 1
}

updater_state_unknown_or_die() {
  local container=$1
  local reason=$2
  die_unavailable 'E_UPDATER_STATE_UNKNOWN' \
    "updater container $container is running but its job state cannot be verified ($reason); refusing installer mutation because an update may be active. Retry when the updater is healthy, or stop it only after independently verifying that no update job is active"
}

installer_updater_exclusion_check() {
  local container state line status job_id target

  if ! command_exists docker; then
    log_verbose 'updater exclusion: docker is absent, so no updater container can be running'
    return 0
  fi

  container=$(compose_container_for_service updater)
  if [[ -z $container ]]; then
    log_verbose 'updater exclusion: no updater container in the openflare-all-in-one project'
    return 0
  fi

  state=$(installer_controlled_docker inspect --format '{{.State.Status}}' "$container" 2>/dev/null || printf 'unknown')
  case $state in
    running)
      ;;
    restarting)
      updater_state_unknown_or_die "$container" 'container is restarting'
      ;;
    unknown)
      updater_state_unknown_or_die "$container" 'container state cannot be inspected'
      ;;
    *)
      log_verbose "updater exclusion: updater container $container is $state"
      return 0
      ;;
  esac

  if ! line=$(updater_query_job_state "$container"); then
    updater_state_unknown_or_die "$container" 'status API probe failed'
  fi
  case $line in
    INACTIVE)
      log_verbose "updater exclusion: updater container $container reports no active job"
      return 0
      ;;
    ACTIVE\|*)
      IFS='|' read -r _ status job_id target <<<"$line"
      die_input 'E_UPDATER_ACTIVE' \
        "updater job $job_id targeting $target is $status in container $container; wait for it to finish and inspect the result before running the installer"
      ;;
    INTERRUPTED\|*)
      IFS='|' read -r _ job_id target <<<"$line"
      die_input 'E_UPDATER_INTERRUPTED' \
        "updater job $job_id targeting $target is INTERRUPTED and unacknowledged; inspect/repair the deployment and acknowledge the interruption through the updater before running the installer"
      ;;
    *)
      updater_state_unknown_or_die "$container" 'status API probe returned an unrecognized result'
      ;;
  esac
}


repair_env_value_or_die() {
  local key=$1 default=$2 rc
  if dotenv_get "$OPENFLARE_ENV_FILE" "$key"; then
    printf '%s' "$DOTENV_VALUE"
    return 0
  else
    rc=$?
  fi
  [[ $rc == 1 ]] || die_input 'E_ENV_FILE' "$OPENFLARE_ENV_FILE contains duplicate active $key entries"
  printf '%s' "$default"
}

repair_truthy() {
  case ${1:-} in
    1|true|yes) return 0 ;;
    *) return 1 ;;
  esac
}

repair_profile_present() {
  local needle=$1 csv=$2 part
  local -a repair_profile_parts
  IFS=',' read -r -a repair_profile_parts <<<"$csv"
  for part in "${repair_profile_parts[@]}"; do
    part=${part//[[:space:]]/}
    [[ $part == "$needle" ]] && return 0
  done
  return 1
}

repair_compose_command() {
  local target=$1
  shift

  # Reuse the exact installation resolver the operator CLI and the updater
  # use: base compose file, Containers/Standalone overlays in that order, and
  # the update profile plus the Containers profile when the overlay is on.
  INSTALLATION_INSTALL_DIR=$OPENFLARE_INSTALL_DIR
  INSTALLATION_ENV_FILE=$OPENFLARE_ENV_FILE
  INSTALLATION_ENABLE_CONTAINERS=$REPAIR_CONTAINERS_ENABLED
  INSTALLATION_ENABLE_STANDALONE_CONTAINERS=$REPAIR_STANDALONE_CONTAINERS_ENABLED
  INSTALLATION_PROFILES=update
  installation_resolve_overlays_or_die
  installation_compose_argv
  if [[ -n ${REPAIR_UPDATER_COMPOSE_OVERRIDE:-} ]]; then
    INSTALLATION_COMPOSE_ARGS+=(-f "$REPAIR_UPDATER_COMPOSE_OVERRIDE")
  fi

  (
    export OPENFLARE_IMAGE_TAG=$target
    installation_compose_exec 'OPENFLARE_IMAGE_TAG' "$@"
  )
}

repair_yaml_single_quote() {
  # YAML single-quoted strings escape a quote by doubling it. Compose
  # interpolation still applies inside YAML quotes, so escape `$` as `$$` too.
  # Paths reaching this helper have already been validated as absolute and
  # newline-free.
  printf '%s' "$1" | sed -e 's/\$/$$/g' -e "s/'/''/g"
}

repair_docker_socket_gid_or_die() {
  local recorded socket gid
  recorded=$(repair_env_value_or_die OF_DOCKER_SOCKET_GID '')
  if [[ -n $recorded ]]; then
    if [[ ! $recorded =~ ^(0|[1-9][0-9]{0,9})$ ]] || ((10#$recorded > 4294967294)); then
      die_input 'E_REPAIR_UPDATER_INPUT' "OF_DOCKER_SOCKET_GID in the env file is not a numeric group id: $recorded"
    fi
    printf '%s' "$recorded"
    return 0
  fi

  socket=${INSTALLER_DOCKER_SOCKET_PATH:-/var/run/docker.sock}
  [[ -S $socket ]] || \
    die_unavailable 'E_REPAIR_UPDATER_DOCKER_SOCKET' "cannot repair the updater without the local Docker socket at $socket"
  gid=$(stat -L -c %g "$socket" 2>/dev/null || stat -L -f %g "$socket" 2>/dev/null || true)
  [[ $gid =~ ^[0-9]+$ ]] || \
    die_unavailable 'E_REPAIR_UPDATER_DOCKER_SOCKET' "cannot read the group id of $socket"
  printf '%s' "$gid"
}

repair_write_compose_override_or_die() {
  local socket_gid install_dir config_root env_file override
  socket_gid=$(repair_docker_socket_gid_or_die)
  install_dir=$(repair_yaml_single_quote "$OPENFLARE_INSTALL_DIR")
  config_root=$(repair_yaml_single_quote "$OPENFLARE_CONFIG_ROOT")
  env_file=$(repair_yaml_single_quote "$OPENFLARE_ENV_FILE")
  override="$INSTALLER_TMPDIR/repair-updater-compose.yml"

  # The pre-#2000 compose model mounts the checkout at /openflare and grants
  # neither the Docker socket group nor the state group. The replacement
  # updater image is unprivileged and expects the checkout at the same
  # absolute path the daemon uses. This temporary override affects only the
  # repair invocations; it never edits the installed checkout or env pin.
  cat >"$override" <<EOF_REPAIR_OVERRIDE
services:
  updater:
    cap_drop: ['ALL']
    security_opt: ['no-new-privileges:true']
    group_add: ['$socket_gid', '10002']
    environment:
      OPENFLARE_REPO_DIR: '$install_dir'
      OPENFLARE_ENV_FILE: '$env_file'
      OPENFLARE_CONFIG_ROOT: '$config_root'
    volumes:
      - type: bind
        source: '$install_dir'
        target: '$install_dir'
      - type: bind
        source: '$config_root'
        target: '$config_root'
EOF_REPAIR_OVERRIDE
  chmod 0600 "$override" || \
    die_unavailable 'E_REPAIR_UPDATER_COMPOSE' "unable to chmod updater repair compose override: $override"
  REPAIR_UPDATER_COMPOSE_OVERRIDE=$override
}

repair_normalize_updater_storage_or_die() {
  local image=$1
  local out="$INSTALLER_TMPDIR/repair-updater-storage.out"
  local err="$INSTALLER_TMPDIR/repair-updater-storage.err"

  # The target updater image carries the same storage-init implementation the
  # target compose runs. Execute only its updater-repair subset as a fixed,
  # offline one-shot before recreating the service: config root, checkout and
  # updater-state are the three legacy root-owned trees the unprivileged
  # updater must traverse. The helper has no network, no Docker socket and no
  # host filesystem beyond those mounts.
  if ! installer_controlled_docker run --rm \
    --pull never \
    --network none \
    --user 0:0 \
    --cap-drop ALL \
    --cap-add CHOWN \
    --cap-add DAC_OVERRIDE \
    --cap-add DAC_READ_SEARCH \
    --cap-add FOWNER \
    --security-opt no-new-privileges:true \
    --read-only \
    --tmpfs /tmp:rw,nosuid,nodev,noexec,size=16m \
    --mount "type=bind,source=$OPENFLARE_INSTALL_DIR,target=/checkout" \
    --mount "type=bind,source=$OPENFLARE_CONFIG_ROOT,target=/config-root" \
    --mount 'type=volume,source=openflare-all-in-one_updater-state,target=/state' \
    --entrypoint node \
    "$image" /app/lib/storage-init.mjs --updater-repair >"$out" 2>"$err"; then
    print_file_tail_sanitized "$err" 80 >&2
    die_unavailable 'E_REPAIR_UPDATER_STORAGE' \
      "unable to normalize legacy updater storage using $image; the updater was not recreated. Use a release whose updater image ships the storage repair helper, or upgrade through the normal updater path"
  fi
  print_file_tail_sanitized "$out" 20
  print_file_tail_sanitized "$err" 20 >&2
}

repair_wait_for_updater_or_die() {
  local container state health attempt
  for attempt in $(seq 1 30); do
    container=$(compose_container_for_service updater)
    if [[ -n $container ]]; then
      state=$(installer_controlled_docker inspect --format '{{.State.Status}}' "$container" 2>/dev/null || printf 'unknown')
      health=$(installer_controlled_docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$container" 2>/dev/null || true)
      if [[ $health == healthy || ( -z $health && $state == running ) ]]; then
        printf '%s' "$container"
        return 0
      fi
    fi
    sleep 2
  done
  die_unavailable 'E_REPAIR_UPDATER_HEALTH' 'recreated updater did not become healthy within 60 seconds'
}

installer_repair_updater_or_die() {
  local target embedded profiles updater_enabled containers_flag standalone_flag registry
  local stored_install_dir stored_config_root stored_env_file container image expected err services
  local platforms running_platform='' platform_manifest='' platform_config='' platform_record=''

  [[ ${INSTALLER_RECONFIGURE:-0} != 1 ]] || \
    die_usage 'E_REPAIR_UPDATER_INPUT' '--repair-updater cannot be combined with --reconfigure'

  embedded=${OPENFLARE_INSTALLER_RELEASE_TAG:-dev}
  if [[ $embedded != dev ]]; then
    if [[ -n ${OPENFLARE_VERSION:-} && $OPENFLARE_VERSION != "$embedded" ]]; then
      die_input 'E_REPAIR_UPDATER_TARGET' \
        "this installer repairs the updater to its embedded release $embedded; refusing mismatched requested target $OPENFLARE_VERSION"
    fi
    target=$embedded
  else
    target=${OPENFLARE_VERSION:-}
  fi
  [[ -n $target && $target != dev ]] || \
    die_input 'E_REPAIR_UPDATER_TARGET' 'repair target is unknown; use a release-packaged install.sh or pass --release-tag in a development checkout'
  validate_release_tag_or_die "$target"
  OPENFLARE_VERSION=$target

  [[ ! -L $OPENFLARE_ENV_FILE ]] || die_input 'E_CONFIG_PATH' "refusing symlink env file: $OPENFLARE_ENV_FILE"
  [[ -f $OPENFLARE_ENV_FILE && -r $OPENFLARE_ENV_FILE ]] || \
    die_input 'E_REPAIR_UPDATER_ENV' "existing installation env file is not readable: $OPENFLARE_ENV_FILE"

  stored_install_dir=$(repair_env_value_or_die OPENFLARE_INSTALL_DIR "$OPENFLARE_INSTALL_DIR")
  stored_config_root=$(repair_env_value_or_die OPENFLARE_CONFIG_ROOT "$OPENFLARE_CONFIG_ROOT")
  stored_env_file=$(repair_env_value_or_die OPENFLARE_ENV_FILE "$OPENFLARE_ENV_FILE")
  [[ $stored_env_file == "$OPENFLARE_ENV_FILE" ]] || \
    die_input 'E_REPAIR_UPDATER_ENV' "env file location mismatch: reading $OPENFLARE_ENV_FILE, but it declares OPENFLARE_ENV_FILE=$stored_env_file"
  [[ $stored_config_root == "$OPENFLARE_CONFIG_ROOT" ]] || \
    die_input 'E_REPAIR_UPDATER_ENV' "config root mismatch: using $OPENFLARE_CONFIG_ROOT, but env declares OPENFLARE_CONFIG_ROOT=$stored_config_root"
  OPENFLARE_INSTALL_DIR=$stored_install_dir
  validate_absolute_env_path_or_die OPENFLARE_INSTALL_DIR "$OPENFLARE_INSTALL_DIR"
  validate_absolute_env_path_or_die OPENFLARE_CONFIG_ROOT "$OPENFLARE_CONFIG_ROOT"
  validate_absolute_env_path_or_die OPENFLARE_ENV_FILE "$OPENFLARE_ENV_FILE"
  [[ -d $OPENFLARE_INSTALL_DIR && ! -L $OPENFLARE_INSTALL_DIR ]] || \
    die_input 'E_REPAIR_UPDATER_CHECKOUT' "release checkout is not a real directory: $OPENFLARE_INSTALL_DIR"
  [[ -f $OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.yml ]] || \
    die_input 'E_REPAIR_UPDATER_COMPOSE' "release checkout has no docker-compose.all-in-one.yml: $OPENFLARE_INSTALL_DIR"

  profiles=$(repair_env_value_or_die COMPOSE_PROFILES '')
  updater_enabled=$(repair_env_value_or_die OPENFLARE_ENABLE_UPDATER '')
  if ! repair_truthy "$updater_enabled" && ! repair_profile_present update "$profiles"; then
    die_input 'E_REPAIR_UPDATER_DISABLED' 'this installation does not have the updater enabled; refusing to create it implicitly'
  fi

  containers_flag=$(repair_env_value_or_die OPENFLARE_ENABLE_CONTAINERS '')
  standalone_flag=$(repair_env_value_or_die OPENFLARE_ENABLE_STANDALONE_CONTAINERS '')
  REPAIR_CONTAINERS_ENABLED=0
  if repair_truthy "$containers_flag" || repair_profile_present containers "$profiles"; then
    REPAIR_CONTAINERS_ENABLED=1
  fi
  REPAIR_STANDALONE_CONTAINERS_ENABLED=0
  if [[ $REPAIR_CONTAINERS_ENABLED == 1 ]] && repair_truthy "$standalone_flag"; then
    REPAIR_STANDALONE_CONTAINERS_ENABLED=1
  fi

  registry=$(repair_env_value_or_die OPENFLARE_REGISTRY 'ghcr.io/becoolme')
  [[ $registry =~ ^[a-z0-9][a-z0-9./_-]*$ ]] || \
    die_input 'E_REPAIR_UPDATER_INPUT' "invalid OpenFlare registry in env: $registry"
  image="$registry/openflare-updater:$target"

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would verify, pull, normalize legacy updater storage and recreate only the updater as $image"
    return 0
  fi

  command_exists docker || die_unavailable 'E_PREFLIGHT_DEPENDENCY' 'docker is required for updater repair'
  command_exists curl || die_unavailable 'E_PREFLIGHT_DEPENDENCY' 'curl is required to download updater digest evidence'

  installer_updater_exclusion_check

  REPAIR_UPDATER_COMPOSE_OVERRIDE=''
  repair_write_compose_override_or_die

  err="$INSTALLER_TMPDIR/repair-updater-config.err"
  if ! services=$(repair_compose_command "$target" config --services 2>"$err"); then
    print_file_tail_sanitized "$err" 60 >&2
    die_unavailable 'E_REPAIR_UPDATER_COMPOSE' 'unable to validate the updater repair compose model'
  fi
  if ! printf '%s\n' "$services" | grep -Fqx updater; then
    die_input 'E_REPAIR_UPDATER_COMPOSE' 'the updater service is absent from the compose model'
  fi

  # Repair reuses the existing checkout rather than resolving the target tag,
  # so the signed commit binding does not apply to it; signature verification
  # of the digest evidence itself is unchanged.
  compose_fetch_release_image_digests_or_die --skip-commit-binding
  expected=$(compose_expected_digest_for_image_or_die "$image" "$INSTALLER_TMPDIR/release-image-digests.txt")
  platforms=$(compose_release_platforms "$INSTALLER_TMPDIR/release-image-digests.txt")
  if [[ -n $platforms ]]; then
    running_platform=$(compose_running_platform_or_die)
    case ",$platforms," in
      *",$running_platform,"*) ;;
      *) die_unavailable 'E_IMAGE_DIGEST' "release image digest evidence does not support the running platform $running_platform (supported: $platforms)" ;;
    esac
    platform_record=$(compose_release_platform_digest_for_image_or_die \
      "$running_platform" "$(compose_image_repo_name "$image")" \
      "$INSTALLER_TMPDIR/release-image-digests.txt")
    platform_manifest=${platform_record%% *}
    platform_config=${platform_record#* }
  fi

  err="$INSTALLER_TMPDIR/repair-updater-pull.err"
  if ! repair_compose_command "$target" pull updater >"$INSTALLER_TMPDIR/repair-updater-pull.out" 2>"$err"; then
    print_file_tail_sanitized "$err" 80 >&2
    die_unavailable 'E_REPAIR_UPDATER_PULL' "unable to pull $image"
  fi
  compose_verify_first_party_image_digest_or_die \
    "$image" "$expected" "$platform_manifest" "$platform_config" "$running_platform"

  repair_normalize_updater_storage_or_die "$image"

  err="$INSTALLER_TMPDIR/repair-updater-up.err"
  if ! repair_compose_command "$target" up -d --force-recreate --no-deps updater >"$INSTALLER_TMPDIR/repair-updater-up.out" 2>"$err"; then
    print_file_tail_sanitized "$err" 80 >&2
    die_unavailable 'E_REPAIR_UPDATER_RECREATE' 'unable to recreate only the updater service'
  fi

  container=$(repair_wait_for_updater_or_die)
  log_info "updater repaired as $image in container $container; use the normal updater release train for the rest of the upgrade"
}

# Import certificates from the operator's existing Traefik acme.json after the
# plane is healthy. The file is streamed on stdin: it never enters the release
# checkout, the image, or host argv. The CLI uses the plane's own database and
# at-rest key, so the result is identical to the management API.
installer_import_acme_json_or_die() {
  local path=${OPENFLARE_IMPORT_ACME_JSON:-}
  [[ -n $path ]] || return 0
  local -a args=(exec -T plane node /app/dist/importAcmeJson.js -)
  if [[ -n ${OPENFLARE_CONSOLE_HOST:-} ]]; then args+=(--hostname "$OPENFLARE_CONSOLE_HOST"); fi
  if [[ -n ${OPENFLARE_API_HOST:-} ]]; then args+=(--hostname "$OPENFLARE_API_HOST"); fi
  if [[ -n ${OPENFLARE_GITHUB_WEBHOOK_HOST:-} ]]; then args+=(--hostname "$OPENFLARE_GITHUB_WEBHOOK_HOST"); fi
  if [[ -n ${OPENFLARE_BASE_DOMAIN:-} ]]; then args+=(--hostname "$OPENFLARE_BASE_DOMAIN"); fi
  if [[ -n ${OPENFLARE_WORKER_BASE_DOMAIN:-} ]]; then args+=(--hostname "$OPENFLARE_WORKER_BASE_DOMAIN"); fi
  if [[ ${OPENFLARE_IMPORT_ACME_JSON_DRY_RUN:-0} == 1 ]]; then
    args+=(--dry-run)
  fi
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would stream $path into the plane and import matching certificates"
    return 0
  fi
  local out="$INSTALLER_TMPDIR/acme-import.out"
  local err="$INSTALLER_TMPDIR/acme-import.err"
  if ! compose_command "${args[@]}" <"$path" >"$out" 2>"$err"; then
    print_file_tail_sanitized "$err" 60 >&2 || true
    die_unavailable 'E_ACME_IMPORT' \
      'acme.json certificate import failed; the installation is otherwise complete — inspect the plane log and rerun with --import-acme-json'
  fi
  print_file_tail_sanitized "$out" 120 || true
  log_info 'acme.json certificate import complete'
}

installer_apply_configuration_or_die() {
  prepare_config_layout
  # Point of no return for a runner-flag change: the backup must finish before
  # .env is rewritten or any container restarts.
  installer_host_change_backup_or_die
  write_env_configuration
  write_journald_cap_or_die
}

installer_run_install() {
  installer_init_core
  installer_init_defaults
  installer_parse_args "$@"
  # A release-packaged build knows the exact release it belongs to. Use it
  # when the operator did not pin one, so `ofctl install` from the one-line
  # bootstrap needs no duplicated tag.
  if [[ -z ${OPENFLARE_VERSION:-} && ${OPENFLARE_INSTALLER_RELEASE_TAG:-dev} != dev ]]; then
    OPENFLARE_VERSION=$OPENFLARE_INSTALLER_RELEASE_TAG
  fi
  installer_resolve_derived_paths
  # Doctor is read-only, so it runs before (and without) the install lock.
  if [[ ${INSTALLER_DOCTOR:-0} == 1 ]]; then
    installer_doctor_or_exit
  fi
  # A Compose project with this fixed name but no installation env file is
  # not ours. Refuse before taking the lock or touching the host.
  installation_foreign_stack_guard_or_die
  installer_acquire_install_lock
  if [[ ${INSTALLER_REPAIR_UPDATER:-0} == 1 ]]; then
    installer_repair_updater_or_die
    exit 0
  fi
  legacy_checkout_env_migration_hook
  validate_existing_env_keys_or_die
  load_existing_release_version
  reconfigure_load_existing_nonsecrets
  installer_apply_fresh_install_feature_defaults
  load_existing_cloudflare_tokens
  installer_prompt_missing_inputs
  validate_input_configuration
  resolve_tls_bind_or_die
  assert_release_version_matches_existing_or_die
  containers_disable_guard_or_die
  preflight_platform_gate

  if [[ $INSTALLER_SKIP_DNS_CHECK == 1 ]]; then
    INSTALLER_DNS_CHECK_SKIPPED=1
  fi

  assert_requested_feature_hooks

  # Full installation must fail before checkout, Docker installation, or any
  # other host mutation when mandatory integration contracts are absent. In
  # dry-run these hooks are recorded and the plan continues so all gaps can be
  # enumerated without changing the host.
  if [[ $INSTALLER_STAGE == install ]]; then
    assert_full_install_integrations
  fi
  preflight_all
  standalone_confirm_trust_switch_or_die
  postgres_volume_recovery_guard_or_die
  installer_updater_exclusion_check
  detect_public_ipv4
  validate_public_ipv4_or_die "$OPENFLARE_PUBLIC_IPV4"
  resolve_standalone_public_tcp_or_die
  cloudflare_validate_and_verify
  if [[ $INSTALLER_STAGE == preflight || $INSTALLER_STAGE == configure || $INSTALLER_STAGE == install ]]; then
    cloudflare_zone_records_ssl_hook
  fi
  if [[ $INSTALLER_STAGE == preflight ]]; then
    # Preflight never applies the traffic-bearing wildcard mutation. When
    # --create-dns would create or update the wildcard later, propagation
    # cannot be proven yet; exact host records that already exist are probed.
    dns_validation_hook
    finish_stage preflight
  fi

  ensure_exact_release_checkout
  if [[ $INSTALLER_STAGE == install ]]; then
    release_assert_m3_template_inputs
  fi
  if [[ $INSTALLER_STAGE == checkout ]]; then
    finish_stage checkout
  fi

  # Authenticate the release evidence - and, through the signed commit
  # binding, the checkout itself - before configuration writes, template
  # rendering, or compose validation consume any checkout content. A
  # clobbered tag that was never re-released dies here, before its compose
  # model can shape the installation.
  compose_fetch_release_image_digests_early_or_die

  installer_apply_configuration_or_die
  if [[ $INSTALLER_STAGE == configure ]]; then
    finish_stage configure
  fi

  render_traefik_configuration
  # Verify everything verifiable before the traffic-bearing mutation: exact
  # release checkout happened above, and compose now proves the rendered model
  # plus every required image can be pulled on this host.
  compose_verify_runnability_or_die
  cloudflare_apply_wildcard_plan_or_die
  dns_validation_hook
  compose_start_install_or_die
  installer_import_acme_json_or_die
  print_install_summary
}

# Compatibility entrypoint for install.sh: a recognised operator subcommand
# forwards to ofctl; the historical flag-only invocation stays the install
# flow, so existing docs and automation keep working unchanged.
installer_main() {
  if installer_ofctl_subcommand "${1:-}"; then
    ofctl_main "$@"
    return
  fi
  installer_run_install "$@"
}
