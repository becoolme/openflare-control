import { randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import type { PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'
import { auditHint } from '../audit.js'
import { z } from 'zod'
import {
  parse,
  readJson,
  readJsonOrEmpty,
  requireTeam,
  rows,
  resourceId,
  teamId,
  withAdvisoryLocks,
  withTransaction,
  type AdminDeps,
  type Row,
} from './context.js'
import { secretContexts } from '../secretContexts.js'
import {
  NOTIFICATION_EVENTS,
  NOTIFICATION_EVENT_TYPES,
  subscribableEventTypes,
  type NotificationEventType,
} from '../notifications/events.js'
import { assertRecipients } from '../notifications/email.js'
import { sendTestNotification } from '../notifications/outbox.js'
import { maskGotifyUrl } from '../notifications/gotify.js'
import { maskDiscordWebhookUrl } from '../notifications/discord.js'
import { maskSlackWebhookUrl } from '../notifications/slack.js'
import { maskLarkUrl } from '../notifications/lark.js'
import { maskMattermostUrl } from '../notifications/mattermost.js'
import { maskNtfyUrl, assertNtfyUrl } from '../notifications/ntfy.js'
import { maskPushoverUrl, assertPushoverUrl } from '../notifications/pushover.js'
import { assertTelegramUrl, maskTelegramUrl } from '../notifications/telegram.js'
import {
  assertWebhookUrl,
  generateWebhookSecret,
  maskWebhookUrl,
} from '../notifications/webhook.js'

/** Per-scope channel cap — notifications are a handful of targets, not a fan-out service. */
export const MAX_CHANNELS_PER_SCOPE = 20
const TEST_WINDOW_MS = 60_000
const TEST_PER_WINDOW = 5

const channelName = z.string().trim().min(1).max(80)
const eventList = z.array(z.string().max(64)).max(NOTIFICATION_EVENT_TYPES.length)

export const createNotificationChannelInput = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('webhook'),
    name: channelName,
    url: z.string().max(2048),
    events: eventList,
    enabled: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('slack'),
    name: channelName,
    url: z.string().max(2048),
    events: eventList,
    enabled: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('discord'),
    name: channelName,
    url: z.string().max(2048),
    events: eventList,
    enabled: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('gotify'),
    name: channelName,
    url: z.string().max(2048),
    events: eventList,
    enabled: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('telegram'),
    name: channelName,
    url: z.string().max(2048),
    events: eventList,
    enabled: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('ntfy'),
    name: channelName,
    url: z.string().max(2048),
    events: eventList,
    enabled: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('pushover'),
    name: channelName,
    url: z.string().max(2048),
    events: eventList,
    enabled: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('lark'),
    name: channelName,
    url: z.string().max(2048),
    events: eventList,
    enabled: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('mattermost'),
    name: channelName,
    url: z.string().max(2048),
    events: eventList,
    enabled: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('email'),
    name: channelName,
    recipients: z.array(z.string().max(254)).min(1).max(10),
    events: eventList,
    enabled: z.boolean().optional(),
  }),
])

/** Channel kinds whose target is a single sealed URL (everything but email). */
export const URL_CHANNEL_KINDS = [
  'webhook',
  'slack',
  'discord',
  'gotify',
  'telegram',
  'ntfy',
  'pushover',
  'lark',
  'mattermost',
] as const
export type UrlChannelKind = (typeof URL_CHANNEL_KINDS)[number]
const urlKinds = new Set<string>(URL_CHANNEL_KINDS)
export const isUrlChannelKind = (kind: string): kind is UrlChannelKind => urlKinds.has(kind)

/** Kind-specific URL shape rules, applied after the generic SSRF/scheme checks. */
function assertChannelUrlShape(kind: UrlChannelKind, url: URL): void {
  if (kind === 'telegram') assertTelegramUrl(url)
  else if (kind === 'pushover') assertPushoverUrl(url)
  else if (kind === 'ntfy') assertNtfyUrl(url)
}

