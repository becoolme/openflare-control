import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  blockedEgressHost,
  globallyRoutableIp,
  internalHostname,
  loopbackOrMetadataHostname,
  normalizeHostname,
  resolvesGloballyRoutable,
} from './outboundUrl.js'
import { REDACTED, looksLikeCredential, redactJson, redactText } from './redaction.js'
import { sanitizeDetails } from './audit.js'
import { createSecretsCipher } from './secretsCipher.js'
import {
  NOTIFICATION_EVENTS,
  isNotificationEventType,
  subscribableEventTypes,
} from './notifications/events.js'
import {
  DELIVERY_HEADER,
  EVENT_HEADER,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  assertWebhookUrl,
  generateWebhookSecret,
  maskWebhookUrl,
  sendWebhook,
  signWebhook,
  verifyWebhookSignature,
  webhookUrlSecrets,
  type WebhookRequest,
} from './notifications/webhook.js'
import {
  assertRecipients,
  cloudflareSender,
  emailSecrets,
  EmailDeliveryError,
  parseSender,
  renderEmail,
  sendEmail,
  smtpConfigFromEnv,
  type CloudflareEmailConfig,
} from './notifications/email.js'
import { backoffSeconds, buildPayload, deliver } from './notifications/outbox.js'
import {
  escapeSlackMrkdwn,
  maskSlackWebhookUrl,
  renderSlackMessage,
} from './notifications/slack.js'
import {
  discordWebhookDeliveryUrl,
  escapeDiscordMarkdown,
  maskDiscordWebhookUrl,
  renderDiscordMessage,
} from './notifications/discord.js'
import { maskGotifyUrl, renderGotifyMessage } from './notifications/gotify.js'
import { maskLarkUrl, renderLarkMessage } from './notifications/lark.js'
import { maskMattermostUrl, renderMattermostMessage } from './notifications/mattermost.js'
import { assertNtfyUrl, maskNtfyUrl, prepareNtfyDelivery } from './notifications/ntfy.js'
import {
  assertPushoverUrl,
  maskPushoverUrl,
  preparePushoverDelivery,
} from './notifications/pushover.js'
import {
  assertTelegramUrl,
  clipEscapedTelegramHtml,
  escapeTelegramHtml,
  maskTelegramUrl,
  prepareTelegramDelivery,
} from './notifications/telegram.js'
import { quotaLevel } from './notifications/evaluators.js'
import { containerBuildFailedDataSchema } from './imageBuildNotifications.js'
import { secretContexts } from './secretContexts.js'

const publicDns = async () => [{ address: '93.184.215.14', family: 4 }]
const privateDns = async () => [
  { address: '93.184.215.14', family: 4 },
  { address: '10.0.0.5', family: 4 },
]

describe('outbound address policy', () => {
  it('blocks private, loopback, link-local, CGNAT and metadata ranges', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      'fe80::1',
      'fd00::1',
      '::ffff:127.0.0.1',
      'fd00:ec2::254',
    ]) {
      expect(globallyRoutableIp(ip), ip).toBe(false)
    }
    expect(globallyRoutableIp('1.1.1.1')).toBe(true)
    expect(globallyRoutableIp('2606:4700:4700::1111')).toBe(true)
  })

  it('treats internal names as internal and checks every resolved address', async () => {
    expect(internalHostname('localhost')).toBe(true)
    expect(internalHostname('metadata.google.internal')).toBe(true)
    expect(await resolvesGloballyRoutable('example.com', publicDns)).toBe(true)
    expect(await resolvesGloballyRoutable('example.com', privateDns)).toBe(false)
    expect(internalHostname('LOCALHOST.')).toBe(true)
    expect(internalHostname('instance-data')).toBe(true)
  })

  it('normalizes trailing root dots before rejecting loopback names', () => {
    for (const hostname of ['localhost.', 'localhost..']) {
      expect(normalizeHostname(hostname), hostname).toBe('localhost')
      expect(loopbackOrMetadataHostname(hostname), hostname).toBe(true)
      expect(blockedEgressHost(hostname, 'public'), hostname).toBe(true)
      expect(blockedEgressHost(hostname, 'private-network'), hostname).toBe(true)
    }
  })

  it('applies one shared module with a public and a private-network policy', () => {
    // Webhooks (public): private networks and internal names are refused.
    expect(blockedEgressHost('10.0.0.5', 'public')).toBe(true)
    expect(blockedEgressHost('git.corp.internal', 'public')).toBe(true)
    expect(blockedEgressHost('hooks.example.com', 'public')).toBe(false)
    // Forges (private-network): RFC 1918 / CGNAT / ULA allowed, metadata never.
    expect(blockedEgressHost('10.0.0.5', 'private-network')).toBe(false)
    expect(blockedEgressHost('[fd12::5]', 'private-network')).toBe(false)
    expect(blockedEgressHost('git.corp.internal', 'private-network')).toBe(false)
    for (const host of [
      '169.254.169.254',
      '100.100.100.200',
      '[fd00:ec2::254]',
      'metadata.google.internal',
      '127.0.0.1',
      '[::ffff:10.0.0.5]',
      '198.51.100.7',
      '[fe80::1%25en0]',
    ]) {
      expect(blockedEgressHost(host, 'private-network'), host).toBe(true)
      expect(blockedEgressHost(host, 'public'), host).toBe(true)
    }
  })
})

