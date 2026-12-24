import { afterEach, describe, expect, it, vi } from 'vitest'
import { getSessionKey, removeSessionKey, setSessionKey } from '~/utils/sessionKey'

afterEach(() => {
  vi.unstubAllGlobals()
})

function failingStorage() {
  const fail = (name: string) =>
    vi.fn(() => {
      throw new DOMException(`${name} blocked`, 'SecurityError')
    })
  return {
    getItem: fail('getItem'),
    setItem: fail('setItem'),
    removeItem: fail('removeItem'),
    clear: fail('clear'),
    key: fail('key'),
  }
}

describe('sessionKey', () => {
  it('stores and clears keys through sessionStorage when it is available', () => {
    const key = 'session-key-normal'
    removeSessionKey(key)
    setSessionKey(key, 'value-1')
    expect(sessionStorage.getItem(key)).toBe('value-1')
    expect(getSessionKey(key)).toBe('value-1')
    removeSessionKey(key)
    expect(sessionStorage.getItem(key)).toBeNull()
    expect(getSessionKey(key)).toBeNull()
  })

  it('falls back to memory when every sessionStorage method throws', () => {
    const storage = failingStorage()
    vi.stubGlobal('sessionStorage', storage)
    const key = 'session-key-blocked-methods'
    setSessionKey(key, 'value-1')
    expect(getSessionKey(key)).toBe('value-1')
    expect(storage.getItem).toHaveBeenCalled()
    expect(storage.setItem).toHaveBeenCalled()
    removeSessionKey(key)
    expect(storage.removeItem).toHaveBeenCalled()
    expect(getSessionKey(key)).toBeNull()
  })

  it('keeps the memory key when reads work but writes throw', () => {
    const key = 'session-key-blocked-writes'
    const storage = {
      getItem: vi.fn(() => null),
      setItem: vi.fn(() => {
        throw new DOMException('quota exceeded', 'QuotaExceededError')
      }),
      removeItem: vi.fn(),
    }
    vi.stubGlobal('sessionStorage', storage)
    setSessionKey(key, 'value-1')
    expect(getSessionKey(key)).toBe('value-1')
    removeSessionKey(key)
    expect(getSessionKey(key)).toBeNull()
  })

  it('stops using the memory fallback once storage has a value', () => {
    const key = 'session-key-recovered-write'
    let stored: string | null = null
    let blockedWrites = true
    vi.stubGlobal('sessionStorage', {
      getItem: vi.fn(() => stored),
      setItem: vi.fn(() => {
        if (blockedWrites) throw new DOMException('quota exceeded', 'QuotaExceededError')
      }),
      removeItem: vi.fn(() => {
        stored = null
      }),
    })
    setSessionKey(key, 'memory-value')
    expect(getSessionKey(key)).toBe('memory-value')
    stored = 'external-value'
    expect(getSessionKey(key)).toBe('external-value')
    blockedWrites = false
    stored = null
    expect(getSessionKey(key)).toBeNull()
  })

  it('falls back to memory when accessing sessionStorage itself throws', () => {
    const key = 'session-key-blocked-access'
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      get() {
        throw new DOMException('sessionStorage blocked', 'SecurityError')
      },
    })
    try {
      setSessionKey(key, 'value-1')
      expect(getSessionKey(key)).toBe('value-1')
      removeSessionKey(key)
      expect(getSessionKey(key)).toBeNull()
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'sessionStorage', descriptor)
      else delete (globalThis as { sessionStorage?: unknown }).sessionStorage
    }
  })
})
