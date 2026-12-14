import { describe, expect, it } from 'vitest'
import {
  intInRange,
  queueBodyView,
  secondsHint,
  sendBodyError,
  sendPayloadBytes,
  utf8Length,
} from '../app/utils/queueMessage'

describe('queueBodyView', () => {
  it('pretty-prints JSON and falls back to raw text when it does not parse', () => {
    expect(queueBodyView('{"order":42}', 'json')).toEqual({
      kind: 'json',
      label: 'JSON',
      text: '{\n  "order": 42\n}',
    })
    expect(queueBodyView('{oops', 'json')).toMatchObject({ kind: 'text', text: '{oops' })
  })

  it('shows text as-is and labels a missing content type as text', () => {
    expect(queueBodyView('hello', 'text')).toEqual({ kind: 'text', label: 'text', text: 'hello' })
    expect(queueBodyView('hello', undefined).label).toBe('text')
  })

  it('hex-dumps base64 binary bodies and keeps non-base64 ones as delivered', () => {
    const view = queueBodyView(btoa('AB\u0000'), 'bytes')
    expect(view.kind).toBe('binary')
    expect(view.label).toBe('bytes · 3 B · hex')
    expect(view.text).toBe('000000  41 42 00')
    expect(queueBodyView('not base64!', 'bytes')).toMatchObject({
      kind: 'text',
      text: 'not base64!',
    })
  })
})

describe('send dialog validation', () => {
  it('reports JSON parse errors inline and enforces the 128 KiB limit in UTF-8 bytes', () => {
    expect(sendBodyError('{"a":1}', 'json')).toBe('')
    expect(sendBodyError('{a}', 'json')).toMatch(/^Invalid JSON: /)
    expect(sendBodyError('{a}', 'text')).toBe('')
    expect(utf8Length('é')).toBe(2)
    expect(sendBodyError('é'.repeat(65_537), 'text')).toMatch(/128 KiB/)
  })

  it('accepts only integers in range (an emptied number input is "")', () => {
    expect(intInRange(0, 0, 86400)).toBe(true)
    expect(intInRange(86400, 0, 86400)).toBe(true)
    expect(intInRange('', 0, 86400)).toBe(false)
    expect(intInRange(1.5, 0, 86400)).toBe(false)
    expect(intInRange(86401, 0, 86400)).toBe(false)
  })
})

describe('send dialog base64 input', () => {
  it('validates base64 and only for bytes', () => {
    expect(sendBodyError('AAH+/w==', 'bytes', 'base64')).toBe('')
    expect(sendBodyError('AAH+\n/w==', 'bytes', 'base64')).toBe('')
    expect(sendBodyError('not base64!', 'bytes', 'base64')).toBe('Invalid base64')
    expect(sendBodyError('AAE', 'bytes', 'base64')).toBe('Invalid base64')
    expect(sendBodyError('AAE=', 'text', 'base64')).toMatch(/only for bytes/)
  })
  it('counts decoded bytes for base64 and UTF-8 bytes otherwise', () => {
    expect(sendPayloadBytes('AAH+/w==', 'base64')).toBe(4)
    expect(sendPayloadBytes('é')).toBe(2)
    expect(sendPayloadBytes('!!', 'base64')).toBe(0)
  })
})

describe('secondsHint', () => {
  it('adds a human-readable breakdown past one minute', () => {
    expect(secondsHint(30)).toBe('30 s')
    expect(secondsHint(90)).toBe('90 s (1 min 30 s)')
    expect(secondsHint(3600)).toBe('3600 s (1 h)')
    expect(secondsHint(null)).toBe('')
  })
})
