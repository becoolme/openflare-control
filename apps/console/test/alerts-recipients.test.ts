import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import {
  computed,
  defineComponent,
  h,
  nextTick,
  onMounted,
  onUnmounted,
  reactive,
  ref,
  shallowRef,
  watch,
  type Ref,
} from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AlertsPage from '~/pages/alerts.vue'
import AlertRecipients from '~/components/AlertRecipients.vue'
import AlertBuiltInRules from '~/components/AlertBuiltInRules.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiErrorState from '~/components/ui/ErrorState.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'
import { useAction } from '~/composables/useAction'
import {
  ALERT_RULE_PRESETS,
  alertRecipients,
  presetsForScope,
  type RecipientChannel,
} from '~/utils/alertRules'

void nextTick

/** The control a visible field caption names, through UiField's `<label for>`. */
function field(w: VueWrapper, caption: string) {
  const id = w
    .findAll('label')
    .find((l) => l.text() === caption)
    ?.attributes('for')
  return w.get(`[id="${id}"]`)
}

enableAutoUnmount(afterEach)

const channel = (over: Partial<RecipientChannel> = {}): RecipientChannel => ({
  id: 'c1',
  name: 'Ops Slack',
  enabled: true,
  events: ['alert.firing'],
  ...over,
})

describe('alertRecipients', () => {
  it('routes a team rule to its team and to platform-wide channels, a platform rule to platform-wide only', () => {
    const lists = {
      global: [channel({ id: 'g', name: 'Platform pager' })],
      teams: {
        t1: [
          channel({ id: 'a', name: 'Team hook' }),
          channel({ id: 'b', name: 'Off', enabled: false }),
          channel({ id: 'c', name: 'Other event', events: ['deploy.failed'] }),
        ],
      },
    }
    expect(alertRecipients('alert.firing', 't1', lists)).toEqual({
      channels: [lists.global[0], lists.teams.t1[0]],
      state: 'known',
    })
    expect(alertRecipients('alert.firing', null, lists).channels.map((c) => c.id)).toEqual(['g'])
  })

  it('only trusts an empty answer once every list it depends on was read', () => {
    expect(alertRecipients('alert.firing', 't1', { global: [], teams: { t1: [] } }).state).toBe(
      'known'
    )
    expect(alertRecipients('alert.firing', 't1', { global: null, teams: { t1: [] } }).state).toBe(
      'partial'
    )
    expect(alertRecipients('alert.firing', 't1', { global: [], teams: {} }).state).toBe('loading')
    // A platform rule does not depend on any team's list.
    expect(alertRecipients('alert.firing', null, { global: [], teams: { t1: null } }).state).toBe(
      'known'
    )
  })

  it('offers team rules only presets over team buckets', () => {
    expect(presetsForScope(false)).toHaveLength(ALERT_RULE_PRESETS.length)
    expect(
      presetsForScope(true)
        .map((p) => p.bucket)
        .sort()
    ).toEqual(['container', 'container', 'tenant'])
  })
})

/* ---------- page ---------- */

const api = vi.fn()
const teams = ref([{ teamId: 'team-1', name: 'Team One' }])
const principal = ref<{ kind: string } | null>({ kind: 'member' })
const LinkStub = defineComponent({
  props: { to: { type: String, required: true } },
  setup:
    (props, { slots }) =>
    () =>
      h('a', { href: props.to }, slots.default?.()),
})

const rule = {
  ruleId: 'rule1',
  teamId: 'team-1',
  name: 'Memory high',
  bucket: 'container',
  metric: 'memory_bytes',
  denominatorMetric: 'memory_max_bytes',
  match: { team_id: 'team-1' },
  groupBy: ['container_id', 'instance'],
  comparison: 'gt',
  threshold: 0.9,
  forMs: 600_000,
  rate: false,
  enabled: true,
  createdAt: '2026-12-01T00:00:00.000Z',
}

interface Routes {
  global?: RecipientChannel[] | 'fail'
  team?: RecipientChannel[] | 'fail'
  rules?: (typeof rule)[]
}

