import { createTransport } from 'nodemailer'
import { OfControlError } from 'openflare-control'
import { envSecret } from '../envSecret.js'
import type { DeliveryResult } from './webhook.js'
import type { NotificationPayload } from './events.js'

export interface SmtpConfig {
  provider?: 'smtp'
  host: string
  port: number
  /** Implicit TLS (SMTPS, usually port 465). */
  secure: boolean
  /** Refuse to send unless STARTTLS succeeds (ignored when `secure`). */
  requireTls: boolean
  user?: string
  pass?: string
  from: string
}

/** Cloudflare Email Sending over its REST API (no SMTP relay). */
export interface CloudflareEmailConfig {
  provider: 'cloudflare'
  accountId: string
  apiToken: string
  from: string
}

/** The outgoing mail transport. */
export type EmailConfig = SmtpConfig | CloudflareEmailConfig

export const EMAIL_PROVIDERS = ['smtp', 'cloudflare'] as const
export const CLOUDFLARE_ACCOUNT_ID_RE = /^[0-9a-f]{32}$/i
const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4'

/** Credentials to scrub from anything that leaves the plane. */
export function emailSecrets(config: EmailConfig | null | undefined): (string | undefined)[] {
  if (!config) return []
  return config.provider === 'cloudflare' ? [config.apiToken] : [config.pass]
}

/** A delivery failure that says whether retrying can help. */
export class EmailDeliveryError extends Error {
  constructor(
    message: string,
    readonly permanent: boolean
  ) {
    super(message)
  }
}

export const MAX_EMAIL_RECIPIENTS = 10
const EMAIL_RE =
  /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/

export function isEmailAddress(value: string): boolean {
  return value.length <= 254 && EMAIL_RE.test(value)
}

function flag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback
  const v = value.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(v)) return true
  if (['0', 'false', 'no', 'off'].includes(v)) return false
  throw new Error(`invalid boolean: ${value}`)
}

/** `Name <addr>` or a bare address, as Cloudflare's `{ address, name }`. */
export function parseSender(from: string): { address: string; name?: string } {
  const match = /^\s*(.*?)\s*<([^<>]+)>\s*$/.exec(from)
  if (!match) return { address: from.trim() }
  const name = match[1]!.replace(/^"(.*)"$/, '$1').trim()
  return name ? { address: match[2]!.trim(), name } : { address: match[2]!.trim() }
}

/**
 * Outgoing mail settings from the environment. PLANE_EMAIL_PROVIDER picks the
 * transport (`smtp`, the default, or `cloudflare`). Returns null when the
 * chosen transport is not configured — email channels are then rejected at
 * creation with a clear error.
 */
export function smtpConfigFromEnv(env: NodeJS.ProcessEnv = process.env): EmailConfig | null {
  const provider = env.PLANE_EMAIL_PROVIDER?.trim().toLowerCase() || 'smtp'
  if (provider === 'cloudflare') return cloudflareConfigFromEnv(env)
  if (provider !== 'smtp') throw new Error('PLANE_EMAIL_PROVIDER must be smtp or cloudflare')
  const host = env.PLANE_SMTP_HOST?.trim()
  if (!host) return null
  const secure = flag(env.PLANE_SMTP_SECURE, false)
  const port = Number(env.PLANE_SMTP_PORT ?? (secure ? 465 : 587))
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('PLANE_SMTP_PORT must be 1..65535')
  }
  const from = env.PLANE_SMTP_FROM?.trim()
  if (!from) throw new Error('PLANE_SMTP_FROM is required when PLANE_SMTP_HOST is set')
  const user = env.PLANE_SMTP_USER?.trim() || undefined
  const pass = envSecret('PLANE_SMTP_PASS')
  if (pass && !user) throw new Error('PLANE_SMTP_PASS requires PLANE_SMTP_USER')
  return {
    host,
    port,
    secure,
    requireTls: flag(env.PLANE_SMTP_REQUIRE_TLS, true),
    user,
    pass,
    from,
  }
}

function cloudflareConfigFromEnv(env: NodeJS.ProcessEnv): CloudflareEmailConfig | null {
  const accountId = env.PLANE_CLOUDFLARE_EMAIL_ACCOUNT_ID?.trim()
  const apiToken = envSecret('PLANE_CLOUDFLARE_EMAIL_API_TOKEN')
  if (!accountId && !apiToken) return null
  if (!accountId || !CLOUDFLARE_ACCOUNT_ID_RE.test(accountId)) {
    throw new Error('PLANE_CLOUDFLARE_EMAIL_ACCOUNT_ID must be a 32-character account ID')
  }
  if (!apiToken) throw new Error('PLANE_CLOUDFLARE_EMAIL_API_TOKEN is required')
  const from = env.PLANE_SMTP_FROM?.trim()
  if (!from) throw new Error('PLANE_SMTP_FROM is required for Cloudflare Email Sending')
  if (!isEmailAddress(parseSender(from).address)) {
    throw new Error('PLANE_SMTP_FROM must be an email address')
  }
  return { provider: 'cloudflare', accountId, apiToken, from }
}