describe('redaction', () => {
  it('backs the audit-log sanitizer with the same credential patterns', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVl'
    expect(looksLikeCredential(jwt)).toBe(true)
    expect(looksLikeCredential('Basic authentication is disabled')).toBe(false)
    const out = sanitizeDetails({
      note: `got ${jwt}`,
      remote: 'https://user:pw123@git.example.com/repo',
      gh: 'ghp_' + 'x'.repeat(30),
      plain: 'deploy finished',
    })
    expect(out).toEqual({
      note: REDACTED,
      remote: REDACTED,
      gh: REDACTED,
      plain: 'deploy finished',
    })
  })

  it('removes known secrets in raw and encoded forms plus credential patterns', () => {
    const secret = 'sup3r-s3cret-value'
    const text = [
      `raw ${secret}`,
      `url ${encodeURIComponent(secret + '/x')}`,
      `b64 ${Buffer.from(secret).toString('base64')}`,
      'https://user:hunter2@example.com/path',
      'Authorization: Bearer abcdef0123456789abcdef',
      `token ofk_${'a'.repeat(32)}`,
      'aws AKIAABCDEFGHIJKLMNOP',
      'password=letmein123',
    ].join('\n')
    const out = redactText(text, [secret])
    expect(out).not.toContain(secret)
    expect(out).not.toContain(Buffer.from(secret).toString('base64'))
    expect(out).not.toContain('hunter2')
    expect(out).not.toContain('abcdef0123456789abcdef')
    expect(out).not.toContain('a'.repeat(32))
    expect(out).not.toContain('AKIAABCDEFGHIJKLMNOP')
    expect(out).not.toContain('letmein123')
    expect(out).toContain(REDACTED)
  })

  it('sanitizes nested details by key name and bounds the size', () => {
    const out = redactJson(
      {
        worker: 'app',
        apiToken: 'anything',
        nested: { password: 'x', note: 'contains k3y-material-123', list: ['a', 'b'] },
        big: 'x'.repeat(10_000),
      },
      ['k3y-material-123']
    ) as { worker: string; apiToken: string; nested: { password: string; note: string } }
    expect(out.worker).toBe('app')
    expect(out.apiToken).toBe(REDACTED)
    expect(out.nested.password).toBe(REDACTED)
    expect(out.nested.note).not.toContain('k3y-material-123')
    expect(JSON.stringify(out).length).toBeLessThan(17 * 1024)
  })

  it('sanitizes access-key-named details by key name', () => {
    const out = redactJson({
      accessKey: 'camel-access-value',
      nested: {
        ACCESS_KEY: 'bare-access-value',
        OF_R2_ACCESS_KEY: 'env-style-access-value',
        accessKeyId: 'identifier-value',
        label: 'visible',
      },
    }) as {
      accessKey: string
      nested: { ACCESS_KEY: string; OF_R2_ACCESS_KEY: string; accessKeyId: string; label: string }
    }
    expect(out.accessKey).toBe(REDACTED)
    expect(out.nested.ACCESS_KEY).toBe(REDACTED)
    expect(out.nested.OF_R2_ACCESS_KEY).toBe(REDACTED)
    // Identifier-shaped names refer to a credential; they stay visible.
    expect(out.nested.accessKeyId).toBe('identifier-value')
    expect(out.nested.label).toBe('visible')
  })

  it('redacts payload title, summary and data with event secrets', () => {
    const payload = buildPayload({
      type: 'backup.failed',
      teamId: null,
      title: 'upload failed for AKIA-like key s3-secret-xyz',
      summary: 'PUT https://key:s3-secret-xyz@bucket.example/obj failed',
      data: { error: 's3-secret-xyz rejected' },
      secrets: ['s3-secret-xyz'],
    })
    expect(JSON.stringify(payload)).not.toContain('s3-secret-xyz')
    expect(payload.severity).toBe('error')
    expect(payload.id).toMatch(/^evt_/)
  })
})

describe('event catalog', () => {
  it('limits team channels to team-scoped events', () => {
    const team = subscribableEventTypes('acme')
    expect(team).toContain('deploy.failed')
    expect(team).toContain('container.build.failed')
    expect(team).not.toContain('backup.failed')
    expect(team).not.toContain('cell.offline')
    expect(subscribableEventTypes(null)).toHaveLength(Object.keys(NOTIFICATION_EVENTS).length)
    expect(isNotificationEventType('toString')).toBe(false)
    expect(isNotificationEventType('deploy.failed')).toBe(true)
    expect(isNotificationEventType('container.build.failed')).toBe(true)
  })
})

describe('container.build.failed payload schema', () => {
  const valid = {
    app: { id: 'ctr_0123456789abcdefghij', name: 'api' },
    deploymentId: 'dep_0123456789abcdefghij',
    buildId: 'bld_0123456789abcdef01234567',
    cellId: 'cell-1',
    attempt: 1,
    errorCode: 'REGISTRY_PUSH_FAILED',
    errorMessage: 'registry rejected the push',
  }

  it('accepts the documented payload shape', () => {
    expect(containerBuildFailedDataSchema.parse(valid)).toEqual(valid)
    expect(containerBuildFailedDataSchema.parse({ ...valid, errorMessage: null })).toEqual({
      ...valid,
      errorMessage: null,
    })
  })

  it('rejects missing identifiers, invalid error codes and log-carrying extra fields', () => {
    for (const value of [
      { ...valid, app: { id: valid.app.id } },
      { ...valid, deploymentId: '' },
      { ...valid, buildId: 'build-1' },
      { ...valid, errorCode: 'registry_push_failed' },
      { ...valid, stdout: 'build log content' },
      { ...valid, stderr: 'build log content' },
      { ...valid, stageLog: 'build log content' },
    ]) {
      expect(containerBuildFailedDataSchema.safeParse(value).success).toBe(false)
    }
  })
})