function mountPage(routes: Routes = {}) {
  api.mockImplementation(async (path: string, opts?: { method?: string }) => {
    const answer = (v: RecipientChannel[] | 'fail' | undefined) => {
      if (v === 'fail') throw new Error('forbidden')
      return v ?? []
    }
    if (path === '/api/v1/metrics/alert-rules' && opts?.method === 'POST') return { rule }
    if (path === '/api/v1/metrics/alert-rules') return { rules: routes.rules ?? [rule] }
    if (path === '/api/v1/notifications/channels') return answer(routes.global)
    if (path === '/api/v1/teams/team-1/notifications/channels') return answer(routes.team)
    if (path === '/api/v1/system/settings')
      return {
        groups: [
          {
            id: 'alerts',
            fields: [
              { key: 'diskRatio', value: 0.85 },
              { key: 'diskForMs', value: 600_000 },
              { key: 'diskCriticalRatio', value: 0.95 },
              { key: 'memRatio', value: 0.1 },
              { key: 'memForMs', value: 600_000 },
              { key: 'cellSilentPeriods', value: 3 },
            ],
          },
        ],
      }
    throw new Error(`unexpected api call ${path}`)
  })
  return mount(AlertsPage, {
    global: {
      components: {
        UiBadge,
        UiButton,
        UiIcon,
        UiErrorState,
        UiErrorInline,
        AlertRecipients,
        AlertBuiltInRules,
      },
      stubs: { teleport: true, NuxtLink: LinkStub },
    },
  })
}

