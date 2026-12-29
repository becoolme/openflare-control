#!/usr/bin/env bash
# control-plane-standby.sh — keep a warm standby of the control-plane
# database (and the bundle/asset stores) on a second machine, and promote it.
#
# Model: WAL log shipping over SSH. The primary's postgres archives every
# completed WAL segment into a directory inside its own data volume; the
# standby machine pulls new segments over SSH, hands them to its own postgres
# (running in standby mode), and deletes them on the primary once they are
# stored. No database port is exposed: the standby only needs SSH access to
# the primary host and permission to run `docker` there.
#
# Run every subcommand on the STANDBY machine, as a user that can run docker
# locally and reach the primary with `ssh <primary>` and run docker there.
#
#   primary-enable  --primary HOST [--restart-postgres]
#       Turn on WAL archiving on the primary. Needs one postgres restart on
#       the primary (with --restart-postgres, or run it yourself).
#   standby-init    --primary HOST
#       Stop the local stack, replace the local database with a physical
#       base backup of the primary, configure standby mode and start only
#       the local postgres. The local install must hold the primary's
#       installer state (restore a backup of the primary with
#       scripts/restore.sh first).
#   sync            --primary HOST [--blobs]
#       Ship new WAL segments. With --blobs, also copy bundles and assets
#       the standby does not have yet. Run it every minute (cron/systemd).
#   status          [--primary HOST]
#       Recovery state, replay lag and shipping backlog.
#   promote         --confirm-primary-fenced [--primary HOST]
#       Make the standby the primary. Only after the old primary's plane
#       is stopped or the machine is down. With --primary and the old
#       primary's postgres still up, closes and ships its last segment
#       first, so no committed write is lost.
#   primary-disable --primary HOST [--restart-postgres]
#       Turn WAL archiving off on the primary and delete its archive.
#
# Common options:
#   --project NAME   compose project on this machine (openflare-all-in-one)
#   --primary-project NAME
#                    compose project on the primary (default: --project)
#   --ssh-option OPT extra ssh option, repeatable (e.g. -i ~/.ssh/key)
#   --dry-run        print the commands that would change state; run none
#
# See docs/control-plane-redundancy.md for the full procedure.
set -Eeuo pipefail
umask 077

die() {
  printf 'control-plane-standby: error: %s\n' "$*" >&2
  exit 1
}
info() { printf 'control-plane-standby: %s\n' "$*" >&2; }

PROJECT=${OPENFLARE_COMPOSE_PROJECT:-openflare-all-in-one}
PRIMARY=''
PRIMARY_PROJECT=''
DRY_RUN=0
RESTART_POSTGRES=0
BLOBS=0
CONFIRM_FENCED=0
SSH_OPTIONS=(-o BatchMode=yes -o ConnectTimeout=10)
# Inside the postgres container (PGDATA is the volume root).
PGDATA_DIR=/var/lib/postgresql/data
ARCHIVE_DIR=$PGDATA_DIR/of-wal-archive
INCOMING_DIR=$PGDATA_DIR/of-wal-incoming
DB_USER=of
DB_NAME=of_plane

usage() { awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"; }

[[ $# -gt 0 ]] || {
  usage
  exit 2
}
COMMAND=$1
shift
case $COMMAND in
  -h | --help)
    usage
    exit 0
    ;;
  primary-enable | standby-init | sync | status | promote | primary-disable) ;;
  *) die "unknown command: $COMMAND (see --help)" ;;
esac

