import type { NotificationPayload } from './events.js'

export interface GotifyMessage {
  title: string
  message: string
  priority: number
}

const clip = (value: string, max: number): string =>
  value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value
const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim()
const PRIORITIES = { info: 2, warning: 5, error: 8 } as const

export function maskGotifyUrl(raw: string): string {
  try {
    const url = new URL(raw)
    return `${url.protocol}//${url.host}/…${url.search ? '?…' : ''}`
  } catch {
    return '***'
  }
}

export function renderGotifyMessage(payload: NotificationPayload): GotifyMessage {
  const title = clip(oneLine(payload.title) || payload.type, 180)
  const detail = Object.keys(payload.data).length
    ? `\n\nDetails:\n${JSON.stringify(payload.data, null, 2)}`
    : ''
  return {
    title: clip(`OpenFlare: ${title}`, 200),
    message: clip(
      `${payload.summary.trim() || 'No details supplied.'}${detail}\n\n${[
        payload.type,
        `severity: ${payload.severity}`,
        payload.teamId ? `team: ${payload.teamId}` : 'installation-wide',
        payload.createdAt,
        payload.id,
      ].join(' · ')}`,
      7000
    ),
    priority: PRIORITIES[payload.severity],
  }
}
