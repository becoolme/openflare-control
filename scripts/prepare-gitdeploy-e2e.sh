#!/usr/bin/env bash
# Prepare git-deploy secret files for an all-in-one e2e variant through the
# real installer secret path (issue #812).
#
# Generates a fixture RSA PEM and webhook secret in the fixture directory,
# then sources the installer libraries and calls the same functions a real
# install runs — write_github_secret_files (atomic 0600 copy into the config
# root plus chown_secret_for_plane) and write_git_runner_token_file — so the
# ownership/mode contract the plane (uid 1000) depends on is the installer's,
# not a hand-rolled `cp` in CI. Run under sudo on Linux CI runners: the
# chown to uid 1000 is a no-op for non-root callers, which is exactly the
# regression shape this fixture exists to catch when it runs as root.
#
# Usage: sudo bash scripts/prepare-gitdeploy-e2e.sh <config-root> <fixture-dir>
set -euo pipefail
IFS=$'\n\t'
umask 077

CONFIG_ROOT=${1:?usage: prepare-gitdeploy-e2e.sh <config-root> <fixture-dir>}
FIXTURE_DIR=${2:?usage: prepare-gitdeploy-e2e.sh <config-root> <fixture-dir>}

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
for module in core args validation preflight network cloudflare release sigstore config renderer compose doctor installation hostbackup flow cli; do
  # shellcheck source=/dev/null
  . "$SCRIPT_DIR/install/lib/$module.sh"
done

mkdir -p "$FIXTURE_DIR" "$CONFIG_ROOT/secrets"
FIXTURE_KEY="$FIXTURE_DIR/github-app-private-key.pem"
FIXTURE_WEBHOOK="$FIXTURE_DIR/github-webhook-secret"
if [[ ! -s $FIXTURE_KEY ]]; then
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$FIXTURE_KEY" >/dev/null 2>&1
  chmod 0600 "$FIXTURE_KEY"
fi
if [[ ! -s $FIXTURE_WEBHOOK ]]; then
  openssl rand -hex 32 >"$FIXTURE_WEBHOOK"
  chmod 0600 "$FIXTURE_WEBHOOK"
fi

OPENFLARE_ENABLE_GIT_DEPLOY=1
OPENFLARE_CONFIG_ROOT=$CONFIG_ROOT
OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH=$FIXTURE_KEY
OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH=$FIXTURE_WEBHOOK

write_github_secret_files

INSTALLER_GIT_RUNNER_TOKEN=''
collect_git_runner_token
write_git_runner_token_file

file_owner_mode() {
  if stat -c '%u %a' "$1" >/dev/null 2>&1; then
    stat -c '%u %a' "$1"
  else
    stat -f '%u %Lp' "$1"
  fi
}

for name in github_app_private_key github_webhook_secret git_runner_token; do
  printf 'installer secret %s owner+mode=%s\n' "$name" "$(file_owner_mode "$CONFIG_ROOT/secrets/$name")"
done
