import { randomBytes } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { SecretsCipher } from '../secretsCipher.js'
import { secretContexts } from '../secretContexts.js'
import { redactJson } from '../redaction.js'
import { logPlaneEvent, runWithJobContext } from '../observability.js'
import {
  NOTIFICATION_EVENTS,
  type NotificationEventInput,
  type NotificationPayload,
  type Severity,
} from './events.js'
import { emailSecrets, sendEmail, type EmailConfig, type EmailSender } from './email.js'
import { renderGotifyMessage } from './gotify.js'
import { discordWebhookDeliveryUrl, renderDiscordMessage } from './discord.js'
import { renderSlackMessage } from './slack.js'
import { renderLarkMessage } from './lark.js'
import { renderMattermostMessage } from './mattermost.js'
import { prepareNtfyDelivery } from './ntfy.js'
import { preparePushoverDelivery } from './pushover.js'
import { prepareTelegramDelivery } from './telegram.js'
import {
  sendWebhook,
  type DeliveryResult,
  type WebhookNetworkPolicy,
  type WebhookRequest,
  webhookUrlSecrets,
} from './webhook.js'
import { sqlFragment } from '../sqlFragment.js'

/** Runtime configuration shared by the API and the delivery loop. */
export interface NotificationsConfig {
  /**
   * Outgoing mail transport (an SMTP relay or Cloudflare Email Sending); the
   * name follows the `smtp` settings group. null/undefined: email channels
   * are rejected and email deliveries fail.
   */
  smtp?: EmailConfig | null
  network?: WebhookNetworkPolicy
  /** Test seams; production uses the real transports. */
  emailSender?: EmailSender
  webhookSender?: (req: WebhookRequest, policy: WebhookNetworkPolicy) => Promise<DeliveryResult>
}

export interface NotificationDeps {
  pool: Pool
  secrets: SecretsCipher
  notifications?: NotificationsConfig
}

export const DEFAULT_MAX_ATTEMPTS = 8
const BASE_BACKOFF_S = 30
const MAX_BACKOFF_S = 3600
/** A row still undelivered this long after creation is failed, whatever its attempts. */
export const DELIVERY_DEADLINE_HOURS = 24
/** Terminal rows are kept this long for the delivery log. Longer than a
 *  month on purpose: rows double as the dedupe record for monthly quota
 *  thresholds, so pruning them mid-month would re-notify. */
export const DELIVERY_RETENTION_DAYS = 45
const LEASE_MS = 120_000

type Queryable = Pick<Pool, 'query'> | PoolClient

export function backoffSeconds(attempts: number): number {
  return Math.min(MAX_BACKOFF_S, BASE_BACKOFF_S * 2 ** Math.max(0, attempts - 1))
}

export function buildPayload(event: NotificationEventInput): NotificationPayload {
  const severity: Severity =
    event.severity ?? (event.type === 'test' ? 'info' : NOTIFICATION_EVENTS[event.type].severity)
  const secrets = event.secrets ?? []
  const clean = (text: string, max: number) => {
    const value = redactJson(text, secrets)
    return (typeof value === 'string' ? value : '').slice(0, max)
  }
  return {
    id: `evt_${randomBytes(12).toString('hex')}`,
    type: event.type,
    severity,
    createdAt: new Date().toISOString(),
    teamId: event.teamId,
    title: clean(event.title, 200),
    summary: clean(event.summary, 1000),
    data: (redactJson(event.data ?? {}, secrets) as Record<string, unknown>) ?? {},
  }
}

/**
 * Fan an event out to every enabled channel subscribed to its type, as
 * outbox rows. Never throws: a notification problem must not fail the
 * deploy/backup/sweep that produced the event. Pass `inTransaction` when
 * `db` is a client inside an open transaction — the insert then runs under
 * a savepoint so a failure cannot abort the caller's transaction.
 */
