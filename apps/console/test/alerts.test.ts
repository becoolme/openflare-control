import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import {
  computed,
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
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiErrorState from '~/components/ui/ErrorState.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'
import { useAction } from '~/composables/useAction'

/** The control a visible field caption names, through UiField's `<label for>`. */
function field(w: VueWrapper, caption: string) {
  const id = w
    .findAll('label')
    .find((l) => l.text() === caption)
    ?.attributes('for')
  return w.get(`[id="${id}"]`)
}

const api = vi.fn()
const metricAlerts = vi.fn()
const alertRuleLabelMock = vi.fn()
const alertValueMock = vi.fn()
const sinceLabelMock = vi.fn()
const teams = ref<{ teamId: string; name: string }[]>([{ teamId: 'team-1', name: 'Team One' }])
const teamsPending = ref(false)
const teamsError = ref<string | null>(null)
const refreshTeams = vi.fn()

beforeEach(() => {
  api.mockReset()
  metricAlerts.mockReset()
  alertRuleLabelMock.mockReset()
  alertRuleLabelMock.mockImplementation((a: { rule: string }, name?: string) => name ?? a.rule)
  alertValueMock.mockReset()
  alertValueMock.mockReturnValue('')
  sinceLabelMock.mockReset()
  sinceLabelMock.mockReturnValue('1m ago')
  teams.value = [{ teamId: 'team-1', name: 'Team One' }]
  teamsPending.value = false
  teamsError.value = null
  refreshTeams.mockReset()
  refreshTeams.mockResolvedValue(undefined)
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
    consoleApi: api,
    metricAlerts,
    useTeamSelection: () => ({
      teams,
      pending: teamsPending,
      error: teamsError,
      refresh: refreshTeams,
    }),
    alertRuleLabel: alertRuleLabelMock,
    alertValue: alertValueMock,
    sinceLabel: sinceLabelMock,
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

interface RuleFixture {
  ruleId: string
  teamId: string | null
  name: string
  bucket: string
  metric: string
  denominatorMetric: string | null
  match: Record<string, string>
  groupBy: string[]
  comparison: string
  threshold: number
  forMs: number
  rate: boolean
  enabled: boolean
  createdAt: string
}

const ruleFixture = (over: Partial<RuleFixture> = {}): RuleFixture => ({
  ruleId: 'rule1',
  teamId: 'team-1',
  name: 'Memory high',
  bucket: 'container',
  metric: 'memory_bytes',
  denominatorMetric: 'memory_max_bytes',
  match: { instance: 'a=b', team_id: 'team-1' },
  groupBy: ['container_id', 'instance'],
  comparison: 'gt',
  threshold: 0.9,
  // 1.5 minutes: not a whole number of minutes, as an API-created rule can be.
  forMs: 90_000,
  rate: false,
  enabled: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  ...over,
})

function mountPage(current: RuleFixture, alerts: unknown[] = []) {
  api.mockImplementation(
    async (path: string, opts?: { method?: string; body?: Record<string, unknown> }) => {
      if (path === '/api/v1/metrics/alert-rules' && opts?.method === 'PATCH')
        return { rule: current }
      if (path === '/api/v1/metrics/alert-rules' && opts?.method === 'POST') {
        Object.assign(current, opts.body)
        return { rule: current }
      }
      if (path.startsWith('/api/v1/metrics/alert-rules/') && opts?.method === 'PATCH') {
        Object.assign(current, opts.body)
        return { rule: current }
      }
      if (path.startsWith('/api/v1/metrics/alert-rules/') && opts?.method === 'DELETE') return {}
      if (path === '/api/v1/metrics/alert-rules') return { rules: [current] }
      throw new Error(`unexpected api call ${path} ${opts?.method ?? 'GET'}`)
    }
  )
  metricAlerts.mockResolvedValue({ alerts })
  return mount(AlertsPage, {
    global: {
      components: { UiBadge, UiButton, UiIcon, UiErrorState, UiErrorInline },
      config: {
        globalProperties: {
          alertValue: alertValueMock,
          sinceLabel: sinceLabelMock,
        },
      },
      stubs: { teleport: true },
    },
  })
}

async function openEdit(w: ReturnType<typeof mount>) {
  const row = w.get('[data-rule-row]')
  await row
    .findAll('button')
    .find((b) => b.text() === 'Edit')!
    .trigger('click')
  await flushPromises()
}

describe('alerts page edit', () => {
  it('passes the page translator to alert presentation helpers', async () => {
    const alert = {
      rule: 'user:rule1',
      subject: 'container-a',
      teamId: 'team-1',
      state: 'firing' as const,
      startedAt: 1_800_000_000_000,
      detail: {},
    }
    mountPage(ruleFixture(), [alert])
    await flushPromises()
    expect(alertRuleLabelMock).toHaveBeenCalledWith(alert, 'Memory high', expect.any(Function))
    expect(alertValueMock).toHaveBeenCalledWith(alert, expect.any(Function))
    expect(sinceLabelMock).toHaveBeenCalledWith(
      alert.startedAt,
      expect.any(Number),
      expect.any(Function)
    )
  })

  it('surfaces a team-scope fetch failure with retry', async () => {
    teamsError.value = 'teams endpoint down'
    const w = mountPage(ruleFixture())
    await flushPromises()
    const failure = w.get('[data-test="alert-team-scope-error"]')
    expect(failure.text()).toContain('teams endpoint down')
    await failure.find('button').trigger('click')
    expect(refreshTeams).toHaveBeenCalled()
  })

  it('populates the form from the rule, locks identity fields, and patches only the changed threshold', async () => {
    const rule = ruleFixture()
    const w = mountPage(rule)
    await flushPromises()
    expect(w.get('[data-rule-row]').text()).toContain('Memory high')

    await openEdit(w)
    expect(w.text()).toContain('Edit alert rule')
    expect(w.text()).toContain('Scope, bucket, metric and denominator are fixed')
    expect((w.get('input[aria-label="Rule name"]').element as HTMLInputElement).value).toBe(
      'Memory high'
    )
    expect((field(w, 'Threshold').element as HTMLInputElement).value).toBe('0.9')
    expect((w.get('input[aria-label="Duration minutes"]').element as HTMLInputElement).value).toBe(
      '1.5'
    )
    expect((w.get('input[aria-label="Match"]').element as HTMLInputElement).value).toContain(
      'instance=a=b'
    )
    expect(field(w, 'Metric').attributes('disabled')).toBeDefined()
    expect(w.get('input[aria-label="Denominator metric"]').attributes('disabled')).toBeDefined()
    expect(field(w, 'Scope').attributes('disabled')).toBeDefined()
    expect(field(w, 'Bucket').attributes('disabled')).toBeDefined()

    await field(w, 'Threshold').setValue(0.75)
    await w.get('form').trigger('submit')
    await flushPromises()

    const patch = api.mock.calls.find((c) => c[1]?.method === 'PATCH')!
    expect(patch[0]).toBe('/api/v1/metrics/alert-rules/rule1')
    // Exactly the threshold: the untouched match (value contains '='), the
    // fractional duration and the identity fields are not re-sent.
    expect(patch[1].body).toEqual({ threshold: 0.75 })
    expect(rule.threshold).toBe(0.75)
    expect(rule.forMs).toBe(90_000)
    expect(w.find('form').exists()).toBe(false)
    expect(w.get('[data-rule-row]').text()).toContain('0.75')
  })

  it('does not rewrite an untouched stored name that has surrounding whitespace', async () => {
    const rule = ruleFixture({ name: ' Memory high ' })
    const w = mountPage(rule)
    await flushPromises()
    await openEdit(w)
    await field(w, 'Threshold').setValue(0.8)
    await w.get('form').trigger('submit')
    await flushPromises()
    const patch = api.mock.calls.find((c) => c[1]?.method === 'PATCH')!
    expect(patch[1].body).toEqual({ threshold: 0.8 })
    expect(rule.name).toBe(' Memory high ')
  })

  it('does not re-parse an untouched match whose values contain "," or edge whitespace', async () => {
    // The API accepts these values; the "k=v, k2=v2" text rendering cannot
    // round-trip them, so an unrelated edit must leave the stored match alone.
    const stored = { service: 'a,b', zone: ' eu ' }
    const rule = ruleFixture({ match: { ...stored } })
    const w = mountPage(rule)
    await flushPromises()
    await openEdit(w)
    await field(w, 'Threshold').setValue(0.7)
    await w.get('form').trigger('submit')
    await flushPromises()
    const patch = api.mock.calls.find((c) => c[1]?.method === 'PATCH')!
    expect(patch[1].body).toEqual({ threshold: 0.7 })
    expect(rule.match).toEqual(stored)
  })

  it('shows stored scope and bucket values that fall outside the create-mode lists', async () => {
    const rule = ruleFixture({ teamId: 'gone-team', bucket: 'host' })
    const w = mountPage(rule)
    await flushPromises()
    await openEdit(w)
    expect((field(w, 'Scope').element as HTMLSelectElement).value).toBe('gone-team')
    expect((field(w, 'Bucket').element as HTMLSelectElement).value).toBe('host')
    await field(w, 'Threshold').setValue(0.7)
    await w.get('form').trigger('submit')
    await flushPromises()
    const patch = api.mock.calls.find((c) => c[1]?.method === 'PATCH')!
    // The locked identity fields are displayed but never sent.
    expect(patch[1].body).toEqual({ threshold: 0.7 })
    expect(rule.bucket).toBe('host')
    expect(rule.teamId).toBe('gone-team')
  })

  it('refuses to save with no changes and makes no PATCH call', async () => {
    const w = mountPage(ruleFixture())
    await flushPromises()
    await openEdit(w)
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.text()).toContain('No changes to save.')
    expect(api.mock.calls.some((c) => c[1]?.method === 'PATCH')).toBe(false)
    expect(w.find('form').exists()).toBe(true)
  })

  it('patches renamed and re-matched fields together, preserving a match value containing "="', async () => {
    const rule = ruleFixture()
    const w = mountPage(rule)
    await flushPromises()
    await openEdit(w)
    await w.get('input[aria-label="Rule name"]').setValue('Memory very high')
    await w.get('input[aria-label="Match"]').setValue('instance=x=y, team_id=team-1')
    await w.get('form').trigger('submit')
    await flushPromises()
    const patch = api.mock.calls.find((c) => c[1]?.method === 'PATCH')!
    expect(patch[1].body).toEqual({
      name: 'Memory very high',
      match: { instance: 'x=y', team_id: 'team-1' },
    })
  })

  it('deletes a rule only from an alert dialog naming the open-alert consequence', async () => {
    const rule = ruleFixture()
    const w = mountPage(rule)
    await flushPromises()
    const deletes = () =>
      api.mock.calls.filter(
        ([path, opts]) => path === '/api/v1/metrics/alert-rules/rule1' && opts?.method === 'DELETE'
      )
    const dialogButton = (text: string) =>
      w
        .get('[role="alertdialog"]')
        .findAll('button')
        .find((button) => button.text() === text)!
    await w.get('button[aria-label="Delete Memory high"]').trigger('click')
    await flushPromises()
    expect(deletes()).toHaveLength(0)
    expect(w.get('[role="alertdialog"]').text()).toContain("Delete alert rule 'Memory high'?")
    expect(w.get('[role="alertdialog"]').text()).toContain(
      'Its open alerts resolve on the next round. This cannot be undone.'
    )
    await dialogButton('Cancel').trigger('click')
    await flushPromises()
    expect(w.find('[role="alertdialog"]').exists()).toBe(false)
    expect(deletes()).toHaveLength(0)

    await w.get('button[aria-label="Delete Memory high"]').trigger('click')
    await flushPromises()
    await dialogButton('Delete rule').trigger('click')
    await flushPromises()
    expect(deletes()).toHaveLength(1)
    expect(w.find('[role="alertdialog"]').exists()).toBe(false)
  })

  it('cancel discards edits and the next edit starts from the stored rule', async () => {
    const w = mountPage(ruleFixture())
    await flushPromises()
    await openEdit(w)
    await field(w, 'Threshold').setValue(0.5)
    await w
      .findAll('button')
      .find((b) => b.text() === 'Cancel')!
      .trigger('click')
    await flushPromises()
    expect(api.mock.calls.some((c) => c[1]?.method === 'PATCH')).toBe(false)

    await openEdit(w)
    expect((field(w, 'Threshold').element as HTMLInputElement).value).toBe('0.9')
    expect(w.text()).toContain('Edit alert rule')
  })

  it('scrolls the form into view and focuses its first field on edit', async () => {
    const proto = Element.prototype as unknown as Record<string, unknown>
    const originalScroll = proto.scrollIntoView
    const scrollSpy = vi.fn()
    proto.scrollIntoView = scrollSpy
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus')
    try {
      const w = mountPage(ruleFixture())
      await flushPromises()
      await openEdit(w)
      expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' })
      expect(focusSpy).toHaveBeenCalled()
    } finally {
      proto.scrollIntoView = originalScroll
      focusSpy.mockRestore()
    }
  })

  it('disables submit and cancel and shows a busy label while a save is in flight', async () => {
    const rule = ruleFixture()
    const w = mountPage(rule)
    await flushPromises()
    await openEdit(w)
    await field(w, 'Threshold').setValue(0.75)

    let resolvePatch!: () => void
    api.mockImplementation(
      async (path: string, opts?: { method?: string; body?: Record<string, unknown> }) => {
        if (path.startsWith('/api/v1/metrics/alert-rules/') && opts?.method === 'PATCH')
          return new Promise((resolve) => {
            resolvePatch = () => {
              Object.assign(rule, opts.body)
              resolve({ rule })
            }
          })
        if (path === '/api/v1/metrics/alert-rules') return { rules: [rule] }
        throw new Error(`unexpected api call ${path}`)
      }
    )

    const submitting = w.get('form').trigger('submit')
    await nextTick()
    await flushPromises()
    const saveButton = w.findAll('button').find((b) => b.text().includes('Saving'))!
    expect(saveButton).toBeDefined()
    expect(saveButton.attributes('disabled')).toBeDefined()
    const cancelButton = w.findAll('button').find((b) => b.text() === 'Cancel')!
    expect(cancelButton.attributes('disabled')).toBeDefined()

    // A second submit while pending (double-Enter) is a no-op: still one PATCH.
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(
      api.mock.calls.filter(
        ([path, opts]) =>
          String(path).startsWith('/api/v1/metrics/alert-rules/') && opts?.method === 'PATCH'
      )
    ).toHaveLength(1)

    resolvePatch()
    await submitting
    await flushPromises()
    expect(w.find('form').exists()).toBe(false)
    expect(rule.threshold).toBe(0.75)
  })

  it('does not relabel submit as saving while a row toggle is in flight', async () => {
    const rule = ruleFixture()
    const w = mountPage(rule)
    await flushPromises()
    await openEdit(w)

    let resolvePatch!: () => void
    api.mockImplementation(
      async (path: string, opts?: { method?: string; body?: Record<string, unknown> }) => {
        if (path.startsWith('/api/v1/metrics/alert-rules/') && opts?.method === 'PATCH')
          return new Promise((resolve) => {
            resolvePatch = () => {
              Object.assign(rule, opts.body)
              resolve({ rule })
            }
          })
        if (path === '/api/v1/metrics/alert-rules') return { rules: [rule] }
        throw new Error(`unexpected api call ${path}`)
      }
    )

    const toggling = w
      .findAll('button')
      .find((b) => b.text() === 'Disable')!
      .trigger('click')
    await nextTick()
    await flushPromises()
    const saveButton = w.findAll('button').find((b) => b.text() === 'Save changes')!
    expect(saveButton.attributes('disabled')).toBeDefined()
    expect(saveButton.find('.btn-spin').exists()).toBe(false)

    resolvePatch()
    await toggling
    await flushPromises()
    expect(rule.enabled).toBe(false)
  })

  it('still creates a rule through the same form', async () => {
    const rule = ruleFixture()
    const w = mountPage(rule)
    await flushPromises()
    await w
      .findAll('button')
      .find((b) => b.text().includes('New rule'))!
      .trigger('click')
    await flushPromises()
    expect(w.text()).toContain('New alert rule')
    await w.get('input[aria-label="Rule name"]').setValue('Disk high')
    await w.get('form').trigger('submit')
    await flushPromises()
    const post = api.mock.calls.find((c) => c[1]?.method === 'POST')!
    expect(post[0]).toBe('/api/v1/metrics/alert-rules')
    expect(post[1].body).toMatchObject({
      name: 'Disk high',
      teamId: 'team-1',
      metric: 'memory_bytes',
      threshold: 0.9,
      forMs: 600_000,
    })
  })

  it('defaults a new rule to the first team when the team list lands after the form opened', async () => {
    teams.value = []
    const w = mountPage(ruleFixture())
    await flushPromises()
    await w
      .findAll('button')
      .find((b) => b.text().includes('New rule'))!
      .trigger('click')
    await flushPromises()
    const scope = field(w, 'Scope').element as HTMLSelectElement
    expect(scope.value).toBe('')
    teams.value = [{ teamId: 'team-1', name: 'Team One' }]
    await flushPromises()
    expect(scope.value).toBe('team-1')
  })

  it('keeps an explicit Platform-wide pick when the team list lands later', async () => {
    teams.value = []
    const w = mountPage(ruleFixture())
    await flushPromises()
    await w
      .findAll('button')
      .find((b) => b.text().includes('New rule'))!
      .trigger('click')
    await flushPromises()
    await field(w, 'Scope').setValue('')
    teams.value = [{ teamId: 'team-1', name: 'Team One' }]
    await flushPromises()
    expect((field(w, 'Scope').element as HTMLSelectElement).value).toBe('')
  })

  it('attaches validation errors to every invalid field and focuses the first one', async () => {
    const focused: HTMLInputElement[] = []
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus').mockImplementation(function (
      this: HTMLInputElement
    ) {
      focused.push(this)
    })
    const w = mountPage(ruleFixture())
    await flushPromises()
    await w
      .findAll('button')
      .find((b) => b.text().includes('New rule'))!
      .trigger('click')
    await flushPromises()

    await field(w, 'Metric').setValue('MemoryBytes')
    await w.get('input[aria-label="Denominator metric"]').setValue('Bad-Metric')
    await field(w, 'Threshold').setValue('')
    await w.get('input[aria-label="Duration minutes"]').setValue(0)
    await w.get('input[aria-label="Match"]').setValue('not-a-pair')
    const nameId = w.get('input[aria-label="Rule name"]').attributes('id')
    expect(w.find(`[id="${nameId}-error"]`).exists()).toBe(false)
    await w.get('form').trigger('submit')
    await flushPromises()

    const name = w.get('input[aria-label="Rule name"]')
    const metric = field(w, 'Metric')
    const denominator = w.get('input[aria-label="Denominator metric"]')
    const threshold = field(w, 'Threshold')
    const duration = w.get('input[aria-label="Duration minutes"]')
    const match = w.get('input[aria-label="Match"]')
    expect(name.attributes('aria-invalid')).toBe('true')
    expect(name.attributes('aria-describedby')).toBe(`${name.attributes('id')}-error`)
    expect(w.get(`[id="${name.attributes('id')}-error"]`).text()).toContain('Name is required')
    expect(metric.attributes('aria-invalid')).toBe('true')
    expect(metric.attributes('aria-describedby')).toBe(`${metric.attributes('id')}-error`)
    expect(w.get(`[id="${metric.attributes('id')}-error"]`).text()).toContain('snake_case')
    expect(denominator.attributes('aria-invalid')).toBe('true')
    expect(denominator.attributes('aria-describedby')).toBe(
      `${denominator.attributes('id')}-error ${denominator.attributes('id')}-hint`
    )
    expect(w.get(`[id="${denominator.attributes('id')}-error"]`).text()).toContain('snake_case')
    expect(threshold.attributes('aria-invalid')).toBe('true')
    expect(threshold.attributes('aria-describedby')).toBe(`${threshold.attributes('id')}-error`)
    expect(w.get(`[id="${threshold.attributes('id')}-error"]`).text()).toContain('must be a number')
    expect(duration.attributes('aria-invalid')).toBe('true')
    expect(duration.attributes('aria-describedby')).toBe(
      `${duration.attributes('id')}-error ${duration.attributes('id')}-hint`
    )
    expect(w.get(`[id="${duration.attributes('id')}-error"]`).text()).toContain(
      'between 1 minute and 24 hours'
    )
    expect(match.attributes('aria-invalid')).toBe('true')
    expect(match.attributes('aria-describedby')).toBe(`${match.attributes('id')}-error`)
    expect(w.get(`[id="${match.attributes('id')}-error"]`).text()).toContain('key=value')
    expect(focused[0]).toBe(name.element)
    expect(api.mock.calls.some((c) => c[1]?.method === 'POST')).toBe(false)
    focusSpy.mockRestore()
  })
})