beforeEach(() => {
  api.mockReset()
  teams.value = [{ teamId: 'team-1', name: 'Team One' }]
  principal.value = { kind: 'member' }
  for (const [name, value] of Object.entries({
    computed,
    ref,
    shallowRef,
    watch,
    reactive,
    onMounted,
    onUnmounted,
    definePageMeta: () => undefined,
    useAction,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useConsoleAuth: () => ({ principal, legacyBasicAuth: ref(false) }),
    consoleApi: api,
    metricAlerts: vi.fn().mockResolvedValue({ alerts: [] }),
    useTeamSelection: () => ({
      teams,
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn().mockResolvedValue(undefined),
    }),
    alertRuleLabel: (a: { rule: string }, name?: string) => name ?? a.rule,
    alertValue: () => '',
    sinceLabel: () => '1m ago',
    useLazyAsyncData: (key: string, fn: () => Promise<unknown>) => {
      void key
      const data = shallowRef<unknown>(null)
      const error = ref<Error | null>(null)
      const refresh = async () => {
        try {
          data.value = await fn()
        } catch (e) {
          error.value = e as Error
        }
      }
      void refresh()
      return { data: data as Ref<unknown>, pending: ref(false), error, refresh }
    },
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

describe('alerts page: who a rule notifies', () => {
  it('lists the team and platform-wide channels that receive alert.firing', async () => {
    const w = mountPage({
      global: [channel({ id: 'g', name: 'Platform pager' })],
      team: [
        channel({ id: 't', name: 'Team hook' }),
        channel({ id: 'x', name: 'Muted', enabled: false }),
      ],
    })
    await flushPromises()
    const cell = w.get('[data-rule-row] [data-test="alert-recipients"]')
    expect(cell.text()).toContain('Platform pager')
    expect(cell.text()).toContain('Team hook')
    expect(cell.text()).not.toContain('Muted')
  })

  it('warns when nobody is notified and links to the notification channels', async () => {
    const w = mountPage({ global: [], team: [channel({ events: ['deploy.failed'] })] })
    await flushPromises()
    const none = w.get('[data-rule-row] [data-test="alert-recipients-none"]')
    expect(none.text()).toContain('Nobody is notified')
    expect(none.get('a').attributes('href')).toBe('/notifications')
  })

  it('does not claim nobody is notified when the platform-wide list is unreadable', async () => {
    const w = mountPage({ global: 'fail', team: [] })
    await flushPromises()
    expect(w.find('[data-rule-row] [data-test="alert-recipients-none"]').exists()).toBe(false)
    expect(w.get('[data-rule-row] [data-test="alert-recipients-unknown"]').text()).toBe('Unknown')
  })
})

describe('alerts page: presets', () => {
  async function openForm(w: ReturnType<typeof mountPage>) {
    await w
      .findAll('button')
      .find((b) => b.text().includes('New rule'))!
      .trigger('click')
    await flushPromises()
  }

  it('fills the form from a preset and creates that rule', async () => {
    const w = mountPage()
    await flushPromises()
    await openForm(w)
    const presets = w.get('[data-test="alert-presets"]')
    // Team scope: only container and tenant presets.
    expect(presets.find('[data-preset="hostCpu"]').exists()).toBe(false)
    await presets.get('[data-preset="containerCpu"]').trigger('click')
    expect((w.get('input[aria-label="Rule name"]').element as HTMLInputElement).value).toBe(
      'Container CPU busy'
    )
    await w.get('form').trigger('submit')
    await flushPromises()
    const post = api.mock.calls.find((c) => c[1]?.method === 'POST')!
    expect(post[1].body).toMatchObject({
      name: 'Container CPU busy',
      teamId: 'team-1',
      bucket: 'container',
      metric: 'cpu_seconds',
      rate: true,
      groupBy: ['container_id', 'instance'],
    })
    expect(post[1].body).not.toHaveProperty('denominatorMetric')
  })

  it('keeps a typed name, replaces a preset-filled one, and offers platform presets platform-wide', async () => {
    const w = mountPage()
    await flushPromises()
    await openForm(w)
    await field(w, 'Scope').setValue('')
    await w.get('[data-preset="containerMemory"]').trigger('click')
    await w.get('[data-preset="hostCpu"]').trigger('click')
    const name = w.get('input[aria-label="Rule name"]')
    expect((name.element as HTMLInputElement).value).toBe('Host CPU busy')
    await name.setValue('My host rule')
    await w.get('[data-preset="workerErrors"]').trigger('click')
    expect((name.element as HTMLInputElement).value).toBe('My host rule')
    expect((field(w, 'Metric').element as HTMLInputElement).value).toBe('server_errors')
  })
})

describe('alerts page: built-in rules', () => {
  it('lists every built-in rule with its notification target, without thresholds for members', async () => {
    const w = mountPage({
      global: [channel({ name: 'Platform pager', events: ['host.disk_full'] })],
    })
    await flushPromises()
    const section = w.get('[data-test="alert-built-in-rules"]')
    expect(section.findAll('[data-built-in-rule]')).toHaveLength(5)
    expect(section.get('[data-built-in-rule="disk_full"]').text()).toContain('Platform pager')
    expect(
      section.get('[data-built-in-rule="mem_low"] [data-test="alert-recipients-none"]').exists()
    ).toBe(true)
    expect(section.get('[data-built-in-rule="container_mem"]').text()).toContain('This page only')
    expect(section.text()).toContain('platform admins manage')
    expect(api.mock.calls.some((c) => c[0] === '/api/v1/system/settings')).toBe(false)
  })

  it('shows platform admins the effective thresholds with a link to change them', async () => {
    principal.value = { kind: 'admin' }
    const w = mountPage({ global: [] })
    await flushPromises()
    const section = w.get('[data-test="alert-built-in-rules"]')
    expect(section.get('[data-built-in-rule="disk_full"]').text()).toContain('> 85% for 10 min')
    expect(section.get('[data-built-in-rule="disk_critical"]').text()).toContain('> 95%')
    expect(section.get('[data-built-in-rule="mem_low"]').text()).toContain('< 10% for 10 min')
    expect(section.get('[data-built-in-rule="cell_silent"]').text()).toContain('3 missed reports')
    // Not in the settings answer: shown as unknown rather than guessed.
    expect(section.get('[data-built-in-rule="container_mem"]').text()).toContain('—')
    expect(section.get('a[href="/settings?tab=platform"]').text()).toBe('Change thresholds')
  })
})
