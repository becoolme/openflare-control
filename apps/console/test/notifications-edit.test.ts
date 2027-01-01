import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, h, onMounted, reactive, ref, watch } from 'vue'
import NotificationsPage from '~/pages/notifications.vue'

/** Editing a notification channel keeps it (id, history, secret); row
 *  buttons name their channel for screen readers. */

enableAutoUnmount(afterEach)

const ButtonStub = defineComponent({
  props: {
    disabled: { type: Boolean, default: false },
    loading: { type: Boolean, default: false },
  },
  setup(props, { attrs, slots }) {
    return () =>
      h('button', { ...attrs, disabled: props.disabled || props.loading }, slots.default?.())
  },
})
const SelectStub = { props: ['modelValue'], template: '<select><slot /></select>' }

function asyncDataStub(_key: unknown, fetcher: () => Promise<unknown>, opts?: { watch?: unknown }) {
  const data = ref<unknown>(null)
  const pending = ref(true)
  const error = ref<Error | null>(null)
  const refresh = vi.fn(async () => {
    pending.value = true
    try {
      data.value = await fetcher()
      error.value = null
    } catch (e) {
      error.value = e instanceof Error ? e : new Error(String(e))
    } finally {
      pending.value = false
    }
  })
  if (opts?.watch) watch(opts.watch as never, () => void refresh())
  void refresh()
  return { data, pending, error, refresh }
}

const webhook = {
  id: 'ch-1',
  teamId: null,
  kind: 'webhook',
  name: 'ops-hook',
  enabled: true,
  events: ['worker.failed'],
  url: 'https://example.com/***',
  createdAt: '2026-01-01T00:00:00.000Z',
  lastDelivery: null,
}
const email = {
  id: 'ch-2',
  teamId: null,
  kind: 'email',
  name: 'oncall',
  enabled: false,
  events: [],
  recipients: ['a@example.com'],
  createdAt: '2026-01-01T00:00:00.000Z',
  lastDelivery: null,
}

