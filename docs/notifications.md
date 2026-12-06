# Notifications

The plane can tell operators and teams when something needs attention:
deploys, backups, certificates, cells and quotas. Events go to **channels**:

- **webhook**: an HTTPS `POST` of a JSON body, signed with HMAC-SHA256;
- **slack**: an HTTPS `POST` to a Slack incoming-webhook URL, rendered in
  Slack Block Kit;
- **discord**: an HTTPS `POST` to a Discord webhook URL, rendered as a
  mention-safe embed;
- **gotify**: an HTTPS `POST` to a Gotify message URL, rendered with Gotify severity priorities;
- **email**: a plain-text message sent through an SMTP relay that you
  configure.

Channels belong either to a **team** or to the **installation**:

- team channels receive that team's events only;
- installation-wide (global) channels receive every team's events plus
  operator events such as backup failures and offline cells.

Manage channels in the console (**Notifications** in the side nav) or through
the management API described below.

## Events

| Type               | Scope  | Severity      | Source                                                                                                                           |
| ------------------ | ------ | ------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `deploy.succeeded` | team   | info          | Git deployment reaches `SUCCEEDED` (`completeGitDeployment`).                                                                    |
| `deploy.failed`    | team   | error         | Git deployment reaches `FAILED`: the runner reports a failure, or the lease expires after the attempt became externally visible. |
| `backup.failed`    | global | error         | The backup runner reports a job with `outcome != done` or with any failed offsite upload.                                        |
| `upgrade.failed`   | global | error         | **Not emitted yet.** See [Gaps](#gaps).                                                                                          |
| `cert.expiring`    | team   | warning       | Periodic check: a custom hostname certificate expires within `PLANE_CERT_EXPIRY_WARN_DAYS` (default 14).                         |
| `cert.failed`      | team   | error         | The TLS verification sweep moves a custom hostname to `FAILED`.                                                                  |
| `cell.offline`     | global | error         | The `cell_silent` metrics alert fires (a cell stopped reporting).                                                                |
| `cell.recovered`   | global | info          | The `cell_silent` alert resolves.                                                                                                |
| `quota.threshold`  | team   | warning/error | Periodic check: monthly `requests` or `cpuMs` usage crosses 80% (warning) or 100% (error) of the team quota.                     |

A `test` event is sent only by the "send test" endpoint. Nobody can subscribe
to it.

Each event carries a dedupe key, so re-running a check does not send it twice.
The key names the condition, for example:

- `quota:<team>:<metric>:<month>:<level>`;
- `cert.expiring:<hostname>:<notAfter>`;
- `cell.offline:<cell>:<startedAt>`;
- `deploy:<id>:<outcome>`.

### Gaps

- `upgrade.failed` has no producer. The updater runs beside the plane and
  never reports upgrade results to it. The type is already in the catalog
  (`emitted: false` in `GET /api/v1/notifications/event-types`), so you can
  subscribe now and the subscription will apply once the updater reports
  failures.
- Container (non-git) deploys and the direct `deploy-source` API do not emit
  `deploy.*`. Only git deployments go through a terminal state machine that
  the plane owns.

## Payload

This JSON object is the generic webhook body and the content of the email.
Slack, Discord and Gotify channels render the same redacted fields into their own
message formats instead.

```json
{
  "id": "evt_5f0c…",
  "type": "deploy.failed",
  "severity": "error",
  "createdAt": "2026-12-06T04:30:58.905Z",
  "teamId": "acme",
  "title": "Deploy failed: api on cell-1",
  "summary": "Build step exited with code 1",
  "data": { "deploymentId": "…", "worker": "api", "errorCode": "BUILD_FAILED" }
}
```

Before an event is stored in the outbox, it passes through secret redaction
(`apps/plane/src/redaction.ts`, the same module that backs the audit log's
`sanitizeDetails`):

- **`title` and `summary`** are capped at 200 and 1000 characters.
- **`data`** is bounded in depth and size.
- **Credential patterns are replaced with `[redacted]`:** tokens such as
  `ofk_`/`ofm_`/`ofw_`, bearer tokens, URL userinfo, `password=`-style pairs
  and private keys.
- **Credentials the emitter knows about are scrubbed in every encoding**, raw
  or URL-encoded. One example is the access keys of a backup destination.

## Webhook delivery

Generic webhook requests are `POST`s with `content-type: application/json` and these
headers:

| Header                  | Value                                                    |
| ----------------------- | -------------------------------------------------------- |
| `x-openflare-event`     | event type                                               |
| `x-openflare-delivery`  | delivery id (stable across retries of the same delivery) |
| `x-openflare-timestamp` | Unix seconds when this attempt was signed                |
| `x-openflare-signature` | `v1=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>` |

The signing secret (`whsec_…`) is generated by the plane and returned **once**,
in the response to create or `rotate-secret`. It is stored sealed (`enc:v1:`,
`PLANE_SECRETS_KEY`), and so is the webhook URL, which may contain a token in
its path. List and read responses show only a masked URL.

### Verifying a signature (Node)

```js
import { createHmac, timingSafeEqual } from 'node:crypto'

export function verify(secret, rawBody, headers, toleranceS = 300) {
  const ts = Number(headers['x-openflare-timestamp'])
  if (!Number.isInteger(ts) || Math.abs(Date.now() / 1000 - ts) > toleranceS) return false
  const expected = Buffer.from(
    'v1=' + createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex')
  )
  return String(headers['x-openflare-signature'] ?? '')
    .split(',')
    .some((part) => {
      const got = Buffer.from(part.trim())
      return got.length === expected.length && timingSafeEqual(got, expected)
    })
}
```

To verify a signature:

- compute the HMAC over the **raw** request bytes, not over re-serialized JSON;
- reject timestamps outside your tolerance window, which blocks replays;
- dedupe on `x-openflare-delivery`, because delivery is at-least-once.

### Outbound network policy

A webhook, Slack, Discord or Gotify URL is chosen by a tenant or an operator. The plane
therefore treats every webhook request as untrusted egress, through the plane's single SSRF
guard `apps/plane/src/outboundUrl.ts`. MCP client metadata fetches use the
same `public` policy; self-hosted GitLab/Gitea base URLs use its
`private-network` policy, which additionally admits RFC 1918, CGNAT and ULA
addresses but keeps loopback, link-local and cloud metadata blocked:

- **Allowed URLs:** `https://` only. `http://` is accepted only when
  `PLANE_NOTIFICATIONS_ALLOW_HTTP=1`, for development. URLs are rejected if
  they carry credentials or a fragment, are longer than 2048 characters, or
  use a host such as `localhost` or `*.internal`.
- **Address checks:**
  - every address that DNS returns must be globally routable;
  - loopback, RFC 1918, CGNAT, link-local and cloud metadata
    (`169.254.169.254`, `fd00:ec2::254`) are refused, along with ULA,
    multicast, documentation and benchmark ranges, and IPv4-mapped IPv6;
    IPv6 must be global unicast (`2000::/3`);
  - the connection is pinned to the addresses that were checked, which
    defeats DNS rebinding;
  - IP literals are checked directly.
- **Checked twice:** when a channel is created or updated, and again on every
  delivery.
- **Redirects are not followed.** A 3xx response is a permanent failure.
- **Limits:** a 10 s timeout, a request body of at most 64 KiB, and at most
  64 KiB of the response read.

## Slack delivery

Slack channels use a Slack incoming-webhook URL. That URL is the credential:
store it as a channel secret, do not put it in logs or tickets. The plane
seals it with `PLANE_SECRETS_KEY` and masks list/read responses more strictly
than generic webhook URLs because Slack places the secret in the URL path
(for example `https://hooks.slack.com/…`).

Slack deliveries are not OpenFlare-HMAC-signed; Slack incoming webhooks do not
use that authentication model. The requests still carry
`x-openflare-event` and `x-openflare-delivery`, use the same egress policy,
retry lifecycle and delivery log as generic webhooks, and never follow
redirects. `rotate-secret` applies only to generic webhook channels. To rotate
a Slack webhook, create the replacement URL in Slack and `PATCH` the channel
with it.

The message body is Slack Block Kit JSON. User-controlled event text is put in
`plain_text` blocks so it cannot become Slack markup such as `<!channel>` or a
manually labeled link; the fallback `text` is Slack-escaped. Details are included as bounded,
already-redacted JSON:

```json
{
  "text": "OpenFlare deploy.failed: Deploy failed: api — Build step exited with code 1",
  "blocks": [
    { "type": "header", "text": { "type": "plain_text", "text": "OpenFlare: Deploy failed: api" } },
    {
      "type": "section",
      "text": { "type": "plain_text", "text": "Build step exited with code 1" }
    },
    {
      "type": "section",
      "text": { "type": "plain_text", "text": "Details:\n{\n  \"deploymentId\": \"…\"\n}" }
    },
    {
      "type": "context",
      "elements": [
        { "type": "plain_text", "text": "deploy.failed · severity: error · team: acme · …" }
      ]
    }
  ]
}
```

## Discord delivery

Discord channels use a Discord webhook URL. Like a Slack incoming-webhook URL,
that URL is the credential: the plane seals it with `PLANE_SECRETS_KEY`, masks
the entire path in list/read responses, never returns it in audit details, and
rotates it by `PATCH`ing a replacement URL rather than by OpenFlare HMAC secret
rotation.

Discord deliveries are not OpenFlare-HMAC-signed. The plane adds Discord's
`wait=true` query parameter when delivering, so a 2xx is confirmation that the
message was accepted after being saved rather than only accepted for later
processing; any `thread_id` or other existing query parameters are preserved.
They keep `x-openflare-event` and `x-openflare-delivery`, use the same egress policy,
retry lifecycle and delivery log as generic webhooks, and never follow
redirects.

The body is Discord webhook JSON: a bounded fallback `content`, one color-coded
embed, and `allowed_mentions: { "parse": [] }`. The empty parse list is the
security boundary — tenant-controlled event text cannot turn a delivery into an
`@everyone`, user or role mention. Markdown control characters are escaped so
notification text cannot become a disguised link or formatted block. Details are
included as bounded, already-redacted JSON in the embed description:

```json
{
  "content": "OpenFlare deploy.failed: Deploy failed: api — Build step exited with code 1",
  "username": "OpenFlare",
  "allowed_mentions": { "parse": [] },
  "embeds": [
    {
      "title": "OpenFlare: Deploy failed: api",
      "description": "Build step exited with code 1\n\nDetails:\n{\n  \"deploymentId\": \"…\"\n}",
      "color": 14427686,
      "timestamp": "2026-12-06T04:30:58.905Z",
      "footer": { "text": "deploy.failed · severity: error · team: acme · …" }
    }
  ]
}
```

## Gotify delivery

Gotify channels use a Gotify message URL, normally `/message?token=…`. The token
makes the URL a credential, so it is sealed, whole-path/query masked and rotated by
`PATCH`ing a replacement URL. Gotify deliveries are not OpenFlare-HMAC-signed; they
use the same egress, retry and delivery-log lifecycle. The body is Gotify JSON:
bounded plain `title`/`message` plus severity priority (`info` 2, `warning` 5,
`error` 8). Details are included as bounded, already-redacted JSON in the plain
message.

## Email

Email channels need SMTP. Without `PLANE_SMTP_HOST`, the API refuses to
create or test an email channel with `400` / `OF_SMTP_NOT_CONFIGURED`.

| Variable                                           | Default                 | Meaning                                |
| -------------------------------------------------- | ----------------------- | -------------------------------------- |
| `PLANE_SMTP_HOST`                                  | unset (email off)       | SMTP relay host                        |
| `PLANE_SMTP_PORT`                                  | 587, or 465 when secure | port                                   |
| `PLANE_SMTP_SECURE`                                | `0`                     | implicit TLS (SMTPS)                   |
| `PLANE_SMTP_REQUIRE_TLS`                           | `1`                     | require STARTTLS when not implicit TLS |
| `PLANE_SMTP_FROM`                                  | required with host      | `From:` address                        |
| `PLANE_SMTP_USER` / `PLANE_SMTP_PASS` (`_FILE` ok) | unset                   | SMTP auth (`PASS` requires `USER`)     |

Each email channel takes 1–10 recipients. The SMTP relay is operator
configuration, so the webhook egress policy above does not apply to it.

## Delivery, retries and terminal states

Emitters write outbox rows (`plane_notification_deliveries`), one per
subscribed and enabled channel, in the same transaction as the state change
when they can (deploys). A notification failure never fails the deploy,
backup or sweep that produced it.

A delivery loop in the plane claims due rows with `FOR UPDATE SKIP LOCKED` and
a send lease, so several plane replicas can run it safely. The B5 job sweeper
(`PLANE_JOB_SWEEP_MS`) also resolves stuck rows on plane startup and on every
tick (expired send leases, rows past the 24 h deadline, retention pruning), so
nothing stays `sending` even when the delivery loop is disabled. A backup job
the sweeper reaps also emits `backup.failed` (deduplicated with the runner's
own failure report).

Channel create, update, secret rotation and delete are recorded in the
platform audit log (`notification.channel.*`) with the channel kind, name and
events, never the URL, recipients or signing secret.

| Status      | Meaning                                                                                                   |
| ----------- | --------------------------------------------------------------------------------------------------------- |
| `pending`   | waiting for its next attempt                                                                              |
| `sending`   | claimed, under a 2-minute lease; an expired lease returns to `pending` (or `failed` once out of attempts) |
| `delivered` | terminal: receiver answered 2xx, or SMTP accepted                                                         |
| `failed`    | terminal: permanent error, 8 attempts used, older than 24 h, or the channel was disabled or deleted       |

Errors fall into two groups:

- **Retryable:** network errors, timeouts, `5xx`, `408` and `429`.
- **Permanent, failing at once:** `3xx`, other `4xx`, policy blocks and SMTP
  `5xx`.

The backoff is `30 s · 2^(attempt-1)`, capped at 1 h. Terminal rows are
removed after 45 days.

| Variable                          | Default  | Meaning                                                     |
| --------------------------------- | -------- | ----------------------------------------------------------- |
| `PLANE_NOTIFICATIONS_INTERVAL_MS` | `10000`  | delivery loop period; `0` disables delivery in this replica |
| `PLANE_NOTIFICATIONS_CHECK_MS`    | `900000` | certificate-expiry and quota check period; `0` disables     |
| `PLANE_CERT_EXPIRY_WARN_DAYS`     | `14`     | `cert.expiring` window (1–90)                               |
| `PLANE_NOTIFICATIONS_ALLOW_HTTP`  | unset    | `1` allows `http://` webhook URLs (development only)        |

## Management API

The same routes exist for the global scope (`/api/v1/notifications/channels`)
and for team scope (`/api/v1/teams/{teamId}/notifications/channels`).

| Method | Path                                | Purpose                                                           |
| ------ | ----------------------------------- | ----------------------------------------------------------------- |
| GET    | `/api/v1/notifications/event-types` | event catalog plus `smtpConfigured`                               |
| GET    | `<scope>`                           | list channels (masked URL, events, last delivery)                 |
| POST   | `<scope>`                           | create a channel; generic webhook responses include `secret` once |
| GET    | `<scope>/{channelId}`               | read one channel                                                  |
| PATCH  | `<scope>/{channelId}`               | `{name?, enabled?, url?, recipients?, events?}`                   |
| DELETE | `<scope>/{channelId}`               | delete the channel and its deliveries                             |
| POST   | `<scope>/{channelId}/rotate-secret` | new generic-webhook signing secret, returned once                 |
| POST   | `<scope>/{channelId}/test`          | synchronous `test` delivery (5 per minute per channel)            |
| GET    | `<scope>/{channelId}/deliveries`    | last 50 deliveries for this channel                               |

These are the create bodies:

```json
{ "kind": "webhook", "name": "ops", "url": "https://hooks.example.com/x", "events": ["deploy.failed"] }
{ "kind": "slack", "name": "slack-ops", "url": "https://hooks.slack.com/services/T…/B…/…", "events": ["deploy.failed"] }
{ "kind": "discord", "name": "discord-ops", "url": "https://discord.com/api/webhooks/…/…", "events": ["deploy.failed"] }
{ "kind": "gotify", "name": "gotify-ops", "url": "https://gotify.example/message?token=…", "events": ["deploy.failed"] }
{ "kind": "email", "name": "oncall", "recipients": ["oncall@example.com"], "events": ["backup.failed"] }
```

Create and update reject an event type that is unknown or out of scope.
Global-only events such as `backup.failed` are rejected on team channels.
Each scope holds at most 20 channels.

### Authorization

- **Master token:** everything.
- **API keys:** the `notifications` resource. `notifications:read` covers GET
  and `notifications:write` covers the rest, for both global and team
  channels. Keys are installation-wide operator credentials (see
  [authorization inventory](security/authorization-inventory.md)).
- **Team members:**
  - any grant on the team reads its channels and the event catalog;
  - `deployer` creates, updates, deletes, rotates and tests them;
  - global channels are never visible to members.
- **Worker tokens:** no access.

Negative cases are pinned in `apps/plane/src/authz.e2e.test.ts`.
