import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { computed, defineComponent, h, nextTick, reactive, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import R2ObjectsPage from '~/pages/r2/[bucket]/objects/[[...path]].vue'
import { useI18n } from '~/composables/useI18n'
import { zhCN } from '~/locales/zh-CN'

enableAutoUnmount(afterEach)
afterEach(() => useI18n().setLocale('en'))

const ButtonStub = defineComponent({
  props: {
    disabled: { type: Boolean, default: false },
    loading: { type: Boolean, default: false },
  },
  setup(props, { attrs, slots }) {
    return () =>
      h('button', { ...attrs, disabled: props.disabled || props.loading }, slots.default?.())
  },
})
const IconButtonStub = defineComponent({
  props: { label: { type: String, default: '' } },
  setup(props, { attrs }) {
    return () => h('button', { ...attrs, 'aria-label': props.label })
  },
})
const DialogStub = defineComponent({
  props: { open: { type: [Boolean, Object], default: false } },
  setup(props, { slots }) {
    return () => (props.open ? h('div', {}, [slots.title?.(), slots.default?.()]) : null)
  },
})
const RowMenuStub = defineComponent({
  props: { actions: { type: Array, default: () => [] } },
  emits: ['pick', 'close'],
  setup(props, { emit }) {
    return () =>
      h(
        'div',
        { 'data-testid': 'row-menu' },
        (props.actions as { key: string; label: string }[]).map((action) =>
          h('button', { onClick: () => emit('pick', action.key) }, action.label)
        )
      )
  },
})
const SlotStub = defineComponent({
  setup(_, { slots }) {
    return () => h('div', {}, slots.default?.())
  },
})
const LinkStub = defineComponent({
  props: ['to'],
  setup(_, { slots }) {
    return () => h('a', {}, slots.default?.())
  },
})

describe('R2 object browser zh-CN actions', () => {
  const api = vi.fn()
  const wait = vi.fn()

  beforeEach(() => {
    api.mockReset()
    wait.mockReset()
    for (const [name, value] of Object.entries({ computed, ref, reactive, watch }))
      vi.stubGlobal(name, value)
    vi.stubGlobal('definePageMeta', () => undefined)
    vi.stubGlobal('useRoute', () => ({
      params: { bucket: 'bucket-a', path: [] },
      query: {},
    }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('useCopy', () => ({ copy: vi.fn(async () => true) }))
    vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
    vi.stubGlobal('useAction', () => ({
      pending: ref(false),
      error: ref<string | null>(null),
      errorDetail: ref(null),
      run: async (fn: () => Promise<unknown>) => fn(),
    }))
    vi.stubGlobal('consoleApi', api)
    vi.stubGlobal('waitForOp', wait)
    vi.stubGlobal(
      'apiDeleteR2',
      vi.fn(async () => undefined)
    )
    api.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (init?.method === 'POST' && url.includes('/ops')) return { opId: 'list-op' }
      if (url.includes('/r2/buckets'))
        return {
          buckets: [
            {
              bucket_name: 'bucket-a',
              team_id: 'team-1',
              public_access: false,
              domains: [],
            },
          ],
        }
      return {}
    })
    wait.mockResolvedValue({
      id: 'list-op',
      kind: 'R2_LIST',
      status: 'DONE',
      result: {
        objects: [
          {
            key: 'a.txt',
            size: 4,
            uploaded: '2026-01-01T00:00:00Z',
            httpMetadata: { contentType: 'text/plain' },
          },
        ],
        truncated: false,
      },
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  function mountPage() {
    return mount(R2ObjectsPage, {
      global: {
        stubs: {
          UiButton: ButtonStub,
          UiIcon: true,
          UiIconButton: IconButtonStub,
          UiBadge: SlotStub,
          UiDialog: DialogStub,
          UiNum: true,
          UiSkeleton: true,
          UiSkeletonRows: true,
          ResourceBindingChip: true,
          R2BucketStats: true,
          R2PublicAccessDialog: true,
          RowMenu: RowMenuStub,
          NuxtLink: LinkStub,
        },
      },
    })
  }

  it('renders object and bucket confirmations in zh-CN without resetting search input', async () => {
    const { setLocale } = useI18n()
    const wrapper = mountPage()
    await flushPromises()
    const search = wrapper.get('input[aria-label="Filter objects by prefix"]')
    await search.setValue('drafts/')

    setLocale('zh-CN')
    await nextTick()

    expect((search.element as HTMLInputElement).value).toBe('drafts/')
    expect(search.attributes('aria-label')).toBe(zhCN['r2Objects.filterAria'])
    expect(wrapper.text()).toContain(zhCN['r2Objects.uploadObject'])
    expect(wrapper.text()).toContain(zhCN['r2Objects.deleteBucket'])

    const moreLabel = zhCN['r2Objects.moreObjectActions'].replace('{key}', 'a.txt')
    await wrapper.get(`button[aria-label="${moreLabel}"]`).trigger('click')
    await nextTick()
    const deleteAction = wrapper
      .get('[data-testid="row-menu"]')
      .findAll('button')
      .find((button) => button.text().trim() === zhCN['common.delete'])
    expect(deleteAction).toBeTruthy()
    await deleteAction!.trigger('click')
    await nextTick()
    // zh-CN has no singular plural category, so even one object renders the
    // other-form with the interpolated count.
    expect(wrapper.text()).toContain(zhCN['r2Objects.deleteObjectsTitle'].replace('{count}', '1'))
    expect(wrapper.text()).toContain('a.txt')

    await wrapper
      .findAll('button')
      .find((button) => button.text().trim() === zhCN['common.cancel'])!
      .trigger('click')
    await nextTick()
    const bucketDelete = wrapper
      .findAll('button')
      .find((button) => button.text().includes(zhCN['r2Objects.deleteBucket']))
    await bucketDelete!.trigger('click')
    await nextTick()

    expect(wrapper.find(`input[aria-label="${zhCN['r2Objects.bucketNameAria']}"]`).exists()).toBe(
      true
    )
    expect(wrapper.text()).toContain(zhCN['r2Objects.deleteBucketBody'])
  })
})
