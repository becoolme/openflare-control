import { flushPromises, mount } from '@vue/test-utils'
import { computed, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AnalyticsPage from '~/pages/observability/analytics.vue'
import UiButton from '~/components/ui/Button.vue'

describe('analytics engine page', () => {
  const api = vi.fn()
  beforeEach(() => {
    vi.useFakeTimers()
    api.mockReset()
    for (const [name, value] of Object.entries({
      computed,
      ref,
      definePageMeta: () => undefined,
      consoleApi: api,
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
    await page.find('button').trigger('click')
    await flushPromises()
    await vi.advanceTimersByTimeAsync(500)
    await flushPromises()
  }

  it('defaults to a placeholder dataset and shows how to write data', () => {
    const page = mountPage()
    expect((page.find('input').element as HTMLInputElement).value).toBe('my_dataset')
    expect((page.find('textarea').element as HTMLTextAreaElement).value).toContain(
      'FROM my_dataset'
    )
    expect(page.text()).not.toContain('openflare_logs')
    expect(page.find('[data-testid="ae-write-example"]').text()).toContain('writeDataPoint')
    expect(page.text()).toContain('Run a query to see results.')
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
