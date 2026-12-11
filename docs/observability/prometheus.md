# Prometheus metrics

The plane can expose a bounded Prometheus snapshot of the metrics it already
stores from cell reports. The endpoint is **off by default** and is not
registered at all unless `PLANE_PROMETHEUS_TOKEN` is set.

This is a snapshot exporter, not a time-series database. For each series it
returns the latest sample inside a lookback window. The console remains the
place to inspect history, per-path breakdowns and invocation details.

## Configuration

| Variable                      | Default           | Meaning                                                                                                |
| ----------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------ |
| `PLANE_PROMETHEUS_TOKEN`      | unset             | Bearer token for `GET /metrics`. At least 32 characters. Unset disables the endpoint.                  |
| `PLANE_PROMETHEUS_WINDOW_MS`  | `900000` (15 min) | Only series with a sample in this window are exported.                                                 |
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

- Every stored series is exported as `openflare_<bucket>_<metric>`.
  Buckets are `worker`, `tenant`, `cell`, `resource`, `host` and `container`.
- Counter series get a `_total` suffix when the stored metric does not already
  have one. Gauge series keep their name.
- All labels on the stored series are preserved, with label names sanitized to
  `[A-Za-z0-9_]` and values escaped for the exposition format.
- `openflare_metrics_store_series{bucket="..."}` reports how many series the
  bucket retains, before the scrape cap.
- `openflare_metrics_truncated` is `1` only when a scrape hit
  `PLANE_PROMETHEUS_MAX_SERIES`.

Examples:

```text
openflare_worker_requests_total{worker="api",cell="cell-1"} 1234
openflare_worker_inflight{worker="api",cell="cell-1"} 3
openflare_tenant_cpu_seconds_total{tenant="acme",cell="cell-1"} 42.5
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
