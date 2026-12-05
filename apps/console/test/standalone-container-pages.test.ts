import { flushPromises, mount } from '@vue/test-utils'
import {
  Suspense,
  computed,
  defineComponent,
  h,
  onMounted,
  reactive,
  ref,
  watch,
  type Component,
} from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import NewContainerPage from '~/pages/containers/new.vue'
import SettingsPage from '~/pages/containers/s/[name]/settings.vue'
import ContainerSpecForm from '~/components/ContainerSpecForm.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import { useAction } from '~/composables/useAction'

const api = vi.fn()
const push = vi.fn()
const refresh = vi.fn()
let hasStandalone = true

const container = {
  name: 'api',
  teamId: 'team-1',
  image: 'ghcr.io/acme/api:1',
  ports: [{ name: 'http', containerPort: 8080 }],
  instance: { vcpuMicros: 1_000_000, memoryMib: 1024, diskMb: 4000 },
  replicas: 1,
  restartPolicy: 'always',
  readonlyRootfs: true,
}

beforeEach(() => {
  api.mockReset()
  push.mockReset()
  refresh.mockReset()
  hasStandalone = true
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    reactive,
    onMounted,
    definePageMeta: () => undefined,
    useAction,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useCellSelection: () => ({ activeCell: ref('cell-1') }),
    useCellCapabilities: () => ({
      has: (k: string) => k === 'standaloneContainers' && hasStandalone,
    }),
    useTeamSelection: () => ({
      activeTeam: ref('team-1'),
      teams: ref([{ teamId: 'team-1', name: 'Team 1' }]),
      refresh: vi.fn(),
    }),
    useLazyAsyncData: () => ({
      data: ref([]),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(),
    }),
    useRoute: () => ({ params: { name: 'api' }, query: { team: 'team-1' } }),
    useRouter: () => ({ push }),
    useStandaloneContainer: () => ({
      detail: ref({ container }),
      apiPath: ref('/api/v1/cells/cell-1/teams/team-1/containers/api'),
      refresh,
    }),
    consoleApi: api,
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

function mountPage(page: Component) {
  return mount(
    defineComponent({ setup: () => () => h(Suspense, null, { default: () => h(page) }) }),
    {
      global: {
        components: { ContainerSpecForm, UiBadge, UiBanner, UiButton, UiIcon },
        stubs: { teleport: true },
      },
    }
  )
}

describe('new standalone container wizard', () => {
  it('lists validation errors instead of submitting an empty form', async () => {
    const w = mountPage(NewContainerPage)
    await flushPromises()
    await w.get('form').trigger('submit')
    await flushPromises()
    const alert = w.get('ul[role="alert"]').text()
    expect(alert).toContain('Name must be a lowercase DNS label')
    expect(alert).toContain('Image is required.')
    expect(api).not.toHaveBeenCalledWith(expect.stringContaining('/containers'), expect.anything())
  })

  it('posts the create body and opens the new container', async () => {
    api.mockImplementation(async (path: string, opts?: { method?: string }) =>
      opts?.method === 'POST' ? { container: { name: 'api', teamId: 'team-1' } } : { projects: [] }
    )
    const w = mountPage(NewContainerPage)
    await flushPromises()
    await w.get('input[aria-label="Name"]').setValue('api')
    await w.get('input[aria-label="Image reference"]').setValue('ghcr.io/acme/api:1')
    expect(w.get('[data-domain-preview]').text()).toBe('api.team-1.<base-domain>')
    const addSecret = w.findAll('button').find((b) => b.text().includes('Add secret'))!
    await addSecret.trigger('click')
    await w.get('input[aria-label="Secret 1 name"]').setValue('TOKEN')
    await w.get('input[aria-label="Secret 1 value"]').setValue('s3cret')
    await w.get('input[aria-label="Mount TOKEN as file"]').setValue(true)
    await w.get('form').trigger('submit')
    await flushPromises()

    const post = api.mock.calls.find(([, o]) => o?.method === 'POST')!
    expect(post[0]).toBe('/api/v1/cells/cell-1/teams/team-1/containers')
    expect(post[1].body).toMatchObject({
      name: 'api',
      image: 'ghcr.io/acme/api:1',
      autoDomain: true,
      secrets: [{ name: 'TOKEN', value: 's3cret', asFile: true }],
    })
    expect(push).toHaveBeenCalledWith('/containers/s/api?team=team-1')
  })

  it('warns when the cell does not support standalone containers', async () => {
    hasStandalone = false
    const w = mountPage(NewContainerPage)
    await flushPromises()
    expect(w.text()).toContain('does not report support for standalone containers')
  })
})

describe('standalone container settings', () => {
  async function openDelete() {
    api.mockResolvedValue({ volumes: [] })
    const w = mountPage(SettingsPage)
    await flushPromises()
    await w
      .findAll('button')
      .find((b) => b.text() === 'Delete')!
      .trigger('click')
    await flushPromises()
    return w
  }

  it('deletes without purging by default', async () => {
    const w = await openDelete()
    api.mockResolvedValue({})
    await w
      .findAll('button')
      .find((b) => b.text() === 'Delete container')!
      .trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/cells/cell-1/teams/team-1/containers/api', {
      method: 'DELETE',
    })
    expect(push).toHaveBeenCalledWith('/containers')
  })

  it('requires the container name before purging volumes', async () => {
    const w = await openDelete()
    await w.get('input[aria-label="Also purge volumes"]').setValue(true)
    const confirm = () => w.findAll('button').find((b) => b.text() === 'Delete and purge')!
    expect(confirm().attributes('disabled')).toBeDefined()
    await w.get('input[aria-label="Confirm container name"]').setValue('ap')
    expect(confirm().attributes('disabled')).toBeDefined()
    await w.get('input[aria-label="Confirm container name"]').setValue('api')
    expect(confirm().attributes('disabled')).toBeUndefined()
    api.mockResolvedValue({})
    await confirm().trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(
      '/api/v1/cells/cell-1/teams/team-1/containers/api?purgeVolumes=1',
      { method: 'DELETE' }
    )
  })

  it('saves the spec as a PATCH', async () => {
    api.mockResolvedValue({ volumes: [] })
    const w = mountPage(SettingsPage)
    await flushPromises()
    await w.get('input[aria-label="Image reference"]').setValue('ghcr.io/acme/api:2')
    await w.get('form').trigger('submit')
    await flushPromises()
    const patch = api.mock.calls.find(([, o]) => o?.method === 'PATCH')!
    expect(patch[1].body).toMatchObject({ image: 'ghcr.io/acme/api:2', replicas: 1 })
    expect(refresh).toHaveBeenCalled()
  })
})
