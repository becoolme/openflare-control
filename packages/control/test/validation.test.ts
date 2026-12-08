import { describe, expect, it } from 'vitest'
import {
  checkOfJsonBindingValue,
  OF_MAX_JSON_BINDING_DEPTH,
  OF_RUNTIME_JSON_BINDING_DEPTH,
  normalizeRouteBases,
  routeLabelMatchesPolicy,
  validOfBindingName,
  validOfCompatDate,
  validOfHostname,
  validOfWorkerName,
  normalizeOfHostname,
} from '../src/index.js'

describe('worker / binding names', () => {
  it('accepts DNS-safe worker names and rejects the rest', () => {
    expect(validOfWorkerName('hello')).toBe(true)
    expect(validOfWorkerName('hello-world')).toBe(true)
    expect(validOfWorkerName('Hello')).toBe(false)
    expect(validOfWorkerName('-hello')).toBe(false)
    expect(validOfWorkerName('a'.repeat(64))).toBe(false)
  })

  it('accepts JS identifiers as binding names', () => {
    expect(validOfBindingName('MY_KV')).toBe(true)
    expect(validOfBindingName('$x')).toBe(true)
    expect(validOfBindingName('1x')).toBe(false)
    expect(validOfBindingName('a-b')).toBe(false)
  })
})

describe('hostnames', () => {
  it('normalizes case and surrounding whitespace; trailing dots fail closed', () => {
    expect(normalizeOfHostname(' Hello.Example.COM ')).toBe('hello.example.com')
    expect(() => normalizeOfHostname('hello.example.com.')).toThrow(/Invalid hostname/)
  })

  it('rejects malformed hostnames', () => {
    expect(validOfHostname('hello.example.com')).toBe(true)
    expect(validOfHostname('a..b')).toBe(false)
    expect(validOfHostname('*.example.com')).toBe(false)
    expect(validOfHostname('-a.example.com')).toBe(false)
  })
})

describe('route-base label policy', () => {
  it('accepts any single DNS label on a legacy (unprefixed) base', () => {
    expect(routeLabelMatchesPolicy('hello', { domain: 'w.example.com' })).toBe(true)
    expect(routeLabelMatchesPolicy('a-b', { domain: 'w.example.com' })).toBe(true)
    expect(routeLabelMatchesPolicy('a.b', { domain: 'w.example.com' })).toBe(false)
    expect(routeLabelMatchesPolicy('-a', { domain: 'w.example.com' })).toBe(false)
  })

  it('prefixed base only accepts labels with the prefix', () => {
    const policy = { domain: 'example.com', labelPrefix: 'w-' }
    expect(routeLabelMatchesPolicy('w-hello', policy)).toBe(true)
    expect(routeLabelMatchesPolicy('hello', policy)).toBe(false)
    expect(routeLabelMatchesPolicy('w-', policy)).toBe(false)
  })

  it('normalizes conflicting duplicates to null', () => {
    expect(
      normalizeRouteBases(['a.example.com', { domain: 'b.example.com', labelPrefix: 'w-' }])
    ).toHaveLength(2)
    expect(
      normalizeRouteBases(['a.example.com', { domain: 'a.example.com', labelPrefix: 'w-' }])
    ).toBeNull()
  })
})

describe('compat dates', () => {
  it('accepts YYYY-MM-DD and nothing else', () => {
    expect(validOfCompatDate('2024-01-01')).toBe(true)
    expect(validOfCompatDate('2024-1-1')).toBe(false)
    expect(validOfCompatDate('2024-13-01')).toBe(false)
    expect(validOfCompatDate('nope')).toBe(false)
  })
})

describe('JSON binding values', () => {
  const nestArrays = (levels: number): unknown => {
    let value: unknown = 1
    for (let i = 0; i < levels; i++) value = [value]
    return value
  }
  const nestObjects = (levels: number): unknown => {
    let value: unknown = true
    for (let i = 0; i < levels; i++) value = { k: value }
    return value
  }

  it('returns the encoded JSON text for ordinary values', () => {
    expect(checkOfJsonBindingValue({ a: [1, true, null], t: '雪' })).toEqual({
      ok: true,
      encoded: '{"a":[1,true,null],"t":"雪"}',
    })
    expect(checkOfJsonBindingValue(0)).toEqual({ ok: true, encoded: '0' })
    expect(checkOfJsonBindingValue(null)).toEqual({ ok: true, encoded: 'null' })
  })

  it('bounds array and object nesting at the intake depth', () => {
    expect(OF_MAX_JSON_BINDING_DEPTH).toBe(64)
    expect(checkOfJsonBindingValue(nestArrays(64)).ok).toBe(true)
    expect(checkOfJsonBindingValue(nestObjects(64)).ok).toBe(true)
    expect(checkOfJsonBindingValue(nestArrays(65))).toEqual({ ok: false, issue: 'too-deep' })
    expect(checkOfJsonBindingValue(nestObjects(65))).toEqual({ ok: false, issue: 'too-deep' })
  })

  it('accepts a looser depth bound up to what the runtime parser reads', () => {
    expect(checkOfJsonBindingValue(nestArrays(100), OF_RUNTIME_JSON_BINDING_DEPTH).ok).toBe(true)
    expect(checkOfJsonBindingValue(nestArrays(127), OF_RUNTIME_JSON_BINDING_DEPTH).ok).toBe(true)
    expect(checkOfJsonBindingValue(nestArrays(128), OF_RUNTIME_JSON_BINDING_DEPTH)).toEqual({
      ok: false,
      issue: 'too-deep',
    })
  })

  it('refuses lone surrogates in values and keys but keeps valid pairs', () => {
    expect(checkOfJsonBindingValue('\ud800')).toEqual({ ok: false, issue: 'lone-surrogate' })
    expect(checkOfJsonBindingValue(['ok', '\udc00'])).toEqual({
      ok: false,
      issue: 'lone-surrogate',
    })
    expect(checkOfJsonBindingValue({ nested: { v: 'a\ud83d' } })).toEqual({
      ok: false,
      issue: 'lone-surrogate',
    })
    expect(checkOfJsonBindingValue({ ['\ud800']: 1 })).toEqual({
      ok: false,
      issue: 'lone-surrogate',
    })
    expect(checkOfJsonBindingValue({ k: { ['x\udfff']: 1 } })).toEqual({
      ok: false,
      issue: 'lone-surrogate',
    })
    expect(checkOfJsonBindingValue({ ['\ud83d\ude00']: '\ud83d\ude00' }).ok).toBe(true)
  })

  it('keeps the finite-number and byte-cap checks', () => {
    expect(checkOfJsonBindingValue({ n: Infinity })).toEqual({ ok: false, issue: 'non-finite' })
    expect(checkOfJsonBindingValue([NaN])).toEqual({ ok: false, issue: 'non-finite' })
    // ["…"] is 4 bytes of framing around the string.
    expect(checkOfJsonBindingValue(['x'.repeat(16 * 1024 - 4)]).ok).toBe(true)
    expect(checkOfJsonBindingValue(['x'.repeat(16 * 1024 - 3)])).toEqual({
      ok: false,
      issue: 'too-large',
    })
    expect(checkOfJsonBindingValue(['字'.repeat(5500)])).toEqual({ ok: false, issue: 'too-large' })
    expect(checkOfJsonBindingValue(undefined)).toEqual({ ok: false, issue: 'not-json' })
  })
})