describe('webhook signing', () => {
  it('verifies its own signatures, rejects tampering and stale timestamps', () => {
    const secret = generateWebhookSecret()
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/)
    const now = 1_800_000_000
    const body = '{"a":1}'
    const sig = signWebhook(secret, now, body)
    expect(sig).toMatch(/^v1=[0-9a-f]{64}$/)
    expect(verifyWebhookSignature(secret, sig, String(now), body, now)).toBe(true)
    expect(verifyWebhookSignature(secret, `v1=bogus, ${sig}`, String(now), body, now)).toBe(true)
    expect(verifyWebhookSignature(secret, sig, String(now), '{"a":2}', now)).toBe(false)
    expect(verifyWebhookSignature('whsec_other', sig, String(now), body, now)).toBe(false)
    expect(verifyWebhookSignature(secret, sig, String(now), body, now + 301)).toBe(false)
  })

  it('validates and masks webhook URLs', async () => {
    const policy = { dnsLookup: publicDns }
    await expect(assertWebhookUrl('http://example.com/x', policy)).rejects.toThrow(/https/)
    await expect(assertWebhookUrl('https://u:p@example.com/x', policy)).rejects.toThrow(
      /credentials/
    )
    await expect(assertWebhookUrl('https://localhost/x', policy)).rejects.toThrow(/public host/)
    await expect(assertWebhookUrl('https://169.254.169.254/x', policy)).rejects.toThrow(/public/)
    await expect(assertWebhookUrl('https://[::1]/x', policy)).rejects.toThrow(/public/)
    await expect(
      assertWebhookUrl('https://rebind.example/x', { dnsLookup: privateDns })
    ).rejects.toThrow(/public addresses/)
    expect((await assertWebhookUrl('https://example.com/x', policy)).hostname).toBe('example.com')
    expect(maskWebhookUrl('https://hooks.example.com/services/T0/B0?token=abc')).toBe(
      'https://hooks.example.com/services/T0/B0?…'
    )
    expect(
      maskWebhookUrl('https://hooks.example.com/services/path-token-abcdefghijklmnop/done?x=1')
    ).toBe('https://hooks.example.com/services/…/done?…')
  })
})

describe('slack rendering', () => {
  it('renders plain-text blocks and escapes Slack markup in fallback text', () => {
    const payload = buildPayload({
      type: 'deploy.failed',
      teamId: 'acme',
      title: '<!channel> Deploy & failed',
      summary: 'Build failed\n<https://evil.example|click here>',
      data: { deploymentId: 'dep_1', exitCode: 1 },
    })
    const message = renderSlackMessage(payload)
    expect(message.text).toContain('&lt;!channel&gt;')
    expect(message.text).toContain('&amp;')
    expect(message.text).not.toContain('<!channel>')
    expect(message.blocks[0]).toMatchObject({
      type: 'header',
      text: { type: 'plain_text', text: 'OpenFlare: <!channel> Deploy & failed' },
    })
    expect(message.blocks[1]).toMatchObject({ type: 'section', text: { type: 'plain_text' } })
    expect(JSON.stringify(message.blocks)).toContain('deploymentId')
    expect(message.blocks.at(-1)).toMatchObject({ type: 'context' })
    expect(JSON.stringify(message.blocks.at(-1))).toContain('team: acme')
    expect(escapeSlackMrkdwn('<&>')).toBe('&lt;&amp;&gt;')
    expect(maskSlackWebhookUrl('https://hooks.slack.com/services/T000/B000/secret')).toBe(
      'https://hooks.slack.com/…'
    )
    expect(maskSlackWebhookUrl('https://slack.example/hooks/T000/B000/secret?x=1')).toBe(
      'https://slack.example/…?…'
    )
  })

  it('bounds Slack block sizes', () => {
    const message = renderSlackMessage(
      buildPayload({
        type: 'test',
        teamId: null,
        title: ` ${'t'.repeat(500)} `,
        summary: 's'.repeat(5000),
        data: { details: 'd'.repeat(5000) },
      })
    )
    expect(message.text.length).toBeLessThanOrEqual(500)
    for (const block of message.blocks) {
      if (block.type === 'context') {
        expect(block.elements[0]!.text.length).toBeLessThanOrEqual(300)
      } else {
        expect(block.text.text.length).toBeLessThanOrEqual(2900)
      }
    }
  })
})