export async function enqueueNotification(
  db: Queryable,
  event: NotificationEventInput,
  opts: { inTransaction?: boolean } = {}
): Promise<number> {
  try {
    const payload = buildPayload(event)
    const teamScoped = event.type !== 'test' && NOTIFICATION_EVENTS[event.type].scope === 'team'
    const sql = `insert into plane_notification_deliveries
        (channel_id, team_id, event_type, event_id, dedupe_key, payload, max_attempts)
      select c.channel_id, $1, $2, $3, $4, $5::jsonb, $6
        from plane_notification_channels c
        join plane_notification_subscriptions s
          on s.channel_id = c.channel_id and s.event_type = $2
       where c.enabled
         and (c.team_id is null or ($7::boolean and c.team_id = $1))
      on conflict do nothing`
    const params = [
      event.teamId,
      event.type,
      payload.id,
      event.dedupeKey ?? null,
      JSON.stringify(payload),
      DEFAULT_MAX_ATTEMPTS,
      teamScoped,
    ]
    if (opts.inTransaction) {
      const client = db as PoolClient
      await client.query('savepoint plane_notify')
      try {
        const result = await client.query(sql, params)
        await client.query('release savepoint plane_notify')
        return result.rowCount ?? 0
      } catch (error) {
        await client.query('rollback to savepoint plane_notify')
        throw error
      }
    }
    const result = await db.query(sql, params)
    return result.rowCount ?? 0
  } catch (error) {
    logPlaneEvent('error', `notification enqueue failed for ${event.type}`, {
      details: { error: error instanceof Error ? error.message : String(error) },
    })
    return 0
  }
}

export interface OutboxSweepResult {
  /** `sending` rows whose lease lapsed (plane crashed mid-send), put back or failed. */
  reclaimed: number
  /** `pending` rows past the delivery deadline, failed. */
  expired: number
  /** Terminal rows past retention, deleted. */
  pruned: number
}

/**
 * Bring every non-terminal row toward a terminal state: reclaim expired
 * send leases, fail rows past their deadline, prune old terminal rows.
 * Called by the B5 job sweeper (startup + periodic, see jobSweeper.ts) and
 * at the start of every delivery round. Each statement is fenced by row
 * status, so overlapping sweeps are harmless.
 */
export async function sweepNotificationOutbox(db: Queryable): Promise<OutboxSweepResult> {
  const reclaimed = await db.query(
    `update plane_notification_deliveries
        set status = case when attempts >= max_attempts then 'failed' else 'pending' end,
            last_error = coalesce(last_error, 'delivery lease expired'),
            lease_expires_at = null, next_attempt_at = now(), updated_at = now()
      where status = 'sending' and lease_expires_at < now()`
  )
  const expired = await db.query(
    `update plane_notification_deliveries
        set status = 'failed', updated_at = now(),
            last_error = 'expired: not delivered within ${sqlFragment(DELIVERY_DEADLINE_HOURS)}h'
                         || coalesce(' (last error: ' || last_error || ')', '')
      where status = 'pending' and created_at < now() - interval '${sqlFragment(DELIVERY_DEADLINE_HOURS)} hours'`
  )
  const pruned = await db.query(
    `delete from plane_notification_deliveries
      where status in ('delivered','failed')
        and updated_at < now() - interval '${sqlFragment(DELIVERY_RETENTION_DAYS)} days'`
  )
  const count = (result: unknown): number =>
    (result as { rowCount?: number | null } | undefined)?.rowCount ?? 0
  return { reclaimed: count(reclaimed), expired: count(expired), pruned: count(pruned) }
}

interface ClaimedRow {
  id: string
  channel_id: string
  event_type: string
  payload: NotificationPayload
  attempts: number
  max_attempts: number
}

interface ChannelRow {
  channel_id: string
  kind:
    | 'webhook'
    | 'slack'
    | 'discord'
    | 'gotify'
    | 'telegram'
    | 'ntfy'
    | 'pushover'
    | 'lark'
    | 'mattermost'
    | 'email'
  enabled: boolean
  url_sealed: string | null
  secret_sealed: string | null
  recipients: string[]
}

async function loadChannel(db: Queryable, channelId: string): Promise<ChannelRow | null> {
  const { rows } = await db.query(
    `select channel_id, kind, enabled, url_sealed, secret_sealed, recipients
       from plane_notification_channels where channel_id = $1`,
    [channelId]
  )
  return (rows[0] as ChannelRow | undefined) ?? null
}

