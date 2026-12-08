import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import LogsExplorer from '~/components/observability/LogsExplorer.vue'

enableAutoUnmount(afterEach)
vi.stubGlobal('computed', computed)
vi.stubGlobal('ref', ref)
vi.stubGlobal('watch', watch)
vi.stubGlobal('reactive', reactive)
vi.stubGlobal('onMounted', onMounted)
vi.stubGlobal('onBeforeUnmount', onBeforeUnmount)

const api = vi.fn()
const push = vi.fn()
const route = reactive({ path: '/observability/logs', query: {}, fullPath: '/observability/logs' })
vi.stubGlobal('consoleApi', api)
vi.stubGlobal('useRoute', () => route)
vi.stubGlobal('useRouter', () => ({
  push,
  resolve: (value: { fullPath?: string }) => ({ fullPath: value.fullPath ?? '' }),
}))
vi.stubGlobal('useTeamSelection', () => ({ activeTeam: ref('team-1') }))

const stubs = {
  UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
  UiBadge: { template: '<span><slot /></span>' },
  UiSegmented: { template: '<div><slot /></div>' },
  UiSegment: { template: '<button v-bind="$attrs"><slot /></button>' },
  UiSelect: { template: '<select v-bind="$attrs"><slot /></select>' },
  UiIcon: { template: '<i />' },
  UiSkeleton: { template: '<span />' },
}

async function flush() {
  for (let index = 0; index < 12; index++) await Promise.resolve()
  await nextTick()
}

function mountExplorer() {
  return mount(LogsExplorer, { global: { components: stubs } })
}

describe('observability logs URL state', () => {
  beforeEach(() => {
    route.query = {}
    api.mockReset()
    push.mockReset().mockResolvedValue(undefined)
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/logs'))
        return Promise.resolve({ logs: [], nextCursor: null })
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
  })

  it('reads filters from the URL into the initial query', async () => {
    route.query = {
      q: 'timeout',
      level: 'error',
      country: 'DE',
      status: '5xx',
      trigger: 'http',
      version: 'v1',
    }
    mountExplorer()
    await flush()
    const logCall = api.mock.calls
      .map(([path]) => String(path))
      .find((path) => path.includes('/observability/logs?'))
    expect(logCall).toContain('q=timeout')
    expect(logCall).toContain('level=error')
    expect(logCall).toContain('country=DE')
    expect(logCall).toContain('status=5xx')
    expect(logCall).toContain('trigger=http')
    expect(logCall).toContain('version=v1')
  })

  it('writes edited filters back to the route query', async () => {
    const wrapper = mountExplorer()
    await flush()
    await wrapper.find('input[aria-label="Search messages"]').setValue('timeout')
    await wrapper.find('input[aria-label="Status"]').setValue('5xx')
    await wrapper.find('input[aria-label="Country"]').setValue('DE')
    await wrapper.find('form').trigger('submit.prevent')
    await flush()
    expect(push).toHaveBeenCalled()
    const target = push.mock.calls.at(-1)?.[0] as { query: Record<string, unknown> }
    expect(target.query).toMatchObject({ q: 'timeout', status: '5xx', country: 'DE' })
  })
})
