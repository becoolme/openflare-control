import { OfControlError } from 'openflare-control'
import type { NotificationPayload } from './events.js'

/**
 * Telegram Bot API channel. The canonical channel URL carries everything the
 * delivery needs, sealed at rest like any other channel URL:
 *
 *   https://api.telegram.org/bot<token>/sendMessage?chat_id=<id>
 *
 * `chat_id` rides the query string because the channel model has exactly one
 * secret field. At delivery time it is lifted into the JSON body and the
 * query is stripped. Self-hosted Bot API servers work the same way.
 */
export interface TelegramMessage {
  chat_id: string
  text: string
  parse_mode: 'HTML'
  disable_web_page_preview: true
}

const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim()

export function escapeTelegramHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function maskTelegramUrl(raw: string): string {
  try {
    const url = new URL(raw)
    return `${url.protocol}//${url.host}/bot…/sendMessage?…`
  } catch {
    return '***'
  }
}

/** Create/patch-time shape validation, on top of the generic webhook URL checks. */
export function assertTelegramUrl(url: URL): void {
  if (!/^\/bot[^/]+\/sendMessage\/?$/.test(url.pathname)) {
    throw new OfControlError(
      400,
      'telegram url must look like https://api.telegram.org/bot<token>/sendMessage?chat_id=<id>'
    )
  }
  const chatId = url.searchParams.get('chat_id')
  if (!chatId || !/^-?[0-9]{1,20}$/.test(chatId)) {
    throw new OfControlError(400, 'telegram url must carry a numeric chat_id query parameter')
  }
}

const SEVERITY_ICON = { info: 'ℹ️', warning: '⚠️', error: '🚨' } as const

/** Telegram hard-caps message text at 4096 characters. */
const TELEGRAM_MAX_TEXT = 4096

/**
 * Escape `raw` and clip the result to `max` characters without ever cutting
 * through an HTML entity or a surrogate pair. Clipping happens per part, before
 * the parts are wrapped in tags, so a long message can never truncate a
 * closing `</pre>`/`</code>` tag and turn into HTML Telegram rejects.
 */
export function clipEscapedTelegramHtml(raw: string, max: number): string {
  const escaped = escapeTelegramHtml(raw)
  if (escaped.length <= max) return escaped
  let out = ''
  for (const ch of raw) {
    const piece = escapeTelegramHtml(ch)
    if (out.length + piece.length > max - 1) break
    out += piece
  }
  return `${out}…`
}

export function renderTelegramMessage(
  payload: NotificationPayload,
  chatId: string
): TelegramMessage {
  const title = clipEscapedTelegramHtml(oneLine(payload.title) || payload.type, 200)
  const context = escapeTelegramHtml(
    [
      payload.type,
      `severity: ${payload.severity}`,
      payload.teamId ? `team: ${payload.teamId}` : 'installation-wide',
      payload.createdAt,
      payload.id,
    ].join(' · ')
  )
  const head = `${SEVERITY_ICON[payload.severity]} <b>OpenFlare: ${title}</b>\n\n`
  const tail = `\n\n<code>${context}</code>`
  const budget = Math.max(0, TELEGRAM_MAX_TEXT - head.length - tail.length)
  const detail = Object.keys(payload.data).length
    ? `\n\n<pre>${clipEscapedTelegramHtml(
        JSON.stringify(payload.data, null, 2),
        Math.min(2500, Math.floor(budget / 2))
      )}</pre>`
    : ''
  const summary = clipEscapedTelegramHtml(
    payload.summary.trim() || 'No details supplied.',
    Math.max(0, budget - detail.length)
  )
  return {
    chat_id: chatId,
    text: `${head}${summary}${detail}${tail}`,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  }
}

/** Final request: chat_id lifted out of the canonical URL into the body. */
export function prepareTelegramDelivery(
  rawUrl: string,
  payload: NotificationPayload
): { url: string; body: string } {
  const url = new URL(rawUrl)
  const chatId = url.searchParams.get('chat_id') ?? ''
  url.search = ''
  return {
    url: url.toString(),
    body: JSON.stringify(renderTelegramMessage(payload, chatId)),
  }
}
