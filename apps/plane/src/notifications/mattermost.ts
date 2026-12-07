import type { NotificationPayload } from './events.js'

/** Mattermost incoming webhooks accept Slack-shaped markdown posts. */
export interface MattermostMessage {
  text: string
  username: string
}

const clip = (value: string, max: number): string =>
  value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value

const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim()

export function maskMattermostUrl(raw: string): string {
  try {
    const url = new URL(raw)
    return `${url.protocol}//${url.host}/…${url.search ? '?…' : ''}`
  } catch {
    return '***'
  }
}

const SEVERITY_ICON = {
  info: ':information_source:',
  warning: ':warning:',
  error: ':rotating_light:',
} as const

export function renderMattermostMessage(payload: NotificationPayload): MattermostMessage {
  const title = clip(oneLine(payload.title) || payload.type, 200)
  const summary = clip(payload.summary.trim() || 'No details supplied.', 7000)
  const detail = Object.keys(payload.data).length
    ? `\n\n**Details:**\n\`\`\`\n${clip(JSON.stringify(payload.data, null, 2), 6000)}\n\`\`\``
    : ''
  const context = [
    `\`${payload.type}\``,
    `severity: ${payload.severity}`,
    payload.teamId ? `team: ${payload.teamId}` : 'installation-wide',
    payload.createdAt,
    payload.id,
  ].join(' · ')
  return {
    username: 'OpenFlare',
    text: clip(
      `${SEVERITY_ICON[payload.severity]} **OpenFlare: ${title}**\n\n${summary}${detail}\n\n${context}`,
      16000
    ),
  }
}
