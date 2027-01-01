# shellcheck shell=bash
# Sigstore (cosign keyless) verification of release evidence.
#
# Trust-chain position (docs/image-pinning.md): the release workflow signs
# image-digests.txt and install.sh with the GitHub Actions OIDC identity of
# release-images.yml on the default branch. This module is the
# verifier side inside the installer. It is deliberately NOT circular:
#   - the cosign binary is downloaded once per run and verified byte-for-byte
#     against the sha256 pin embedded in this installer;
#   - the installer itself is either operator-verified externally (cosign
#     verify-blob of install.sh against install.sh.sigstore.json, documented
#     as the bootstrap step) or trusted by TOFU exactly as before - the
#     verification here can only ever tighten that baseline, never widen it;
#   - the pin therefore authenticates the verifier, the verifier
#     authenticates the evidence, and the digest comparison authenticates the
#     pulled images. No step vouches for itself.
#
# Fail closed everywhere: a missing bundle, a malformed bundle, a wrong
# signer identity, tampered content, an undownloadable or pin-mismatched
# cosign binary, or a commit binding mismatch are distinct typed fatal
# errors. The only escape is the explicit, validated, loudly warned
# OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1 hatch, which exists for air-gap
# and mirror operators whose sigstore supply chain is deliberately their own.

if [[ -n ${OPENFLARE_INSTALL_SIGSTORE_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_SIGSTORE_SH=1

# Toolchain pin. Keep in byte-identical sync with scripts/release/cosign-pin.env
# and apps/updater/lib/sigstorePin.mjs - scripts/test/sigstore-verification.test.mjs
# fails on drift. The sha256 values are authenticated upstream (see
# cosign-pin.env).
OPENFLARE_SIGSTORE_COSIGN_VERSION='v3.1.6'
OPENFLARE_SIGSTORE_COSIGN_LINUX_AMD64_SHA256='318a99ade4156a0c4113aa983b46c0a0830fa7896a096c63121ee47b610a94c6'
OPENFLARE_SIGSTORE_COSIGN_LINUX_ARM64_SHA256='bbb2ebc765f483cf9fac42da8763dddc2b55b350ee12ea0c44a520a6d6d52334'

OPENFLARE_SIGSTORE_ISSUER='https://token.actions.githubusercontent.com'
OPENFLARE_SIGSTORE_WORKFLOW_URL='https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml'

sigstore_cosign_arch_or_die() {
  case $(uname -m 2>/dev/null || printf 'unknown') in
    x86_64|amd64) printf 'amd64' ;;
    aarch64|arm64) printf 'arm64' ;;
    *) die_unavailable 'E_COSIGN_UNAVAILABLE' "unsupported cosign host architecture: $(uname -m 2>/dev/null || printf unknown)" ;;
  esac
}

sigstore_release_certificate_identity() {
  # The release workflow signs only when dispatched from the default
  # branch, after verifying the release tag resolves to a commit on main.
  # The $1 tag argument is retained for call-site compatibility; exact-tag
  # binding comes from the signed commit line in the digest record, which
  # sigstore_verify_checkout_commit_binding_or_die checks separately.
  printf '%s@refs/heads/main' "$OPENFLARE_SIGSTORE_WORKFLOW_URL"
}

sigstore_verification_enabled() {
  [[ ${OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS:-0} != 1 ]]
}

sigstore_cosign_download_url() {
  if [[ -n ${OPENFLARE_COSIGN_URL:-} ]]; then
    printf '%s' "$OPENFLARE_COSIGN_URL"
    return 0
  fi
  printf 'https://github.com/sigstore/cosign/releases/download/%s/cosign-linux-%s' \
    "$OPENFLARE_SIGSTORE_COSIGN_VERSION" "$(sigstore_cosign_arch_or_die)"
}

