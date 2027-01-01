import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  onScopeDispose,
  ref,
  watch,
  watchEffect,
} from 'vue'
import D1InsertPanel from '~/components/D1InsertPanel.vue'
import D1Insights from '~/components/D1Insights.vue'
import D1TimeTravel from '~/components/D1TimeTravel.vue'
import D1WriterView from '~/components/D1WriterView.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiIconButton from '~/components/ui/IconButton.vue'
import UiKeyValueRow from '~/components/ui/KeyValueRow.vue'
import UiSegment from '~/components/ui/Segment.vue'
import UiSegmented from '~/components/ui/Segmented.vue'
import UiSkeleton from '~/components/ui/Skeleton.vue'
import UiSkeletonPage from '~/components/ui/SkeletonPage.vue'
import UiSkeletonRows from '~/components/ui/SkeletonRows.vue'
import { translate, useI18n } from '~/composables/useI18n'
import type { D1Column } from '~/utils/d1Insert'

enableAutoUnmount(afterEach)

const ui = {
  UiBadge,
  UiBanner,
  UiButton,
  UiIcon,
  UiIconButton,
  UiKeyValueRow,
  UiSegment,
  UiSegmented,
  UiSkeleton,
  UiSkeletonPage,
  UiSkeletonRows,
  NuxtLink: { props: ['to'], template: '<a><slot /></a>' },
}

const api = vi.fn()
const zh = (key: string, params?: Record<string, string | number>) =>
  translate('zh-CN', key, params)

beforeEach(() => {
  api.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    nextTick,
    onBeforeUnmount,
    onMounted,
    onScopeDispose,
    ref,
    watch,
    watchEffect,
    consoleApi: api,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useRoute: () => ({ path: '/d1/db-1', query: {} }),
  }))
    vi.stubGlobal(name, value)
  useI18n().setLocale('zh-CN')
})

afterEach(() => {
  useI18n().setLocale('en')
  vi.unstubAllGlobals()
})

describe('D1 components in zh-CN', () => {
  it('renders the insert panel controls and pluralized grid action', async () => {
    const column = (partial: Partial<D1Column> & Pick<D1Column, 'name'>): D1Column => ({
      cid: 0,
      type: 'TEXT',
      notnull: 0,
      dflt_value: null,
      pk: 0,
      ...partial,
    })
    const w = mount(D1InsertPanel, {
      props: {
        cell: 'cell-1',
        database: 'db-1',
        table: 'users',
        columns: [
          column({ cid: 0, name: 'id', type: 'INTEGER', pk: 1 }),
          column({ cid: 1, name: 'name', notnull: 1 }),
        ],
        foreignKeys: [],
        createSql: 'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL)',
        tableType: 'table',
        canWrite: true,
      },
      global: { components: ui },
    })
    const text = w.text()
    expect(text).toContain(zh('d1Insert.singleRow'))
    expect(text).toContain(zh('d1Insert.pasteCsvJson'))
    expect(text).toContain(zh('d1Insert.singleNote'))
    expect(text).not.toContain('Single row')
    expect(
      w.find(`button[aria-label="${zh('d1Insert.valueAria', { column: 'name' })}"]`).exists()
    ).toBe(true)

    const multiple = w.findAll('button').find((b) => b.text() === zh('d1Insert.multipleRows'))!
    await multiple.trigger('click')
    expect(w.text()).toContain(zh('d1Insert.insertRowsMany', { count: 0 }))
    expect(w.text()).toContain(zh('d1Insert.multiNote'))
  })

  it('renders the insights disabled state', async () => {
    api.mockResolvedValue({
      enabled: false,
      window: '24h',
      sort: 'duration',
      approximate: false,
      partial: false,
      droppedStatements: 0,
      queries: [],
    })
    const w = mount(D1Insights, {
      props: { path: '/api/v1/cells/cell-1/d1/databases/db-1', tables: [] },
      global: { components: ui },
    })
    await flushPromises()
    expect(w.text()).toContain(zh('d1Insights.enable'))
    expect(w.text()).toContain(zh('d1Insights.disabled'))
    expect(w.text()).not.toContain('Enable insights')
  })

  it('renders the writer view loading copy and labels', () => {
    const w = mount(D1WriterView, {
      props: {
        activeCell: 'cell-1',
        databases: [{ database_id: 'db-1', name: 'primary' }],
        selected: 'db-1',
        detail: null,
        error: null,
        pending: true,
      },
      global: { components: ui },
    })
    expect(w.text()).toContain(zh('d1Writer.loadingDetail'))
    expect(w.text()).toContain(zh('d1Writer.refresh'))
    expect(w.find(`[aria-label="${zh('d1Writer.databaseAria')}"]`).exists()).toBe(true)
  })

  it('renders the time travel gate and restore sections', async () => {
    api.mockResolvedValue({
      ops: [
        {
          id: 'op-1',
          kind: 'QUERY',
          status: 'PENDING',
          created_at: '2026-01-01T00:00:00Z',
          payload: null,
          result: null,
        },
      ],
    })
    const w = mount(D1TimeTravel, {
      props: {
        cell: 'cell-1',
        db: { database_id: 'db-1', team_id: 'team-1', cluster_id: 'cell-1', name: 'main' },
      },
      global: { components: ui, stubs: { teleport: true } },
    })
    await flushPromises()
    const text = w.text()
    expect(text).toContain(zh('d1TimeTravel.gateOne').replace('{ops}', 'query'))
    expect(text).toContain(zh('d1TimeTravel.currentBookmark'))
    expect(text).toContain(zh('d1TimeTravel.restoreTitle'))
    expect(text).toContain(zh('d1TimeTravel.history'))
    expect(text).not.toContain('Restore history')
    const targetLabel = w
      .findAll('label')
      .find((l) => l.text() === zh('d1TimeTravel.targetTimeAria'))
    expect(targetLabel).toBeDefined()
    expect(w.find(`#${targetLabel!.attributes('for')}`).attributes('type')).toBe('datetime-local')
  })

  it('labels the D1 list team and query columns in Chinese', () => {
    expect(zh('d1.table.team')).toBe('\u56e2\u961f')
    expect(zh('d1.table.queries')).toBe('24 \u5c0f\u65f6\u67e5\u8be2\u6570')
    expect(zh('d1.table.boundBy')).toBe('d1.table.boundBy')
    expect(zh('d1.table.rows')).toBe('d1.table.rows')
    expect(translate('zh-TW', 'd1.table.team')).toBe('\u5718\u968a')
    expect(translate('zh-TW', 'd1.table.queries')).toBe('24 \u5c0f\u6642\u67e5\u8a62\u6578')
  })
})
