# shellcheck shell=bash
# Exact release-tag checkout planning and execution.

if [[ -n ${OPENFLARE_INSTALL_RELEASE_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_RELEASE_SH=1

release_print_plan() {
  log_verbose "release checkout plan: repo=$OPENFLARE_REPO_URL tag=$OPENFLARE_VERSION dir=$OPENFLARE_INSTALL_DIR"
}

normalize_git_remote_for_compare() {
  local url=$1
  url=${url%/}
  url=${url%.git}
  case $url in
    git@*:*)
      url=${url#git@}
      url=${url/:/\/}
      ;;
    ssh://git@*)
      url=${url#ssh://git@}
      ;;
    https://*)
      url=${url#https://}
      ;;
  esac
  printf '%s' "$url"
}

validate_repo_url_or_die() {
  local url=$1
  [[ -n $url && $url != *[[:space:]]* ]] || \
    die_input 'E_REPO_URL' 'OPENFLARE_REPO_URL must be non-empty and contain no whitespace'
  case $url in
    https://*|git@*:*|ssh://*|file://*|/*) ;;
    *) die_input 'E_REPO_URL' 'OPENFLARE_REPO_URL must use HTTPS, SSH, file://, or an absolute local path' ;;
  esac
  case $url in
    https://*@*|ssh://*@*:*@*)
      die_input 'E_REPO_URL' 'OPENFLARE_REPO_URL must not embed credentials'
      ;;
  esac
}

checkout_directory_is_empty() {
  [[ -d $1 ]] || return 1
  [[ -z $(find "$1" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null) ]]
}

release_install_dir_has_source_layout_evidence() {
  local evidence=0 path
  for path in \
    docker-compose.all-in-one.yml \
    package.json \
    apps \
    scripts \
    deploy \
    packages; do
    [[ -e $OPENFLARE_INSTALL_DIR/$path ]] && evidence=$((evidence + 1))
  done
  ((evidence >= 2))
}

# An interrupted clone can leave either a corrupt `.git` or working-tree
# fragments without `.git`. The safe recovery primitive is quarantine, not
# deletion: move the whole directory aside on the same filesystem, preserving
# any operator material byte-for-byte, then build a fresh checkout. A move is
# reversible; recursive deletion is not.
release_install_dir_looks_like_failed_clone() {
  if [[ -e $OPENFLARE_INSTALL_DIR/.git || -L $OPENFLARE_INSTALL_DIR/.git ]]; then
    ! git -C "$OPENFLARE_INSTALL_DIR" rev-parse --show-toplevel >/dev/null 2>&1
    return $?
  fi
  release_install_dir_has_source_layout_evidence
}

release_quarantine_incomplete_clone_or_die() {
  local parent base stamp quarantine serial
  [[ -d $OPENFLARE_INSTALL_DIR ]] || return 0
  checkout_directory_is_empty "$OPENFLARE_INSTALL_DIR" && return 0
  release_install_dir_looks_like_failed_clone || return 0

  parent=${OPENFLARE_INSTALL_DIR%/*}
  [[ -n $parent ]] || parent=/
  base=${OPENFLARE_INSTALL_DIR##*/}
  stamp=$(date -u +%Y%m%d%H%M%S 2>/dev/null || printf 'unknown-time')
  quarantine="$parent/.${base}.incomplete-clone.$stamp.$$"
  serial=0
  while [[ -e $quarantine || -L $quarantine ]]; do
    serial=$((serial + 1))
    quarantine="$parent/.${base}.incomplete-clone.$stamp.$$_$serial"
  done

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would move interrupted clone $OPENFLARE_INSTALL_DIR aside to $quarantine and clone fresh"
    return 0
  fi

  if ! mv -- "$OPENFLARE_INSTALL_DIR" "$quarantine" 2>/dev/null; then
    die_input 'E_CHECKOUT_INCOMPLETE' \
      "$OPENFLARE_INSTALL_DIR is non-empty but is not a usable git checkout; its shape is consistent with an interrupted or corrupt clone. Automatic non-destructive quarantine to $quarantine failed (is the directory a mount point or busy?). Inspect it, preserve anything you need, then move/remove the directory yourself and rerun the installer"
  fi
  log_warn "moved interrupted/corrupt clone aside: $OPENFLARE_INSTALL_DIR -> $quarantine (contents preserved; inspect and remove the quarantine when no longer needed)"
}

release_verify_top_level_or_die() {
  local top top_physical dir_physical
  if ! top=$(git -C "$OPENFLARE_INSTALL_DIR" rev-parse --show-toplevel 2>/dev/null); then
    die_input 'E_CHECKOUT_REPO' "$OPENFLARE_INSTALL_DIR exists but is not a git checkout"
  fi
  top_physical=$(cd "$top" 2>/dev/null && pwd -P) || \
    die_input 'E_CHECKOUT_REPO' "unable to resolve checkout top-level: $top"
  dir_physical=$(cd "$OPENFLARE_INSTALL_DIR" 2>/dev/null && pwd -P) || \
    die_input 'E_CHECKOUT_REPO' "unable to resolve install directory: $OPENFLARE_INSTALL_DIR"
  [[ $top_physical == "$dir_physical" ]] || \
    die_input 'E_CHECKOUT_REPO' "$OPENFLARE_INSTALL_DIR is not the top-level of its git checkout"
}

validate_checkout_origin_url_or_die() {
  local url=$1
  case $url in
    [hH][tT][tT][pP]://*)
      die_input 'E_CHECKOUT_REPO' \
        "$OPENFLARE_INSTALL_DIR origin uses plaintext HTTP; refusing to fetch release content over plaintext (reclone or point origin at the HTTPS/SSH repository URL)"
      ;;
    https://*|git@*:*|ssh://*|file://*|/*) ;;
    *)
      die_input 'E_CHECKOUT_REPO' \
        "$OPENFLARE_INSTALL_DIR origin uses an unsupported git transport; use HTTPS, SSH, file://, or an absolute local path"
      ;;
  esac
}

release_verify_remote_or_die() {
  local origin normalized_origin normalized_expected
  if ! origin=$(git -C "$OPENFLARE_INSTALL_DIR" remote get-url origin 2>/dev/null); then
    die_input 'E_CHECKOUT_REPO' "$OPENFLARE_INSTALL_DIR has no origin remote"
  fi
  validate_checkout_origin_url_or_die "$origin"
  normalized_origin=$(normalize_git_remote_for_compare "$origin")
  normalized_expected=$(normalize_git_remote_for_compare "$OPENFLARE_REPO_URL")
  [[ $normalized_origin == "$normalized_expected" ]] || \
    die_input 'E_CHECKOUT_REPO' "$OPENFLARE_INSTALL_DIR origin does not match the configured release repository"
}

# Network-bound git operations are never interactive and never unbounded:
# credential and SSH prompts fail immediately, a transfer that effectively
# stalls is cut by libcurl, and every operation still has a hard wall clock.
# Checkout is included because a blob-filtered clone lazily backfills the
# working tree through a network fetch. The wall clock is what bounds a peer
# that trickles just enough bytes to satisfy the low-speed probe while never
# completing the release transfer.
release_git_network_exec() {
  (
    export GIT_TERMINAL_PROMPT=0
    # Askpass helpers are evaluated before GIT_TERMINAL_PROMPT and can open
    # their own credential dialog even when that variable is false. Explicitly
    # empty values (not merely unset) disable both Git's direct askpass path
    # and its SSH_ASKPASS fallback. credential.interactive=false tells helpers
    # that understand the contract not to prompt, while still letting them
    # answer silently from their stores.
    export GIT_ASKPASS=''
    export SSH_ASKPASS=''
    export GIT_SSH_COMMAND='ssh -o BatchMode=yes'
    installer_exec_with_timeout 900 git \
      -c credential.interactive=false \
      -c http.lowSpeedLimit=1 \
      -c http.lowSpeedTime=30 \
      "$@"
  )
}

release_git_network_error_detail() {
  local rc=$1
  if ((rc == 124)); then
    printf 'timed out after 900 seconds'
  elif ((rc == 125)); then
    printf 'unable to bound the git operation because no bounded executor is available'
  else
    printf 'git exited with status %s' "$rc"
  fi
}

release_fetch_tag_or_die() {
  local before_object before_commit after_object after_commit err tag_ref
  err="$INSTALLER_TMPDIR/git-fetch.err"
  tag_ref="refs/tags/$OPENFLARE_VERSION"
  before_object=$(git -C "$OPENFLARE_INSTALL_DIR" rev-parse -q --verify "$tag_ref" 2>/dev/null || true)
  before_commit=$(git -C "$OPENFLARE_INSTALL_DIR" rev-parse -q --verify "$tag_ref^{commit}" 2>/dev/null || true)

  local rc=0
  release_git_network_exec -C "$OPENFLARE_INSTALL_DIR" fetch --no-tags origin "$tag_ref:$tag_ref" \
    >"$INSTALLER_TMPDIR/git-fetch.out" 2>"$err" || rc=$?
  if ((rc != 0)); then
    print_file_tail_sanitized "$err" 40 >&2
    die_unavailable 'E_CHECKOUT_TAG' \
      "unable to fetch exact release tag: $OPENFLARE_VERSION ($(release_git_network_error_detail "$rc"))"
  fi

  after_object=$(git -C "$OPENFLARE_INSTALL_DIR" rev-parse -q --verify "$tag_ref" 2>/dev/null || true)
  after_commit=$(git -C "$OPENFLARE_INSTALL_DIR" rev-parse -q --verify "$tag_ref^{commit}" 2>/dev/null || true)
  [[ -n $after_object && -n $after_commit ]] || \
    die_unavailable 'E_CHECKOUT_TAG' "release tag did not resolve after fetch: $OPENFLARE_VERSION"
  if [[ -n $before_object && $before_object != "$after_object" ]]; then
    die_input 'E_CHECKOUT_TAG' "local tag object $OPENFLARE_VERSION differs from the remote tag; refusing to clobber it"
  fi
  if [[ -n $before_commit && $before_commit != "$after_commit" ]]; then
    die_input 'E_CHECKOUT_TAG' "local tag target $OPENFLARE_VERSION differs from the remote tag; refusing to clobber it"
  fi
}

release_assert_tracked_clean_or_die() {
  local dirty
  dirty=$(git -C "$OPENFLARE_INSTALL_DIR" status --porcelain=v1 --untracked-files=no 2>/dev/null) || \
    die_unavailable 'E_CHECKOUT' 'unable to inspect git checkout status'
  if [[ -n $dirty ]]; then
    printf '%s\n' "$dirty" >&2
    die_input 'E_CHECKOUT_DIRTY' 'tracked local modifications are present; refusing automatic checkout'
  fi
}

release_checkout_exact_tag_or_die() {
  local err target head tag_ref
  err="$INSTALLER_TMPDIR/git-checkout.err"
  tag_ref="refs/tags/$OPENFLARE_VERSION"

  local checkout_rc=0
  release_git_network_exec -C "$OPENFLARE_INSTALL_DIR" checkout --detach "$tag_ref" \
    >"$INSTALLER_TMPDIR/git-checkout.out" 2>"$err" || checkout_rc=$?
  if ((checkout_rc != 0)); then
    print_file_tail_sanitized "$err" 60 >&2
    die_unavailable 'E_CHECKOUT' \
      "unable to checkout exact release tag: $OPENFLARE_VERSION ($(release_git_network_error_detail "$checkout_rc"))"
  fi

  target=$(git -C "$OPENFLARE_INSTALL_DIR" rev-parse "$tag_ref^{commit}" 2>/dev/null || true)
  head=$(git -C "$OPENFLARE_INSTALL_DIR" rev-parse HEAD 2>/dev/null || true)
  [[ -n $target && $head == "$target" ]] || \
    die_unavailable 'E_CHECKOUT' "checkout HEAD does not equal $OPENFLARE_VERSION"
}

release_remove_clone_staging_or_die() {
  local staging=$1 parent=$2 base=$3
  local expected_prefix="$parent/.${base}.clone."
  [[ -n $staging && $staging == "$expected_prefix"* ]] || \
    die_unavailable 'E_CHECKOUT' "internal error: refusing to remove unexpected clone staging path: $staging"
  rm -rf -- "$staging" 2>/dev/null || \
    die_unavailable 'E_CHECKOUT' "unable to remove failed clone staging directory: $staging"
}

# A SIGKILL/power-loss mid-clone cannot run the failure-path removals below,
# so partial staging repositories accumulate beside the install directory.
# Sweep them before creating a new staging directory — only while this
# process holds the install lock, which proves no live peer owns a matching
# directory; a lockless caller must sweep nothing. Only real directories
# matching the exact mktemp suffix shape are removed, through the same
# prefix-validated guard as the failure paths; symlinks and plain files with
# a matching name are left for the operator.
release_sweep_stale_clone_staging() {
  local parent=$1 base=$2 candidate
  [[ ${INSTALLER_DRY_RUN:-0} == 1 ]] && return 0
  installer_holds_install_lock || return 0
  for candidate in "$parent"/."$base".clone.??????; do
    [[ -d $candidate && ! -L $candidate ]] || continue
    release_remove_clone_staging_or_die "$candidate" "$parent" "$base"
  done
}

# Clone into a private sibling first and publish only after git proves the
# result is a checkout. A network/control-C failure can then never poison the
# configured install path: the staging path is installer-created, uniquely
# named, mode 0700, and safe to remove. A SIGKILL/power loss that skips the
# failure-path removal still leaves only a hidden sibling behind — never
# occupying or corrupting the install path — and the next locked run sweeps
# it before creating its own staging directory.
release_clone_initial_checkout_or_die() {
  local parent base staging err
  parent=${OPENFLARE_INSTALL_DIR%/*}
  [[ -n $parent ]] || parent=/
  base=${OPENFLARE_INSTALL_DIR##*/}
  if [[ ! -d $parent ]]; then
    mkdir -p -- "$parent" || die_unavailable 'E_CHECKOUT' "unable to create parent directory: $parent"
  fi

  release_sweep_stale_clone_staging "$parent" "$base"
  staging=$(mktemp -d "$parent/.${base}.clone.XXXXXX" 2>/dev/null) || \
    die_unavailable 'E_CHECKOUT' "unable to create private clone staging directory below $parent"
  chmod 0700 "$staging" 2>/dev/null || true
  err="$INSTALLER_TMPDIR/git-clone.err"
  local rc=0
  release_git_network_exec clone --no-checkout --filter=blob:none "$OPENFLARE_REPO_URL" "$staging" \
    >"$INSTALLER_TMPDIR/git-clone.out" 2>"$err" || rc=$?
  if ((rc != 0)); then
    release_remove_clone_staging_or_die "$staging" "$parent" "$base"
    print_file_tail_sanitized "$err" 60 >&2
    die_unavailable 'E_CHECKOUT' \
      "unable to clone release repository into $OPENFLARE_INSTALL_DIR ($(release_git_network_error_detail "$rc"))"
  fi
  if ! git -C "$staging" rev-parse --show-toplevel >/dev/null 2>&1; then
    release_remove_clone_staging_or_die "$staging" "$parent" "$base"
    die_unavailable 'E_CHECKOUT' 'clone exited successfully but did not produce a usable git checkout'
  fi

  # The target either did not exist or was an empty directory when this flow
  # started. Recheck before publish: rmdir is safe because it can only remove
  # a still-empty directory; a racy non-empty target fails instead of being
  # overwritten. A publish failure removes only our own staging directory.
  if [[ -e $OPENFLARE_INSTALL_DIR || -L $OPENFLARE_INSTALL_DIR ]]; then
    if [[ -d $OPENFLARE_INSTALL_DIR && ! -L $OPENFLARE_INSTALL_DIR ]] && \
       checkout_directory_is_empty "$OPENFLARE_INSTALL_DIR" && \
       rmdir -- "$OPENFLARE_INSTALL_DIR" 2>/dev/null; then
      :
    else
      release_remove_clone_staging_or_die "$staging" "$parent" "$base"
      die_input 'E_CHECKOUT_REPO' "$OPENFLARE_INSTALL_DIR changed while the release clone was being prepared; refusing to overwrite it"
    fi
  fi
  if ! mv -- "$staging" "$OPENFLARE_INSTALL_DIR" 2>/dev/null; then
    release_remove_clone_staging_or_die "$staging" "$parent" "$base"
    die_unavailable 'E_CHECKOUT' "unable to publish completed clone staging directory to $OPENFLARE_INSTALL_DIR"
  fi
}

# The installer runs with umask 077, so a fresh clone leaves every file
# mode 600 and every directory mode 700. Containers running as non-root
# (worker-dns/CoreDNS and friends) read checkout content through bind
# mounts and fail with permission denied. Tracked content is public upstream
# material, but the checkout directory also carries untracked files that a
# blanket recursive chmod would expose to every local user: the legacy
# migration leaves a mode-0600 .env with master secrets and
# .aio-config/secrets/database_url inside the checkout, and operators drop
# their own files there. Normalize only what git tracks — files plus their
# parent directories — never recursively, so untracked material keeps its
# restrictive modes. a+rX preserves every existing execute bit, keeping
# git's tracked-mode state clean. Enumeration failure is fatal: there is no
# safe recursive fallback.
release_normalize_checkout_permissions_or_die() {
  local lsfiles="$INSTALLER_TMPDIR/git-lsfiles.out"
  local err="$INSTALLER_TMPDIR/git-lsfiles.err"
  local rel parent path
  local -a batch=()

  # Enumeration comes before the first mutation: when the directory is not
  # a readable git checkout, nothing gets chmodded at all.
  if ! git -C "$OPENFLARE_INSTALL_DIR" ls-files -z >"$lsfiles" 2>"$err"; then
    print_file_tail_sanitized "$err" 40 >&2
    die_unavailable 'E_CHECKOUT' "unable to enumerate tracked files in $OPENFLARE_INSTALL_DIR; refusing to normalize permissions"
  fi

  chmod a+rX "$OPENFLARE_INSTALL_DIR" 2>/dev/null || \
    die_unavailable 'E_CHECKOUT' "unable to normalize checkout permissions in $OPENFLARE_INSTALL_DIR"

  # Filenames are NUL-delimited because tracked paths may contain whitespace
  # or newlines; newline-splitting would turn a crafted filename into extra
  # chmod targets. Symlinks are skipped: a tracked symlink carries no
  # permission bits of its own, and chmod would follow it onto whatever it
  # points at — potentially an untracked secret or a file outside the
  # checkout. Duplicate parent directories are harmless because chmod is
  # idempotent; batching only bounds the argv size.
  while IFS= read -r -d '' rel; do
    path="$OPENFLARE_INSTALL_DIR/$rel"
    if [[ ! -L $path ]]; then
      batch+=("$path")
    fi
    parent=$rel
    while [[ $parent == */* ]]; do
      parent=${parent%/*}
      batch+=("$OPENFLARE_INSTALL_DIR/$parent")
    done
    if ((${#batch[@]} >= 200)); then
      chmod a+rX "${batch[@]}" 2>/dev/null || \
        die_unavailable 'E_CHECKOUT' "unable to normalize checkout permissions in $OPENFLARE_INSTALL_DIR"
      batch=()
    fi
  done <"$lsfiles"
  if ((${#batch[@]} > 0)); then
    chmod a+rX "${batch[@]}" 2>/dev/null || \
      die_unavailable 'E_CHECKOUT' "unable to normalize checkout permissions in $OPENFLARE_INSTALL_DIR"
  fi
}

ensure_exact_release_checkout() {
  validate_repo_url_or_die "$OPENFLARE_REPO_URL"
  release_print_plan

  release_quarantine_incomplete_clone_or_die

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would ensure $OPENFLARE_INSTALL_DIR is exactly $OPENFLARE_VERSION"
    if [[ -d $OPENFLARE_INSTALL_DIR/.git || -f $OPENFLARE_INSTALL_DIR/.git ]]; then
      release_verify_top_level_or_die
      release_verify_remote_or_die
      release_assert_tracked_clean_or_die
    fi
    return 0
  fi

  local fresh_clone=0
  if [[ ! -e $OPENFLARE_INSTALL_DIR ]] || checkout_directory_is_empty "$OPENFLARE_INSTALL_DIR"; then
    release_clone_initial_checkout_or_die
    fresh_clone=1
  else
    release_verify_top_level_or_die
    release_verify_remote_or_die
  fi

  release_fetch_tag_or_die
  if [[ $fresh_clone == 0 ]]; then
    release_assert_tracked_clean_or_die
  fi
  release_checkout_exact_tag_or_die
  release_assert_tracked_clean_or_die
  release_normalize_checkout_permissions_or_die
  log_verbose "exact release checkout ready: $OPENFLARE_VERSION"
}

release_checkout_file_exists() {
  local relative=$1
  [[ -f "$OPENFLARE_INSTALL_DIR/$relative" ]]
}

release_assert_m3_template_inputs() {
  local missing=()
  release_checkout_file_exists 'deploy/docker/all-in-one/traefik/traefik.template.yml' || \
    missing+=('deploy/docker/all-in-one/traefik/traefik.template.yml')
  release_checkout_file_exists 'deploy/docker/all-in-one/traefik/edge-routes.template.yml' || \
    missing+=('deploy/docker/all-in-one/traefik/edge-routes.template.yml')
  if [[ ${OPENFLARE_ENABLE_GIT_DEPLOY:-0} == 1 ]]; then
    release_checkout_file_exists 'deploy/docker/all-in-one/traefik/github-webhook.template.yml' || \
      missing+=('deploy/docker/all-in-one/traefik/github-webhook.template.yml')
  fi
  if [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]]; then
    release_checkout_file_exists 'deploy/docker/all-in-one/traefik/build-registry.template.yml' || \
      missing+=('deploy/docker/all-in-one/traefik/build-registry.template.yml')
  fi

  if ((${#missing[@]})); then
    local joined
    joined=$(printf '%s ' "${missing[@]}")
    integration_gap \
      'file-provider Traefik templates' \
      'M3' \
      "missing from target release checkout: ${joined% }"
  fi
}
