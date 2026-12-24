import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { computed, defineComponent, h, onMounted, reactive, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import TypeToConfirmDialog from '~/components/TypeToConfirmDialog.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiSegment from '~/components/ui/Segment.vue'
import UiSegmented from '~/components/ui/Segmented.vue'
import ProjectPage from '~/pages/projects/[project].vue'
import { useAction } from '~/composables/useAction'

enableAutoUnmount(afterEach)

const api = vi.fn()
const toastOk = vi.fn()
const toastErr = vi.fn()
const replace = vi.fn()

interface MockEnvironment {
  name: string
  egressMode: string
}
interface MockNode {
  kind: string
  name: string
}
interface ProjectState {
  name: string
  environments: MockEnvironment[]
  graphs: Record<string, MockNode[]>
}

function asyncDataStub(_key: unknown, fetcher: () => Promise<unknown>, opts?: { watch?: unknown }) {
  const data = ref<unknown>(null)
  const pending = ref(true)
  const error = ref<Error | null>(null)
  const refresh = vi.fn(async () => {
    pending.value = true
    try {
      data.value = await fetcher()
      error.value = null
    } catch (reason) {
      error.value = reason instanceof Error ? reason : new Error(String(reason))
    } finally {
      pending.value = false
    }
  })
  if (opts?.watch) watch(opts.watch as never, () => void refresh())
  void refresh()
  return { data, pending, error, refresh }
}

function mockProjectApi(
  state: ProjectState,
  options: { deleteError?: string; graphError?: () => string | null | undefined } = {}
) {
  api.mockImplementation(async (url: string, init?: { method?: string; body?: unknown }) => {
    const method = init?.method ?? 'GET'
    const base = '/api/v1/teams/team-1/projects'
    const projectPath = `${base}/${state.name}`
    if (url === projectPath && method === 'GET') {
      return {
        project: {
          name: state.name,
          environments: state.environments.map((environment) => ({ ...environment })),
        },
      }
    }
    if (url === projectPath && method === 'PATCH') {
      state.name = String((init?.body as { name: string }).name)
      return { project: { name: state.name, environments: state.environments } }
    }
    if (url === projectPath && method === 'DELETE') {
      if (options.deleteError) throw new Error(options.deleteError)
      return { deleted: true }
    }
    const graphMatch = url.match(
      /^\/api\/v1\/teams\/team-1\/projects\/([^/]+)\/environments\/([^/]+)\/graph$/
    )
    if (graphMatch && method === 'GET') {
      const graphError = options.graphError?.()
      if (graphError) throw new Error(graphError)
      return { nodes: state.graphs[decodeURIComponent(graphMatch[2]!)] ?? [] }
    }
    const envMatch = url.match(
      /^\/api\/v1\/teams\/team-1\/projects\/([^/]+)\/environments\/([^/]+)$/
    )
    if (envMatch) {
      const from = decodeURIComponent(envMatch[2]!)
      if (method === 'PATCH') {
        const next = String((init?.body as { name: string }).name)
        state.environments = state.environments.map((environment) =>
          environment.name === from ? { ...environment, name: next } : environment
        )
        state.graphs[next] = state.graphs[from] ?? []
        return { environment: { ...state.environments.find((e) => e.name === next)! } }
      }
      if (method === 'DELETE') {
        state.environments = state.environments.filter((environment) => environment.name !== from)
        return { deleted: true }
      }
    }
    if (url === `${base}/shop/environments` && method === 'POST') return {}
    throw new Error(`unexpected ${method} ${url}`)
  })
}

const defaultState = (overrides: Partial<ProjectState> = {}): ProjectState => ({
  name: 'shop',
  environments: [
    { name: 'production', egressMode: 'internet' },
    { name: 'staging', egressMode: 'none' },
  ],
  graphs: {},
  ...overrides,
})

const stubs = {
  UiBadge,
  UiButton,
  UiIcon,
  UiSegment,
  UiSegmented,
  TypeToConfirmDialog,
  NuxtLink: defineComponent({
    props: { to: { type: [String, Object], required: true } },
    setup:
      (props, { slots }) =>
      () =>
        h('a', { 'data-to': JSON.stringify(props.to) }, slots.default?.()),
  }),
}

const button = (wrapper: ReturnType<typeof mount>, text: string) =>
  wrapper.findAll('button').find((candidate) => candidate.text().trim() === text)!

beforeEach(() => {
  api.mockReset()
  toastOk.mockReset()
  toastErr.mockReset()
  replace.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    reactive,
    ref,
    watch,
    onMounted,
    definePageMeta: () => undefined,
    useAction,
    useToasts: () => ({ ok: toastOk, err: toastErr }),
    useRoute: () => ({ params: { project: 'shop' }, query: { team: 'team-1' } }),
    useRouter: () => ({ replace }),
    useTeamSelection: () => ({ activeTeam: ref('team-1'), resolving: ref(false) }),
    useLazyAsyncData: asyncDataStub,
    consoleApi: api,
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function mountProject(
  state: ProjectState,
  options?: { deleteError?: string; graphError?: () => string | null | undefined }
) {
  mockProjectApi(state, options)
  const wrapper = mount(ProjectPage, {
    global: { components: stubs, stubs: { teleport: true } },
  })
  await flushPromises()
  await flushPromises()
  return wrapper
}

describe('TypeToConfirmDialog', () => {
  it('requires the exact name, resets on reopen and emits confirm', async () => {
    const wrapper = mount(TypeToConfirmDialog, {
      props: {
        open: true,
        title: 'Delete shop?',
        name: 'shop',
        confirmLabel: 'Delete',
      },
      global: {
        components: { TypeToConfirmDialog, UiButton },
        stubs: { teleport: true },
      },
    })
    const confirm = () => button(wrapper, 'Delete')
    expect(confirm().attributes('disabled')).toBeDefined()
    const input = wrapper.get('[data-confirm-name]')
    await input.setValue('sho')
    expect(confirm().attributes('disabled')).toBeDefined()
    await input.setValue('shop')
    expect(confirm().attributes('disabled')).toBeUndefined()
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('confirm')).toHaveLength(1)
    await wrapper.setProps({ open: false })
    await wrapper.setProps({ open: true })
    expect((wrapper.get('[data-confirm-name]').element as HTMLInputElement).value).toBe('')
  })
})

describe('project page management', () => {
  it('renames a project and navigates to the new project URL', async () => {
    const state = defaultState()
    const wrapper = await mountProject(state)
    await button(wrapper, 'Rename project').trigger('click')
    const input = wrapper.get('#project-rename-name')
    expect((input.element as HTMLInputElement).value).toBe('shop')

    await input.setValue('Bad Name')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(
      api.mock.calls.some(([, init]) => (init as { method?: string })?.method === 'PATCH')
    ).toBe(false)
    expect(wrapper.text()).toContain('Lowercase letters, digits and hyphens')

    await input.setValue('store')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/teams/team-1/projects/shop', {
      method: 'PATCH',
      body: { name: 'store' },
    })
    expect(replace).toHaveBeenCalledWith({
      path: '/projects/store',
      query: { team: 'team-1' },
    })
    expect(toastOk).toHaveBeenCalledWith('project renamed to store')
  })

  it('lists linked Workers and apps and blocks deleting a non-empty project', async () => {
    const state = defaultState({
      graphs: {
        production: [{ kind: 'worker', name: 'api' }],
        staging: [{ kind: 'container', name: 'web' }],
      },
    })
    const wrapper = await mountProject(state)
    await button(wrapper, 'Delete project').trigger('click')
    await flushPromises()

    const dialog = wrapper.get('[role="alertdialog"]')
    expect(dialog.text()).toContain('api')
    expect(dialog.text()).toContain('web')
    expect(dialog.text()).toContain('Workers and apps are never deleted with it')
    expect(dialog.get('[data-linked-worker]').text()).toContain('api')
    expect(dialog.get('[data-linked-app]').text()).toContain('web')
    expect(dialog.get('[data-confirm-name]').attributes('disabled')).toBeDefined()
    expect(button(dialog, 'Delete project').attributes('disabled')).toBeDefined()
  })

  it('shows a linked-resource load failure and retries before deleting a project', async () => {
    const state = defaultState()
    let graphFailure: string | null | undefined = 'graph unavailable'
    const wrapper = await mountProject(state, { graphError: () => graphFailure })
    await button(wrapper, 'Delete project').trigger('click')
    await flushPromises()

    expect(wrapper.get('[role="alertdialog"]').text()).toContain(
      'Could not load linked Workers and apps: graph unavailable'
    )
    expect(
      button(wrapper.get('[role="alertdialog"]'), 'Delete project').attributes('disabled')
    ).toBeDefined()

    graphFailure = undefined
    await button(wrapper.get('[role="alertdialog"]'), 'Retry').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="alertdialog"]').text()).toContain('No Workers or apps are linked')
  })

  it('deletes an empty project after the name is typed', async () => {
    const state = defaultState()
    const wrapper = await mountProject(state)
    await button(wrapper, 'Delete project').trigger('click')
    await flushPromises()

    const dialog = wrapper.get('[role="alertdialog"]')
    expect(dialog.text()).toContain('No Workers or apps are linked')
    await dialog.get('[data-confirm-name]').setValue('shop')
    await dialog.get('form').trigger('submit')
    await flushPromises()

    expect(api).toHaveBeenCalledWith('/api/v1/teams/team-1/projects/shop', {
      method: 'DELETE',
    })
    expect(toastOk).toHaveBeenCalledWith('project shop deleted')
    expect(replace).toHaveBeenCalledWith('/projects')
  })

  it('shows the server error when a project delete is refused', async () => {
    const state = defaultState({
      graphs: { production: [], staging: [] },
    })
    const wrapper = await mountProject(state, { deleteError: 'Project still contains resources' })
    await button(wrapper, 'Delete project').trigger('click')
    await flushPromises()
    const dialog = wrapper.get('[role="alertdialog"]')
    await dialog.get('[data-confirm-name]').setValue('shop')
    await dialog.get('form').trigger('submit')
    await flushPromises()

    expect(wrapper.get('[role="alertdialog"]').text()).toContain('Project still contains resources')
    expect(replace).not.toHaveBeenCalled()
  })

  it('renames the selected environment and selects the new name', async () => {
    const state = defaultState()
    const wrapper = await mountProject(state)
    await button(wrapper, 'Rename environment').trigger('click')
    const input = wrapper.get('#project-rename-name')
    await input.setValue('qa')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(api).toHaveBeenCalledWith('/api/v1/teams/team-1/projects/shop/environments/production', {
      method: 'PATCH',
      body: { name: 'qa' },
    })
    expect(replace).toHaveBeenCalledWith({
      query: { team: 'team-1', env: 'qa' },
    })
    expect(toastOk).toHaveBeenCalledWith('environment renamed to qa')
  })

  it('notes that linked Workers survive environment deletion and blocks non-empty environments', async () => {
    const state = defaultState({
      graphs: { production: [{ kind: 'worker', name: 'api' }], staging: [] },
    })
    const wrapper = await mountProject(state)
    await button(wrapper, 'Delete environment').trigger('click')
    await flushPromises()

    const dialog = wrapper.get('[role="alertdialog"]')
    expect(dialog.text()).toContain('Linked Workers and apps are not deleted')
    expect(dialog.get('[data-linked-worker]').text()).toContain('api')
    expect(button(dialog, 'Delete environment').attributes('disabled')).toBeDefined()
  })

  it('deletes an empty environment after confirmation and selects the remaining one', async () => {
    const state = defaultState()
    const wrapper = await mountProject(state)
    await button(wrapper, 'Delete environment').trigger('click')
    await flushPromises()

    const dialog = wrapper.get('[role="alertdialog"]')
    await dialog.get('[data-confirm-name]').setValue('production')
    await dialog.get('form').trigger('submit')
    await flushPromises()

    expect(api).toHaveBeenCalledWith('/api/v1/teams/team-1/projects/shop/environments/production', {
      method: 'DELETE',
    })
    expect(toastOk).toHaveBeenCalledWith('environment production deleted')
    expect(replace).toHaveBeenCalledWith({
      query: { team: 'team-1', env: 'staging' },
    })
  })
})
