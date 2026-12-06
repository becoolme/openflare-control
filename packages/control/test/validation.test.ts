import { describe, expect, it } from 'vitest'
import {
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
