# Notifications

The plane can tell operators and teams when something needs attention:
deploys, container image builds, backups, certificates, cells and quotas.
Events go to **channels**:

- **webhook**: an HTTPS `POST` of a JSON body, signed with HMAC-SHA256;
- **slack**: an HTTPS `POST` to a Slack incoming-webhook URL, rendered in
  Slack Block Kit;
- **discord**: an HTTPS `POST` to a Discord webhook URL, rendered as a
  mention-safe embed;
- **gotify**: an HTTPS `POST` to a Gotify message URL, rendered with Gotify severity priorities;
- **telegram**: a Telegram Bot API `sendMessage` call, rendered as bounded HTML;
- **ntfy**: a JSON publish to an ntfy server, rendered with ntfy priorities and tags;
- **pushover**: a Pushover `messages.json` call, rendered with Pushover priorities;
- **lark**: an HTTPS `POST` to a Lark/Feishu custom-bot webhook, rendered as plain text;
- **mattermost**: an HTTPS `POST` to a Mattermost incoming webhook, rendered as markdown;
- **email**: a plain-text message sent through an SMTP relay that you
  configure.

Channels belong either to a **team** or to the **installation**:

- team channels receive that team's events only;
- installation-wide (global) channels receive every team's events plus
  operator events such as backup failures and offline cells.

Manage channels in the console (**Notifications** in the side nav) or through
the management API described below.

## Events