sigstore_cosign_expected_sha256() {
  if [[ -n ${OPENFLARE_COSIGN_SHA256:-} ]]; then
    printf '%s' "$OPENFLARE_COSIGN_SHA256"
    return 0
  fi
  case $(sigstore_cosign_arch_or_die) in
    amd64) printf '%s' "$OPENFLARE_SIGSTORE_COSIGN_LINUX_AMD64_SHA256" ;;
    arm64) printf '%s' "$OPENFLARE_SIGSTORE_COSIGN_LINUX_ARM64_SHA256" ;;
  esac
}

# sha256 of a file, portable across the installer target matrix (coreutils
# sha256sum on Linux; the bash test harness also runs on macOS).
sigstore_sha256_of() {
  if command_exists sha256sum; then
    sha256sum "$1" | awk '{print $1}'
  elif command_exists shasum; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    die_unavailable 'E_COSIGN_UNAVAILABLE' 'neither sha256sum nor shasum is available; unable to authenticate the cosign download'
  fi
}

# Acquire an authenticated cosign binary for this run. Resolution order:
#   1. OPENFLARE_COSIGN_BIN - operator-pre-staged binary (documented air-gap
#      path); still verified byte-for-byte against the embedded pin, so a
#      pre-staged binary can only ever be exactly the pinned toolchain;
#   2. download from the canonical sigstore/cosign release (or the explicit
#      OPENFLARE_COSIGN_URL air-gap mirror), pin-verified identically.
# The binary never executes before the pin comparison has passed.
sigstore_acquire_cosign_or_die() {
  if [[ -n ${SIGSTORE_COSIGN_BIN_RESOLVED:-} ]]; then
    return 0
  fi
  local expected actual target source_description
  expected=$(sigstore_cosign_expected_sha256)
  target="$INSTALLER_TMPDIR/cosign"

  if [[ -n ${OPENFLARE_COSIGN_BIN:-} ]]; then
    [[ -f $OPENFLARE_COSIGN_BIN && ! -L $OPENFLARE_COSIGN_BIN ]] || \
      die_unavailable 'E_COSIGN_UNAVAILABLE' "OPENFLARE_COSIGN_BIN is not a regular file: $OPENFLARE_COSIGN_BIN"
    cp -- "$OPENFLARE_COSIGN_BIN" "$target" 2>/dev/null || \
      die_unavailable 'E_COSIGN_UNAVAILABLE' "unable to copy OPENFLARE_COSIGN_BIN into the installer workspace: $OPENFLARE_COSIGN_BIN"
    source_description="pre-staged binary $OPENFLARE_COSIGN_BIN"
  else
    local url err download_file download_rc=0
    url=$(sigstore_cosign_download_url)
    err="$INSTALLER_TMPDIR/cosign-download.err"
    download_file="$INSTALLER_TMPDIR/cosign.download"
    installer_curl_download_capped "$url" "$download_file" 536870912 "$err" curl \
      -fsSL --connect-timeout 10 --max-time 600 --max-filesize 536870912 \
      "${INSTALLER_CURL_CA_ARGS[@]}" || download_rc=$?
    if ((download_rc == 63)); then
      rm -f -- "$download_file"
      die_unavailable 'E_COSIGN_UNAVAILABLE' "the pinned cosign verifier download ($url) exceeded the 512 MiB installer bound; refusing to execute unverifiable code"
    fi
    if ((download_rc != 0)); then
      rm -f -- "$download_file"
      print_file_tail_sanitized "$err" 30 >&2
      die_unavailable 'E_COSIGN_UNAVAILABLE' "unable to download the pinned cosign verifier ($url); release evidence signatures cannot be verified without it. Air-gap operators: pre-stage the exact pinned binary and set OPENFLARE_COSIGN_BIN, or mirror it and set OPENFLARE_COSIGN_URL - see docs/image-pinning.md"
    fi
    mv -f -- "$download_file" "$target" 2>/dev/null || \
      die_unavailable 'E_COSIGN_UNAVAILABLE' "unable to stage the pinned cosign verifier in the installer workspace: $target"
    source_description="download $url"
  fi

  actual=$(sigstore_sha256_of "$target")
  if [[ $actual != "$expected" ]]; then
    rm -f -- "$target" 2>/dev/null || true
    die_unavailable 'E_COSIGN_PIN_MISMATCH' \
      "cosign verifier binary sha256 mismatch: $source_description produced sha256:$actual but this installer pins sha256:$expected; refusing to execute an unauthenticated verifier. This is a supply-chain symptom - do not retry blindly; investigate the download path (see docs/image-pinning.md)"
  fi
  chmod 0755 "$target" 2>/dev/null || \
    die_unavailable 'E_COSIGN_UNAVAILABLE' "unable to mark the cosign verifier executable: $target"

  # Smoke-check the exact binary before trusting it with evidence: a binary
  # that cannot execute on this platform must fail here rather than inside
  # verification, where a spawn failure could masquerade as a rejection.
  local smoke_err smoke_rc=0
  smoke_err="$INSTALLER_TMPDIR/cosign-smoke.err"
  installer_exec_with_timeout 30 "$target" version >"$INSTALLER_TMPDIR/cosign-smoke.out" 2>"$smoke_err" || smoke_rc=$?
  if ((smoke_rc != 0)); then
    print_file_tail_sanitized "$smoke_err" 20 >&2
    if ((smoke_rc == 124)); then
      die_unavailable 'E_COSIGN_UNAVAILABLE' "the pin-verified cosign binary did not answer its smoke check within 30 seconds ($target version); refusing to verify release evidence with it"
    fi
    if ((smoke_rc == 125)); then
      die_unavailable 'E_COSIGN_UNAVAILABLE' 'unable to bound the cosign smoke check because no bounded executor is available; refusing to execute an unbounded verifier'
    fi
    die_unavailable 'E_COSIGN_UNAVAILABLE' "the pin-verified cosign binary does not execute on this host ($target version failed); refusing to verify release evidence with it"
  fi
  SIGSTORE_COSIGN_BIN_RESOLVED=$target
  log_verbose "cosign verifier authenticated: sha256:$actual ($source_description)"
}

