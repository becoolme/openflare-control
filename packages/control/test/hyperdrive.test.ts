import { describe, expect, it } from 'vitest'
import {
  hyperdriveBindingId,
  hyperdriveCredentialRef,
  hyperdriveResourceId,
  parseHyperdriveResourceId,
} from '../src/index.js'

describe('hyperdrive target codec', () => {
  it('mints distinct namespaces per target kind', () => {
    expect(hyperdriveResourceId('tenant', 't1')).toBe('ofpg:t1')
    expect(hyperdriveResourceId('database', 'db1')).toBe('ofdb:db1')
    expect(hyperdriveCredentialRef('tenant', 't1')).toBe('ofpgcred:t1')
    expect(hyperdriveCredentialRef('database', 'db1')).toBe('ofdbcred:db1')
    expect(hyperdriveBindingId('tenant', 't1', 'DB')).toBe('ofhd:t1:DB')
    expect(hyperdriveBindingId('database', 'db1', 'DB')).toBe('ofhdb:db1:DB')
  })

  it('parses the resource namespace and fails closed otherwise', () => {
    expect(parseHyperdriveResourceId('ofpg:t1')).toEqual({ kind: 'tenant', targetId: 't1' })
    expect(parseHyperdriveResourceId('ofdb:db1')).toEqual({ kind: 'database', targetId: 'db1' })
    expect(parseHyperdriveResourceId('ofpg:')).toBeNull()
    expect(parseHyperdriveResourceId('other:t1')).toBeNull()
  })
})
