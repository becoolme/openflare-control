import { flushPromises, mount } from '@vue/test-utils'
import { computed, reactive, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AppLogsPage from '~/pages/apps/[name]/logs.vue'
import LogViewer from '~/components/LogViewer.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiSelect from '~/components/ui/Select.vue'
import UiSkeleton from '~/components/ui/Skeleton.vue'
import { consoleApi } from '~/composables/useConsoleApi'

vi.mock('~/composables/useConsoleApi', () => ({ consoleApi: vi.fn() }))

const api = vi.mocked(consoleApi)
const push = vi.fn()
const route = reactive({
  path: '/apps/pg/logs',
  fullPath: '/apps/pg/logs?team=team-1',
  params: { name: 'pg' },
  query: { team: 'team-1' } as Record<string, string>,
})
const router = {
  push,
  resolve: (location: { path: string; query: Record<string, string> }) => {
    const encoded = new URLSearchParams(location.query).toString()
    return { fullPath: encoded ? `${location.path}?${encoded}` : location.path }
  },
}

beforeEach(() => {
  vi.useFakeTimers()
  route.fullPath = '/apps/pg/logs?team=team-1'
  route.query = { team: 'team-1' }
  push.mockReset()
  api.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    definePageMeta: () => undefined,
    useRoute: () => route,
    useRouter: () => router,
    useStandaloneContainer: () => ({
      apiPath: ref('/api/v1/cells/cell-1/teams/team-1/containers/pg'),
    }),
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function mountPage() {
  return mount(AppLogsPage, {
    global: {
      components: { LogViewer, UiBadge, UiButton, UiIcon, UiSelect, UiSkeleton },
      stubs: { teleport: true },
    },
  })
}

const rows = [
  {
    id: '1',
    tsMs: 1000,
    level: 'info',
    kind: 'stderr',
    message: 'LOG: database system is ready to accept connections',
    bootId: 'pg-0',
  },
  { id: '2', tsMs: 2000, level: 'error', kind: 'stdout', message: 'fatal', bootId: 'pg-0' },
  { id: '3', tsMs: 3000, level: 'info', kind: 'system', message: 'started', bootId: 'pg-0' },
]

async function renderRows() {
  api.mockResolvedValue({ logs: rows, nextCursor: null, hasMore: false })
  const w = mountPage()
  await flushPromises()
  return w
}

describe('app logs page', () => {
  it('shows the stream and level separately and keeps the stream badge neutral', async () => {
    const w = await renderRows()
    const rendered = w.findAll('[data-log-row]')
    expect(rendered).toHaveLength(3)

    const infoStderr = rendered[0]!
    expect(infoStderr.get('[data-log-stream]').text()).toBe('stderr')
    expect(infoStderr.get('[data-log-stream] .badge').classes()).toContain('b-neu')
    expect(infoStderr.get('[data-log-level]').text()).toBe('info')
    expect(infoStderr.get('[data-log-level] .badge').classes()).toContain('b-neu')

    const errorStdout = rendered[1]!
    expect(errorStdout.get('[data-log-stream]').text()).toBe('stdout')
    expect(errorStdout.get('[data-log-stream] .badge').classes()).toContain('b-neu')
    expect(errorStdout.get('[data-log-level]').text()).toBe('error')
    expect(errorStdout.get('[data-log-level] .badge').classes()).toContain('b-err')

    const system = rendered[2]!
    expect(system.get('[data-log-stream]').text()).toBe('system')
    expect(system.get('[data-log-stream] .badge').classes()).toContain('b-neu')
    expect(system.get('[data-log-level]').text()).toBe('info')

    expect(w.findAll('th').map((th) => th.text())).toEqual([
      'Time',
      'Level',
      'Stream',
      'Message',
      'Instance',
    ])
    w.unmount()
  })

  it('keeps the level and stream filters on the level and kind query keys', async () => {
    const w = await renderRows()
    await w.get('select[aria-label="Level"]').setValue('error')
    await w.get('select[aria-label="Stream"]').setValue('stderr')
    await w.get('form').trigger('submit')
    await flushPromises()

    expect(push).toHaveBeenCalledWith({
      path: '/apps/pg/logs',
      query: { team: 'team-1', level: 'error', kind: 'stderr' },
    })
    w.unmount()
  })

  it('explains an empty filtered result and clears every filter in one action', async () => {
    route.query = { team: 'team-1', q: 'missing', level: 'error', kind: 'stderr' }
    route.fullPath = '/apps/pg/logs?team=team-1&q=missing&level=error&kind=stderr'
    api.mockResolvedValue({ logs: [], nextCursor: null, hasMore: false })
    const w = mountPage()
    await flushPromises()

    const empty = w.get('[data-logs-empty]')
    expect(empty.text()).toContain('No matching logs.')
    expect(empty.text()).toContain('search, level or time range')
    const clear = empty.findAll('button').find((button) => button.text() === 'Clear filters')
    expect(clear).toBeDefined()
    await clear!.trigger('click')
    await flushPromises()

    expect(push).toHaveBeenCalledWith({ path: '/apps/pg/logs', query: { team: 'team-1' } })
    expect((w.get('input[type="search"]').element as HTMLInputElement).value).toBe('')
    expect((w.get('select[aria-label="Level"]').element as HTMLSelectElement).value).toBe('')
    expect((w.get('select[aria-label="Stream"]').element as HTMLSelectElement).value).toBe('')
    w.unmount()
  })
})
