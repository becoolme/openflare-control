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

compose_secret_environment_key_list() {
  local key var_name value list=''
  for key in "${INSTALLER_SECRET_KEY_LIST[@]}"; do
    var_name="SECRET_$key"
    value=${!var_name:-}
    # Only keys deliberately exported by compose_export_secret_environment may
    # survive. An absent/ungenerated secret must not let a stale caller value
    # through merely because the key name is part of the secret contract.
    [[ -n $value ]] || continue
    if [[ -z $list ]]; then
      list=$key
    else
      list+=":$key"
    fi
  done
  printf '%s' "$list"
}

# Compose interpolation must be governed by the installer-generated .env file,
# not by whichever OpenFlare variables happened to survive sudo -E. Run every
# Docker operation with only PATH/HOME; compose invocations additionally carry
# the deliberate environment-backed secret names exported in the subshell just
# before exec. Docker endpoint selection variables are deliberately absent:
# this installer has no supported custom DOCKER_HOST/DOCKER_CONTEXT input.
compose_controlled_docker() {
  local controlled_keys
  controlled_keys=$(compose_secret_environment_key_list)
  (
    compose_export_secret_environment
    installer_controlled_environment_exec "$controlled_keys" docker "$@"
  )
}

compose_command() {
  local compose_file="$OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.yml"
  local -a cmd=(compose --env-file "$OPENFLARE_ENV_FILE" -f "$compose_file")

  if [[ ${OPENFLARE_ENABLE_CONTAINERS:-0} == 1 ]]; then
    local overlay="$OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.containers.yml"
    [[ -f $overlay ]] || \
      die_input 'E_COMPOSE_CONFIG' "release $OPENFLARE_VERSION has no Containers overlay ($overlay); choose a newer release or drop --enable-containers"
    cmd+=(-f "$overlay")
    if [[ ${OPENFLARE_ENABLE_STANDALONE_CONTAINERS:-0} == 1 ]]; then
      local standalone_overlay="$OPENFLARE_INSTALL_DIR/docker-compose.all-in-one.standalone-containers.yml"
      [[ -f $standalone_overlay ]] || \
        die_input 'E_COMPOSE_CONFIG' "release $OPENFLARE_VERSION has no Standalone containers overlay ($standalone_overlay); choose a newer release or drop --enable-standalone-containers"
      cmd+=(-f "$standalone_overlay")
    fi
    cmd+=(--profile containers)
  fi
  cmd+=(--profile tls)

  if [[ $OPENFLARE_ENABLE_UPDATER == 1 ]]; then
    cmd+=(--profile update)
  fi
  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY == 1 ]]; then
    cmd+=(--profile gitdeploy)
  fi
  if [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]]; then
    cmd+=(--profile builds)
  fi

  compose_controlled_docker "${cmd[@]}" "$@"
}

# Compose names the fixed project's database volume
# openflare-all-in-one_plane-db. Query both the compose labels and the exact
# fallback name: either one is proof that a pre-existing data volume will be
# attached to the next postgres container.
openflare_plane_db_volume_name() {
  local exact='openflare-all-in-one_plane-db'
  local names=''
  command_exists docker || return 1
  names=$(installer_controlled_docker volume ls \
    --filter label=com.docker.compose.project=openflare-all-in-one \
    --filter label=com.docker.compose.volume=plane-db \
    --format '{{.Names}}' 2>/dev/null || true)
  # Docker's volume list format uses Name (singular); accept Names as well so
  # tests and future Docker output shapes do not silently blind the guard.
  if [[ -z $names ]]; then
    names=$(installer_controlled_docker volume ls \
      --filter label=com.docker.compose.project=openflare-all-in-one \
      --filter label=com.docker.compose.volume=plane-db \
      --format '{{.Name}}' 2>/dev/null || true)
  fi
  if [[ -n $names ]]; then
    printf '%s\n' "${names%%$'\n'*}"
    return 0
  fi
  if installer_controlled_docker volume inspect "$exact" >/dev/null 2>&1; then
    printf '%s\n' "$exact"
    return 0
  fi
  return 1
}

# Return 0 only when the volume definitely contains postgres data (or
# non-empty content postgres will refuse to initialize), 1 when it is
# verifiably empty, and 2 when the state cannot honestly be determined.
postgres_volume_has_initialized_database() {
  local volume=$1
  local mountpoint entries
  mountpoint=$(installer_controlled_docker volume inspect --format '{{.Mountpoint}}' "$volume" 2>/dev/null) || \
    return 2
  mountpoint=${mountpoint%%$'\n'*}
  [[ $mountpoint == /* && -d $mountpoint && ! -L $mountpoint ]] || return 2
  if [[ -s $mountpoint/PG_VERSION ]]; then
    return 0
  fi
  [[ -r $mountpoint && -x $mountpoint ]] || return 2
  entries=$(find "$mountpoint" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null) || \
    return 2
  if [[ -z $entries ]]; then
    return 1
  fi
  # Non-empty without PG_VERSION is not safely initializable either: postgres
  # initdb itself refuses a non-empty data directory. Treat it as occupied.
  return 0
}

postgres_password_recovery_material_present() {
  local rc
  [[ -n ${INSTALLER_LEGACY_SECRET_POSTGRES_PASSWORD:-} ]] && return 0
  [[ -f $OPENFLARE_ENV_FILE ]] || return 1
  if dotenv_get "$OPENFLARE_ENV_FILE" POSTGRES_PASSWORD; then
    [[ -n $DOTENV_VALUE ]]
    return $?
  else
    rc=$?
  fi
  [[ $rc == 1 ]] || \
    die_input 'E_ENV_FILE' "$OPENFLARE_ENV_FILE contains duplicate active POSTGRES_PASSWORD entries"
  return 1
}

# PostgreSQL initializes POSTGRES_PASSWORD only once. When the config root is
# gone but the volume remains, generating a fresh password cannot ever repair
# authentication: the database keeps the old credential and the entrypoint
# silently skips initialization. Fail before writing replacement state. The
# installer deliberately does not rotate the database password or remove the
# volume; both are operator-visible disaster-recovery decisions.
postgres_volume_recovery_guard_or_die() {
  local volume
  case ${INSTALLER_STAGE:-install} in
    preflight|configure|install) ;;
    *) return 0 ;;
  esac
  postgres_password_recovery_material_present && return 0
  volume=$(openflare_plane_db_volume_name 2>/dev/null) || return 0
  [[ -n $volume ]] || return 0

  local state=2
  if postgres_volume_has_initialized_database "$volume"; then
    state=0
  else
    state=$?
  fi
  case $state in
    1)
      # A verifiably empty volume will be initialized with the password this
      # installer is about to generate, so there is no auth deadlock.
      return 0
      ;;
    2)
      die_input 'E_POSTGRES_VOLUME_UNKNOWN' \
        "postgres volume $volume exists, but the installer cannot determine whether it is initialized and no persisted POSTGRES_PASSWORD is available. Refusing to generate a credential that may strand the database. Inspect the volume mountpoint for PG_VERSION; restore/seed the original password, or stop the stack and remove the volume yourself with: docker volume rm $volume. See docs/operations.md#disaster-recovery"
      ;;
  esac

  die_input 'E_POSTGRES_VOLUME_ORPHAN' \
    "postgres volume $volume exists, but no persisted POSTGRES_PASSWORD is available in $OPENFLARE_ENV_FILE or the legacy checkout env. Reinstalling now would generate a new password that the existing database will never accept. Recovery is deliberate: preferred: restore the backup/config root containing the original .env (scripts/restore.sh for a backup archive); if you know or deliberately reset the database password, seed exactly POSTGRES_PASSWORD=<password> in $OPENFLARE_ENV_FILE and rerun; if the database is disposable, stop the OpenFlare containers and remove the volume yourself with: docker volume rm $volume. See docs/operations.md#disaster-recovery. The installer never rotates the database password or deletes the volume automatically"
}

# A first-party compose reference is either the exact release-tag reference
# used by the git checkout, or that same tag plus the release-train digest
# stamped into the signed direct-compose bundle. When the authenticated
# evidence is already available locally, the stamped digest must match it;
# post-pull daemon evidence remains the final admission gate either way.
compose_validate_first_party_image_reference_or_die() {
  local image=$1
  local digest expected
  case $image in
    *@*@*)
      die_input 'E_COMPOSE_CONFIG' "first-party compose image has a malformed digest suffix: $image"
      ;;
  esac
  case $image in
    *:"$OPENFLARE_VERSION")
      [[ $image != *@sha256:* ]] || \
        die_input 'E_COMPOSE_CONFIG' "first-party compose image has a malformed digest suffix: $image"
      return 0
      ;;
    *:"$OPENFLARE_VERSION"@sha256:*)
      digest=${image##*@}
      [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || \
        die_input 'E_COMPOSE_CONFIG' "first-party compose image has a malformed digest suffix: $image"
      if [[ -s $INSTALLER_TMPDIR/release-image-digests.txt ]]; then
        expected=$(compose_expected_digest_for_image_or_die "$image" "$INSTALLER_TMPDIR/release-image-digests.txt")
        [[ $digest == "$expected" ]] || \
          die_input 'E_COMPOSE_CONFIG' "first-party compose image digest does not match release evidence for $image"
      fi
      return 0
      ;;
  esac
  die_input 'E_COMPOSE_CONFIG' "first-party compose image is not the exact release-tag reference for $OPENFLARE_VERSION: $image"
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

  # `$$` is Compose's escape for a literal dollar passed through to the
  # container command line (for example shell parameter expansion in the
  # containers overlay). Strip those escapes before looking for genuinely
  # unresolved interpolation placeholders.
  if sed 's/\$\$//g' "$out" | grep -Eq '\$\{|<cloudflare-ip-range>|REPLACE_ME'; then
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
      *openflare-plane:"$OPENFLARE_VERSION"|*openflare-plane:"$OPENFLARE_VERSION"@sha256:*) found_plane=1 ;;
    esac
  done <<<"$images"
  if [[ $found_plane != 1 ]]; then
    die_input 'E_COMPOSE_CONFIG' "compose images do not include openflare-plane:$OPENFLARE_VERSION"
  fi
  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY == 1 ]]; then
    local found_runner=0 builder_image=''
    while IFS= read -r image; do
      case $image in
        *openflare-git-runner:"$OPENFLARE_VERSION"|*openflare-git-runner:"$OPENFLARE_VERSION"@sha256:*) found_runner=1 ;;
      esac
    done <<<"$images"
    [[ $found_runner == 1 ]] || \
      die_input 'E_COMPOSE_CONFIG' "compose images do not include openflare-git-runner:$OPENFLARE_VERSION"
    builder_image=$(compose_git_builder_image_or_die)
    log_verbose "git builder image pinned: $builder_image"
  fi

  # Supply-chain shape of the rendered release: first-party train members are
  # selected by the exact release tag (they are verified against the release
  # build digest evidence after pulling), while every third-party dependency is
  # a digest-pinned reference. A mutable third-party tag in the rendered model
  # is never pulled.
  while IFS= read -r image; do
    [[ -n $image ]] || continue
    case ${image##*/} in
      openflare-*)
        compose_validate_first_party_image_reference_or_die "$image"
        ;;
      *)
        [[ $image =~ @sha256:[0-9a-f]{64}$ ]] || \
          die_input 'E_COMPOSE_CONFIG' "third-party compose image is not digest-pinned: $image"
        ;;
    esac
  done <<<"$images"

  log_verbose 'docker compose static validation passed'
}

