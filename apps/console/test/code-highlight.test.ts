import { describe, expect, it } from 'vitest'
import {
  detectCodeLang,
  highlightCode,
  tokenizeHtml,
  tokenizeJson,
  type HighlightToken,
} from '~/utils/codeHighlight'

/** Losslessness invariant: concatenated token text must reproduce the input
 * byte-for-byte — highlighting may recolor, it may never hide content. */
const joined = (tokens: HighlightToken[]) => tokens.map((t) => t.text).join('')
const types = (tokens: HighlightToken[]) => tokens.map((t) => t.type)
const textsOf = (tokens: HighlightToken[], type: string) =>
  tokens.filter((t) => t.type === type).map((t) => t.text)

describe('tokenizeHtml', () => {
  it('is lossless for every input shape', () => {
    const inputs = [
      '',
      'plain text, no markup',
      '<!DOCTYPE html><html><head><title>t</title></head><body><h1 class="x">hi</h1></body></html>',
      '<div class=unquoted id=\'single\' data-x="double">body</div>',
      '<input type="checkbox" disabled/>',
      '<!-- comment --><p>a</p>',
      '<!doctype html',
      '<!-- unterminated comment',
      '<div class="unterminated',
      'a < b and c > d',
      '2 <3> not a tag but <x is',
      '<script>if (a < b) { x("</div>") }</script><p>after</p>',
      '<script>never closed <div>',
      '<br/>text',
      '</ div > not a close tag',
      '<svg viewBox="0 0 1 1"><path d="M0 0"/></svg>',
      '<![CDATA[ raw > data ]]>',
      '<p>multi\nline\ttext</p>',
    ]
    for (const input of inputs) expect(joined(tokenizeHtml(input))).toBe(input)
  })

  it('distinguishes tags, attributes, strings and punctuation', () => {
    const tokens = tokenizeHtml('<div class="box" id=main>hi</div>')
    expect(types(tokens)).toEqual([
      'punct',
      'tag',
      'text',
      'attr',
      'punct',
      'string',
      'text',
      'attr',
      'punct',
      'string',
      'punct',
      'text',
      'punct',
      'tag',
      'punct',
    ])
    expect(textsOf(tokens, 'tag')).toEqual(['div', 'div'])
    expect(textsOf(tokens, 'attr')).toEqual(['class', 'id'])
    expect(textsOf(tokens, 'string')).toEqual(['"box"', 'main'])
    expect(tokens.filter((t) => t.type === 'text' && t.text === 'hi')).toHaveLength(1)
  })

  it('marks comments and doctypes', () => {
    expect(textsOf(tokenizeHtml('<!-- note --><p>x</p>'), 'comment')).toEqual(['<!-- note -->'])
    expect(tokenizeHtml('<!DOCTYPE html><p>x</p>')[0]).toEqual({
      type: 'doctype',
      text: '<!DOCTYPE html>',
    })
  })

  it('treats script contents as raw text even when they contain angle brackets', () => {
    const tokens = tokenizeHtml(
      '<script type="text/javascript">if (a < b) go()</script><b>after</b>'
    )
    const raw = textsOf(tokens, 'text').find((t) => t.includes('if (a < b)'))
    expect(raw).toBe('if (a < b) go()')
    expect(textsOf(tokens, 'tag')).toEqual(['script', 'script', 'b', 'b'])
  })

  it('does not treat a bare less-than as a tag open', () => {
    const tokens = tokenizeHtml('<p>a < b</p>')
    expect(textsOf(tokens, 'text')).toContain('a < b')
    expect(textsOf(tokens, 'tag')).toEqual(['p', 'p'])
  })

  it('merges adjacent same-type tokens to keep span counts low', () => {
    const tokens = tokenizeHtml('just text')
    expect(tokens).toEqual([{ type: 'text', text: 'just text' }])
  })
})

describe('tokenizeJson', () => {
  it('is lossless for every input shape', () => {
    const inputs = [
      '',
      '{}',
      '{"a": 1, "b": [true, false, null], "c": {"d": "e"}}',
      '{ "broken": ',
      '{"esc\\"aped": "x"}',
      '[1, -2.5e+10, 0]',
      'not json at all',
      '{"key" :  "spacey"}',
    ]
    for (const input of inputs) expect(joined(tokenizeJson(input))).toBe(input)
  })

  it('distinguishes keys from plain strings', () => {
    const tokens = tokenizeJson('{"name": "value", "nested": {"x": 1}}')
    expect(textsOf(tokens, 'key')).toEqual(['"name"', '"nested"', '"x"'])
    expect(textsOf(tokens, 'string')).toEqual(['"value"'])
  })

  it('marks numbers, literals and punctuation', () => {
    const tokens = tokenizeJson('{"n": -2.5e3, "t": true, "z": null}')
    expect(textsOf(tokens, 'number')).toEqual(['-2.5e3'])
    expect(textsOf(tokens, 'literal')).toEqual(['true', 'null'])
    expect(textsOf(tokens, 'punct')).toContain('{')
  })

  it('handles escaped quotes inside strings', () => {
    const tokens = tokenizeJson('{"a\\"b": 1}')
    expect(textsOf(tokens, 'key')).toEqual(['"a\\"b"'])
    expect(joined(tokens)).toBe('{"a\\"b": 1}')
  })
})

describe('detectCodeLang', () => {
  it('trusts the content type when present', () => {
    expect(detectCodeLang('text/html; charset=utf-8', 'anything')).toBe('html')
    expect(detectCodeLang('application/xhtml+xml', 'x')).toBe('html')
    expect(detectCodeLang('application/json', 'not json')).toBe('json')
    /* text/plain is a non-committal label: content that is clearly markup
     * still benefits from highlighting, so sniffing wins over it. */
    expect(detectCodeLang('text/plain', '<p>markup</p>')).toBe('html')
    expect(detectCodeLang('text/plain', 'plain output')).toBe('text')
  })

  it('sniffs the first byte when the content type is missing or generic', () => {
    expect(detectCodeLang(null, '  \n<!DOCTYPE html>')).toBe('html')
    expect(detectCodeLang(undefined, '{"a": 1}')).toBe('json')
    expect(detectCodeLang('', '\n [1, 2]')).toBe('json')
    expect(detectCodeLang(null, 'plain output')).toBe('text')
  })
})

describe('highlightCode', () => {
  it('returns no tokens for empty input and one token for plain text', () => {
    expect(highlightCode('', 'html')).toEqual([])
    expect(highlightCode('hello', 'text')).toEqual([{ type: 'text', text: 'hello' }])
  })
})
