import type { NotificationPayload } from './events.js'

interface SlackText {
  type: 'plain_text'
  text: string
}

export interface SlackMessage {
  text: string
  blocks: Array<
    | { type: 'header'; text: SlackText }
    | { type: 'section'; text: SlackText }
    | { type: 'context'; elements: SlackText[] }
  >
}

const clip = (value: string, max: number): string =>
  value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value

const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim()

export function escapeSlackMrkdwn(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function maskSlackWebhookUrl(raw: string): string {
  try {
    const url = new URL(raw)
    return `${url.protocol}//${url.host}/…${url.search ? '?…' : ''}`
  } catch {
    return '***'
  }
}

export function renderSlackMessage(payload: NotificationPayload): SlackMessage {
  const title = clip(oneLine(payload.title) || payload.type, 120)
  const summary = clip(payload.summary.trim() || 'No details supplied.', 2800)
  const context = clip(
    [
      payload.type,
      `severity: ${payload.severity}`,
      payload.teamId ? `team: ${payload.teamId}` : 'installation-wide',
      payload.createdAt,
      payload.id,
    ].join(' · '),
    300
  )
  const blocks: SlackMessage['blocks'] = [
    { type: 'header', text: { type: 'plain_text', text: clip(`OpenFlare: ${title}`, 150) } },
    { type: 'section', text: { type: 'plain_text', text: clip(summary, 2900) } },
  ]
  if (Object.keys(payload.data).length > 0) {
    blocks.push({
      type: 'section',
      text: {
        type: 'plain_text',
        text: clip(`Details:\n${JSON.stringify(payload.data, null, 2)}`, 2900),
      },
    })
  }
  blocks.push({ type: 'context', elements: [{ type: 'plain_text', text: context }] })
  return {
    text: clip(
      escapeSlackMrkdwn(`OpenFlare ${payload.type}: ${title} — ${oneLine(payload.summary)}`),
      500
    ),
    blocks,
  }
}