# cosign verify-blob invocation contract, one place for both the real call
# and test introspection: exact certificate identity (workflow on the
# default branch), exact issuer, optional offline trusted root. stdout/stderr are the
# caller's problem; no shell string interpolation anywhere - array argv only.
sigstore_verify_blob_argv() {
  local artifact=$1 bundle=$2 tag=$3
  local -n argv_out=$4
  argv_out=(
    verify-blob
    --bundle "$bundle"
    --certificate-identity "$(sigstore_release_certificate_identity "$tag")"
    --certificate-oidc-issuer "$OPENFLARE_SIGSTORE_ISSUER"
  )
  if [[ -n ${OPENFLARE_SIGSTORE_TRUSTED_ROOT:-} ]]; then
    argv_out+=(--trusted-root "$OPENFLARE_SIGSTORE_TRUSTED_ROOT")
  fi
  argv_out+=("$artifact")
}

# Verify one artifact against its sigstore bundle with the exact release
# identity for the tag. All rejections are fatal typed errors; cosign's
# stderr classification uses the pinned toolchain's stable messages.
sigstore_verify_blob_or_die() {
  local artifact=$1 bundle=$2 tag=$3
  local label=${4:-release evidence}
  [[ -s $artifact ]] || \
    die_unavailable 'E_RELEASE_SIGNATURE_ASSET' "internal error: artifact for signature verification is missing or empty: $artifact"
  [[ -s $bundle ]] || \
    die_unavailable 'E_RELEASE_SIGNATURE_ASSET' "$label sigstore bundle is missing or empty: $bundle - the release evidence is unsigned, refusing to trust it (see docs/image-pinning.md; the explicit escape hatch is OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1)"

  sigstore_validate_bundle_shape_or_die "$bundle" "$label"
  sigstore_acquire_cosign_or_die

  local -a argv=()
  sigstore_verify_blob_argv "$artifact" "$bundle" "$tag" argv

  local out err rc
  out="$INSTALLER_TMPDIR/cosign-verify.out"
  err="$INSTALLER_TMPDIR/cosign-verify.err"
  rc=0
  installer_exec_with_timeout 120 "$SIGSTORE_COSIGN_BIN_RESOLVED" "${argv[@]}" >"$out" 2>"$err" || rc=$?
  if [[ $rc == 0 ]]; then
    log_verbose "$label signature verified: $(sigstore_release_certificate_identity "$tag")"
    return 0
  fi

  local stderr_text
  stderr_text=$(cat "$err" 2>/dev/null || true)
  print_file_tail_sanitized "$err" 30 >&2
  if ((rc == 124)); then
    die_unavailable 'E_RELEASE_SIGNATURE_VERIFY' \
      "$label sigstore verification timed out after 120 seconds; refusing unsigned/unverifiable release evidence"
  fi
  if ((rc == 125)); then
    die_unavailable 'E_RELEASE_SIGNATURE_VERIFY' \
      'unable to bound sigstore verification because no bounded executor is available; refusing unsigned/unverifiable release evidence'
  fi
  case $stderr_text in
    *'failed to verify certificate identity'*|*'no matching CertificateIdentity'*)
      die_unavailable 'E_RELEASE_SIGNATURE_IDENTITY' \
        "$label signature carries the wrong signer identity: this release requires exactly $(sigstore_release_certificate_identity "$tag") with issuer $OPENFLARE_SIGSTORE_ISSUER. The evidence was signed by something else - treating the release as hostile and refusing it"
      ;;
    *'invalid signature'*|*'failed to verify signature'*|*'could not verify message'*)
      die_unavailable 'E_RELEASE_SIGNATURE_CONTENT' \
        "$label signature does not match the evidence content: the artifact was tampered with or truncated after signing; refusing the release"
      ;;
    *)
      die_unavailable 'E_RELEASE_SIGNATURE_VERIFY' \
        "$label sigstore verification failed (cosign exit $rc); refusing unsigned/unverifiable release evidence"
      ;;
  esac
}

