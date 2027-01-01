/**
 * Zero-dependency syntax highlighting for read-only result display.
 *
 * The console does not ship a highlighting library: CodeMirror is present but
 * only carries the JavaScript grammar (it drives the module editor), and its
 * editor runtime is far too heavy for rendering static output. Browser Run
 * results are dominated by HTML source, so these tokenizers cover HTML/XML-ish
 * markup plus JSON. They are total by design — malformed input degrades to
 * plain text spans rather than throwing, because the content is untrusted
 * output of an arbitrary page render. Tokens are rendered as text nodes (never
 * HTML), so no sanitization is needed downstream.
 */
export type CodeLang = 'html' | 'json' | 'text'

export type HighlightTokenType =
  | 'text'
  | 'tag'
  | 'attr'
  | 'string'
  | 'comment'
  | 'doctype'
  | 'punct'
  | 'key'
  | 'number'
  | 'literal'

export interface HighlightToken {
  type: HighlightTokenType
  text: string
}

const ASCII_LETTER = /[A-Za-z]/

/* Raw-text elements: their content is never markup, so a `<` inside an inline
 * script must not restart tag scanning (it would swallow the rest of the
 * document into a broken tag). The spec list of raw-text/escapable raw-text
 * elements is script/style plus textarea/title. */
const RAWTEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title'])

function push(tokens: HighlightToken[], type: HighlightTokenType, text: string): void {
  if (!text) return
  const last = tokens[tokens.length - 1]
  if (last && last.type === type) last.text += text
  else tokens.push({ type, text })
}

/** Scan one markup tag (`<div …>`, `</div>`, `<br/>`) starting at `start`
 * (which indexes the opening `<`). Returns the index just past the tag plus
 * the lowercased tag name and how it ended. Malformed input simply consumes
 * to the end of input; every byte is still emitted exactly once. */
function scanTag(
  source: string,
  start: number,
  tokens: HighlightToken[]
): { end: number; name: string; selfClosed: boolean; closing: boolean } {
  const closing = source.startsWith('</', start)
  push(tokens, 'punct', closing ? '</' : '<')
  let i = start + (closing ? 2 : 1)
  const eatWhitespace = () => {
    const wsStart = i
    while (i < source.length && /\s/.test(source.charAt(i))) i++
    push(tokens, 'text', source.slice(wsStart, i))
  }
  const nameStart = i
  while (i < source.length && /[A-Za-z0-9._:-]/.test(source.charAt(i))) i++
  const name = source.slice(nameStart, i).toLowerCase()
  push(tokens, 'tag', source.slice(nameStart, i))
  let selfClosed = false
  let done = false
  while (!done && i < source.length) {
    const ch = source.charAt(i)
    if (/\s/.test(ch)) {
      eatWhitespace()
    } else if (ch === '>') {
      push(tokens, 'punct', '>')
      i++
      done = true
    } else if (ch === '/' && source.charAt(i + 1) === '>') {
      push(tokens, 'punct', '/>')
      i += 2
      selfClosed = true
      done = true
    } else {
      /* Attribute name: everything up to whitespace, `=`, `>` or a `/>`
       * sequence. Quoted attribute values are one string token; the quotes
       * stay inside it so the span count stays low on attribute-heavy HTML. */
      const attrStart = i
      while (
        i < source.length &&
        !/[\s=>]/.test(source.charAt(i)) &&
        !(source.charAt(i) === '/' && source.charAt(i + 1) === '>')
      )
        i++
      push(tokens, 'attr', source.slice(attrStart, i))
      eatWhitespace()
      if (source.charAt(i) === '=') {
        push(tokens, 'punct', '=')
        i++
        eatWhitespace()
        const quote = source.charAt(i)
        if (quote === '"' || quote === "'") {
          const valueStart = i
          i++
          while (i < source.length && source.charAt(i) !== quote) i++
          if (i < source.length) i++
          push(tokens, 'string', source.slice(valueStart, i))
        } else if (i < source.length && !/[\s>]/.test(quote)) {
          const valueStart = i
          while (i < source.length && !/[\s>]/.test(source.charAt(i))) i++
          push(tokens, 'string', source.slice(valueStart, i))
        }
      }
    }
  }
  return { end: i, name, selfClosed, closing }
}

/** Tokenize HTML/XML-ish markup. Not a parser: nesting is not tracked and
 * input that fails validation in a real browser still produces a complete,
 * lossless token stream — the concatenation of all token texts is exactly the
 * input, so nothing is ever hidden from the operator. */
