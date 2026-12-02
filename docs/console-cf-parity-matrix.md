# Console × Cloudflare Workers parity matrix

This field checklist records the initial findings. For the source-verified status on the one-click-install branch, see [Workers 功能对照与验收清单](workers-parity.zh-CN.md).

Live-verification driven (colo001, 2026-12-02). Sources: CF Workers/Pages/D1 docs,
user feedback during live console testing. Status legend:
`plane+console` = both exist · `plane-only` = API exists, console missing ·
`missing` = neither exists · `partial` = exists but incomplete

## P0 — console UX correctness (bugs, fix first)

| #   | Item                                                  | Status  | Notes                       |
| --- | ----------------------------------------------------- | ------- | --------------------------- |
| 1   | Worker row dropdown must be popover (out of DOM flow) | bug     | currently shifts layout     |
| 2   | Env vars + domains as separate tabs                   | partial | currently mixed in one page |
| 3   | meta/results JSON expand modal (D1 query)             | missing | truncated, unreadable       |

## P1 — env vars / secrets depth (CF: Settings → Variables & Secrets)

| #   | Item                                                 | Status   | Notes                                                                                                                                 |
| --- | ---------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 4   | Redeploy prompt after env edit (toast + one-click)   | missing  | CF: vars effective next deploy; we need explicit redeploy UX                                                                          |
| 5   | Paste .env bulk input / copy-as-.env                 | missing  |                                                                                                                                       |
| 6   | Build-time vs runtime var separation                 | missing  | CF model: runtime on worker (secret=write-only), build in CI only. Our gitpush runner has real build step → distinction is meaningful |
| 7   | Secret write-only semantics in UI (never re-display) | partial? | verify current behavior                                                                                                               |

## P1 — D1 console depth (CF: D1 dashboard)

| #   | Item                                            | Status  | Notes                              |
| --- | ----------------------------------------------- | ------- | ---------------------------------- |
| 8   | Create table UI                                 | missing |                                    |
| 9   | Metrics: query count, rows read/written, trends | missing | needs plane-side usage aggregation |
| 10  | Storage size per database                       | missing |                                    |
| 11  | Query console (SQL scratchpad)                  | ?       | verify — d1/[db].vue may have      |

## P1 — worker settings depth (CF: Settings tab)

| #   | Item                                                              | Status   | Notes                                                                                                    |
| --- | ----------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------- |
| 12  | CPU/memory limits per worker (advanced settings)                  | missing  | platform-level: pod cgroup enforcement, not just UI                                                      |
| 13  | Compatibility date/flags editing                                  | partial? |                                                                                                          |
| 14  | Pause/resume (hibernate)                                          | missing  | user proposal; CF has no exact equiv — suspend traffic, keep config+hostname. New lifecycle state PAUSED |
| 15  | Observability: requests/errors/CPU-time percentiles, success rate | partial  | usage.vue exists; per-worker metrics depth unknown                                                       |

## P1 — gitdeploy console surface

| #   | Item                                            | Status  | Notes                       |
| --- | ----------------------------------------------- | ------- | --------------------------- |
| 16  | Bindings list in console                        | missing | plane API complete          |
| 17  | Bind/unbind operations UI                       | missing |                             |
| 18  | Deploy history per binding + commit status view | missing |                             |
| 19  | Connect-GitHub-App guided flow in console       | missing | currently manual API/script |

## P2 — domain/hostname security (platform-level)

| #   | Item                                 | Status  | Notes                                                         |
| --- | ------------------------------------ | ------- | ------------------------------------------------------------- |
| 20  | Hostname tombstones (anti-takeover)  | missing | deleteHostname is hard-delete today — confirmed takeover hole |
| 21  | Worker rename = atomic hostname swap | missing | old name tombstoned                                           |
| 22  | Team-scoped tombstone restore        | missing | original owner may reclaim                                    |

## P1 — per-resource observability (user correction 2026-12-02: EVERY resource instance needs its own stats, not just list-level)

Current metering is worker-granular only (plane_meter_batches: requests/bytes/errors per workerId).
The transport pipeline exists (`/api/internal/.../meter/batch`) — this is an extension, not a new build.

| #   | Item                                                                                 | Status  | Notes                                                           |
| --- | ------------------------------------------------------------------------------------ | ------- | --------------------------------------------------------------- |
| 9a  | meter entries carry resource dimensions (d1 db, r2 bucket, kv ns, queue, hyperdrive) | missing | upstream openflare: pod meter emission + plane schema extension |
| 9b  | per-d1-database panel: queries, rows read/written, trends, storage size              | missing | console + plane rollup                                          |
| 9c  | per-r2-bucket panel: ops by class, objects, storage size, trends                     | missing | same                                                            |
| 9d  | per-kv-namespace panel: reads/writes/deletes, storage, trends                        | missing | same                                                            |
| 9e  | per-queue / hyperdrive / do / workflows panels                                       | missing | same model                                                      |
| 9f  | size reporting path (sqlite file bytes, r2 bytes+objects)                            | missing | cell knows sizes; report via meter or resource status           |

## P2 — other resources depth

| #   | Item                                    | Status  | Notes                         |
| --- | --------------------------------------- | ------- | ----------------------------- |
| 23  | KV: metrics + bulk ops                  | partial | browser exists                |
| 24  | R2: metrics, CORS, object ops depth     | partial | browser exists                |
| 25  | Queues: message browser, DLQ management | partial |                               |
| 26  | Cron triggers management UI             | ?       | verify                        |
| 27  | Worker logs live tail in console        | ?       | log refs exist in worker page |

## P3 — CF-model upgrades

| #   | Item                                              | Status      | Notes                    |
| --- | ------------------------------------------------- | ----------- | ------------------------ |
| 28  | Preview deployments per commit (CF: preview URLs) | missing     |                          |
| 29  | Rollback UI (version list → activate)             | plane-only? | verify console           |
| 30  | Usage-based quotas surfacing per worker           | partial     | quotas exist in team API |

## Execution waves (proposal)

- Wave 1 (UX correctness + env vars): items 1-7 — pure console, no platform changes
- Wave 2 (D1 depth): items 8-11 + plane usage aggregation
- Wave 3 (gitdeploy console): items 16-19 — completes the loop user is testing
- Wave 4 (domain security): items 20-22 — plane/platform, careful migration design
- Wave 5 (worker lifecycle): items 12, 14 — platform-level, needs cell/pod work
- Wave 6 (observability + resources depth): 15, 23-27