compose_release_image_digests_url() {
  printf 'https://github.com/becoolme/openflare-control/releases/download/%s/image-digests.txt' "$OPENFLARE_VERSION"
}

# Download the exact-tag digest evidence and authenticate it before any use:
# first the sigstore bundle verification (signature over the exact bytes,
# exact release-workflow identity, then the signed commit binding against the
# checkout), and only then the line-oriented shape validation that parses the
# now-authenticated content. Pass --skip-commit-binding from flows that never
# resolve the target tag in the checkout (updater repair reuses the existing
# checkout rather than checking out the target release).
#
# The install flow fetches this evidence early, immediately after the
# exact-tag checkout and before configuration writes, template rendering, or
# compose validation consume any checkout content: a clobbered tag dies at
# the commit binding before its compose model is trusted further. The pull
# path then reuses the already-verified evidence file instead of
# downloading it a second time.
compose_fetch_release_image_digests_or_die() {
  local skip_commit_binding=0 url err
  if [[ ${1:-} == '--skip-commit-binding' ]]; then
    skip_commit_binding=1
  fi
  err="$INSTALLER_TMPDIR/release-image-digests.curl.err"
  url=$(compose_release_image_digests_url)
  local digest_file="$INSTALLER_TMPDIR/release-image-digests.txt"
  # curl's --max-filesize is not enforced for chunked responses, so the body
  # streams through a byte-capped sink instead: head writes at most 65537
  # bytes and then exits, SIGPIPEing curl mid-transfer — the download can
  # never fill the tempdir before sigstore verification runs. Exactly 65537
  # bytes on disk means the cap was hit, which is a hard refusal either way
  # (the legitimate asset is a few KiB); any other curl or sink failure is the
  # honest download error. --max-filesize stays as cheap early evidence for
  # endpoints honest enough to declare a length.
  # The download lands in a scratch file and moves into place only once it
  # is complete and inside the bound: a failed or oversized transfer must
  # never destroy evidence a previous verified fetch left behind.
  local download_file="$INSTALLER_TMPDIR/release-image-digests.download"
  local download_rc=0
  installer_curl_download_capped "$url" "$download_file" 65536 "$err" curl \
    -fsSL --connect-timeout 5 --max-time 20 --max-filesize 65536 \
    "${INSTALLER_CURL_CA_ARGS[@]}" || download_rc=$?
  if (( download_rc == 63 )); then
    # The capped scratch file is left in place on purpose: it is at most
    # 65537 bytes of forensic evidence about a hostile or broken endpoint,
    # and the installer tmpdir is reaped either way.
    die_unavailable 'E_IMAGE_DIGEST' "release image digest evidence for $OPENFLARE_VERSION exceeded the 64 KiB installer bound; refusing to pull unverifiable release images"
  fi
  if (( download_rc != 0 )); then
    rm -f -- "$download_file"
    print_file_tail_sanitized "$err" 40 >&2
    die_unavailable 'E_IMAGE_DIGEST' "unable to download the release image digest evidence for $OPENFLARE_VERSION ($url); refusing to pull unverifiable release images"
  fi
  mv -f -- "$download_file" "$digest_file"
  sigstore_verify_release_digest_evidence_or_die "$skip_commit_binding"
  compose_validate_release_image_digest_asset_or_die "$INSTALLER_TMPDIR/release-image-digests.txt"
}

# Early evidence fetch for the install/configure flow: authenticate the
# release evidence (and with it the checkout's commit binding) before any
# checkout content is consumed. Sets INSTALLER_RELEASE_DIGESTS_VERIFIED so
# the pull path reuses this exact verified file. Dry-run performs no fetch,
# mirroring the pull path's dry-run contract.
compose_fetch_release_image_digests_early_or_die() {
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info "dry-run: would download and sigstore-verify the release image digest evidence for $OPENFLARE_VERSION and bind it to the checkout commit"
    return 0
  fi
  compose_fetch_release_image_digests_or_die
  INSTALLER_RELEASE_DIGESTS_VERIFIED=1
}

# The release asset is line-oriented evidence generated by the release-images
# workflow: comments plus exactly one whitespace-free repository@sha256 token
# per release-train image. Reject anything else rather than extracting a
# convenient subset — verification metadata must never fail open.
compose_validate_release_image_digest_asset_or_die() {
  local file=$1 line repo digest name duplicate='' count=0
  [[ -s $file ]] || die_unavailable 'E_IMAGE_DIGEST' 'downloaded release image digest evidence is empty'
  compose_validate_release_platform_evidence_or_die "$file"
  while IFS= read -r line || [[ -n $line ]]; do
    [[ -n $line ]] || continue
    case $line in \#*) continue ;; esac
    [[ $line =~ ^[^[:space:]]+@sha256:[0-9a-f]{64}$ ]] || \
      die_unavailable 'E_IMAGE_DIGEST' "malformed release image digest evidence line: $line"
    repo=${line%@sha256:*}
    digest=${line##*@}
    name=${repo##*/}
    [[ $name == openflare-* ]] || \
      die_unavailable 'E_IMAGE_DIGEST' "release image digest evidence contains a non-OpenFlare image: $line"
    if printf '%s\n' "$duplicate" | grep -Fqx "$name"; then
      die_unavailable 'E_IMAGE_DIGEST' "release image digest evidence repeats $name"
    fi
    duplicate+="$name"$'\n'
    count=$((count + 1))
  done <"$file"
  # Completeness is part of the admission contract: a tampered/truncated asset
  # must not become valid merely because it covers the subset this install
  # happens to pull. Keep this list aligned with the release workflow's
  # thirteen-image train and the published image inventory in
  # docs/image-pinning.md.
  local required
  for required in \
    openflare-host openflare-provider openflare-sql openflare-cell-controller \
    openflare-container-agent openflare-plane openflare-console openflare-updater \
    openflare-git-builder openflare-git-runner openflare-cell-router openflare-backup-runner \
    openflare-build-runner; do
    if ! printf '%s' "$duplicate" | grep -Fqx "$required"; then
      die_unavailable 'E_IMAGE_DIGEST' "release image digest evidence is incomplete; missing $required"
    fi
    local platform
    for platform in $(compose_release_platforms "$file" | tr ',' '\n'); do
      compose_release_platform_digest_for_image_or_die "$platform" "$required" "$file" >/dev/null || \
        die_unavailable 'E_IMAGE_DIGEST' "release image digest evidence is incomplete; missing $platform for $required"
    done
  done
  ((count == 13)) || \
    die_unavailable 'E_IMAGE_DIGEST' "release image digest evidence has $count entries, expected exactly 13"
}

# Parse and validate the comment-only multi-platform evidence. A record
# without a `# platforms:` header is a legacy single-platform record and keeps
# the pre-multi-arch behavior. Any platform-digest comment in a record without
# that header is malformed evidence, never silently ignored.
compose_release_platforms() {
  local file=$1 line platforms=''
  while IFS= read -r line || [[ -n $line ]]; do
    case $line in
      '# platforms:'*)
        platforms=${line#\# platforms:}
        platforms=${platforms//[[:space:]]/}
        ;;
    esac
  done <"$file"
  case $platforms in
    '') printf '' ;;
    linux/amd64,linux/arm64|linux/arm64,linux/amd64) printf 'linux/amd64,linux/arm64' ;;
    *)
      die_unavailable 'E_IMAGE_DIGEST' "release image digest evidence names an unsupported platform set: $platforms"
      ;;
  esac
}

compose_validate_release_platform_evidence_or_die() {
  local file=$1 line platforms platform name manifest config seen_platform=0
  platforms=$(compose_release_platforms "$file")
  while IFS= read -r line || [[ -n $line ]]; do
    case $line in
      '# platform-digest:'*)
        [[ -n $platforms ]] || \
          die_unavailable 'E_IMAGE_DIGEST' 'release image digest evidence has platform digests but no platform list'
        [[ $line =~ ^#\ platform-digest:\ (linux/(amd64|arm64))\ (openflare-[a-z0-9]+(-[a-z0-9]+)*)\ manifest=(sha256:[0-9a-f]{64})\ config=(sha256:[0-9a-f]{64})$ ]] || \
          die_unavailable 'E_IMAGE_DIGEST' "malformed release platform digest evidence line: $line"
        platform=${BASH_REMATCH[1]}
        name=${BASH_REMATCH[3]}
        manifest=${BASH_REMATCH[5]}
        config=${BASH_REMATCH[6]}
        case ",$platforms," in
          *",$platform,"*) ;;
          *) die_unavailable 'E_IMAGE_DIGEST' "release image digest evidence records $platform but does not list it" ;;
        esac
        [[ $manifest =~ ^sha256:[0-9a-f]{64}$ && $config =~ ^sha256:[0-9a-f]{64}$ ]] || \
          die_unavailable 'E_IMAGE_DIGEST' "malformed release platform digest evidence line: $line"
        seen_platform=1
        ;;
    esac
  done <"$file"
  if [[ -n $platforms && $seen_platform != 1 ]]; then
    die_unavailable 'E_IMAGE_DIGEST' 'release image digest evidence declares platforms but records no platform digests'
  fi
}

