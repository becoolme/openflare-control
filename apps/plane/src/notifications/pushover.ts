import { OfControlError } from 'openflare-control'
import type { NotificationPayload } from './events.js'

/**
 * Pushover channel. The canonical channel URL carries the application token
 * and the user/group key in its query string, sealed at rest:
 *
 *   https://api.pushover.net/1/messages.json?token=<app-token>&user=<user-key>
 *
 * At delivery time both are lifted into the JSON body and the query is
 * stripped, so they never appear in a request line.
 */
export interface PushoverMessage {
  token: string
  user: string
  title: string
  message: string
  priority: number
}

const clip = (value: string, max: number): string =>
  value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value

const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim()

export function maskPushoverUrl(raw: string): string {
  try {
    const url = new URL(raw)
    return `${url.protocol}//${url.host}${url.pathname}?…`
  } catch {
    return '***'
  }
}

/** Create/patch-time shape validation, on top of the generic webhook URL checks. */
export function assertPushoverUrl(url: URL): void {
  if (!url.searchParams.get('token') || !url.searchParams.get('user')) {
    throw new OfControlError(
      400,
      'pushover url must carry token and user query parameters: https://api.pushover.net/1/messages.json?token=<app-token>&user=<user-key>'
    )
  }
}

/** Pushover priorities: -1 quiet, 0 normal, 1 high. Emergency (2) needs
 *  retry/expire mechanics and is deliberately not used. */
const PRIORITIES = { info: -1, warning: 0, error: 1 } as const

/** Pushover caps messages at 1024 characters and titles at 250. */
export function renderPushoverMessage(
  payload: NotificationPayload,
  token: string,
  user: string
): PushoverMessage {
  const detail = Object.keys(payload.data).length ? `\n\n${JSON.stringify(payload.data)}` : ''
  return {
    token,
    user,
    title: clip(`OpenFlare: ${oneLine(payload.title) || payload.type}`, 250),
    message: clip(
      `${payload.summary.trim() || 'No details supplied.'}${detail}\n\n${[
        payload.type,
        `severity: ${payload.severity}`,
        payload.teamId ? `team: ${payload.teamId}` : 'installation-wide',
        payload.createdAt,
      ].join(' · ')}`,
      1024
    ),
    priority: PRIORITIES[payload.severity],
  }
}

/** Final request: token and user lifted out of the canonical URL into the body. */
export function preparePushoverDelivery(
  rawUrl: string,
  payload: NotificationPayload
): { url: string; body: string } {
  const url = new URL(rawUrl)
  const token = url.searchParams.get('token') ?? ''
  const user = url.searchParams.get('user') ?? ''
  url.search = ''
  return {
    url: url.toString(),
    body: JSON.stringify(renderPushoverMessage(payload, token, user)),
  }
}
