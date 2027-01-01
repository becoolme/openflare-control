import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import OperationsExplorer from '~/components/observability/OperationsExplorer.vue'
import UiButton from '~/components/ui/Button.vue'
import UiSkeletonRows from '~/components/ui/SkeletonRows.vue'
import { useI18n } from '~/composables/useI18n'

enableAutoUnmount(afterEach)
vi.stubGlobal('computed', computed)
vi.stubGlobal('ref', ref)
vi.stubGlobal('watch', watch)
vi.stubGlobal('reactive', reactive)
vi.stubGlobal('onMounted', onMounted)
vi.stubGlobal('onBeforeUnmount', onBeforeUnmount)

const api = vi.fn()
const push = vi.fn()
const route = reactive({
  path: '/observability/operations',
  query: {},
  fullPath: '/observability/operations',
})
vi.stubGlobal('consoleApi', api)
vi.stubGlobal('useRoute', () => route)
vi.stubGlobal('useRouter', () => ({
  push,
  resolve: (value: { fullPath?: string }) => ({ fullPath: value.fullPath ?? '' }),
}))
vi.stubGlobal('useTeamSelection', () => ({ activeTeam: ref('team-1') }))

const stubs = {
  UiButton,
  UiSkeletonRows,
  UiBadge: { template: '<span><slot /></span>' },
  UiSelect: { template: '<select v-bind="$attrs"><slot /></select>' },
  UiIcon: { template: '<i />' },
}

async function flush() {
  for (let index = 0; index < 12; index++) await Promise.resolve()
  await nextTick()
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'op-1',
    cellId: 'cell-a',
    teamId: 'team-1',
    resource: { type: 'kv', id: 'ns-1', name: 'cache' },
    kind: 'KV_PUT',
    status: 'DONE',
    error: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:00.042Z',
    expiresAt: null,
    latencyMs: 42,
    submitter: { kind: 'api_key', id: 'abc123', label: 'deploy key' },
    target: { key: 'customer:42' },
    ...overrides,
  }
}

function mountExplorer() {
  return mount(OperationsExplorer, { global: { components: stubs } })
}