while [[ $# -gt 0 ]]; do
  case $1 in
    --primary)
      [[ $# -ge 2 ]] || die '--primary needs a host'
      PRIMARY=$2
      shift
      ;;
    --primary=*) PRIMARY=${1#*=} ;;
    --project)
      [[ $# -ge 2 ]] || die '--project needs a name'
      PROJECT=$2
      shift
      ;;
    --project=*) PROJECT=${1#*=} ;;
    --primary-project)
      [[ $# -ge 2 ]] || die '--primary-project needs a name'
      PRIMARY_PROJECT=$2
      shift
      ;;
    --primary-project=*) PRIMARY_PROJECT=${1#*=} ;;
    --ssh-option)
      [[ $# -ge 2 ]] || die '--ssh-option needs a value'
      # Intentional word split: "-i ~/.ssh/key" is two ssh arguments.
      # shellcheck disable=SC2206
      SSH_OPTIONS+=($2)
      shift
      ;;
    --dry-run) DRY_RUN=1 ;;
    --restart-postgres) RESTART_POSTGRES=1 ;;
    --blobs) BLOBS=1 ;;
    --confirm-primary-fenced) CONFIRM_FENCED=1 ;;
    -h | --help)
      usage
      exit 0
      ;;
    *) die "unknown option: $1" ;;
  esac
  shift
done

