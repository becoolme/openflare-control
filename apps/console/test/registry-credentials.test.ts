import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import RegistryCredentialsPage from '~/pages/apps/registry-credentials.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import { useAction } from '~/composables/useAction'
import { contextDirtyGuardActive, dirtyGuardActive } from '~/composables/useDirtyGuard'

const api = vi.fn()
const activeTeam = ref('team-1')
const teams = ref([{ teamId: 'team-1', name: 'Team One' }])

beforeEach(() => {
  api.mockReset()
  activeTeam.value = 'team-1'
  teams.value = [{ teamId: 'team-1', name: 'Team One' }]
  for (const [name, value] of Object.entries({
    computed,
    onMounted,
    reactive,
    ref,
    watch,
    definePageMeta: () => undefined,
    useAction,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useTeamSelection: () => ({
      activeTeam,
      teams,
      error: ref(null),
      refresh: vi.fn(async () => undefined),
    }),
    useLazyAsyncData: (_key: unknown, fetcher: () => Promise<unknown>) => {
      const data = ref<unknown>(null)
      const pending = ref(false)
      const error = ref<Error | null>(null)
      const load = async () => {
        try {
          data.value = await fetcher()
          error.value = null
        } catch (e) {
          error.value = e as Error
        }
      }
      void load()
      return {
        data,
        pending,
        error,
        refresh: vi.fn(async () => {
          await load()
        }),
      }
    },
    consoleApi: api,
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => vi.unstubAllGlobals())

it('deletes a registry credential only after an alert dialog names the consequence', async () => {
  const credential = {
    credentialRef: 'cred-1',
    name: 'ghcr-acme',
    registry: 'ghcr.io',
    username: 'acme',
    repositoryPrefix: 'acme/',
    revision: '1',
    usedBy: [],
  }
  api.mockImplementation(async (path: string, options: { method?: string } = {}) => {
    if (path === '/api/v1/teams/team-1/registry-credentials' && !options.method)
      return { credentials: [credential] }
    if (path === '/api/v1/teams/team-1/registry-credentials/cred-1' && options.method === 'DELETE')
      return {}
    throw new Error('unexpected ' + path + ' ' + (options.method ?? 'GET'))
  })
  const wrapper = mount(RegistryCredentialsPage, {
    global: {
      components: { UiButton, UiIcon },
      stubs: {
        UiSelect: { template: '<select><slot /></select>' },
        UiSkeletonRows: true,
        teleport: true,
      },
    },
  })
  await flushPromises()
  const deletes = () =>
    api.mock.calls.filter(
      ([path, options]) =>
        path === '/api/v1/teams/team-1/registry-credentials/cred-1' &&
        (options as { method?: string } | undefined)?.method === 'DELETE'
    ).length
  const alertDialog = () => wrapper.get('[role="alertdialog"]')
  const dialogButton = (text: string) =>
    alertDialog()
      .findAll('button')
      .find((candidate) => candidate.text() === text)!

  await wrapper
    .get('[data-credential="ghcr-acme"]')
    .findAll('button')
    .find((candidate) => candidate.text() === 'Delete')!
    .trigger('click')
  await flushPromises()
  expect(deletes()).toBe(0)
  expect(alertDialog().text()).toContain('Delete registry credential "ghcr-acme"?')
  expect(alertDialog().text()).toContain(
    'Containers can no longer pull images with it. This cannot be undone.'
  )
  await dialogButton('Cancel').trigger('click')
  await flushPromises()
  expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
  expect(deletes()).toBe(0)

  await wrapper
    .get('[data-credential="ghcr-acme"]')
    .findAll('button')
    .find((candidate) => candidate.text() === 'Delete')!
    .trigger('click')
  await flushPromises()
  await dialogButton('Delete credential').trigger('click')
  await flushPromises()
  expect(deletes()).toBe(1)
  expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
  wrapper.unmount()
})

function mountPage() {
  return mount(RegistryCredentialsPage, {
    global: {
      components: { UiButton, UiIcon },
      stubs: {
        UiSelect: { template: '<select><slot /></select>' },
        UiSkeletonRows: true,
        teleport: true,
      },
    },
  })
}

it('tracks create-form input as dirty but not context-sensitive', async () => {
  api.mockResolvedValue({ credentials: [] })
  const wrapper = mountPage()
  await flushPromises()
  expect(dirtyGuardActive.value).toBe(false)

  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Add credential')!
    .trigger('click')
  await wrapper.get('#registry-credential-password').setValue('token')
  expect(dirtyGuardActive.value).toBe(true)
  expect(contextDirtyGuardActive.value).toBe(false)

  await wrapper.get('#registry-credential-password').setValue('')
  expect(dirtyGuardActive.value).toBe(false)
  wrapper.unmount()
  expect(dirtyGuardActive.value).toBe(false)
})

it('tracks rotate password input as dirty but not context-sensitive', async () => {
  api.mockResolvedValue({
    credentials: [
      {
        credentialRef: 'cred-1',
        name: 'ghcr-acme',
        registry: 'ghcr.io',
        username: 'acme',
        repositoryPrefix: 'acme/',
        revision: '1',
        usedBy: [],
      },
    ],
  })
  const wrapper = mountPage()
  await flushPromises()

  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Rotate')!
    .trigger('click')
  await wrapper.get('input[aria-label="New password"]').setValue('new-token')
  expect(dirtyGuardActive.value).toBe(true)
  expect(contextDirtyGuardActive.value).toBe(false)

  await wrapper.get('input[aria-label="New password"]').setValue('')
  expect(dirtyGuardActive.value).toBe(false)
  wrapper.unmount()
  expect(dirtyGuardActive.value).toBe(false)
})