describe('observability operations explorer', () => {
  beforeEach(() => {
    useI18n().setLocale('en')
    route.query = {}
    api.mockReset()
    push.mockReset().mockResolvedValue(undefined)
    api.mockResolvedValue({ operations: [], nextCursor: null, hasMore: false })
  })

  it('passes URL filters and the active team to the operations API', async () => {
    route.query = {
      resource: 'kv',
      kind: 'KV_PUT',
      status: 'FAILED',
      apiKey: 'deploy',
      cell: 'cell-a',
      since: '1767225600000',
      until: '1767229200000',
    }
    mountExplorer()
    await flush()
    const path = String(api.mock.calls[0]?.[0] ?? '')
    expect(path).toContain('/api/v1/observability/operations?')
    for (const part of [
      'team=team-1',
      'resource=kv',
      'kind=KV_PUT',
      'status=FAILED',
      'apiKey=deploy',
      'cell=cell-a',
      'since=1767225600000',
      'until=1767229200000',
      'limit=100',
    ]) {
      expect(path).toContain(part)
    }
  })

  it('renders operation identity, latency and target without inventing payload details', async () => {
    api.mockResolvedValue({
      operations: [row()],
      nextCursor: null,
      hasMore: false,
    })
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.text()).toContain('KV write')
    expect(wrapper.text()).toContain('Done')
    expect(wrapper.text()).not.toContain('KV_PUT')
    expect(wrapper.text()).not.toContain('DONE')
    expect(wrapper.text()).toContain('42 ms')
    expect(wrapper.text()).toContain('customer:42')
    expect(wrapper.text()).toContain('deploy key')
    expect(wrapper.text()).toContain('team-1')
    expect(wrapper.text()).toContain('Payload values and SQL text are never shown')
  })

  it('keeps singular target count nouns grammatically correct in English', async () => {
    api.mockResolvedValue({
      operations: [
        row({ id: 'op-message', target: { messageCount: 1 } }),
        row({ id: 'op-migration', target: { migrationCount: 1 } }),
        row({ id: 'op-table', target: { tableCount: 1 } }),
      ],
      nextCursor: null,
      hasMore: false,
    })
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.text()).toContain('1 message')
    expect(wrapper.text()).toContain('1 migration')
    expect(wrapper.text()).toContain('1 table')
    expect(wrapper.text()).not.toContain('1 messages')
    expect(wrapper.text()).not.toContain('1 migrations')
    expect(wrapper.text()).not.toContain('1 tables')
  })

  it('ignores stale responses when filters change before the first request finishes', async () => {
    let resolveFirst: ((value: unknown) => void) | undefined
    let resolveSecond: ((value: unknown) => void) | undefined
    api.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve
        })
    )
    const wrapper = mountExplorer()
    await flush()
    expect(api).toHaveBeenCalledTimes(1)

    api.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSecond = resolve
        })
    )
    route.query = { resource: 'kv' }
    await flush()
    expect(api).toHaveBeenCalledTimes(2)

    resolveSecond?.({
      operations: [row({ target: { key: 'newest-key' } })],
      nextCursor: null,
      hasMore: false,
    })
    await flush()
    expect(wrapper.text()).toContain('newest-key')

    resolveFirst?.({
      operations: [row({ target: { key: 'stale-key' } })],
      nextCursor: null,
      hasMore: false,
    })
    await flush()
    expect(wrapper.text()).toContain('newest-key')
    expect(wrapper.text()).not.toContain('stale-key')
  })

  it('explains an inverted time range and blocks applying it', async () => {
    const wrapper = mountExplorer()
    await flush()
    const since = wrapper.get('input[aria-label="Since"]')
    const until = wrapper.get('input[aria-label="Until"]')
    await since.setValue('2026-01-02T10:00')
    await until.setValue('2026-01-02T09:00')

    expect(wrapper.get('#operations-range-error').text()).toContain(
      'Since must be before or equal to Until'
    )
    expect(since.attributes('aria-invalid')).toBe('true')
    expect(until.attributes('aria-describedby')).toBe('operations-range-error')
    const apply = wrapper.findAll('button').find((button) => button.text() === 'Apply')!
    expect((apply.element as HTMLButtonElement).disabled).toBe(true)
    await wrapper.get('form').trigger('submit')
    expect(push).not.toHaveBeenCalled()
  })

  it('clears all operation filters from the empty result in one action', async () => {
    route.query = {
      resource: 'kv',
      kind: 'KV_PUT',
      status: 'FAILED',
      apiKey: 'deploy',
      cell: 'cell-a',
    }
    const wrapper = mountExplorer()
    await flush()

    expect(wrapper.text()).toContain('No management operations match these filters.')
    const clear = wrapper.findAll('button').find((button) => button.text() === 'Clear filters')
    expect(clear).toBeDefined()
    await clear!.trigger('click')
    await flush()

    const target = push.mock.calls.at(-1)?.[0] as { query: Record<string, unknown> }
    for (const key of ['resource', 'kind', 'status', 'apiKey', 'cell']) {
      expect(target.query[key]).toBeUndefined()
    }
  })

  it('shows a loading row and busy Refresh and Apply controls while a load is in flight', async () => {
    let resolveLoad: ((value: unknown) => void) | undefined
    api.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve
        })
    )
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.text()).toContain('Loading operations…')
    expect(wrapper.text()).not.toContain('No management operations match')
    const refresh = wrapper.findAll('button').find((b) => b.text() === 'Refresh')!
    const apply = wrapper.findAll('button').find((b) => b.text() === 'Apply')!
    expect(refresh.attributes('disabled')).toBeDefined()
    expect(apply.attributes('disabled')).toBeDefined()
    expect(wrapper.get('[aria-busy="true"]').exists()).toBe(true)
    resolveLoad?.({ operations: [], nextCursor: null, hasMore: false })
    await flush()
    expect(wrapper.text()).not.toContain('Loading operations…')
    expect(wrapper.text()).toContain('No management operations match these filters.')
  })

  it('uses cursor pagination when loading older operations', async () => {
    api
      .mockResolvedValueOnce({ operations: [row()], nextCursor: '123:op-1', hasMore: true })
      .mockResolvedValueOnce({
        operations: [row({ id: 'op-2', kind: 'KV_GET', target: { key: 'older' } })],
        nextCursor: null,
        hasMore: false,
      })
    const wrapper = mountExplorer()
    await flush()
    const older = wrapper.findAll('button').find((button) => button.text() === 'Load older')
    expect(older).toBeDefined()
    await older!.trigger('click')
    await flush()
    expect(String(api.mock.calls[1]?.[0] ?? '')).toContain('before=123%3Aop-1')
    expect(wrapper.text()).toContain('older')
  })

  it('keeps loaded rows visible behind a refresh banner when a later load fails', async () => {
    api
      .mockResolvedValueOnce({ operations: [row()], nextCursor: null, hasMore: false })
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({
        operations: [row({ id: 'op-2', target: { key: 'fresh-key' } })],
        nextCursor: null,
        hasMore: false,
      })
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.text()).toContain('customer:42')

    const refresh = wrapper.findAll('button').find((button) => button.text().includes('Refresh'))!
    await refresh.trigger('click')
    await flush()

    // Rows stay mounted; the failure is a banner with a next step, not a raw-only page.
    expect(wrapper.text()).toContain('customer:42')
    expect(wrapper.text()).toContain("Couldn't refresh operations")
    expect(wrapper.text()).toContain('Press Refresh to retry.')
    expect(wrapper.text()).not.toContain('network down')

    const retry = wrapper.findAll('button').find((button) => button.text() === 'Retry')!
    await retry.trigger('click')
    await flush()
    expect(wrapper.text()).toContain('fresh-key')
    expect(wrapper.text()).not.toContain("Couldn't refresh operations")
  })

  it('shows a full error with a retry when the first load fails', async () => {
    api
      .mockRejectedValueOnce(new Error('plane unavailable'))
      .mockResolvedValueOnce({ operations: [row()], nextCursor: null, hasMore: false })
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.text()).toContain("Couldn't load operations.")
    expect(wrapper.text()).toContain('plane unavailable')

    const retry = wrapper.findAll('button').find((button) => button.text() === 'Retry')!
    await retry.trigger('click')
    await flush()
    expect(wrapper.text()).toContain('customer:42')
  })

  it('expands a truncated operation error in place and collapses it again', async () => {
    const message =
      'KV operation failed because the namespace was deleted while the request was in flight; retry after recreating the namespace.'
    api.mockResolvedValue({
      operations: [row({ id: 'op-failed', status: 'FAILED', error: message })],
      nextCursor: null,
      hasMore: false,
    })
    const wrapper = mountExplorer()
    await flush()

    const toggle = wrapper.get('button.ops-error-toggle')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(toggle.attributes('aria-controls')).toBeUndefined()
    expect(toggle.text()).toContain(message)
    expect(wrapper.find('.ops-error-detail').exists()).toBe(false)

    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    const detail = wrapper.get('.ops-error-detail')
    expect(toggle.attributes('aria-controls')).toBe(detail.attributes('id'))
    expect(detail.text()).toContain(message)

    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.ops-error-detail').exists()).toBe(false)
  })

  it('keeps rows without an error free of the error toggle', async () => {
    api.mockResolvedValue({ operations: [row({ error: null })], nextCursor: null, hasMore: false })
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.find('button.ops-error-toggle').exists()).toBe(false)
    expect(wrapper.text()).toContain('—')
  })
})
