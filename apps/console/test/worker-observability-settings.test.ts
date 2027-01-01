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
const principal = ref<{ kind: 'admin' | 'member'; login: string } | null>(null)
vi.stubGlobal('consoleApi', api)
vi.stubGlobal('useConsoleAuth', () => ({
  principal,
  legacyBasicAuth: ref(false),
}))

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
    principal.value = null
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

    expect(wrapper.text()).toContain('Enable request body capture for this Worker?')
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
    expect(wrapper.text()).toContain('Enable request body capture for this Worker?')

    const cancel = wrapper.findAll('button').find((button) => button.text() === 'Cancel')
    await cancel!.trigger('click')
    await flush()

    expect(wrapper.text()).not.toContain('Enable request body capture for this Worker?')
    expect(wrapper.emitted('change')).toBeUndefined()
  })

  it('shows numeric range errors beside their inputs and suppresses invalid changes', async () => {
    api.mockResolvedValue({ requestBody: 'allow', logRetentionDays: 7 })
    const wrapper = mount(WorkerObservabilitySettings, {
      props: { configured: { requestBodyCapture: true } },
      global: { components: stubs },
    })
    await flush()

    const inputByCaption = (prefix: string) => {
      const caption = wrapper.findAll('label').find((l) => l.text().startsWith(prefix))!
      return wrapper.get(`input[id="${caption.attributes('for')}"]`)
    }
    const head = inputByCaption('Head sampling rate (ppm')
    await head.setValue('1000001')
    expect(wrapper.get(`[id="${head.attributes('id')}-error"]`).text()).toContain('0 to 1000000')
    expect(head.attributes('aria-invalid')).toBe('true')
    expect(wrapper.emitted('validity')?.at(-1)).toEqual([false])
    expect(wrapper.emitted('change')).toBeUndefined()

    const max = inputByCaption('Max captured body bytes')
    await max.setValue('0')
    const maxErrorId = `${max.attributes('id')}-error`
    expect(wrapper.get(`[id="${maxErrorId}"]`).text()).toContain('1 to 16384')
    expect(max.attributes('aria-describedby')).toBe(maxErrorId)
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
    expect(wrapper.text()).toContain('Request body capture is turned off for this instance.')
    expect(wrapper.text()).not.toContain('PLANE_LOGS_REQUEST_BODY=off')
    expect(wrapper.get('[data-operator-docs-link]').attributes('href')).toBe(
      'https://docs.openflare.app/guides/console-setup/#request-body-capture'
    )
  })

  it('lets an administrator expand the instance setting when capture is off', async () => {
    principal.value = { kind: 'admin', login: 'admin' }
    api.mockResolvedValue({ requestBody: 'off', logRetentionDays: 7 })
    const wrapper = mount(WorkerObservabilitySettings, {
      props: { configured: null },
      global: { components: stubs },
    })
    await flush()
    const details = wrapper.get('[data-operator-admin-details]')
    expect(details.text()).toContain('PLANE_LOGS_REQUEST_BODY=off')
  })
})