describe('discord rendering', () => {
  it('renders a bounded embed and disables all mention parsing', () => {
    const payload = buildPayload({
      type: 'deploy.failed',
      teamId: 'acme',
      title: '@everyone Deploy failed',
      summary: 'Build failed with <https://evil.example|click here>',
      data: { deploymentId: 'dep_1', exitCode: 1 },
    })
    const message = renderDiscordMessage(payload)
    expect(message.username).toBe('OpenFlare')
    expect(message.allowed_mentions).toEqual({ parse: [] })
    expect(message.content).toContain('@everyone Deploy failed')
    expect(message.embeds).toHaveLength(1)
    expect(message.embeds[0]).toMatchObject({
      title: 'OpenFlare: @everyone Deploy failed',
      color: 0xdc2626,
      timestamp: payload.createdAt,
    })
    expect(message.embeds[0].description).toContain('deploymentId')
    expect(message.embeds[0].description).toContain('\\<https://evil.example\\|click here\\>')
    expect(message.embeds[0].description).not.toContain('<https://evil.example|click here>')
    expect(escapeDiscordMarkdown('[x](https://evil.example) *`#`_')).toBe(
      '\\[x\\]\\(https://evil.example\\) \\*\\`#\\`\\_'
    )
    expect(message.embeds[0].footer.text).toContain('team: acme')
    expect(maskDiscordWebhookUrl('https://discord.com/api/webhooks/123/secret')).toBe(
      'https://discord.com/…'
    )
    expect(maskDiscordWebhookUrl('https://discord.example/hooks/123/secret?x=1')).toBe(
      'https://discord.example/…?…'
    )
    expect(
      discordWebhookDeliveryUrl('https://discord.com/api/webhooks/123/secret?thread_id=9')
    ).toBe('https://discord.com/api/webhooks/123/secret?thread_id=9&wait=true')
  })

  it('bounds Discord content and embed sizes', () => {
    const message = renderDiscordMessage(
      buildPayload({
        type: 'test',
        teamId: null,
        title: ` ${'t'.repeat(500)} `,
        summary: 's'.repeat(5000),
        data: { details: 'd'.repeat(5000) },
      })
    )
    expect(message.content.length).toBeLessThanOrEqual(1000)
    expect(message.embeds[0].title.length).toBeLessThanOrEqual(256)
    expect(message.embeds[0].description.length).toBeLessThanOrEqual(3900)
    expect(message.embeds[0].footer.text.length).toBeLessThanOrEqual(300)
  })
})

describe('gotify rendering', () => {
  it('renders bounded plain messages with severity priority and masks the credential URL', () => {
    const payload = buildPayload({
      type: 'deploy.failed',
      teamId: 'acme',
      title: 'Deploy failed',
      summary: 'Build failed',
      data: { deploymentId: 'dep_1' },
    })
    const message = renderGotifyMessage(payload)
    expect(message).toMatchObject({ title: 'OpenFlare: Deploy failed', priority: 8 })
    expect(message.message).toContain('deploymentId')
    expect(message.message).toContain('team: acme')
    expect(
      renderGotifyMessage(buildPayload({ type: 'test', teamId: null, title: 't', summary: 's' }))
        .priority
    ).toBe(2)
    expect(maskGotifyUrl('https://gotify.example/message?token=secret')).toBe(
      'https://gotify.example/…?…'
    )
    const long = renderGotifyMessage(
      buildPayload({
        type: 'test',
        teamId: null,
        title: 't'.repeat(500),
        summary: 's'.repeat(9000),
      })
    )
    expect(long.title.length).toBeLessThanOrEqual(200)
    expect(long.message.length).toBeLessThanOrEqual(7000)
  })
})

describe('telegram delivery', () => {
  const payload = () =>
    buildPayload({
      type: 'deploy.failed',
      teamId: 'acme',
      title: 'Deploy <failed> & gone',
      summary: 'Build failed',
      data: { deploymentId: 'dep_1' },
    })
  const canonical = 'https://api.telegram.org/bot123456:abcdef_token/sendMessage?chat_id=-100123'

  it('validates the canonical url shape', () => {
    expect(() => assertTelegramUrl(new URL(canonical))).not.toThrow()
    expect(() =>
      assertTelegramUrl(new URL('https://api.telegram.org/bot123456:abcdef_token/sendMessage'))
    ).toThrow(/chat_id/)
    expect(() =>
      assertTelegramUrl(new URL('https://api.telegram.org/getUpdates?chat_id=1'))
    ).toThrow(/sendMessage/)
    expect(() => assertTelegramUrl(new URL(canonical.replace('-100123', 'not-a-chat')))).toThrow(
      /chat_id/
    )
  })

  it('lifts chat_id into the body, strips the query and escapes html', () => {
    const { url, body } = prepareTelegramDelivery(canonical, payload())
    expect(url).toBe('https://api.telegram.org/bot123456:abcdef_token/sendMessage')
    const parsed = JSON.parse(body)
    expect(parsed.chat_id).toBe('-100123')
    expect(parsed.parse_mode).toBe('HTML')
    expect(parsed.text).toContain('Deploy &lt;failed&gt; &amp; gone')
    expect(parsed.text).not.toContain('<failed>')
    expect(parsed.text.length).toBeLessThanOrEqual(4096)
    expect(escapeTelegramHtml('&<>')).toBe('&amp;&lt;&gt;')
  })

  it('clips long messages without cutting through tags or entities', () => {
    const long = buildPayload({
      type: 'deploy.failed',
      teamId: 'acme',
      title: 'Deploy failed',
      summary: '<&>'.repeat(3000),
      data: { log: 'x&'.repeat(3000) },
    })
    const parsed = JSON.parse(prepareTelegramDelivery(canonical, long).body)
    expect(parsed.text.length).toBeLessThanOrEqual(4096)
    expect(parsed.text).toMatch(/<\/pre>\n\n<code>[^<]*<\/code>$/)
    expect(parsed.text.split('<pre>').length).toBe(2)
    // every '&' starts a complete entity: nothing was cut mid-escape
    expect(parsed.text).not.toMatch(/&(?!amp;|lt;|gt;)/)
    expect(clipEscapedTelegramHtml('a&bc', 6)).toBe('a…')
    expect(clipEscapedTelegramHtml('a&bc', 7)).toBe('a&amp;…')
    expect(clipEscapedTelegramHtml('a&bc', 8)).toBe('a&amp;bc')
  })

  it('masks the token in display', () => {
    expect(maskTelegramUrl(canonical)).toBe('https://api.telegram.org/bot…/sendMessage?…')
    expect(maskTelegramUrl('not a url')).toBe('***')
  })
})