export function assertRecipients(recipients: readonly string[]): string[] {
  const unique = [...new Set(recipients.map((r) => r.trim().toLowerCase()))].filter(Boolean)
  if (unique.length === 0)
    throw new OfControlError(400, 'email channel needs at least one recipient')
  if (unique.length > MAX_EMAIL_RECIPIENTS) {
    throw new OfControlError(
      400,
      `email channel supports at most ${MAX_EMAIL_RECIPIENTS} recipients`
    )
  }
  const bad = unique.find((r) => !isEmailAddress(r))
  if (bad !== undefined) throw new OfControlError(400, 'invalid recipient email address')
  return unique
}

export function renderEmail(payload: NotificationPayload): { subject: string; text: string } {
  const prefix = payload.severity === 'error' ? '[OpenFlare][action needed]' : '[OpenFlare]'
  const subject = `${prefix} ${payload.title}`.replace(/[\r\n]+/g, ' ').slice(0, 200)
  const lines = [
    payload.summary,
    '',
    `Event: ${payload.type}`,
    `Severity: ${payload.severity}`,
    ...(payload.teamId ? [`Team: ${payload.teamId}`] : []),
    `Time: ${payload.createdAt}`,
    `Event id: ${payload.id}`,
  ]
  if (Object.keys(payload.data).length > 0) {
    lines.push('', 'Details:', JSON.stringify(payload.data, null, 2))
  }
  lines.push('', '-- ', 'Sent by OpenFlare notifications. Manage channels in the console.')
  return { subject, text: lines.join('\n') }
}

export interface EmailMessage {
  to: string[]
  subject: string
  text: string
}

export type EmailSender = (config: EmailConfig, message: EmailMessage) => Promise<void>

export async function nodemailerSender(config: SmtpConfig, message: EmailMessage): Promise<void> {
  const transport = createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    requireTLS: !config.secure && config.requireTls,
    auth: config.user ? { user: config.user, pass: config.pass ?? '' } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  })
  try {
    await transport.sendMail({
      from: config.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
    })
  } finally {
    transport.close()
  }
}

interface CloudflareEnvelope {
  success?: boolean
  errors?: { code?: number; message?: string }[]
  result?: {
    delivered?: string[]
    queued?: string[]
    permanent_bounces?: string[]
    suppressed_recipients?: string[]
  }
}

/** HTTP statuses where the same request can succeed later. */
const retryable = (status: number) =>
  status === 408 || status === 409 || status === 429 || status >= 500

/**
 * Send through Cloudflare Email Sending
 * (`POST /accounts/{id}/email/sending/send`). Throws EmailDeliveryError.
 */
export async function cloudflareSender(
  config: CloudflareEmailConfig,
  message: EmailMessage,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  let response: Response
  try {
    response = await fetchImpl(
      `${CLOUDFLARE_API}/accounts/${encodeURIComponent(config.accountId)}/email/sending/send`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${config.apiToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          from: parseSender(config.from),
          to: message.to,
          subject: message.subject,
          text: message.text,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      }
    )
  } catch (error) {
    throw new EmailDeliveryError(error instanceof Error ? error.message : String(error), false)
  }
  let body: CloudflareEnvelope | null = null
  try {
    body = (await response.json()) as CloudflareEnvelope
  } catch {
    // ignore: a non-JSON reply is judged by its status alone.
  }
  if (!response.ok || body?.success === false) {
    const first = body?.errors?.[0]
    const detail = [first?.code, first?.message].filter((part) => part !== undefined).join(' ')
    const text = `HTTP ${response.status}${detail ? `: ${detail}` : ''}`
    throw new EmailDeliveryError(
      text.replace(/[\r\n]+/g, ' ').slice(0, 300),
      !retryable(response.status)
    )
  }
  const result = body?.result
  const accepted = (result?.delivered?.length ?? 0) + (result?.queued?.length ?? 0)
  const refused =
    (result?.permanent_bounces?.length ?? 0) + (result?.suppressed_recipients?.length ?? 0)
  if (result && accepted === 0 && refused > 0) {
    throw new EmailDeliveryError('every recipient bounced or is suppressed', true)
  }
}

/** The transport the config names. */
export const deliverEmail: EmailSender = (config, message) =>
  config.provider === 'cloudflare'
    ? cloudflareSender(config, message)
    : nodemailerSender(config, message)

export async function sendEmail(
  config: EmailConfig | null | undefined,
  recipients: string[],
  payload: NotificationPayload,
  sender: EmailSender = deliverEmail
): Promise<DeliveryResult> {
  if (!config) {
    return { ok: false, permanent: true, error: 'Outgoing mail is not configured' }
  }
  try {
    await sender(config, { to: recipients, ...renderEmail(payload) })
    return { ok: true }
  } catch (error) {
    // ignore: the failure becomes the delivery result, which the outbox records and retries.
    const message = error instanceof Error ? error.message : String(error)
    if (error instanceof EmailDeliveryError) {
      return {
        ok: false,
        permanent: error.permanent,
        error: `${config.provider ?? 'smtp'}: ${message}`,
      }
    }
    const code = (error as { responseCode?: unknown }).responseCode
    // 5xx SMTP replies are permanent rejections; everything else may recover.
    const permanent = typeof code === 'number' && code >= 500 && code < 600
    return { ok: false, permanent, error: `${config.provider ?? 'smtp'}: ${message}` }
  }
}
