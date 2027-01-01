import { OfControlError } from 'openflare-control'
import type { NotificationPayload } from './events.js'

/**
 * ntfy channel. The channel URL is the topic URL:
 *
 *   https://ntfy.sh/<topic>        (or a self-hosted server)
 *
 * ntfy publishes JSON at the server root with the topic inside the body, so
 * delivery rewrites the topic URL accordingly. The topic name is the
 * credential; protected topics can carry credentials in the query string
 * (`?auth=<base64>` per the ntfy docs), which rides along to the publish
 * request's query string (unlike Telegram/Pushover, where credentials move
 * into the body) and is sealed at rest like the rest of the URL.
 */
export interface NtfyMessage {
  topic: string
  title: string
  message: string
  priority: number
  tags: string[]
}

const clip = (value: string, max: number): string =>
  value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value

const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim()

export function maskNtfyUrl(raw: string): string {
  try {
    const url = new URL(raw)
    return `${url.protocol}//${url.host}/…`
  } catch {
    return '***'
  }
}

export function ntfyTopic(url: URL): string | null {
  const path = url.pathname.replace(/^\/+|\/+$/g, '')
  if (path === '' || path.includes('/')) return null
  try {
    return decodeURIComponent(path)
  } catch {
    // Malformed percent-encoding is a bad topic URL (400), not a server error.
    return null
  }
}

/** Create/patch-time shape validation, on top of the generic webhook URL checks. */
export function assertNtfyUrl(url: URL): void {
  if (ntfyTopic(url) === null) {
    throw new OfControlError(
      400,
      'ntfy url must be a topic url like https://ntfy.sh/<topic> (single path segment)'
    )
  }
}

/** ntfy priorities run 1 (min) to 5 (max/urgent). */
const PRIORITIES = { info: 2, warning: 4, error: 5 } as const
const SEVERITY_TAG = {
  info: 'information_source',
  warning: 'warning',
  error: 'rotating_light',
} as const

export function renderNtfyMessage(payload: NotificationPayload, topic: string): NtfyMessage {
  const detail = Object.keys(payload.data).length
    ? `\n\nDetails:\n${JSON.stringify(payload.data, null, 2)}`
    : ''
  return {
    topic,
    title: clip(`OpenFlare: ${oneLine(payload.title) || payload.type}`, 250),
    message: clip(
      `${payload.summary.trim() || 'No details supplied.'}${detail}\n\n${[
        payload.type,
        `severity: ${payload.severity}`,
        payload.teamId ? `team: ${payload.teamId}` : 'installation-wide',
        payload.createdAt,
        payload.id,
      ].join(' · ')}`,
      3900
    ),
    priority: PRIORITIES[payload.severity],
    tags: [SEVERITY_TAG[payload.severity]],
  }
}

/** Final request: JSON publish at the server root, topic inside the body. */
export function prepareNtfyDelivery(
  rawUrl: string,
  payload: NotificationPayload
): { url: string; body: string } {
  const url = new URL(rawUrl)
  const topic = ntfyTopic(url) ?? ''
  const root = new URL(url)
  root.pathname = '/'
  root.search = url.search // ntfy accepts the same parameters as query aliases
  return {
    url: root.toString(),
    body: JSON.stringify(renderNtfyMessage(payload, topic)),
  }
}
