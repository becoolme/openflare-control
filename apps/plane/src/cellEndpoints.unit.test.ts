import { describe, expect, it } from 'vitest'
import { parseCellEndpoint, validateCellEndpoints } from './cellEndpoints.js'

describe('cell endpoint validation', () => {
  it('accepts and canonicalizes valid host and IPv6 endpoints', () => {
    expect(
      validateCellEndpoints([
        'Edge-Host.example.com.:443',
        '[FD00::1]:8080',
        '10.0.0.1:8080',
        '0.0.0.0:8080',
      ])
    ).toEqual(['edge-host.example.com:443', '[fd00::1]:8080', '10.0.0.1:8080', '0.0.0.0:8080'])
    expect(parseCellEndpoint('[::ffff:192.0.2.1]:8080')).toEqual({
      host: '::ffff:192.0.2.1',
      port: 8080,
    })
    expect(parseCellEndpoint('[FE80::1]:8080')).toEqual({
      host: 'fe80::1',
      port: 8080,
    })
  })

  it('rejects malformed IPv6 literals instead of only checking their character shape', () => {
    for (const endpoint of ['[12345::]:80', '[:::]:80', '[:1::]:80', '[fd00::1]x:80']) {
      expect(parseCellEndpoint(endpoint), endpoint).toBeNull()
    }
  })

  it('rejects address literals the runtime socket parser rejects', () => {
    for (const endpoint of [
      '010.0.0.1:8080',
      '00.0.0.1:8080',
      '256.0.0.1:8080',
      '[fe80::1%lo0]:8080',
      '[FE80::1%Uplink0]:8080',
      '[::1%25lo]:8080',
    ]) {
      expect(parseCellEndpoint(endpoint), endpoint).toBeNull()
      expect(validateCellEndpoints([endpoint]), endpoint).toBeNull()
    }
  })
})
