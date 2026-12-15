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
  local archive=$1 dest=${2:-}
  if [[ -z $dest ]]; then
    restore_archive_error 'an extraction target is required for backup archive validation'
    return 69
  fi
  if ! command -v python3 >/dev/null 2>&1; then
    restore_archive_error 'python3 is required to validate a system backup archive before extraction'
    return 69
  fi
  local rc=0
  # Validation has to decompress the whole archive to walk its member table,
  # so its wall clock grows with the backup. The default covers the default
  # 256 GiB expansion limit at ordinary disk speed; a larger or slower restore
  # raises it explicitly, up to a hard ceiling that keeps the bound real.
  local validation_timeout=${OPENFLARE_RESTORE_VALIDATION_TIMEOUT_SECONDS:-1800}
  if [[ ! $validation_timeout =~ ^[1-9][0-9]{0,5}$ ]] || \
     (( validation_timeout > 86400 )); then
    restore_archive_error "OPENFLARE_RESTORE_VALIDATION_TIMEOUT_SECONDS must be an integer from 1 to 86400 seconds: [$validation_timeout]"
    return 65
  fi
  local -a python_cmd=(python3)
  if command -v timeout >/dev/null 2>&1 && \
     timeout --version 2>/dev/null | grep -q 'GNU coreutils'; then
    python_cmd=(timeout -k 5 "$((validation_timeout + 10))" python3)
  fi
  # The Python validator carries its own alarm. When GNU coreutils timeout is
  # available it is a slightly longer process-level backstop so a stuck
  # interpreter or gzip/tar native operation cannot ignore the bound and run
  # forever. Non-GNU timeout applets do not share the exit-status contract
  # and are not used; the in-validator alarm remains the portable primary bound.
  "${python_cmd[@]}" - "$archive" "$dest" \
    "${OPENFLARE_RESTORE_MAX_MEMBERS:-${RESTORE_ARCHIVE_MAX_MEMBERS:-}}" \
    "${OPENFLARE_RESTORE_MAX_MEMBER_BYTES:-}" \
    "${OPENFLARE_RESTORE_MAX_TOTAL_BYTES:-${RESTORE_ARCHIVE_MAX_BYTES:-}}" \
    "${OPENFLARE_RESTORE_MIN_FREE_BYTES:-}" \
    "$validation_timeout" <<'PY' || rc=$?
import os
import resource
import signal
import sys
import tarfile

archive = sys.argv[1]
dest = sys.argv[2]
allowed_exact = {"manifest.json", "plane.pgdump"}
allowed_roots = {"bundles", "assets", "state"}

# Range-checked by the shell wrapper (OPENFLARE_RESTORE_VALIDATION_TIMEOUT_SECONDS).
VALIDATION_TIMEOUT_SECONDS = int(sys.argv[7], 10)
VALIDATION_MEMORY_LIMIT_BYTES = 1024 * 1024 * 1024
MAX_MEMBER_NAME_LENGTH = 1024
MAX_MEMBER_PATH_DEPTH = 64
MAX_EXTENDED_HEADER_BYTES = 1024 * 1024


def reject(message):
    print(f"restore-archive: unsafe backup archive: {message}", file=sys.stderr)
    sys.exit(65)


def validation_timeout(_signum, _frame):
    print(
        "restore-archive: unsafe backup archive: validation exceeded the "
        f"{VALIDATION_TIMEOUT_SECONDS}-second time limit (raise "
        "OPENFLARE_RESTORE_VALIDATION_TIMEOUT_SECONDS for a larger backup)",
        file=sys.stderr,
        flush=True,
    )
    os._exit(65)


signal.signal(signal.SIGALRM, validation_timeout)
signal.setitimer(signal.ITIMER_REAL, VALIDATION_TIMEOUT_SECONDS)


