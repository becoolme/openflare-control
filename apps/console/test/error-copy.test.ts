import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch, watchEffect } from 'vue'
import CronTriggers from '~/components/CronTriggers.vue'
import MemberWorker from '~/components/MemberWorker.vue'
import WorkerContainerClass from '~/components/WorkerContainerClass.vue'
import WorkerQueueConsumers from '~/components/WorkerQueueConsumers.vue'
import WorkerHostnames from '~/components/WorkerHostnames.vue'
import HostsPage from '~/pages/hosts.vue'
import KvPage from '~/pages/kv/index.vue'
import AppDetailPage from '~/pages/apps/[name].vue'
import WorkerDomainsPage from '~/pages/workers/[name]/domains.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiButtonReal from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiIconButton from '~/components/ui/IconButton.vue'
import UiSelectReal from '~/components/ui/Select.vue'
import UiErrorState from '~/components/ui/ErrorState.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'

enableAutoUnmount(afterEach)
afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const ButtonStub = { template: '<button v-bind="$attrs"><slot /></button>' }
const BannerStub = { template: '<div v-bind="$attrs"><slot /></div>' }
const IconStub = { template: '<i />' }

function stubVueGlobals() {
  for (const [name, value] of Object.entries({
    computed,
    ref,
    reactive,
    watch,
    watchEffect,
    onMounted,
    onBeforeUnmount,
    useId: () => 'test-id',
    definePageMeta: () => undefined,
  }))
    vi.stubGlobal(name, value)
}

describe('error-copy: CronTriggers schedule ID validation', () => {
  beforeEach(() => {
    stubVueGlobals()
    vi.stubGlobal('consoleApi', vi.fn())
  })
  it('states the allowed format and associates the message with the input', async () => {
    const wrapper = mount(CronTriggers, {
      props: { triggers: [], disabled: false },
      global: { components: { UiButton: ButtonStub } },
    })
    const [idInput, expressionInput] = wrapper.findAll('input')
    await idInput!.setValue('bad id!')
    await expressionInput!.setValue('*/5 * * * *')
    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Add trigger')!
      .trigger('click')

    expect(wrapper.text()).toContain('letters, digits, . _ : - only, up to 128 characters')
    expect(idInput!.attributes('aria-invalid')).toBe('true')
    const describedBy = idInput!.attributes('aria-describedby')
    expect(describedBy).toBeTruthy()
    expect(wrapper.get(`#${describedBy}`).text()).toContain('up to 128 characters')
  })
})

describe('error-copy: MemberWorker failures', () => {
  beforeEach(() => {
    stubVueGlobals()
  })
  it('maps an activity failure to a next step and keeps the raw detail expandable', async () => {
    vi.stubGlobal('useLazyAsyncData', () => ({
      data: ref(null),
      error: ref(new Error('engine exploded: stack trace here')),
      refresh: vi.fn(),
      pending: ref(false),
    }))
    vi.stubGlobal('consoleApi', vi.fn())
    vi.stubGlobal('apiDeploySource', vi.fn())
    const wrapper = mount(MemberWorker, {
      props: { cell: 'cell-1', team: 'team-1', name: 'shop', role: 'viewer' },
      global: {
        components: { UiBanner: BannerStub, UiButton: ButtonStub, UiIcon: IconStub },
      },
    })
    expect(wrapper.text()).toContain('Could not load activity — try Refresh')
    const details = wrapper.get('details')
    expect(details.text()).toContain('Details')
    expect(details.text()).toContain('engine exploded: stack trace here')
  })

  it('says edits are kept when publishing fails and keeps the editor open', async () => {
    vi.stubGlobal('useLazyAsyncData', () => ({
      data: ref({
        metrics: { requests: 0, errors: 0, windowMs: 60_000 },
        logs: [],
      }),
      error: ref(null),
      refresh: vi.fn(),
      pending: ref(false),
    }))
    vi.stubGlobal(
      'consoleApi',
      vi.fn(async () => ({ activeVersionId: null }))
    )
    vi.stubGlobal(
      'apiDeploySource',
      vi.fn(async () => {
        throw new Error('bundle exceeds size limit')
      })
    )
    const wrapper = mount(MemberWorker, {
      props: { cell: 'cell-1', team: 'team-1', name: 'shop', role: 'deployer' },
      global: {
        components: { UiBanner: BannerStub, UiButton: ButtonStub, UiIcon: IconStub },
      },
    })
    await wrapper
      .findAll('button')
      .find((b) => b.text().includes('Open source editor'))!
      .trigger('click')
    await flushPromises()
    expect(wrapper.find('textarea').exists()).toBe(true)

    await wrapper
      .findAll('button')
      .find((b) => b.text().includes('Publish source'))!
      .trigger('click')
    await wrapper
      .findAll('button')
      .find((b) => b.text().includes('Confirm publish'))!
      .trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('Publish failed — your edits are kept')
    expect(wrapper.text()).toContain('bundle exceeds size limit')
    // Edits kept: the editor is still mounted with its source.
    expect(wrapper.find('textarea').exists()).toBe(true)
  })
})