describe('pushover delivery', () => {
  const payload = () =>
    buildPayload({
      type: 'backup.failed',
      teamId: null,
      title: 'Backup failed',
      summary: 's3 down',
    })
  const canonical =
    'https://api.pushover.net/1/messages.json?token=apptoken123456789012345678&user=userkey12345678901234567890'

  it('validates token and user query parameters', () => {
    expect(() => assertPushoverUrl(new URL(canonical))).not.toThrow()
    expect(() =>
      assertPushoverUrl(new URL('https://api.pushover.net/1/messages.json?token=only'))
    ).toThrow(/token and user/)
  })

  it('lifts credentials into the body and strips the query', () => {
    const { url, body } = preparePushoverDelivery(canonical, payload())
    expect(url).toBe('https://api.pushover.net/1/messages.json')
    const parsed = JSON.parse(body)
    expect(parsed.token).toBe('apptoken123456789012345678')
    expect(parsed.user).toBe('userkey12345678901234567890')
    expect(parsed.title).toBe('OpenFlare: Backup failed')
    expect(parsed.priority).toBe(1) // error severity
    expect(parsed.message.length).toBeLessThanOrEqual(1024)
    expect(
      JSON.parse(
        preparePushoverDelivery(
          canonical,
          buildPayload({ type: 'test', teamId: null, title: 't', summary: 's' })
        ).body
      ).priority
    ).toBe(-1) // test/info severity
  })

  it('masks the credential query', () => {
    expect(maskPushoverUrl(canonical)).toBe('https://api.pushover.net/1/messages.json?…')
  })
})

describe('ntfy delivery', () => {
  const payload = () =>
    buildPayload({
      type: 'cell.offline',
      teamId: null,
      title: 'Cell offline',
      summary: 'cell-1 silent',
    })

  it('validates a single-segment topic path', () => {
    expect(() => assertNtfyUrl(new URL('https://ntfy.sh/mytopic'))).not.toThrow()
    expect(() => assertNtfyUrl(new URL('https://ntfy.sh/mytopic?auth=abc'))).not.toThrow()
    expect(() => assertNtfyUrl(new URL('https://ntfy.sh/'))).toThrow(/topic/)
    expect(() => assertNtfyUrl(new URL('https://ntfy.sh/a/b'))).toThrow(/topic/)
    // malformed percent-encoding is a 400-class shape error, not a URIError
    expect(() => assertNtfyUrl(new URL('https://ntfy.sh/%E0%A4'))).toThrow(/topic/)
  })

  it('publishes json at the server root with the topic inside the body', () => {
    const { url, body } = prepareNtfyDelivery('https://ntfy.sh/mytopic', payload())
    expect(url).toBe('https://ntfy.sh/')
    const parsed = JSON.parse(body)
    expect(parsed.topic).toBe('mytopic')
    expect(parsed.title).toBe('OpenFlare: Cell offline')
    expect(parsed.priority).toBe(5) // error severity
    expect(parsed.tags).toEqual(['rotating_light'])
    expect(parsed.message).toContain('installation-wide')
  })

  it('carries the auth query along for protected topics', () => {
    const { url, body } = prepareNtfyDelivery('https://ntfy.example/mytopic?auth=abc123', payload())
    expect(url).toBe('https://ntfy.example/?auth=abc123')
    expect(JSON.parse(body).topic).toBe('mytopic')
  })

  it('masks the topic in display', () => {
    expect(maskNtfyUrl('https://ntfy.sh/supersecrettopic')).toBe('https://ntfy.sh/…')
  })
})

describe('lark rendering', () => {
  it('renders text messages and masks the webhook path', () => {
    const payload = buildPayload({
      type: 'deploy.failed',
      teamId: 'acme',
      title: 'Deploy failed',
      summary: 'Build failed',
      data: { deploymentId: 'dep_1' },
    })
    const message = renderLarkMessage(payload)
    expect(message.msg_type).toBe('text')
    expect(message.content.text).toContain('OpenFlare: Deploy failed')
    expect(message.content.text).toContain('team: acme')
    expect(message.content.text.length).toBeLessThanOrEqual(7000)
    expect(maskLarkUrl('https://open.larksuite.com/open-apis/bot/v2/hook/secret-token')).toBe(
      'https://open.larksuite.com/…'
    )
  })
})

