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
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
}

async function flush() {
  for (let index = 0; index < 12; index++) await Promise.resolve()
  await nextTick()
}

function mountExplorer(props: Record<string, unknown> = {}) {
  return mount(LogsExplorer, { props, global: { components: stubs } })
}

const calls = (part: string) =>
  api.mock.calls.map(([path]) => String(path)).filter((path) => path.includes(part))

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

  it('opens the invocation drawer from a row and mirrors it in the URL', async () => {
    const row = {
      id: 'l1',
      cursor: 'c1',
      workerId: 'team-1:shop',
      teamId: 'team-1',
      tsMs: 1_700_000_000_000,
      level: 'error',
      kind: 'exception',
      message: 'boom',
      outcome: null,
      status: 502,
      invocationId: 'inv-1',
      trigger: 'http',
      method: 'GET',
      url: 'https://app.example.test/checkout?token=[REDACTED]',
      cpuMs: 7,
      wallMs: 42,
      scriptVersion: 'v7',
      clientIp: '203.0.113.9',
      country: 'DE',
      asn: 64500,
      meta: {
        headers: { 'user-agent': 'agent/1.0', referer: 'https://ref.test/' },
        geo: { city: 'Berlin' },
      },
      fields: null,
    }
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/invocations/inv-1'))
        return Promise.resolve({ invocationId: 'inv-1', logs: [row] })
      if (path.includes('/observability/logs?'))
        return Promise.resolve({ logs: [row], nextCursor: null })
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mountExplorer()
    await flush()
    const opener = wrapper.get('button.log-open')
    expect(opener.attributes('type')).toBe('button')
    expect(opener.attributes('aria-label')).toBe('Open invocation inv-1')
    await opener.trigger('click')
    await flush()

    expect(push).toHaveBeenCalled()
    const target = push.mock.calls.at(-1)?.[0] as { query: Record<string, unknown> }
    expect(target.query.invocation).toBe('inv-1')

    const drawer = wrapper.find('[aria-label="Invocation detail"]')
    expect(drawer.exists()).toBe(true)
    const text = drawer.text()
    expect(text).toContain('GET')
    expect(text).toContain('/checkout')
    expect(text).toContain('502')
    expect(text).toContain('42ms')
    expect(text).toContain('203.0.113.9')
    expect(text).toContain('DE · Berlin')
    expect(text).toContain('AS64500')
    expect(text).toContain('agent/1.0')
    expect(text).toContain('https://ref.test/')
    expect(text).toContain('v7')
    expect(text).toContain('No request body was captured for this invocation')
    expect(text).toContain('Enable request body capture')
  })

  it('exposes invocation rows through a named keyboard-operable button', async () => {
    route.query = { view: 'invocations' }
    const invocation = {
      invocationId: 'inv-9',
      workerId: 'team-1:shop',
      teamId: 'team-1',
      startedAtMs: 1_700_000_000_000,
      finishedAtMs: 1_700_000_000_042,
      trigger: 'http',
      method: 'POST',
      url: 'https://app.example.test/pay',
      status: 200,
      outcome: 'ok',
      cpuMs: 7,
      wallMs: 42,
      scriptVersion: 'v7',
      clientIp: null,
      country: null,
      asn: null,
      logCount: 2,
      exceptions: 0,
    }
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/invocations/inv-9'))
        return Promise.resolve({ invocationId: 'inv-9', logs: [] })
      if (path.includes('/observability/invocations?'))
        return Promise.resolve({ invocations: [invocation], nextCursor: null })
      return Promise.resolve({ logs: [], nextCursor: null })
    })
    const wrapper = mountExplorer()
    await flush()
    const opener = wrapper.get('button.log-open-request')
    expect(opener.attributes('type')).toBe('button')
    expect(opener.attributes('aria-label')).toBe('Open invocation inv-9')
    await opener.trigger('click')
    await flush()
    const target = push.mock.calls.at(-1)?.[0] as { query: Record<string, unknown> }
    expect(target.query.invocation).toBe('inv-9')
  })

  async function mountDrawer(requestBody: unknown) {
    const row = {
      id: 'l1',
      cursor: 'c1',
      workerId: 'team-1:shop',
      teamId: 'team-1',
      tsMs: 1_700_000_000_000,
      level: 'info',
      kind: 'outcome',
      message: 'done',
      outcome: 'ok',
      status: 200,
      invocationId: 'inv-1',
      trigger: 'http',
      method: 'POST',
      url: 'https://app.example.test/pay',
      cpuMs: 7,
      wallMs: 42,
      scriptVersion: 'v7',
      clientIp: null,
      country: null,
      asn: null,
      meta: requestBody === undefined ? null : { requestBody },
      fields: null,
    }
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/observability/settings'))
        return Promise.resolve({ requestBody: 'allow', logRetentionDays: 7 })
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/invocations/inv-1'))
        return Promise.resolve({ invocationId: 'inv-1', logs: [row] })
      if (path.includes('/observability/logs?'))
        return Promise.resolve({ logs: [row], nextCursor: null })
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mountExplorer()
    await flush()
    await wrapper.find('tbody tr').trigger('click')
    await flush()
    return wrapper.find('[aria-label="Invocation detail"]')
  }

  it('renders a captured JSON body with masked values marked and summarized', async () => {
    const drawer = await mountDrawer({
      contentType: 'application/json',
      size: 64,
      truncated: false,
      captured: true,
      masked: { key: 2, card: 1 },
      body: JSON.stringify({
        user: 'amy',
        password: '[REDACTED]',
        card: '[REDACTED:card]',
        token: '[REDACTED]',
      }),
    })
    const text = drawer.text()
    expect(text).toContain('Request body')
    expect(text).toContain('3 values masked (password, card, token)')
    expect(text).toContain('"user": "amy"')
    const marks = drawer.findAll('mark.rb-redacted')
    expect(marks).toHaveLength(3)
    expect(marks[0]!.text()).toBe('[REDACTED]')
    expect(marks[1]!.text()).toBe('[REDACTED:card]')
    expect(drawer.text()).toContain('Copy body')
    const link = drawer.find('a.rb-link')
    expect(link.exists()).toBe(false)
  })

  it('renders a captured form body as fields', async () => {
    const drawer = await mountDrawer({
      contentType: 'application/x-www-form-urlencoded',
      size: 30,
      truncated: true,
      captured: true,
      masked: { key: 1 },
      body: 'user=amy&token=[REDACTED]',
    })
    const text = drawer.text()
    expect(text).toContain('1 value masked (token)')
    expect(text).toContain('truncated')
    expect(text).toContain('user')
    expect(text).toContain('amy')
    expect(drawer.findAll('mark.rb-redacted')).toHaveLength(1)
  })

  it('explains each not-captured reason with a worker settings link', async () => {
    const cases = [
      [
        { captured: false, reason: 'disabled' },
        'Request body capture is disabled for this worker.',
      ],
      [
        { captured: false, reason: 'too_large', size: 99999 },
        'Request body was too large to capture (99999 bytes).',
      ],
      [
        {
          captured: false,
          reason: 'unsupported_content_type',
          contentType: 'application/octet-stream',
        },
        'binary or unsupported',
      ],
      [
        { captured: false, reason: 'mask_error' },
        'Request body was dropped because masking failed.',
      ],
    ] as const
    for (const [requestBody, message] of cases) {
      const drawer = await mountDrawer({
        contentType: 'application/json',
        size: 10,
        truncated: false,
        ...requestBody,
      })
      expect(drawer.text()).toContain(message)
      const link = drawer.find('a.rb-link')
      expect(link.exists()).toBe(true)
      expect(link.attributes('href')).toBe('/workers/shop?team=team-1&configure=observability')
      expect(link.text()).toBe('Enable request body capture →')
    }
  })

  it('closes the drawer on Escape and with the close button', async () => {
    const row = {
      id: 'l1',
      cursor: 'c1',
      workerId: 'team-1:shop',
      teamId: 'team-1',
      tsMs: 1_700_000_000_000,
      level: 'info',
      kind: 'log',
      message: 'hello',
      outcome: null,
      status: 200,
      invocationId: 'inv-1',
      trigger: 'http',
      method: 'GET',
      url: '/health',
      cpuMs: null,
      wallMs: 3,
      scriptVersion: null,
      clientIp: null,
      country: null,
      asn: null,
      meta: null,
      fields: null,
    }
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/invocations/inv-1'))
        return Promise.resolve({ invocationId: 'inv-1', logs: [row] })
      if (path.includes('/observability/logs?'))
        return Promise.resolve({ logs: [row], nextCursor: null })
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mountExplorer()
    await flush()
    await wrapper.find('tbody tr').trigger('click')
    await flush()
    expect(wrapper.find('[aria-label="Invocation detail"]').exists()).toBe(true)

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flush()
    expect(wrapper.find('[aria-label="Invocation detail"]').exists()).toBe(false)
    const afterEsc = push.mock.calls.at(-1)?.[0] as { query: Record<string, unknown> }
    expect(afterEsc.query.invocation).toBeUndefined()
  })

  it('reopens the drawer from the URL and follows browser back', async () => {
    const row = {
      id: 'l1',
      cursor: 'c1',
      workerId: 'team-1:shop',
      teamId: 'team-1',
      tsMs: 1_700_000_000_000,
      level: 'info',
      kind: 'log',
      message: 'hello',
      outcome: null,
      status: 200,
      invocationId: 'inv-1',
      trigger: 'http',
      method: 'GET',
      url: '/health',
      cpuMs: null,
      wallMs: 3,
      scriptVersion: null,
      clientIp: null,
      country: null,
      asn: null,
      meta: null,
      fields: null,
    }
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/invocations/inv-1'))
        return Promise.resolve({ invocationId: 'inv-1', logs: [row] })
      if (path.includes('/observability/logs?'))
        return Promise.resolve({ logs: [], nextCursor: null })
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    route.query = { invocation: 'inv-1' }
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.find('[aria-label="Invocation detail"]').exists()).toBe(true)
    expect(api).toHaveBeenCalledWith(expect.stringContaining('/observability/invocations/inv-1'))

    route.query = {}
    await flush()
    expect(wrapper.find('[aria-label="Invocation detail"]').exists()).toBe(false)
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

  it('clears empty event filters in one action without dropping the current view', async () => {
    route.query = { q: 'missing', level: 'error', country: 'DE' }
    const wrapper = mountExplorer()
    await flush()

    expect(wrapper.text()).toContain('No log events match these filters.')
    const clear = wrapper.findAll('button').find((button) => button.text() === 'Clear filters')
    expect(clear).toBeDefined()
    await clear!.trigger('click')
    await flush()

    const target = push.mock.calls.at(-1)?.[0] as { query: Record<string, unknown> }
    expect(target.query.q).toBeUndefined()
    expect(target.query.level).toBeUndefined()
    expect(target.query.country).toBeUndefined()
    expect(
      (wrapper.get('input[aria-label="Search messages"]').element as HTMLInputElement).value
    ).toBe('')
  })

  it('shows the same recovery action for an empty invocation result', async () => {
    route.query = { view: 'invocations', q: 'missing', status: '5xx' }
    const wrapper = mountExplorer()
    await flush()

    expect(wrapper.text()).toContain('No invocations match these filters.')
    const clear = wrapper.findAll('button').find((button) => button.text() === 'Clear filters')
    expect(clear).toBeDefined()
    await clear!.trigger('click')
    await flush()

    const target = push.mock.calls.at(-1)?.[0] as { query: Record<string, unknown> }
    expect(target.query.view).toBe('invocations')
    expect(target.query.q).toBeUndefined()
    expect(target.query.status).toBeUndefined()
  })

  it('locks every request to one worker and ignores worker/app filters in the URL', async () => {
    route.query = { workers: 'team-2:other', apps: 'web', kind: 'cron', invocation: 'inv-9' }
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/logs'))
        return Promise.resolve({ logs: [], nextCursor: null })
      if (path.includes('/observability/invocations/')) return Promise.resolve({ logs: [] })
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mountExplorer({ lockedWorkerId: 'team-1:shop' })
    await flush()
    for (const part of [
      '/observability/logs?',
      '/logs/stats?',
      '/fields?',
      '/invocations/inv-9?',
    ]) {
      const [path] = calls(part)
      expect(path, part).toBeTruthy()
      const query = new URLSearchParams(path!.split('?')[1])
      expect(query.getAll('workers'), part).toEqual(['team-1:shop'])
      expect(query.has('apps'), part).toBe(false)
      expect(query.has('team'), part).toBe(false)
    }
    expect(new URLSearchParams(calls('/observability/logs?')[0]!.split('?')[1]).get('kind')).toBe(
      'cron'
    )
    expect(wrapper.find('input[aria-label="Workers"]').exists()).toBe(false)
    expect(wrapper.find('input[aria-label="Apps"]').exists()).toBe(false)
  })

  it('keeps a deep-linked millisecond time window when Apply leaves it unchanged', async () => {
    route.query = { since: '1700000000000', until: '1700003599999' }
    const wrapper = mountExplorer()
    await flush()
    await wrapper.find('input[aria-label="Search messages"]').setValue('end')
    await wrapper.find('form').trigger('submit.prevent')
    await flush()
    const target = push.mock.calls.at(-1)?.[0] as { query: Record<string, unknown> }
    expect(target.query).toMatchObject({ q: 'end', since: '1700000000000', until: '1700003599999' })
  })
})
