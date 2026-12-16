# Production cutover: scale-to-zero and alerts

This is the repository-side checklist for rolling out the cell features that
are now enabled in `deploy/k8s`. It does not apply anything to a cluster.

## 1. Build from the pinned runtime

[`OPENFLARE_CONTRACT_REV`](../OPENFLARE_CONTRACT_REV) is the source of truth for
the runtime the manifests were tested against. Read the pinned revision from
that file, then rebuild and digest-pin all four images from that exact OpenFlare
revision; the base config uses `scaleToZero.alarmWakeGraceMs`, which older
runtimes reject as an unknown key.

- `of-host`, `of-provider`, `of-cell-controller`, `of-sql`
- replace the `images:` digests in the production overlay
- `OPENFLARE_DIR=<checkout@pin> node scripts/of-k8s-check.mjs <overlay>`

## 2. Cell config already enabled

`deploy/k8s/base/config/of-host.toml` and the example overlay enable:

- `[scaleToZero] enabled = true` (10 min idle, 2 min residency)
- `alarmWakeGraceMs = 60000`

An open client WebSocket keeps its tenant resident (the ordinary in-flight
guard); Durable Objects still hibernate in-process through
`ctx.acceptWebSocket`. The experimental ingress detach/reattach knobs
(`[ingress.websocket] hibernation` / `hibernationReplayBytes`) were removed
from the runtime, and of-host rejects them as unknown keys, so a production
overlay must not set them.

Confirm the production overlay replaces every `REPLACE_ME_*` value and keeps
the content-hashed ConfigMaps. A config change must roll the pod.

## 3. External monitoring

- Install the VictoriaMetrics operator, then opt into
  `deploy/k8s/components/runtime-alerts` in the overlay. It renders the
  `VMRule` with D1, DO alarm and scale-to-zero groups.
- Point vmalert at the existing VictoriaMetrics datasource/notifier. For the
  standalone stack, use `VMALERT_DATASOURCE_URL`, `VMALERT_REMOTE_WRITE_URL`
  and `VMALERT_NOTIFIER_URL`.
- Do not ship the silent Alertmanager receiver to production. Start from
  `openflare/deploy/standalone/monitoring/alertmanager.webhook.example.yml`
  (or a Slack/PagerDuty equivalent) and keep the real endpoint and
  credentials outside both repositories.

## 4. Watch the first tenant cycle

- `of_host_hibernate_total{outcome="committed"}` — tenants actually sleep.
- `of_host_wake_total{source="alarm"}` and
  `of_host_wake_seconds{source="alarm"}` — wake path/latency.
- Alerts: `OpenflareAlarmWakeSlow`, `OpenflareDoAlarmWakeFailures`
  (see `openflare/docs/runtime-alerts.md`).

## 5. Rollback

Set `[scaleToZero] enabled = false` in the overlay and re-apply; the
content hash rolls the pod. Remove the `runtime-alerts` component if the
operator/vmalert is not ready. Existing WebSocket sessions close on the
config roll.