export function tokenizeHtml(source: string): HighlightToken[] {
  const tokens: HighlightToken[] = []
  let i = 0
  while (i < source.length) {
    if (source.charAt(i) !== '<') {
      const textStart = i
      while (i < source.length && source.charAt(i) !== '<') i++
      push(tokens, 'text', source.slice(textStart, i))
      continue
    }
    const next = source.charAt(i + 1)
    if (source.startsWith('<!--', i)) {
      const close = source.indexOf('-->', i + 4)
      const end = close === -1 ? source.length : close + 3
      push(tokens, 'comment', source.slice(i, end))
      i = end
    } else if (source.startsWith('<![CDATA[', i)) {
      const close = source.indexOf(']]>', i + 9)
      const end = close === -1 ? source.length : close + 3
      push(tokens, 'doctype', source.slice(i, end))
      i = end
    } else if (next === '!' || next === '?') {
      const close = source.indexOf('>', i + 2)
      const end = close === -1 ? source.length : close + 1
      push(tokens, 'doctype', source.slice(i, end))
      i = end
    } else if (
      ASCII_LETTER.test(next) ||
      (next === '/' && ASCII_LETTER.test(source.charAt(i + 2)))
    ) {
      const tag = scanTag(source, i, tokens)
      i = tag.end
      if (!tag.closing && !tag.selfClosed && RAWTEXT_ELEMENTS.has(tag.name)) {
        const closer = `</${tag.name}`
        const rest = source.slice(i).toLowerCase()
        const closeAt = rest.indexOf(closer)
        if (closeAt === -1) {
          push(tokens, 'text', source.slice(i))
          i = source.length
        } else {
          push(tokens, 'text', source.slice(i, i + closeAt))
          i += closeAt
        }
      }
    } else {
      /* A `<` that cannot open markup (followed by whitespace, digits or
       * EOF) is literal text — common in rendered pages with inline math
       * or unescaped comparisons. */
      push(tokens, 'text', '<')
      i++
    }
  }
  return tokens
}

const JSON_NUMBER = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/

/** Tokenize JSON text. Keys (strings followed by `:`) are distinguished from
 * plain string values; anything outside the JSON grammar degrades to text. */
export function tokenizeJson(source: string): HighlightToken[] {
  const tokens: HighlightToken[] = []
  let i = 0
  while (i < source.length) {
    const ch = source.charAt(i)
    if (/\s/.test(ch)) {
      const start = i
      while (i < source.length && /\s/.test(source.charAt(i))) i++
      push(tokens, 'text', source.slice(start, i))
    } else if (ch === '"') {
      const start = i
      i++
      while (i < source.length && source.charAt(i) !== '"') {
        if (source.charAt(i) === '\\') i++
        i++
      }
      if (i < source.length) i++
      let lookahead = i
      while (lookahead < source.length && /\s/.test(source.charAt(lookahead))) lookahead++
      push(tokens, source.charAt(lookahead) === ':' ? 'key' : 'string', source.slice(start, i))
    } else if (ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === ',' || ch === ':') {
      push(tokens, 'punct', ch)
      i++
    } else if (source.startsWith('true', i)) {
      push(tokens, 'literal', 'true')
      i += 4
    } else if (source.startsWith('false', i)) {
      push(tokens, 'literal', 'false')
      i += 5
    } else if (source.startsWith('null', i)) {
      push(tokens, 'literal', 'null')
      i += 4
    } else if (/\d/.test(ch) || (ch === '-' && /\d/.test(source.charAt(i + 1)))) {
      const match = JSON_NUMBER.exec(source.slice(i))
      if (match) {
        push(tokens, 'number', match[0])
        i += match[0].length
      } else {
        push(tokens, 'text', ch)
        i++
      }
    } else {
      push(tokens, 'text', ch)
      i++
    }
  }
  return tokens
}

/** Pick a tokenizer for result content. The result content-type is
 * authoritative when present; otherwise sniff the first non-whitespace byte —
 * Browser Run `content` results are HTML documents and JSON-ish endpoints are
 * common enough to be worth the guess. Everything else renders plainly. */
export function detectCodeLang(contentType: string | null | undefined, body: string): CodeLang {
  const ct = (contentType ?? '').toLowerCase()
  if (ct.includes('html') || ct.includes('xml')) return 'html'
  if (ct.includes('json')) return 'json'
  const head = body.trimStart().charAt(0)
  if (head === '<') return 'html'
  if (head === '{' || head === '[') return 'json'
  return 'text'
}

export function highlightCode(code: string, lang: CodeLang): HighlightToken[] {
  if (!code) return []
  if (lang === 'html') return tokenizeHtml(code)
  if (lang === 'json') return tokenizeJson(code)
  return [{ type: 'text', text: code }]
}
