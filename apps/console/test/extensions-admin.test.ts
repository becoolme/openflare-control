import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import ExtensionsPage from '~/pages/extensions/index.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'
import UiDialog from '~/components/ui/Dialog.vue'
import UiErrorState from '~/components/ui/ErrorState.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiInputBox from '~/components/ui/InputBox.vue'
import UiSkeletonRows from '~/components/ui/SkeletonRows.vue'
import { en } from '~/locales/en'

const mocks = vi.hoisted(() => ({ consoleApi: vi.fn() }))
vi.mock('~/composables/useConsoleApi', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, consoleApi: mocks.consoleApi }
})
vi.mock('~/composables/useI18n', () => ({
  activeLocale: { value: 'en' },
  useI18n: () => ({
    t: (key: keyof typeof en, params: Record<string, unknown> = {}) =>
      (en[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? '')),
  }),
}))

const global = {
  components: {
    UiBadge,
    UiBanner,
    UiButton,
    UiDialog,
    UiErrorState,
    UiIcon,
    UiInputBox,
    UiSkeletonRows,
  },
  stubs: { teleport: true },
}

const digestA = `sha256:${'a'.repeat(64)}`
const digestB = `sha256:${'b'.repeat(64)}`
const registryPayload = {
  extensions: [
    {
      id: 'hello',
      displayName: 'Hello',
      version: '0.1.0',
      extensionApi: 1,
      identityKeyId: 'cred-hello',
      status: 'healthy',
      statusReason: null,
      registeredAt: '2026-01-01T00:00:00.000Z',
      lastSeenAt: '2026-01-01T00:01:00.000Z',
      lastHeartbeatAt: '2026-01-01T00:01:00.000Z',
    },
    {
      id: 'orphan',
      displayName: 'Orphan',
      version: '1.0.0',
      extensionApi: 1,
      identityKeyId: 'cred-orphan',
      status: 'degraded',
      statusReason: 'one replica is behind',
      registeredAt: '2026-01-01T00:00:00.000Z',
      lastSeenAt: '2026-01-01T00:01:00.000Z',
      lastHeartbeatAt: '2026-01-01T00:01:00.000Z',
    },
  ],
  hasMore: false,
  nextCursor: null,
}
const installedPayload = {
  extensions: [
    {
      id: 'hello',
      image: `registry.example/hello@${digestA}`,
      version: '0.1.0',
      scopes: ['events:read'],
      service: 'ext-hello',
      installedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      cleanupPending: null,
    },
    {
      id: 'local-only',
      image: `registry.example/local@${digestA}`,
      version: null,
      scopes: ['workers:read'],
      service: 'ext-local-only',
      installedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      cleanupPending: null,
    },
  ],
  job: null,
}

function mountPage() {
  return mount(ExtensionsPage, { global })
}

beforeEach(() => {
  mocks.consoleApi.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    reactive,
    ref,
    watch,
    onMounted,
    onBeforeUnmount,
    definePageMeta: () => undefined,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
  })) {
    vi.stubGlobal(name, value)
  }
})

