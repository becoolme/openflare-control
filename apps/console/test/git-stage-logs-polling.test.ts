import { flushPromises, mount } from '@vue/test-utils'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import GitStageLogs from '~/components/GitStageLogs.vue'

const api = vi.fn()

function mockHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
}

beforeEach(() => {
  vi.useFakeTimers()
  api.mockReset()
  api.mockResolvedValue({ logs: [] })
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    onBeforeUnmount,
    consoleApi: api,
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => {
  vi.useRealTimers()
  mockHidden(false)
  vi.unstubAllGlobals()
})

describe('GitStageLogs polling', () => {
  it('pauses polling while hidden and refreshes when the tab returns', async () => {
    const wrapper = mount(GitStageLogs, {
      props: { logsBase: '/api/stage-logs', poll: true },
    })
    const details = wrapper.get('details')
    ;(details.element as HTMLDetailsElement).open = true
    await details.trigger('toggle')
    await flushPromises()
    // Opening may load twice (the synthetic toggle plus the element's own
    // queued toggle event); what matters is the relative polling behaviour.
    const afterOpen = api.mock.calls.length
    expect(afterOpen).toBeGreaterThanOrEqual(1)

    mockHidden(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(9000)
    await flushPromises()
    expect(api.mock.calls.length).toBe(afterOpen)

    mockHidden(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(api.mock.calls.length).toBe(afterOpen + 1)

    await vi.advanceTimersByTimeAsync(3000)
    await flushPromises()
    expect(api.mock.calls.length).toBe(afterOpen + 2)

    wrapper.unmount()
    await vi.advanceTimersByTimeAsync(9000)
    expect(api.mock.calls.length).toBe(afterOpen + 2)
  })
})