| Type                                   | Scope  | Severity      | Source                                                                                                                                                                                                                                                                    |
| -------------------------------------- | ------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deploy.succeeded`                     | team   | info          | Git deployment reaches `SUCCEEDED` (`completeGitDeployment`).                                                                                                                                                                                                             |
| `deploy.failed`                        | team   | error         | Git deployment reaches `FAILED`: the runner reports a failure, or the lease expires after the attempt became externally visible.                                                                                                                                          |
| `container.build.failed`               | team   | error         | A container image build reaches `FAILED`: the runner reports failure, the final lease expires, or claim-time validation refuses the build.                                                                                                                                |
| `backup.failed`                        | global | error         | The backup runner reports a job with `outcome != done` or with any failed offsite upload.                                                                                                                                                                                 |
| `upgrade.failed`                       | global | error         | **Not emitted yet.** See [Gaps](#gaps).                                                                                                                                                                                                                                   |
| `cert.expiring`                        | team   | warning       | Periodic check: a custom hostname certificate expires within `PLANE_CERT_EXPIRY_WARN_DAYS` (default 14).                                                                                                                                                                  |
| `cert.failed`                          | team   | error         | The TLS verification sweep moves a custom hostname to `FAILED`.                                                                                                                                                                                                           |
| `cell.offline`                         | global | error         | The `cell_silent` metrics alert fires (a cell stopped reporting).                                                                                                                                                                                                         |
| `cell.recovered`                       | global | info          | The `cell_silent` alert resolves.                                                                                                                                                                                                                                         |
| `host.disk_full`                       | global | warning/error | A built-in disk alert fires for `PLANE_ALERT_DISK_FOR_MS` (default 10 minutes): `disk_full` above `PLANE_ALERT_DISK_RATIO` (warning, default 85% used) or `disk_critical` above `PLANE_ALERT_DISK_CRITICAL_RATIO` (error, default 95% used). `data.level` names the tier. |
| `host.disk_recovered`                  | global | info          | The `disk_full` or `disk_critical` alert resolves.                                                                                                                                                                                                                        |
| `host.memory_low`                      | global | warning       | The built-in `mem_low` metrics alert fires: available memory stayed below `PLANE_ALERT_MEM_RATIO` (default 10%) for `PLANE_ALERT_MEM_FOR_MS` (default 10 minutes).                                                                                                        |
| `host.memory_recovered`                | global | info          | The `mem_low` alert resolves.                                                                                                                                                                                                                                             |
| `alert.firing`                         | team   | warning       | A user-defined metric alert rule starts firing; platform-global rules fan out to global channels only.                                                                                                                                                                    |
| `alert.resolved`                       | team   | info          | A firing user-defined alert recovers, or its rule is disabled or deleted.                                                                                                                                                                                                 |
| `quota.threshold`                      | team   | warning/error | Periodic check: monthly `requests` or `cpuMs` usage crosses 80% (warning) or 100% (error) of the team quota.                                                                                                                                                              |
| `auth.mfa.enrolled`                    | global | warning       | A console principal enrolls an authenticator app or registers a passkey (with its nickname, never key material).                                                                                                                                                          |
| `auth.mfa.removed`                     | global | warning       | A console principal removes its authenticator app or a passkey, or the admin resets a member's second factors (`DELETE /api/v1/members/:login/mfa`).                                                                                                                      |
| `auth.recovery_code.used`              | global | warning       | A second-factor recovery code is used (sign-in, factor removal or code regeneration). The code itself is never included.                                                                                                                                                  |
| `auth.second_factor.locked`            | global | error         | The account-wide second-factor attempt ceiling locks a console principal on every address (once per lock). Someone holds the password: rotate it.                                                                                                                         |
| `auth.second_factor.repeated_failures` | global | warning       | Repeated second-factor checks (sign-in or step-up) fail for a console principal from one address, which is now locked for a while.                                                                                                                                        |
| `auth.mfa.break_glass`                 | global | error         | The admin's second factor is cleared with `node dist/mfaBreakGlass.js` inside the plane container.                                                                                                                                                                        |

A `test` event is sent only by the "send test" endpoint. Nobody can subscribe
to it.

Each event carries a dedupe key, so re-running a check does not send it twice.
The key names the condition, for example:

- `quota:<team>:<metric>:<month>:<level>`;
- `cert.expiring:<hostname>:<notAfter>`;
- `cell.offline:<cell>:<startedAt>`;
- `host.disk_full:<subject>:<startedAt>` (`host.disk_full:critical:<subject>:<startedAt>` for the critical tier);
- `deploy:<id>:<outcome>`;
- `container.build.failed:<build-id>`.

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

For `container.build.failed`, `data` is a stable per-event contract (validated by
`containerBuildFailedDataSchema` in `apps/plane/src/imageBuildNotifications.ts`):

```json
{
  "app": { "id": "ctr_0123456789abcdefghij", "name": "api" },
  "deploymentId": "dep_0123456789abcdefghij",
  "buildId": "bld_0123456789abcdef01234567",
  "cellId": "prod-cell-1",
  "attempt": 2,
  "errorCode": "BUILD_LEASE_EXPIRED",
  "errorMessage": "build runner lease expired before the attempt finished; the attempt was fenced"
}
```

`app` is the container app identity, `attempt` is the claimed attempt that
failed, or `0` when claim-time validation refused a queued build before any
runner claim. `errorMessage` is the bounded terminal reason and may be `null`;
it is not stage-log content. The event never carries `stdout`, `stderr`, stage
logs, build metadata, build arguments, environment values, registry
credentials or sealed build-secret values. Superseded and canceled builds do
not produce this event.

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

The signing secret (`whsec_…`) is generated by the plane and returned in the
response to create or `rotate-secret`. If that response is lost, an authorized
caller can recover the current value through the audited `reveal-secret`
operation instead of being forced into another rotation. The secret is stored
sealed (`enc:v2:`, `PLANE_SECRETS_KEY`), and so is the webhook URL, which may
contain a token in its path. Ordinary list and read responses show only a
masked URL and never the secret.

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

A URL channel target is chosen by a tenant or an operator. The plane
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

## Telegram delivery

Telegram channels use the Bot API `sendMessage` endpoint as their canonical URL:

```
https://api.telegram.org/bot<token>/sendMessage?chat_id=<id>
```

The bot token comes from `@BotFather`; `chat_id` is the numeric user, group or
channel id (negative for groups/channels — `@userinfobot` or the `getUpdates`
API reveal it). A self-hosted Bot API server works the same way. The whole URL
is a credential: sealed at rest, masked in display, rotated by `PATCH`ing a
replacement URL. At delivery time `chat_id` is lifted out of the query string
into the JSON body, so neither it nor the token appears in a request line.

The message is bounded HTML (`parse_mode=HTML`, previews disabled, 4096
character cap): a severity icon and bold title, the summary, details as a
`<pre>` block, and the event context. Severity does not change delivery —
Telegram has no priority concept.

## ntfy delivery

ntfy channels use the topic URL, on `ntfy.sh` or a self-hosted server:

```
https://ntfy.sh/<topic>
```

The topic is a single path segment, and the topic name is the credential —
pick something unguessable. ntfy publishes JSON at the server **root** with
the topic inside the body (`{"topic": …, "title": …, "message": …,
"priority": …, "tags": …}`), so delivery rewrites the topic URL accordingly.
Protected topics can carry credentials in the query string
(`?auth=<base64-of-user:password-or-token>` per the ntfy authentication docs);
the query rides along to the publish request and is sealed at rest like the
rest of the URL. Unlike Telegram and Pushover credentials, `?auth=` therefore
appears in the publish request line, so point protected topics at a server
whose request logs you control. Priorities map `info` 2, `warning` 4, `error` 5; tags carry a
severity emoji shortcode.

## Pushover delivery

Pushover channels use the `messages.json` endpoint with both credentials in
the query string:

```
https://api.pushover.net/1/messages.json?token=<app-token>&user=<user-key>
```

The application token comes from a registered Pushover application; `user` is
the user or group key. At delivery time both are lifted into the JSON body and
the query is stripped. Priorities map `info` -1 (quiet), `warning` 0 (normal),
`error` 1 (high); emergency priority (2) needs retry/expire mechanics and is
deliberately not used. Messages are bounded to the Pushover 1024/250 character
caps.

## Lark delivery

Lark channels use a Lark/Feishu custom-bot webhook URL
(`https://open.larksuite.com/open-apis/bot/v2/hook/…` or the Feishu
equivalent). The body is a `msg_type: text` message with the title, summary,
details and event context as plain text. Lark bot keyword/signature security
settings are server-side and orthogonal; the webhook path itself is the
credential.

