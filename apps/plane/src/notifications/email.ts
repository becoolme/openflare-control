import { createTransport } from 'nodemailer'
import { OfControlError } from 'openflare-control'
import { envSecret } from '../envSecret.js'
import type { DeliveryResult } from './webhook.js'
import type { NotificationPayload } from './events.js'

export interface SmtpConfig {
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

/**
 * SMTP settings from the environment. Returns null when PLANE_SMTP_HOST is
 * unset — email channels are then rejected at creation with a clear error.
 */
export function smtpConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SmtpConfig | null {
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

export type EmailSender = (
  config: SmtpConfig,
  message: { to: string[]; subject: string; text: string }
) => Promise<void>

export const nodemailerSender: EmailSender = async (config, message) => {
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

export async function sendEmail(
  config: SmtpConfig | null | undefined,
  recipients: string[],
  payload: NotificationPayload,
  sender: EmailSender = nodemailerSender
): Promise<DeliveryResult> {
  if (!config) {
    return { ok: false, permanent: true, error: 'SMTP is not configured (PLANE_SMTP_HOST unset)' }
  }
  try {
    await sender(config, { to: recipients, ...renderEmail(payload) })
    return { ok: true }
  } catch (error) {
    const code = (error as { responseCode?: unknown }).responseCode
    const message = error instanceof Error ? error.message : String(error)
    // 5xx SMTP replies are permanent rejections; everything else may recover.
    const permanent = typeof code === 'number' && code >= 500 && code < 600
    return { ok: false, permanent, error: `smtp: ${message}` }
  }
}