compose_release_platform_digest_for_image_or_die() {
  local platform=$1 image=$2 file=$3 line name matched_platform matched_manifest matched_config
  local manifest='' config=''
  while IFS= read -r line || [[ -n $line ]]; do
    case $line in
      '# platform-digest:'*)
        [[ $line =~ ^#\ platform-digest:\ (linux/(amd64|arm64))\ (openflare-[a-z0-9]+(-[a-z0-9]+)*)\ manifest=(sha256:[0-9a-f]{64})\ config=(sha256:[0-9a-f]{64})$ ]] || \
          die_unavailable 'E_IMAGE_DIGEST' "malformed release platform digest evidence line: $line"
        matched_platform=${BASH_REMATCH[1]}
        name=${BASH_REMATCH[3]}
        matched_manifest=${BASH_REMATCH[5]}
        matched_config=${BASH_REMATCH[6]}
        if [[ $matched_platform == "$platform" && $name == "$image" ]]; then
          if [[ -n $manifest && ( $manifest != "$matched_manifest" || $config != "$matched_config" ) ]]; then
            die_unavailable 'E_IMAGE_DIGEST' "release image digest evidence repeats $image for $platform"
          fi
          manifest=$matched_manifest
          config=$matched_config
        fi
        ;;
    esac
  done <"$file"
  [[ -n $manifest ]] || \
    die_unavailable 'E_IMAGE_DIGEST' "release image digest evidence is missing $platform for first-party image $image"
  printf '%s %s' "$manifest" "$config"
}

compose_running_platform_or_die() {
  local machine
  machine=$(uname -m 2>/dev/null || printf 'unknown')
  case $machine in
    x86_64|amd64) printf 'linux/amd64' ;;
    aarch64|arm64) printf 'linux/arm64' ;;
    *) die_unavailable 'E_PREFLIGHT_ARCH' "unsupported architecture: $machine (supported: linux/amd64, linux/arm64)" ;;
  esac
}