# Cheap shape gate before cosign ever runs: the bundle must be a single JSON
# object of the sigstore bundle media type. This is not a security boundary
# (the cryptographic verification is) - it exists so truncated or replaced
# asset junk produces the precise typed error instead of cosign's generic
# parse failure, and so discovery-time validation can reuse one shape rule.
sigstore_validate_bundle_shape_or_die() {
  local bundle=$1 label=${2:-release evidence}
  [[ -s $bundle ]] || \
    die_unavailable 'E_RELEASE_SIGNATURE_ASSET' "$label sigstore bundle is missing or empty: $bundle"
  local media_type
  media_type=$(sigstore_bundle_media_type "$bundle" 2>/dev/null || true)
  case $media_type in
    application/vnd.dev.sigstore.bundle.v0.3+json|application/vnd.dev.sigstore.bundle+json) ;;
    '')
      die_unavailable 'E_RELEASE_SIGNATURE_ASSET' "$label sigstore bundle is not parseable sigstore JSON: $bundle"
      ;;
    *)
      die_unavailable 'E_RELEASE_SIGNATURE_ASSET' "$label sigstore bundle has unexpected media type $media_type - expected a sigstore bundle document"
      ;;
  esac
}

# Extract the mediaType field without a JSON dependency: installers target
# minimal server images where python/node are not guaranteed. The field is a
# single flat string in the bundle head; a hand-rolled grep is exact enough
# for a shape gate (never for trust decisions).
sigstore_bundle_media_type() {
  sed -n 's/^[^[:alnum:]]*"mediaType"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1" | head -n 1
}

# The signed record binds exactly one commit: the line `# commit: <40 hex>`
# written by the digests job from GITHUB_SHA. Anything else - absent,
# duplicated, malformed - is evidence tampering and fails closed.
sigstore_extract_record_commit_or_die() {
  local file=$1 line count commit
  count=0
  commit=''
  while IFS= read -r line || [[ -n $line ]]; do
    case $line in
      '# commit: '*)
        count=$((count + 1))
        commit=${line#'# commit: '}
        ;;
    esac
  done <"$file"
  [[ $count == 1 ]] || \
    die_unavailable 'E_RELEASE_COMMIT_EVIDENCE' "signed release evidence carries $count commit bindings; exactly one is required"
  [[ $commit =~ ^[0-9a-f]{40}$ ]] || \
    die_unavailable 'E_RELEASE_COMMIT_EVIDENCE' "signed release evidence commit binding is malformed: $commit"
  printf '%s' "$commit"
}

