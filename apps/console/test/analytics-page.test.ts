import { flushPromises, mount } from '@vue/test-utils'
import { computed, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AnalyticsPage from '~/pages/observability/analytics.vue'
import UiButton from '~/components/ui/Button.vue'

describe('analytics engine page', () => {
  const api = vi.fn()
  const capabilityPending = ref(false)
  const capabilityError = ref<string | null>(null)
  const capabilityValue = ref<Record<string, unknown> | null>({ analyticsEngine: true })
  const refreshCapabilities = vi.fn()
  let declared: { dataset: string; workers: string[] }[] = []
  let declaredFailure: Error | null = null
  beforeEach(() => {
    declared = []
    declaredFailure = null
    capabilityPending.value = false
    capabilityError.value = null
    capabilityValue.value = { analyticsEngine: true }
    refreshCapabilities.mockReset()
    vi.useFakeTimers()
    api.mockReset()
    for (const [name, value] of Object.entries({
      computed,
      ref,
      watch,
      // Runs the fetcher once, like Nuxt's lazy client-side fetch.
      useLazyAsyncData: (
        _key: unknown,
        fetcher: () => Promise<unknown>,
        options?: { watch?: unknown }
      ) => {
        const data = ref<unknown>(null)
        const pending = ref(true)
        const error = ref<Error | null>(null)
        const load = () =>
          fetcher()
            .then((v) => {
              data.value = v
              error.value = null
              pending.value = false
            })
            .catch((e: Error) => {
              error.value = e
              pending.value = false
            })
        void load()
        if (options?.watch) watch(options.watch as never, () => void load())
        return { data, pending, error, refresh: load }
      },
      definePageMeta: () => undefined,
      consoleApi: (url: string, init?: unknown) =>
        url.includes('/analytics/datasets')
          ? declaredFailure
            ? Promise.reject(declaredFailure)
            : Promise.resolve({ datasets: declared })
          : api(url, init),
      useCellSelection: () => ({ activeCell: ref('cell-1') }),
      useTeamSelection: () => ({ activeTeam: ref('team-1') }),
      useCellCapabilities: () => ({
        caps: capabilityValue,
        pending: capabilityPending,
        error: capabilityError,
        refresh: refreshCapabilities,
        has: (k: string) => capabilityValue.value?.[k] === true,
      }),
    }))
      vi.stubGlobal(name, value)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const mountPage = () => mount(AnalyticsPage, { global: { components: { UiButton } } })

  async function runQuery(page: ReturnType<typeof mountPage>) {
    await page.find('[data-testid="ae-run"]').trigger('click')
    await flushPromises()
    await vi.advanceTimersByTimeAsync(500)
    await flushPromises()
  }

  it('defaults to a placeholder dataset and shows how to write data', async () => {
    const page = mountPage()
    await flushPromises()
    expect((page.find('input').element as HTMLInputElement).value).toBe('my_dataset')
    const sql = page.get('textarea')
    expect(sql.attributes('aria-label')).toBe('SQL query')
    expect((sql.element as HTMLTextAreaElement).value).toContain('FROM my_dataset')
    expect(page.text()).not.toContain('openflare_logs')
    expect(page.find('[data-testid="ae-write-example"]').text()).toContain('writeDataPoint')
    expect(page.text()).toContain('Run a query to see results.')
    expect(page.find('[data-testid="ae-declared-none"]').exists()).toBe(true)
  })

  it('shows capability loading instead of flashing the disabled state', async () => {
    capabilityPending.value = true
    capabilityValue.value = null
    const page = mountPage()
    await flushPromises()
    expect(page.find('[data-testid="ae-capabilities-loading"]').exists()).toBe(true)
    expect(page.text()).not.toContain('Analytics Engine is not enabled')
    expect(page.find('[data-testid="ae-run"]').exists()).toBe(false)
  })

  it('shows a capability fetch failure with retry and recovers', async () => {
    declared = [{ dataset: 'jobs', workers: ['cron'] }]
    capabilityError.value = 'cells endpoint unavailable'
    capabilityValue.value = null
    refreshCapabilities.mockImplementation(() => {
      capabilityError.value = null
      capabilityValue.value = { analyticsEngine: true }
    })
    const page = mountPage()
    await flushPromises()
    const failure = page.get('[data-testid="ae-capabilities-error"]')
    expect(failure.text()).toContain('Could not load cell capabilities')
    expect(failure.text()).toContain('cells endpoint unavailable')
    expect(page.text()).not.toContain('Analytics Engine is not enabled')
    expect(page.find('[data-testid="ae-run"]').exists()).toBe(false)

    await failure.find('button').trigger('click')
    await flushPromises()
    expect(refreshCapabilities).toHaveBeenCalled()
    expect(page.find('[data-testid="ae-capabilities-error"]').exists()).toBe(false)
    expect(page.find('[data-testid="ae-run"]').exists()).toBe(true)
    expect(page.get('[data-testid="ae-declared"]').text()).toContain('jobs')
    expect(page.find('[data-testid="ae-declared-none"]').exists()).toBe(false)
  })

  it('lists datasets declared by worker bindings and switches the query to one', async () => {
    declared = [
      { dataset: 'jobs', workers: ['cron'] },
      { dataset: 'requests', workers: ['api', 'cron'] },
    ]
    const page = mountPage()
    await flushPromises()
    const input = page.find('input').element as HTMLInputElement
    const textarea = () => (page.find('textarea').element as HTMLTextAreaElement).value
    // The untouched placeholder is replaced by the first declared dataset.
    expect(input.value).toBe('jobs')
    expect(textarea()).toContain('FROM jobs')
    expect(page.findAll('datalist option').map((o) => o.attributes('value'))).toEqual([
      'jobs',
      'requests',
    ])
    const chips = page.findAll('[data-testid="ae-declared"] button')
    expect(chips.map((c) => c.text())).toEqual(['jobs', 'requests'])
    expect(chips[1]!.attributes('title')).toBe('Bound by api, cron')
    await chips[1]!.trigger('click')
    expect(input.value).toBe('requests')
    expect(textarea()).toContain('FROM requests')
    expect(textarea()).not.toContain('jobs')
    expect(page.find('[data-testid="ae-declared-none"]').exists()).toBe(false)
  })

  it('reports a declared-datasets load failure instead of claiming no Worker binds one, and retries', async () => {
    declaredFailure = new Error('datasets endpoint down')
    const page = mountPage()
    await flushPromises()
    const failure = page.find('[data-testid="ae-declared-error"]')
    expect(failure.exists()).toBe(true)
    expect(failure.text()).toContain('Could not load declared datasets')
    expect(failure.text()).toContain('datasets endpoint down')
    expect(page.find('[data-testid="ae-declared-none"]').exists()).toBe(false)
    expect(page.text()).not.toContain('binds an Analytics Engine dataset yet')
    // Retry re-runs the fetch; with the failure cleared the genuine empty
    // state appears instead.
    declaredFailure = null
    await failure.find('button').trigger('click')
    await flushPromises()
    expect(page.find('[data-testid="ae-declared-error"]').exists()).toBe(false)
    expect(page.find('[data-testid="ae-declared-none"]').exists()).toBe(true)
  })

  it('reports a completed query with zero rows instead of the never-run hint', async () => {
    api
      .mockResolvedValueOnce({ opId: 'op-1' })
      .mockResolvedValueOnce({ op: { status: 'DONE', result: { rows: 0, rows_json: '[]' } } })
    const page = mountPage()
    await runQuery(page)
    expect(api).toHaveBeenNthCalledWith(
      1,
      '/api/v1/cells/cell-1/analytics/query',
      expect.objectContaining({ method: 'POST' })
    )
    const empty = page.find('[data-testid="ae-empty-result"]')
    expect(empty.exists()).toBe(true)
    expect(empty.text()).toContain('0 rows')
    expect(empty.text()).toContain('my_dataset')
    expect(page.text()).not.toContain('Run a query to see results.')
  })

  it('stops polling when the running query is cancelled', async () => {
    api.mockResolvedValueOnce({ opId: 'op-1' }).mockResolvedValue({ op: { status: 'PENDING' } })
    const page = mountPage()
    await page.find('[data-testid="ae-run"]').trigger('click')
    await flushPromises()
    await vi.advanceTimersByTimeAsync(500)
    await flushPromises()
    const callsWhileRunning = api.mock.calls.length
    expect(callsWhileRunning).toBeGreaterThan(1)
    expect(page.text()).toContain('Waiting for the cell to finish the query')

    await page.get('[data-testid="ae-cancel"]').trigger('click')
    await flushPromises()
    expect(page.find('[data-testid="ae-cancel"]').exists()).toBe(false)

    await vi.advanceTimersByTimeAsync(5000)
    await flushPromises()
    expect(api.mock.calls.length).toBe(callsWhileRunning)
    expect(page.text()).not.toContain('Timed out waiting')
    expect(page.text()).toContain('Run a query to see results.')
  })

  it('stops polling when the page unmounts mid-query', async () => {
    api.mockResolvedValueOnce({ opId: 'op-1' }).mockResolvedValue({ op: { status: 'PENDING' } })
    const page = mountPage()
    await page.find('[data-testid="ae-run"]').trigger('click')
    await flushPromises()
    await vi.advanceTimersByTimeAsync(500)
    await flushPromises()
    const callsAtUnmount = api.mock.calls.length
    page.unmount()
    await vi.advanceTimersByTimeAsync(5000)
    await flushPromises()
    expect(api.mock.calls.length).toBe(callsAtUnmount)
  })

  it('renders returned rows in a labelled table and marks them stale after query edits', async () => {
    api.mockResolvedValueOnce({ opId: 'op-2' }).mockResolvedValueOnce({
      op: { status: 'DONE', result: { rows: 1, rows_json: '[{"blob1":"/a","double1":3}]' } },
    })
    const page = mountPage()
    await runQuery(page)
    expect(page.find('table').text()).toContain('/a')
    expect(page.find('[data-testid="ae-empty-result"]').exists()).toBe(false)
    const context = page.find('[data-testid="ae-result-context"]')
    expect(context.exists()).toBe(true)
    expect(context.text()).toContain('my_dataset')
    expect(context.text()).toContain('SELECT blob1, double1')
    expect(page.find('[data-testid="ae-results-stale"]').exists()).toBe(false)

    await page.find('textarea').setValue('SELECT * FROM my_dataset LIMIT 1')
    expect(page.find('[data-testid="ae-results-stale"]').exists()).toBe(true)
    expect(page.find('[data-testid="ae-results-stale"]').text()).toContain(
      'dataset or SQL was edited'
    )
    expect(page.find('table').text()).toContain('/a')
  })
})
