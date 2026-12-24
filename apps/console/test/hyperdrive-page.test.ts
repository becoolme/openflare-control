import { flushPromises, mount } from '@vue/test-utils'
import {
  Suspense,
  computed,
  defineComponent,
  h,
  nextTick,
  onMounted,
  reactive,
  ref,
  watch,
} from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import HyperdrivePage from '~/pages/hyperdrive/index.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiIconButton from '~/components/ui/IconButton.vue'
import UiNoMatchesRow from '~/components/ui/NoMatchesRow.vue'
import UiErrorState from '~/components/ui/ErrorState.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'
import { useAction } from '~/composables/useAction'
import { useI18n } from '~/composables/useI18n'
import { dirtyGuardActive } from '~/composables/useDirtyGuard'
import {
  elideSslRootCert,
  hyperdriveParamIssueText,
  parseHyperdriveOrigin,
  userinfoEncodingProblem,
} from '~/utils/hyperdriveOrigin'
import { workerPath } from '~/utils/workerPath'

const createHyperdrive = vi.fn()
const deleteHyperdrive = vi.fn()
const api = vi.fn()

beforeEach(() => {
  createHyperdrive.mockReset()
  deleteHyperdrive.mockReset()
  api.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    reactive,
    onMounted,
    definePageMeta: () => undefined,
    nextTick,
    parseHyperdriveOrigin,
    hyperdriveParamIssueText,
    userinfoEncodingProblem,
    elideSslRootCert,
    workerPath,
    useAction,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useCellSelection: () => ({ activeCell: ref('cell-1') }),
    useTeamSelection: () => ({ activeTeam: ref('team-1'), teams: ref([]), refresh: vi.fn() }),
    useAsyncData: () => ({
      data: ref(null),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(),
    }),
    useLazyAsyncData: () => ({
      data: ref(null),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(),
    }),
    useRouter: () => ({ push: vi.fn() }),
    consoleApi: api,
    apiCreateHyperdrive: createHyperdrive,
    apiDeleteHyperdrive: deleteHyperdrive,
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

function mountPage() {
  return mount(
    defineComponent({
      setup: () => () => h(Suspense, null, { default: () => h(HyperdrivePage) }),
    }),
    {
      global: {
        components: {
          UiBadge,
          UiButton,
          UiErrorState,
          UiErrorInline,
          UiIcon,
          UiIconButton,
          UiNoMatchesRow,
        },
        stubs: { teleport: true, RowMenu: true },
      },
    }
  )
}

async function openCreateForm(panel: ReturnType<typeof mountPage>) {
  await flushPromises()
  const open = panel.findAll('button').find((b) => b.text().includes('Create config'))!
  await open.trigger('click')
  const form = panel.get('form')
  const [name, origin, user, password] = form.findAll('input')
  return { form, name: name!, origin: origin!, user: user!, password: password! }
}

describe('hyperdrive create form', () => {
  it('renders the list headings in zh-CN when that locale is selected', async () => {
    useI18n().setLocale('zh-CN')
    try {
      const panel = mountPage()
      await flushPromises()
      expect(panel.text()).toContain('\u521b\u5efa\u914d\u7f6e')
      expect(panel.text()).not.toContain('Create config')
      expect(panel.text()).toContain('PostgreSQL \u8fde\u63a5\u6c60\u3002')
    } finally {
      useI18n().setLocale('en')
    }
  })

  it('splits credentials embedded in the connection URI instead of asking twice', async () => {
    createHyperdrive.mockResolvedValue({ hyperdrive: {} })
    const panel = mountPage()
    const { form, name, origin } = await openCreateForm(panel)
    expect(dirtyGuardActive.value).toBe(false)
    await name.setValue('pg-main')
    expect(dirtyGuardActive.value).toBe(true)
    await origin.setValue('postgresql://alice:s3cret@db.example.com:5432/app')
    await form.trigger('submit')
    await flushPromises()
    expect(createHyperdrive).toHaveBeenCalledWith(
      'cell-1',
      'team-1',
      'pg-main',
      'postgresql://db.example.com:5432/app',
      { user: 'alice', password: 's3cret' }
    )
    expect(createHyperdrive).toHaveBeenCalledTimes(1)
    expect(dirtyGuardActive.value).toBe(false)
  })

  it('shows the split result in the form when the create fails', async () => {
    createHyperdrive.mockRejectedValue(new Error('plane says no'))
    const panel = mountPage()
    const { form, name, origin } = await openCreateForm(panel)
    await name.setValue('pg-main')
    await origin.setValue('postgresql://alice:s3cret@db.example.com:5432/app')
    await form.trigger('submit')
    await flushPromises()
    // the password no longer sits in the plaintext origin input, and the
    // write-only fields show exactly what was sent — re-queried because the
    // dialog re-renders its inputs
    const [, freshOrigin, freshUser, freshPassword] = panel.get('form').findAll('input')
    expect((freshOrigin!.element as HTMLInputElement).value).toBe(
      'postgresql://db.example.com:5432/app'
    )
    expect((freshUser!.element as HTMLInputElement).value).toBe('alice')
    expect((freshPassword!.element as HTMLInputElement).value).toBe('s3cret')
  })

  it('uses the explicit fields when the URI carries no credentials', async () => {
    createHyperdrive.mockResolvedValue({ hyperdrive: {} })
    const panel = mountPage()
    const { form, name, origin, user, password } = await openCreateForm(panel)
    await name.setValue('pg-main')
    await origin.setValue('postgres://db.example.com/app')
    await user.setValue('alice')
    await password.setValue('s3cret')
    await form.trigger('submit')
    await flushPromises()
    expect(createHyperdrive).toHaveBeenCalledWith(
      'cell-1',
      'team-1',
      'pg-main',
      'postgres://db.example.com/app',
      { user: 'alice', password: 's3cret' }
    )
  })

  it('lets explicit fields win over credentials embedded in the URI', async () => {
    createHyperdrive.mockResolvedValue({ hyperdrive: {} })
    const panel = mountPage()
    const { form, name, origin, user } = await openCreateForm(panel)
    await name.setValue('pg-main')
    await origin.setValue('postgres://bob:uri-pass@db.example.com/app')
    await user.setValue('alice')
    await form.trigger('submit')
    await flushPromises()
    expect(createHyperdrive).toHaveBeenCalledWith(
      'cell-1',
      'team-1',
      'pg-main',
      'postgres://db.example.com/app',
      { user: 'alice', password: 'uri-pass' }
    )
  })

  it('still requires credentials when neither the URI nor the fields carry them', async () => {
    const panel = mountPage()
    const { form, name, origin } = await openCreateForm(panel)
    await name.setValue('pg-main')
    await origin.setValue('postgres://db.example.com/app')
    await form.trigger('submit')
    await flushPromises()
    expect(createHyperdrive).not.toHaveBeenCalled()
    expect(panel.text()).toContain('embed user:password in the URI')
  })

  it('rejects origins that are not postgres URLs before calling the API', async () => {
    const panel = mountPage()
    const { form, name, origin } = await openCreateForm(panel)
    await name.setValue('pg-main')
    await origin.setValue('db.example.com:5432/app')
    await form.trigger('submit')
    await flushPromises()
    expect(createHyperdrive).not.toHaveBeenCalled()
    expect(panel.text()).toContain('Origin must be a postgres URL')
  })

  it('keeps a provider sslmode query on the origin sent to the plane', async () => {
    createHyperdrive.mockResolvedValue({ hyperdrive: {} })
    const panel = mountPage()
    const { form, name, origin } = await openCreateForm(panel)
    await name.setValue('pg-main')
    await origin.setValue(
      'postgresql://alice:s3cret@ep-x.tcp.pgcheap.app:15435/tenant_db?sslmode=verify-full'
    )
    await form.trigger('submit')
    await flushPromises()
    expect(createHyperdrive).toHaveBeenCalledWith(
      'cell-1',
      'team-1',
      'pg-main',
      'postgresql://ep-x.tcp.pgcheap.app:15435/tenant_db?sslmode=verify-full',
      { user: 'alice', password: 's3cret' }
    )
  })

  it('blocks connection parameters the runtime does not understand before calling the API', async () => {
    const panel = mountPage()
    const { form, name, origin } = await openCreateForm(panel)
    await name.setValue('pg-main')
    await origin.setValue('postgres://alice:s3cret@db.example.com/app?connect_timeout=10')
    await form.trigger('submit')
    await flushPromises()
    expect(createHyperdrive).not.toHaveBeenCalled()
    expect(panel.text()).toContain('connect_timeout')
  })

  it('explains percent-encoding when the password holds an unencoded # / ?', async () => {
    const panel = mountPage()
    const { form, name, origin } = await openCreateForm(panel)
    await name.setValue('pg-main')
    await origin.setValue('postgres://alice:pa#ss@db.example.com/app')
    expect(panel.text()).toContain('%23')
    await form.trigger('submit')
    await flushPromises()
    expect(createHyperdrive).not.toHaveBeenCalled()
  })

  it('moves URL credentials into the masked fields when the field is left', async () => {
    const panel = mountPage()
    const { origin } = await openCreateForm(panel)
    await origin.setValue('postgres://alice:s3cret@db.example.com/app')
    await origin.trigger('blur')
    await flushPromises()
    const [, freshOrigin, user, password] = panel.get('form').findAll('input')
    expect((freshOrigin!.element as HTMLInputElement).value).toBe('postgres://db.example.com/app')
    expect((user!.element as HTMLInputElement).value).toBe('alice')
    expect((password!.element as HTMLInputElement).value).toBe('s3cret')
    expect(password!.attributes('type')).toBe('password')
  })

  it('splits credentials out of a pasted URL before it renders in the plain-text field', async () => {
    const panel = mountPage()
    const { origin } = await openCreateForm(panel)
    const url = 'postgres://alice:s3cret@db.example.com/app'
    await origin.trigger('paste', { clipboardData: { getData: () => url } })
    const [, freshOrigin, user, password] = panel.get('form').findAll('input')
    expect((freshOrigin!.element as HTMLInputElement).value).toBe('postgres://db.example.com/app')
    expect((user!.element as HTMLInputElement).value).toBe('alice')
    expect((password!.element as HTMLInputElement).value).toBe('s3cret')
  })

  it('distinguishes a filter with no matches from an empty config list', async () => {
    vi.stubGlobal('useLazyAsyncData', (_key: unknown, fn: () => Promise<unknown>) => {
      const data = ref<unknown>(null)
      const pending = ref(false)
      const error = ref<Error | null>(null)
      const refresh = async () => {
        pending.value = true
        error.value = null
        try {
          data.value = await fn()
        } catch (e) {
          error.value = e as Error
        } finally {
          pending.value = false
        }
      }
      void refresh()
      return { data, pending, error, refresh }
    })
    api.mockResolvedValue({
      hyperdrives: [
        {
          hyperdrive_id: 'hd-1',
          team_id: 'team-1',
          cluster_id: 'cluster-1',
          name: 'shop-pg',
          origin: 'postgres://db.example.com/shop',
          caching: false,
          credentialConfigured: true,
        },
      ],
    })
    const panel = mountPage()
    await flushPromises()
    expect(panel.text()).toContain('1 of 1')

    const filter = panel.get('input[aria-label="Filter"]')
    await filter.setValue('does-not-match')
    await flushPromises()
    expect(panel.text()).toContain('0 of 1')
    expect(panel.text()).toContain('No matches.')
    expect(panel.text()).not.toContain('No hyperdrive configs — create one above.')

    const clear = panel.findAll('button').find((button) => button.text() === 'Clear filters')
    expect(clear).toBeDefined()
    await clear!.trigger('click')
    await flushPromises()
    expect((filter.element as HTMLInputElement).value).toBe('')
    expect(panel.text()).toContain('1 of 1')
    expect(panel.text()).not.toContain('No matches.')
  })
})
