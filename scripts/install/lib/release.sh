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
# fragments without `.git`. Never auto-delete a non-empty directory: it may
# contain operator material, and deletion is the kind of cleanup that must be
# an explicit human decision. Detection exists only to replace the misleading
# generic "not a checkout" error with exact safe remediation.
release_install_dir_looks_like_failed_clone() {
  if [[ -e $OPENFLARE_INSTALL_DIR/.git || -L $OPENFLARE_INSTALL_DIR/.git ]]; then
    ! git -C "$OPENFLARE_INSTALL_DIR" rev-parse --show-toplevel >/dev/null 2>&1
    return $?
  fi
  release_install_dir_has_source_layout_evidence
}

release_fail_if_incomplete_clone_or_die() {
  [[ -d $OPENFLARE_INSTALL_DIR ]] || return 0
  checkout_directory_is_empty "$OPENFLARE_INSTALL_DIR" && return 0
  release_install_dir_looks_like_failed_clone || return 0

  die_input 'E_CHECKOUT_INCOMPLETE' \
    "$OPENFLARE_INSTALL_DIR is non-empty but is not a usable git checkout; its shape is consistent with an interrupted or corrupt clone. The installer will not delete a non-empty directory automatically: inspect it, preserve anything you need, then move/remove the directory yourself (or repair it into a clean checkout of the configured release repository) and rerun the installer"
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

release_fetch_tag_or_die() {
  local before_object before_commit after_object after_commit err tag_ref
  err="$INSTALLER_TMPDIR/git-fetch.err"
  tag_ref="refs/tags/$OPENFLARE_VERSION"
  before_object=$(git -C "$OPENFLARE_INSTALL_DIR" rev-parse -q --verify "$tag_ref" 2>/dev/null || true)
  before_commit=$(git -C "$OPENFLARE_INSTALL_DIR" rev-parse -q --verify "$tag_ref^{commit}" 2>/dev/null || true)

  if ! git -C "$OPENFLARE_INSTALL_DIR" fetch --no-tags origin "$tag_ref:$tag_ref" >"$INSTALLER_TMPDIR/git-fetch.out" 2>"$err"; then
    print_file_tail_sanitized "$err" 40 >&2
    die_unavailable 'E_CHECKOUT_TAG' "unable to fetch exact release tag: $OPENFLARE_VERSION"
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

  if ! git -C "$OPENFLARE_INSTALL_DIR" checkout --detach "$tag_ref" >"$INSTALLER_TMPDIR/git-checkout.out" 2>"$err"; then
    print_file_tail_sanitized "$err" 60 >&2
    die_unavailable 'E_CHECKOUT' "unable to checkout exact release tag: $OPENFLARE_VERSION"
  fi

  target=$(git -C "$OPENFLARE_INSTALL_DIR" rev-parse "$tag_ref^{commit}" 2>/dev/null || true)
  head=$(git -C "$OPENFLARE_INSTALL_DIR" rev-parse HEAD 2>/dev/null || true)
  [[ -n $target && $head == "$target" ]] || \
    die_unavailable 'E_CHECKOUT' "checkout HEAD does not equal $OPENFLARE_VERSION"
}

release_clone_initial_checkout_or_die() {
  local parent
  parent=${OPENFLARE_INSTALL_DIR%/*}
  [[ -n $parent ]] || parent=/
  if [[ ! -d $parent ]]; then
    mkdir -p -- "$parent" || die_unavailable 'E_CHECKOUT' "unable to create parent directory: $parent"
  fi

  local err
  err="$INSTALLER_TMPDIR/git-clone.err"
  if ! git clone --no-checkout --filter=blob:none "$OPENFLARE_REPO_URL" "$OPENFLARE_INSTALL_DIR" \
    >"$INSTALLER_TMPDIR/git-clone.out" 2>"$err"; then
    print_file_tail_sanitized "$err" 60 >&2
    die_unavailable 'E_CHECKOUT' "unable to clone release repository into $OPENFLARE_INSTALL_DIR"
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

  release_fail_if_incomplete_clone_or_die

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

  if ((${#missing[@]})); then
    local joined
    joined=$(printf '%s ' "${missing[@]}")
    integration_gap \
      'file-provider Traefik templates' \
      'M3' \
      "missing from target release checkout: ${joined% }"
  fi
}