function maskChannelUrl(kind: UrlChannelKind, raw: string): string {
  switch (kind) {
    case 'slack':
      return maskSlackWebhookUrl(raw)
    case 'discord':
      return maskDiscordWebhookUrl(raw)
    case 'gotify':
      return maskGotifyUrl(raw)
    case 'telegram':
      return maskTelegramUrl(raw)
    case 'ntfy':
      return maskNtfyUrl(raw)
    case 'pushover':
      return maskPushoverUrl(raw)
    case 'lark':
      return maskLarkUrl(raw)
    case 'mattermost':
      return maskMattermostUrl(raw)
    default:
      return maskWebhookUrl(raw)
  }
}

export const patchNotificationChannelInput = z.strictObject({
  name: channelName.optional(),
  enabled: z.boolean().optional(),
  events: eventList.optional(),
  url: z.string().max(2048).optional(),
  recipients: z.array(z.string().max(254)).min(1).max(10).optional(),
})

function assertEvents(team: string | null, events: readonly string[]): NotificationEventType[] {
  const allowed = new Set<string>(subscribableEventTypes(team))
  const unique = [...new Set(events)]
  const bad = unique.find((e) => !allowed.has(e))
  if (bad !== undefined) {
    throw new OfControlError(
      400,
      team === null || !Object.hasOwn(NOTIFICATION_EVENTS, bad)
        ? `unknown event type '${bad}'`
        : `event type '${bad}' is installation-wide; only global channels may subscribe to it`
    )
  }
  return unique as NotificationEventType[]
}

function smtpConfigured(deps: AdminDeps): boolean {
  return !!deps.notifications?.smtp
}

function assertSmtp(deps: AdminDeps): void {
  if (!smtpConfigured(deps)) {
    throw new OfControlError(
      400,
      'Configure SMTP in Settings → Outgoing mail',
      'OF_SMTP_NOT_CONFIGURED'
    )
  }
}

function mapChannel(deps: AdminDeps, r: Row) {
  const base = {
    id: String(r.channel_id),
    teamId: r.team_id == null ? null : String(r.team_id),
    kind: String(r.kind),
    name: String(r.name),
    enabled: r.enabled === true,
    events: ((r.events as string[] | null) ?? []).slice().sort(),
    createdAt: new Date(String(r.created_at)).toISOString(),
    updatedAt: new Date(String(r.updated_at)).toISOString(),
    lastDelivery:
      r.last_status == null
        ? null
        : {
            status: String(r.last_status),
            at: new Date(String(r.last_at)).toISOString(),
            error: r.last_error == null ? null : String(r.last_error),
          },
  }
  if (isUrlChannelKind(String(r.kind))) {
    let url = '***'
    try {
      url = maskChannelUrl(
        String(r.kind) as UrlChannelKind,
        deps.secrets.decrypt(
          String(r.url_sealed),
          secretContexts.notificationChannelUrl(String(r.channel_id))
        )
      )
    } catch {
      // An undecryptable row (rotated PLANE_SECRETS_KEY) still lists.
    }
    return { ...base, url }
  }
  return { ...base, recipients: (r.recipients as string[] | null) ?? [] }
}

const CHANNEL_SELECT = `
  select c.*,
    coalesce((select array_agg(s.event_type) from plane_notification_subscriptions s
               where s.channel_id = c.channel_id), '{}') as events,
    l.status as last_status, l.updated_at as last_at, l.last_error
  from plane_notification_channels c
  left join lateral (
    select d.status, d.updated_at, d.last_error from plane_notification_deliveries d
     where d.channel_id = c.channel_id and d.status in ('delivered','failed')
     order by d.updated_at desc limit 1) l on true`

async function loadChannel(deps: AdminDeps, team: string | null, id: string): Promise<Row> {
  if (!resourceId.safeParse(id).success) throw new OfControlError(404, 'Channel not found')
  const [row] = await rows(
    deps,
    `${CHANNEL_SELECT} where c.channel_id = $1 and c.team_id is not distinct from $2`,
    [id, team]
  )
  if (!row) throw new OfControlError(404, 'Channel not found')
  return row
}

