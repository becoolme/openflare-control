# Control-plane redundancy (warm standby)

A single management node hosts the control plane: the plane API, the console,
the postgres control-plane database and the bundle/asset stores. If that
machine is lost, cells keep serving their last signed snapshot (see
[Snapshot lifetime](operations.md#snapshot-lifetime)), but nothing can be
deployed, changed or renewed until the control plane is back.

This page sets up a **warm standby**: a second machine that holds a continuously
updated copy of the control-plane database and the bundle/asset stores, and can
take over with one command. It needs no extra network exposure: the standby
reaches the primary over SSH only, and the database port stays on the internal
compose network.

The Chinese version of this page is
[control-plane-redundancy.zh-CN.md](control-plane-redundancy.zh-CN.md).

## What it covers

| State                                                       | How it reaches the standby                             | Loss on fail over                                                                                                                           |
| ----------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| postgres control-plane database                             | WAL segments shipped by `sync` every minute            | none if the old primary's postgres is still up; otherwise up to about two minutes of writes (`archive_timeout` 60 s plus the sync interval) |
| worker bundles and static assets                            | `sync --blobs` copies objects the standby lacks        | uploads after the last sync; republish those workers                                                                                        |
| installer state (env, secrets, configs)                     | restored once from a backup, re-copied after rotations | none, if kept current                                                                                                                       |
| ACME certificates (`traefik-acme`)                          | not copied                                             | Traefik issues new certificates after the switch                                                                                            |
| built-in `local` cell data (KV, D1, R2, queues, containers) | not copied                                             | the standby's `local` cell starts empty                                                                                                     |

Tenant workloads that need to survive the loss of the management node belong
on separate [cell nodes](cells.md), not on the management node's built-in
`local` cell. A cell node keeps its own data and only needs the plane back,
under the same API address, before its snapshot expires.

Only one plane runs at a time. Running two planes against two databases
would split the state. Bundles and static assets can live in a shared bucket
([object store](operations.md#bundle-and-asset-object-store)); with
`PLANE_OBJECT_STORE=s3` on both machines, `sync --blobs` has nothing to copy
for them. Other plane files are still local, so two planes against one
database are not supported yet.

## Requirements

- Two machines, **A** (primary) and **B** (standby), each with Docker.
- On B: SSH access to A, as a user that can run `docker` on A
  (`ssh A docker ps` works without a password prompt; use an SSH key and
  `--ssh-option "-i /path/to/key"` if it is not the default).
- The API, console and edge host names are DNS names (or a floating IP) you
  can point at B during a fail over. Keep their TTL short (60–300 s).
- The same OpenFlare version on both machines.

All commands below run on **B** unless they say otherwise. The script is
`scripts/control-plane-standby.sh` in the installed release directory
(`/opt/openflare` by default). Every subcommand accepts `--dry-run`.

## Set up the standby

1. **Give B the primary's installer state.** Take a backup of A from the
   console or API and restore it on B with
   [`scripts/restore.sh`](operations.md#disaster-recovery). B now has the same
   env file, secrets, signing key and `PLANE_SECRETS_KEY` as A. The restore
   starts B's stack; that is fine, the next steps replace its database.

2. **Turn on WAL archiving on A.** This changes three postgres settings and
   restarts postgres on A once (plane requests fail for a few seconds):

   ```bash
   sudo scripts/control-plane-standby.sh primary-enable --primary admin@a.example.net --restart-postgres
   ```

   Without `--restart-postgres` the script prints the restart command and you
   choose the moment yourself.

3. **Initialize the standby.** This stops B's stack, replaces B's database
   with a base backup of A and starts only B's postgres, in standby mode:

   ```bash
   sudo scripts/control-plane-standby.sh standby-init --primary admin@a.example.net
   ```

   Do not run `ofctl start` (or `ofctl upgrade`) on B while it is a standby.
   Only its postgres runs.

4. **Schedule the sync** every minute, for example in root's crontab on B:

   ```cron
   * * * * * /opt/openflare/scripts/control-plane-standby.sh sync --primary admin@a.example.net --blobs >>/var/log/openflare-standby.log 2>&1
   ```

   `sync` moves new WAL segments from A to B and deletes them on A once B has
   stored them. With `--blobs` it also copies new bundle and asset objects;
   both stores are content-addressed and write-once, so only missing objects
   are copied.

5. **Check it.**

   ```bash
   sudo scripts/control-plane-standby.sh status --primary admin@a.example.net
   ```

   ```text
   local:   standby
     replayed lsn:        0/5A000000
     last replayed write: 2026-12-28 10:41:07+00
     replay delay:        38 s
     segments kept:       4
   primary: primary (admin@a.example.net)
     archive_mode:        on
     last archived:       000000010000000000000059 at 2026-12-28 10:41:12+00
     archive failures:    0
     unshipped segments:  0
   ```

   `replay delay` is the age of the last write the standby has applied. On a
   quiet installation it grows between writes, which is normal; watch
   `unshipped segments` and `archive failures` instead. A growing
   `unshipped segments` count means the sync is not running, and WAL is
   collecting in A's data volume.

**Keep the installer state current.** After you rotate a secret, the signing
key or the database password on A, copy A's config root
(`/var/lib/openflare`) to B again, or restore a fresh backup and repeat
step 3.

## Fail over

1. **Fence the old primary.** Stop A's plane so only one plane writes:
   `ofctl stop plane` on A, or power the machine off, or make sure it is down.
   If A's postgres is still running, leave it running: the next step takes
   its last writes.

2. **Promote B.**

   ```bash
   sudo scripts/control-plane-standby.sh promote --primary admin@a.example.net --confirm-primary-fenced
   ```

   With A's postgres reachable, the script closes A's current WAL segment,
   waits for it to be archived and ships it, so no committed write is lost.
   If A is unreachable, it promotes with the segments B already has. Leave
   out `--primary` when A is known to be gone.

3. **Start B and move traffic.**

   ```bash
   sudo ofctl start
   curl -fsS http://127.0.0.1:8787/readyz
   ```

   `/readyz` answers on the plane's internal port only: the all-in-one edge
   routes nothing but `/api/internal/` on the API host, so
   `https://api.example.net/readyz` returns 404. Probe it on the machine (the
   plane port is published on `127.0.0.1:8787` by default, `PLANE_BIND`), where
   it answers `{"ok":true}` once the database is writable, or from a monitor
   inside the compose network (`http://plane:8787/readyz`).

   Point the API, console and edge DNS names (or the floating IP) at B.
   Cells reconnect to the same API address and pick up a fresh snapshot; the
   plane restart also rotates the route epoch, so every cell re-renders its
   routes. Traefik requests new certificates: with DNS-01 this works at once;
   with HTTP-01 it works once the DNS names point at B.

4. **Do not start A's stack again** while B is the primary. A's database is
   now behind and would split the state.

B now archives its own WAL. Until a standby syncs from it, segments collect in
its data volume: set up the new standby soon, or stop archiving with
`primary-disable --primary <B> --restart-postgres`.

## Fail back, or rebuild the standby

Turn A into B's standby with the same commands in the other direction, run on
**A**:

```bash
sudo scripts/control-plane-standby.sh standby-init --primary admin@b.example.net
```

(`primary-enable` is already in effect on B: it inherited the settings.)
Schedule the sync on A. To move the primary back to A later, fail over again,
this time from B to A.

## Drill

Rehearse the fail over regularly on a test installation, and after every
upgrade of OpenFlare or postgres:

1. `status` shows `unshipped segments: 0` and no archive failures.
2. Make a recognizable change on A (create a worker or a secret).
3. Fence A (`ofctl stop plane`), `promote` B, `ofctl start` on B.
4. Check `/readyz` on B (as in step 3), the change from step 2 and that a
   cell node reports `APPLIED` for a new publish.
5. Rebuild A as the standby (`standby-init` on A) and confirm `status`.

Cells keep serving only until their last snapshot expires after the plane
stops: with the defaults, roughly 25–40 minutes (see
[Snapshot lifetime](operations.md#snapshot-lifetime)). Time the
drill, and raise `PLANE_SNAPSHOT_TTL_MS` if a fail over takes longer than
that window.

## Turning it off

```bash
sudo scripts/control-plane-standby.sh primary-disable --primary admin@a.example.net --restart-postgres
```

This resets the three archive settings on A, restarts its postgres and deletes
its WAL archive directory. Remove the cron entry on B; B's stack stays
stopped until you reinstall or restore it.

## Limits

- Single-instance services stay single-instance: one plane, one console,
  one updater, one set of scheduled jobs. The standby is cold for those and
  starts them on promote.
- Two planes at once (active-active) are not supported. Bundles and assets
  can use a shared [object store](operations.md#bundle-and-asset-object-store),
  but browser-run artifacts, D1 transfer artifacts and container uploads are
  still local to one plane.
- The built-in `local` cell on the management node is not replicated.
- `--primary local` runs the "remote" side on the same machine; it exists for
  drills with two compose projects (`--project`, `--primary-project`) and is
  not a redundancy setup.
