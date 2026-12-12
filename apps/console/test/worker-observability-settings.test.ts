import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import WorkerObservabilitySettings from '~/components/WorkerObservabilitySettings.vue'

enableAutoUnmount(afterEach)
vi.stubGlobal('computed', computed)
vi.stubGlobal('ref', ref)
vi.stubGlobal('reactive', reactive)
vi.stubGlobal('watch', watch)
vi.stubGlobal('onMounted', onMounted)
vi.stubGlobal('onBeforeUnmount', onBeforeUnmount)

const api = vi.fn()
vi.stubGlobal('consoleApi', api)

async function flush() {
  for (let index = 0; index < 12; index++) await Promise.resolve()
  await nextTick()
}

const stubs = {
  UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
  UiIcon: { template: '<i />' },
}

describe('worker observability settings', () => {
  beforeEach(() => {
    api.mockReset()
  })

  it('requires confirmation naming the retention period before enabling body capture', async () => {
    api.mockResolvedValue({ requestBody: 'allow', logRetentionDays: 14 })
    const wrapper = mount(WorkerObservabilitySettings, {
      props: { configured: null },
      global: { components: stubs },
    })
    await flush()

    const toggle = wrapper.find('input[aria-label="Request body capture"]')
    expect(toggle.exists()).toBe(true)
    await toggle.setValue(true)
    await flush()

    expect(wrapper.text()).toContain('Enable request body capture for this worker?')
    expect(wrapper.text()).toContain('14 days')
    expect(wrapper.emitted('change')).toBeUndefined()

    const enable = wrapper.findAll('button').find((button) => button.text() === 'Enable capture')
    expect(enable).toBeDefined()
    await enable!.trigger('click')
    await flush()

    const changes = wrapper.emitted('change')!
    expect(changes).toHaveLength(1)
    expect(changes[0]![0]).toMatchObject({ requestBodyCapture: true })
  })

  it('cancelling the confirmation leaves capture off', async () => {
    api.mockResolvedValue({ requestBody: 'allow', logRetentionDays: 3 })
    const wrapper = mount(WorkerObservabilitySettings, {
      props: { configured: null },
      global: { components: stubs },
    })
    await flush()
    await wrapper.find('input[aria-label="Request body capture"]').setValue(true)
    await flush()
    expect(wrapper.text()).toContain('Enable request body capture for this worker?')

    const cancel = wrapper.findAll('button').find((button) => button.text() === 'Cancel')
    await cancel!.trigger('click')
    await flush()

    expect(wrapper.text()).not.toContain('Enable request body capture for this worker?')
    expect(wrapper.emitted('change')).toBeUndefined()
  })

  it('disables the toggle when the instance kill switch is off', async () => {
    api.mockResolvedValue({ requestBody: 'off', logRetentionDays: 7 })
    const wrapper = mount(WorkerObservabilitySettings, {
      props: { configured: null },
      global: { components: stubs },
    })
    await flush()

    const toggle = wrapper.find<HTMLInputElement>('input[aria-label="Request body capture"]')
    expect((toggle.element as HTMLInputElement).disabled).toBe(true)
    expect(wrapper.text()).toContain('PLANE_LOGS_REQUEST_BODY=off')
  })
})
