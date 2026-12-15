import { flushPromises, mount } from '@vue/test-utils'
import { computed, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AnalyticsPage from '~/pages/observability/analytics.vue'
import UiButton from '~/components/ui/Button.vue'

describe('analytics engine page', () => {
  const api = vi.fn()
  let declared: { dataset: string; workers: string[] }[] = []
  beforeEach(() => {
    declared = []
    vi.useFakeTimers()
    api.mockReset()
    for (const [name, value] of Object.entries({
      computed,
      ref,
      watch,
      // Runs the fetcher once, like Nuxt's lazy client-side fetch.
      useLazyAsyncData: (_key: unknown, fetcher: () => Promise<unknown>) => {
        const data = ref<unknown>(null)
        const pending = ref(true)
        void fetcher().then((v) => {
          data.value = v
          pending.value = false
        })
        return { data, pending }
      },
      definePageMeta: () => undefined,
      consoleApi: (url: string, init?: unknown) =>
        url.includes('/analytics/datasets')
          ? Promise.resolve({ datasets: declared })
          : api(url, init),
      useCellSelection: () => ({ activeCell: ref('cell-1') }),
      useTeamSelection: () => ({ activeTeam: ref('team-1') }),
      useCellCapabilities: () => ({ has: (k: string) => k === 'analyticsEngine' }),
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

  it('renders returned rows in a table', async () => {
    api.mockResolvedValueOnce({ opId: 'op-2' }).mockResolvedValueOnce({
      op: { status: 'DONE', result: { rows: 1, rows_json: '[{"blob1":"/a","double1":3}]' } },
    })
    const page = mountPage()
    await runQuery(page)
    expect(page.find('table').text()).toContain('/a')
    expect(page.find('[data-testid="ae-empty-result"]').exists()).toBe(false)
  })
})
