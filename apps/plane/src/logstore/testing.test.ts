import { describe, expect, it } from 'vitest'
import { testLogStore } from './testing.js'

describe('testLogStore exit-handler registration', () => {
  it('registers one shared exit handler for many stores and removes it once all are closed', () => {
    const baseline = process.listenerCount('exit')
    const stores = Array.from({ length: 15 }, () => testLogStore())
    try {
      // One shared handler, not one per store: past Node's default listener
      // limit a per-store handler would warn and retain every store.
      expect(process.listenerCount('exit')).toBe(baseline + 1)
    } finally {
      for (const store of stores) store.close()
    }
    expect(process.listenerCount('exit')).toBe(baseline)
    // Closing again is a no-op (the wrapped close deregisters only once).
    for (const store of stores) store.close()
    expect(process.listenerCount('exit')).toBe(baseline)
  })
})