/** Replace one channel's event set on `db`, which the caller commits
 * atomically with the channel write: a failure must never leave a channel
 * persisted with zero subscriptions (or a patched target with the old set). */
async function replaceSubscriptions(
  db: PoolClient,
  channelId: string,
  events: readonly string[]
): Promise<void> {
  await db.query('delete from plane_notification_subscriptions where channel_id=$1', [channelId])
  if (events.length > 0) {
    await db.query(
      `insert into plane_notification_subscriptions(channel_id, event_type)
       select $1, unnest($2::text[])`,
      [channelId, events]
    )
  }
}

/** Serializes the per-scope channel cap check with the channel insert. Team
 * ids are never empty, so the installation-wide scope cannot collide with a
 * team whose id happens to be a word like "global". */
const channelScopeLockKey = (team: string | null) => `notification-channels:${team ?? ''}`

export function registerNotifications(app: Hono, deps: AdminDeps) {
  const network = () => deps.notifications?.network ?? {}
  const testBuckets = new Map<string, { count: number; resetAt: number }>()
  const allowTest = (channelId: string): boolean => {
    const now = Date.now()
    for (const [key, bucket] of testBuckets) if (bucket.resetAt <= now) testBuckets.delete(key)
    const bucket = testBuckets.get(channelId) ?? { count: 0, resetAt: now + TEST_WINDOW_MS }
    bucket.count += 1
    testBuckets.set(channelId, bucket)
    return bucket.count <= TEST_PER_WINDOW
  }

  app.get('/api/v1/notifications/event-types', (c) =>
    c.json({
      data: {
        smtpConfigured: smtpConfigured(deps),
        eventTypes: NOTIFICATION_EVENT_TYPES.map((type) => ({
          type,
          ...NOTIFICATION_EVENTS[type],
        })),
      },
    })
  )

  /** Global channels have no team param; team channels are scoped by it. */
  const scopes: Array<{ base: string; team: (c: Context) => Promise<string | null> }> = [
    { base: '/api/v1/notifications/channels', team: async () => null },
    {
      base: '/api/v1/teams/:teamId/notifications/channels',
      team: async (c) => {
        const id = parse(teamId, c.req.param('teamId'))
        await requireTeam(deps, id)
        return id
      },
    },
  ]

  for (const { base, team: resolveTeam } of scopes) {
    app.get(base, async (c) => {
      const team = await resolveTeam(c)
      const list = await rows(
        deps,
        `${CHANNEL_SELECT} where c.team_id is not distinct from $1 order by c.created_at, c.channel_id`,
        [team]
      )
      return c.json({ data: list.map((r) => mapChannel(deps, r)) })
    })

    app.post(base, async (c) => {
      const team = await resolveTeam(c)
      const body = parse(createNotificationChannelInput, await readJson(c, 64 * 1024))
      const events = assertEvents(team, body.events)
      const id = randomBytes(13).toString('hex').slice(0, 26)
      let secret: string | undefined
      let insert: { sql: string; values: unknown[] }
      if (body.kind !== 'email') {
        const url = await assertWebhookUrl(body.url, network())
        assertChannelUrlShape(body.kind, url)
        secret = body.kind === 'webhook' ? generateWebhookSecret() : undefined
        insert = {
          sql: `insert into plane_notification_channels
                  (channel_id, team_id, kind, name, enabled, url_sealed, secret_sealed)
                values ($1, $2, $3, $4, $5, $6, $7)`,
          values: [
            id,
            team,
            body.kind,
            body.name,
            body.enabled ?? true,
            deps.secrets.encrypt(url.toString(), secretContexts.notificationChannelUrl(id)),
            secret
              ? deps.secrets.encrypt(secret, secretContexts.notificationChannelSecret(id))
              : null,
          ],
        }
      } else {
        assertSmtp(deps)
        insert = {
          sql: `insert into plane_notification_channels
                  (channel_id, team_id, kind, name, enabled, recipients)
                values ($1, $2, 'email', $3, $4, $5)`,
          values: [id, team, body.name, body.enabled ?? true, assertRecipients(body.recipients)],
        }
      }
      // The cap check, the channel row and its subscriptions commit together
      // under one scope lock: a burst of concurrent creates cannot all pass a
      // stale count, and a failure after the insert cannot leave a channel
      // persisted with no events.
      await withAdvisoryLocks(deps, [channelScopeLockKey(team)], async (client) => {
        await client.query('begin')
        try {
          const [{ count } = { count: 0 }] = await rows(
            client,
            'select count(*)::int as count from plane_notification_channels where team_id is not distinct from $1',
            [team]
          )
          if (Number(count) >= MAX_CHANNELS_PER_SCOPE) {
            throw new OfControlError(
              409,
              `at most ${MAX_CHANNELS_PER_SCOPE} notification channels per scope`
            )
          }
          await client.query(insert.sql, insert.values)
          await replaceSubscriptions(client, id, events)
          await client.query('commit')
        } catch (error) {
          await client.query('rollback').catch(() => {})
          throw error
        }
      })
      // Audit (via auditMiddleware): never the URL, recipients or secret.
      auditHint(c, { resourceId: id, details: { kind: body.kind, name: body.name, events } })
      const channel = mapChannel(deps, await loadChannel(deps, team, id))
      // The signing secret is returned exactly once; only its sealed form is stored.
      return c.json({ data: secret ? { ...channel, secret } : channel }, 201)
    })

    app.get(`${base}/:channelId`, async (c) => {
      const team = await resolveTeam(c)
      return c.json({
        data: mapChannel(deps, await loadChannel(deps, team, c.req.param('channelId'))),
      })
    })

    app.patch(`${base}/:channelId`, async (c) => {
      const team = await resolveTeam(c)
      const current = await loadChannel(deps, team, c.req.param('channelId'))
      const body = parse(patchNotificationChannelInput, await readJson(c, 64 * 1024))
      const id = String(current.channel_id)
      if (body.url !== undefined && !isUrlChannelKind(String(current.kind))) {
        throw new OfControlError(400, 'url does not apply to email channels')
      }
      if (body.recipients !== undefined && current.kind !== 'email') {
        throw new OfControlError(400, 'recipients apply to email channels only')
      }
      const events = body.events === undefined ? undefined : assertEvents(team, body.events)
      let urlSealed: string | null = null
      if (body.url !== undefined) {
        const parsed = await assertWebhookUrl(body.url, network())
        assertChannelUrlShape(String(current.kind) as UrlChannelKind, parsed)
        urlSealed = deps.secrets.encrypt(
          parsed.toString(),
          secretContexts.notificationChannelUrl(id)
        )
      }
      const recipients = body.recipients === undefined ? null : assertRecipients(body.recipients)
      // The target and the event set commit together: a failure after the
      // channel update must not leave a new URL/name with the old events
      // while the client is told the patch failed.
      await withTransaction(deps, async (db) => {
        await rows(
          db,
          `update plane_notification_channels set
             name = coalesce($2, name),
             enabled = coalesce($3, enabled),
             url_sealed = coalesce($4, url_sealed),
             recipients = coalesce($5, recipients),
             updated_at = now()
           where channel_id = $1`,
          [id, body.name ?? null, body.enabled ?? null, urlSealed, recipients]
        )
        if (events !== undefined) await replaceSubscriptions(db, id, events)
      })
      auditHint(c, {
        details: {
          kind: String(current.kind),
          changed: Object.keys(body).filter((key) => body[key as keyof typeof body] !== undefined),
          ...(events === undefined ? {} : { events }),
          ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
        },
      })
      return c.json({ data: mapChannel(deps, await loadChannel(deps, team, id)) })
    })

    app.delete(`${base}/:channelId`, async (c) => {
      const team = await resolveTeam(c)
      const current = await loadChannel(deps, team, c.req.param('channelId'))
      await rows(deps, 'delete from plane_notification_channels where channel_id=$1', [
        current.channel_id,
      ])
      auditHint(c, { details: { kind: String(current.kind), name: String(current.name) } })
      return c.json({ data: { id: String(current.channel_id), deleted: true } })
    })

    app.post(`${base}/:channelId/rotate-secret`, async (c) => {
      const team = await resolveTeam(c)
      const current = await loadChannel(deps, team, c.req.param('channelId'))
      if (current.kind !== 'webhook') {
        throw new OfControlError(400, 'only generic webhook channels have a signing secret')
      }
      const secret = generateWebhookSecret()
      await rows(
        deps,
        'update plane_notification_channels set secret_sealed=$2, updated_at=now() where channel_id=$1',
        [
          current.channel_id,
          deps.secrets.encrypt(
            secret,
            secretContexts.notificationChannelSecret(String(current.channel_id))
          ),
        ]
      )
      auditHint(c, { details: { kind: 'webhook' } })
      return c.json({ data: { id: String(current.channel_id), secret } })
    })

    app.post(`${base}/:channelId/reveal-secret`, async (c) => {
      const team = await resolveTeam(c)
      const current = await loadChannel(deps, team, c.req.param('channelId'))
      if (current.kind !== 'webhook') {
        throw new OfControlError(400, 'only generic webhook channels have a signing secret')
      }
      let secret: string
      try {
        secret = deps.secrets.decrypt(
          String(current.secret_sealed ?? ''),
          secretContexts.notificationChannelSecret(String(current.channel_id))
        )
      } catch {
        throw new OfControlError(
          409,
          'The stored signing secret cannot be decrypted; rotate it to recover the channel',
          'OF_NOTIFICATION_SECRET_UNAVAILABLE'
        )
      }
      // The response deliberately carries secret material, but audit details
      // never do: the middleware records this secret-bearing read by route.
      auditHint(c, { details: { kind: 'webhook' } })
      return c.json({ data: { id: String(current.channel_id), secret } })
    })

    app.post(`${base}/:channelId/test`, async (c) => {
      const team = await resolveTeam(c)
      const current = await loadChannel(deps, team, c.req.param('channelId'))
      await readJsonOrEmpty(c, 1024)
      if (current.kind === 'email') assertSmtp(deps)
      const id = String(current.channel_id)
      if (!allowTest(id)) {
        throw new OfControlError(429, 'too many test notifications for this channel; wait a minute')
      }
      const result = await sendTestNotification(
        { pool: deps.pool, secrets: deps.secrets, notifications: deps.notifications },
        id,
        team
      )
      return c.json({
        data: {
          deliveryId: result.deliveryId,
          ok: result.ok,
          statusCode: result.statusCode ?? null,
          error: result.error ?? null,
        },
      })
    })

    app.get(`${base}/:channelId/deliveries`, async (c) => {
      const team = await resolveTeam(c)
      const current = await loadChannel(deps, team, c.req.param('channelId'))
      const list = await rows(
        deps,
        `select id::text as id, event_type, event_id, status, attempts, max_attempts,
                last_status_code, last_error, next_attempt_at, created_at, delivered_at
           from plane_notification_deliveries where channel_id=$1
          order by created_at desc, id desc limit 50`,
        [current.channel_id]
      )
      const iso = (v: unknown) => (v == null ? null : new Date(String(v)).toISOString())
      return c.json({
        data: list.map((r) => ({
          id: `dlv_${String(r.id)}`,
          eventType: String(r.event_type),
          eventId: String(r.event_id),
          status: String(r.status),
          attempts: Number(r.attempts),
          maxAttempts: Number(r.max_attempts),
          lastStatusCode: r.last_status_code == null ? null : Number(r.last_status_code),
          lastError: r.last_error == null ? null : String(r.last_error),
          nextAttemptAt: r.status === 'pending' ? iso(r.next_attempt_at) : null,
          createdAt: iso(r.created_at),
          deliveredAt: iso(r.delivered_at),
        })),
      })
    })
  }
}
