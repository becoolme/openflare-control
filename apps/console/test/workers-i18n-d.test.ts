import { flushPromises, mount } from '@vue/test-utils'
import { computed, defineComponent, h, onMounted, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import DoAlarmsView from '~/components/DoAlarmsView.vue'
import DoMigrations from '~/components/DoMigrations.vue'
import I18nText from '~/components/I18nText.vue'
import Badge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import UiError from '~/components/ui/Error.vue'
import MetricCard from '~/components/ui/MetricCard.vue'
import Skeleton from '~/components/ui/Skeleton.vue'
import { translate, useI18n } from '~/composables/useI18n'

const api = vi.fn()
const NuxtLink = defineComponent({
  props: { to: { type: [String, Object], required: true } },
  setup(props, { slots }) {
    return () => h('a', { href: String(props.to) }, slots.default?.())
  },
})
const conditionalDialog = {
  props: ['open', 'label'],
  template: '<div v-if="open" :data-label="label"><slot name="title" /><slot /></div>',
}
const global = {
  components: {
    I18nText,
    NuxtLink,
    UiBadge: Badge,
    UiButton,
    UiDialog: conditionalDialog,
    UiError,
    UiMetricCard: MetricCard,
    UiSkeleton: Skeleton,
  },
}
const zh = (key: string, params?: Record<string, string | number>) =>
  translate('zh-CN', key, params)

beforeEach(() => {
  api.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    onMounted,
    consoleApi: api,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => {
  useI18n().setLocale('en')
  vi.unstubAllGlobals()
})

const alarmData = {
  updatedAt: '2026-11-25T00:00:00Z',
  snapshot: {
    entries: [
      {
        tenantId: 't1',
        workerId: 'w1',
        classKey: 'aaa',
        objectId: 'obj-a',
        atMs: Date.now() + 5 * 60_000,
        observedAtMs: 0,
      },
    ],
    unknown: [{ tenantId: 't1', workerId: 'w1', classKey: 'uuu', objectId: '' }],
    truncated: [],
    observed: [],
  },
}

describe('workers batch D localization', () => {
  it('renders the Durable Object alarm index in the active locale', () => {
    useI18n().setLocale('zh-CN')
    const w = mount(DoAlarmsView, {
      props: { activeCell: 'cell-1', data: alarmData, pending: false, error: null },
      global,
    })
    const text = w.text()
    expect(text).toContain(zh('doAlarms.title'))
    expect(text).toContain(zh('doAlarms.knownAlarms'))
    expect(text).toContain(zh('doAlarms.earliestAlarms'))
    expect(text).toContain(zh('doAlarms.col.classKey'))
    expect(text).toContain(zh('doAlarms.unsafeClasses'))
    expect(text).toContain(zh('doClass.time.in.m', { count: 5 }))
    expect(w.findAll('.badge').map((b) => b.text())).toEqual([zh('doAlarms.badgeUnknown')])
    expect(w.find(`select[aria-label="${zh('doAlarms.filterByWorker')}"]`).exists()).toBe(true)
    expect(text).not.toContain('Earliest alarms')

    const empty = mount(DoAlarmsView, {
      props: { activeCell: 'cell-1', data: null, pending: false, error: null },
      global,
    })
    expect(empty.text()).toContain(zh('doAlarms.noSnapshot'))
  })

  it('renders Durable Object migrations, preview and delete confirmation in the active locale', async () => {
    useI18n().setLocale('zh-CN')
    api.mockImplementation((path: string) =>
      Promise.resolve(
        path.endsWith('/preview')
          ? {
              digest: 'd',
              before: [
                { workerId: 'team:shop', className: 'Cart', enableSql: true, uniqueKey: 'k' },
              ],
              after: [],
            }
          : path.includes('?teamId=')
            ? { classes: [] }
            : {
                migrations: [
                  {
                    id: 'm1',
                    workerId: 'team:shop',
                    changes: { deletedClasses: ['Cart'] },
                    revision: '7',
                    ackStatus: null,
                    ackReason: null,
                    createdAt: '2026-11-25T00:00:00Z',
                  },
                ],
                nextCursor: null,
              }
      )
    )
    const panel = mount(DoMigrations, {
      props: { cell: 'local', team: 'team', worker: 'shop', focusClass: 'Cart' },
      global,
    })
    expect(panel.text()).toContain(zh('doMigrations.titleFocus'))
    expect(panel.get('.dm-focus').text()).toBe(
      zh('doMigrations.focusDelete', { name: 'Cart', owner: 'team:shop' })
    )
    ;(panel.get('details').element as HTMLDetailsElement).open = true
    await panel.get('details').trigger('toggle')
    await flushPromises()
    expect(panel.text()).toContain(zh('doMigrations.describe.delete', { name: 'Cart' }))
    expect(panel.text()).toContain(
      zh('doMigrations.historyLine', {
        description: zh('doMigrations.describe.delete', { name: 'Cart' }),
        revision: '7',
      })
    )
    expect(panel.text()).toContain(zh('doMigrations.noPublication'))

    const preview = panel
      .findAll('button')
      .find((b) => b.text() === zh('doMigrations.previewDeletion'))!
    await preview.trigger('click')
    await flushPromises()
    expect(panel.text()).toContain(zh('doMigrations.before'))
    expect(panel.text()).toContain(zh('doMigrations.existingStorageKey'))
    expect(panel.text()).toContain(zh('doMigrations.noDeclarations'))
    expect(panel.text()).toContain(zh('doMigrations.applyDeletionNote'))

    const apply = panel
      .findAll('button')
      .find((b) => b.text() === zh('doMigrations.applyDeletion'))!
    await apply.trigger('click')
    expect(panel.text()).toContain(zh('doMigrations.confirmTitle', { name: 'Cart' }))
    expect(panel.text()).toContain(zh('doMigrations.confirmBody', { name: 'Cart' }))
    expect(panel.find(`input[aria-label="${zh('doMigrations.confirmInputAria')}"]`).exists()).toBe(
      true
    )
  })

  it('labels migration operations from the catalog while keeping stable option values', () => {
    useI18n().setLocale('zh-CN')
    const panel = mount(DoMigrations, {
      props: { cell: 'local', team: 'team', worker: 'shop' },
      global,
    })
    const options = panel.findAll('select option')
    expect(options.map((o) => o.text()).slice(0, 2)).toEqual([
      zh('doMigrations.mode.createSqlite'),
      zh('doMigrations.mode.createKv'),
    ])
    expect((options[0]!.element as HTMLOptionElement).value).toBe('Create SQLite class')
  })
})
