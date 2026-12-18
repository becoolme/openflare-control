import { describe, expect, it } from 'vitest'
import {
  hyperdriveBindingName,
  hyperdriveStarterSource,
  hyperdriveWranglerToml,
} from '../app/utils/hyperdriveStarter'

describe('hyperdriveBindingName', () => {
  it('upper-cases and folds dashes to underscores', () => {
    expect(hyperdriveBindingName('shop-db')).toBe('SHOP_DB')
  })

  it('prefixes names that start with a digit so env.<NAME> stays valid JS', () => {
    expect(hyperdriveBindingName('1db')).toBe('HD_1DB')
    expect(hyperdriveBindingName('42-main')).toBe('HD_42_MAIN')
  })

  it('always yields an identifier the starter accepts', () => {
    for (const name of ['a', '0', '9-x', 'x-1', 'db--2']) {
      const binding = hyperdriveBindingName(name)
      expect(binding).toMatch(/^[A-Za-z_$][A-Za-z0-9_$]*$/)
      expect(() => hyperdriveStarterSource(binding)).not.toThrow()
    }
  })
})

describe('hyperdriveWranglerToml', () => {
  it('names the config through database_tenant, which the of CLI requires', () => {
    const toml = hyperdriveWranglerToml('1db', 'HD_1DB')
    expect(toml).toBe('[[hyperdrive]]\nbinding = "HD_1DB"\ndatabase_tenant = "1db"')
    // `id` is ignored by the CLI — emitting it would suggest it matters
    expect(toml).not.toMatch(/^id\s*=/m)
  })
})

describe('hyperdriveStarterSource', () => {
  it('reads the binding as a property of env', () => {
    expect(hyperdriveStarterSource('HD_1DB')).toContain('query(env.HD_1DB,')
  })

  it('refuses a binding name that would be a syntax error', () => {
    expect(() => hyperdriveStarterSource('1DB')).toThrow(/not a JS identifier/)
  })
})
