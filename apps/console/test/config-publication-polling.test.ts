import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import ConfigPublication from '~/components/ConfigPublication.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'

enableAutoUnmount(afterEach)

const api = vi.fn()

beforeEach(() => {
  vi.useFakeTimers()
  api.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    onMounted,
    nextTick,
    consoleApi: api,
  })) {
    vi.stubGlobal(name, value)
  }
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function mountPublication() {
  return mount(ConfigPublication, {
    props: { cell: 'cell-1', revision: 7 },
    global: { components: { UiButton, UiIcon } },
  })
}

const render = () => ({ publication: { ackStatus: 'PENDING' } })

describe('ConfigPublication polling', () => {
  it('keeps polling a pending publication with growing delays past the old 15-try cap', async () => {
    api.mockResolvedValue(render())
    const wrapper = mountPublication()
    await flushPromises()
    expect(api).toHaveBeenCalledTimes(1)

    for (const delay of [2_000, 4_000, 8_000, 15_000, 30_000, 60_000]) {
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(api).toHaveBeenCalledTimes(
        1 + [2_000, 4_000, 8_000, 15_000, 30_000, 60_000].indexOf(delay)
      )
      await vi.advanceTimersByTimeAsync(1)
      await flushPromises()
    }
    expect(api).toHaveBeenCalledTimes(7)
    // The delay is capped at one minute, and polling still continues after
    // more than fifteen attempts.
    for (let attempt = 0; attempt < 12; attempt++) {
      await vi.advanceTimersByTimeAsync(60_000)
      await flushPromises()
    }
    expect(api.mock.calls.length).toBeGreaterThanOrEqual(16)
    expect(wrapper.text()).toContain('pending')

    api.mockResolvedValue({ publication: { ackStatus: 'APPLIED' } })
    await vi.advanceTimersByTimeAsync(60_000)
    await flushPromises()
    expect(wrapper.text()).toContain('applied')
    const settled = api.mock.calls.length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(api).toHaveBeenCalledTimes(settled)
  })

  it('offers Check again while pending and checks immediately', async () => {
    api.mockResolvedValue(render())
    const wrapper = mountPublication()
    await flushPromises()
    expect(api).toHaveBeenCalledTimes(1)

    const again = wrapper.findAll('button').find((button) => button.text() === 'Check again')!
    expect(again).toBeDefined()
    await again.trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledTimes(2)
  })

  it('offers Check again after a failed status read and recovers on click', async () => {
    api.mockRejectedValueOnce(new Error('status unavailable'))
    const wrapper = mountPublication()
    await flushPromises()
    expect(wrapper.text()).toContain('Status unavailable')
    expect(wrapper.text()).not.toContain('Checking publication')

    api.mockResolvedValueOnce({ publication: { ackStatus: 'APPLIED' } })
    const again = wrapper.findAll('button').find((button) => button.text() === 'Check again')!
    await again.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('applied')
    expect(wrapper.text()).not.toContain('Status unavailable')
  })

  it('offers Check again for a status the console does not recognize and hides it for terminal states', async () => {
    api.mockResolvedValueOnce({ publication: { ackStatus: 'ACKED' } })
    const wrapper = mountPublication()
    await flushPromises()
    expect(wrapper.text()).toContain('acked')
    const again = wrapper.findAll('button').find((button) => button.text() === 'Check again')
    expect(again).toBeDefined()

    api.mockResolvedValueOnce({ publication: { ackStatus: 'REJECTED' } })
    await again!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('rejected')
    expect(wrapper.findAll('button').some((button) => button.text() === 'Check again')).toBe(false)
  })
})