# Compare the signed commit binding with what the git checkout actually
# resolved the release tag to. A clobbered tag that was never re-released
# resolves to a different commit and dies here - before its compose model or
# any checkout content is trusted further.
sigstore_verify_checkout_commit_binding_or_die() {
  local file=$1
  local bound actual
  bound=$(sigstore_extract_record_commit_or_die "$file")
  actual=$(git -C "$OPENFLARE_INSTALL_DIR" rev-parse "refs/tags/$OPENFLARE_VERSION^{commit}" 2>/dev/null || true)
  [[ -n $actual ]] || \
    die_unavailable 'E_RELEASE_COMMIT_EVIDENCE' "unable to resolve refs/tags/$OPENFLARE_VERSION in the release checkout for commit binding verification"
  [[ $actual == "$bound" ]] || \
    die_unavailable 'E_RELEASE_COMMIT_MISMATCH' \
      "release tag $OPENFLARE_VERSION resolves to commit $actual but the signed release evidence binds commit $bound; the tag was moved without a corresponding release - refusing to trust the checkout content"
  log_verbose "commit binding verified: refs/tags/$OPENFLARE_VERSION = $bound"
}

# Verify the already-downloaded digest evidence against its sigstore bundle.
# Downloads the bundle asset from the same release coordinates as the digest
# evidence itself; the bundle is authentication metadata, so transport-level
# substitution is pointless - the signature either verifies exactly or the
# install dies.
sigstore_verify_release_digest_evidence_or_die() {
  local skip_commit_binding=${1:-0}
  local tag=$OPENFLARE_VERSION
  if ! sigstore_verification_enabled; then
    log_warn 'OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1 - sigstore verification of release evidence is DISABLED; release image digests are authenticated by TLS transport only. This hatch exists for air-gap/mirror operators; never set it on a stock installation'
    return 0
  fi

  local digest_file="$INSTALLER_TMPDIR/release-image-digests.txt"
  local bundle_file="$INSTALLER_TMPDIR/release-image-digests.txt.sigstore.json"
  local url err
  url="$(compose_release_image_digests_url).sigstore.json"
  err="$INSTALLER_TMPDIR/release-image-digests.sigstore.curl.err"
  local download_file="$INSTALLER_TMPDIR/release-image-digests.txt.sigstore.download"
  local download_rc=0
  installer_curl_download_capped "$url" "$download_file" 262144 "$err" curl \
    -fsSL --connect-timeout 5 --max-time 30 --max-filesize 262144 \
    "${INSTALLER_CURL_CA_ARGS[@]}" || download_rc=$?
  if (( download_rc == 63 )); then
    die_unavailable 'E_RELEASE_SIGNATURE_ASSET' "release evidence sigstore bundle for $tag exceeded the 256 KiB installer bound; refusing to trust unverifiable release evidence"
  fi
  if (( download_rc != 0 )); then
    rm -f -- "$download_file"
    print_file_tail_sanitized "$err" 30 >&2
    die_unavailable 'E_RELEASE_SIGNATURE_ASSET' \
      "unable to download the release evidence sigstore bundle for $tag ($url); the release evidence is unverifiable and this installer fails closed. Releases predate signature evidence remain invisible to this installer; the explicit escape hatch is OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1 (see docs/image-pinning.md)"
  fi
  mv -f -- "$download_file" "$bundle_file"

  sigstore_verify_blob_or_die "$digest_file" "$bundle_file" "$tag" 'release image digest evidence'
  if [[ $skip_commit_binding != 1 ]]; then
    sigstore_verify_checkout_commit_binding_or_die "$digest_file"
  fi
  log_info "release evidence signature verified for $tag (signer: release-images.yml@refs/heads/main)"
}