def apply_validation_memory_limit():
    # Python's tar parser materializes extended-header payloads before the
    # member-name checks below can see the path they describe. Cap the whole
    # validator's address space so malformed metadata cannot turn a small
    # gzip into an unbounded root-memory allocation.
    try:
        soft, hard = resource.getrlimit(resource.RLIMIT_AS)
        if soft == resource.RLIM_INFINITY or soft > VALIDATION_MEMORY_LIMIT_BYTES:
            resource.setrlimit(
                resource.RLIMIT_AS, (VALIDATION_MEMORY_LIMIT_BYTES, hard)
            )
    except (OSError, ValueError) as error:
        # macOS reports unlimited RLIMIT_AS/RLIMIT_DATA but rejects attempts
        # to lower them; the shell restore tests run there even though the
        # supported root restore target is Linux. Keep those developer runs
        # useful, but fail closed if the Linux target cannot enforce the cap.
        if sys.platform != "darwin":
            reject(f"unable to enforce the validation memory limit ({error})")


apply_validation_memory_limit()


def bounded_limit(name, raw, default, maximum):
    if raw == "":
        return default
    try:
        value = int(raw, 10)
    except ValueError:
        reject(f"{name} is not an integer: {raw!r}")
    if value < 1:
        reject(f"{name} must be a positive integer: {raw!r}")
    if value > maximum:
        reject(f"{name} exceeds the supported maximum of {maximum}: {raw!r}")
    return value


max_members = bounded_limit(
    "OPENFLARE_RESTORE_MAX_MEMBERS", sys.argv[3], 100_000, 1_000_000
)
max_member_bytes = bounded_limit(
    "OPENFLARE_RESTORE_MAX_MEMBER_BYTES",
    sys.argv[4],
    64 * 1024 * 1024 * 1024,
    1024 * 1024 * 1024 * 1024,
)
max_total_bytes = bounded_limit(
    "OPENFLARE_RESTORE_MAX_TOTAL_BYTES",
    sys.argv[5],
    256 * 1024 * 1024 * 1024,
    4 * 1024 * 1024 * 1024 * 1024,
)
min_free_bytes = bounded_limit(
    "OPENFLARE_RESTORE_MIN_FREE_BYTES",
    sys.argv[6],
    1024 * 1024 * 1024,
    2**63 - 1,
)

member_count = 0


def count_archive_member():
    global member_count
    member_count += 1
    if member_count > max_members:
        reject(f"archive has more than {max_members} members")


class BoundedTarInfo(tarfile.TarInfo):
    # Python consumes pax and GNU long-name metadata internally and returns
    # only the following file member to iteration. Those hidden headers are
    # still attacker-controlled member-table entries, and their payloads are
    # materialized before the path checks below can run. Count and cap them at
    # the parser hook before tarfile allocates or concatenates their payload.
    def guard_extended_header(self, label):
        count_archive_member()
        if self.size < 0 or self.size > MAX_EXTENDED_HEADER_BYTES:
            reject(
                f"{label} metadata is {self.size} bytes, above the "
                f"{MAX_EXTENDED_HEADER_BYTES}-byte limit"
            )

    def _proc_pax(self, tarfile_object):
        self.guard_extended_header("pax extended header")
        return super()._proc_pax(tarfile_object)

    def _proc_gnulong(self, tarfile_object):
        self.guard_extended_header("GNU long-name header")
        return super()._proc_gnulong(tarfile_object)

    # Sparse-member maps are a second pre-validation parser input. GNU's old
    # format can chain extension blocks, and pax sparse 1.0 stores a map whose
    # entry count is attacker-controlled member payload. The restore contract
    # only needs dense regular files, so reject sparse representations before
    # tarfile can materialize or scan those unbounded maps.
    def reject_sparse_member(self, member=None):
        member = self if member is None else member
        reject(f"sparse archive member {member.name!r} is not restorable")

    def _proc_sparse(self, tarfile_object):
        self.reject_sparse_member()

    def _proc_gnusparse_00(self, next_member, raw_headers):
        self.reject_sparse_member(next_member)

    def _proc_gnusparse_01(self, next_member, pax_headers):
        self.reject_sparse_member(next_member)

    def _proc_gnusparse_10(self, next_member, pax_headers, tarfile_object):
        self.reject_sparse_member(next_member)


