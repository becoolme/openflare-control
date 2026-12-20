import { S3Error } from './r2S3Error.js'

const MALFORMED_DELETE_XML =
  'The XML you provided was not well-formed or did not validate against our published schema.'

function xmlCodePoint(value: number): string {
  return Number.isInteger(value) && value >= 0 && value <= 0x10ffff
    ? String.fromCodePoint(value)
    : '\uFFFD'
}

function xmlUnescape(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => xmlCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => xmlCodePoint(Number(dec)))
    .replaceAll('&amp;', '&')
}

function malformed(): S3Error {
  return new S3Error(400, 'MalformedXML', MALFORMED_DELETE_XML)
}

/**
 * Remove every `open`...`close` span and return the removed inner texts.
 * Scans forward with `indexOf`, so the cost stays linear in the document size
 * even when a span is never closed (a lazy regex would rescan from each opener).
 */
function takeSpans(
  xml: string,
  open: string,
  close: string
): { rest: string; inner: string[]; unclosed: boolean } {
  const inner: string[] = []
  const rest: string[] = []
  let at = 0
  for (;;) {
    const start = xml.indexOf(open, at)
    if (start < 0) break
    const end = xml.indexOf(close, start + open.length)
    if (end < 0) {
      rest.push(xml.slice(at))
      return { rest: rest.join(''), inner, unclosed: true }
    }
    rest.push(xml.slice(at, start))
    inner.push(xml.slice(start + open.length, end))
    at = end + close.length
  }
  rest.push(xml.slice(at))
  return { rest: rest.join(''), inner, unclosed: false }
}

/** Body of the single `<Delete>` element that must make up the whole document. */
function deleteBody(document: string): string {
  let text = document.replace(/^\uFEFF/, '').trim()
  if (/^<\?xml\s/i.test(text)) {
    const end = text.indexOf('?>')
    if (end < 0) throw malformed()
    text = text.slice(end + 2).trimStart()
  }
  const openEnd = text.indexOf('>')
  if (openEnd < 0 || !/^<Delete(?:\s|$)/.test(text.slice(0, openEnd))) throw malformed()
  const close = text.indexOf('</Delete>', openEnd + 1)
  if (close < 0 || close + '</Delete>'.length !== text.length) throw malformed()
  return text.slice(openEnd + 1, close)
}

export function parseDeleteObjectsXml(xml: string): { keys: string[]; quiet: boolean } {
  if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) throw malformed()
  const comments = takeSpans(xml, '<!--', '-->')
  if (comments.unclosed) throw malformed()
  const spans = takeSpans(deleteBody(comments.rest), '<Key>', '</Key>')
  if (spans.unclosed) throw malformed()
  if (spans.inner.length === 0) {
    throw new S3Error(400, 'MalformedXML', 'The Delete request did not include any Key elements.')
  }
  if (spans.inner.length > 1000) {
    throw new S3Error(400, 'MalformedXML', 'A Delete request may contain at most 1000 keys.')
  }
  const keys = spans.inner.map((raw) => {
    const key = xmlUnescape(raw)
    if (!key || Buffer.byteLength(key, 'utf8') > 1024) {
      throw new S3Error(400, 'InvalidArgument', 'One or more object keys are invalid')
    }
    return key
  })
  const quiet = takeSpans(spans.rest, '<Quiet>', '</Quiet>').inner.some(
    (value) => value.trim().toLowerCase() === 'true'
  )
  return { keys, quiet }
}