describe('mattermost rendering', () => {
  it('renders slack-shaped markdown and masks the webhook path', () => {
    const payload = buildPayload({
      type: 'deploy.failed',
      teamId: 'acme',
      title: 'Deploy failed',
      summary: 'Build failed',
      data: { deploymentId: 'dep_1' },
    })
    const message = renderMattermostMessage(payload)
    expect(message.username).toBe('OpenFlare')
    expect(message.text).toContain('**OpenFlare: Deploy failed**')
    expect(message.text).toContain(':rotating_light:')
    expect(message.text).toContain('deploymentId')
    expect(
      renderMattermostMessage(
        buildPayload({ type: 'test', teamId: null, title: 't', summary: 's' })
      ).text
    ).toContain(':information_source:')
    expect(maskMattermostUrl('https://mm.example/hooks/secret-token')).toBe('https://mm.example/…')
  })

  it('neutralizes mentions and markdown in tenant-controlled title and summary', () => {
    const payload = buildPayload({
      type: 'alert.firing',
      teamId: 'acme',
      title: '@channel deploy [click](https://evil.example)',
      summary: '@here look *important* `code` and mail ops@example.com please',
    })
    const { text } = renderMattermostMessage(payload)
    // No active mass-mention token may survive at a token boundary. The
    // neutralizer inserts a zero-width space after the mention sigil, so the
    // exact sequences must be gone while the visible text stays readable.
    expect(text).not.toContain('@channel')
    expect(text).not.toContain('@here')
    // Link and formatting markup in tenant text must be backslash-escaped
    // instead of rendering as a live disguised link or emphasis.
    expect(text).not.toContain('[click](https://evil.example)')
    expect(text).toContain('\\[click\\]\\(https://evil.example\\)')
    expect(text).not.toContain('*important*')
    // Mentions after whitespace or opening punctuation mid-text are broken too,
    // not only the one at the very start of the string.
    const mid = renderMattermostMessage(
      buildPayload({
        type: 'alert.firing',
        teamId: 'acme',
        title: 'deploy @channel now',
        summary: 'ping (@all) and "@here"',
      })
    ).text
    expect(mid).not.toContain('@channel')
    expect(mid).not.toContain('@all')
    expect(mid).not.toContain('@here')
    // Mid-token `@` in addresses never formed a mention and stays intact.
    expect(text).toContain('ops@example.com')
    // The channel structure itself must survive: escaping applies to tenant
    // content, not to the frame the renderer owns.
    expect(text).toContain('**OpenFlare:')
  })

  it('keeps details JSON inside the fence without escaping machine text', () => {
    const payload = buildPayload({
      type: 'test',
      teamId: null,
      title: 't',
      summary: 's',
      data: { note: '```\ninjected line\n```', user: '@channel' },
    })
    const { text } = renderMattermostMessage(payload)
    // JSON.stringify never emits literal newlines inside strings, so the
    // injected backticks stay mid-line inside the fence and cannot close it.
    expect(text).toContain('```\n{')
    expect(text).toContain('\\n') // newline inside the JSON string is escaped, not literal
  })
})

describe('webhook transport', () => {
  let server: Server
  let port = 0
  let mode: 'ok' | 'redirect' | 'error' | 'bad' | 'slow' | 'huge' = 'ok'
  const received: Array<{ headers: IncomingMessage['headers']; body: string }> = []
  const loopbackDns = async () => [{ address: '127.0.0.1', family: 4 }]
  const policy = {
    allowHttp: true,
    dnsLookup: loopbackDns,
    addressGuard: () => true,
    timeoutMs: 500,
  }

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
        if (mode === 'ok') res.writeHead(204).end()
        else if (mode === 'redirect')
          res.writeHead(302, { location: 'http://169.254.169.254/' }).end()
        else if (mode === 'error') res.writeHead(503).end('busy')
        else if (mode === 'bad') res.writeHead(400).end('nope')
        else if (mode === 'huge') res.writeHead(200).end('x'.repeat(200 * 1024))
        // slow: never answer
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })
  afterAll(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })

  const send = (overrides: Partial<typeof policy> = {}) =>
    sendWebhook(
      {
        url: `http://hook.test:${port}/in`,
        secret: 'whsec_test',
        body: '{"hello":"world"}',
        eventType: 'deploy.failed',
        deliveryId: 'dlv_1',
      },
      { ...policy, ...overrides }
    )

  it('delivers a signed request a receiver can verify', async () => {
    mode = 'ok'
    received.length = 0
    expect(await send()).toEqual({ ok: true, statusCode: 204 })
    const got = received[0]!
    expect(got.headers[EVENT_HEADER]).toBe('deploy.failed')
    expect(got.headers[DELIVERY_HEADER]).toBe('dlv_1')
    expect(
      verifyWebhookSignature(
        'whsec_test',
        String(got.headers[SIGNATURE_HEADER]),
        String(got.headers[TIMESTAMP_HEADER]),
        got.body
      )
    ).toBe(true)
  })

  it('omits OpenFlare signature headers for URL-authenticated Slack deliveries', async () => {
    mode = 'ok'
    received.length = 0
    const result = await sendWebhook(
      {
        url: `http://hook.test:${port}/slack`,
        body: JSON.stringify({ text: 'OpenFlare test' }),
        eventType: 'test',
        deliveryId: 'dlv_slack',
      },
      policy
    )
    expect(result).toEqual({ ok: true, statusCode: 204 })
    expect(received[0]!.headers[SIGNATURE_HEADER]).toBeUndefined()
    expect(received[0]!.headers[TIMESTAMP_HEADER]).toBeUndefined()
    expect(received[0]!.headers[EVENT_HEADER]).toBe('test')
    expect(received[0]!.headers[DELIVERY_HEADER]).toBe('dlv_slack')
  })

  it('never follows redirects and classifies statuses', async () => {
    mode = 'redirect'
    expect(await send()).toMatchObject({ ok: false, statusCode: 302, permanent: true })
    mode = 'error'
    expect(await send()).toMatchObject({ ok: false, statusCode: 503, permanent: false })
    mode = 'bad'
    expect(await send()).toMatchObject({ ok: false, statusCode: 400, permanent: true })
    mode = 'huge'
    expect(await send()).toMatchObject({ ok: true, statusCode: 200 })
  })

  it('times out', async () => {
    mode = 'slow'
    const result = await send({ timeoutMs: 100 })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/timed out/)
  })

  it('refuses non-public targets at connect time with the production guard', async () => {
    mode = 'ok'
    received.length = 0
    const blocked = await sendWebhook(
      {
        url: `http://hook.test:${port}/in`,
        secret: 's',
        body: '{}',
        eventType: 'test',
        deliveryId: 'dlv_2',
      },
      { allowHttp: true, dnsLookup: loopbackDns }
    )
    expect(blocked).toMatchObject({ ok: false, permanent: true })
    const literal = await sendWebhook(
      {
        url: `http://127.0.0.1:${port}/in`,
        secret: 's',
        body: '{}',
        eventType: 'test',
        deliveryId: 'd',
      },
      { allowHttp: true }
    )
    expect(literal).toMatchObject({ ok: false, permanent: true })
    const scheme = await sendWebhook(
      { url: `http://example.com/in`, secret: 's', body: '{}', eventType: 'test', deliveryId: 'd' },
      {}
    )
    expect(scheme).toMatchObject({ ok: false, permanent: true })
    expect(received).toHaveLength(0)
  })
})