def normalize(name):
    if len(name) > MAX_MEMBER_NAME_LENGTH:
        reject(
            f"member name is {len(name)} characters, above the "
            f"{MAX_MEMBER_NAME_LENGTH}-character limit: {name[:120]!r}..."
        )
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
    path = "/".join(parts)
    if len(path) > MAX_MEMBER_NAME_LENGTH:
        reject(
            f"normalized member path is {len(path)} characters, above the "
            f"{MAX_MEMBER_NAME_LENGTH}-character limit: {name[:120]!r}..."
        )
    if len(parts) > MAX_MEMBER_PATH_DEPTH:
        reject(
            f"normalized member path is {len(parts)} components deep, above the "
            f"{MAX_MEMBER_PATH_DEPTH}-component limit: {name[:120]!r}..."
        )
    return path


try:
    tar = tarfile.open(archive, mode="r:gz", tarinfo=BoundedTarInfo)
except MemoryError:
    reject("validation exceeded the 1 GiB memory limit")
except (OSError, EOFError, tarfile.TarError) as error:
    reject(f"not a readable gzipped tar ({error})")

entries = []
extracted_paths = set()
total_bytes = 0


def track_extracted_path(path):
    parts = path.split("/")
    for index in range(1, len(parts) + 1):
        extracted_paths.add("/".join(parts[:index]))
        if len(extracted_paths) > max_members:
            reject(f"archive expands to more than {max_members} filesystem entries")


try:
    with tar:
        for member in tar:
            # Root and otherwise unrestorable members are still attacker-
            # controlled member-table entries. Count every header before any
            # normalization branch can skip it.
            count_archive_member()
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
            if kind == "file":
                if member.size < 0:
                    reject(f"member {member.name!r} has a negative size")
                if member.size > max_member_bytes:
                    reject(
                        f"member {member.name!r} is {member.size} bytes, above the "
                        f"{max_member_bytes}-byte per-member limit"
                    )
                total_bytes += member.size
                if total_bytes > max_total_bytes:
                    reject(
                        f"archive expands to more than the {max_total_bytes}-byte "
                        "restore limit"
                    )
            track_extracted_path(path)
            entries.append((path, kind, member.name))
except MemoryError:
    reject("validation exceeded the 1 GiB memory limit")
except (EOFError, tarfile.TarError) as error:
    reject(f"damaged tar member table ({error})")

if not entries:
    reject("archive has no restorable backup members")

estimated_bytes = total_bytes + len(extracted_paths) * 4096
probe = os.path.abspath(dest)
while not os.path.exists(probe):
    parent = os.path.dirname(probe)
    if parent == probe:
        break
    probe = parent
try:
    stat = os.statvfs(probe)
    free_bytes = stat.f_bavail * stat.f_frsize
except OSError as error:
    reject(f"unable to inspect free space at the extraction target ({error})")
if estimated_bytes + min_free_bytes > free_bytes:
    reject(
        f"archive requires about {estimated_bytes} bytes on the extraction filesystem "
        f"(including per-entry overhead), but only {free_bytes} bytes are free; "
        f"extraction must leave at least {min_free_bytes} bytes free"
    )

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
  if ((rc == 124)); then
    restore_archive_error "unsafe backup archive: validation exceeded the ${validation_timeout}-second time limit (raise OPENFLARE_RESTORE_VALIDATION_TIMEOUT_SECONDS for a larger backup)"
    return 65
  fi
  if ((rc == 125)); then
    restore_archive_error 'unable to execute bounded backup archive validation'
    return 69
  fi
  return "$rc"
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
  restore_archive_validate_members "$archive" "$dest" || return $?
  (
    umask 022
    tar --no-same-owner --no-same-permissions -xzf "$archive" -C "$dest"
  ) || return $?
  restore_archive_validate_extracted_tree "$dest"
}
