# shellcheck shell=bash
# Host-change volume backups (issue #552).
#
# Some reconfigures change the derived of-container-runner flags (runtime,
# single-owner runc, disk-quota enforcement). The runner then recreates every
# standalone container. Before the installer writes the new env file and the
# runner restarts, ask the plane to take one protected volume backup per live
# standalone volume. A failure aborts the change with the old env file and
# containers untouched.

if [[ -n ${OPENFLARE_INSTALL_HOSTBACKUP_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_HOSTBACKUP_SH=1

HOST_CHANGE_BACKUP_REQUIRED=0
HOST_CHANGE_BACKUP_CHANGE=''
HOST_CHANGE_BACKUP_SKIPPED=0
HOST_CHANGE_BACKUP_SUMMARY=()
HOST_CHANGE_CURRENT_ENABLED=0
HOST_CHANGE_CURRENT_RUNTIME=''
HOST_CHANGE_CURRENT_ALLOW_RUNC=0
HOST_CHANGE_CURRENT_DISK_QUOTA=0
HOST_CHANGE_DESIRED_ENABLED=0
HOST_CHANGE_DESIRED_RUNTIME=''
HOST_CHANGE_DESIRED_ALLOW_RUNC=0
HOST_CHANGE_DESIRED_DISK_QUOTA=0

host_change_backup_allow_runc_default() {
  if [[ $1 == runc ]]; then printf '1'; else printf '0'; fi
}

# The runner command derives --allow-runc-single-owner from the runtime today.
# A future tier switch can pin it explicitly; the env key is honoured when it
# exists so that change is compared as a flag instead of a runtime alias.
host_change_backup_current_quota() {
  installation_env_value OF_STANDALONE_ENFORCE_DISK_QUOTA 0
}

# Populate the current/desired flag sets and the change summary. This never
# mutates the installation; it only reads the stored env file.
host_change_backup_plan() {
  HOST_CHANGE_BACKUP_REQUIRED=0
  HOST_CHANGE_BACKUP_CHANGE=''

  HOST_CHANGE_CURRENT_ENABLED=$(installation_env_value OPENFLARE_ENABLE_STANDALONE_CONTAINERS 0)
  HOST_CHANGE_CURRENT_RUNTIME=$(installation_env_value OF_STANDALONE_RUNTIME runsc)
  HOST_CHANGE_CURRENT_ALLOW_RUNC=$(installation_env_value OF_STANDALONE_ALLOW_RUNC_SINGLE_OWNER \
    "$(host_change_backup_allow_runc_default "$HOST_CHANGE_CURRENT_RUNTIME")")
  HOST_CHANGE_CURRENT_DISK_QUOTA=$(host_change_backup_current_quota)

  HOST_CHANGE_DESIRED_ENABLED=${OPENFLARE_ENABLE_STANDALONE_CONTAINERS:-0}
  HOST_CHANGE_DESIRED_RUNTIME=${OPENFLARE_STANDALONE_RUNTIME:-runsc}
  HOST_CHANGE_DESIRED_ALLOW_RUNC=${OPENFLARE_STANDALONE_ALLOW_RUNC_SINGLE_OWNER:-}
  if [[ -z $HOST_CHANGE_DESIRED_ALLOW_RUNC ]]; then
    HOST_CHANGE_DESIRED_ALLOW_RUNC=$(host_change_backup_allow_runc_default "$HOST_CHANGE_DESIRED_RUNTIME")
  fi
  # Preflight's disk-quota probe sets INSTALLER_STANDALONE_ENFORCE_DISK_QUOTA
  # and write_env_configuration persists exactly that value, so compare
  # against the same expression the env file will receive.
  HOST_CHANGE_DESIRED_DISK_QUOTA=${INSTALLER_STANDALONE_ENFORCE_DISK_QUOTA:-0}

  if [[ $HOST_CHANGE_CURRENT_ENABLED != 1 ]]; then
    return 0
  fi

  local -a changes=()
  if [[ $HOST_CHANGE_DESIRED_ENABLED != 1 ]]; then
    changes+=('standalone: enabled -> disabled')
  else
    if [[ $HOST_CHANGE_CURRENT_RUNTIME != "$HOST_CHANGE_DESIRED_RUNTIME" ]]; then
      changes+=("runtime: $HOST_CHANGE_CURRENT_RUNTIME -> $HOST_CHANGE_DESIRED_RUNTIME")
    fi
    if [[ $HOST_CHANGE_CURRENT_ALLOW_RUNC != "$HOST_CHANGE_DESIRED_ALLOW_RUNC" ]]; then
      changes+=("allow-runc-single-owner: $HOST_CHANGE_CURRENT_ALLOW_RUNC -> $HOST_CHANGE_DESIRED_ALLOW_RUNC")
    fi
    if [[ $HOST_CHANGE_CURRENT_DISK_QUOTA != "$HOST_CHANGE_DESIRED_DISK_QUOTA" ]]; then
      changes+=("enforce-disk-quota: $HOST_CHANGE_CURRENT_DISK_QUOTA -> $HOST_CHANGE_DESIRED_DISK_QUOTA")
    fi
  fi
  ((${#changes[@]} > 0)) || return 0

  HOST_CHANGE_BACKUP_REQUIRED=1
  local joined='' change
  for change in "${changes[@]}"; do
    if [[ -z $joined ]]; then
      joined=$change
    else
      joined+=", $change"
    fi
  done
  HOST_CHANGE_BACKUP_CHANGE=$joined
}

# Skip is an explicit operator decision, never an implied default: it needs a
# typed confirmation interactively and --yes in non-interactive mode.
host_change_backup_confirm_skip_or_die() {
  local change=$1 reply
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would skip the host-change backup for: $change"
    return 0
  fi
  if installer_is_interactive; then
    printf 'Skip the host-change volume backup (%s)? type yes: ' "$change" >&2
    IFS= read -r reply </dev/tty || reply=''
    [[ $reply == yes ]] || \
      die_input 'E_HOST_CHANGE_BACKUP_SKIP_CONFIRMATION' \
        'host-change backup skip was not confirmed' "$INSTALLER_EXIT_NOINPUT"
    return 0
  fi
  [[ ${INSTALLER_ASSUME_YES:-0} == 1 ]] || \
    die_input 'E_HOST_CHANGE_BACKUP_SKIP_CONFIRMATION' \
      '--skip-host-change-backup in non-interactive mode requires --yes' \
      "$INSTALLER_EXIT_NOINPUT"
}

# Run before write_env_configuration. Only a --reconfigure that changes the
# derived runner flags reaches the plane; every other run is a no-op.
installer_host_change_backup_or_die() {
  HOST_CHANGE_BACKUP_SKIPPED=0
  HOST_CHANGE_BACKUP_SUMMARY=()
  [[ ${INSTALLER_RECONFIGURE:-0} == 1 ]] || return 0
  [[ -f $OPENFLARE_ENV_FILE ]] || return 0

  host_change_backup_plan
  ((HOST_CHANGE_BACKUP_REQUIRED == 1)) || {
    log_verbose 'host-change backup: derived runner flags are unchanged'
    return 0
  }

  local change=$HOST_CHANGE_BACKUP_CHANGE
  if [[ ${INSTALLER_SKIP_HOST_CHANGE_BACKUP:-0} == 1 ]]; then
    host_change_backup_confirm_skip_or_die "$change"
    HOST_CHANGE_BACKUP_SKIPPED=1
    log_warn "skipping the host-change volume backup for: $change"
    return 0
  fi
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would back up every live standalone volume before: $change"
    return 0
  fi

  local mode=${INSTALLER_HOST_CHANGE_BACKUP_MODE:-stop}
  local out="$INSTALLER_TMPDIR/host-change-backup.out"
  local err="$INSTALLER_TMPDIR/host-change-backup.err"
  log_info "backing up live standalone volumes before: $change"
  if ! compose_command exec -T plane node /app/dist/hostChangeBackup.js \
    --change "$change" --mode "$mode" >"$out" 2>"$err"; then
    print_file_tail_sanitized "$err" 80 >&2 || true
    die_unavailable 'E_HOST_CHANGE_BACKUP' \
      "the host-change volume backup failed; the change was not applied, $OPENFLARE_ENV_FILE was not rewritten and no container was restarted. Fix the backup problem or rerun with --skip-host-change-backup after confirming the risk"
  fi
  local line
  while IFS= read -r line; do
    [[ $line == 'HOST_CHANGE_BACKUP '* ]] && HOST_CHANGE_BACKUP_SUMMARY+=("$line")
  done <"$out"
  if ((${#HOST_CHANGE_BACKUP_SUMMARY[@]} == 0)); then
    log_info 'host-change backup: no live standalone volumes needed a backup'
  else
    log_info "host-change backup: recorded ${#HOST_CHANGE_BACKUP_SUMMARY[@]} protected restore point(s)"
  fi
}

print_host_change_backup_summary() {
  if [[ ${HOST_CHANGE_BACKUP_SKIPPED:-0} == 1 ]]; then
    printf 'HOST_CHANGE_BACKUP_SKIPPED=1\n'
  fi
  local line
  for line in "${HOST_CHANGE_BACKUP_SUMMARY[@]}"; do
    printf '%s\n' "$line"
  done
  ((${#HOST_CHANGE_BACKUP_SUMMARY[@]} > 0)) || return 0
  printf 'Restore a backup with: sudo ./scripts/restore-volume.sh <download-url-or-archive> --sha256 <sha256> --identity <age-identity> --volume-id <volumeId> --prepare, then --apply --plan <plan-file> --confirm\n'
}
