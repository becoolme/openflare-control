import { flushPromises, mount } from '@vue/test-utils'
import {
  computed,
  defineComponent,
  h,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  watch,
  watchEffect,
} from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SettingsPlatform from '~/components/SettingsPlatform.vue'
import { useAction } from '~/composables/useAction'

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  job: vi.fn(),
  check: vi.fn(),
  startUpdate: vi.fn(),
  gitConnections: vi.fn(),
  createGitConnection: vi.fn(),
  gitConnection: vi.fn(),
  patchGitConnection: vi.fn(),
  gitInstallations: vi.fn(),
  gitHubApps: vi.fn(),
  putGitInstallation: vi.fn(),
  switchEdgeMode: vi.fn(),
  switchScaleZero: vi.fn(),
  switchChannel: vi.fn(),
}))

vi.mock('~/composables/useConsoleApi', () => ({
  ConsoleApiError: class ConsoleApiError extends Error {
    status: number
    constructor(message: string, status = 0) {
      super(message)
      this.status = status
    }
  },
  apiUpdateStatus: mocks.status,
  apiUpdateJob: mocks.job,
  apiUpdateCheck: mocks.check,
  apiStartUpdate: mocks.startUpdate,
  apiGitConnections: mocks.gitConnections,
  apiCreateGitConnection: mocks.createGitConnection,
  apiGitConnection: mocks.gitConnection,
  apiPatchGitConnection: mocks.patchGitConnection,
  apiGitInstallations: mocks.gitInstallations,
  apiGitHubApps: mocks.gitHubApps,
  apiPutGitInstallation: mocks.putGitInstallation,
  apiSwitchEdgeMode: mocks.switchEdgeMode,
  apiSwitchScaleZero: mocks.switchScaleZero,
  apiSwitchUpdateChannel: mocks.switchChannel,
}))

function statusWithSwitches() {
  return {
    registry: 'ghcr.io',
    currentVersion: '1.0.0',
    currentVersionSource: 'env',
    currentVersionValid: true,
    latestVersion: '1.1.0',
    updateAvailable: true,
    releaseNotes: null,
    incompleteVersion: null,
    checkedAt: null,
    support: { supported: true, reason: null },
    edgeMode: { available: true, mode: 'proxied', baseDomain: 'example.com' },
    scaleZero: { available: true, enabled: true, idleMs: 600_000, error: null },
    updateChannel: { available: true, channel: 'stable' },
    mode: 'updater',
    advisories: [],
    job: null,
  }
}

const ButtonStub = { template: '<button v-bind="$attrs"><slot /></button>' }

function mountPage() {
  return mount(defineComponent({ setup: () => () => h(SettingsPlatform) }), {
    global: {
      components: {
        UiButton: ButtonStub,
        UiBadge: { template: '<span><slot /></span>' },
        UiBanner: { template: '<div><slot /></div>' },
        UiIcon: { template: '<i />' },
      },
      stubs: { teleport: true },
    },
  })
}

