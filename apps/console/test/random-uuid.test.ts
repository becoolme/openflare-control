import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomUuid } from '~/utils/randomUuid'

afterEach(() => vi.unstubAllGlobals())

describe('randomUuid', () => {
  it('uses crypto.randomUUID when available', () => {
    vi.stubGlobal('crypto', {
      randomUUID: () => '11111111-2222-3333-4444-555555555555',
      getRandomValues: () => {
        throw new Error('must not be used')
      },
    })
    expect(randomUuid()).toBe('11111111-2222-3333-4444-555555555555')
  })

  it('builds a version 4 UUID with crypto.getRandomValues otherwise', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array) => {
        for (let index = 0; index < bytes.length; index++) bytes[index] = index
        return bytes
      },
    })
    expect(randomUuid()).toBe('00010203-0405-4607-8809-0a0b0c0d0e0f')
  })

  it('fails rather than falling back to non-cryptographic randomness', () => {
    vi.stubGlobal('crypto', undefined)
    expect(() => randomUuid()).toThrow(/crypto.getRandomValues is unavailable/)
  })
})