compose_image_repo_name() {
  local image=$1 base
  # Strip any registry prefix before removing a tag: a registry port contains
  # a colon too, and parameter expansion must never mistake it for the tag.
  # Strip a digest first: tag+digest references have two colons in their
  # basename, and shortest-suffix expansion would otherwise remove only the
  # digest hex rather than the tag.
  base=${image##*/}
  base=${base%@sha256:*}
  printf '%s' "${base%:*}"
}

compose_expected_digest_for_image_or_die() {
  local image=$1 file=$2 line repo digest evidence_name expected=''
  local name
  name=$(compose_image_repo_name "$image")
  while IFS= read -r line || [[ -n $line ]]; do
    [[ -n $line ]] || continue
    case $line in \#*) continue ;; esac
    repo=${line%@sha256:*}
    digest=${line##*@}
    evidence_name=${repo##*/}
    if [[ $evidence_name == "$name" ]]; then
      if [[ -n $expected && $expected != "$digest" ]]; then
        die_unavailable 'E_IMAGE_DIGEST' "release image digest evidence is ambiguous for $name"
      fi
      expected=$digest
    fi
  done <"$file"
  [[ -n $expected ]] || \
    die_unavailable 'E_IMAGE_DIGEST' "release image digest evidence has no entry for first-party image $image"
  printf '%s' "$expected"
}

compose_verify_first_party_image_digest_or_die() {
  local image=$1 expected=$2
  local expected_platform_manifest=${3:-} expected_platform_config=${4:-} platform=${5:-}
  local repo_digest digest_part repo_name expected_found=0 mismatch='' repo_digests
  local actual_platform actual_id
  repo_digests=$(installer_controlled_docker image inspect "$image" \
    --format '{{range .RepoDigests}}{{.}}{{"\n"}}{{end}}' 2>/dev/null || true)
  [[ -n $repo_digests ]] || \
    die_unavailable 'E_IMAGE_DIGEST' "no repository digest recorded for image: $image"
  while IFS= read -r repo_digest; do
    [[ -n $repo_digest ]] || continue
    [[ $repo_digest =~ ^[^[:space:]]+@sha256:[0-9a-f]{64}$ ]] || \
      die_unavailable 'E_IMAGE_DIGEST' "docker recorded a malformed repository digest for $image: $repo_digest"
    digest_part=${repo_digest##*@}
    repo_name=$(compose_image_repo_name "${repo_digest%@sha256:*}")
    if [[ $digest_part == "$expected" || ( -n $expected_platform_manifest && $digest_part == "$expected_platform_manifest" ) ]]; then
      expected_found=1
    elif [[ $repo_name == "$(compose_image_repo_name "$image")" ]]; then
      mismatch=$repo_digest
    fi
  done <<<"$repo_digests"
  [[ -z $mismatch ]] || \
    die_unavailable 'E_IMAGE_DIGEST' "pulled digest mismatch for $image: docker records $mismatch but release evidence requires $expected; refusing to start the release train"
  [[ $expected_found == 1 ]] || \
    die_unavailable 'E_IMAGE_DIGEST' "pulled digest missing for $image: release evidence requires $expected; refusing to start the release train"

  if [[ -n $expected_platform_config ]]; then
    # The index digest proves the manifest list, but not which platform
    # manifest Docker selected. The OS/architecture pair plus Docker's image
    # ID pin the exact local artifact for the running platform.
    #
    # The image ID is store-dependent: the classic overlay2 store reports the
    # config digest, while the containerd image store reports the digest of
    # the pulled target -- the manifest list when pulled by tag, or the
    # platform image manifest when pulled by digest. Each is a signed,
    # content-addressed digest that pins the platform config (the release
    # pipeline publishes exactly one image manifest per platform in the list),
    # so any of the three is accepted. Anything else fails closed.
    actual_platform=$(installer_controlled_docker image inspect "$image" \
      --format '{{.Os}}/{{.Architecture}}' 2>/dev/null || true)
    actual_id=$(installer_controlled_docker image inspect "$image" \
      --format '{{.Id}}' 2>/dev/null || true)
    [[ $actual_platform == "$platform" ]] || \
      die_unavailable 'E_IMAGE_DIGEST' "pulled platform mismatch for $image: docker reports ${actual_platform:-unknown} but release evidence requires $platform; refusing to start the release train"
    [[ $actual_id =~ ^sha256:[0-9a-f]{64}$ ]] || \
      die_unavailable 'E_IMAGE_DIGEST' "no valid image ID recorded for $image; release evidence requires $expected_platform_config"
    if [[ $actual_id != "$expected_platform_config" &&
      ( -z $expected_platform_manifest || $actual_id != "$expected_platform_manifest" ) &&
      $actual_id != "$expected" ]]; then
      die_unavailable 'E_IMAGE_DIGEST' "pulled platform image ID mismatch for $image: docker records $actual_id but release evidence requires config $expected_platform_config, platform manifest ${expected_platform_manifest:-none} or manifest list $expected; refusing to start the release train"
    fi
  fi
}

compose_verify_release_image_digests_or_die() {
  local images image builder_image='' platforms running_platform=''
  local err="$INSTALLER_TMPDIR/image-digests.err"
  platforms=$(compose_release_platforms "$INSTALLER_TMPDIR/release-image-digests.txt")
  if [[ -n $platforms ]]; then
    running_platform=$(compose_running_platform_or_die)
    case ",$platforms," in
      *",$running_platform,"*) ;;
      *) die_unavailable 'E_IMAGE_DIGEST' "release image digest evidence does not support the running platform $running_platform (supported: $platforms); refusing to start the release train" ;;
    esac
  fi
  if ! images=$(compose_command config --images 2>"$err"); then
    print_file_tail_sanitized "$err" 40 >&2
    die_unavailable 'E_IMAGE_DIGEST' 'unable to list compose images for release digest verification'
  fi
  if builder_image=$(compose_git_builder_image_or_die); then
    if ! printf '%s\n' "$images" | grep -Fxq "$builder_image"; then
      images+=$'\n'"$builder_image"
    fi
  fi
  while IFS= read -r image; do
    [[ -n $image ]] || continue
    case ${image##*/} in
      openflare-*)
        local expected platform_manifest='' platform_config='' platform_record=''
        expected=$(compose_expected_digest_for_image_or_die "$image" "$INSTALLER_TMPDIR/release-image-digests.txt")
        if [[ -n $platforms ]]; then
          platform_record=$(compose_release_platform_digest_for_image_or_die \
            "$running_platform" "$(compose_image_repo_name "$image")" \
            "$INSTALLER_TMPDIR/release-image-digests.txt")
          platform_manifest=${platform_record%% *}
          platform_config=${platform_record#* }
        fi
        compose_verify_first_party_image_digest_or_die \
          "$image" "$expected" "$platform_manifest" "$platform_config" "$running_platform"
        ;;
    esac
  done <<<"$images"
  if [[ -n $platforms ]]; then
    log_info "release image digest verification passed for $OPENFLARE_VERSION on $running_platform"
  else
    log_info "release image digest verification passed for $OPENFLARE_VERSION"
  fi
}


compose_git_builder_image_or_die() {
  local rendered image err
  err="$INSTALLER_TMPDIR/compose-builder-image.err"
  if [[ $OPENFLARE_ENABLE_GIT_DEPLOY != 1 ]]; then
    return 1
  fi
  if ! rendered=$(compose_command config 2>"$err"); then
    print_file_tail_sanitized "$err" 40 >&2
    die_unavailable 'E_COMPOSE_CONFIG' 'unable to resolve git builder image from compose config'
  fi
  image=$(printf '%s\n' "$rendered" | sed -n 's/^[[:space:]]*GIT_BUILDER_IMAGE:[[:space:]]*//p' | head -n 1)
  [[ -n $image && $image != *[[:space:]]* ]] || \
    die_input 'E_COMPOSE_CONFIG' 'gitdeploy compose config has no single GIT_BUILDER_IMAGE pin'
  case $image in
    *openflare-git-builder:"$OPENFLARE_VERSION"|*openflare-git-builder:"$OPENFLARE_VERSION"@sha256:*) ;;
    *)
      die_input 'E_COMPOSE_CONFIG' "git builder image is not pinned to openflare-git-builder:$OPENFLARE_VERSION"
      ;;
  esac
  compose_validate_first_party_image_reference_or_die "$image"
  printf '%s' "$image"
}

compose_pull_images_or_die() {
  local err
  err="$INSTALLER_TMPDIR/compose-pull.err"
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info 'dry-run: would pull compose images'
    return 0
  fi
  # Reuse the evidence the early fetch already authenticated; the plain
  # fetch remains the fallback for flows that reach the pull without it.
  if [[ ${INSTALLER_RELEASE_DIGESTS_VERIFIED:-0} != 1 ]]; then
    compose_fetch_release_image_digests_or_die
  fi
  if ! compose_command pull >"$INSTALLER_TMPDIR/compose-pull.out" 2>"$err"; then
    print_file_tail_sanitized "$err" 80 >&2
    compose_print_failure_diagnostics
    die_unavailable 'E_COMPOSE_PULL' 'image pull failed'
  fi
  if [[ ${OPENFLARE_ENABLE_CONTAINERS:-0} == 1 ]]; then
    # Pre-pull the digest-pinned interceptor so the first Container start
    # does not race a registry pull inside the supervisor.
    if ! installer_controlled_docker pull "$OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE" >"$INSTALLER_TMPDIR/compose-interceptor-pull.out" 2>"$err"; then
      print_file_tail_sanitized "$err" 80 >&2
      die_unavailable 'E_COMPOSE_PULL' "container egress interceptor pull failed: $OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE"
    fi
  fi
  local builder_image
  if builder_image=$(compose_git_builder_image_or_die); then
    if ! installer_controlled_docker pull "$builder_image" >"$INSTALLER_TMPDIR/compose-builder-pull.out" 2>"$err"; then
      print_file_tail_sanitized "$err" 80 >&2
      die_unavailable 'E_COMPOSE_PULL' "git builder image pull failed: $builder_image"
    fi
  fi
  compose_verify_release_image_digests_or_die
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

  local builder_image=''
  if builder_image=$(compose_git_builder_image_or_die); then
    if ! printf '%s\n' "$images" | grep -Fxq "$builder_image"; then
      images+=$'\n'"$builder_image"
    fi
  fi

  while IFS= read -r image; do
    [[ -n $image ]] || continue
    digest=$(installer_controlled_docker image inspect "$image" --format '{{range .RepoDigests}}{{.}}{{"\n"}}{{end}}' 2>/dev/null || true)
    if [[ -z $digest ]]; then
      die_unavailable 'E_IMAGE_DIGEST' "no repository digest recorded for image: $image"
    fi
    while IFS= read -r repo_digest; do
      [[ -n $repo_digest ]] || continue
      [[ $repo_digest =~ ^[^[:space:]]+@sha256:[0-9a-f]{64}$ ]] || \
        die_unavailable 'E_IMAGE_DIGEST' "docker recorded a malformed repository digest for $image: $repo_digest"
      content+="$image $repo_digest"$'\n'
    done <<<"$digest"
  done <<<"$images"

  [[ -n $content ]] || die_unavailable 'E_IMAGE_DIGEST' 'compose image list was empty'
  atomic_write_text "$OPENFLARE_CONFIG_ROOT/image-digests.txt" 0644 "$content"
  chgrp_state_gid "$OPENFLARE_CONFIG_ROOT/image-digests.txt"
}

# First bootstrap of the registry shim is deliberately indirect: Traefik can
# only issue the exact-host certificate after the edge router is live, while
# the shim can only start after that certificate is copied into its single-file
# secret mounts. Once the compose model is up, probe the public /v2/ endpoint
# until the edge handshake triggers issuance and tls-materializer exports the
# certificate/key in place. Operator-supplied non-empty material skips this
# loop entirely. The probe result itself is not authoritative (a proxied edge
# may answer a 52x while origin issuance is still pending); file material is.
compose_build_registry_tls_bootstrap_or_die() {
  local cert_file key_file host body_file err_file deadline
  [[ ${OPENFLARE_ENABLE_BUILDS:-0} == 1 ]] || return 0
  [[ ${INSTALLER_DRY_RUN:-0} != 1 ]] || return 0

  cert_file="$OPENFLARE_CONFIG_ROOT/secrets/build_registry_tls_cert"
  key_file="$OPENFLARE_CONFIG_ROOT/secrets/build_registry_tls_key"
  if [[ -s $cert_file && -s $key_file ]]; then
    return 0
  fi
  # Exactly one non-empty file is a broken pair the exporter correctly
  # refuses to touch (it reads as operator-owned material). Waiting the
  # full deadline would only surface a misleading issuance timeout, so
  # name the real state immediately.
  if [[ -s $cert_file || -s $key_file ]]; then
    die_input 'E_BUILDS_TLS' \
      "the build registry TLS pair is half-populated: one of $cert_file / $key_file is empty while the other carries material. Restore a matching certificate/key pair (or empty both files so the edge-issued certificate can be exported), then re-run the installer"
  fi

  host=$PLANE_BUILD_REGISTRY_HOST
  body_file="$INSTALLER_TMPDIR/build-registry-tls-body"
  err_file="$INSTALLER_TMPDIR/build-registry-tls.err"
  deadline=$((SECONDS + ${BUILD_REGISTRY_TLS_BOOTSTRAP_SECONDS:-180}))
  log_info "waiting for the edge-issued build registry certificate for $host"

  while ((SECONDS < deadline)); do
    edge_https_request "$host" '/v2/' '' "$body_file" "$err_file" || true
    if [[ -s $cert_file && -s $key_file ]]; then
      # The shim fails closed while its material is empty, so it has been
      # crash-looping under the restart policy's exponential backoff. Restart
      # it explicitly now that the material exists instead of letting the
      # stack wait eat the remaining backoff.
      local container
      container=$(compose_container_for_service build-registry)
      if [[ -n $container ]]; then
        installer_controlled_docker restart -- "$container" >/dev/null 2>&1 || true
      fi
      log_info 'build registry TLS material exported; continuing startup'
      return 0
    fi
    edge_sleep 2
  done

  die_unavailable 'E_BUILDS_TLS' \
    "timed out waiting for the build registry certificate for $host. Confirm that $host resolves to this host, that the Cloudflare SSL/TLS mode is Full (strict), and that the CA may issue for this name; the last edge probe had $(edge_https_error_summary). Never enable BUILD_REGISTRY_ALLOW_INSECURE_HTTP outside local development"
}

compose_up_or_die() {
  local err
  err="$INSTALLER_TMPDIR/compose-up.err"
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info 'dry-run: would start the compose stack'
    return 0
  fi
  compose_remove_disabled_feature_services_or_die
  if ! compose_command up -d >"$INSTALLER_TMPDIR/compose-up.out" 2>"$err"; then
    print_file_tail_sanitized "$err" 100 >&2
    compose_print_failure_diagnostics
    die_unavailable 'E_COMPOSE_UP' 'compose startup failed'
  fi
  compose_recreate_traefik_if_static_changed_or_die
  compose_build_registry_tls_bootstrap_or_die
  compose_wait_for_stack_or_die
}

# A feature toggled off merely drops its profile from the compose model — the
# already-running updater or git-runner container survives that, keeps its
# Docker socket mount, and the operator-visible state stops matching reality.
# Remove disabled feature containers explicitly within this project.
compose_remove_disabled_feature_services_or_die() {
  local service enabled container
  local -a disabled=()
  [[ $OPENFLARE_ENABLE_UPDATER == 1 ]] || disabled+=(updater)
  [[ $OPENFLARE_ENABLE_GIT_DEPLOY == 1 ]] || disabled+=(git-runner)
  if [[ ${OPENFLARE_ENABLE_BUILDS:-0} != 1 ]]; then
    # Runner first: stopping it gracefully ends new claims and gives the
    # in-flight attempt its normal shutdown fence before the registry path
    # disappears. The plane-side switch has already made queued builds
    # unclaimable/canceled them at boot.
    disabled+=(build-runner build-registry build-registry-upstream)
  fi
  if [[ ${OPENFLARE_ENABLE_CONTAINERS:-0} == 1 ]]; then
    # Enabling on an existing install: plane-loopback shares the old bridge
    # of-host's netns and the overlay retires it (its listener would collide
    # with the plane's 127.0.0.1:8787 in the host netns). Its profile is
    # inactive, so compose up would leave the stale container behind.
    disabled+=(plane-loopback)
    [[ ${OPENFLARE_ENABLE_STANDALONE_CONTAINERS:-0} == 1 ]] || disabled+=(of-container-runner of-container-gateway of-tcp-ingress)
  else
    disabled+=(of-container-agent of-ingress-loopback of-container-runner of-container-gateway of-tcp-ingress)
  fi
  # Worker TCP routes: turning the port range off retires the listener; its
  # profile is inactive, so compose up would leave the stale container behind.
  [[ -n ${OPENFLARE_TCP_INGRESS_PORTS:-} && ${OPENFLARE_TCP_INGRESS_PORTS:-} != off ]] || \
    disabled+=(worker-tcp-ingress)
  ((${#disabled[@]} > 0)) || return 0

  for service in "${disabled[@]}"; do
    container=$(compose_container_for_service "$service")
    [[ -n $container ]] || continue
    if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
      log_info "dry-run: would stop and remove disabled $service container $container"
      continue
    fi
    log_info "removing disabled $service container $container (not part of the enabled feature set)"
    if [[ $service == build-runner ]]; then
      # Never rm -f a running build-runner: that is a SIGKILL and skips the
      # attempt fence. SIGTERM first lets it finish within its documented
      # shutdown grace or release the attempt for the plane to settle.
      installer_controlled_docker stop --time 50 -- "$container" >/dev/null 2>&1 || true
      installer_controlled_docker rm -- "$container" >/dev/null 2>&1 || \
        die_unavailable 'E_COMPOSE_UP' "unable to remove disabled $service container $container"
    else
      installer_controlled_docker rm -f -- "$container" >/dev/null 2>&1 || \
        die_unavailable 'E_COMPOSE_UP' "unable to remove disabled $service container $container"
    fi
    if [[ $service == of-container-agent ]]; then
      compose_warn_leftover_tenant_containers
    fi
  done
}

# Turning Containers off never deletes tenant workloads: the cell stops
# reporting the capability (new Container deploys are refused) and already
# deployed Container Workers keep their versions but can no longer start a
# container. Tenant containers the supervisor started are left for the
# operator to inspect and remove.

# Disabling containers removes the runtime wiring for every team. The plane
# projection already knows exactly which ACTIVE worker versions still declare
# containers; when even one exists, the fail-closed renderer can stop the
# whole team rather than only that worker. Query that projection before the
# env rewrite. If the plane cannot answer, the safe default is still refusal;
# the explicit disaster-recovery flag is the only bypass.
containers_disable_guard_or_die() {
  local rc body

  [[ ${OPENFLARE_ENABLE_CONTAINERS:-0} == 0 ]] || return 0
  [[ -f $OPENFLARE_ENV_FILE ]] || return 0
  if dotenv_get "$OPENFLARE_ENV_FILE" OPENFLARE_ENABLE_CONTAINERS; then
    [[ $DOTENV_VALUE == 1 ]] || return 0
  else
    rc=$?
    [[ $rc == 1 ]] || die_input 'E_ENV_FILE' "$OPENFLARE_ENV_FILE contains duplicate active OPENFLARE_ENABLE_CONTAINERS entries"
    return 0
  fi

  if [[ ${INSTALLER_ALLOW_DISABLE_CONTAINERS_WITH_ACTIVE_WORKERS:-0} == 1 ]]; then
    log_warn 'CONTAINERS_DISABLE_WITH_ACTIVE_WORKERS: operator explicitly accepted team-wide worker outage risk'
    return 0
  fi

  if [[ -z ${SECRET_PLANE_ADMIN_TOKEN:-} ]]; then
    if dotenv_get "$OPENFLARE_ENV_FILE" PLANE_ADMIN_TOKEN; then
      SECRET_PLANE_ADMIN_TOKEN=$DOTENV_VALUE
      register_secret_value "$SECRET_PLANE_ADMIN_TOKEN"
    else
      rc=$?
      [[ $rc == 1 ]] || die_input 'E_ENV_FILE' "$OPENFLARE_ENV_FILE contains duplicate active PLANE_ADMIN_TOKEN entries"
    fi
  fi

  edge_plane_api_request GET '/api/v1/cells/local/containers' || true
  if [[ $EDGE_PLANE_RC != 0 || $EDGE_PLANE_STATUS != 200 ]]; then
    die_unavailable 'E_CONTAINERS_ROLLBACK_UNKNOWN'       "cannot verify whether active workers still declare containers before disabling them ($(edge_plane_failure_detail)); refusing rollback. Restore the plane API and retry, delete/redeploy the Container workers, or use --disable-containers-with-active-workers only as a deliberate disaster-recovery override"
  fi

  body=$EDGE_PLANE_BODY
  case $body in
    *'"containers":[]'*)
      return 0
      ;;
    *'"containers":[{'*)
      die_input 'E_CONTAINERS_ROLLBACK_WORKERS'         'active worker versions still declare containers; disabling containers can stop every worker in their team. Delete those workers or activate versions without containers first, or use --disable-containers-with-active-workers only if you deliberately accept the outage'
      ;;
  esac
  die_unavailable 'E_CONTAINERS_ROLLBACK_UNKNOWN'     'plane container projection returned a malformed response; refusing rollback because active container workers cannot be ruled out'
}

compose_warn_leftover_tenant_containers() {
  local leftovers
  leftovers=$(installer_controlled_docker ps -a --filter 'name=^workerd-' --format '{{.Names}}' 2>/dev/null || true)
  [[ -n $leftovers ]] || return 0
  log_warn "Containers disabled; $(printf '%s\n' "$leftovers" | grep -c .) tenant container(s) started by the supervisor are still present (names workerd-*). Remove them with: docker ps -aq --filter name=^workerd- | xargs -r docker rm -f"
}

# The static config is a single-file bind mount whose in-container inode can
# predate an atomic replacement, so a reused Traefik container can keep serving
# the previous static config even though the host file is new. When the render
# changed the static content, force-recreate only the edge container — the same
# semantics the updater reconcile hook already implements.
compose_recreate_traefik_if_static_changed_or_die() {
  local container err
  [[ ${INSTALLER_TRAEFIK_STATIC_CHANGED:-0} == 1 ]] || return 0
  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info 'dry-run: would force-recreate traefik after static config change'
    return 0
  fi
  container=$(compose_container_for_service traefik)
  [[ -n $container ]] || return 0

  log_info 'static edge configuration changed — force-recreating the traefik container'
  err="$INSTALLER_TMPDIR/traefik-recreate.err"
  if ! compose_command up -d --force-recreate --no-deps traefik >/dev/null 2>"$err"; then
    print_file_tail_sanitized "$err" 60 >&2
    die_unavailable 'E_COMPOSE_UP' 'traefik force-recreate after static config change failed; the running edge may still use the previous static config'
  fi
}

# `compose up --wait` cannot express the two kinds of service in this stack:
# one-shot init tasks (cell-init, silo-init) exit 0 when their job is done,
# and depending on the exact compose version an already-exited task container
# can fail the wait even when its exit code was zero. Wait explicitly instead:
# one-shot tasks must exit 0, long-running services must be healthy (or
# running when they carry no healthcheck), and a crashed long-running service
# fails fast instead of burning the whole timeout.
compose_wait_for_stack_or_die() {
  local services service container state health exit_code pending restart
  local deadline=$((SECONDS + ${COMPOSE_WAIT_TIMEOUT_SECONDS:-300}))
  local oneshots=' cell-init silo-init storage-init '

  services=$(compose_command config --services 2>/dev/null) || \
    die_unavailable 'E_COMPOSE_UP' 'cannot enumerate compose services after startup'

  while :; do
    pending=''
    while IFS= read -r service; do
      [[ -n $service ]] || continue
      container=$(compose_container_for_service "$service")
      if [[ -z $container ]]; then
        pending+="$service "
        continue
      fi
      state=$(installer_controlled_docker inspect --format '{{.State.Status}}' "$container" 2>/dev/null || printf 'unknown')
      health=$(installer_controlled_docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$container" 2>/dev/null || printf '')
      exit_code=$(installer_controlled_docker inspect --format '{{.State.ExitCode}}' "$container" 2>/dev/null || printf '')

      if [[ $oneshots == *" $service "* ]]; then
        if [[ $state == exited ]]; then
          if [[ $exit_code == 0 ]]; then
            continue
          fi
          compose_print_failure_diagnostics
          die_unavailable 'E_COMPOSE_UP' "one-shot service $service exited with code ${exit_code:-unknown}"
        fi
        pending+="$service "
        continue
      fi

      if [[ $state == exited || $state == dead ]]; then
        compose_print_failure_diagnostics
        die_unavailable 'E_COMPOSE_UP' "service $service is $state (exit code ${exit_code:-unknown}); long-running services must not exit"
      fi
      if [[ -n $health ]]; then
        [[ $health == healthy ]] || pending+="$service "
      else
        [[ $state == running ]] || pending+="$service "
      fi
    done <<<"$services"

    [[ -z $pending ]] && return 0
    if ((SECONDS >= deadline)); then
      compose_print_failure_diagnostics
      die_unavailable 'E_COMPOSE_UP' "compose services did not become ready within ${COMPOSE_WAIT_TIMEOUT_SECONDS:-300}s: ${pending% }"
    fi
    sleep 2
  done
}

compose_container_for_service() {
  local service=$1
  installer_controlled_docker ps -a \
    --filter label=com.docker.compose.project=openflare-all-in-one \
    --filter "label=com.docker.compose.service=$service" \
    --format '{{.Names}}' 2>/dev/null | head -n 1
}

compose_service_ready() {
  local service=$1
  local container state health
  container=$(compose_container_for_service "$service")
  [[ -n $container ]] || return 1
  state=$(installer_controlled_docker inspect --format '{{.State.Status}}' "$container" 2>/dev/null) || return 1
  health=$(installer_controlled_docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$container" 2>/dev/null || true)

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
    status=$(installer_controlled_docker inspect --format '{{.State.Status}}' "$container" 2>/dev/null || printf 'missing')
    exit_code=$(installer_controlled_docker inspect --format '{{.State.ExitCode}}' "$container" 2>/dev/null || printf 'missing')
    if [[ $status == exited ]]; then
      break
    fi
    if ((attempt < 20)); then
      sleep 3
    fi
  done

  if [[ $status != exited || $exit_code != 0 ]]; then
    printf '%s\n' 'cell-init logs (tail):' >&2
    installer_controlled_docker logs --tail 100 "$container" 2>&1 | redact_stream >&2 || true
    die_unavailable 'E_CELL_INIT' "cell-init status=$status exit=$exit_code"
  fi
}

compose_assert_service_health_or_die() {
  local -a services=(postgres plane of-host console traefik)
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
  local -a services=(postgres plane cell-init of-host console traefik)
  local service container

  if ! command_exists docker; then
    return 0
  fi
  for service in "${services[@]}"; do
    container=$(compose_container_for_service "$service")
    [[ -n $container ]] || continue
    printf '%s\n' "--- $service logs (tail) ---" >&2
    installer_controlled_docker logs --tail 60 "$container" 2>&1 | redact_stream >&2 || true
  done
}

# Command indirection keeps network/TLS operations mockable in unit tests. The
# production path is intentionally the ordinary curl/openssl/dockerr binaries;
# no check is skipped unless the whole installer is in explicit dry-run mode.
edge_curl() {
  curl "$@"
}

# s_client is the only network operation behind this seam: bound it so a
# listener that accepts TCP but stalls the TLS handshake fails closed into
# the callers' existing error paths (edge post-check, doctor) instead of
# hanging the installer or doctor indefinitely. x509 parses a local file or
# stdin and needs no deadline. The bound goes through
# installer_exec_with_timeout, so hosts without a GNU timeout still get the
# Perl/Python fallback contract (124 on expiry, 125 when no bounded executor
# exists — both fail closed at the callers).
EDGE_OPENSSL_S_CLIENT_TIMEOUT_SECONDS=${EDGE_OPENSSL_S_CLIENT_TIMEOUT_SECONDS:-10}
[[ $EDGE_OPENSSL_S_CLIENT_TIMEOUT_SECONDS =~ ^[1-9][0-9]*$ ]] || \
  EDGE_OPENSSL_S_CLIENT_TIMEOUT_SECONDS=10

edge_openssl() {
  if [[ ${1:-} == s_client ]]; then
    local rc=0
    installer_exec_with_timeout "$EDGE_OPENSSL_S_CLIENT_TIMEOUT_SECONDS" openssl "$@" || rc=$?
    if ((rc == 124)); then
      printf 'openssl s_client timed out after %s seconds\n' "$EDGE_OPENSSL_S_CLIENT_TIMEOUT_SECONDS" >&2
    elif ((rc == 125)); then
      printf 'openssl s_client could not be time-bounded (no bounded executor available)\n' >&2
    fi
    return "$rc"
  fi
  openssl "$@"
}

edge_sleep() {
  sleep "$1"
}

edge_https_request() {
  local host=$1
  local path=$2
  local resolve_ip=${3:-}
  local body_file=$4
  local err_file=$5
  local -a args=(
    -sS --connect-timeout 5 --max-time 20 --max-filesize 1048576
    -w '%{http_code}'
  )
  local status rc

  # The edge certificate under test is minted by the configured ACME CA, so
  # verification legitimately needs the ACME-augmented bundle — unlike any
  # public-internet download, which must never trust the staged CA.
  installer_prepare_tls_ca_bundle_or_die
  args+=("${INSTALLER_ACME_CURL_CA_ARGS[@]}")
  if [[ -n $resolve_ip ]]; then
    args+=(--resolve "$host:443:$resolve_ip")
  fi
  : >"$body_file"
  : >"$err_file"
  if status=$(installer_curl_download_capped "https://$host$path" "$body_file" 1048576 "$err_file" \
    edge_curl "${args[@]}"); then
    rc=0
  else
    rc=$?
  fi
  EDGE_HTTPS_STATUS=${status:-000}
  EDGE_HTTPS_RC=$rc
  EDGE_HTTPS_ERROR=$(cat "$err_file" 2>/dev/null || true)
  # The byte-capped sink already enforced the bound during the transfer;
  # keep the file-size check as defense in depth before the body is grepped
  # or read further — same contract as the plane probe path below.
  if [[ -f $body_file ]]; then
    local body_size
    body_size=$(stat -c %s "$body_file" 2>/dev/null || stat -f %z "$body_file" 2>/dev/null || echo 0)
    if (( body_size > 1048576 )); then
      : >"$body_file"
      EDGE_HTTPS_STATUS=000
      EDGE_HTTPS_RC=63
      EDGE_HTTPS_ERROR='edge probe response body exceeded the 1 MiB installer bound'
    fi
  fi
  return "$EDGE_HTTPS_RC"
}

edge_https_error_summary() {
  local flattened=${EDGE_HTTPS_ERROR//$'\n'/ }
  flattened=${flattened//$'\r'/ }
  if [[ -z $flattened ]]; then
    flattened='no curl error detail'
  fi
  redact_text "curl rc=$EDGE_HTTPS_RC http=$EDGE_HTTPS_STATUS (${flattened:0:180})" | tr -d '\n'
}

edge_https_try_expected() {
  local host=$1
  local path=$2
  local resolve_ip=$3
  local expected_status=$4
  local expected_text=$5
  local body_file="$INSTALLER_TMPDIR/edge-https-body"
  local err_file="$INSTALLER_TMPDIR/edge-https.err"

  edge_https_request "$host" "$path" "$resolve_ip" "$body_file" "$err_file" || true
  [[ $EDGE_HTTPS_RC == 0 && $EDGE_HTTPS_STATUS == "$expected_status" ]] || return 1
  if [[ -n $expected_text ]]; then
    grep -Fq -- "$expected_text" "$body_file" 2>/dev/null || return 1
  fi
  return 0
}

edge_https_wait_expected() {
  local host=$1
  local path=$2
  local resolve_ip=$3
  local expected_status=$4
  local expected_text=$5
  local attempts=$6
  local interval=$7
  local attempt

  for ((attempt = 1; attempt <= attempts; attempt += 1)); do
    if edge_https_try_expected "$host" "$path" "$resolve_ip" "$expected_status" "$expected_text"; then
      return 0
    fi
    if ((attempt < attempts)); then
      edge_sleep "$interval"
    fi
  done
  return 1
}

edge_host_has_public_ipv4() {
  [[ -n ${OPENFLARE_PUBLIC_IPV4:-} ]] || return 1
  if command_exists ip; then
    ip -o -4 addr show scope global 2>/dev/null | grep -F "inet $OPENFLARE_PUBLIC_IPV4/" >/dev/null 2>&1
    return $?
  fi
  if command_exists hostname; then
    hostname -I 2>/dev/null | tr ' ' '\n' | grep -Fx -- "$OPENFLARE_PUBLIC_IPV4" >/dev/null 2>&1
    return $?
  fi
  return 1
}

edge_select_https_access_or_die() {
  local attempts=$1
  local interval=$2
  local public_failure=''

  EDGE_ACCESS_MODE=public
  INSTALLER_EDGE_CHECK_ORIGIN_ONLY=0
  if edge_https_wait_expected \
    "$OPENFLARE_CONSOLE_HOST" '/console-healthz' '' 200 '{"ok":true}' \
    "$attempts" "$interval"; then
    log_verbose 'external console HTTPS post-check passed'
    return 0
  fi
  public_failure=$(edge_https_error_summary)

  # A host behind one-to-one NAT often cannot hairpin to its own public
  # address. That host-local limitation must not be confused with external
  # reachability: fall back only when the public address is not assigned to a
  # local interface, verify the same SNI/HTTPS route on the origin listener,
  # and mark the result scope explicitly.
  if edge_host_has_public_ipv4; then
    die_unavailable 'E_EDGE_POST_CHECK' \
      "external console HTTPS check failed on a host that owns $OPENFLARE_PUBLIC_IPV4: $public_failure"
  fi

  log_warn 'EDGE_CHECK_ORIGIN_ONLY: public HTTPS probe unreachable from this NAT host; verifying origin listener directly'
  INSTALLER_EDGE_CHECK_ORIGIN_ONLY=1
  if edge_https_wait_expected \
    "$OPENFLARE_CONSOLE_HOST" '/console-healthz' '127.0.0.1' 200 '{"ok":true}' \
    "$attempts" "$interval"; then
    EDGE_ACCESS_MODE=origin
    log_verbose 'origin-local console HTTPS post-check passed'
    return 0
  fi

  die_unavailable 'E_EDGE_POST_CHECK' \
    "console HTTPS check failed publicly and on the origin listener: public $public_failure; origin $(edge_https_error_summary)"
}

edge_https_mode_resolve_ip() {
  if [[ ${EDGE_ACCESS_MODE:-public} == origin ]]; then
    printf '127.0.0.1'
  fi
}

# The plane admin token is a master credential, and a loopback URL only proves
# where the request goes, not who receives it. When the plane container is
# stopped, any unprivileged local user can bind the published loopback port
# first and collect the bearer token. Before any request writes the token to a
# curl config, prove the running plane container owns that Docker published
# port (the same listener curl will reach) and fail closed otherwise.
edge_plane_api_listener_verify() {
  local base=${1:-${INSTALLER_PLANE_API_BASE:-http://127.0.0.1:8787}}
  local scheme authority host port container state mappings mapping mapping_host
  local need_v4=0 need_v6=0 have_v4=0 have_v6=0

  scheme=${base%%://*}
  authority=${base#*://}
  authority=${authority%%/*}
  authority=${authority%%\?*}
  authority=${authority%%#*}

  if [[ $authority == \[*\]* ]]; then
    host=${authority#\[}
    host=${host%%\]*}
    port=${authority#*\]}
    port=${port#:}
  elif [[ $authority == *:* ]]; then
    host=${authority%%:*}
    port=${authority##*:}
  else
    host=$authority
    port=''
  fi
  if [[ -z $port ]]; then
    if [[ $scheme == https ]]; then
      port=443
    else
      port=80
    fi
  fi
  host=$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')
  case $host in
    127.0.0.1)
      need_v4=1
      ;;
    ::1)
      need_v6=1
      ;;
    localhost)
      # `localhost` can resolve to either family. Only accept it when the
      # plane publishes both, so a resolver choice can never land on a
      # foreign listener while the other loopback address stays unclaimed.
      need_v4=1
      need_v6=1
      ;;
    *)
      EDGE_PLANE_LISTENER_ERROR="plane probe host $host is not a verified loopback alias"
      return 1
      ;;
  esac
  [[ $port =~ ^[0-9]{1,5}$ ]] || {
    EDGE_PLANE_LISTENER_ERROR="plane probe port is not numeric; refusing to send the plane admin token"
    return 1
  }

  container=$(compose_container_for_service plane)
  if [[ -z $container ]]; then
    EDGE_PLANE_LISTENER_ERROR='plane container is not present; refusing to send the plane admin token to an unverified loopback listener'
    return 1
  fi
  state=$(installer_controlled_docker inspect --format '{{.State.Status}}' "$container" 2>/dev/null) || state=''
  if [[ $state != running ]]; then
    EDGE_PLANE_LISTENER_ERROR="plane container $container is ${state:-not inspectable}, not running; refusing to send the plane admin token to an unverified loopback listener"
    return 1
  fi
  mappings=$(installer_controlled_docker port "$container" '8787/tcp' 2>/dev/null) || mappings=''
  while IFS= read -r mapping; do
    [[ -n $mapping ]] || continue
    mapping_host=${mapping%:*}
    mapping_host=${mapping_host#\[}
    mapping_host=${mapping_host%\]}
    [[ ${mapping##*:} == "$port" ]] || continue
    mapping_host=$(printf '%s' "$mapping_host" | tr '[:upper:]' '[:lower:]')
    case $mapping_host in
      0.0.0.0) have_v4=1 ;;
      ::) have_v6=1 ;;
      127.0.0.1) have_v4=1 ;;
      ::1) have_v6=1 ;;
    esac
  done <<<"$mappings"

  if (( need_v4 == 1 && have_v4 == 0 )); then
    EDGE_PLANE_LISTENER_ERROR="plane container $container does not publish IPv4 loopback port $port (docker port: ${mappings:-none}); refusing to send the plane admin token to an unverified loopback listener"
    return 1
  fi
  if (( need_v6 == 1 && have_v6 == 0 )); then
    EDGE_PLANE_LISTENER_ERROR="plane container $container does not publish IPv6 loopback port $port (docker port: ${mappings:-none}); refusing to send the plane admin token to an unverified loopback listener"
    return 1
  fi
  return 0
}

edge_plane_api_request() {
  local method=$1
  local path=$2
  local body=${3:-}
  local base=${INSTALLER_PLANE_API_BASE:-http://127.0.0.1:8787}
  local token=${SECRET_PLANE_ADMIN_TOKEN:-}
  local config="$INSTALLER_TMPDIR/plane-api.curlrc"
  local body_file="$INSTALLER_TMPDIR/plane-api-body"
  local err_file="$INSTALLER_TMPDIR/plane-api.err"
  local -a args=(
    -sS --connect-timeout 3 --max-time 15 --max-filesize 1048576
    -w '%{http_code}' -X "$method"
    --config "$config"
  )
  local status rc

  edge_plane_api_base_validate_or_die "$base"

  [[ -n $token ]] || {
    EDGE_PLANE_RC=99
    EDGE_PLANE_STATUS=000
    EDGE_PLANE_ERROR='PLANE_ADMIN_TOKEN is unavailable'
    EDGE_PLANE_BODY=''
    return 99
  }

  if ! edge_plane_api_listener_verify "$base"; then
    EDGE_PLANE_RC=98
    EDGE_PLANE_STATUS=000
    EDGE_PLANE_ERROR=${EDGE_PLANE_LISTENER_ERROR:-'plane loopback listener could not be verified'}
    EDGE_PLANE_BODY=''
    return 98
  fi

  printf 'header = "Authorization: Bearer %s"\n' "$token" >"$config"
  chmod 600 "$config"
  : >"$body_file"
  : >"$err_file"
  if [[ -n $body ]]; then
    args+=(-H 'Content-Type: application/json' --data-binary "$body")
  fi
  if status=$(installer_curl_download_capped "$base$path" "$body_file" 1048576 "$err_file" \
    edge_curl "${args[@]}"); then
    rc=0
  else
    rc=$?
  fi
  rm -f -- "$config"
  EDGE_PLANE_STATUS=${status:-000}
  EDGE_PLANE_RC=$rc
  EDGE_PLANE_ERROR=$(cat "$err_file" 2>/dev/null || true)
  # The byte-capped sink already enforced the bound during the transfer;
  # keep the file-size check as defense in depth before the body enters memory.
  local body_size=0
  if [[ -f $body_file ]]; then
    body_size=$(stat -c %s "$body_file" 2>/dev/null || stat -f %z "$body_file" 2>/dev/null || echo 0)
  fi
  if (( body_size > 1048576 )); then
    EDGE_PLANE_BODY=''
    EDGE_PLANE_ERROR='plane API response body exceeded the 1 MiB installer bound'
    EDGE_PLANE_STATUS=000
    EDGE_PLANE_RC=63
  else
    EDGE_PLANE_BODY=$(cat "$body_file" 2>/dev/null || true)
  fi
  return "$rc"
}

edge_plane_api_expect() {
  local expected_statuses=$1
  local method=$2
  local path=$3
  local body=${4:-}

  edge_plane_api_request "$method" "$path" "$body" || true
  [[ $EDGE_PLANE_RC == 0 ]] || return 1
  case " $expected_statuses " in
    *" $EDGE_PLANE_STATUS "*) return 0 ;;
  esac
  return 1
}

edge_plane_failure_detail() {
  local flattened=${EDGE_PLANE_ERROR//$'\n'/ }
  local body=${EDGE_PLANE_BODY//$'\n'/ }
  flattened=${flattened//$'\r'/ }
  body=${body//$'\r'/ }
  redact_text "plane API curl rc=$EDGE_PLANE_RC http=$EDGE_PLANE_STATUS error=${flattened:0:120} body=${body:0:180}" | tr -d '\n'
}

edge_create_probe_resources() {
  local suffix team worker team_body worker_body deploy_body

  suffix=$(random_hex 6)
  team="install-probe-$suffix"
  worker="install-probe-$suffix"
  EDGE_PROBE_TEAM=$team
  EDGE_PROBE_WORKER=$worker
  EDGE_PROBE_TEAM_CREATED=0
  EDGE_PROBE_WORKER_CREATED=0

  team_body="{\"teamId\":\"$team\",\"name\":\"OpenFlare install probe\"}"
  if ! edge_plane_api_expect 201 POST '/api/v1/teams' "$team_body"; then
    EDGE_PROBE_ERROR="probe team creation failed: $(edge_plane_failure_detail)"
    return 1
  fi
  EDGE_PROBE_TEAM_CREATED=1

  worker_body="{\"teamId\":\"$team\",\"name\":\"$worker\"}"
  if ! edge_plane_api_expect 201 POST '/api/v1/cells/local/workers' "$worker_body"; then
    EDGE_PROBE_ERROR="probe worker creation failed: $(edge_plane_failure_detail)"
    return 1
  fi
  EDGE_PROBE_WORKER_CREATED=1

  deploy_body='{"modules":[{"name":"index.js","type":"esModule","text":"export default { async fetch() { return new Response('"'"'openflare-install-probe-ok'"'"', { headers: { '"'"'content-type'"'"': '"'"'text/plain'"'"' } }) } }"}],"activate":true,"publish":true}'
  if ! edge_plane_api_expect '200 201' POST \
    "/api/v1/cells/local/teams/$team/workers/$worker/deploy-source" "$deploy_body"; then
    EDGE_PROBE_ERROR="probe worker deploy failed: $(edge_plane_failure_detail)"
    return 1
  fi
  return 0
}

edge_delete_probe_path_with_retry() {
  local path=$1
  local retries=$2
  local attempt

  for ((attempt = 1; attempt <= retries; attempt += 1)); do
    if edge_plane_api_expect '200 404' DELETE "$path"; then
      return 0
    fi
    if ((attempt < retries)); then
      edge_sleep 1
    fi
  done
  return 1
}

edge_cleanup_probe_resources() {
  local residual=0
  local detail=''
  local worker_path team_path

  worker_path="/api/v1/cells/local/teams/$EDGE_PROBE_TEAM/workers/$EDGE_PROBE_WORKER"
  team_path="/api/v1/teams/$EDGE_PROBE_TEAM"

  if [[ ${EDGE_PROBE_WORKER_CREATED:-0} == 1 ]]; then
    if edge_delete_probe_path_with_retry "$worker_path" 5; then
      EDGE_PROBE_WORKER_CREATED=0
    else
      residual=1
      detail="worker $EDGE_PROBE_WORKER in team $EDGE_PROBE_TEAM"
    fi
  fi
  if [[ ${EDGE_PROBE_TEAM_CREATED:-0} == 1 ]]; then
    if edge_delete_probe_path_with_retry "$team_path" 5; then
      EDGE_PROBE_TEAM_CREATED=0
    else
      residual=1
      if [[ -n $detail ]]; then
        detail="$detail and team $EDGE_PROBE_TEAM"
      else
        detail="team $EDGE_PROBE_TEAM"
      fi
    fi
  fi

  EDGE_PROBE_RESIDUAL_DETAIL=$detail
  return "$residual"
}

edge_certificate_inspect() {
  local host=$1
  local scan="$INSTALLER_TMPDIR/edge-cert-scan.pem"
  local out="$INSTALLER_TMPDIR/edge-cert.txt"
  local err="$INSTALLER_TMPDIR/edge-cert.err"
  local xerr="$INSTALLER_TMPDIR/edge-cert-x509.err"

  : >"$scan"
  : >"$out"
  : >"$err"
  : >"$xerr"
  # The object under test is the origin Traefik certificate, independent of
  # NAT hairpin or Cloudflare edge certificates, so connect directly to the
  # host listener while preserving the requested SNI name. Keep the handshake
  # and certificate parse sequential: failing closed must not depend on
  # pipeline process timing or a shell embedded in the edge image.
  installer_prepare_tls_ca_bundle_or_die
  if ! edge_openssl s_client \
      -connect 127.0.0.1:443 -servername "$host" -verify_return_error \
      -verify_hostname "$host" "${INSTALLER_ACME_OPENSSL_CA_ARGS[@]}" \
      </dev/null >"$scan" 2>"$err"; then
    EDGE_CERT_OUTPUT="$(cat "$out" "$err" "$xerr" 2>/dev/null || true)"
    return 1
  fi
  if ! edge_openssl x509 -noout -issuer -ext subjectAltName -checkend 0 \
      <"$scan" >"$out" 2>"$xerr"; then
    EDGE_CERT_OUTPUT="$(cat "$out" "$err" "$xerr" 2>/dev/null || true)"
    return 1
  fi
  EDGE_CERT_OUTPUT=$(cat "$out" 2>/dev/null || true)
  return 0
}

edge_certificate_dns_names() {
  # subjectAltName is a comma-separated structured list. Split only on the
  # delimiter and accept a complete DNS:<token> field; never substring-match
  # inside a longer DNS name.
  printf '%s\n' "$EDGE_CERT_OUTPUT" |
    tr ',' '\n' |
    sed -n 's/^[[:space:]]*DNS:\([^[:space:]][^[:space:]]*\)[[:space:]]*$/\1/p'
}

edge_dns_name_normalize() {
  local name=$1
  name=$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')
  while [[ $name == *. ]]; do
    name=${name%.}
  done
  printf '%s' "$name"
}

edge_dns_pattern_matches_host() {
  local pattern=$1
  local host=$2
  local wildcard_base prefix

  pattern=$(edge_dns_name_normalize "$pattern")
  host=$(edge_dns_name_normalize "$host")
  [[ -n $pattern && -n $host ]] || return 1
  [[ $pattern == "$host" ]] && return 0

  case $pattern in
    \*.*) ;;
    *) return 1 ;;
  esac
  wildcard_base=${pattern#*.}
  [[ -n $wildcard_base && $wildcard_base != *\** ]] || return 1
  [[ $host == *".$wildcard_base" ]] || return 1
  prefix=${host%".$wildcard_base"}
  [[ -n $prefix && $prefix != *.* ]] || return 1
  return 0
}

edge_certificate_has_exact_dns_name() {
  local wanted=$1
  local san_name
  wanted=$(edge_dns_name_normalize "$wanted")
  while IFS= read -r san_name; do
    [[ $(edge_dns_name_normalize "$san_name") == "$wanted" ]] && return 0
  done < <(edge_certificate_dns_names)
  return 1
}

edge_certificate_covers_host() {
  local host=$1
  local san_name

  printf '%s\n' "$EDGE_CERT_OUTPUT" | grep -Eq '^issuer=.+' || return 1
  while IFS= read -r san_name; do
    if edge_dns_pattern_matches_host "$san_name" "$host"; then
      return 0
    fi
  done < <(edge_certificate_dns_names)
  return 1
}

edge_certificate_require_coverage() {
  local host=$1
  local description=$2

  if ! edge_certificate_inspect "$host"; then
    EDGE_PROBE_ERROR="$description certificate verification failed: $(redact_text "${EDGE_CERT_OUTPUT//$'\n'/ }" | tr -d '\n')"
    return 1
  fi
  if ! edge_certificate_covers_host "$host"; then
    EDGE_PROBE_ERROR="$description certificate SAN does not cover $host"
    return 1
  fi
  return 0
}

edge_check_unknown_host() {
  local unknown="install-probe-unknown-$(random_hex 6).$OPENFLARE_WORKER_BASE_DOMAIN"
  local resolve_ip body_file err_file
  resolve_ip=$(edge_https_mode_resolve_ip)
  body_file="$INSTALLER_TMPDIR/edge-unknown-body"
  err_file="$INSTALLER_TMPDIR/edge-unknown.err"

  edge_https_request "$unknown" '/' "$resolve_ip" "$body_file" "$err_file" || true
  if [[ $EDGE_HTTPS_RC != 0 ]]; then
    EDGE_PROBE_ERROR="unknown-host HTTPS request failed: $(edge_https_error_summary)"
    return 1
  fi
  if [[ $EDGE_HTTPS_STATUS != 404 && $EDGE_HTTPS_STATUS != 502 ]]; then
    EDGE_PROBE_ERROR="unknown host returned HTTP $EDGE_HTTPS_STATUS instead of 404/502"
    return 1
  fi

  # A wildcard certificate is legitimate. An exact unknown-host certificate is
  # not: it would mean the edge minted a new certificate for an unclaimed name.
  if ! edge_certificate_inspect "$unknown"; then
    EDGE_PROBE_ERROR="unknown-host certificate verification failed: $(redact_text "${EDGE_CERT_OUTPUT//$'\n'/ }" | tr -d '\n')"
    return 1
  fi
  if ! edge_certificate_has_exact_dns_name "*.$OPENFLARE_WORKER_BASE_DOMAIN"; then
    EDGE_PROBE_ERROR='unknown-host TLS did not use the worker wildcard certificate'
    return 1
  fi
  if edge_certificate_has_exact_dns_name "$unknown"; then
    EDGE_PROBE_ERROR='unknown host triggered an exact per-host certificate'
    return 1
  fi
  return 0
}

edge_check_api_not_public() {
  local resolve_ip body_file err_file
  [[ -n ${OPENFLARE_API_HOST:-} ]] || return 0
  resolve_ip=$(edge_https_mode_resolve_ip)
  body_file="$INSTALLER_TMPDIR/edge-api-body"
  err_file="$INSTALLER_TMPDIR/edge-api.err"

  edge_https_request "$OPENFLARE_API_HOST" '/api/v1/workers' "$resolve_ip" "$body_file" "$err_file" || true
  if [[ $EDGE_HTTPS_RC != 0 ]]; then
    EDGE_PROBE_ERROR="plane management API reachability probe failed: $(edge_https_error_summary)"
    return 1
  fi
  if [[ $EDGE_HTTPS_STATUS != 404 ]]; then
    EDGE_PROBE_ERROR="plane management API path returned HTTP $EDGE_HTTPS_STATUS; expected 404 because /api/v1 must not be public"
    return 1
  fi
  return 0
}

edge_assert_acme_storage_or_die() {
  local container attempt err="$INSTALLER_TMPDIR/acme-copy.err"
  local copy="$INSTALLER_TMPDIR/acme-postcheck.json"

  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    container=$(compose_container_for_service traefik)
    if [[ -n $container ]]; then
      rm -f -- "$copy"
      if installer_controlled_docker cp "$container:/acme/acme.json" "$copy" > /dev/null 2>"$err" && \
         [[ -s $copy ]] && grep -q '{' "$copy"; then
        rm -f -- "$copy"
        log_verbose 'Traefik ACME storage exists'
        return 0
      fi
    fi
    if ((attempt < 10)); then
      edge_sleep 2
    fi
  done
  print_file_tail_sanitized "$err" 20 >&2
  die_unavailable 'E_EDGE_POST_CHECK' 'Traefik ACME storage /acme/acme.json was not created'
}

compose_edge_post_check_hook() {
  local attempts=${INSTALLER_EDGE_POST_CHECK_ATTEMPTS:-18}
  local interval=${INSTALLER_EDGE_POST_CHECK_INTERVAL_SECONDS:-5}
  local probe_failure=''
  local cleanup_failed=0
  local resolve_ip
  local probe_host

  if [[ ${INSTALLER_DRY_RUN:-0} == 1 ]]; then
    log_info 'dry-run: would run ACME, HTTPS, probe-worker, unknown-host, and API exposure post-checks'
    return 0
  fi
  [[ $attempts =~ ^[0-9]{1,3}$ ]] || \
    die_input 'E_EDGE_POST_CHECK' 'INSTALLER_EDGE_POST_CHECK_ATTEMPTS must be an integer from 1 to 120'
  ((10#$attempts >= 1 && 10#$attempts <= 120)) || \
    die_input 'E_EDGE_POST_CHECK' 'INSTALLER_EDGE_POST_CHECK_ATTEMPTS must be an integer from 1 to 120'
  [[ $interval =~ ^[0-9]{1,2}$ ]] || \
    die_input 'E_EDGE_POST_CHECK' 'INSTALLER_EDGE_POST_CHECK_INTERVAL_SECONDS must be an integer from 0 to 30'
  ((10#$interval <= 30)) || \
    die_input 'E_EDGE_POST_CHECK' 'INSTALLER_EDGE_POST_CHECK_INTERVAL_SECONDS must be an integer from 0 to 30'

  edge_assert_acme_storage_or_die
  edge_select_https_access_or_die "$attempts" "$interval"

  # In proxied/mixed Cloudflare mode the public certificate is Cloudflare's
  # edge certificate. Verify the origin certificate explicitly by SNI, issuer,
  # SAN, chain, and current validity before creating tenant probe resources.
  if [[ ${INSTALLER_CLOUDFLARE_EDGE_MODE:-dns-only} == proxied || \
        ${INSTALLER_CLOUDFLARE_EDGE_MODE:-dns-only} == mixed ]]; then
    if ! edge_certificate_require_coverage "$OPENFLARE_CONSOLE_HOST" 'origin console'; then
      die_unavailable 'E_EDGE_POST_CHECK' "$EDGE_PROBE_ERROR"
    fi
    log_verbose 'origin certificate post-check passed'
  fi

  if ! edge_create_probe_resources; then
    probe_failure=$EDGE_PROBE_ERROR
  else
    probe_host="$EDGE_PROBE_WORKER.$OPENFLARE_WORKER_BASE_DOMAIN"
    resolve_ip=$(edge_https_mode_resolve_ip)
    if ! edge_https_wait_expected \
      "$probe_host" '/' "$resolve_ip" 200 'openflare-install-probe-ok' \
      "$attempts" "$interval"; then
      probe_failure="probe worker HTTPS check failed for $probe_host: $(edge_https_error_summary)"
    elif ! edge_check_unknown_host; then
      probe_failure=$EDGE_PROBE_ERROR
    elif ! edge_check_api_not_public; then
      probe_failure=$EDGE_PROBE_ERROR
    fi
  fi

  if ! edge_cleanup_probe_resources; then
    cleanup_failed=1
    INSTALLER_EDGE_PROBE_RESIDUAL=$EDGE_PROBE_RESIDUAL_DETAIL
    log_warn "EDGE_PROBE_RESIDUAL: failed to delete $EDGE_PROBE_RESIDUAL_DETAIL; remove it through the plane admin API or console"
  fi

  if [[ -n $probe_failure ]]; then
    compose_print_failure_diagnostics
    die_unavailable 'E_EDGE_POST_CHECK' "$probe_failure"
  fi
  if ((cleanup_failed == 0)); then
    INSTALLER_EDGE_PROBE_RESIDUAL=''
  fi
  log_info 'edge post-check passed'
}

# Everything here is non-transactional but not traffic-bearing. It supplies
# the strongest practical evidence that the exact rendered release can run on
# this host before the installer mutates the public wildcard DNS record.
compose_verify_runnability_or_die() {
  compose_validate_static_or_die
  compose_pull_images_or_die
  compose_record_image_digests_or_die
}

compose_start_install_or_die() {
  compose_up_or_die
  compose_assert_cell_init_or_die
  compose_assert_service_health_or_die
  compose_edge_post_check_hook
}

compose_run_install_or_die() {
  compose_verify_runnability_or_die
  compose_start_install_or_die
}
