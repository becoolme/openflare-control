import type { NotificationPayload } from './events.js'

export interface DiscordMessage {
  content: string
  username: 'OpenFlare'
  allowed_mentions: { parse: [] }
  embeds: [
    {
      title: string
      description: string
      color: number
      timestamp: string
      footer: { text: string }
    },
  ]
}

const clip = (value: string, max: number): string =>
  value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value

const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim()

const COLORS = {
  info: 0x2563eb,
  warning: 0xd97706,
  error: 0xdc2626,
} as const

export function maskDiscordWebhookUrl(raw: string): string {
  try {
    const url = new URL(raw)
    return `${url.protocol}//${url.host}/…${url.search ? '?…' : ''}`
  } catch {
    return '***'
  }
}

export function discordWebhookDeliveryUrl(raw: string): string {
  const url = new URL(raw)
  // Discord otherwise answers before the message is durably saved: `wait=false`
  // can return success for a message that is not actually delivered.
  url.searchParams.set('wait', 'true')
  return url.toString()
}

export function escapeDiscordMarkdown(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/([*_~`|[\]()<>])/g, '\\$1')
}

export function renderDiscordMessage(payload: NotificationPayload): DiscordMessage {
  const title = clip(oneLine(payload.title) || payload.type, 200)
  const summary = payload.summary.trim() || 'No details supplied.'
  const safeSummary = escapeDiscordMarkdown(summary)
  const detail = Object.keys(payload.data).length
    ? `\n\nDetails:\n${escapeDiscordMarkdown(JSON.stringify(payload.data, null, 2))}`
    : ''
  const description = clip(`${safeSummary}${detail}`, 3900)
  const footer = escapeDiscordMarkdown(
    clip(
      [
        payload.type,
        `severity: ${payload.severity}`,
        payload.teamId ? `team: ${payload.teamId}` : 'installation-wide',
        payload.id,
      ].join(' · '),
      300
    )
  )
  const safeTitle = escapeDiscordMarkdown(title)
  return {
    content: clip(`OpenFlare ${payload.type}: ${safeTitle} — ${oneLine(safeSummary)}`, 1000),
    username: 'OpenFlare',
    // Webhook text and embed data contain tenant-controlled strings. Never let
    // notification content turn into a mass/user/role mention.
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: clip(`OpenFlare: ${safeTitle}`, 256),
        description,
        color: COLORS[payload.severity],
        timestamp: payload.createdAt,
        footer: { text: footer },
      },
    ],
  }
}