/** Send one claimed row through its channel's transport. */
export async function deliver(
  deps: NotificationDeps,
  channel: ChannelRow,
  row: Pick<ClaimedRow, 'id' | 'event_type' | 'payload'>
): Promise<DeliveryResult> {
  const config = deps.notifications ?? {}
  if (!channel.enabled) return { ok: false, permanent: true, error: 'channel is disabled' }
  try {
    if (channel.kind !== 'email') {
      const url = deps.secrets.decrypt(
        channel.url_sealed ?? '',
        secretContexts.notificationChannelUrl(String(channel.channel_id))
      )
      const secret =
        channel.kind === 'webhook'
          ? deps.secrets.decrypt(
              channel.secret_sealed ?? '',
              secretContexts.notificationChannelSecret(String(channel.channel_id))
            )
          : undefined
      // Delivery-time pass with secrets only the plane knows (the channel's
      // own signing secret, mail credential) on top of the enqueue-time pass.
      const payload = redactJson(row.payload, [
        ...webhookUrlSecrets(url),
        secret,
        ...emailSecrets(config.smtp),
      ]) as NotificationPayload
      // Per-kind final request: most channels post their rendered JSON to the
      // sealed URL as-is; Discord rewrites the response mode, and Telegram /
      // Pushover / ntfy lift credentials or the topic out of the canonical URL
      // into the body so they never appear in a request line.
      let request: { url: string; body: string }
      switch (channel.kind) {
        case 'slack':
          request = { url, body: JSON.stringify(renderSlackMessage(payload)) }
          break
        case 'discord':
          request = {
            url: discordWebhookDeliveryUrl(url),
            body: JSON.stringify(renderDiscordMessage(payload)),
          }
          break
        case 'gotify':
          request = { url, body: JSON.stringify(renderGotifyMessage(payload)) }
          break
        case 'lark':
          request = { url, body: JSON.stringify(renderLarkMessage(payload)) }
          break
        case 'mattermost':
          request = { url, body: JSON.stringify(renderMattermostMessage(payload)) }
          break
        case 'telegram':
          request = prepareTelegramDelivery(url, payload)
          break
        case 'pushover':
          request = preparePushoverDelivery(url, payload)
          break
        case 'ntfy':
          request = prepareNtfyDelivery(url, payload)
          break
        default:
          request = { url, body: JSON.stringify(payload) }
      }
      const send = config.webhookSender ?? sendWebhook
      return await send(
        {
          url: request.url,
          secret,
          body: request.body,
          eventType: row.event_type,
          deliveryId: `dlv_${row.id}`,
        },
        config.network ?? {}
      )
    }
    const payload = redactJson(row.payload, emailSecrets(config.smtp)) as NotificationPayload
    return await sendEmail(config.smtp, channel.recipients, payload, config.emailSender)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function truncateError(text: string | undefined): string | null {
  if (!text) return null
  return text.length > 500 ? `${text.slice(0, 500)}…` : text
}

/** Record a send outcome for a row in `sending`. */
export async function finishDelivery(
  db: Queryable,
  id: string,
  attempt: number,
  result: DeliveryResult
): Promise<'delivered' | 'failed' | 'pending' | 'stale'> {
  if (result.ok) {
    const { rows } = await db.query(
      `update plane_notification_deliveries
          set status='delivered', delivered_at=now(), updated_at=now(), lease_expires_at=null,
              last_status_code=$2, last_error=null
        where id=$1 and status='sending' and attempts=$3 returning id`,
      [id, result.statusCode ?? null, attempt]
    )
    return rows.length ? 'delivered' : 'stale'
  }
  const { rows } = await db.query(
    `update plane_notification_deliveries
        set status = case when $3::boolean or attempts >= max_attempts then 'failed' else 'pending' end,
            next_attempt_at = now() + make_interval(secs => least($4::int, $5::int * power(2, greatest(attempts - 1, 0)))::int),
            lease_expires_at = null, updated_at = now(),
            last_status_code = $2, last_error = $6
      where id=$1 and status='sending' and attempts=$7
      returning status`,
    [
      id,
      result.statusCode ?? null,
      result.permanent === true,
      MAX_BACKOFF_S,
      BASE_BACKOFF_S,
      truncateError(result.error) ?? 'delivery failed',
      attempt,
    ]
  )
  return ((rows[0] as { status?: string } | undefined)?.status as 'failed' | 'pending') ?? 'stale'
}

export interface RoundReport {
  stale: number
  claimed: number
  delivered: number
  retrying: number
  failed: number
}

/** One delivery pass: sweep, claim due rows, send them concurrently, record outcomes. */
export async function runNotificationRound(
  deps: NotificationDeps,
  batch = 20
): Promise<RoundReport> {
  await sweepNotificationOutbox(deps.pool)
  const { rows } = await deps.pool.query(
    `with due as (
       select id from plane_notification_deliveries
        where status = 'pending' and next_attempt_at <= now()
        order by next_attempt_at, id
        limit $1
        for update skip locked)
     update plane_notification_deliveries d
        set status='sending', attempts = d.attempts + 1, updated_at = now(),
            lease_expires_at = now() + make_interval(secs => $2::int)
       from due where d.id = due.id
     returning d.id::text as id, d.channel_id, d.event_type, d.payload, d.attempts, d.max_attempts`,
    [batch, Math.ceil(LEASE_MS / 1000)]
  )
  const claimed = rows as ClaimedRow[]
  const report: RoundReport = {
    stale: 0,
    claimed: claimed.length,
    delivered: 0,
    retrying: 0,
    failed: 0,
  }
  const channels = new Map<string, Promise<ChannelRow | null>>()
  await Promise.all(
    claimed.map(async (row) => {
      let promise = channels.get(row.channel_id)
      if (!promise) {
        promise = loadChannel(deps.pool, row.channel_id)
        channels.set(row.channel_id, promise)
      }
      const channel = await promise
      const result = channel
        ? await deliver(deps, channel, row)
        : { ok: false, permanent: true, error: 'channel no longer exists' }
      const status = await finishDelivery(deps.pool, row.id, row.attempts, result)
      if (status === 'delivered') report.delivered++
      else if (status === 'pending') report.retrying++
      else if (status === 'stale') report.stale++
      else report.failed++
    })
  )
  return report
}

/**
 * Synchronous "send test": recorded in the outbox like any delivery (so the
 * delivery log shows it) but sent inline and never retried.
 */
export async function sendTestNotification(
  deps: NotificationDeps,
  channelId: string,
  teamId: string | null
): Promise<DeliveryResult & { deliveryId: string }> {
  const channel = await loadChannel(deps.pool, channelId)
  if (!channel) throw new Error('channel not found')
  const payload = buildPayload({
    type: 'test',
    teamId,
    title: 'Test notification',
    summary: 'This is a test notification from OpenFlare. If you can read it, the channel works.',
    data: { channelId },
  })
  const { rows } = await deps.pool.query(
    `insert into plane_notification_deliveries
       (channel_id, team_id, event_type, event_id, payload, status, attempts, max_attempts, lease_expires_at)
     values ($1, $2, 'test', $3, $4::jsonb, 'sending', 1, 1, now() + interval '2 minutes')
     returning id::text as id`,
    [channelId, teamId, payload.id, JSON.stringify(payload)]
  )
  const id = (rows[0] as { id: string }).id
  const result = await deliver(
    deps,
    { ...channel, enabled: true },
    {
      id,
      event_type: 'test',
      payload,
    }
  )
  const status = await finishDelivery(deps.pool, id, 1, { ...result, permanent: true })
  if (status === 'stale')
    return { ok: false, error: 'Delivery lease expired', deliveryId: `dlv_${id}` }
  return { ...result, deliveryId: `dlv_${id}` }
}

export interface NotificationLoopHandle {
  stop(): Promise<void>
}

/** Background delivery loop. Rounds never overlap; errors are logged, not thrown. */
export function startNotificationLoop(
  deps: NotificationDeps,
  intervalMs: number,
  log: (message: string) => void = (m) => logPlaneEvent('info', m),
  reportError?: (error: unknown) => void
): NotificationLoopHandle {
  let running: Promise<void> | null = null
  let stopped = false
  const tick = () => {
    if (running || stopped) return
    running = runWithJobContext('notification-outbox', async () => {
      try {
        const report = await runNotificationRound(deps)
        if (report.claimed > 0) {
          log(
            `notifications: claimed=${report.claimed} delivered=${report.delivered} ` +
              `retrying=${report.retrying} failed=${report.failed}`
          )
        }
      } catch (error) {
        if (reportError) reportError(error)
        else {
          logPlaneEvent('error', 'notification round failed', {
            details: { error: error instanceof Error ? error.message : String(error) },
          })
        }
      }
    }).finally(() => {
      running = null
    })
  }
  const timer = setInterval(tick, intervalMs)
  timer.unref()
  return {
    async stop() {
      stopped = true
      clearInterval(timer)
      if (running) await running
    },
  }
}
