# shellcheck shell=bash
# Trusted-boundary helpers for system backup archives.
#
# The archive is attacker-sized input even after its digest matches: a digest
# proves which artifact the operator selected, not that the producer's tar
# output is a safe thing to write as root. Validation therefore happens in a
# tar parser that never writes anything, before extraction. Only regular
# files and directories below the backup contract's three data roots (plus
# the manifest and PostgreSQL dump) are restorable.

if [[ -n ${OPENFLARE_INSTALL_RESTOREARCHIVE_SH:-} ]]; then
  return 0
fi
OPENFLARE_INSTALL_RESTOREARCHIVE_SH=1

restore_archive_error() {
  printf 'restore-archive: %s\n' "$*" >&2
}

# Validate the complete member inventory of one gzipped tar without extracting
# it. Python's tarfile understands the POSIX/GNU long-name and pax forms and
# exposes members with precise types, avoiding the unsound parsing of
# human-oriented `tar -tv` output (whitespace, newlines and link targets).
restore_archive_validate_members() {
  local archive=$1
  if ! command -v python3 >/dev/null 2>&1; then
    restore_archive_error 'python3 is required to validate a system backup archive before extraction'
    return 69
  fi
  # A gzip bomb expands trivially past every disk the staging directory can
  # sit on, and a member flood is itself an extraction-time cost — so the
  # inventory is bounded before anything is written. The defaults are far
  # beyond any real backup (worker bundles are a handful of small files
  # each); both are operator-overridable for unusually large installs.
  RESTORE_MEMBER_MAX=${OPENFLARE_RESTORE_MEMBER_MAX:-200000} \
  RESTORE_BYTES_MAX=${OPENFLARE_RESTORE_BYTES_MAX:-68719476736} \
  python3 - "$archive" <<'PY'
import os
import sys
import tarfile

member_max = int(os.environ["RESTORE_MEMBER_MAX"])
bytes_max = int(os.environ["RESTORE_BYTES_MAX"])

archive = sys.argv[1]
allowed_exact = {"manifest.json", "plane.pgdump"}
allowed_roots = {"bundles", "assets", "state"}


def reject(message):
    print(f"restore-archive: unsafe backup archive: {message}", file=sys.stderr)
    sys.exit(65)


def normalize(name):
    if name.startswith("/"):
        reject(f"absolute member path {name!r}")
    parts = []
    for part in name.split("/"):
        # tar archives commonly carry a leading './'; empty components are
        # separators. Both are normalized away, while dot-dot is fatal.
        if part in ("", "."):
            continue
        if part == "..":
            reject(f"member path traversal in {name!r}")
        parts.append(part)
    return "/".join(parts)


try:
    tar = tarfile.open(archive, mode="r:gz")
except (OSError, EOFError, tarfile.TarError) as error:
    reject(f"not a readable gzipped tar ({error})")

entries = []
total_bytes = 0
member_count = 0
try:
    with tar:
        for member in tar:
            member_count += 1
            if member_count > member_max:
                reject(
                    f"archive has more than {member_max} members; "
                    "a member flood is not restorable"
                )
            total_bytes += member.size
            if total_bytes > bytes_max:
                reject(
                    f"archive members expand past {bytes_max} bytes in total; "
                    "a decompression bomb is not restorable"
                )
            if member.isreg():
                kind = "file"
            elif member.isdir():
                kind = "dir"
            else:
                reject(
                    f"member {member.name!r} is not a regular file or directory; "
                    "symlinks, hard links, devices and FIFOs are not restorable"
                )
            path = normalize(member.name)
            if path == "":
                if kind != "dir":
                    reject(f"archive root member {member.name!r} is not a directory")
                continue
            first = path.split("/", 1)[0]
            if path not in allowed_exact and first not in allowed_roots:
                reject(
                    f"member {member.name!r} is outside the backup contract "
                    "(manifest.json, plane.pgdump, bundles/, assets/, state/)"
                )
            entries.append((path, kind, member.name))
except (EOFError, tarfile.TarError) as error:
    reject(f"damaged tar member table ({error})")

if not entries:
    reject("archive has no restorable backup members")

seen = {}
for path, kind, original in entries:
    if path in seen:
        reject(f"duplicate member path {original!r}")
    seen[path] = kind

files = {path for path, kind, _ in entries if kind == "file"}
for path, _, original in entries:
    parts = path.split("/")
    for index in range(1, len(parts)):
        parent = "/".join(parts[:index])
        if parent in files:
            reject(f"member {original!r} writes through regular file {parent!r}")
PY
}

# Extraction-time invariant check. The member validator should already make
# every non-file impossible; this is the fail-closed belt for tar implementation
# differences and for regression tests that read the tree after extraction.
restore_archive_validate_extracted_tree() {
  local root=$1 bad
  bad=$(find "$root" -mindepth 1 ! -type f ! -type d -print -quit 2>/dev/null) || {
    restore_archive_error "unable to inspect extracted archive tree: $root"
    return 69
  }
  if [[ -n $bad ]]; then
    restore_archive_error "extracted archive produced a non-regular, non-directory entry: $bad"
    return 65
  fi
}

# Validate, then extract with archive ownership and permission bits explicitly
# bounded. `--no-same-owner` prevents tar-owned uid/gid selection as root;
# `--no-same-permissions` strips archive-supplied group/other write and special
# bits through the process umask. The restore caller deliberately re-derives
# the ownership of container-readable secret files instead of trusting tar
# metadata. A umask of 022 keeps ordinary public payload files readable while
# secret files are tightened by the caller's state normalization.
restore_archive_extract() {
  local archive=$1 dest=$2
  restore_archive_validate_members "$archive" || return $?
  (
    umask 022
    tar --no-same-owner --no-same-permissions -xzf "$archive" -C "$dest"
  ) || return $?
  restore_archive_validate_extracted_tree "$dest"
}
