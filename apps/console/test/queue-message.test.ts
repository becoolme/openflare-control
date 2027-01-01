import { describe, expect, it } from 'vitest'
import {
  intInRange,
  queueBodyView,
  secondsHint,
  sendBodyError,
  sendPayloadBytes,
  utf8Length,
} from '../app/utils/queueMessage'
import { en } from '~/locales/en'
import { zhCN } from '~/locales/zh-CN'
const enSendMessages = {
  tooLarge: en['queueDetail.send.errorTooLarge'],
  base64Only: en['queueDetail.send.errorBase64Only'],
  invalidBase64: en['queueDetail.send.errorInvalidBase64'],
  invalidJson: (error: string) => en['queueDetail.send.errorInvalidJson'].replace('{error}', error),
}
const bodyError = (
  body: string,
  contentType: 'text' | 'json' | 'bytes',
  encoding: 'utf8' | 'base64' = 'utf8'
) => sendBodyError(body, contentType, encoding, enSendMessages)

const enBodyMessages = {
  jsonUnparsed: en['queueDetail.body.jsonUnparsed'],
  binaryHex: (type: string, count: number) =>
    en['queueDetail.body.binaryHex'].replace('{type}', type).replace('{count}', String(count)),
  asDelivered: (type: string) => en['queueDetail.body.asDelivered'].replace('{type}', type),
  moreBytes: (count: number) => en['queueDetail.body.moreBytes'].replace('{count}', String(count)),
}
const bodyView = (body: string, contentType?: string) =>
  queueBodyView(body, contentType, enBodyMessages)

describe('queueBodyView', () => {
  it('pretty-prints JSON and falls back to raw text when it does not parse', () => {
    expect(bodyView('{"order":42}', 'json')).toEqual({
      kind: 'json',
      label: 'JSON',
      text: '{\n  "order": 42\n}',
    })
    expect(bodyView('{oops', 'json')).toMatchObject({ kind: 'text', text: '{oops' })
  })

  it('shows text as-is and labels a missing content type as text', () => {
    expect(bodyView('hello', 'text')).toEqual({ kind: 'text', label: 'text', text: 'hello' })
    expect(bodyView('hello', undefined).label).toBe('text')
  })

  it('hex-dumps base64 binary bodies and keeps non-base64 ones as delivered', () => {
    const view = bodyView(btoa('AB\u0000'), 'bytes')
    expect(view.kind).toBe('binary')
    expect(view.label).toBe('bytes · 3 B · hex')
    expect(view.text).toBe('000000  41 42 00')
    expect(bodyView('not base64!', 'bytes')).toMatchObject({
      kind: 'text',
      text: 'not base64!',
    })
  })

  it('uses caller-supplied rendering labels', () => {
    const messages = {
      jsonUnparsed: 'localized unparsed JSON',
      binaryHex: (type: string, count: number) => `localized ${type} ${count} hex`,
      asDelivered: (type: string) => `localized ${type} as delivered`,
      moreBytes: (count: number) => `localized ${count} more`,
    }
    expect(queueBodyView('{oops', 'json', messages).label).toBe('localized unparsed JSON')
    expect(queueBodyView(btoa('AB\u0000'), 'bytes', messages).label).toBe('localized bytes 3 hex')
    expect(queueBodyView('not base64!', 'bytes', messages).label).toBe(
      'localized bytes as delivered'
    )
    const large = Buffer.alloc(4097, 65).toString('base64')
    expect(queueBodyView(large, 'bytes', messages).text).toContain('localized 1 more')
  })
})

describe('send dialog validation', () => {
  it('reports JSON parse errors inline and enforces the 128 KiB limit in UTF-8 bytes', () => {
    expect(bodyError('{"a":1}', 'json')).toBe('')
    expect(bodyError('{a}', 'json')).toMatch(/^Invalid JSON: /)
    expect(bodyError('{a}', 'text')).toBe('')
    expect(utf8Length('é')).toBe(2)
    expect(bodyError('é'.repeat(65_537), 'text')).toMatch(/128 KiB/)
  })

  it('uses caller-supplied validation messages', () => {
    const messages = {
      tooLarge: 'localized too large',
      base64Only: 'localized base64 only',
      invalidBase64: 'localized invalid base64',
      invalidJson: (error: string) => `localized invalid JSON: ${error}`,
    }
    expect(sendBodyError('x'.repeat(128 * 1024 + 1), 'text', 'utf8', messages)).toBe(
      messages.tooLarge
    )
    expect(sendBodyError('AAE=', 'text', 'base64', messages)).toBe(messages.base64Only)
    expect(sendBodyError('AAE', 'bytes', 'base64', messages)).toBe(messages.invalidBase64)
    expect(sendBodyError('{a}', 'json', 'utf8', messages)).toMatch(/^localized invalid JSON: /)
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
    expect(bodyError('AAH+/w==', 'bytes', 'base64')).toBe('')
    expect(bodyError('AAH+\n/w==', 'bytes', 'base64')).toBe('')
    expect(bodyError('not base64!', 'bytes', 'base64')).toBe('Invalid base64')
    expect(bodyError('AAE', 'bytes', 'base64')).toBe('Invalid base64')
    expect(bodyError('AAE=', 'text', 'base64')).toMatch(/only for bytes/)
  })
  it('counts decoded bytes for base64 and UTF-8 bytes otherwise', () => {
    expect(sendPayloadBytes('AAH+/w==', 'base64')).toBe(4)
    expect(sendPayloadBytes('é')).toBe(2)
    expect(sendPayloadBytes('!!', 'base64')).toBe(0)
  })
})

describe('secondsHint', () => {
  const units = (catalog: typeof en | typeof zhCN) => ({
    second: catalog['queueDetail.time.second'],
    minute: catalog['queueDetail.time.minute'],
    hour: catalog['queueDetail.time.hour'],
  })

  it('adds a human-readable breakdown past one minute', () => {
    const enUnits = units(en)
    expect(secondsHint(30, enUnits)).toBe('30 s')
    expect(secondsHint(90, enUnits)).toBe('90 s (1 min 30 s)')
    expect(secondsHint(3600, enUnits)).toBe('3600 s (1 h)')
    expect(secondsHint(null, enUnits)).toBe('')
  })

  it('uses locale catalog time units', () => {
    const zhUnits = units(zhCN)
    expect(secondsHint(90, zhUnits)).toBe(
      `90 ${zhUnits.second} (1 ${zhUnits.minute} 30 ${zhUnits.second})`
    )
  })
})
