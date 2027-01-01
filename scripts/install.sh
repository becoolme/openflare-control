#!/usr/bin/env bash
# OpenFlare installer entrypoint and compatibility shim.
#
# `ofctl` is the operator CLI. This script still runs the historical flag-only
# install flow, and forwards recognised subcommands (install, status, doctor,
# start, stop, restart, logs, upgrade, rollback, config, backup, restore,
# repair-updater, ext, uninstall) to ofctl.

set -Eeuo pipefail
IFS=$'\n\t'
umask 077

# Locale must be deterministic: glibc UTF-8 locales (notably en_US.UTF-8)
# order punctuation through collation rather than byte value, which silently
# corrupts bracket ranges such as [!-~] and every other range-based input
# validation in the installer. macOS (BSD libc) and C.UTF-8 CI images mask
# this completely; a stock Ubuntu desktop/server locale does not.
export LC_ALL=C

OPENFLARE_INSTALLER_VERSION='m2-scaffold'
# Release packaging replaces this dev marker with the exact OpenFlare release tag
# in M5. It is deliberately not configurable through the environment.
OPENFLARE_INSTALLER_RELEASE_TAG='dev'

installer_script_dir() {
  local source_path=${BASH_SOURCE[0]}
  local dir link

  while [[ -L $source_path ]]; do
    dir=$(cd -- "$(dirname -- "$source_path")" >/dev/null 2>&1 && pwd -P) || return 1
    link=$(readlink "$source_path") || return 1
    if [[ $link == /* ]]; then
      source_path=$link
    else
      source_path="$dir/$link"
    fi
  done

  cd -- "$(dirname -- "$source_path")" >/dev/null 2>&1 && pwd -P
}

INSTALLER_SCRIPT_DIR=$(installer_script_dir 2>/dev/null || printf '')
INSTALLER_LIB_DIR=''
if [[ -n $INSTALLER_SCRIPT_DIR ]]; then
  INSTALLER_LIB_DIR="$INSTALLER_SCRIPT_DIR/install/lib"
fi

if [[ -z $INSTALLER_LIB_DIR || ! -d $INSTALLER_LIB_DIR ]]; then
  printf 'error[E_INSTALLER_PACKAGE]: installer libraries not found; run scripts/install.sh from a complete release checkout/package\n' >&2
  printf 'error[E_INSTALLER_PACKAGE]: standalone curl bootstrap packaging is an explicit M5 integration gap\n' >&2
  exit 69
fi

for installer_module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation hostbackup flow restorearchive cli; do
  installer_module_file="$INSTALLER_LIB_DIR/$installer_module.sh"
  if [[ ! -f $installer_module_file ]]; then
    printf 'error[E_INSTALLER_PACKAGE]: missing installer module: %s\n' "$installer_module_file" >&2
    exit 69
  fi
  # shellcheck source=/dev/null
  . "$installer_module_file"
done
unset installer_module installer_module_file

installer_main "$@"
