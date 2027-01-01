import { flushPromises, mount } from '@vue/test-utils'
import { Suspense, computed, defineComponent, h, onMounted, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import CachePurges from '~/components/CachePurges.vue'
import DoMigrations from '~/components/DoMigrations.vue'
import WorkerEnvironments from '~/components/WorkerEnvironments.vue'
import UiButton from '~/components/ui/Button.vue'
import { useAction } from '~/composables/useAction'

const props = { cell: 'local', team: 'team', worker: 'shop' }
const base = '/api/v1/cells/local/teams/team'
const api = vi.fn()
const toastOk = vi.fn()
const toastErr = vi.fn()
const global = { components: { UiButton }, stubs: { NuxtLink: true } }

beforeEach(() => {
  api.mockReset()
  toastOk.mockReset()
  toastErr.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    onMounted,
    consoleApi: api,
    useAction,
    useToasts: () => ({ ok: toastOk, err: toastErr }),
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

describe('Worker settings panels', () => {
  it('invalidates a migration preview when the proposed class changes', async () => {
    api.mockResolvedValue({ digest: 'first', before: [], after: [] })
    const panel = mount(DoMigrations, { props, global })
    const preview = panel.get('fieldset button')
    expect(preview.element.matches(':disabled')).toBe(true)
    await panel.get('input').setValue('Cart')
    await preview.trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(
      base + '/workers/shop/durable-object-classes/migrations/preview',
      {
        method: 'POST',
        body: { newSqliteClasses: ['Cart'] },
      }
    )
    expect(panel.text()).toContain('Apply migration')
    await panel.get('input').setValue('Basket')
    expect(panel.text()).not.toContain('Apply migration')
  })

  it('preserves per-operation migration drafts while switching modes', async () => {
    const panel = mount(DoMigrations, { props, global })
    const operation = panel.get('select')
    expect((operation.element as HTMLSelectElement).value).toBe('Create SQLite class')

    await panel.get('input').setValue('Cart')
    await operation.setValue('Rename')
    expect((panel.get('input').element as HTMLInputElement).value).toBe('')
    await panel.get('input').setValue('RenamedCart')
    await operation.setValue('Create SQLite class')
    expect((panel.get('input').element as HTMLInputElement).value).toBe('Cart')
    await operation.setValue('Rename')
    expect((panel.get('input').element as HTMLInputElement).value).toBe('RenamedCart')
  })

  it('submits an existing Worker project environment selected from the lists', async () => {
    api.mockImplementation((path: string) =>
      Promise.resolve(
        path === '/api/v1/teams/team/projects'
          ? {
              projects: [
                { name: 'shop', environments: [{ name: 'staging' }, { name: 'production' }] },
                { name: 'storefront', environments: [{ name: 'production' }] },
              ],
            }
          : {}
      )
    )
    vi.stubGlobal('useAsyncData', () => ({
      data: ref({ project: null, environment: null, members: [] }),
      error: ref(null),
      refresh: vi.fn(),
    }))
    vi.stubGlobal('useCellSelection', () => ({ cellId: ref('local') }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    const panel = mount(
      defineComponent({
        setup: () => () => h(Suspense, null, { default: () => h(WorkerEnvironments, props) }),
      }),
      { global }
    )
    await flushPromises()
    await panel.get('header button').trigger('click')
    await flushPromises()
    const [project, environment] = panel.findAll('form select')
    expect(project).toBeDefined()
    expect(environment).toBeDefined()
    expect(panel.findAll('form input')).toHaveLength(0)
    await project!.setValue('storefront')
    await flushPromises()
    await panel.findAll('form select')[1]!.setValue('production')
    await panel.get('form').trigger('submit')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(base + '/workers/shop/environment', {
      method: 'PUT',
      body: { project: 'storefront', environment: 'production' },
    })
    expect(panel.find('form').exists()).toBe(false)
  })

  it('requires explicit confirmation before creating a project or environment', async () => {
    api.mockImplementation((path: string) =>
      Promise.resolve(
        path === '/api/v1/teams/team/projects'
          ? { projects: [{ name: 'shop', environments: [{ name: 'production' }] }] }
          : {}
      )
    )
    vi.stubGlobal('useAsyncData', () => ({
      data: ref({ project: null, environment: null, members: [] }),
      error: ref(null),
      refresh: vi.fn(),
    }))
    vi.stubGlobal('useCellSelection', () => ({ cellId: ref('local') }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    const panel = mount(
      defineComponent({
        setup: () => () => h(Suspense, null, { default: () => h(WorkerEnvironments, props) }),
      }),
      { global: { ...global, stubs: { teleport: true, NuxtLink: true } } }
    )
    await flushPromises()
    await panel.get('header button').trigger('click')
    await flushPromises()
    await panel.findAll('form select')[0]!.setValue('__create_new__')
    await flushPromises()
    const [project, environment] = panel.findAll('form input')
    await project!.setValue('storefront')
    await environment!.setValue('staging')
    await panel.get('form').trigger('submit')
    await flushPromises()
    expect(
      api.mock.calls.some(
        ([path, call]) =>
          path === base + '/workers/shop/environment' &&
          (call as { method?: string } | undefined)?.method === 'PUT'
      )
    ).toBe(false)
    expect(panel.text()).toContain('Create the missing project or environment?')
    const confirm = panel.findAll('button').find((b) => b.text() === 'Create and move')!
    await confirm.trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(base + '/workers/shop/environment', {
      method: 'PUT',
      body: { project: 'storefront', environment: 'staging' },
    })
  })

  it('unlinks a worker only after confirmation', async () => {
    api.mockResolvedValue({})
    vi.stubGlobal('useAsyncData', () => ({
      data: ref({
        project: 'shop',
        environment: 'staging',
        members: [],
      }),
      error: ref(null),
      refresh: vi.fn(),
    }))
    vi.stubGlobal('useCellSelection', () => ({ cellId: ref('local') }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    const panel = mount(
      defineComponent({
        setup: () => () => h(Suspense, null, { default: () => h(WorkerEnvironments, props) }),
      }),
      { global }
    )
    await flushPromises()
    await panel.get('header button').trigger('click')
    const button = (name: string) => panel.findAll('button').find((b) => b.text() === name)!
    await button('Unlink Worker').trigger('click')
    await flushPromises()
    expect(
      api.mock.calls.some(
        ([_, call]) => (call as { method?: string } | undefined)?.method === 'DELETE'
      )
    ).toBe(false)
    expect(panel.text()).toContain('Unlink this Worker from shop/staging?')
    await button('Confirm unlink').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(base + '/workers/shop/environment', { method: 'DELETE' })
  })

  it('sends a cache purge only after confirmation and scopes it to the Worker', async () => {
    api.mockImplementation((_: string, req?: { method: string }) =>
      Promise.resolve(req?.method === 'POST' ? { opId: 'operation' } : { purges: [] })
    )
    const wait = vi.fn().mockResolvedValue({ status: 'DONE' })
    vi.stubGlobal('waitForOp', wait)
    const panel = mount(CachePurges, { props, global })
    await flushPromises()
    expect(api).toHaveBeenCalledWith(base + '/cache/purges?workerName=shop')
    const button = (name: string) => panel.findAll('button').find((b) => b.text() === name)!
    await button('Purge cache').trigger('click')
    await button('Cancel').trigger('click')
    expect(api.mock.calls.filter((c) => c[1]?.method === 'POST')).toHaveLength(0)
    await button('Purge cache').trigger('click')
    await button('Confirm purge').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(base + '/cache/purge', {
      method: 'POST',
      body: { workerName: 'shop' },
    })
    expect(wait).toHaveBeenCalledWith('local', 'operation', 5000)
    expect(toastOk).toHaveBeenCalledWith('cache purge complete')
    expect(toastErr).not.toHaveBeenCalled()
  })

  it('reports a cache purge that is still pending as submitted rather than silent', async () => {
    api.mockImplementation((_: string, req?: { method: string }) =>
      Promise.resolve(req?.method === 'POST' ? { opId: 'operation' } : { purges: [] })
    )
    vi.stubGlobal('waitForOp', vi.fn().mockResolvedValue({ id: 'operation', status: 'PENDING' }))
    const panel = mount(CachePurges, { props, global })
    await flushPromises()
    const button = (name: string) => panel.findAll('button').find((b) => b.text() === name)!
    await button('Purge cache').trigger('click')
    await button('Confirm purge').trigger('click')
    await flushPromises()

    expect(toastOk).toHaveBeenCalledWith(
      'cache purge submitted — waiting for the cell (op operation)'
    )
    expect(toastErr).not.toHaveBeenCalled()
  })

  it('reports a failed cache purge operation as an error', async () => {
    api.mockImplementation((_: string, req?: { method: string }) =>
      Promise.resolve(req?.method === 'POST' ? { opId: 'operation' } : { purges: [] })
    )
    vi.stubGlobal(
      'waitForOp',
      vi.fn().mockResolvedValue({ id: 'operation', status: 'FAILED', error: 'cell rejected it' })
    )
    const panel = mount(CachePurges, { props, global })
    await flushPromises()
    const button = (name: string) => panel.findAll('button').find((b) => b.text() === name)!
    await button('Purge cache').trigger('click')
    await button('Confirm purge').trigger('click')
    await flushPromises()

    expect(toastErr).toHaveBeenCalledWith('Cache purge failed: cell rejected it')
    expect(toastOk).not.toHaveBeenCalled()
    expect(panel.text()).toContain('Cache purge failed: cell rejected it')
  })
})
