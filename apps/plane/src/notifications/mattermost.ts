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

/**
 * Neutralize live markdown in tenant-controlled text before interpolation.
 * Two independent layers, because they defend different mechanisms:
 *
 * - Backslash-escaping the ASCII punctuation CommonMark treats as escapable
 *   keeps `[text](url)`, emphasis and code spans from rendering actively.
 * - Mentions are a Mattermost extension with no backslash escape, so `@` at a
 *   token boundary (start, whitespace or opening punctuation) followed by a
 *   word character is broken with a zero-width space. That covers @channel,
 *   @here, @all and user mentions while leaving `user@example` addresses
 *   intact — the `@` there is mid-token and never triggered a mention.
 */
export function escapeMattermostMarkdown(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/([*_`|[\]()<>])/g, '\\$1')
    .replace(/(^|[\s([{'"«„“”‘’„]])@(?=\w)/gm, '$1@\u200B')
}

export function renderMattermostMessage(payload: NotificationPayload): MattermostMessage {
  const title = clip(oneLine(payload.title) || payload.type, 200)
  const summary = clip(payload.summary.trim() || 'No details supplied.', 7000)
  // The details fence is structurally safe without escaping: JSON.stringify
  // emits no literal newlines inside strings, so every output line starts
  // with indentation, a bracket or a quote — a closing fence (up to three
  // leading spaces, then backticks) can never form inside the payload, and
  // Mattermost neither renders markdown nor triggers mentions inside fenced
  // code. Title and summary are interpolated as live markdown and must be
  // escaped.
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
  const safeTitle = escapeMattermostMarkdown(title)
  const safeSummary = escapeMattermostMarkdown(summary)
  return {
    username: 'OpenFlare',
    text: clip(
      `${SEVERITY_ICON[payload.severity]} **OpenFlare: ${safeTitle}**\n\n${safeSummary}${detail}\n\n${context}`,
      16000
    ),
  }
}
