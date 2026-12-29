/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import {
  enqueueNotification,
  runNotificationRound,
  type NotificationsConfig,
} from './notifications/outbox.js'
import { sweepStuckJobs } from './jobSweeper.js'
import { BACKUP_LEASE_EXPIRED_ERROR } from './backupLeases.js'
import { alertNotifier, checkQuotaThresholds } from './notifications/evaluators.js'
import {
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  verifyWebhookSignature,
} from './notifications/webhook.js'
import type { SmtpConfig } from './notifications/email.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'notify-admin-token-0123456789abcdef0000'
const BACKUP = 'notify-backup-token-0123456789abcdef000'
const TEAM_A = 'notify-a'
const TEAM_B = 'notify-b'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('notifications e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let strictApp: ReturnType<typeof createApp>
  let server: Server
  let base = ''
  let status = 204
  const received: Array<{ path: string; headers: IncomingMessage['headers']; body: string }> = []
  const mails: Array<{ to: string[]; subject: string; text: string }> = []
  const secrets = createSecretsCipher('notify-secrets-key-test-000000000000001')
  const smtp: SmtpConfig = {
    host: 'smtp.invalid',
    port: 587,
    secure: false,
    requireTls: true,
    from: 'ops@example.com',
    pass: 'smtp-pass-should-never-leak',
  }
  const config: NotificationsConfig = {
    smtp,
    network: {
      allowHttp: true,
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      addressGuard: () => true,
    },
    emailSender: async (_cfg, message) => {
      mails.push(message)
    },
  }
  const deps = () => ({ pool, secrets, notifications: config })
  const admin = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }

  async function call(target: typeof app, method: string, path: string, body?: unknown) {
    const res = await target.request(path, {
      method,
      headers: admin,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json().catch(() => null)) as any }
  }
  const api = (method: string, path: string, body?: unknown) => call(app, method, path, body)

  let hold: ((send: (code: number) => void) => void) | undefined
  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    const common = {
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      signing: resolvePlaneSigningKey('notify-signing-secret-test-000000000001'),
      secrets,
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
    }
    app = createApp({ ...common, backupToken: BACKUP, notifications: config })
    strictApp = createApp(common)
    for (const team of [TEAM_A, TEAM_B]) {
      await pool.query(
        `insert into plane_teams (team_id, name) values ($1,$1) on conflict do nothing`,
        [team]
      )
    }
    server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        received.push({
          path: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
        if (hold) {
          const next = hold
          hold = undefined
          next((code) => res.writeHead(code).end())
          return
        }
        res.writeHead(status).end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://hooks.test:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    server?.closeAllConnections()
    await new Promise((resolve) => server?.close(resolve))
    await pool?.end()
  })

  beforeEach(async () => {
    await pool.query('delete from plane_notification_channels')
    received.length = 0
    mails.length = 0
    status = 204
  })

  const teamChannels = (team: string) => `/api/v1/teams/${team}/notifications/channels`
  const globalChannels = '/api/v1/notifications/channels'

  it('manages channels: recoverable secret, masked URL, scope-checked events', async () => {
    const types = await api('GET', '/api/v1/notifications/event-types')
    expect(types.body.data.smtpConfigured).toBe(true)
    expect(types.body.data.eventTypes.map((e: any) => e.type)).toContain('upgrade.failed')
    expect(types.body.data.eventTypes.map((e: any) => e.type)).toContain('container.build.failed')

    const created = await api('POST', teamChannels(TEAM_A), {
      kind: 'webhook',
      name: 'deploys',
      url: `${base}/hook?token=abc`,
      events: ['deploy.failed', 'deploy.succeeded'],
    })
    expect(created.status).toBe(201)
    expect(created.body.data.secret).toMatch(/^whsec_/)
    expect(created.body.data.url).toBe(`${base}/hook?…`)
    const id = created.body.data.id
    const stored = await pool.query(
      'select url_sealed, secret_sealed from plane_notification_channels where channel_id=$1',
      [id]
    )
    expect(stored.rows[0].url_sealed).toMatch(/^enc:v2:/)
    expect(stored.rows[0].secret_sealed).toMatch(/^enc:v2:/)

    const listed = await api('GET', teamChannels(TEAM_A))
    expect(listed.body.data).toHaveLength(1)
    expect(JSON.stringify(listed.body)).not.toContain('whsec_')
    expect(JSON.stringify(listed.body)).not.toContain('token=abc')

    // Installation-wide events are not subscribable by a team channel.
    const wrongScope = await api('POST', teamChannels(TEAM_A), {
      kind: 'webhook',
      name: 'x',
      url: `${base}/x`,
      events: ['backup.failed'],
    })
    expect(wrongScope.status).toBe(400)
    expect(
      (
        await api('POST', teamChannels(TEAM_A), {
          kind: 'webhook',
          name: 'x',
          url: `${base}/x`,
          events: ['nope'],
        })
      ).status
    ).toBe(400)

    const patched = await api('PATCH', `${teamChannels(TEAM_A)}/${id}`, {
      enabled: false,
      events: ['deploy.failed'],
    })
    expect(patched.body.data).toMatchObject({ enabled: false, events: ['deploy.failed'] })
    const revealed = await api('POST', `${teamChannels(TEAM_A)}/${id}/reveal-secret`)
    expect(revealed.status).toBe(200)
    expect(revealed.body.data).toEqual({ id, secret: created.body.data.secret })
    // Simulate a dropped rotate response: the new sealed secret is committed,
    // but the caller only learns it through the authorized recovery read.
    const rotated = await api('POST', `${teamChannels(TEAM_A)}/${id}/rotate-secret`)
    expect(rotated.body.data.secret).not.toBe(created.body.data.secret)
    const revealedAgain = await api('POST', `${teamChannels(TEAM_A)}/${id}/reveal-secret`)
    expect(revealedAgain.body.data.secret).toBe(rotated.body.data.secret)
    expect((await api('GET', `${teamChannels(TEAM_B)}/${id}`)).status).toBe(404)
    expect((await api('GET', `${globalChannels}/${id}`)).status).toBe(404)
    expect((await api('DELETE', `${teamChannels(TEAM_A)}/${id}`)).status).toBe(200)
    expect((await api('GET', `${teamChannels(TEAM_A)}/${id}`)).status).toBe(404)
    expect((await api('GET', teamChannels('notify-missing'))).status).toBe(404)

    // Every channel mutation lands in the platform audit log, without the
    // URL (which may carry a token) or the signing secret.
    const audit = await pool.query(
      `select action, outcome, team_id, resource_id, details::text as details
         from plane_audit_events
        where resource_kind like 'notification%' and resource_id like $1
        order by id`,
      [`${id}%`]
    )
    expect(audit.rows.map((r) => r.action)).toEqual([
      'notification.channel.create',
      'notification.channel.update',
      'notification.channel.reveal_secret',
      'notification.channel.rotate_secret',
      'notification.channel.reveal_secret',
      'notification.channel.delete',
    ])
    expect(audit.rows.every((r) => r.team_id === TEAM_A && r.outcome === 'success')).toBe(true)
    expect(JSON.parse(audit.rows[0].details)).toMatchObject({
      kind: 'webhook',
      events: ['deploy.failed', 'deploy.succeeded'],
    })
    const auditText = JSON.stringify(audit.rows)
    expect(auditText).not.toContain('whsec_')
    expect(auditText).not.toContain('token=abc')
    expect(auditText).not.toContain(created.body.data.secret)
    expect(auditText).not.toContain(rotated.body.data.secret)
  })

  it('reports an unreadable webhook secret and lets rotation recover the channel', async () => {
    const channelId = randomBytes(13).toString('hex').slice(0, 26)
    await pool.query(
      `insert into plane_notification_channels
         (channel_id, team_id, kind, name, url_sealed, secret_sealed)
       values ($1,$2,'webhook','unreadable secret',$3,'enc:v1:not-a-valid-envelope')`,
      [
        channelId,
        TEAM_A,
        secrets.encrypt(
          'https://1.1.1.1/unreadable-secret',
          secretContexts.notificationChannelUrl(channelId)
        ),
      ]
    )
    try {
      const reveal = await api('POST', `${teamChannels(TEAM_A)}/${channelId}/reveal-secret`)
      expect(reveal.status).toBe(409)
      expect(reveal.body.error.code).toBe('OF_NOTIFICATION_SECRET_UNAVAILABLE')
      expect(JSON.stringify(reveal.body)).not.toContain('not-a-valid-envelope')

      const rotated = await api('POST', `${teamChannels(TEAM_A)}/${channelId}/rotate-secret`)
      expect(rotated.status).toBe(200)
      const recovered = await api('POST', `${teamChannels(TEAM_A)}/${channelId}/reveal-secret`)
      expect(recovered.body.data.secret).toBe(rotated.body.data.secret)
    } finally {
      await pool.query('delete from plane_notification_channels where channel_id=$1', [channelId])
    }
  })

  it('production policy rejects private webhook targets and email without SMTP', async () => {
    for (const target of [
      'http://example.com/hook',
      'https://127.0.0.1/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/hook',
      'https://localhost/hook',
      'https://user:pw@example.com/hook',
    ]) {
      const res = await call(strictApp, 'POST', teamChannels(TEAM_A), {
        kind: 'webhook',
        name: 'x',
        url: target,
        events: [],
      })
      expect(res.status, target).toBe(400)
    }
    const slack = await call(strictApp, 'POST', teamChannels(TEAM_A), {
      kind: 'slack',
      name: 'x',
      url: 'https://127.0.0.1/services/T/B/secret',
      events: [],
    })
    expect(slack.status).toBe(400)
    const email = await call(strictApp, 'POST', teamChannels(TEAM_A), {
      kind: 'email',
      name: 'oncall',
      recipients: ['oncall@example.com'],
      events: ['deploy.failed'],
    })
    expect(email.status).toBe(400)
    expect(email.body.error.code ?? JSON.stringify(email.body)).toContain('SMTP')
  })

  it('sends a signed test delivery and records it', async () => {
    const created = await api('POST', globalChannels, {
      kind: 'webhook',
      name: 'ops',
      url: `${base}/ops`,
      events: ['backup.failed'],
    })
    const id = created.body.data.id
    const test = await api('POST', `${globalChannels}/${id}/test`)
    expect(test.body.data).toMatchObject({ ok: true, statusCode: 204 })
    const got = received[0]!
    expect(got.path).toBe('/ops')
    expect(
      verifyWebhookSignature(
        created.body.data.secret,
        String(got.headers[SIGNATURE_HEADER]),
        String(got.headers[TIMESTAMP_HEADER]),
        got.body
      )
    ).toBe(true)
    expect(JSON.parse(got.body)).toMatchObject({ type: 'test', teamId: null })
    const deliveries = await api('GET', `${globalChannels}/${id}/deliveries`)
    expect(deliveries.body.data[0]).toMatchObject({ eventType: 'test', status: 'delivered' })

    const email = await api('POST', globalChannels, {
      kind: 'email',
      name: 'oncall',
      recipients: ['oncall@example.com'],
      events: ['backup.failed'],
    })
    expect(email.status).toBe(201)
    const mailTest = await api('POST', `${globalChannels}/${email.body.data.id}/test`)
    expect(mailTest.body.data.ok).toBe(true)
    expect(mails[0]!.to).toEqual(['oncall@example.com'])

    // Rate limit: a handful per minute per channel.
    let limited = 0
    for (let i = 0; i < 6; i++) {
      if ((await api('POST', `${globalChannels}/${id}/test`)).status === 429) limited++
    }
    expect(limited).toBeGreaterThan(0)
  })

  it('manages Slack channels and posts Slack-shaped unsigned messages', async () => {
    const created = await api('POST', globalChannels, {
      kind: 'slack',
      name: 'slack-ops',
      url: `${base}/services/T000/B000/slack-secret`,
      events: ['backup.failed'],
    })
    expect(created.status).toBe(201)
    expect(created.body.data.kind).toBe('slack')
    expect('secret' in created.body.data).toBe(false)
    expect(created.body.data.url).toBe(`${base}/…`)
    expect(JSON.stringify(created.body)).not.toContain('slack-secret')
    const id = created.body.data.id
    const stored = await pool.query(
      'select url_sealed, secret_sealed from plane_notification_channels where channel_id=$1',
      [id]
    )
    expect(stored.rows[0].url_sealed).toMatch(/^enc:v2:/)
    expect(stored.rows[0].secret_sealed).toBeNull()

    const patched = await api('PATCH', `${globalChannels}/${id}`, {
      url: `${base}/services/T111/B111/new-slack-secret`,
    })
    expect(patched.status).toBe(200)
    expect(patched.body.data.url).toBe(`${base}/…`)
    expect(JSON.stringify(patched.body)).not.toContain('new-slack-secret')
    expect((await api('POST', `${globalChannels}/${id}/rotate-secret`)).status).toBe(400)
    expect((await api('POST', `${globalChannels}/${id}/reveal-secret`)).status).toBe(400)

    const test = await api('POST', `${globalChannels}/${id}/test`)
    expect(test.body.data).toMatchObject({ ok: true, statusCode: 204 })
    const got = received[0]!
    expect(got.path).toBe('/services/T111/B111/new-slack-secret')
    expect(got.headers[SIGNATURE_HEADER]).toBeUndefined()
    expect(got.headers[TIMESTAMP_HEADER]).toBeUndefined()
    const slack = JSON.parse(got.body)
    expect(slack.text).toContain('OpenFlare test')
    expect(slack.blocks[0]).toMatchObject({
      type: 'header',
      text: { type: 'plain_text', text: 'OpenFlare: Test notification' },
    })
    expect(slack.blocks.at(-1)).toMatchObject({ type: 'context' })
    expect(JSON.stringify(slack)).toContain('installation-wide')

    const listed = await api('GET', globalChannels)
    expect(JSON.stringify(listed.body)).not.toContain('new-slack-secret')
    expect(JSON.stringify(listed.body)).not.toContain('slack-secret')
  })

  it('manages Discord channels and posts mention-safe unsigned embeds', async () => {
    const created = await api('POST', globalChannels, {
      kind: 'discord',
      name: 'discord-ops',
      url: `${base}/api/webhooks/123/discord-secret`,
      events: ['backup.failed'],
    })
    expect(created.status).toBe(201)
    expect(created.body.data.kind).toBe('discord')
    expect('secret' in created.body.data).toBe(false)
    expect(created.body.data.url).toBe(`${base}/…`)
    expect(JSON.stringify(created.body)).not.toContain('discord-secret')
    const id = created.body.data.id
    const stored = await pool.query(
      'select url_sealed, secret_sealed from plane_notification_channels where channel_id=$1',
      [id]
    )
    expect(stored.rows[0].url_sealed).toMatch(/^enc:v2:/)
    expect(stored.rows[0].secret_sealed).toBeNull()

    const patched = await api('PATCH', `${globalChannels}/${id}`, {
      url: `${base}/api/webhooks/456/new-discord-secret`,
    })
    expect(patched.status).toBe(200)
    expect(patched.body.data.url).toBe(`${base}/…`)
    expect(JSON.stringify(patched.body)).not.toContain('new-discord-secret')
    expect((await api('POST', `${globalChannels}/${id}/rotate-secret`)).status).toBe(400)

    const test = await api('POST', `${globalChannels}/${id}/test`)
    expect(test.body.data).toMatchObject({ ok: true, statusCode: 204 })
    const got = received[0]!
    expect(got.path).toBe('/api/webhooks/456/new-discord-secret?wait=true')
    expect(got.headers[SIGNATURE_HEADER]).toBeUndefined()
    expect(got.headers[TIMESTAMP_HEADER]).toBeUndefined()
    const discord = JSON.parse(got.body)
    expect(discord.username).toBe('OpenFlare')
    expect(discord.allowed_mentions).toEqual({ parse: [] })
    expect(discord.content).toContain('OpenFlare test')
    expect(discord.embeds[0]).toMatchObject({
      title: 'OpenFlare: Test notification',
      color: 0x2563eb,
    })
    expect(JSON.stringify(discord)).toContain('installation-wide')

    const listed = await api('GET', globalChannels)
    expect(JSON.stringify(listed.body)).not.toContain('new-discord-secret')
    expect(JSON.stringify(listed.body)).not.toContain('discord-secret')
  })

  it('manages Gotify channels and posts Gotify-shaped unsigned messages', async () => {
    const created = await api('POST', globalChannels, {
      kind: 'gotify',
      name: 'gotify-ops',
      url: `${base}/message?token=gotify-secret-token`,
      events: ['backup.failed'],
    })
    expect(created.status).toBe(201)
    expect(created.body.data.kind).toBe('gotify')
    expect('secret' in created.body.data).toBe(false)
    expect(created.body.data.url).toBe(`${base}/…?…`)
    expect(JSON.stringify(created.body)).not.toContain('gotify-secret-token')
    const id = created.body.data.id
    expect((await api('POST', `${globalChannels}/${id}/rotate-secret`)).status).toBe(400)
    expect((await api('POST', `${globalChannels}/${id}/test`)).body.data).toMatchObject({
      ok: true,
      statusCode: 204,
    })
    const got = received[0]!
    expect(got.path).toBe('/message?token=gotify-secret-token')
    expect(got.headers[SIGNATURE_HEADER]).toBeUndefined()
    const body = JSON.parse(got.body)
    expect(body).toMatchObject({ title: 'OpenFlare: Test notification', priority: 2 })
    expect(body.message).toContain('installation-wide')
    expect(JSON.stringify((await api('GET', globalChannels)).body)).not.toContain(
      'gotify-secret-token'
    )
  })

  it('manages Telegram channels and lifts chat_id into the sendMessage body', async () => {
    const canonical = `${base}/bot123456:telegram-secret-token/sendMessage?chat_id=-100999`
    const created = await api('POST', globalChannels, {
      kind: 'telegram',
      name: 'tg-ops',
      url: canonical,
      events: ['backup.failed'],
    })
    expect(created.status).toBe(201)
    expect(created.body.data.url).toBe(`${base}/bot…/sendMessage?…`)
    expect(JSON.stringify(created.body)).not.toContain('telegram-secret-token')
    expect(JSON.stringify(created.body)).not.toContain('-100999')

    // Shape validation: missing chat_id, wrong API method.
    for (const bad of [
      `${base}/bot123456:telegram-secret-token/sendMessage`,
      `${base}/bot123456:telegram-secret-token/getUpdates?chat_id=-100999`,
    ]) {
      const rejected = await api('POST', globalChannels, {
        kind: 'telegram',
        name: 'tg-bad',
        url: bad,
        events: ['backup.failed'],
      })
      expect(rejected.status).toBe(400)
    }

    const id = created.body.data.id
    expect((await api('POST', `${globalChannels}/${id}/test`)).body.data).toMatchObject({
      ok: true,
      statusCode: 204,
    })
    const got = received[0]!
    // The query is stripped; chat_id travels inside the JSON body.
    expect(got.path).toBe('/bot123456:telegram-secret-token/sendMessage')
    const body = JSON.parse(got.body)
    expect(body.chat_id).toBe('-100999')
    expect(body.parse_mode).toBe('HTML')
    expect(body.text).toContain('OpenFlare: Test notification')
    expect(body.text).toContain('installation-wide')
  })

  it('manages Pushover channels and lifts credentials into the body', async () => {
    const canonical = `${base}/1/messages.json?token=pushover-app-token-000000000&user=pushover-user-key-0000000000`
    const created = await api('POST', globalChannels, {
      kind: 'pushover',
      name: 'push-ops',
      url: canonical,
      events: ['backup.failed'],
    })
    expect(created.status).toBe(201)
    expect(created.body.data.url).toBe(`${base}/1/messages.json?…`)
    expect(JSON.stringify(created.body)).not.toContain('pushover-app-token')

    const missing = await api('POST', globalChannels, {
      kind: 'pushover',
      name: 'push-bad',
      url: `${base}/1/messages.json?token=only-token`,
      events: ['backup.failed'],
    })
    expect(missing.status).toBe(400)

    const id = created.body.data.id
    expect((await api('POST', `${globalChannels}/${id}/test`)).body.data).toMatchObject({
      ok: true,
    })
    const got = received[0]!
    expect(got.path).toBe('/1/messages.json')
    const body = JSON.parse(got.body)
    expect(body.token).toBe('pushover-app-token-000000000')
    expect(body.user).toBe('pushover-user-key-0000000000')
    expect(body.title).toBe('OpenFlare: Test notification')
    expect(body.priority).toBe(-1)
  })

  it('manages ntfy channels and publishes JSON at the server root', async () => {
    const created = await api('POST', globalChannels, {
      kind: 'ntfy',
      name: 'ntfy-ops',
      url: `${base}/secret-topic?auth=ntfy-auth-secret`,
      events: ['backup.failed'],
    })
    expect(created.status).toBe(201)
    expect(created.body.data.url).toBe(`${base}/…`)
    expect(JSON.stringify(created.body)).not.toContain('secret-topic')

    for (const bad of [`${base}/`, `${base}/a/b`]) {
      const rejected = await api('POST', globalChannels, {
        kind: 'ntfy',
        name: 'ntfy-bad',
        url: bad,
        events: ['backup.failed'],
      })
      expect(rejected.status).toBe(400)
    }

    const id = created.body.data.id
    expect((await api('POST', `${globalChannels}/${id}/test`)).body.data).toMatchObject({
      ok: true,
    })
    const got = received[0]!
    // JSON publish goes to the server root; the auth query rides along.
    expect(got.path).toBe('/?auth=ntfy-auth-secret')
    const body = JSON.parse(got.body)
    expect(body.topic).toBe('secret-topic')
    expect(body.title).toBe('OpenFlare: Test notification')
    expect(body.priority).toBe(2)
    expect(body.tags).toEqual(['information_source'])
  })

  it('manages Lark channels and posts lark-shaped text messages', async () => {
    const created = await api('POST', globalChannels, {
      kind: 'lark',
      name: 'lark-ops',
      url: `${base}/open-apis/bot/v2/hook/lark-secret-token`,
      events: ['backup.failed'],
    })
    expect(created.status).toBe(201)
    expect(created.body.data.url).toBe(`${base}/…`)
    const id = created.body.data.id
    expect((await api('POST', `${globalChannels}/${id}/test`)).body.data).toMatchObject({
      ok: true,
    })
    const body = JSON.parse(received[0]!.body)
    expect(body.msg_type).toBe('text')
    expect(body.content.text).toContain('OpenFlare: Test notification')
    expect(body.content.text).toContain('installation-wide')
  })

  it('manages Mattermost channels and posts slack-shaped markdown', async () => {
    const created = await api('POST', globalChannels, {
      kind: 'mattermost',
      name: 'mm-ops',
      url: `${base}/hooks/mattermost-secret-token`,
      events: ['backup.failed'],
    })
    expect(created.status).toBe(201)
    const id = created.body.data.id
    expect((await api('POST', `${globalChannels}/${id}/test`)).body.data).toMatchObject({
      ok: true,
    })
    expect(received[0]!.path).toBe('/hooks/mattermost-secret-token')
    const body = JSON.parse(received[0]!.body)
    expect(body.username).toBe('OpenFlare')
    expect(body.text).toContain('**OpenFlare: Test notification**')
    expect(body.text).toContain('installation-wide')

    // kind patch rules: url applies to url channels, recipients stay email-only.
    const patched = await api('PATCH', `${globalChannels}/${id}`, {
      url: `${base}/hooks/mattermost-rotated-token`,
    })
    expect(patched.status).toBe(200)
    expect((await api('POST', `${globalChannels}/${id}/test`)).body.data).toMatchObject({
      ok: true,
    })
    expect(received[1]!.path).toBe('/hooks/mattermost-rotated-token')
    const recipients = await api('PATCH', `${globalChannels}/${id}`, {
      recipients: ['a@example.com'],
    })
    expect(recipients.status).toBe(400)
  })

  it.each([200, 400])(
    'ignores a late HTTP %i after another sender reclaims the lease',
    async (oldCode) => {
      await api('POST', globalChannels, {
        kind: 'webhook',
        name: 'race',
        url: `${base}/race`,
        events: ['deploy.failed'],
      })
      await enqueueNotification(pool, {
        type: 'deploy.failed',
        teamId: TEAM_A,
        title: 'Race',
        summary: 'outbox',
      })
      const holdNext = () =>
        new Promise<(code: number) => void>((resolve) => {
          hold = resolve
        })
      const a = holdNext()
      const first = runNotificationRound(deps())
      const releaseA = await a
      await pool.query(
        "update plane_notification_deliveries set lease_expires_at=now()-interval '1 minute' where status='sending'"
      )
      const b = holdNext()
      const second = runNotificationRound(deps())
      const releaseB = await b
      releaseA(oldCode)
      expect(await first).toMatchObject({ stale: 1, delivered: 0, failed: 0, retrying: 0 })
      releaseB(oldCode === 200 ? 400 : 200)
      expect(await second).toMatchObject({
        stale: 0,
        delivered: oldCode === 200 ? 0 : 1,
        failed: oldCode === 200 ? 1 : 0,
      })
      expect(
        (await pool.query('select status,attempts from plane_notification_deliveries')).rows
      ).toEqual([{ attempts: 2, status: oldCode === 200 ? 'failed' : 'delivered' }])
    }
  )

  it('fans out by team and subscription, dedupes, retries and terminates', async () => {
    const mk = async (path: string, name: string, events: string[]) =>
      (await api('POST', path, { kind: 'webhook', name, url: `${base}/${name}`, events })).body.data
        .id as string
    const a = await mk(teamChannels(TEAM_A), 'a', ['deploy.failed'])
    await mk(teamChannels(TEAM_B), 'b', ['deploy.failed'])
    const g = await mk(globalChannels, 'g', ['deploy.failed'])
    await mk(globalChannels, 'unsubscribed', ['backup.failed'])

    const event = {
      type: 'deploy.failed' as const,
      teamId: TEAM_A,
      title: 'Deployment failed',
      summary: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789 leaked in log',
      dedupeKey: 'deploy:x:FAILED',
    }
    expect(await enqueueNotification(pool, event)).toBe(2)
    expect(await enqueueNotification(pool, event)).toBe(0)

    const round = await runNotificationRound(deps())
    expect(round).toMatchObject({ claimed: 2, delivered: 2 })
    expect(received.map((r) => r.path).sort()).toEqual(['/a', '/g'])
    expect(received.map((r) => r.body).join()).not.toContain('ghp_abcdefghijklmnop')

    // 503 is retryable: back to pending with a future attempt time.
    status = 503
    await enqueueNotification(pool, { ...event, dedupeKey: 'deploy:y:FAILED' })
    await runNotificationRound(deps())
    const pending = await pool.query(
      `select status, attempts, next_attempt_at > now() as later, last_status_code
         from plane_notification_deliveries where channel_id=$1 and dedupe_key='deploy:y:FAILED'`,
      [a]
    )
    expect(pending.rows[0]).toMatchObject({
      status: 'pending',
      attempts: 1,
      later: true,
      last_status_code: 503,
    })

    // Exhausting attempts is terminal.
    await pool.query(
      `update plane_notification_deliveries set attempts=max_attempts-1, next_attempt_at=now()
        where dedupe_key='deploy:y:FAILED'`
    )
    await runNotificationRound(deps())
    const failed = await pool.query(
      `select status from plane_notification_deliveries where dedupe_key='deploy:y:FAILED'`
    )
    expect(failed.rows.map((r) => r.status)).toEqual(['failed', 'failed'])

    // 4xx is permanent on the first attempt.
    status = 410
    await enqueueNotification(pool, { ...event, dedupeKey: 'deploy:z:FAILED' })
    await runNotificationRound(deps())
    const gone = await pool.query(
      `select status, attempts from plane_notification_deliveries where channel_id=$1 and dedupe_key='deploy:z:FAILED'`,
      [g]
    )
    expect(gone.rows[0]).toMatchObject({ status: 'failed', attempts: 1 })

    // A crashed sender's expired lease is reclaimed; stale pending rows expire.
    status = 204
    await enqueueNotification(pool, { ...event, dedupeKey: 'deploy:w:FAILED' })
    await pool.query(
      `update plane_notification_deliveries
          set status='sending', attempts=1, lease_expires_at=now() - interval '1 minute'
        where dedupe_key='deploy:w:FAILED' and channel_id=$1`,
      [a]
    )
    await pool.query(
      `update plane_notification_deliveries set created_at=now() - interval '2 days'
        where dedupe_key='deploy:w:FAILED' and channel_id=$1`,
      [g]
    )
    // Stuck rows are resolved by the B5 job sweeper, not only by the loop.
    const sweep = await sweepStuckJobs(pool)
    expect(sweep.notifications.reclaimed).toBeGreaterThanOrEqual(1)
    expect(sweep.notifications.expired).toBeGreaterThanOrEqual(1)
    const swept = await pool.query(
      `select channel_id, status from plane_notification_deliveries where dedupe_key='deploy:w:FAILED'`
    )
    const byChannel = Object.fromEntries(swept.rows.map((r) => [r.channel_id, r.status]))
    expect(byChannel[a]).toBe('pending')
    expect(byChannel[g]).toBe('failed')

    // Disabled channels receive nothing new.
    await api('PATCH', `${teamChannels(TEAM_A)}/${a}`, { enabled: false })
    expect(await enqueueNotification(pool, { ...event, dedupeKey: 'deploy:v:FAILED' })).toBe(1)
  })

  it('emits backup.failed from the backup runner report with credentials scrubbed', async () => {
    const created = await api('POST', globalChannels, {
      kind: 'webhook',
      name: 'backups',
      url: `${base}/backups`,
      events: ['backup.failed'],
    })
    const destinationSecret = 'dest-secret-key-9f8e7d6c5b4a'
    await pool.query(
      `insert into plane_backup_destinations (id, name, endpoint, bucket, access_key, secret_key)
         values ('notify-dest', 'notify-dest', 'https://s3.example.com', 'b', 'AKIANOTIFYTEST000000', $1)
         on conflict (id) do update set secret_key=excluded.secret_key returning id`,
      [secrets.encrypt(destinationSecret, secretContexts.backupDestinationSecretKey('notify-dest'))]
    )
    const jobId = `notify-job-${Date.now()}`
    await pool.query(`delete from plane_backup_jobs where status in ('pending','running')`)
    await pool.query(
      `insert into plane_backup_jobs (id, kind, status, attempt_count) values ($1,'manual','running',1)`,
      [jobId]
    )
    const res = await app.request(`/api/internal/backup/jobs/${jobId}/complete`, {
      method: 'POST',
      headers: { authorization: `Bearer ${BACKUP}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        outcome: 'failed',
        error: `pg_dump failed; upload to https://AKIANOTIFYTEST000000:${destinationSecret}@s3.example.com refused`,
      }),
    })
    expect(res.status).toBe(200)
    await runNotificationRound(deps())
    const got = received.find((r) => r.path === '/backups')!
    expect(got).toBeDefined()
    const payload = JSON.parse(got.body)
    expect(payload).toMatchObject({ type: 'backup.failed', severity: 'error' })
    expect(got.body).not.toContain(destinationSecret)
    expect(got.body).not.toContain('AKIANOTIFYTEST000000')
    expect(created.status).toBe(201)
    await pool.query(`delete from plane_backup_destinations where id='notify-dest'`)
  })

  it('emits backup.failed once when the job sweeper reaps a backup job', async () => {
    await api('POST', globalChannels, {
      kind: 'webhook',
      name: 'reaped',
      url: `${base}/reaped`,
      events: ['backup.failed'],
    })
    const jobId = `notify-reaped-${Date.now()}`
    await pool.query(`delete from plane_backup_jobs where status in ('pending','running')`)
    // attempt_count at the budget: a first expiry requeues silently, so the
    // terminal reap this test announces is the budget-exhausted one.
    await pool.query(
      `insert into plane_backup_jobs (id, kind, status, started_at, lease_expires_at, attempt_count)
         values ($1,'manual','running', now() - interval '1 hour', now() - interval '1 minute', 2)`,
      [jobId]
    )
    const sweep = await sweepStuckJobs(pool)
    expect(sweep.backups.failedJobIds).toContain(jobId)
    // A second sweep finds nothing new and must not re-announce.
    expect((await sweepStuckJobs(pool)).backups.failedJobIds).not.toContain(jobId)
    const queued = await pool.query(
      `select count(*)::int as n from plane_notification_deliveries where dedupe_key=$1`,
      [`backup:${jobId}`]
    )
    expect(queued.rows[0].n).toBe(1)
    await runNotificationRound(deps())
    const payload = JSON.parse(received.find((r) => r.path === '/reaped')!.body)
    expect(payload).toMatchObject({ type: 'backup.failed', data: { jobId, outcome: 'expired' } })
    expect(payload.summary).toBe(BACKUP_LEASE_EXPIRED_ERROR)
  })

  it('distinguishes a late backup completion in its failure-upload notification', async () => {
    await api('POST', globalChannels, {
      kind: 'webhook',
      name: 'late',
      url: `${base}/late`,
      events: ['backup.failed'],
    })
    const jobId = `notify-late-${Date.now()}`
    await pool.query(`delete from plane_backup_jobs where status in ('pending','running')`)
    // Final attempt, lease already lapsed: the complete handler reaps the
    // row to failed, then accepts the finished backup as a late done report
    // (one upload failed, so a backup.failed notification is due).
    await pool.query(
      `insert into plane_backup_jobs (id, kind, status, started_at, lease_expires_at, attempt_count)
         values ($1,'manual','running', now() - interval '1 hour', now() - interval '1 minute', 2)`,
      [jobId]
    )
    const res = await app.request(`/api/internal/backup/jobs/${jobId}/complete`, {
      method: 'POST',
      headers: { authorization: `Bearer ${BACKUP}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        attemptCount: 2,
        outcome: 'done',
        artifact: {
          file: `openflare-backup-late-${jobId}.tar.gz`,
          bytes: 10,
          sha256: 'a'.repeat(64),
        },
        uploads: [{ destinationId: 'd1', name: 'offsite', status: 'failed', error: 'refused' }],
      }),
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toMatchObject({ completed: true, late: true })
    const row = await pool.query(
      'select status, late, uploads from plane_backup_jobs where id=$1',
      [jobId]
    )
    expect(row.rows[0].status).toBe('done')
    expect(row.rows[0].late).toBe(true)
    expect(row.rows[0].uploads[0]).toMatchObject({ status: 'failed', late: true })

    await runNotificationRound(deps())
    // The reap also notified this channel (plain dedupe key); the late
    // completion announcement is the second delivery on the same path.
    const payload = received
      .filter((r) => r.path === '/late')
      .map((r) => JSON.parse(r.body))
      .find((p) => p.data?.late === true)!
    expect(payload).toMatchObject({
      type: 'backup.failed',
      title: `Backup ${jobId} completed late but 1 upload(s) failed`,
      data: { jobId, outcome: 'done', late: true },
    })
    const queued = await pool.query(
      'select count(*)::int as n from plane_notification_deliveries where dedupe_key=$1',
      [`backup:${jobId}:late`]
    )
    expect(queued.rows[0].n).toBe(1)
  })

  it('maps cell liveness alerts and quota thresholds to events', async () => {
    await api('POST', globalChannels, {
      kind: 'webhook',
      name: 'cells',
      url: `${base}/cells`,
      events: [
        'cell.offline',
        'cell.recovered',
        'host.disk_full',
        'host.disk_recovered',
        'quota.threshold',
      ],
    })
    const notify = alertNotifier(pool)
    const startedAt = Date.now() - 600_000
    await notify({
      rule: 'disk_full',
      subject: 'host:x:/',
      state: 'firing',
      startedAt,
      detail: { mount: '/', ratio: 0.9, threshold: 0.85, level: 'warning' },
    })
    await notify({
      rule: 'disk_critical',
      subject: 'host:x:/',
      state: 'firing',
      startedAt,
      detail: { mount: '/', ratio: 0.97, threshold: 0.95, level: 'critical' },
    })
    await notify({
      rule: 'disk_full',
      subject: 'host:x:/',
      state: 'resolved',
      startedAt,
      detail: { mount: '/', ratio: 0.5, threshold: 0.85, level: 'warning' },
    })
    await notify({
      rule: 'cell_silent',
      subject: 'cell:c1',
      state: 'firing',
      startedAt,
      detail: { cell: 'c1' },
    })
    await notify({
      rule: 'cell_silent',
      subject: 'cell:c1',
      state: 'firing',
      startedAt,
      detail: { cell: 'c1' },
    })
    await notify({
      rule: 'cell_silent',
      subject: 'cell:c1',
      state: 'resolved',
      startedAt,
      detail: { cell: 'c1' },
    })

    await pool.query(
      `insert into plane_team_quotas (team_id, requests_month, cpu_ms_month) values ($1, 1000000000, 100)
       on conflict (team_id) do update set cpu_ms_month=100, requests_month=1000000000`,
      [TEAM_A]
    )
    // Usage only counts from the team's creation; the team was created moments
    // ago, so backdate it to the start of the month before sampling.
    await pool.query(
      `update plane_teams set created_at = date_trunc('month', now()) where team_id=$1`,
      [TEAM_A]
    )
    await pool.query(`delete from plane_team_cpu_usage where team_id=$1`, [TEAM_A])
    await pool.query(
      `insert into plane_team_cpu_usage (team_id, sampled_at, cell_id, cpu_ms) values ($1, now(), 'c1', 85)`,
      [TEAM_A]
    )
    // Evaluate slightly in the future so host/database clock skew cannot hide the sample.
    const later = new Date(Date.now() + 60_000)
    expect(await checkQuotaThresholds(pool, later)).toBe(1)
    expect(await checkQuotaThresholds(pool, later)).toBe(0)

    await runNotificationRound(deps())
    const payloads = received.map((r) => JSON.parse(r.body))
    expect(payloads.map((p) => p.type).sort()).toEqual([
      'cell.offline',
      'cell.recovered',
      'host.disk_full',
      'host.disk_full',
      'host.disk_recovered',
      'quota.threshold',
    ])
    const disk = payloads.filter((p) => p.type.startsWith('host.disk'))
    expect(disk.find((p) => p.title.includes('critically'))).toMatchObject({
      severity: 'error',
      data: { level: 'critical', mount: '/', subject: 'host:x:/' },
    })
    expect(disk.find((p) => p.title.includes('almost full'))).toMatchObject({
      severity: 'warning',
      data: { level: 'warning', mount: '/', subject: 'host:x:/' },
    })
    expect(disk.find((p) => p.title.includes('recovered'))).toMatchObject({
      severity: 'info',
    })
    const quota = payloads.find((p) => p.type === 'quota.threshold')
    expect(quota.data).toMatchObject({ metric: 'cpuMs', level: 80 })
    await pool.query(`delete from plane_team_quotas where team_id=$1`, [TEAM_A])
  })

  it('maps host disk and memory alerts to operator events', async () => {
    await api('POST', globalChannels, {
      kind: 'webhook',
      name: 'hosts',
      url: `${base}/hosts`,
      events: ['host.disk_full', 'host.disk_recovered', 'host.memory_low'],
    })
    const notify = alertNotifier(pool)
    const startedAt = Date.now() - 600_000
    const disk = {
      rule: 'disk_full',
      subject: 'host:local:/',
      startedAt,
      detail: {
        cell: 'local',
        node: 'local',
        mount: '/',
        threshold: 0.9,
        forMs: 600_000,
        ratio: 0.968,
      },
    }
    await notify({ ...disk, state: 'firing' })
    await notify({ ...disk, state: 'firing' })
    await notify({ ...disk, state: 'resolved', detail: { ...disk.detail, ratio: 0.59 } })
    await notify({
      rule: 'mem_low',
      subject: 'host:local:mem',
      state: 'firing',
      startedAt,
      detail: { cell: 'local', node: 'local', threshold: 0.1, forMs: 600_000, ratio: 0.04 },
    })
    // Not subscribed: memory recovery stays out of this channel.
    await notify({
      rule: 'mem_low',
      subject: 'host:local:mem',
      state: 'resolved',
      startedAt,
      detail: { cell: 'local', node: 'local', threshold: 0.1, forMs: 600_000, ratio: 0.3 },
    })
    // Container memory is a team workload signal, not an operator page.
    await notify({
      rule: 'container_mem',
      subject: 'container:x',
      state: 'firing',
      startedAt,
      detail: {},
    })

    await runNotificationRound(deps())
    const payloads = received.filter((r) => r.path === '/hosts').map((r) => JSON.parse(r.body))
    expect(payloads.map((p) => p.type).sort()).toEqual([
      'host.disk_full',
      'host.disk_recovered',
      'host.memory_low',
    ])
    const full = payloads.find((p) => p.type === 'host.disk_full')
    expect(full).toMatchObject({
      severity: 'warning',
      title: 'Disk / on local is almost full',
      data: { host: 'local', mount: '/', subject: 'host:local:/' },
    })
    expect(full.summary).toContain('above 90.0% used for 10 min (now 96.8% used)')
    const recovered = payloads.find((p) => p.type === 'host.disk_recovered')
    expect(recovered.summary).toBe('Disk / on local is back within its threshold (now 59.0% used).')
    const mem = payloads.find((p) => p.type === 'host.memory_low')
    expect(mem).toMatchObject({ severity: 'warning', title: 'Memory on local is running low' })
    const queued = await pool.query(
      'select count(*)::int as n from plane_notification_deliveries where dedupe_key=$1',
      [`host.disk_full:host:local:/:${startedAt}`]
    )
    expect(queued.rows[0].n).toBe(1)
  })

  it('caps concurrent channel creation at the per-scope limit', async () => {
    for (let i = 0; i < 19; i += 1) {
      const created = await api('POST', teamChannels(TEAM_A), {
        kind: 'webhook',
        name: `cap-${i}`,
        url: `${base}/cap-${i}`,
        events: [],
      })
      expect(created.status, created.body?.error?.message).toBe(201)
    }
    // A burst of retries or scripted setup all see the same count; the cap
    // must hold against every one of them, not just the first.
    const burst = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        api('POST', teamChannels(TEAM_A), {
          kind: 'webhook',
          name: `burst-${i}`,
          url: `${base}/burst-${i}`,
          events: [],
        })
      )
    )
    expect(burst.filter((res) => res.status === 201)).toHaveLength(1)
    expect(burst.filter((res) => res.status === 409)).toHaveLength(4)
    const [{ count }] = (
      await pool.query(
        'select count(*)::int as count from plane_notification_channels where team_id=$1',
        [TEAM_A]
      )
    ).rows
    expect(count).toBe(20)
  })

  it('rolls a channel create back when its subscriptions fail', async () => {
    const blocker = 'ofc_notify_sub_block_create'
    await pool.query(`
      create or replace function ${blocker}() returns trigger as $func$
      begin
        if exists (select 1 from plane_notification_channels c
                    where c.channel_id = new.channel_id and c.name = 'atomic-create') then
          raise exception 'ofc injected subscription failure';
        end if;
        return new;
      end;
      $func$ language plpgsql`)
    try {
      await pool.query(
        `create trigger ${blocker} before insert on plane_notification_subscriptions
          for each row execute function ${blocker}()`
      )
      const failed = await api('POST', teamChannels(TEAM_A), {
        kind: 'webhook',
        name: 'atomic-create',
        url: `${base}/atomic`,
        events: ['deploy.failed'],
      })
      expect(failed.status).toBeGreaterThanOrEqual(500)
      // The channel row rolled back with the subscriptions: a retry starts
      // clean instead of leaving a channel that silently receives nothing.
      const [{ count }] = (
        await pool.query(
          "select count(*)::int as count from plane_notification_channels where name='atomic-create'"
        )
      ).rows
      expect(count).toBe(0)
    } finally {
      await pool.query(`drop trigger if exists ${blocker} on plane_notification_subscriptions`)
      await pool.query(`drop function if exists ${blocker}()`)
    }
  })

  it('rolls a channel patch back when its subscriptions fail', async () => {
    const created = await api('POST', teamChannels(TEAM_A), {
      kind: 'webhook',
      name: 'atomic-patch',
      url: `${base}/before`,
      events: ['deploy.failed'],
    })
    expect(created.status).toBe(201)
    const id = created.body.data.id

    const blocker = 'ofc_notify_sub_block_patch'
    await pool.query(`
      create or replace function ${blocker}() returns trigger as $func$
      begin
        if new.channel_id = '${id}' then
          raise exception 'ofc injected subscription failure';
        end if;
        return new;
      end;
      $func$ language plpgsql`)
    try {
      await pool.query(
        `create trigger ${blocker} before insert on plane_notification_subscriptions
          for each row execute function ${blocker}()`
      )
      const failed = await api('PATCH', `${teamChannels(TEAM_A)}/${id}`, {
        name: 'patched',
        events: ['deploy.succeeded'],
      })
      expect(failed.status).toBeGreaterThanOrEqual(500)
      // The name and the old event set committed or rolled back together.
      const after = await api('GET', `${teamChannels(TEAM_A)}/${id}`)
      expect(after.body.data).toMatchObject({ name: 'atomic-patch', events: ['deploy.failed'] })
    } finally {
      await pool.query(`drop trigger if exists ${blocker} on plane_notification_subscriptions`)
      await pool.query(`drop function if exists ${blocker}()`)
    }
  })
})
