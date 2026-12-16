# Seeded scale and soak checks

The ordinary plane suite runs against a near-empty database. Problems that
only appear after an installation has accumulated rows for weeks — a dropped
index, a new N+1, an unbatched delete, an unbounded read — are invisible
there. The seeded suite loads a profile-sized fixture, checks the access paths
of the hot statements and runs one pass of each background job.

It is not part of per-PR CI. The nightly workflow is
`.github/workflows/scale-nightly.yml`; it can also be dispatched manually.

## Running it

```sh
# disposable database; the suite creates and drops its own schema
PLANE_SCALE_TEST=1 \
DATABASE_URL=postgresql://of:of@127.0.0.1:5432/openflare_plane_scale \
pnpm --filter openflare-plane test:scale
```

`PLANE_SCALE_PROFILE=smoke` keeps the same table mix at roughly a tenth of the
nightly volume so the suite can be developed locally in under a minute. The
default `nightly` profile seeds:

| Table                           | Shape                                        |
| ------------------------------- | -------------------------------------------- |
| cells, teams, workers, versions | 20 cells, 5k teams, 50k active workers       |
| hostnames                       | one verified custom hostname per worker      |
| logs                            | 30 days, 50 rows per cell-hour               |
| traffic minutes                 | 72 hours, 4 buckets per host-hour, 5k hosts  |
| meter batches                   | 30 days, hourly, 10 worker entries per batch |
| publications                    | 30 days, 1k revisions per cell               |
| D1/cell ops, audit events       | 50k terminal ops each, 20k old audit events  |
| webhook deliveries              | 50k recorded deliveries                      |

The fixture writes under the `scale` prefix. The suite itself uses a dedicated
`openflare_scale_fixture` schema and drops it on exit, so it can point at the
same database as other tests. The standalone loader writes to the
connection's default schema unless `PLANE_SCALE_SCHEMA` is set:

```sh
DATABASE_URL=postgresql://... pnpm --filter openflare-plane seed:scale
```

Point the loader only at a disposable database; it is not a production tool.

## What is checked

- **Plan assertions.** `EXPLAIN (FORMAT JSON)` for the cell snapshot worker
  projection, per-worker hostname lookup, cell usage batch window, team worker
  quota and the retention selections. A sequential scan where an index is
  expected fails, as does a nested loop that repeats a full scan per outer row.
- **Index inventory.** The indexes the hot paths depend on must still exist.
- **Throughput.** The full route index, a cell snapshot rebuild, a cell and
  team usage read, one TLS probe batch, one publication renewal pass and one
  unbounded retention pass each run against the fixture and must finish inside
  the profile budget. The retention pass must delete the seeded backlog.
- **Latency of background work.** TLS probes use a deterministic fake probe, so
  the check measures database and orchestration work, not the public network.
  Publication renewal renews exactly one seeded due cell.

The suite is expected to fail against a revision that still has one of the
scale defects it covers. Treat a red nightly run as a scale bug report, not as
flaky infrastructure; the failing case names the statement and table.