describe('email', () => {
  it('reads SMTP config from env and requires a sender', () => {
    expect(smtpConfigFromEnv({})).toBeNull()
    expect(() => smtpConfigFromEnv({ PLANE_SMTP_HOST: 'smtp.example.com' })).toThrow(/FROM/)
    const cfg = smtpConfigFromEnv({
      PLANE_SMTP_HOST: 'smtp.example.com',
      PLANE_SMTP_FROM: 'OpenFlare <ops@example.com>',
      PLANE_SMTP_USER: 'ops',
      PLANE_SMTP_PASS: 'pw',
    })
    expect(cfg).toMatchObject({ port: 587, secure: false, requireTls: true, user: 'ops' })
    expect(
      smtpConfigFromEnv({
        PLANE_SMTP_HOST: 'smtp.example.com',
        PLANE_SMTP_FROM: 'ops@example.com',
        PLANE_SMTP_SECURE: 'true',
      })
    ).toMatchObject({ port: 465 })
  })

  it('reads Cloudflare Email Sending config from env', () => {
    const accountId = 'a'.repeat(32)
    expect(smtpConfigFromEnv({ PLANE_EMAIL_PROVIDER: 'cloudflare' })).toBeNull()
    expect(() => smtpConfigFromEnv({ PLANE_EMAIL_PROVIDER: 'sendgrid' })).toThrow(/PROVIDER/)
    // The token is a secret: read from the process environment (or its _FILE).
    vi.stubEnv('PLANE_CLOUDFLARE_EMAIL_API_TOKEN', 'tok')
    const env = {
      PLANE_EMAIL_PROVIDER: 'cloudflare',
      PLANE_CLOUDFLARE_EMAIL_ACCOUNT_ID: accountId,
      PLANE_SMTP_FROM: 'OpenFlare <ops@example.com>',
    }
    expect(smtpConfigFromEnv(env)).toEqual({
      provider: 'cloudflare',
      accountId,
      apiToken: 'tok',
      from: 'OpenFlare <ops@example.com>',
    })
    expect(() => smtpConfigFromEnv({ ...env, PLANE_CLOUDFLARE_EMAIL_ACCOUNT_ID: 'x' })).toThrow(
      /ACCOUNT_ID/
    )
    expect(() => smtpConfigFromEnv({ ...env, PLANE_SMTP_FROM: '' })).toThrow(/FROM/)
    vi.stubEnv('PLANE_CLOUDFLARE_EMAIL_API_TOKEN', '')
    expect(() => smtpConfigFromEnv(env)).toThrow(/API_TOKEN/)
    vi.unstubAllEnvs()
  })

  it('sends through Cloudflare Email Sending and classifies failures', async () => {
    const config: CloudflareEmailConfig = {
      provider: 'cloudflare',
      accountId: 'b'.repeat(32),
      apiToken: 'cf-token',
      from: '"Ops Team" <ops@example.com>',
    }
    const message = { to: ['a@x.io'], subject: 'S', text: 'T' }
    const calls: { url: string; init: RequestInit }[] = []
    const reply =
      (status: number, body: unknown): typeof fetch =>
      async (url, init) => {
        calls.push({ url: String(url), init: init! })
        return new Response(JSON.stringify(body), { status })
      }
    await cloudflareSender(
      config,
      message,
      reply(200, { success: true, result: { delivered: ['a@x.io'] } })
    )
    expect(calls[0]!.url).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${'b'.repeat(32)}/email/sending/send`
    )
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe('Bearer cf-token')
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      from: { address: 'ops@example.com', name: 'Ops Team' },
      to: ['a@x.io'],
      subject: 'S',
      text: 'T',
    })
    const failure = async (status: number, body: unknown) =>
      cloudflareSender(config, message, reply(status, body)).then(
        () => null,
        (error: unknown) => error as EmailDeliveryError
      )
    const denied = await failure(401, { success: false, errors: [{ code: 10000, message: 'bad' }] })
    expect(denied).toBeInstanceOf(EmailDeliveryError)
    expect(denied).toMatchObject({ permanent: true, message: 'HTTP 401: 10000 bad' })
    expect(await failure(429, { success: false, errors: [] })).toMatchObject({ permanent: false })
    expect(await failure(409, { success: false })).toMatchObject({ permanent: false })
    expect(await failure(503, null)).toMatchObject({ permanent: false })
    expect(
      await failure(200, {
        success: true,
        result: { delivered: [], permanent_bounces: ['a@x.io'] },
      })
    ).toMatchObject({ permanent: true })
    const offline = await cloudflareSender(config, message, async () => {
      throw new TypeError('fetch failed')
    }).catch((error: unknown) => error)
    expect(offline).toMatchObject({ permanent: false, message: 'fetch failed' })

    const payload = buildPayload({
      type: 'deploy.failed',
      teamId: 'acme',
      title: 't',
      summary: 's',
    })
    expect(
      await sendEmail(config, ['a@x.io'], payload, async () => {
        throw new EmailDeliveryError('HTTP 403: 10208 plan', true)
      })
    ).toEqual({ ok: false, permanent: true, error: 'cloudflare: HTTP 403: 10208 plan' })
    expect(emailSecrets(config)).toEqual(['cf-token'])
    expect(parseSender('ops@example.com')).toEqual({ address: 'ops@example.com' })
    expect(parseSender('<ops@example.com>')).toEqual({ address: 'ops@example.com' })
  })

  it('validates recipients and renders a message', async () => {
    expect(assertRecipients(['A@Example.com', 'a@example.com'])).toEqual(['a@example.com'])
    expect(() => assertRecipients(['not-an-email'])).toThrow()
    expect(() => assertRecipients(Array.from({ length: 11 }, (_, i) => `u${i}@x.io`))).toThrow()
    const payload = buildPayload({
      type: 'deploy.failed',
      teamId: 'acme',
      title: 'Deploy\r\nBcc: evil@example.com',
      summary: 'failed',
    })
    const { subject, text } = renderEmail(payload)
    expect(subject).not.toMatch(/[\r\n]/)
    expect(text).toContain('Team: acme')
    expect((await sendEmail(null, ['a@x.io'], payload)).permanent).toBe(true)
    const sent: unknown[] = []
    const cfg = { host: 'h', port: 587, secure: false, requireTls: true, from: 'f@x.io' }
    expect(await sendEmail(cfg, ['a@x.io'], payload, async (_c, m) => void sent.push(m))).toEqual({
      ok: true,
    })
    const rejected = await sendEmail(cfg, ['a@x.io'], payload, async () => {
      throw Object.assign(new Error('mailbox unavailable'), { responseCode: 550 })
    })
    expect(rejected).toMatchObject({ ok: false, permanent: true })
  })
})

describe('outbox and evaluators', () => {
  it('treats webhook URL path and query material as delivery-time secrets', async () => {
    const token = 'slack-secret-token-abcdef'
    const url = `https://hooks.slack.com/services/T000/B000/${token}`
    expect(webhookUrlSecrets(url)).toContain(token)
    expect(webhookUrlSecrets('https://hook.test/x?auth=query-secret-token-abcdef')).toContain(
      'query-secret-token-abcdef'
    )
    const secrets = createSecretsCipher('notification-unit-test-secret-key')
    const requests: WebhookRequest[] = []
    const result = await deliver(
      {
        pool: {} as Pool,
        secrets,
        notifications: {
          webhookSender: async (req) => {
            requests.push(req)
            return { ok: true, statusCode: 200 }
          },
        },
      },
      {
        channel_id: 'channel',
        kind: 'slack',
        enabled: true,
        url_sealed: secrets.encrypt(url, secretContexts.notificationChannelUrl('channel')),
        secret_sealed: null,
        recipients: [],
      },
      {
        id: '1',
        event_type: 'test',
        payload: buildPayload({
          type: 'test',
          teamId: null,
          title: 'test',
          summary: `token ${token}`,
          data: { url, token },
        }),
      }
    )
    expect(result).toMatchObject({ ok: true, statusCode: 200 })
    expect(requests[0]?.secret).toBeUndefined()
    expect(JSON.stringify(JSON.parse(requests[0]!.body))).not.toContain(token)
    expect(JSON.stringify(JSON.parse(requests[0]!.body))).not.toContain(url)
    expect(JSON.stringify(JSON.parse(requests[0]!.body))).toContain(REDACTED)
  })

  it('backs off exponentially with a cap', () => {
    expect(backoffSeconds(1)).toBe(30)
    expect(backoffSeconds(2)).toBe(60)
    expect(backoffSeconds(20)).toBe(3600)
  })

  it('computes quota levels with integer math', () => {
    expect(quotaLevel(79n, 100n)).toBeNull()
    expect(quotaLevel(80n, 100n)).toBe(80)
    expect(quotaLevel(100n, 100n)).toBe(100)
    expect(quotaLevel(2n ** 60n, 2n ** 60n + 1n)).toBe(80)
  })
})
