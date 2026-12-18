import type { NotificationPayload } from './events.js'

/** Lark/Feishu custom bot webhook message (text type). */
export interface LarkMessage {
  msg_type: 'text'
  content: { text: string }
}

const clip = (value: string, max: number): string =>
  value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value

const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim()

export function maskLarkUrl(raw: string): string {
  try {
    const url = new URL(raw)
    return `${url.protocol}//${url.host}/…${url.search ? '?…' : ''}`
  } catch {
    return '***'
  }
}

export function renderLarkMessage(payload: NotificationPayload): LarkMessage {
  const title = clip(oneLine(payload.title) || payload.type, 200)
  const detail = Object.keys(payload.data).length
    ? `\n\nDetails:\n${JSON.stringify(payload.data, null, 2)}`
    : ''
  return {
    msg_type: 'text',
    content: {
      text: clip(
        `OpenFlare: ${title}\n\n${payload.summary.trim() || 'No details supplied.'}${detail}\n\n${[
          payload.type,
          `severity: ${payload.severity}`,
          payload.teamId ? `team: ${payload.teamId}` : 'installation-wide',
          payload.createdAt,
          payload.id,
        ].join(' · ')}`,
        7000
      ),
    },
  }
}
