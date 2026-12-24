import { describe, expect, it } from 'vitest'
import { validateCellEndpointLines } from '~/utils/cellEndpoints'

describe('validateCellEndpointLines', () => {
  it('accepts the registry grammar', () => {
    for (const lines of [
      [],
      ['10.0.0.8:8080'],
      ['cell-east.internal:443'],
      ['[::1]:8080'],
      ['[2001:db8::1]:443'],
      ['[::ffff:127.0.0.1]:8080'],
      ['example.com:08080'],
    ]) {
      expect(validateCellEndpointLines(lines)).toBeNull()
    }
  })

  it('keeps textarea line numbers when blank lines are ignored', () => {
    expect(validateCellEndpointLines(['good.example.com:443', '', 'bad endpoint'])).toEqual({
      kind: 'invalid',
      line: 3,
    })
    expect(
      validateCellEndpointLines(['good.example.com:443', '', ' good.example.com:443 '])
    ).toEqual({
      kind: 'duplicate',
      line: 3,
    })
  })

  it('rejects malformed entries with their one-based line number', () => {
    for (const value of [
      'http://10.0.0.8:8080',
      '10.0.0.8',
      '10.0.0.8:0',
      '10.0.0.8:65536',
      '999.1.1.1:8080',
      '01.2.3.4:8080',
      '::1:8080',
      '[fe80::1%eth0]:8080',
      '[::ffff:999.1.1.1]:8080',
      'user@example.com:443',
      'example.com:443/path',
      '-bad.example.com:443',
    ]) {
      expect(validateCellEndpointLines(['good.example.com:443', value])).toEqual({
        kind: 'invalid',
        line: 2,
      })
    }
  })

  it('rejects more than eight entries', () => {
    expect(
      validateCellEndpointLines(Array.from({ length: 9 }, (_, i) => `host-${i}.example.com:443`))
    ).toEqual({ kind: 'tooMany', count: 9 })
  })

  it('rejects duplicates after server-side canonicalization', () => {
    expect(validateCellEndpointLines(['EXAMPLE.com:443', 'example.com:443'])).toEqual({
      kind: 'duplicate',
      line: 2,
    })
    expect(validateCellEndpointLines(['example.com:0443', 'example.com:443'])).toEqual({
      kind: 'duplicate',
      line: 2,
    })
    expect(validateCellEndpointLines(['[2001:DB8::1]:443', '[2001:db8::1]:443'])).toEqual({
      kind: 'duplicate',
      line: 2,
    })
  })
})