describe('notification channel editing', () => {
  const api = vi.fn()
  let failChannels = false

  beforeEach(() => {
    failChannels = false
    api.mockReset()
    for (const [name, value] of Object.entries({
      computed,
      ref,
      reactive,
      watch,
      onMounted,
      definePageMeta: () => undefined,
    }))
      vi.stubGlobal(name, value)
    vi.stubGlobal('useAction', () => ({
      pending: ref(false),
      error: ref<string | null>(null),
      errorDetail: ref(null),
      run: async (fn: () => Promise<unknown>) => fn(),
    }))
    vi.stubGlobal('useTeamSelection', () => ({
      activeTeam: ref(null),
      teams: ref([]),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(async () => {}),
    }))
    vi.stubGlobal('useLazyAsyncData', asyncDataStub)
    vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
    vi.stubGlobal('consoleApi', api)
    api.mockImplementation(async (url: string, options?: { method?: string }) => {
      if (url.includes('/notifications/event-types'))
        return {
          smtpConfigured: true,
          eventTypes: ['worker.failed', 'deploy.failed'].map((type) => ({
            type,
            scope: 'global',
            severity: 'error',
            emitted: true,
            description: type,
          })),
        }
      if (options?.method === 'PATCH') return webhook
      if (url.endsWith('/notifications/channels')) {
        if (failChannels) throw new Error('channels down')
        return [webhook, email]
      }
      return {}
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  const mountPage = async () => {
    const wrapper = mount(NotificationsPage, {
      global: { stubs: { UiButton: ButtonStub, UiIcon: true, UiSelect: SelectStub } },
    })
    await flushPromises()
    return wrapper
  }
  const patches = () =>
    api.mock.calls.filter(([, options]) => (options as { method?: string })?.method === 'PATCH')

  it('discards edits only after confirmation and ignores old secrets after a round trip', async () => {
    const wrapper = await mountPage()
    const change = (scope: string) =>
      wrapper.getComponent(SelectStub).vm.$emit('update:modelValue', scope)
    const { answerDirtyDiscard } = await import('~/composables/useDirtyGuard')
    await wrapper.get('[aria-label="Edit ops-hook"]').trigger('click')
    await wrapper.get('input[maxlength="80"]').setValue('old draft')
    change('next')
    answerDirtyDiscard(false)
    await flushPromises()
    expect(wrapper.find('[data-test="notification-channel-form"]').exists()).toBe(true)
    change('next')
    answerDirtyDiscard(true)
    await flushPromises()
    expect(wrapper.find('[data-test="notification-channel-form"]').exists()).toBe(false)
    change('')
    await flushPromises()
    let resolve!: (value: unknown) => void
    api.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r
        })
    )
    await wrapper.get('[aria-label="Reveal the secret of ops-hook"]').trigger('click')
    change('next')
    await flushPromises()
    change('')
    await flushPromises()
    resolve({ secret: 'stale-secret' })
    await flushPromises()
    expect(wrapper.text()).not.toContain('stale-secret')
    expect(patches()).toEqual([])
  })

  it('names the channel in every row button', async () => {
    const wrapper = await mountPage()
    const labels = wrapper
      .findAll('.tbl-acts button')
      .map((button) => button.attributes('aria-label'))
    expect(labels).toEqual([
      'Send a test to ops-hook',
      'Delivery history of ops-hook',
      'Disable ops-hook',
      'Reveal the secret of ops-hook',
      'Rotate the secret of ops-hook',
      'Edit ops-hook',
      'Delete ops-hook',
      'Send a test to oncall',
      'Delivery history of oncall',
      'Enable oncall',
      'Edit oncall',
      'Delete oncall',
    ])
  })

  it('edits a webhook in place and sends the URL only when it is replaced', async () => {
    const wrapper = await mountPage()
    await wrapper.find('[aria-label="Edit ops-hook"]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Edit ops-hook')
    expect(wrapper.get('[data-test="notification-edit-keeps"]').text()).toContain(
      'delivery history and its signing secret'
    )
    const form = wrapper.get('[data-test="notification-channel-form"]')
    expect(form.find('select').attributes('disabled')).toBeDefined()
    expect((form.find('input[maxlength="80"]').element as HTMLInputElement).value).toBe('ops-hook')
    const urlInput = form.get('input[name="url"]')
    expect((urlInput.element as HTMLInputElement).value).toBe('')
    expect(urlInput.attributes('required')).toBeUndefined()
    expect(urlInput.attributes('placeholder')).toBe('https://example.com/***')
    const boxes = form.findAll('input[type="checkbox"]')
    expect(boxes.map((box) => (box.element as HTMLInputElement).checked)).toEqual([true, false])

    await form.find('input[maxlength="80"]').setValue('ops-hook-2')
    await boxes[1]!.setValue(true)
    await form.trigger('submit')
    await flushPromises()
    expect(patches()).toHaveLength(1)
    const [url, options] = patches()[0]!
    expect(url).toBe('/api/v1/notifications/channels/ch-1')
    expect(JSON.parse((options as { body: string }).body)).toEqual({
      name: 'ops-hook-2',
      events: ['worker.failed', 'deploy.failed'],
    })
    expect(wrapper.find('[data-test="notification-channel-form"]').exists()).toBe(false)
  })

  it('replaces the URL when one is typed, and edits email recipients', async () => {
    const wrapper = await mountPage()
    await wrapper.find('[aria-label="Edit ops-hook"]').trigger('click')
    await wrapper.get('input[name="url"]').setValue('https://hooks.example.com/new')
    await wrapper.get('[data-test="notification-channel-form"]').trigger('submit')
    await flushPromises()
    expect(JSON.parse((patches()[0]![1] as { body: string }).body)).toMatchObject({
      url: 'https://hooks.example.com/new',
    })

    await wrapper.find('[aria-label="Edit oncall"]').trigger('click')
    await flushPromises()
    const recipients = wrapper.get('input[placeholder^="oncall@"]')
    expect((recipients.element as HTMLInputElement).value).toBe('a@example.com')
    await recipients.setValue('a@example.com, b@example.com')
    await wrapper.get('[data-test="notification-channel-form"]').trigger('submit')
    await flushPromises()
    expect(JSON.parse((patches()[1]![1] as { body: string }).body)).toEqual({
      name: 'oncall',
      events: [],
      recipients: ['a@example.com', 'b@example.com'],
    })
  })

  it('announces a channel list failure', async () => {
    failChannels = true
    const wrapper = await mountPage()
    const alert = wrapper.get('[data-test="notification-channels-error"]')
    expect(alert.attributes('role')).toBe('alert')
    expect(alert.text()).toContain('channels down')
  })
})
