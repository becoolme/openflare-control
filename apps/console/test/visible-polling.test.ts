import { effectScope, nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useVisiblePolling } from '~/composables/useVisiblePolling'

function mockHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
}

describe('useVisiblePolling', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockHidden(false)
  })
  afterEach(() => {
    vi.useRealTimers()
    mockHidden(false)
  })

  it('starts and stops the interval with the active ref', async () => {
    const active = ref(false)
    const tick = vi.fn()
    const scope = effectScope()
    scope.run(() => useVisiblePolling(tick, 1000, active))

    await vi.advanceTimersByTimeAsync(3000)
    expect(tick).not.toHaveBeenCalled()

    active.value = true
    await nextTick()
    await vi.advanceTimersByTimeAsync(3000)
    expect(tick).toHaveBeenCalledTimes(3)

    active.value = false
    await nextTick()
    await vi.advanceTimersByTimeAsync(3000)
    expect(tick).toHaveBeenCalledTimes(3)
    scope.stop()
  })

  it('skips hidden ticks and refreshes once when the tab becomes visible', async () => {
    const active = ref(true)
    const tick = vi.fn()
    const scope = effectScope()
    scope.run(() => useVisiblePolling(tick, 1000, active))

    await vi.advanceTimersByTimeAsync(1000)
    expect(tick).toHaveBeenCalledTimes(1)
    mockHidden(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(3000)
    expect(tick).toHaveBeenCalledTimes(1)

    mockHidden(false)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(tick).toHaveBeenCalledTimes(2)
    scope.stop()
  })

  it('stops the timer and visibility listener when the scope is disposed', async () => {
    const active = ref(true)
    const tick = vi.fn()
    const scope = effectScope()
    scope.run(() => useVisiblePolling(tick, 1000, active))
    scope.stop()

    await vi.advanceTimersByTimeAsync(3000)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(tick).not.toHaveBeenCalled()
  })
})