async function submitDialogForm(input: { element: Element }) {
  const form = input.element.closest('form')!
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await flushPromises()
}

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset()
  mocks.gitConnections.mockResolvedValue({ connections: [] })
  mocks.gitInstallations.mockResolvedValue({ installations: [] })
  mocks.gitHubApps.mockResolvedValue({ apps: [] })
  mocks.status.mockResolvedValue(statusWithSwitches())
  mocks.check.mockResolvedValue({})
  mocks.job.mockResolvedValue({ job: null })
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    watchEffect,
    reactive,
    onMounted,
    onBeforeUnmount,
    definePageMeta: () => undefined,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useState: <T>(_key: string, init: () => T) => ref(init()),
    useAction,
    useRoute: () => ({ query: {} }),
    useRouter: () => ({ replace: vi.fn() }),
    useUpdateAvailable: () => ({ latest: ref<string | null>(null) }),
    useConsoleAuth: () => ({
      updaterConfigured: ref<boolean | null>(true),
      refresh: vi.fn(async () => undefined),
    }),
    useAdvisories: () => ({
      data: ref(null),
      active: computed(() => []),
      refresh: vi.fn(async () => undefined),
      dismiss: vi.fn(async () => undefined),
    }),
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('settings switch dialogs keep failures inline', () => {
  it('shows a channel-switch failure inside the still-open dialog and retains the typed confirmation', async () => {
    mocks.switchChannel.mockRejectedValue(new Error('channel switch denied by policy'))
    const page = mountPage()
    await flushPromises()

    await page
      .findAll('button')
      .find((b) => b.text().includes('Switch to rc'))!
      .trigger('click')
    const input = page.get('input[placeholder="rc"]')
    await input.setValue('rc')
    await submitDialogForm(input)

    expect(mocks.switchChannel).toHaveBeenCalledWith('rc')
    const alert = page.get('[role="alert"].settings-switch-error')
    expect(alert.text()).toContain('channel switch denied by policy')
    // Dialog stays open with the typed confirmation retained for a retry.
    expect((page.get('input[placeholder="rc"]').element as HTMLInputElement).value).toBe('rc')

    // Re-opening after cancel clears the stale inline error.
    await page
      .findAll('button')
      .find((b) => b.text() === 'Cancel')!
      .trigger('click')
    await page
      .findAll('button')
      .find((b) => b.text().includes('Switch to rc'))!
      .trigger('click')
    expect(page.find('[role="alert"].settings-switch-error').exists()).toBe(false)
  })

  it('shows a platform-upgrade failure inside the confirm dialog', async () => {
    mocks.startUpdate.mockRejectedValue(new Error('updater preflight failed: disk full'))
    const page = mountPage()
    await flushPromises()

    await page
      .findAll('button')
      .find((b) => b.text().includes('Upgrade to 1.1.0'))!
      .trigger('click')
    const input = page.get('input[placeholder="1.1.0"]')
    await input.setValue('1.1.0')
    await submitDialogForm(input)

    expect(mocks.startUpdate).toHaveBeenCalledWith('1.1.0')
    expect(page.get('[role="alert"].settings-switch-error').text()).toContain(
      'updater preflight failed: disk full'
    )
    expect((page.get('input[placeholder="1.1.0"]').element as HTMLInputElement).value).toBe('1.1.0')
  })

  it('shows an edge-mode failure inside the switch dialog', async () => {
    mocks.switchEdgeMode.mockRejectedValue(new Error('dns rewrite failed'))
    const page = mountPage()
    await flushPromises()

    await page
      .findAll('button')
      .find((b) => b.text().includes('Switch to dns-only'))!
      .trigger('click')
    const input = page.get('input[placeholder="dns-only"]')
    await input.setValue('dns-only')
    await submitDialogForm(input)

    expect(mocks.switchEdgeMode).toHaveBeenCalledWith('dns-only')
    expect(page.get('[role="alert"].settings-switch-error').text()).toContain('dns rewrite failed')
    expect((page.get('input[placeholder="dns-only"]').element as HTMLInputElement).value).toBe(
      'dns-only'
    )
  })

  it('renders no link for an upgrade advisory whose URL is not https', async () => {
    mocks.status.mockResolvedValue({
      ...statusWithSwitches(),
      advisories: [
        {
          id: 'adv-1',
          title: 'Unsafe upgrade advisory',
          summary: 'Read the notes',
          severity: 'high',
          announce: 'banner',
          affects: '*',
          digests: [],
          fixedIn: '1.1.0',
          remediation: null,
          url: 'javascript:alert(1)',
          publishedAt: null,
          matchedBy: 'version',
          dismissed: false,
        },
      ],
    })
    const page = mountPage()
    await flushPromises()

    const section = page.get('[data-upgrade-advisories]')
    expect(section.text()).toContain('Unsafe upgrade advisory')
    expect(section.find('a').exists()).toBe(false)
    expect(section.html()).not.toContain('javascript:')
    page.unmount()
  })

  it('shows a scale-to-zero failure inside the switch dialog', async () => {
    mocks.switchScaleZero.mockRejectedValue(new Error('host policy write failed'))
    const page = mountPage()
    await flushPromises()

    await page
      .findAll('button')
      .find((b) => b.text().includes('Disable'))!
      .trigger('click')
    const input = page.get('input[placeholder="disable"]')
    await input.setValue('disable')
    await submitDialogForm(input)

    expect(mocks.switchScaleZero).toHaveBeenCalledWith(false)
    expect(page.get('[role="alert"].settings-switch-error').text()).toContain(
      'host policy write failed'
    )
    expect((page.get('input[placeholder="disable"]').element as HTMLInputElement).value).toBe(
      'disable'
    )
  })
})