## Mattermost delivery

Mattermost channels use an incoming webhook URL
(`https://<server>/hooks/…`). The body is Slack-shaped markdown (`username:
OpenFlare`, `text` with a severity icon, bold title, summary, details in a
fenced block and the event context), which Mattermost renders natively.

## Email

Email channels need outgoing mail. Configure **Settings → System settings → Outgoing mail**
and pick a sending method: an SMTP relay, or the
[Cloudflare Email Sending](https://developers.cloudflare.com/email-service/) REST API.
Environment values below serve as defaults until the first save. Without enabled outgoing
mail, the API refuses to create or test an email channel with `400` / `OF_SMTP_NOT_CONFIGURED`.

| Variable                                           | Default                 | Meaning                                |
| -------------------------------------------------- | ----------------------- | -------------------------------------- |
| `PLANE_SMTP_HOST`                                  | unset (email off)       | SMTP relay host                        |
| `PLANE_SMTP_PORT`                                  | 587, or 465 when secure | port                                   |
| `PLANE_SMTP_SECURE`                                | `0`                     | implicit TLS (SMTPS)                   |
| `PLANE_SMTP_REQUIRE_TLS`                           | `1`                     | require STARTTLS when not implicit TLS |
| `PLANE_SMTP_FROM`                                  | required with host      | `From:` address                        |
| `PLANE_SMTP_USER` / `PLANE_SMTP_PASS` (`_FILE` ok) | unset                   | SMTP auth (`PASS` requires `USER`)     |

Cloudflare Email Sending posts each message to
`POST /accounts/{account_id}/email/sending/send` with a bearer token. The sending domain must
use Cloudflare DNS and be onboarded for Email Sending. On the Workers Free plan Cloudflare only
delivers to verified destination addresses.

| Variable                                        | Default | Meaning                                  |
| ----------------------------------------------- | ------- | ---------------------------------------- |
| `PLANE_EMAIL_PROVIDER`                          | `smtp`  | `smtp` or `cloudflare`                   |
| `PLANE_CLOUDFLARE_EMAIL_ACCOUNT_ID`             | unset   | 32-character Cloudflare account ID       |
| `PLANE_CLOUDFLARE_EMAIL_API_TOKEN` (`_FILE` ok) | unset   | API token with Email Sending permission  |
| `PLANE_SMTP_FROM`                               | unset   | `From:` address, also used by Cloudflare |

Cloudflare `400`, `401`, `403` and other client errors fail the delivery permanently.
`409` (sending not ready), `429` (rate limit or daily quota), `5xx` and network errors are
retried. A message every recipient of which bounced or is suppressed fails permanently.

Each email channel takes 1–10 recipients. The mail transport is operator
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
the sweeper terminally reaps also emits `backup.failed` (deduplicated with the
runner's own failure report); a first lease expiry instead requeues the job
silently, and a late-accepted completion with failed uploads announces
separately with `late: true` in its data.

Channel create, update, secret rotation/reveal and delete are recorded in the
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

| Method | Path                                | Purpose                                                      |
| ------ | ----------------------------------- | ------------------------------------------------------------ |
| GET    | `/api/v1/notifications/event-types` | event catalog plus `smtpConfigured`                          |
| GET    | `<scope>`                           | list channels (masked URL, events, last delivery)            |
| POST   | `<scope>`                           | create a channel; generic webhook responses include `secret` |
| GET    | `<scope>/{channelId}`               | read one channel                                             |
| PATCH  | `<scope>/{channelId}`               | `{name?, enabled?, url?, recipients?, events?}`              |
| DELETE | `<scope>/{channelId}`               | delete the channel and its deliveries                        |
| POST   | `<scope>/{channelId}/rotate-secret` | new generic-webhook signing secret                           |
| POST   | `<scope>/{channelId}/reveal-secret` | audited recovery read of the current generic-webhook secret  |
| POST   | `<scope>/{channelId}/test`          | synchronous `test` delivery (5 per minute per channel)       |
| GET    | `<scope>/{channelId}/deliveries`    | last 50 deliveries for this channel                          |

These are the create bodies:

```json
{ "kind": "webhook", "name": "ops", "url": "https://hooks.example.com/x", "events": ["deploy.failed"] }
{ "kind": "slack", "name": "slack-ops", "url": "https://hooks.slack.com/services/T…/B…/…", "events": ["deploy.failed"] }
{ "kind": "discord", "name": "discord-ops", "url": "https://discord.com/api/webhooks/…/…", "events": ["deploy.failed"] }
{ "kind": "gotify", "name": "gotify-ops", "url": "https://gotify.example/message?token=…", "events": ["deploy.failed"] }
{ "kind": "telegram", "name": "tg-ops", "url": "https://api.telegram.org/bot<token>/sendMessage?chat_id=<id>", "events": ["deploy.failed"] }
{ "kind": "ntfy", "name": "ntfy-ops", "url": "https://ntfy.sh/<topic>", "events": ["deploy.failed"] }
{ "kind": "pushover", "name": "push-ops", "url": "https://api.pushover.net/1/messages.json?token=<app>&user=<user>", "events": ["deploy.failed"] }
{ "kind": "lark", "name": "lark-ops", "url": "https://open.larksuite.com/open-apis/bot/v2/hook/…", "events": ["deploy.failed"] }
{ "kind": "mattermost", "name": "mm-ops", "url": "https://mattermost.example/hooks/…", "events": ["deploy.failed"] }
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
  - `deployer` creates, updates, deletes, rotates, reveals and tests them;
  - global channels are never visible to members.
- **Worker tokens:** no access.

Negative cases are pinned in `apps/plane/src/authz.e2e.test.ts`.
