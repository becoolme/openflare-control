import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { computed, defineComponent, h, onMounted, reactive, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import BindingResourcesPage from '~/pages/binding-resources.vue'
import { useAction } from '~/composables/useAction'
import { ConsoleApiError } from '~/composables/useConsoleApi'

enableAutoUnmount(afterEach)

const api = vi.fn()
const activeCell = ref('cell-1')
const activeTeam = ref('team-1')
const SECRETS_BASE = '/api/v1/cells/cell-1/teams/team-1/secrets-store'
const SECRET_PATH = SECRETS_BASE + '/store-1/API_TOKEN'

const DialogStub = defineComponent({
  props: {
    open: { type: Boolean, default: false },
    label: { type: String, default: '' },
    title: { type: String, default: '' },
  },
  setup(props, { slots }) {
    return () =>
      props.open ? h('div', {}, [slots.title?.() ?? props.title, slots.default?.()]) : null
  },
})
const ButtonStub = defineComponent({
  props: {
    disabled: { type: Boolean, default: false },
    loading: { type: Boolean, default: false },
    type: { type: String, default: 'button' },
    variant: { type: String, default: '' },
    size: { type: String, default: '' },
  },
  setup(props, { attrs, slots }) {
    return () =>
      h(
        'button',
        { ...attrs, type: props.type, disabled: props.disabled || props.loading },
        slots.default?.()
      )
  },
})
/** Stand-in for SecretReferences: emits the fake server etag on mount, like
 *  the real component's loaded event after its references fetch. */
let fakeEtag = 'etag-1'
const SecretReferencesStub = defineComponent({
  props: { path: { type: String, default: '' }, team: { type: String, default: '' } },
  emits: ['loaded'],
  setup(_props, { emit }) {
    onMounted(() => emit('loaded', fakeEtag, false))
    return () => h('div', {}, 'references')
  },
})

/** useLazyAsyncData stand-in that runs the fetcher and re-runs on key change. */
function asyncDataStub(key: unknown, fetcher: () => Promise<unknown>) {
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
  watch(key as never, () => void refresh())
  void refresh()
  return { data, pending, error, refresh }
}

type Call = { method?: string; headers?: Record<string, string>; body?: unknown }

function serveSecrets() {
  api.mockImplementation(async (path: string, call: Call = {}) => {
    if (path === SECRETS_BASE)
      return { secrets: [{ store_id: 'store-1', secret_name: 'API_TOKEN', workers: [] }] }
    if (path === SECRET_PATH + '/references') return { etag: fakeEtag, workers: [] }
    if (path === '/api/v1/cells/cell-1/vectorize/indexes?teamId=team-1') return { indexes: [] }
    if (path === '/api/v1/cells/cell-1/k2/streams?teamId=team-1') return { streams: [] }
    if (path === '/api/v1/cells/cell-1/teams/team-1/flagship/apps') return { apps: [] }
    if (path === '/api/v1/teams/team-1/mtls-certificates') return { certificates: [] }
    throw new Error('unexpected ' + path + ' ' + (call.method ?? 'GET'))
  })
}

function mountPage() {
  return mount(BindingResourcesPage, {
    global: {
      stubs: {
        UiButton: ButtonStub,
        UiDialog: DialogStub,
        UiSkeleton: true,
        SecretReferences: SecretReferencesStub,
        CachePurges: true,
      },
    },
  })
}

function section(wrapper: ReturnType<typeof mountPage>, product: string) {
  return wrapper
    .findAll('section.binding-section')
    .find((candidate) => candidate.get('h2').text() === product)!
}

function button(wrapper: ReturnType<typeof mountPage>, text: string) {
  return wrapper.findAll('button').find((b) => b.text().includes(text))!
}

function sectionButton(wrapper: ReturnType<typeof mountPage>, product: string, text: string) {
  return section(wrapper, product)
    .findAll('button')
    .find((b) => b.text().includes(text))!
}

async function openSecrets(wrapper: ReturnType<typeof mountPage>) {
  await flushPromises()
  expect(section(wrapper, 'Secrets Store').text()).toContain('API_TOKEN')
}

beforeEach(() => {
  api.mockReset()
  fakeEtag = 'etag-1'
  activeCell.value = 'cell-1'
  activeTeam.value = 'team-1'
  for (const [name, value] of Object.entries({
    computed,
    ref,
    reactive,
    watch,
    onMounted,
    definePageMeta: () => undefined,
    consoleApi: api,
    useCellSelection: () => ({ activeCell }),
    useTeamSelection: () => ({ activeTeam }),
    useAction,
    useLazyAsyncData: asyncDataStub,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    waitForOp: vi.fn(async () => ({ status: 'DONE' })),
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

describe('binding-resources Secrets Store 412 recovery', () => {
  it('rotate: refreshes the etag after 412, keeps the typed value, saves on re-confirm', async () => {
    serveSecrets()
    const inner = api.getMockImplementation()!
    let puts = 0
    api.mockImplementation(async (path: string, call: Call = {}) => {
      if (path === SECRET_PATH && call.method === 'PUT') {
        puts++
        if (puts === 1) {
          expect(call.headers).toEqual({ 'If-Match': '"etag-1"' })
          // Someone else rotated first.
          fakeEtag = 'etag-2'
          throw new ConsoleApiError(412, 'Secret changed. Reload before rotating.')
        }
        expect(call.headers).toEqual({ 'If-Match': '"etag-2"' })
        return { etag: 'etag-3' }
      }
      return inner(path, call)
    })
    const wrapper = mountPage()
    await flushPromises()
    await openSecrets(wrapper)
    await button(wrapper, 'Rotate').trigger('click')
    await flushPromises()
    const input = wrapper.get('#binding-secret-value')
    await input.setValue('typed-new-value')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    const conflict = wrapper.get('[data-test="secret-conflict"]')
    expect(conflict.text()).toContain('Secret changed. Reload before rotating.')
    expect(conflict.text()).toContain('value you typed was kept')
    expect((input.element as HTMLInputElement).value).toBe('typed-new-value')

    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(puts).toBe(2)
    expect(wrapper.find('[data-test="secret-conflict"]').exists()).toBe(false)
  })

  it('discard guard uses an alert dialog for closing and switching product with a dirty form', async () => {
    serveSecrets()
    const wrapper = mountPage()
    await flushPromises()
    await openSecrets(wrapper)
    const discardDialog = () => wrapper.find('[data-test="binding-discard-dialog"]')
    const discardButton = (text: string) =>
      discardDialog()
        .findAll('button')
        .find((candidate) => candidate.text() === text)!

    await button(wrapper, 'Rotate').trigger('click')
    await flushPromises()
    await wrapper.get('#binding-secret-value').setValue('changed')
    await sectionButton(wrapper, 'Vectorize', 'Add').trigger('click')
    await flushPromises()
    expect(discardDialog().exists()).toBe(true)
    expect(wrapper.text()).toContain('Discard unsaved changes?')
    expect(discardDialog().text()).toContain('unsaved edits to this resource will be lost')
    expect(wrapper.get('#binding-secret-value').element).toBeTruthy()

    await discardButton('Cancel').trigger('click')
    await flushPromises()
    expect(discardDialog().exists()).toBe(false)
    expect(wrapper.get('#binding-secret-value').element).toBeTruthy()

    await wrapper
      .get('.resource-form')
      .findAll('button')
      .find((candidate) => candidate.text() === 'Cancel')!
      .trigger('click')
    await flushPromises()
    expect(discardDialog().exists()).toBe(true)
    await discardButton('Discard').trigger('click')
    await flushPromises()
    expect(wrapper.find('.resource-form').exists()).toBe(false)
    expect(wrapper.text()).toContain('API_TOKEN')

    await button(wrapper, 'Rotate').trigger('click')
    await flushPromises()
    await wrapper.get('#binding-secret-value').setValue('changed-again')
    await sectionButton(wrapper, 'Vectorize', 'Add').trigger('click')
    await flushPromises()
    await discardButton('Discard').trigger('click')
    await flushPromises()
    expect(wrapper.find('.resource-form').exists()).toBe(true)
    expect(wrapper.text()).toContain('Dimensions')
    expect(wrapper.text()).toContain('Vectorize')
  })

  it('delete: refreshes the etag after 412 and deletes on re-confirm', async () => {
    serveSecrets()
    const inner = api.getMockImplementation()!
    let deletes = 0
    api.mockImplementation(async (path: string, call: Call = {}) => {
      if (path === SECRET_PATH && call.method === 'DELETE') {
        deletes++
        if (deletes === 1) {
          expect(call.headers).toEqual({ 'If-Match': '"etag-1"' })
          fakeEtag = 'etag-2'
          throw new ConsoleApiError(412, 'Secret changed. Reload before deleting.')
        }
        expect(call.headers).toEqual({ 'If-Match': '"etag-2"' })
        return {}
      }
      return inner(path, call)
    })
    const wrapper = mountPage()
    await flushPromises()
    await openSecrets(wrapper)
    await button(wrapper, 'Delete').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Delete API_TOKEN?')
    const dialogDelete = () =>
      wrapper
        .findAll('button')
        .filter((b) => b.text() === 'Delete')
        .pop()!
    expect(dialogDelete().attributes('disabled')).toBeDefined()
    await wrapper.get('input[aria-label="Confirm API_TOKEN"]').setValue('API_TOKEN')
    expect(dialogDelete().attributes('disabled')).toBeUndefined()
    await wrapper.get('form.confirm-delete').trigger('submit')
    await flushPromises()

    const conflict = wrapper.get('[data-test="secret-conflict"]')
    expect(conflict.text()).toContain('Secret changed. Reload before deleting.')
    expect(conflict.text()).toContain('latest version has been loaded')

    await wrapper.get('form.confirm-delete').trigger('submit')
    await flushPromises()
    expect(deletes).toBe(2)
    expect(wrapper.find('[data-test="secret-conflict"]').exists()).toBe(false)
  })
})

describe('binding-resources mTLS certificates', () => {
  it('shows expiry metadata and posts upload material to the team certificate API', async () => {
    const mtlsBase = '/api/v1/teams/team-1/mtls-certificates'
    const vectorizeBase = '/api/v1/cells/cell-1/vectorize/indexes?teamId=team-1'
    const calls: Call[] = []
    api.mockImplementation(async (path: string, call: Call = {}) => {
      if (path === vectorizeBase) return { indexes: [] }
      if (path === '/api/v1/cells/cell-1/k2/streams?teamId=team-1') return { streams: [] }
      if (path === '/api/v1/cells/cell-1/teams/team-1/secrets-store') return { secrets: [] }
      if (path === '/api/v1/cells/cell-1/teams/team-1/flagship/apps') return { apps: [] }
      if (path === mtlsBase && !call.method) {
        return {
          certificates: [
            {
              certificateId: 'cert-1',
              name: 'payments-client',
              notAfter: '2027-01-01T00:00:00.000Z',
              status: 'active',
              revision: 3,
            },
          ],
        }
      }
      if (path === mtlsBase && call.method === 'POST') {
        calls.push(call)
        return { certificateId: 'cert-2' }
      }
      throw new Error('unexpected ' + path + ' ' + (call.method ?? 'GET'))
    })

    const wrapper = mountPage()
    await flushPromises()
    expect(section(wrapper, 'mTLS').text()).toContain('payments-client')
    expect(section(wrapper, 'mTLS').text()).toContain('active')
    expect(section(wrapper, 'mTLS').text()).toContain('expires')
    expect(section(wrapper, 'mTLS').text()).toContain('revision 3')

    await sectionButton(wrapper, 'mTLS', 'Add').trigger('click')
    await flushPromises()
    await wrapper.get('form input').setValue('enterprise-client')
    const areas = wrapper.findAll('textarea')
    expect(areas).toHaveLength(2)
    await areas[0]!.setValue('-----BEGIN CERTIFICATE-----\npublic\n-----END CERTIFICATE-----')
    await areas[1]!.setValue('-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(calls).toHaveLength(1)
    expect(calls[0]?.body).toEqual({
      name: 'enterprise-client',
      certificatePem: '-----BEGIN CERTIFICATE-----\npublic\n-----END CERTIFICATE-----',
      privateKeyPem: '-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----',
    })
  })
})