describe('extensions management page', () => {
  it('shows a loading skeleton until both lists answer', async () => {
    let resolveRegistry!: (value: unknown) => void
    let resolveInstalled!: (value: unknown) => void
    mocks.consoleApi.mockImplementation((path: string) => {
      if (path === '/api/v1/system/extensions?limit=500')
        return new Promise((resolve) => (resolveRegistry = resolve))
      if (path === '/api/update/extensions')
        return new Promise((resolve) => (resolveInstalled = resolve))
      return Promise.reject(new Error('unexpected'))
    })
    const wrapper = mountPage()
    await flushPromises()
    expect(wrapper.text()).toContain('Loading extensions…')
    expect(wrapper.text()).not.toContain('No extensions installed or registered.')
    resolveRegistry(registryPayload)
    resolveInstalled(installedPayload)
    await flushPromises()
    expect(wrapper.text()).not.toContain('Loading extensions…')
  })

  it('merges registration and install state side by side', async () => {
    mocks.consoleApi.mockImplementation(async (path: string) => {
      if (path === '/api/v1/system/extensions?limit=500') return registryPayload
      if (path === '/api/update/extensions') return installedPayload
      throw new Error('unexpected')
    })
    const wrapper = mountPage()
    await flushPromises()
    const rows = wrapper.findAll('tbody tr[data-extension]')
    expect(rows.map((row) => row.attributes('data-extension'))).toEqual([
      'hello',
      'local-only',
      'orphan',
    ])
    const hello = wrapper.get('[data-extension="hello"]').text()
    expect(hello).toContain('cred-hello')
    expect(hello).toContain(`registry.example/hello@${digestA}`)
    expect(hello).toContain('events:read')
    expect(wrapper.get('[data-extension="local-only"]').text()).toContain(
      'Installed, never registered'
    )
    expect(wrapper.get('[data-extension="orphan"]').text()).toContain(
      'Registered, not installed by updater'
    )
    expect(wrapper.get('[data-extension="orphan"]').text()).toContain('one replica is behind')
  })

  it('installs with the exact updater install input and shows job progress', async () => {
    mocks.consoleApi.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === '/api/v1/system/extensions?limit=500') return registryPayload
      if (path === '/api/update/extensions') return installedPayload
      if (path === '/api/update/extensions/install' && options?.method === 'POST') {
        return {
          job: {
            id: 'job-install',
            targetVersion: 'ext-new',
            status: 'QUEUED',
            step: 'queued',
            createdAt: '2026-01-01T00:02:00.000Z',
            startedAt: null,
            finishedAt: null,
            error: null,
            kind: 'extension.install',
            extension: { action: 'install', id: 'new', image: `registry.example/new@${digestB}` },
            log: [],
          },
        }
      }
      if (path === '/api/update/jobs/job-install') {
        return {
          job: {
            id: 'job-install',
            targetVersion: 'ext-new',
            status: 'RUNNING',
            step: 'pull',
            createdAt: '2026-01-01T00:02:00.000Z',
            startedAt: '2026-01-01T00:02:01.000Z',
            finishedAt: null,
            error: null,
            kind: 'extension.install',
            extension: { action: 'install', id: 'new', image: `registry.example/new@${digestB}` },
            log: ['pull: image is local'],
          },
        }
      }
      throw new Error(`unexpected ${path}`)
    })
    const wrapper = mountPage()
    await flushPromises()
    await wrapper.get('[data-test="extension-install-open"]').trigger('click')
    await wrapper.get('input[name="extension-id"]').setValue('new')
    await wrapper.get('input[name="extension-image"]').setValue(`registry.example/new@${digestB}`)
    await wrapper.get('input[name="extension-scopes"]').setValue('events:read, workers:read')
    await wrapper.get('textarea[name="extension-env"]').setValue('FOO=bar\nBAZ=1')
    await wrapper.get('input[name="extension-registry-username"]').setValue('robot')
    await wrapper.get('input[name="extension-registry-password"]').setValue('secret')
    await wrapper.get('input[name="extension-registry-server"]').setValue('registry.example')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    const call = mocks.consoleApi.mock.calls.find(
      ([path]) => path === '/api/update/extensions/install'
    )
    expect(call?.[1]).toMatchObject({
      method: 'POST',
      body: {
        id: 'new',
        image: `registry.example/new@${digestB}`,
        scopes: ['events:read', 'workers:read'],
        env: { FOO: 'bar', BAZ: '1' },
        registryAuth: { username: 'robot', password: 'secret', server: 'registry.example' },
      },
    })
    const jobCard = wrapper.get('[data-test="extension-last-job"]')
    expect(jobCard.text()).toContain('Install new')
    expect(jobCard.text()).toContain('Running')
    expect(jobCard.text()).toContain('Step: pull')
    wrapper.unmount()
  })

  it('upgrades an installed extension through the updater route', async () => {
    mocks.consoleApi.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === '/api/v1/system/extensions?limit=500') return registryPayload
      if (path === '/api/update/extensions') return installedPayload
      if (path === '/api/update/extensions/upgrade' && options?.method === 'POST') {
        return {
          job: {
            id: 'job-upgrade',
            targetVersion: 'ext-hello',
            status: 'SUCCEEDED',
            step: 'done',
            createdAt: '2026-01-01T00:03:00.000Z',
            startedAt: null,
            finishedAt: null,
            error: null,
            kind: 'extension.upgrade',
            extension: { action: 'upgrade', id: 'hello' },
            log: [],
          },
        }
      }
      if (path === '/api/update/jobs/job-upgrade') {
        return {
          job: {
            id: 'job-upgrade',
            targetVersion: 'ext-hello',
            status: 'SUCCEEDED',
            step: 'done',
            createdAt: '2026-01-01T00:03:00.000Z',
            startedAt: null,
            finishedAt: '2026-01-01T00:03:10.000Z',
            error: null,
            kind: 'extension.upgrade',
            extension: { action: 'upgrade', id: 'hello' },
            log: [],
          },
        }
      }
      throw new Error(`unexpected ${path}`)
    })
    const wrapper = mountPage()
    await flushPromises()
    await wrapper.get('[data-test="extension-upgrade-hello"]').trigger('click')
    await wrapper
      .get('input[name="extension-upgrade-image"]')
      .setValue(`registry.example/hello@${digestB}`)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(mocks.consoleApi).toHaveBeenCalledWith('/api/update/extensions/upgrade', {
      method: 'POST',
      body: { id: 'hello', image: `registry.example/hello@${digestB}` },
    })
    wrapper.unmount()
  })

  it('confirms removal with the typed id and sends purge only when selected', async () => {
    mocks.consoleApi.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === '/api/v1/system/extensions?limit=500') return registryPayload
      if (path === '/api/update/extensions') return installedPayload
      if (path === '/api/update/extensions/remove' && options?.method === 'POST') {
        return {
          job: {
            id: 'job-remove',
            targetVersion: 'ext-hello',
            status: 'SUCCEEDED',
            step: 'done',
            createdAt: '2026-01-01T00:04:00.000Z',
            startedAt: null,
            finishedAt: null,
            error: null,
            kind: 'extension.remove',
            extension: { action: 'remove', id: 'hello', purge: true },
            log: [],
          },
        }
      }
      if (path === '/api/update/jobs/job-remove') {
        return {
          job: {
            id: 'job-remove',
            targetVersion: 'ext-hello',
            status: 'SUCCEEDED',
            step: 'done',
            createdAt: '2026-01-01T00:04:00.000Z',
            startedAt: null,
            finishedAt: '2026-01-01T00:04:10.000Z',
            error: null,
            kind: 'extension.remove',
            extension: { action: 'remove', id: 'hello', purge: true },
            log: [],
          },
        }
      }
      throw new Error(`unexpected ${path}`)
    })
    const wrapper = mountPage()
    await flushPromises()
    await wrapper.get('[data-test="extension-remove-hello"]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Remove hello?')
    const submit = wrapper
      .findAll('button')
      .find((button) => button.text().includes('Remove') && button.attributes('type') === 'submit')
    expect(submit?.attributes('disabled')).toBeDefined()
    await wrapper.get('input[data-confirm-name]').setValue('hello')
    await wrapper.get('input[type="checkbox"]').setValue(true)
    await wrapper.get('form.confirm-delete').trigger('submit')
    await flushPromises()
    expect(mocks.consoleApi).toHaveBeenCalledWith('/api/update/extensions/remove', {
      method: 'POST',
      body: { id: 'hello', purge: true },
    })
    wrapper.unmount()
  })

  it('does not label installed extensions as unregistered when the plane registry is unreadable', async () => {
    mocks.consoleApi.mockImplementation(async (path: string) => {
      if (path === '/api/v1/system/extensions?limit=500') throw new Error('plane unavailable')
      if (path === '/api/update/extensions') return installedPayload
      throw new Error(`unexpected ${path}`)
    })
    const wrapper = mountPage()
    await flushPromises()
    const row = wrapper.get('[data-extension="hello"]')
    expect(row.text()).toContain('Installed, registration unknown')
    expect(row.text()).not.toContain('Installed, never registered')
    expect(row.text()).toContain('Unknown')
  })

  it('shows the failure reason of the last extension operation', async () => {
    mocks.consoleApi.mockImplementation(async (path: string) => {
      if (path === '/api/v1/system/extensions?limit=500') return registryPayload
      if (path === '/api/update/extensions') {
        return {
          extensions: installedPayload.extensions,
          job: {
            id: 'job-failed',
            targetVersion: 'ext-hello',
            status: 'FAILED',
            step: 'register',
            createdAt: '2026-01-01T00:05:00.000Z',
            startedAt: '2026-01-01T00:05:01.000Z',
            finishedAt: '2026-01-01T00:05:10.000Z',
            error: 'extension hello did not register healthy within 60000ms',
            kind: 'extension.install',
            extension: { action: 'install', id: 'hello' },
          },
        }
      }
      throw new Error(`unexpected ${path}`)
    })
    const wrapper = mountPage()
    await flushPromises()
    expect(wrapper.get('[data-test="extension-job-error"]').text()).toContain(
      'did not register healthy'
    )
  })
})
