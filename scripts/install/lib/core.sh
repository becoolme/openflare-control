# shellcheck shell=bash
# Core logging, error, redaction, dry-run, and atomic-file primitives.

if [[ -n ${OPENFLARE_INSTALL_CORE_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_CORE_SH=1

INSTALLER_EXIT_USAGE=64
INSTALLER_EXIT_DATAERR=65
INSTALLER_EXIT_NOINPUT=66
INSTALLER_EXIT_UNAVAILABLE=69
INSTALLER_EXIT_CONFIG=78

INSTALLER_TMPDIR=''
INTEGRATION_GAPS=()
SECRET_REDACTION_VALUES=()

log_info() {
  printf 'info: %s\n' "$*" >&2
}

log_verbose() {
  if [[ ${INSTALLER_VERBOSE:-0} == 1 ]]; then
    printf 'debug: %s\n' "$*" >&2
  fi
}

log_warn() {
  printf 'warn: %s\n' "$*" >&2
}

die() {
  local code=$1
  local message=$2
  local status=${3:-1}
  printf 'error[%s]: %s\n' "$code" "$message" >&2
  exit "$status"
}

die_usage() {
  die "$1" "$2" "$INSTALLER_EXIT_USAGE"
}

die_input() {
  die "$1" "$2" "${3:-$INSTALLER_EXIT_DATAERR}"
}

die_unavailable() {
  die "$1" "$2" "$INSTALLER_EXIT_UNAVAILABLE"
}

installer_err_trap() {
  local status=$1
  local line=$2
  printf 'error[E_INTERNAL]: unexpected installer failure at line %s (exit %s)\n' \
    "$line" "$status" >&2
  exit "$status"
}

# True only while the recorded lock still names this process. The variable
# is also the re-entry signal for delegating flows, so a lock file that
# another run has since claimed (or an abandoned stale one) must never be
# mistaken for a lock this process holds.
installer_holds_install_lock() {
  local held=''
  [[ -n ${INSTALLER_LOCK_DIR:-} ]] || return 1
  if [[ -d $INSTALLER_LOCK_DIR ]]; then
    held=$(cat "$INSTALLER_LOCK_DIR/pid" 2>/dev/null || printf '')
  elif [[ -f $INSTALLER_LOCK_DIR ]]; then
    held=$(cat "$INSTALLER_LOCK_DIR" 2>/dev/null || printf '')
  else
    return 1
  fi
  [[ $held == "$$" ]]
}

installer_cleanup() {
  # The install lock is released here rather than through its own EXIT trap
  # because a second trap assignment would clobber this one; both cleanups
  # must run on every exit path.
  # A reclaim interrupted mid-way must not leave its guard behind to block
  # every later run; release it (only if it still names this process) first.
  if [[ -n ${INSTALLER_LOCK_RECLAIM_GUARD:-} ]] && declare -F installer_release_lock_reclaim_guard >/dev/null; then
    installer_release_lock_reclaim_guard
  fi
  if [[ -n ${INSTALLER_LOCK_DIR:-} && -e ${INSTALLER_LOCK_DIR:-} ]]; then
    # Remove the lock only when it still names this process: if a peer has
    # reclaimed and re-acquired the path since, deleting it would release a
    # live peer's lock. Removal is never recursive so a pathological path
    # cannot widen the blast radius.
    if installer_holds_install_lock; then
      if [[ -d $INSTALLER_LOCK_DIR ]]; then
        rm -f -- "$INSTALLER_LOCK_DIR/pid" 2>/dev/null || true
        rmdir -- "$INSTALLER_LOCK_DIR" 2>/dev/null || true
      else
        rm -f -- "$INSTALLER_LOCK_DIR" 2>/dev/null || true
      fi
    fi
    INSTALLER_LOCK_DIR=''
  fi
  if [[ -n ${INSTALLER_TMPDIR:-} ]]; then
    case $INSTALLER_TMPDIR in
      */openflare-install.*)
        rm -rf -- "$INSTALLER_TMPDIR" 2>/dev/null || true
        ;;
    esac
  fi
}

installer_init_core() {
  if [[ ${INSTALLER_CORE_READY:-0} == 1 ]]; then
    return 0
  fi
  if ! command -v mktemp >/dev/null 2>&1; then
    printf 'error[E_PREFLIGHT]: mktemp is required\n' >&2
    exit "$INSTALLER_EXIT_UNAVAILABLE"
  fi
  INSTALLER_TMPDIR=$(mktemp -d "${TMPDIR:-/tmp}/openflare-install.XXXXXX") || {
    printf 'error[E_PREFLIGHT]: unable to create installer temporary directory\n' >&2
    exit "$INSTALLER_EXIT_UNAVAILABLE"
  }
  chmod 700 "$INSTALLER_TMPDIR"
  trap installer_cleanup EXIT
  trap 'installer_err_trap $? $LINENO' ERR
  INSTALLER_CORE_READY=1
}

command_exists() {
  command -v "$1" >/dev/null 2>&1
}

# File size in bytes across the installer target matrix (GNU stat on Linux,
# BSD stat on the macOS test hosts). The caller validates path policy; this
# helper deliberately only reports numeric sizes.
installer_file_size_bytes() {
  local bytes
  bytes=$(stat -c %s -- "$1" 2>/dev/null || stat -f %z -- "$1" 2>/dev/null) || return 1
  [[ $bytes =~ ^[0-9]+$ ]] || return 1
  printf '%s' "$bytes"
}

# Download one curl response body into a file while enforcing a byte ceiling
# during the transfer. curl's --max-filesize is only early evidence for peers
# that declare a length, so curl instead writes into a process-substitution
# pipe whose sink accepts max_bytes + 1 bytes and then closes it. This keeps
# curl running as a direct child: transport failures keep their exact status
# and curl stdout (for example a -w status write-out) remains available to the
# caller. Return 0 for a complete in-bound download, 63 when the byte ceiling
# was exceeded, 62 for a sink failure, or the curl failure status otherwise.
# The fifth argument is the downloader command or function (usually curl;
# probe seams can pass their mockable wrapper), followed by curl options before
# the URL. Callers must not pass their own -o/--output option. Callers own the
# output path and error-message policy.
installer_curl_download_capped() {
  local url=$1
  local output_file=$2
  local max_bytes=$3
  local err_file=$4
  shift 4
  [[ $max_bytes =~ ^[0-9]+$ ]] || return 64
  (($# > 1)) || return 64
  local downloader=$1
  shift

  local capped_bytes=$((max_bytes + 1))
  local rc=0 sink_rc=0 sink_pid size=0
  "$downloader" "$@" -o >(head -c "$capped_bytes" >"$output_file") "$url" \
    2>"$err_file" || rc=$?
  sink_pid=$!
  wait "$sink_pid" 2>/dev/null || sink_rc=$?
  if [[ -f $output_file ]]; then
    size=$(installer_file_size_bytes "$output_file" 2>/dev/null || printf '0')
  fi
  if ((size > max_bytes)); then
    return 63
  fi
  if ((rc != 0)); then
    return "$rc"
  fi
  if ((sink_rc != 0)); then
    return 62
  fi
  return 0
}

# timeout implementations do not share GNU's exit-status contract (BusyBox,
# for example, kills the child with TERM instead of returning 124). Use the
# external applet only when it identifies as GNU coreutils; the Perl/Python
# fallbacks implement the contract directly. Preflight already requires one
# of those interpreters on the Linux target matrix.
installer_timeout_is_gnu_compatible() {
  command_exists timeout || return 1
  timeout --version 2>/dev/null | grep -q 'GNU coreutils'
}

# Execute one external command under a wall-clock deadline. In all supported
# cases exit 124 means the deadline expired and 125 means no bounded executor
# was available.
installer_exec_with_timeout() {
  local seconds=$1
  shift
  [[ $seconds =~ ^[1-9][0-9]*$ ]] || return 64
  (($# > 0)) || return 64

  if installer_timeout_is_gnu_compatible; then
    timeout -k 5 "$seconds" "$@"
    return $?
  fi
  if command_exists perl; then
    perl -MPOSIX=setpgid,:sys_wait_h -e '
use strict;
use warnings;
my ($seconds, @cmd) = @ARGV;
my $pid = fork();
exit 125 unless defined $pid;
if ($pid == 0) {
  setpgid(0, 0);
  exec {$cmd[0]} @cmd;
  exit 127;
}
setpgid($pid, $pid);
local $SIG{ALRM} = sub {
  kill q{TERM}, -$pid;
  for (1..40) {
    my $done = waitpid($pid, WNOHANG);
    exit 124 if $done == $pid;
    select(undef, undef, undef, 0.05);
  }
  kill q{KILL}, -$pid;
  waitpid($pid, 0);
  exit 124;
};
alarm($seconds);
waitpid($pid, 0);
my $status = $?;
alarm(0);
if ($status & 127) {
  exit(128 + ($status & 127));
}
exit($status >> 8);
' "$seconds" "$@"
    return $?
  fi
  if command_exists python3; then
    python3 -c '
import os
import signal
import subprocess
import sys

try:
    process = subprocess.Popen(sys.argv[2:], start_new_session=True)
except FileNotFoundError:
    sys.exit(127)
except PermissionError:
    sys.exit(126)
except OSError:
    sys.exit(125)
try:
    status = process.wait(timeout=int(sys.argv[1]))
except subprocess.TimeoutExpired:
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        process.wait()
    sys.exit(124)
if status < 0:
    sys.exit(128 - status)
sys.exit(status)
' "$seconds" "$@"
    return $?
  fi
  return 125
}

integration_gap() {
  local feature=$1
  local milestone=$2
  local detail=${3:-}
  local text="$feature is owned by $milestone and is not implemented in this installer build"
  if [[ -n $detail ]]; then
    text="$text: $detail"
  fi

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    local gap_key="$milestone: $feature"
    local existing_gap
    local already_recorded=0
    for existing_gap in "${INTEGRATION_GAPS[@]}"; do
      if [[ $existing_gap == "$gap_key" ]]; then
        already_recorded=1
        break
      fi
    done
    if [[ $already_recorded == 0 ]]; then
      INTEGRATION_GAPS+=("$gap_key")
    fi
    log_warn "integration gap: $text"
    return 0
  fi

  die_unavailable 'E_INTEGRATION_GAP' "$text"
}

integration_gaps_fail() {
  if ((${#INTEGRATION_GAPS[@]} == 0)); then
    return 0
  fi

  printf 'error[E_INTEGRATION_GAP]: dry-run plan is incomplete; unimplemented integration(s):\n' >&2
  local gap
  for gap in "${INTEGRATION_GAPS[@]}"; do
    printf '  - %s\n' "$gap" >&2
  done
  exit "$INSTALLER_EXIT_UNAVAILABLE"
}

register_secret_value() {
  local value=${1:-}
  # Short values are poor redaction anchors and installer-generated secrets are never short.
  if ((${#value} >= 8)); then
    SECRET_REDACTION_VALUES+=("$value")
  fi
}

redact_text() {
  local text=$1
  local secret
  # Terminal safety before anything else: tenant-influenced strings (worker
  # and container names, runtime error text) reach the docker logs and plane
  # output this prints during install diagnosis. C0 control bytes in them —
  # ESC for title setting, OSC-8 hyperlinks and cursor movement, CR for
  # overwrite spoofing — would otherwise execute in the operator's terminal
  # and persist into captured CI logs. Strip the whole C0 range except tab
  # plus DEL; none of them can appear inside valid UTF-8, so legitimate
  # multibyte text is unaffected.
  text=$(printf '%s' "$text" | tr -d '\000-\010\013-\037\177')
  for secret in "${SECRET_REDACTION_VALUES[@]}"; do
    [[ -n $secret ]] || continue
    text=${text//"$secret"/'[redacted]'}
  done
  printf '%s\n' "$text"
}

redact_stream() {
  local line
  while IFS= read -r line; do
    redact_text "$line"
  done
}

print_file_tail_sanitized() {
  local path=$1
  local lines=${2:-80}
  if [[ ! -r $path ]]; then
    return 0
  fi
  tail -n "$lines" "$path" 2>/dev/null | redact_stream
}

render_command() {
  local rendered=''
  local arg
  for arg in "$@"; do
    printf -v arg '%q' "$arg"
    rendered+="$arg "
  done
  printf '%s' "${rendered% }"
}

run_cmd() {
  local rendered
  rendered=$(render_command "$@")
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would run: $rendered"
    return 0
  fi
  log_verbose "run: $rendered"
  "$@"
}

# Execute a command with an env -i-style environment containing only PATH,
# HOME, and the explicitly named keys in $1 (a colon-separated list of names,
# never values). Perl/Python construct the child environment in memory, so
# secret values are not exposed in the helper process command line. In
# particular DOCKER_HOST, DOCKER_CONTEXT, COMPOSE_*, and caller-supplied
# interpolation variables cannot redirect Docker or override the generated
# .env file.
installer_controlled_environment_exec() {
  local controlled_keys=$1
  shift

  if command_exists perl; then
    perl -e '
      my $keys = shift @ARGV;
      my %keep = map { $_ => 1 } ("PATH", "HOME", split(/:/, $keys));
      my %controlled;
      for my $key (keys %keep) {
        $controlled{$key} = $ENV{$key} if exists $ENV{$key};
      }
      %ENV = %controlled;
      exec { $ARGV[0] } @ARGV or die "exec failed: $!\n";
    ' "$controlled_keys" "$@"
    return $?
  fi
  if command_exists python3; then
    python3 -c '
import os, sys
keys = set(filter(None, sys.argv[1].split(":"))) | {"PATH", "HOME"}
controlled = {key: os.environ[key] for key in keys if key in os.environ}
os.execvpe(sys.argv[2], sys.argv[2:], controlled)
' "$controlled_keys" "$@"
    return $?
  fi
  die_unavailable 'E_PREFLIGHT_DEPENDENCY' 'perl or python3 is required to create a controlled Docker environment'
}

installer_controlled_docker() {
  installer_controlled_environment_exec '' docker "$@"
}

random_hex() {
  local bytes=$1
  local value
  value=$(openssl rand -hex "$bytes" 2>/dev/null) || value=''
  if [[ ! $value =~ ^[0-9a-f]{$((bytes * 2))}$ ]]; then
    die_unavailable 'E_SECRET_GENERATION' 'openssl failed to generate sufficient randomness'
  fi
  printf '%s' "$value"
}

require_absolute_path_for_write() {
  local path=$1
  [[ $path == /* ]] || die_input 'E_CONFIG_PATH' "path must be absolute: $path"
  [[ $path != *$'\n'* && $path != *$'\r'* ]] || die_input 'E_CONFIG_PATH' "path contains a newline: $path"
}

ensure_dir() {
  local path=$1
  local mode=$2
  require_absolute_path_for_write "$path"
  if [[ -L $path ]]; then
    die_input 'E_CONFIG_PATH' "refusing symlink directory: $path"
  fi
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would create directory $path (mode $mode)"
    return 0
  fi
  mkdir -p -- "$path" || die_unavailable 'E_CONFIG_WRITE' "unable to create directory: $path"
  chmod "$mode" "$path" || die_unavailable 'E_CONFIG_WRITE' "unable to chmod directory: $path"
}

directory_mode_octal() {
  stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1" 2>/dev/null
}

directory_owner_uid() {
  stat -c '%u' "$1" 2>/dev/null || stat -f '%u' "$1" 2>/dev/null
}

# Managed config directories use a strict reuse contract: a directory the
# installer did not just create is evidence, never material to repair. It must
# already be a real directory owned by the installer user with exactly the
# required mode. In particular chmod is never used as a "fix" for an existing
# directory — OPENFLARE_CONFIG_ROOT=/var/lib must fail before the root install
# can revoke access to a shared system directory. The owner check uses the
# current euid rather than a hard-coded zero so the no-root unit harness and
# production root install enforce the same rule; preflight requires root in
# production, where this becomes exactly root-owned.
validate_existing_exclusive_dir_or_die() {
  local path=$1
  local mode=$2
  local label=$3
  local alternate_mode=${4:-}
  local owner actual expected euid

  require_absolute_path_for_write "$path"
  [[ $path != / ]] || die_input 'E_CONFIG_PATH' "$label must not be the filesystem root"
  [[ ! -L $path ]] || die_input 'E_CONFIG_PATH' "refusing symlink $label: $path"
  [[ -d $path ]] || die_input 'E_CONFIG_PATH' "$label is not a real directory: $path"

  owner=$(directory_owner_uid "$path") || owner=''
  actual=$(directory_mode_octal "$path") || actual=''
  [[ $owner =~ ^[0-9]+$ ]] || \
    die_unavailable 'E_CONFIG_PATH' "unable to determine owner for $label: $path"
  [[ $actual =~ ^[0-7]+$ ]] || \
    die_unavailable 'E_CONFIG_PATH' "unable to determine mode for $label: $path"

  euid=${EUID:-$(id -u)}
  [[ $owner == "$euid" ]] || \
    die_input 'E_CONFIG_OWNERSHIP' "$label must be owned by the installer user (uid $euid) when reusing an existing directory (owner uid $owner): $path"

  printf -v expected '%o' "$((8#$mode))"
  if [[ $actual != "$expected" ]]; then
    if [[ -n $alternate_mode ]]; then
      local alternate_expected
      printf -v alternate_expected '%o' "$((8#$alternate_mode))"
      [[ $actual == "$alternate_expected" ]] && return 0
    fi
    die_input 'E_CONFIG_MODE' "$label must be mode $mode when reusing an existing directory (mode $actual); fix it yourself or choose a dedicated path — the installer never chmods a pre-existing directory: $path"
  fi
}

# Create-or-validate an installer-managed directory. Only a successful fresh
# mkdir is followed by chmod. If a concurrent actor created the path first, it
# is treated as pre-existing and validated without mutation.
ensure_exclusive_dir() {
  local path=$1
  local mode=$2
  local label=$3
  # Optional mode an existing directory may still carry from an older
  # release; storage-init normalizes it on the next compose up.
  local legacy_mode=${4:-}
  local parent

  require_absolute_path_for_write "$path"
  [[ $path != / ]] || die_input 'E_CONFIG_PATH' "$label must not be the filesystem root"
  if [[ -e $path || -L $path ]]; then
    validate_existing_exclusive_dir_or_die "$path" "$mode" "$label" "$legacy_mode"
    return 0
  fi
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would create $label $path (mode $mode)"
    return 0
  fi

  parent=${path%/*}
  [[ -n $parent ]] || parent=/
  if [[ ! -d $parent ]]; then
    mkdir -p -- "$parent" || die_unavailable 'E_CONFIG_WRITE' "unable to create parent directory for $label: $parent"
  fi

  if mkdir -- "$path" 2>/dev/null; then
    chmod "$mode" "$path" || die_unavailable 'E_CONFIG_WRITE' "unable to chmod newly created $label: $path"
    return 0
  fi

  # Lost a creation race: do not chmod. Re-validate whatever appeared and let
  # the ownership/mode contract decide whether it is usable.
  if [[ -e $path || -L $path ]]; then
    validate_existing_exclusive_dir_or_die "$path" "$mode" "$label" "$legacy_mode"
    return 0
  fi
  die_unavailable 'E_CONFIG_WRITE' "unable to create $label: $path"
}

# Bash has no fsync primitive. Perl is part of the Debian/Ubuntu base systems
# targeted by automatic Docker installation; python3 is accepted as a fallback
# for other Linux hosts. The directory itself must be opened and fsynced:
# syncing only the replacement file does not guarantee that the rename directory
# entry survives a crash.
fsync_directory() {
  local dir=$1

  if command_exists perl; then
    perl -MPOSIX -MIO::Handle -e \
      'sysopen(my $fh, $ARGV[0], O_RDONLY) or exit 2; $fh->sync() or exit 3; close($fh)' \
      "$dir" >/dev/null 2>&1
    return $?
  fi
  if command_exists python3; then
    python3 -c \
      'import os,sys; fd=os.open(sys.argv[1], os.O_RDONLY); os.fsync(fd); os.close(fd)' \
      "$dir" >/dev/null 2>&1
    return $?
  fi
  return 127
}

fsync_directory_or_die() {
  local dir=$1
  local path=$2
  if ! fsync_directory "$dir"; then
    die_unavailable 'E_CONFIG_WRITE' "unable to fsync directory $dir after replacing $path"
  fi
}

# A run killed mid-write (SIGKILL, OOM, power loss) cannot run its failure
# cleanup, so its atomic-write temp files — full secret-bearing copies beside
# the target — would otherwise accumulate forever. Sweep them before creating
# a new temp file, but only while this process holds the install lock: any
# matching sibling is then provably from a dead run, while a lockless caller
# must leave a live peer's temps alone. Only regular files matching the exact
# mktemp suffix shape are removed; symlinks and directories are never
# followed, recursed into, or deleted here.
installer_sweep_stale_atomic_temps() {
  local dir=$1 base=$2 candidate
  [[ ${INSTALLER_DRY_RUN:-0} == 1 ]] && return 0
  installer_holds_install_lock || return 0
  [[ -d $dir && ! -L $dir ]] || return 0
  for candidate in "$dir"/."$base".tmp.??????; do
    [[ -f $candidate && ! -L $candidate ]] || continue
    rm -f -- "$candidate" 2>/dev/null || true
  done
}

atomic_write_stdin() {
  local path=$1
  local mode=$2
  local dir base tmp

  require_absolute_path_for_write "$path"
  [[ ! -L $path ]] || die_input 'E_CONFIG_PATH' "refusing symlink target: $path"

  dir=${path%/*}
  [[ -n $dir ]] || dir=/
  base=${path##*/}
  [[ -d $dir ]] || die_input 'E_CONFIG_PATH' "parent directory does not exist: $dir"

  installer_sweep_stale_atomic_temps "$dir" "$base"
  tmp=$(mktemp "${dir}/.${base}.tmp.XXXXXX") || \
    die_unavailable 'E_CONFIG_WRITE' "unable to create temporary file in $dir"

  if ! cat >"$tmp"; then
    rm -f -- "$tmp" 2>/dev/null || true
    die_unavailable 'E_CONFIG_WRITE' "unable to write temporary file for $path"
  fi
  if ! chmod "$mode" "$tmp"; then
    rm -f -- "$tmp" 2>/dev/null || true
    die_unavailable 'E_CONFIG_WRITE' "unable to chmod temporary file for $path"
  fi
  # Flush file data and metadata before publish. dd is available in the
  # installer baseline on Debian/Ubuntu and macOS test environments; opening
  # with notrunc avoids modifying content while conv=fsync requests an fsync
  # when the descriptor closes.
  if ! dd if=/dev/null of="$tmp" conv=notrunc,fsync >/dev/null 2>&1; then
    rm -f -- "$tmp" 2>/dev/null || true
    die_unavailable 'E_CONFIG_WRITE' "unable to fsync temporary file for $path"
  fi
  if ! mv -f -- "$tmp" "$path"; then
    rm -f -- "$tmp" 2>/dev/null || true
    die_unavailable 'E_CONFIG_WRITE' "unable to atomically replace $path"
  fi
  fsync_directory_or_die "$dir" "$path"
}

atomic_write_text() {
  local path=$1
  local mode=$2
  local text=$3

  require_absolute_path_for_write "$path"
  [[ ! -L $path ]] || die_input 'E_CONFIG_PATH' "refusing symlink target: $path"
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would write $path (mode $mode, ${#text} bytes)"
    return 0
  fi
  if ! printf '%s' "$text" | atomic_write_stdin "$path" "$mode"; then
    die_unavailable 'E_CONFIG_WRITE' "atomic write failed for $path"
  fi
}

atomic_copy_file_bounded() {
  local source=$1
  local path=$2
  local mode=$3
  local max_bytes=$4
  local dir base tmp copy_bytes source_bytes expected_copy_bytes

  require_absolute_path_for_write "$path"
  [[ -f $source && -r $source ]] || die_input 'E_INPUT_FILE' "file is not readable: $source"
  [[ ! -L $path ]] || die_input 'E_CONFIG_PATH' "refusing symlink target: $path"
  [[ $max_bytes =~ ^[0-9]+$ ]] || \
    die_unavailable 'E_CONFIG_WRITE' "internal error: invalid copy byte limit: $max_bytes"

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would copy $source to $path (mode $mode)"
    return 0
  fi

  dir=${path%/*}
  [[ -n $dir ]] || dir=/
  base=${path##*/}
  [[ -d $dir ]] || die_input 'E_CONFIG_PATH' "parent directory does not exist: $dir"

  installer_sweep_stale_atomic_temps "$dir" "$base"
  tmp=$(mktemp "${dir}/.${base}.tmp.XXXXXX") || \
    die_unavailable 'E_CONFIG_WRITE' "unable to create temporary file in $dir"
  if ((max_bytes > 0)); then
    # Copy at most limit+1 bytes. The extra byte is the oversize witness:
    # even a source that grows after validation can never stream unbounded
    # bytes into installer staging or the target filesystem. dd is the
    # portable byte-limit primitive; verify the expected length afterwards so
    # an unusual short read fails closed instead of publishing a truncated file.
    source_bytes=$(installer_file_size_bytes "$source") || {
      rm -f -- "$tmp" 2>/dev/null || true
      die_unavailable 'E_CONFIG_WRITE' "unable to size input file for $source"
    }
    if ! dd if="$source" of="$tmp" bs=$((max_bytes + 1)) count=1 2>/dev/null; then
      rm -f -- "$tmp" 2>/dev/null || true
      die_unavailable 'E_CONFIG_WRITE' "unable to copy $source"
    fi
    copy_bytes=$(installer_file_size_bytes "$tmp") || {
      rm -f -- "$tmp" 2>/dev/null || true
      die_unavailable 'E_CONFIG_WRITE' "unable to size copied file for $path"
    }
    if ((copy_bytes > max_bytes)); then
      rm -f -- "$tmp" 2>/dev/null || true
      die_input 'E_INPUT_FILE' "file exceeds the ${max_bytes}-byte copy limit: $source"
    fi
    expected_copy_bytes=$source_bytes
    if ((source_bytes > max_bytes)); then
      expected_copy_bytes=$((max_bytes + 1))
    fi
    if ((copy_bytes != expected_copy_bytes)); then
      rm -f -- "$tmp" 2>/dev/null || true
      die_unavailable 'E_CONFIG_WRITE' "unable to copy the complete bounded input file: $source"
    fi
  elif ! cp -- "$source" "$tmp"; then
    rm -f -- "$tmp" 2>/dev/null || true
    die_unavailable 'E_CONFIG_WRITE' "unable to copy $source"
  fi
  if ! chmod "$mode" "$tmp"; then
    rm -f -- "$tmp" 2>/dev/null || true
    die_unavailable 'E_CONFIG_WRITE' "unable to chmod copied file $path"
  fi
  if ! dd if=/dev/null of="$tmp" conv=notrunc,fsync >/dev/null 2>&1; then
    rm -f -- "$tmp" 2>/dev/null || true
    die_unavailable 'E_CONFIG_WRITE' "unable to fsync copied temporary file for $path"
  fi
  if ! mv -f -- "$tmp" "$path"; then
    rm -f -- "$tmp" 2>/dev/null || true
    die_unavailable 'E_CONFIG_WRITE' "unable to atomically replace $path"
  fi
  fsync_directory_or_die "$dir" "$path"
}

atomic_copy_file() {
  atomic_copy_file_bounded "$1" "$2" "$3" 0
}

# Fixed group shared by the unprivileged updater and backup-runner containers.
# The installer grants group access to the config root tree so neither service
# needs to run as root; the owner remains the installing user.
OPENFLARE_STATE_GID=10002

chgrp_state_gid() {
  local path=$1
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    return 0
  fi
  if [ "$(id -u)" = "0" ]; then
    chgrp "$OPENFLARE_STATE_GID" -- "$path" || \
      die_input 'E_SECRET' "cannot chgrp $(basename "$path") to the container state group (gid $OPENFLARE_STATE_GID)"
  fi
}

write_secret_atomically() {
  local path=$1
  local value=$2
  local mode=${3:-0600}
  [[ -n $value ]] || die_input 'E_SECRET' "refusing to write an empty secret to $path"
  register_secret_value "$value"
  atomic_write_text "$path" "$mode" "$value"
  chgrp_state_gid "$path"
}
