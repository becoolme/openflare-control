# Prometheus metrics

The plane can expose a bounded Prometheus snapshot of the metrics it already
stores from cell reports. The endpoint is **off by default** and is not
registered at all unless `PLANE_PROMETHEUS_TOKEN` is set.

This is a snapshot exporter, not a time-series database. Every value is
computed over a lookback window: the latest sample for a gauge, the windowed
sum for a counter. The console remains the
place to inspect history, per-path breakdowns and invocation details.

## Configuration

| Variable                      | Default           | Meaning                                                                                                |
| ----------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------ |
| `PLANE_PROMETHEUS_TOKEN`      | unset             | Bearer token for `GET /metrics`. At least 32 characters. Unset disables the endpoint.                  |
| `PLANE_PROMETHEUS_WINDOW_MS`  | `900000` (15 min) | Lookback for every value; only series with a sample in this window are exported.                       |
| `PLANE_PROMETHEUS_MAX_SERIES` | `5000`            | Hard sample cap per scrape. The response sets `openflare_metrics_truncated 1` when the cap is reached. |

Use a file-backed secret (`PLANE_PROMETHEUS_TOKEN_FILE`) where the deployment
supports it, and scrape the plane over loopback or a private network. The
token is a second gate; it does not make a public metrics endpoint safe, because
labels can contain tenant, worker and host identifiers.

## Scrape

```yaml
scrape_configs:
  - job_name: openflare-plane
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/openflare-token
    static_configs:
      - targets: ['openflare-plane:8787']
```

Manual check:

```sh
curl -fsS -H "Authorization: Bearer $PLANE_PROMETHEUS_TOKEN" \
  http://127.0.0.1:8787/metrics
```

The endpoint answers `401 OF_METRICS_UNAUTHORIZED` for a missing or wrong
token. Without `PLANE_PROMETHEUS_TOKEN` it is not registered and returns the
normal 404.

## Naming and semantics

- Gauge series are exported as `openflare_<bucket>_<metric>` with their latest
  sample in the window. Buckets are `worker`, `tenant`, `cell`, `resource`,
  `host` and `container`.
- The plane stores counters as per-interval deltas, not monotonic totals, so
  they are **not** exported as Prometheus counters (`rate()` would see a reset
  on almost every scrape). Each counter series is exported as the gauge
  `openflare_<bucket>_<metric>_window_sum`: the sum of its deltas over
  `PLANE_PROMETHEUS_WINDOW_MS`. Divide by the window length for a rate, and
  compare it against the window rather than applying `rate()`/`increase()`.
- Every metric family appears once, as one contiguous group. Stored metric
  names that sanitize to the same exported name share one family; when two
  label sets also collide after sanitizing, the first sample is kept.
- All labels on the stored series are preserved, with label names sanitized to
  `[A-Za-z0-9_]` and values escaped for the exposition format.
- `openflare_metrics_store_series{bucket="..."}` reports how many series the
  bucket retains, before the scrape cap.
- `openflare_ingest_writer_state{writer="...",state="..."}` reports the current
  embedded ingest writer state as `1` and every other state as `0`. The
  `openflare_ingest_writer_pending`, `openflare_ingest_writer_active`,
  `openflare_ingest_writer_max_pending`, `openflare_ingest_writer_crashes` and
  `openflare_ingest_writer_rejected_overflow` gauges expose queue depth,
  the bounded queue size and process-local writer failure counters; those
  counters reset when the plane process restarts.
- `openflare_ingest_reader_state{reader="...",state="..."}` and the matching
  `openflare_ingest_reader_pending`, `openflare_ingest_reader_active`,
  `openflare_ingest_reader_max_pending`, `openflare_ingest_reader_crashes` and
  `openflare_ingest_reader_rejected_overflow` gauges report the log
  reader/delete worker separately from the ingest writer series.
- `openflare_metrics_truncated` is `1` only when a scrape hit
  `PLANE_PROMETHEUS_MAX_SERIES`.

Examples:

```text
openflare_worker_requests_window_sum{worker="api",cell="cell-1"} 1234
openflare_worker_inflight{worker="api",cell="cell-1"} 3
openflare_tenant_cpu_seconds_window_sum{tenant="acme",cell="cell-1"} 42.5
openflare_metrics_store_series{bucket="worker"} 87
```

## What is not included

- Metrics a cell keeps in memory but does not ship in its report are not in
  the plane store, so they are not exported here.
- The build-runner cache endpoint is separate and remains loopback-only
  (`docs/build-cache.md`).
- Per-hostname traffic analytics are a separate store used by the console.

## Operational notes

- A scrape reads the local SQLite metrics store. Keep the scrape interval at
  or above the metrics maintenance interval (`PLANE_METRICS_MAINTAIN_MS`) to
  avoid reading a bucket while it is being rolled.
- Reducing `PLANE_METRICS_<BUCKET>_*` retention also reduces what a scrape can
  see; the exporter never resurrects expired samples.
- Alerts evaluated by the plane are independent of this endpoint. Use the
  exported metrics to alert in your own Prometheus rules when you prefer that
  path.