PRIMARY_PROJECT=${PRIMARY_PROJECT:-$PROJECT}
for name in "$PROJECT" "$PRIMARY_PROJECT"; do
  [[ $name =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die "invalid compose project name: $name"
done
PG_CONTAINER="${PROJECT}-postgres-1"
PG_VOLUME="${PROJECT}_plane-db"
PRIMARY_PG="${PRIMARY_PROJECT}-postgres-1"

need_primary() {
  [[ -n $PRIMARY ]] || die "$COMMAND needs --primary HOST"
  [[ $PRIMARY =~ ^[A-Za-z0-9@._:-]+$ ]] || die "invalid --primary value: $PRIMARY"
}

# ---------------------------------------------------------------- transport

# Run a shell command on the primary host. `--primary local` runs it on this
# machine, which is only useful for drills with two projects on one host.
on_primary() {
  if [[ $PRIMARY == local ]]; then
    bash -c "$1"
  else
    ssh "${SSH_OPTIONS[@]}" "$PRIMARY" -- "$1"
  fi
}

# Same, for commands that change state; printed instead under --dry-run.
on_primary_mut() {
  if ((DRY_RUN)); then
    printf '[dry-run] on %s: %s\n' "$PRIMARY" "$1"
    return 0
  fi
  on_primary "$1"
}

local_mut() {
  if ((DRY_RUN)); then
    printf '[dry-run] local:'
    printf ' %q' "$@"
    printf '\n'
    return 0
  fi
  "$@"
}

# psql on a postgres container, unaligned single-value output.
psql_cmd() { printf 'docker exec %q psql -X -qAt -v ON_ERROR_STOP=1 -U %q -d %q -c %q' "$PRIMARY_PG" "$DB_USER" "$DB_NAME" "$1"; }
primary_sql() { on_primary "$(psql_cmd "$1")"; }
local_sql() { docker exec "$PG_CONTAINER" psql -X -qAt -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" -c "$1"; }

local_pg_running() {
  [[ $(docker inspect -f '{{.State.Running}}' "$PG_CONTAINER" 2>/dev/null || true) == true ]]
}

wait_local_pg() {
  local _
  for _ in $(seq 1 90); do
    if docker exec "$PG_CONTAINER" pg_isready -q -U "$DB_USER" -d "$DB_NAME" 2>/dev/null; then return 0; fi
    sleep 2
  done
  die "local postgres ($PG_CONTAINER) did not become ready"
}

# ------------------------------------------------------------------ commands

archive_settings_sql() {
  # cp to a temporary name, then rename: the standby never sees a partial
  # segment. `test ! -f` refuses to overwrite a segment already archived.
  local cmd="test ! -f $ARCHIVE_DIR/%f && cp %p $ARCHIVE_DIR/%f.partial && mv $ARCHIVE_DIR/%f.partial $ARCHIVE_DIR/%f"
  printf '%s\n' "ALTER SYSTEM SET archive_mode = 'on'" "ALTER SYSTEM SET archive_timeout = '60s'" "ALTER SYSTEM SET archive_command = '$cmd'"
}

# ALTER SYSTEM cannot run inside a transaction block: one psql call each.
primary_alter_system() {
  local stmt
  while IFS= read -r stmt; do
    [[ -n $stmt ]] || continue
    on_primary_mut "$(psql_cmd "$stmt")"
  done
}

cmd_primary_enable() {
  need_primary
  info "creating the WAL archive directory on $PRIMARY"
  on_primary_mut "docker exec -u postgres $(printf %q "$PRIMARY_PG") mkdir -p $ARCHIVE_DIR"
  info 'configuring archive_mode, archive_command and archive_timeout'
  archive_settings_sql | primary_alter_system
  local mode
  mode=$(primary_sql 'show archive_mode' || true)
  if [[ $mode == on ]]; then
    info 'archiving is already active'
    return 0
  fi
  if ((RESTART_POSTGRES)); then
    info "restarting postgres on $PRIMARY (plane requests fail for a few seconds)"
    on_primary_mut "docker restart $(printf %q "$PRIMARY_PG") >/dev/null"
    ((DRY_RUN)) || sleep 3
  else
    info "archive_mode takes effect after a postgres restart; on $PRIMARY run: docker restart $PRIMARY_PG"
    info 'or rerun with --restart-postgres'
  fi
}

cmd_primary_disable() {
  need_primary
  printf '%s\n' 'ALTER SYSTEM RESET archive_mode' 'ALTER SYSTEM RESET archive_command' 'ALTER SYSTEM RESET archive_timeout' | primary_alter_system
  if ((RESTART_POSTGRES)); then
    on_primary_mut "docker restart $(printf %q "$PRIMARY_PG") >/dev/null"
  else
    info "takes effect after: docker restart $PRIMARY_PG (on $PRIMARY)"
  fi
  on_primary_mut "docker exec -u postgres $(printf %q "$PRIMARY_PG") rm -rf $ARCHIVE_DIR"
}

cmd_standby_init() {
  need_primary
  [[ $(primary_sql 'select pg_is_in_recovery()') == f ]] || die "$PRIMARY is not a primary"
  [[ $(primary_sql 'show archive_mode') == on ]] || die "WAL archiving is off on $PRIMARY: run primary-enable first"
  docker volume inspect "$PG_VOLUME" >/dev/null 2>&1 ||
    die "local volume $PG_VOLUME not found: install or restore OpenFlare on this machine first"
  local image
  image=$(docker inspect -f '{{.Config.Image}}' "$PG_CONTAINER" 2>/dev/null) ||
    die "local container $PG_CONTAINER not found: install or restore OpenFlare on this machine first"

  info "stopping the local $PROJECT stack"
  local ids
  ids=$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT")
  if [[ -n $ids ]]; then
    # shellcheck disable=SC2086
    local_mut docker stop $ids >/dev/null
  fi

  info "copying a base backup of $PRIMARY into $PG_VOLUME (this replaces the local database)"
  # -X fetch puts the WAL needed for consistency inside the tar stream.
  local backup
  backup="docker exec $(printf %q "$PRIMARY_PG") pg_basebackup -U $DB_USER -D - -Ft -X fetch --checkpoint=fast"
  if ((DRY_RUN)); then
    printf '[dry-run] on %s: %s | local: docker run --rm -i --network none -v %s:%s %s (wipe and untar)\n' "$PRIMARY" "$backup" "$PG_VOLUME" "$PGDATA_DIR" "$image"
  else
    on_primary "$backup" | docker run --rm -i --network none --entrypoint sh -v "$PG_VOLUME:$PGDATA_DIR" "$image" -c "
      set -e
      find $PGDATA_DIR -mindepth 1 -delete
      tar -x -C $PGDATA_DIR
      rm -rf $ARCHIVE_DIR $PGDATA_DIR/standby.signal
      mkdir -p $INCOMING_DIR/.partial
      touch $PGDATA_DIR/standby.signal
      cat >>$PGDATA_DIR/postgresql.auto.conf <<'CONF'
restore_command = 'cp $INCOMING_DIR/%f %p'
archive_cleanup_command = 'pg_archivecleanup $INCOMING_DIR %r'
CONF
      chown -R postgres:postgres $PGDATA_DIR
      chmod 700 $PGDATA_DIR
    " || die 'base backup failed'
  fi

  info "starting the local postgres in standby mode"
  local_mut docker start "$PG_CONTAINER" >/dev/null
  if ((DRY_RUN)); then return 0; fi
  wait_local_pg
  [[ $(local_sql 'select pg_is_in_recovery()') == t ]] || die 'local postgres did not start in recovery'
  info "standby ready. Schedule: $0 sync --primary $PRIMARY --blobs (every minute)"
}

# Move new WAL segments from the primary's archive into the local incoming
# directory, then delete them on the primary.
ship_wal() {
  local_pg_running || die "local postgres ($PG_CONTAINER) is not running"
  local names
  names=$(on_primary "docker exec $(printf %q "$PRIMARY_PG") sh -c 'cd $ARCHIVE_DIR && ls -1 | grep -v \"\\.partial\$\" | sort'") ||
    die "cannot list the WAL archive on $PRIMARY"
  if [[ -z $names ]]; then
    info 'no new WAL segments'
    return 0
  fi
  local count
  count=$(printf '%s\n' "$names" | wc -l | tr -d ' ')
  # Names are WAL file names ([0-9A-F]{24}, .history, .backup); refuse
  # anything else before it reaches a shell.
  if grep -Eqv '^[0-9A-Fa-f]{8,24}(\.[A-Za-z0-9.]+)?$' <<<"$names"; then
    die "unexpected file in the primary's WAL archive"
  fi
  local list
  list=$(printf '%s\n' "$names" | tr '\n' ' ')
  if ((DRY_RUN)); then
    printf '[dry-run] ship %s WAL segment(s) from %s and delete them there\n' "$count" "$PRIMARY"
    return 0
  fi
  on_primary "docker exec $(printf %q "$PRIMARY_PG") tar -C $ARCHIVE_DIR -cf - $list" |
    docker exec -i -u postgres "$PG_CONTAINER" sh -c "
      set -e
      mkdir -p $INCOMING_DIR/.partial
      tar -x --no-same-owner -C $INCOMING_DIR/.partial -- $list
      for f in $list; do mv $INCOMING_DIR/.partial/\$f $INCOMING_DIR/\$f; done
    " || die 'WAL transfer failed; nothing deleted on the primary'
  on_primary "docker exec -u postgres $(printf %q "$PRIMARY_PG") sh -c 'cd $ARCHIVE_DIR && rm -f $list'" ||
    die 'segments were stored locally but not deleted on the primary; the next sync retries'
  info "shipped $count WAL segment(s)"
}

# Copy bundle and asset objects the standby does not have yet. Both stores
# are content-addressed and write-once, so a missing file is the only
# difference that matters; deletions follow when the standby's own
# retention runs after a promote.
ship_blobs() {
  local image volume remote_volume store
  image=$(docker inspect -f '{{.Config.Image}}' "$PG_CONTAINER")
  for store in plane-bundles plane-assets; do
    volume="${PROJECT}_${store}"
    remote_volume="${PRIMARY_PROJECT}_${store}"
    docker volume inspect "$volume" >/dev/null 2>&1 || {
      info "skipping $store: local volume $volume not found"
      continue
    }
    local remote_list local_list missing
    remote_list=$(on_primary "docker run --rm --network none -v $(printf %q "$remote_volume"):/v:ro --entrypoint sh $(printf %q "$image") -c 'cd /v && find . -type f ! -name \"*.tmp\" | sort'") ||
      die "cannot list $store on $PRIMARY"
    local_list=$(docker run --rm --network none -v "$volume:/v:ro" --entrypoint sh "$image" -c 'cd /v && find . -type f | sort')
    missing=$(comm -23 <(printf '%s\n' "$remote_list") <(printf '%s\n' "$local_list") | grep -v '^$' || true)
    if [[ -z $missing ]]; then
      info "$store: up to date"
      continue
    fi
    if grep -Eqv '^\./[A-Za-z0-9._/-]+$' <<<"$missing"; then
      die "unexpected path in $store on $PRIMARY"
    fi
    local count
    count=$(printf '%s\n' "$missing" | wc -l | tr -d ' ')
    if ((DRY_RUN)); then
      printf '[dry-run] copy %s object(s) of %s from %s\n' "$count" "$store" "$PRIMARY"
      continue
    fi
    local owner
    owner=$(docker run --rm --network none -v "$volume:/v" --entrypoint stat "$image" -c '%u:%g' /v)
    printf '%s\n' "$missing" |
      on_primary "docker run --rm -i --network none -v $(printf %q "$remote_volume"):/v:ro --entrypoint tar $(printf %q "$image") -C /v -cf - -T -" |
      docker run --rm -i --network none -v "$volume:/v" --entrypoint sh "$image" -c "tar -x -C /v && chown -R $owner /v" ||
      die "copying $store failed"
    info "$store: copied $count object(s)"
  done
}

cmd_sync() {
  need_primary
  [[ $(local_sql 'select pg_is_in_recovery()') == t ]] ||
    die 'local postgres is not a standby (already promoted?); refusing to sync'
  ship_wal
  if ((BLOBS)); then ship_blobs; fi
}

cmd_status() {
  if local_pg_running; then
    local rec
    rec=$(local_sql 'select pg_is_in_recovery()')
    if [[ $rec == t ]]; then
      printf 'local:   standby\n'
      printf '  replayed lsn:        %s\n' "$(local_sql 'select coalesce(pg_last_wal_replay_lsn()::text, $$-$$)')"
      printf '  last replayed write: %s\n' "$(local_sql 'select coalesce(pg_last_xact_replay_timestamp()::text, $$-$$)')"
      printf '  replay delay:        %s\n' "$(local_sql 'select coalesce(extract(epoch from now() - pg_last_xact_replay_timestamp())::int::text || $$ s$$, $$-$$)')"
      printf '  segments kept:       %s\n' "$(docker exec "$PG_CONTAINER" sh -c "ls -1 $INCOMING_DIR | wc -l" | tr -d ' ')"
    else
      printf 'local:   primary (not in recovery)\n'
    fi
  else
    printf 'local:   postgres not running (%s)\n' "$PG_CONTAINER"
  fi
  [[ -n $PRIMARY ]] || return 0
  need_primary
  local prec
  if ! prec=$(primary_sql 'select pg_is_in_recovery()' 2>/dev/null); then
    printf 'primary: unreachable (%s)\n' "$PRIMARY"
    return 0
  fi
  printf 'primary: %s (%s)\n' "$([[ $prec == f ]] && echo primary || echo standby)" "$PRIMARY"
  printf '  archive_mode:        %s\n' "$(primary_sql 'show archive_mode')"
  printf '  last archived:       %s\n' "$(primary_sql 'select coalesce(last_archived_wal || $$ at $$ || last_archived_time, $$-$$) from pg_stat_archiver')"
  printf '  archive failures:    %s\n' "$(primary_sql 'select failed_count || coalesce($$ (last $$ || last_failed_time || $$)$$, $$$$) from pg_stat_archiver')"
  printf '  unshipped segments:  %s\n' "$(on_primary "docker exec $(printf %q "$PRIMARY_PG") sh -c 'ls -1 $ARCHIVE_DIR 2>/dev/null | wc -l'" | tr -d ' ')"
}

# Close the primary's current WAL segment so the writes since the last
# archive_timeout reach the archive, and wait until it is archived. Fails
# when the primary database is unreachable.
flush_primary_wal() {
  local target archived _
  target=$(primary_sql 'select pg_walfile_name(pg_switch_wal())' 2>/dev/null) || return 1
  [[ $target =~ ^[0-9A-F]{24}$ ]] || return 1
  info "waiting for $PRIMARY to archive $target"
  for _ in $(seq 1 30); do
    archived=$(primary_sql 'select coalesce(last_archived_wal, $$$$) from pg_stat_archiver' 2>/dev/null) || return 1
    # Same timeline: WAL file names sort in write order.
    if [[ ${archived:0:24} == "$target" || ${archived:0:24} > "$target" ]]; then return 0; fi
    sleep 1
  done
  info "$target was not archived within 30 s (check archive failures with: $0 status --primary $PRIMARY)"
  return 0
}

cmd_promote() {
  ((CONFIRM_FENCED)) || die 'promote needs --confirm-primary-fenced: stop the old primary plane (or the machine) first, so only one plane writes'
  local_pg_running || die "local postgres ($PG_CONTAINER) is not running"
  [[ $(local_sql 'select pg_is_in_recovery()') == t ]] || die 'local postgres is already a primary'

  if [[ -n $PRIMARY ]]; then
    need_primary
    if ((DRY_RUN)); then
      printf '[dry-run] on %s: close the current WAL segment, wait for it to be archived, ship it\n' "$PRIMARY"
    elif (flush_primary_wal); then
      info "shipping the last WAL segments from $PRIMARY"
      (ship_wal) || info "could not ship from $PRIMARY; promoting with the segments already here"
    else
      info "the database on $PRIMARY is unreachable; promoting with the segments already here (writes after the last sync are lost)"
    fi
  fi

  info 'waiting for queued segments to replay'
  local _ before after
  before=$(local_sql 'select pg_last_wal_replay_lsn()')
  for _ in $(seq 1 30); do
    sleep 2
    after=$(local_sql 'select pg_last_wal_replay_lsn()')
    [[ $after == "$before" ]] && break
    before=$after
  done
  info "replayed up to $after"

  if ((DRY_RUN)); then
    printf '[dry-run] local: select pg_promote(true, 60)\n'
    return 0
  fi
  [[ $(local_sql 'select pg_promote(true, 60)') == t ]] || die 'pg_promote did not finish within 60 s'
  [[ $(local_sql 'select pg_is_in_recovery()') == f ]] || die 'local postgres is still in recovery'
  # The standby settings are no longer used; drop them so a later
  # standby-init of the old primary starts from a clean configuration.
  docker exec -u postgres "$PG_CONTAINER" sh -c "
    sed -i -e '/^restore_command = /d' -e '/^archive_cleanup_command = /d' $PGDATA_DIR/postgresql.auto.conf
    rm -rf $INCOMING_DIR
    mkdir -p $ARCHIVE_DIR
  "
  info 'promoted: the local database is now the primary'
  cat >&2 <<EOF

Next steps (docs/control-plane-redundancy.md, "Fail over"):
  1. Start the stack on this machine:            ofctl start
  2. Check the plane is ready:                    curl -fsS https://<api host>/readyz
  3. Point the API, console and edge DNS names (or the floating IP) at this machine.
  4. Do not start the old primary's stack again; turn it into the new standby
     with: $0 standby-init --primary <this machine>   (run on the old primary)
  WAL archiving is now on here: until a standby syncs from this machine,
  segments collect in the data volume. Set up the new standby soon, or stop
  archiving with: $0 primary-disable --primary <this machine> --restart-postgres
EOF
}

case $COMMAND in
  primary-enable) cmd_primary_enable ;;
  primary-disable) cmd_primary_disable ;;
  standby-init) cmd_standby_init ;;
  sync) cmd_sync ;;
  status) cmd_status ;;
  promote) cmd_promote ;;
esac