describe('error-copy: WorkerContainerClass load failure', () => {
  beforeEach(() => {
    stubVueGlobals()
  })
  it('shows an actionable message with a retry wired to refresh', async () => {
    const refresh = vi.fn(async () => undefined)
    vi.stubGlobal('useLazyAsyncData', () => ({
      data: ref(null),
      pending: ref(false),
      error: ref(new Error('plane returned 500')),
      refresh,
    }))
    vi.stubGlobal('consoleApi', vi.fn())
    const wrapper = mount(WorkerContainerClass, {
      props: { cell: 'cell-1', className: 'Cache', workerId: 'team-1:shop' },
      global: { components: { UiButton: ButtonStub } },
    })
    expect(wrapper.text()).toContain('Could not load this container class — try again.')
    expect(wrapper.text()).toContain('plane returned 500')
    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Retry')!
      .trigger('click')
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})

describe('error-copy: WorkerQueueConsumers load failure', () => {
  beforeEach(() => {
    stubVueGlobals()
  })
  it('prefixes the failure and retries the queue fetch from the error', async () => {
    const consoleApi = vi
      .fn()
      .mockRejectedValueOnce(new Error('queues endpoint down'))
      .mockResolvedValueOnce({ queues: [{ queue_id: 'q1', name: 'jobs' }] })
    vi.stubGlobal('consoleApi', consoleApi)
    const wrapper = mount(WorkerQueueConsumers, {
      props: { cell: 'cell-1', team: 'team-1', consumers: [], disabled: false },
      global: { components: { UiButton: ButtonStub, UiSelect: UiSelectReal } },
    })
    const details = wrapper.get('details')
    ;(details.element as HTMLDetailsElement).open = true
    await flushPromises()

    expect(wrapper.text()).toContain('Could not load queues: queues endpoint down')
    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Retry')!
      .trigger('click')
    await flushPromises()

    expect(consoleApi).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).not.toContain('Could not load queues:')
    expect(wrapper.findAll('option').map((o) => o.text())).toContain('jobs')
  })
})

describe('error-copy: hosts page metrics failure', () => {
  beforeEach(() => {
    stubVueGlobals()
    vi.stubGlobal('useConsoleAuth', () => ({
      principal: ref(null),
      legacyBasicAuth: ref(false),
    }))
  })
  it('keeps stale charts labelled as last-known behind a retry banner', async () => {
    const hostMetrics = vi
      .fn()
      .mockResolvedValueOnce({ nodes: ['node-a', 'node-b'], series: [] })
      .mockRejectedValueOnce(new Error('metrics endpoint 500'))
      .mockResolvedValueOnce({ nodes: ['node-a', 'node-b'], series: [] })
    vi.stubGlobal('hostMetrics', hostMetrics)
    const wrapper = mount(HostsPage, {
      global: {
        components: {
          UiButton: ButtonStub,
          UiSelect: UiSelectReal,
          UiErrorState,
          UiErrorInline,
          MetricChart: {
            props: ['title'],
            template: '<div class="metric-chart">{{ title }}</div>',
          },
          MetricRangePicker: { template: '<div />' },
          UiSkeletonPage: { template: '<div>loading</div>' },
        },
      },
    })
    await flushPromises()
    expect(wrapper.findAll('.metric-chart')).toHaveLength(3)

    await wrapper.get('select[aria-label="Host"]').setValue('node-b')
    await flushPromises()

    expect(wrapper.text()).toContain('Could not refresh host metrics')
    expect(wrapper.text()).toContain('metrics endpoint 500')
    expect(wrapper.get('[data-last-known]').text()).toContain('last known')
    // Previously loaded charts stay mounted.
    expect(wrapper.findAll('.metric-chart')).toHaveLength(3)

    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Retry')!
      .trigger('click')
    await flushPromises()
    expect(hostMetrics).toHaveBeenCalledTimes(3)
    expect(wrapper.text()).not.toContain('Could not refresh host metrics')
  })

  it('shows the host-metrics setup message to members and the variable to admins', async () => {
    const hostMetrics = vi.fn().mockResolvedValue({ nodes: [], series: [] })
    vi.stubGlobal('hostMetrics', hostMetrics)
    const member = mount(HostsPage, {
      global: {
        components: {
          UiButton: ButtonStub,
          UiSelect: UiSelectReal,
          MetricChart: { template: '<div />' },
          MetricRangePicker: { template: '<div />' },
          UiSkeletonPage: { template: '<div>loading</div>' },
        },
      },
    })
    await flushPromises()
    const notice = member.get('[data-hosts-empty] [data-operator-setup]')
    expect(notice.text()).toContain(
      'This feature is not enabled on this installation. Ask your administrator.'
    )
    expect(notice.text()).not.toContain('PLANE_HOST_METRICS=on')
    expect(notice.get('[data-operator-docs-link]').attributes('href')).toBe(
      'https://docs.openflare.app/guides/console-setup/#host-metrics'
    )

    vi.stubGlobal('useConsoleAuth', () => ({
      principal: ref({ kind: 'admin', login: 'admin' }),
      legacyBasicAuth: ref(false),
    }))
    const admin = mount(HostsPage, {
      global: {
        components: {
          UiButton: ButtonStub,
          UiSelect: UiSelectReal,
          MetricChart: { template: '<div />' },
          MetricRangePicker: { template: '<div />' },
          UiSkeletonPage: { template: '<div>loading</div>' },
        },
      },
    })
    await flushPromises()
    expect(admin.get('[data-hosts-empty] [data-operator-admin-details]').text()).toContain(
      'PLANE_HOST_METRICS=on'
    )
  })
})

describe('error-copy: KV create failure', () => {
  beforeEach(() => {
    stubVueGlobals()
    const actionPending = ref(false)
    const actionError = ref<string | null>(null)
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('useTeamSelection', () => ({
      activeTeam: ref('team-1'),
      teams: ref([]),
      refresh: vi.fn(async () => undefined),
    }))
    vi.stubGlobal('useLazyAsyncData', () => ({
      data: ref({ namespaces: [] }),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(async () => undefined),
    }))
    vi.stubGlobal('useAction', () => ({
      pending: actionPending,
      error: actionError,
      run: async (fn: () => Promise<unknown>) => {
        actionError.value = null
        try {
          return await fn()
        } catch (e) {
          actionError.value = e instanceof Error ? e.message : String(e)
          return undefined
        }
      },
    }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    vi.stubGlobal('consoleApi', vi.fn())
    vi.stubGlobal(
      'apiCreateKv',
      vi.fn(async () => {
        throw new Error('A namespace with this title already exists in this team')
      })
    )
  })
  it('echoes the real server reason in the create dialog', async () => {
    const wrapper = mount(KvPage, {
      global: {
        components: { UiButton: ButtonStub, UiErrorState, UiErrorInline },
        stubs: { teleport: true },
      },
    })
    await wrapper
      .findAll('button')
      .find((b) => b.text().includes('Create namespace'))!
      .trigger('click')
    await wrapper.get('form.dlg-body input').setValue('cache')
    await wrapper.get('form.dlg-body').trigger('submit')
    await flushPromises()

    expect(wrapper.text()).toContain('A namespace with this title already exists in this team')
    expect(wrapper.text()).not.toContain('Create failed — the title may already exist')
  })
})

describe('error-copy: app detail load failure', () => {
  beforeEach(() => {
    stubVueGlobals()
  })
  it('offers a retry that refreshes the app', async () => {
    const refresh = vi.fn(async () => undefined)
    vi.stubGlobal('useStandaloneContainer', () => ({
      detail: ref(null),
      pending: ref(false),
      error: ref('cell gateway timeout'),
      notFound: ref(false),
      unsupported: ref(false),
      refresh,
    }))
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('useCopy', () => ({ copy: vi.fn() }))
    vi.stubGlobal('useRoute', () => ({
      params: { name: 'pg' },
      query: {},
      name: 'apps-name',
      path: '/apps/pg',
    }))
    const wrapper = mount(AppDetailPage, {
      global: { components: { UiButton: ButtonStub, UiErrorState, UiErrorInline } },
    })
    expect(wrapper.text()).toContain('Could not load this app.')
    expect(wrapper.text()).toContain('cell gateway timeout')
    refresh.mockClear() // the immediate watch already refreshed once on mount
    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Retry')!
      .trigger('click')
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})

describe('error-copy: worker domains per-host errors', () => {
  beforeEach(() => {
    vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
  })
  beforeEach(() => {
    stubVueGlobals()
  })
  it('attributes a verify failure to its hostname row only', async () => {
    const actionPending = ref(false)
    const actionError = ref<string | null>(null)
    const detail = ref({
      worker: { teamId: 'team-1', name: 'shop' },
      hostnames: [
        { hostname: 'demo.example.com', status: 'VERIFIED', kind: 'MANAGED' },
        {
          hostname: 'api.example.com',
          status: 'PENDING',
          kind: 'CUSTOM',
          verificationToken: 'tok-123',
          verificationExpiresAt: null,
          verifiedAt: null,
        },
      ],
      defaultHostname: 'demo.example.com',
    })
    vi.stubGlobal('useWorkerDetail', () => ({
      detail,
      pending: ref(false),
      refresh: vi.fn(async () => undefined),
    }))
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('useCopy', () => ({ copy: vi.fn(async () => undefined) }))
    vi.stubGlobal('useRoute', () => ({ params: { name: 'shop' }, query: {} }))
    vi.stubGlobal('useAction', () => ({
      pending: actionPending,
      error: actionError,
      run: async (fn: () => Promise<unknown>) => {
        actionError.value = null
        try {
          return await fn()
        } catch (e) {
          actionError.value = e instanceof Error ? e.message : String(e)
          return undefined
        }
      },
    }))
    vi.stubGlobal(
      'consoleApi',
      vi.fn(async (path: string) => {
        if (path.includes('/domain-connect')) throw new Error('no offer')
        if (path.includes('/verify'))
          throw new Error('TXT record _openflare.api.example.com not found')
        return {}
      })
    )
    const wrapper = mount(WorkerDomainsPage, {
      props: { draft: '' },
      global: {
        components: {
          WorkerHostnames,
          UiBadge,
          UiButton: UiButtonReal,
          UiIcon,
          UiIconButton,
          ConfigPublication: { template: '<div />' },
        },
      },
    })
    await flushPromises()
    const groups = wrapper.findAll('tbody.tbl-grp')
    const apiGroup = groups.find((g) => g.text().includes('api.example.com'))!
    const demoGroup = groups.find((g) => g.text().includes('demo.example.com'))!

    await apiGroup
      .findAll('button')
      .find((b) => b.text() === 'Verify DNS')!
      .trigger('click')
    await flushPromises()

    expect(apiGroup.text()).toContain('TXT record _openflare.api.example.com not found')
    expect(wrapper.get('[data-host-error="api.example.com"]').text()).toContain(
      'TXT record _openflare.api.example.com not found'
    )
    expect(demoGroup.text()).not.toContain('TXT record _openflare.api.example.com not found')
  })
})
