import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import LogsExplorer from '~/components/observability/LogsExplorer.vue'
import { translate, useI18n } from '~/composables/useI18n'

enableAutoUnmount(afterEach)
vi.stubGlobal('computed', computed)
vi.stubGlobal('ref', ref)
vi.stubGlobal('watch', watch)
vi.stubGlobal('reactive', reactive)
vi.stubGlobal('onMounted', onMounted)
vi.stubGlobal('onBeforeUnmount', onBeforeUnmount)

const api = vi.fn()
const push = vi.fn()
const toastOk = vi.fn()
const toastErr = vi.fn()
const route = reactive({ path: '/observability/logs', query: {}, fullPath: '/observability/logs' })
vi.stubGlobal('consoleApi', api)
vi.stubGlobal('useToasts', () => ({ ok: toastOk, err: toastErr }))
vi.stubGlobal('useRoute', () => route)
vi.stubGlobal('useRouter', () => ({
  push,
  resolve: (value: { fullPath?: string }) => ({ fullPath: value.fullPath ?? '' }),
}))
const activeTeam = ref('team-1')
vi.stubGlobal('useTeamSelection', () => ({ activeTeam }))

const stubs = {
  UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
  UiBadge: { template: '<span><slot /></span>' },
  UiSegmented: { template: '<div><slot /></div>' },
  UiSegment: { template: '<button v-bind="$attrs"><slot /></button>' },
  UiSelect: { template: '<select v-bind="$attrs"><slot /></select>' },
  UiIcon: { template: '<i />' },
  UiSkeleton: { template: '<span data-skeleton />' },
  UiSkeletonRows: { template: '<tr data-skeleton-rows><td /></tr>' },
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

function logRow(overrides: Record<string, unknown> = {}) {
  return {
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
    invocationId: null,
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
    ...overrides,
  }
}

function buttonByText(wrapper: ReturnType<typeof mount>, text: string) {
  return wrapper.findAll('button').find((button) => button.text().trim() === text)
}

describe('observability logs URL state', () => {
  beforeEach(() => {
    route.query = {}
    activeTeam.value = 'team-1'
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
    expect(text).toContain('42 ms')
    expect(text).toContain('203.0.113.9')
    expect(text).toContain('DE · Berlin')
    expect(text).toContain('AS64500')
    expect(text).toContain('agent/1.0')
    expect(text).toContain('https://ref.test/')
    expect(text).toContain('v7')
    expect(text).toContain('No request body was captured for this invocation')
    expect(text).toContain('Enable request body capture')
  })

  describe('opening and closing the detail panel', () => {
    const request = logRow({ id: 'l1', tsMs: 1000, message: 'request row', invocationId: 'inv-1' })
    const line = logRow({ id: 'l2', tsMs: 2000, message: 'console row', invocationId: 'inv-1' })
    const other = logRow({ id: 'l3', tsMs: 3000, message: 'other row', invocationId: 'inv-2' })
    let settleDetail: { resolve: (value: unknown) => void; reject: (error: Error) => void }

    beforeEach(() => {
      let clock = 1_700_000_000_000
      vi.spyOn(Date, 'now').mockImplementation(() => (clock += 1000))
      push.mockImplementation((target: { query: Record<string, unknown> }) => {
        route.query = target.query
        return Promise.resolve()
      })
      api.mockImplementation((path: string) => {
        if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
        if (path.includes('/fields')) return Promise.resolve({ fields: [] })
        if (path.includes('/observability/invocations/'))
          return new Promise((resolve, reject) => (settleDetail = { resolve, reject }))
        if (path.includes('/observability/invocations?'))
          return Promise.resolve({ invocations: [], nextCursor: null })
        // The list is newest first.
        return Promise.resolve({ logs: [other, line, request], nextCursor: null })
      })
    })
    afterEach(() => vi.restoreAllMocks())

    const panel = (wrapper: ReturnType<typeof mount>) =>
      wrapper.find('[aria-label="Invocation detail"]')

    it('requests only the invocation, not the list and its chart again', async () => {
      const wrapper = mountExplorer()
      await flush()
      expect(calls('/observability/logs?')).toHaveLength(1)
      await wrapper.findAll('button.log-open')[1]!.trigger('click')
      await flush()
      expect(calls('/observability/invocations/inv-1')).toHaveLength(1)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      await flush()
      expect(panel(wrapper).exists()).toBe(false)
      expect(calls('/observability/logs?')).toHaveLength(1)
      expect(calls('/logs/stats')).toHaveLength(1)
    })

    it('still moves the default one-hour window when a filter changes', async () => {
      mountExplorer()
      await flush()
      route.query = { level: 'error' }
      await flush()
      route.query = { level: 'error', view: 'invocations' }
      await flush()
      const since = [...calls('/observability/logs?'), ...calls('/observability/invocations?')].map(
        (path) => Number(new URLSearchParams(path.split('?')[1]).get('since'))
      )
      expect(since).toHaveLength(3)
      expect(since[1]).toBeGreaterThan(since[0]!)
      expect(since[2]).toBeGreaterThan(since[1]!)
    })

    it('shows the rows the list already holds while the rest loads', async () => {
      const wrapper = mountExplorer()
      await flush()
      await wrapper.findAll('button.log-open')[1]!.trigger('click')
      await flush()
      const loading = panel(wrapper)
      expect(loading.text()).toMatch(/request row[\s\S]*console row/)
      expect(loading.text()).not.toContain('other row')
      expect(loading.find('[data-skeleton]').exists()).toBe(true)
      // Not known until the whole invocation is here.
      expect(loading.text()).not.toContain('No request body was captured')

      const earlier = logRow({ id: 'l0', tsMs: 500, message: 'older row', invocationId: 'inv-1' })
      settleDetail.resolve({ invocationId: 'inv-1', logs: [earlier, request, line] })
      await flush()
      expect(panel(wrapper).text()).toMatch(/older row[\s\S]*request row[\s\S]*console row/)
      expect(panel(wrapper).find('[data-skeleton]').exists()).toBe(false)
      expect(panel(wrapper).text()).toContain('No request body was captured')
    })

    it('does not call an invocation running before its outcome has loaded', async () => {
      request.status = null
      line.status = null
      const wrapper = mountExplorer()
      await flush()
      await wrapper.findAll('button.log-open')[1]!.trigger('click')
      await flush()
      expect(panel(wrapper).text()).not.toContain('running')
      settleDetail.resolve({ invocationId: 'inv-1', logs: [request, line] })
      await flush()
      expect(panel(wrapper).text()).toContain('running')
      request.status = 200
      line.status = 200
    })

    it('keeps the rows it has beside the error when the rest fails to load', async () => {
      const wrapper = mountExplorer()
      await flush()
      await wrapper.findAll('button.log-open')[1]!.trigger('click')
      await flush()
      settleDetail.reject(new Error('reader busy'))
      await flush()
      expect(panel(wrapper).find('[role="alert"]').text()).toContain('reader busy')
      expect(panel(wrapper).text()).toContain('console row')
      expect(panel(wrapper).text()).not.toContain('No request body was captured')
    })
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
    return wrapper.find('.inv-drawer')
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

  it('localizes a request body copy failure in the active locale', async () => {
    toastErr.mockReset()
    useI18n().setLocale('zh-CN')
    try {
      const drawer = await mountDrawer({
        contentType: 'application/json',
        size: 64,
        truncated: false,
        captured: true,
        body: JSON.stringify({ user: 'amy' }),
      })
      expect(drawer.exists()).toBe(true)
      const clipboard = Object.getOwnPropertyDescriptor(window.navigator, 'clipboard')
      try {
        const writeText = vi.fn().mockRejectedValue(new Error('clipboard denied'))
        Object.defineProperty(window.navigator, 'clipboard', {
          value: { writeText },
          configurable: true,
        })
        await buttonByText(
          drawer,
          translate('zh-CN', 'logsExplorer.requestBody.copyBody')
        )!.trigger('click')
        await flush()
        expect(writeText).toHaveBeenCalled()
        expect(toastErr).toHaveBeenCalledWith(translate('zh-CN', 'common.copyFailed'))
        expect(String(toastErr.mock.calls[0]![0])).not.toContain('Copy failed')
        expect(drawer.text()).toContain(translate('zh-CN', 'logsExplorer.requestBody.copyBody'))
        expect(drawer.text()).not.toContain(translate('zh-CN', 'common.copied'))
      } finally {
        if (clipboard) Object.defineProperty(window.navigator, 'clipboard', clipboard)
        else Reflect.deleteProperty(window.navigator, 'clipboard')
      }
    } finally {
      useI18n().setLocale('en')
    }
  })

  it('explains each not-captured reason with a worker settings link', async () => {
    const cases = [
      [
        { captured: false, reason: 'disabled' },
        'Request body capture is disabled for this Worker.',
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

  it('reloads structured field suggestions when the active team changes', async () => {
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) {
        const team = new URLSearchParams(path.split('?')[1]).get('team')
        return Promise.resolve({ fields: team === 'team-2' ? ['cacheStatus'] : ['oldField'] })
      }
      if (path.includes('/observability/logs?'))
        return Promise.resolve({ logs: [], nextCursor: null })
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.text()).toContain('fields.oldField')

    activeTeam.value = 'team-2'
    await flush()
    expect(calls('/fields')).toHaveLength(2)
    expect(calls('/fields').at(-1)).toContain('team=team-2')
    expect(wrapper.text()).toContain('fields.cacheStatus')
    expect(wrapper.text()).not.toContain('fields.oldField')
  })

  it('reloads structured field suggestions when the locked worker changes', async () => {
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) {
        const workers = new URLSearchParams(path.split('?')[1]).get('workers')
        return Promise.resolve({ fields: [workers === 'team-1:two' ? 'newWorker' : 'oldWorker'] })
      }
      if (path.includes('/observability/logs?'))
        return Promise.resolve({ logs: [], nextCursor: null })
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mountExplorer({ lockedWorkerId: 'team-1:one' })
    await flush()
    expect(wrapper.text()).toContain('fields.oldWorker')

    await wrapper.setProps({ lockedWorkerId: 'team-1:two' })
    await flush()
    expect(calls('/fields')).toHaveLength(2)
    expect(calls('/fields').at(-1)).toContain('workers=team-1%3Atwo')
    expect(wrapper.text()).toContain('fields.newWorker')
    expect(wrapper.text()).not.toContain('fields.oldWorker')
  })

  it('drops previous team suggestions when the fields reload fails', async () => {
    let fieldsCalls = 0
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) {
        fieldsCalls++
        if (fieldsCalls === 1) return Promise.resolve({ fields: ['oldField'] })
        return Promise.reject(new Error('fields down'))
      }
      if (path.includes('/observability/logs?'))
        return Promise.resolve({ logs: [], nextCursor: null })
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.text()).toContain('fields.oldField')

    activeTeam.value = 'team-2'
    await flush()
    expect(wrapper.text()).not.toContain('fields.oldField')
    expect(wrapper.text()).toContain("Couldn't load structured fields.")
  })

  it('ignores a late structured fields response for a previous team', async () => {
    let resolveFirst!: (value: unknown) => void
    let fieldsCalls = 0
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) {
        fieldsCalls++
        if (fieldsCalls === 1)
          return new Promise((resolve) => {
            resolveFirst = resolve
          })
        return Promise.resolve({ fields: ['newField'] })
      }
      if (path.includes('/observability/logs?'))
        return Promise.resolve({ logs: [], nextCursor: null })
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mountExplorer()
    await flush()
    activeTeam.value = 'team-2'
    await flush()
    expect(wrapper.text()).toContain('fields.newField')

    resolveFirst({ fields: ['staleField'] })
    await flush()
    expect(wrapper.text()).toContain('fields.newField')
    expect(wrapper.text()).not.toContain('fields.staleField')
  })

  it('ignores a slower response for an earlier filter', async () => {
    let resolveFirst!: (value: unknown) => void
    let logCalls = 0
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/logs?')) {
        logCalls++
        if (logCalls === 1)
          return new Promise((resolve) => {
            resolveFirst = resolve
          })
        return Promise.resolve({
          logs: [logRow({ id: 'new', message: 'new filter row' })],
          nextCursor: null,
        })
      }
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mountExplorer()
    await flush()
    route.query = { q: 'second' }
    await flush()
    expect(wrapper.text()).toContain('new filter row')

    resolveFirst({ logs: [logRow({ id: 'old', message: 'old filter row' })], nextCursor: null })
    await flush()
    expect(wrapper.text()).toContain('new filter row')
    expect(wrapper.text()).not.toContain('old filter row')
  })

  it('starts the rows and stats requests concurrently', async () => {
    const started: string[] = []
    let resolveRows!: (value: unknown) => void
    let resolveStats!: (value: unknown) => void
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) {
        started.push('stats')
        return new Promise((resolve) => {
          resolveStats = resolve
        })
      }
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/logs?')) {
        started.push('rows')
        return new Promise((resolve) => {
          resolveRows = resolve
        })
      }
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mountExplorer()
    await flush()

    expect(started).toHaveLength(2)
    expect(started).toEqual(expect.arrayContaining(['rows', 'stats']))

    resolveRows({ logs: [logRow({ message: 'concurrent row' })], nextCursor: null })
    await flush()
    expect(wrapper.text()).not.toContain('concurrent row')

    resolveStats({ buckets: [] })
    await flush()
    expect(wrapper.text()).toContain('concurrent row')
  })

  it('keeps loaded rows visible with a stale banner and Retry when a refresh fails', async () => {
    let phase = 0
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/logs?')) {
        if (phase === 1) return Promise.reject(new Error('logs down'))
        return Promise.resolve({
          logs: [
            logRow({
              id: `phase-${phase}`,
              message: phase === 0 ? 'loaded row' : 'refreshed row',
            }),
          ],
          nextCursor: null,
        })
      }
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.text()).toContain('loaded row')

    phase = 1
    await buttonByText(wrapper, 'Refresh')!.trigger('click')
    await flush()
    expect(wrapper.text()).toContain('loaded row')
    expect(wrapper.text()).toContain('showing the last loaded results')
    const alert = wrapper.find('[role="alert"]')
    expect(alert.exists()).toBe(true)
    expect(alert.text()).toContain('showing the last loaded results')

    phase = 2
    await buttonByText(wrapper, 'Retry')!.trigger('click')
    await flush()
    expect(wrapper.text()).toContain('refreshed row')
    expect(wrapper.text()).not.toContain('loaded row')
    expect(wrapper.text()).not.toContain('showing the last loaded results')
  })

  it('keeps loaded rows and stats when the rows refresh fails', async () => {
    route.query = { since: '1699999000000', until: '1700002000000' }
    let phase = 0
    const originalBucket = {
      startMs: 1_699_999_980_000,
      total: 2,
      groups: { info: 2 },
      levels: { info: 2 },
    }
    const replacementBucket = {
      startMs: 1_700_000_280_000,
      total: 9,
      groups: { error: 9 },
      levels: { error: 9 },
    }
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats'))
        return Promise.resolve({ buckets: [phase === 0 ? originalBucket : replacementBucket] })
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/logs?')) {
        if (phase === 1) return Promise.reject(new Error('logs down'))
        return Promise.resolve({ logs: [logRow({ message: 'original row' })], nextCursor: null })
      }
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.text()).toContain('original row')
    const originalHistogram = wrapper
      .findAll('[data-hist-bucket]')
      .map((bucket) => bucket.attributes('data-hist-bucket'))
    expect(originalHistogram).toHaveLength(1)

    phase = 1
    await buttonByText(wrapper, 'Refresh')!.trigger('click')
    await flush()
    expect(wrapper.text()).toContain('original row')
    expect(wrapper.text()).toContain('showing the last loaded results')
    expect(
      wrapper.findAll('[data-hist-bucket]').map((bucket) => bucket.attributes('data-hist-bucket'))
    ).toEqual(originalHistogram)
  })

  it('does not replace rows when the stats fetch fails', async () => {
    let phase = 0
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats'))
        return phase === 0
          ? Promise.resolve({ buckets: [] })
          : Promise.reject(new Error('stats down'))
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/logs?'))
        return Promise.resolve({
          logs: [
            logRow({
              id: `phase-${phase}`,
              message: phase === 0 ? 'original row' : 'unstated row',
            }),
          ],
          nextCursor: null,
        })
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.text()).toContain('original row')

    phase = 1
    await buttonByText(wrapper, 'Refresh')!.trigger('click')
    await flush()
    expect(wrapper.text()).toContain('original row')
    expect(wrapper.text()).not.toContain('unstated row')
    expect(wrapper.text()).toContain('showing the last loaded results')
  })

  it('marks a refresh over loaded rows as loading until it settles', async () => {
    let resolveRefresh!: (value: unknown) => void
    let phase = 0
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/logs?')) {
        if (phase === 1)
          return new Promise((resolve) => {
            resolveRefresh = resolve
          })
        return Promise.resolve({
          logs: [logRow({ message: phase === 0 ? 'loaded row' : 'refreshed row' })],
          nextCursor: null,
        })
      }
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.text()).toContain('loaded row')
    expect(wrapper.text()).not.toContain('Loading…')

    phase = 1
    await buttonByText(wrapper, 'Refresh')!.trigger('click')
    await flush()
    expect(wrapper.text()).toContain('Loading…')
    expect(wrapper.text()).toContain('loaded row')

    resolveRefresh({ logs: [logRow({ id: 'l2', message: 'refreshed row' })], nextCursor: null })
    await flush()
    expect(wrapper.text()).toContain('refreshed row')
    expect(wrapper.text()).not.toContain('Loading…')
  })

  it('shows Load older only for the active view cursor', async () => {
    const invocation = {
      invocationId: 'inv-1',
      workerId: 'team-1:shop',
      teamId: 'team-1',
      startedAtMs: 1_700_000_000_000,
      finishedAtMs: 1_700_000_000_042,
      trigger: 'http',
      method: 'GET',
      url: '/health',
      status: 200,
      outcome: 'ok',
      cpuMs: 7,
      wallMs: 42,
      scriptVersion: 'v7',
      clientIp: null,
      country: null,
      asn: null,
      logCount: 1,
      exceptions: 0,
    }
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/invocations?'))
        return Promise.resolve({ invocations: [invocation], nextCursor: null })
      if (path.includes('/observability/logs?'))
        return Promise.resolve({ logs: [logRow()], nextCursor: 'events-cursor' })
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mountExplorer()
    await flush()
    expect(buttonByText(wrapper, 'Load older')).toBeDefined()

    route.query = { view: 'invocations' }
    await flush()
    expect(buttonByText(wrapper, 'Load older')).toBeUndefined()
  })

  it('shows Retry instead of the empty state when the first load fails', async () => {
    let fail = true
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/logs?')) {
        if (fail) return Promise.reject(new Error('logs down'))
        return Promise.resolve({
          logs: [logRow({ message: 'recovered row' })],
          nextCursor: null,
        })
      }
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.text()).toContain("Couldn't load logs.")
    expect(wrapper.text()).toContain('logs down')
    expect(wrapper.text()).not.toContain('No log events match these filters.')

    fail = false
    await buttonByText(wrapper, 'Retry')!.trigger('click')
    await flush()
    expect(wrapper.text()).toContain('recovered row')
    expect(wrapper.text()).not.toContain("Couldn't load logs.")
  })

  it('exposes truncated message text through the title', async () => {
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/logs?'))
        return Promise.resolve({
          logs: [
            logRow({ id: 'plain', message: 'a very long plain message', invocationId: null }),
            logRow({
              id: 'linked',
              message: 'a very long linked message',
              invocationId: 'inv-1',
            }),
          ],
          nextCursor: null,
        })
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mountExplorer()
    await flush()
    const plain = wrapper.findAll('div').find((div) => div.text() === 'a very long plain message')
    expect(plain?.attributes('title')).toBe('a very long plain message')
    expect(wrapper.get('button.log-open').attributes('title')).toBe('a very long linked message')
  })

  it('reflects the default last-hour window when Since is unset', async () => {
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.get('[data-testid="logs-default-since"]').text()).toContain('last hour')

    route.query = { since: '1700000000000' }
    await flush()
    expect(wrapper.find('[data-testid="logs-default-since"]').exists()).toBe(false)
  })

  it('offers Retry with an alert for a failed invocation load', async () => {
    const row = logRow({ invocationId: 'inv-1', message: 'boom' })
    let attempts = 0
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/invocations/inv-1')) {
        attempts++
        if (attempts === 1) return Promise.reject(new Error('invocation down'))
        return Promise.resolve({ logs: [row] })
      }
      if (path.includes('/observability/logs?'))
        return Promise.resolve({ logs: [row], nextCursor: null })
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mountExplorer()
    await flush()
    await wrapper.get('button.log-open').trigger('click')
    await flush()

    const drawer = wrapper.find('[aria-label="Invocation detail"]')
    expect(drawer.exists()).toBe(true)
    const alert = drawer.find('[role="alert"]')
    expect(alert.exists()).toBe(true)
    expect(alert.text()).toContain('invocation down')
    const retry = drawer.findAll('button').find((button) => button.text().trim() === 'Retry')
    expect(retry).toBeDefined()
    await retry!.trigger('click')
    await flush()

    expect(attempts).toBe(2)
    expect(drawer.find('[role="alert"]').exists()).toBe(false)
    expect(drawer.text()).toContain('boom')
  })

  it('ignores a late failure from a previous invocation', async () => {
    let rejectFirst!: (error: Error) => void
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/invocations/inv-1'))
        return new Promise((_resolve, reject) => {
          rejectFirst = reject
        })
      if (path.includes('/observability/invocations/inv-2'))
        return Promise.resolve({
          logs: [logRow({ id: 'l2', invocationId: 'inv-2', message: 'second invocation log' })],
        })
      if (path.includes('/observability/logs?'))
        return Promise.resolve({ logs: [], nextCursor: null })
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    route.query = { invocation: 'inv-1' }
    const wrapper = mountExplorer()
    await flush()
    route.query = { invocation: 'inv-2' }
    await flush()

    const drawer = wrapper.find('[aria-label="Invocation detail"]')
    expect(drawer.text()).toContain('second invocation log')

    rejectFirst(new Error('first invocation failed'))
    await flush()
    expect(drawer.text()).toContain('second invocation log')
    expect(drawer.text()).not.toContain('first invocation failed')
    expect(drawer.find('[role="alert"]').exists()).toBe(false)
  })

  it('traps focus in the drawer and returns it to the opener on close', async () => {
    const row = logRow({ invocationId: 'inv-1', message: 'boom' })
    let attempts = 0
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      if (path.includes('/observability/invocations/inv-1')) {
        attempts++
        if (attempts === 1) return Promise.reject(new Error('invocation down'))
        return Promise.resolve({ logs: [row] })
      }
      if (path.includes('/observability/logs?'))
        return Promise.resolve({ logs: [row], nextCursor: null })
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
    const wrapper = mount(LogsExplorer, {
      attachTo: document.body,
      global: { components: stubs },
    })
    await flush()
    const opener = wrapper.get('button.log-open')
    ;(opener.element as HTMLElement).focus()
    await opener.trigger('click')
    await flush()

    const drawerEl = wrapper.find('[aria-label="Invocation detail"]').element as HTMLElement
    expect(drawerEl.contains(document.activeElement)).toBe(true)

    // Retrying unmounts the Retry button; focus must stay inside the drawer.
    const retry = Array.from(drawerEl.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Retry'
    )!
    retry.focus()
    retry.click()
    await flush()
    expect(attempts).toBe(2)
    expect(drawerEl.textContent).toContain('boom')
    expect(drawerEl.contains(document.activeElement)).toBe(true)
    const focusables = Array.from(
      drawerEl.querySelectorAll<HTMLElement>('button:not([disabled]), a[href]')
    )
    expect(focusables.length).toBeGreaterThan(0)
    const last = focusables.at(-1)!
    last.focus()
    expect(document.activeElement).toBe(last)
    last.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    )
    expect(document.activeElement).toBe(focusables[0])

    await buttonByText(wrapper, 'Close')!.trigger('click')
    await flush()
    expect(wrapper.find('[aria-label="Invocation detail"]').exists()).toBe(false)
    expect(document.activeElement).toBe(opener.element)
  })
})

describe('observability logs loading states', () => {
  const never = () => new Promise(() => {})
  beforeEach(() => {
    route.query = {}
    activeTeam.value = 'team-1'
    api.mockReset()
    push.mockReset().mockResolvedValue(undefined)
  })

  it('shows placeholders instead of empty states until the first response', async () => {
    api.mockImplementation(never)
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.find('[data-skeleton-rows]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="volume-skeleton"]').exists()).toBe(true)
    expect(wrapper.find('aside [data-skeleton]').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('No events in the selected window')
    expect(wrapper.text()).not.toContain('No structured fields seen')
    expect(wrapper.text()).not.toContain('No log events match')
  })

  it('shows placeholder rows in the invocations view', async () => {
    route.query = { view: 'invocations' }
    api.mockImplementation(never)
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.find('[data-skeleton-rows]').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('No invocations match')
  })

  it('reports failed volume and fields requests instead of claiming they are empty', async () => {
    api.mockImplementation(() => Promise.reject(new Error('down')))
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.find('[data-skeleton-rows]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Log volume is unavailable.')
    expect(wrapper.text()).toContain("Couldn't load structured fields.")
    expect(wrapper.text()).not.toContain('No events in the selected window')
    expect(wrapper.text()).not.toContain('No structured fields seen')
  })

  it('stops the drawer placeholder when an invocation has no logs', async () => {
    route.query = { invocation: 'inv-1' }
    let resolveInvocation!: (value: unknown) => void
    api.mockImplementation((path: string) =>
      path.includes('/invocations/inv-1')
        ? new Promise((resolve) => (resolveInvocation = resolve))
        : never()
    )
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.find('[role="dialog"] [data-skeleton]').exists()).toBe(true)
    resolveInvocation({ logs: [] })
    await flush()
    expect(wrapper.find('[role="dialog"] [data-skeleton]').exists()).toBe(false)
    expect(wrapper.text()).toContain('No logs were recorded for this invocation.')
  })

  it('asks for buckets that suit the window', async () => {
    api.mockImplementation(never)
    mountExplorer()
    await flush()
    expect(calls('/logs/stats')[0]).toContain('interval=60000')
    route.query = { since: '1700000000000', until: '1700604800000' }
    await flush()
    expect(calls('/logs/stats').at(-1)).toContain('interval=7200000')
  })
})

describe('observability logs structured filters', () => {
  beforeEach(() => {
    route.query = {}
    api.mockReset()
    push.mockReset().mockResolvedValue(undefined)
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) return Promise.resolve({ fields: ['cacheStatus'] })
      if (path.includes('/observability/logs'))
        return Promise.resolve({ logs: [], nextCursor: null })
      return Promise.resolve({ invocations: [], nextCursor: null })
    })
  })

  it('reads and writes the structured path filter', async () => {
    route.query = { level: 'error', path: '/api/items', status: '5xx' }
    const wrapper = mountExplorer()
    await flush()
    const logCall = calls('/observability/logs?')[0]!
    const query = new URLSearchParams(logCall.split('?')[1])
    expect(query.get('level')).toBe('error')
    expect(query.get('path')).toBe('/api/items')
    expect(query.get('status')).toBe('5xx')

    await wrapper.get('input[aria-label="Path"]').setValue('/checkout')
    await wrapper.get('form').trigger('submit.prevent')
    await flush()
    const target = push.mock.calls.at(-1)?.[0] as { query: Record<string, unknown> }
    expect(target.query.path).toBe('/checkout')
    expect(target.query.level).toBe('error')
    expect(target.query.status).toBe('5xx')

    await wrapper.get('input[aria-label="Path"]').setValue('')
    await wrapper.get('form').trigger('submit.prevent')
    await flush()
    const cleared = push.mock.calls.at(-1)?.[0] as { query: Record<string, unknown> }
    expect(cleared.query.path).toBeUndefined()
  })

  it('localizes the level options instead of showing raw protocol values', async () => {
    const wrapper = mountExplorer()
    await flush()
    useI18n().setLocale('zh-CN')
    await flush()
    try {
      const options = wrapper
        .get(`select[aria-label="${translate('zh-CN', 'logsExplorer.level')}"]`)
        .findAll('option')
      expect(options.map((option) => option.text())).toContain(
        translate('zh-CN', 'common.logLevel.error')
      )
      expect(options.map((option) => option.text())).not.toContain('error')
    } finally {
      useI18n().setLocale('en')
    }
  })

  it('keeps the where clause in a collapsed advanced section that opens from the field picker', async () => {
    const wrapper = mountExplorer()
    await flush()
    const advanced = wrapper.get('details.logs-advanced')
    expect(advanced.attributes('open')).toBeUndefined()
    expect(advanced.get('summary').text()).toBe('Advanced')
    expect(advanced.find('input.logs-where').exists()).toBe(true)

    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'fields.cacheStatus')!
      .trigger('click')
    expect((advanced.element as HTMLDetailsElement).open).toBe(true)
    expect((advanced.get('input.logs-where').element as HTMLInputElement).value).toBe(
      'fields.cacheStatus = '
    )
  })

  it('opens the advanced section immediately for a deep-linked where clause', async () => {
    route.query = { where: 'outcome = exceededCpu' }
    const wrapper = mountExplorer()
    await flush()
    expect(wrapper.get('details.logs-advanced').attributes('open')).toBeDefined()
    expect((wrapper.get('input.logs-where').element as HTMLInputElement).value).toBe(
      'outcome = exceededCpu'
    )
  })

  it('spans the advanced filter section across the whole filter grid', () => {
    const source = readFileSync(
      join(process.cwd(), 'app/components/observability/LogsExplorer.vue'),
      'utf8'
    )
    expect(source).toContain('class="logs-advanced"')
    expect(source).toMatch(/\.logs-advanced \{\s*grid-column: 1 \/ -1;/)
  })
})

describe('observability logs client IP hint', () => {
  beforeEach(() => {
    route.query = { view: 'events' }
    activeTeam.value = 'team-1'
    api.mockReset()
    api.mockImplementation((path: string) => {
      if (path.includes('/logs/stats')) return Promise.resolve({ buckets: [] })
      if (path.includes('/fields')) return Promise.resolve({ fields: [] })
      return Promise.resolve({ logs: [], cursor: null })
    })
  })

  it('keeps the cell configuration syntax out of the member tip and behind admin details', async () => {
    const member = mountExplorer()
    await flush()
    const tip = member.get('[data-operator-setup]')
    expect(tip.text()).toContain(
      'IP and country are available only when this installation enables client IP capture.'
    )
    expect(tip.get('[data-operator-docs-link]').attributes('href')).toBe(
      'https://docs.openflare.app/guides/console-setup/#logs-client-ip'
    )
    expect(tip.text()).not.toContain('[ingress.clientIp]')
    expect(tip.find('[data-operator-admin-details]').exists()).toBe(false)
    member.unmount()

    vi.stubGlobal('useConsoleAuth', () => ({
      principal: ref({ kind: 'admin', login: 'admin' }),
      legacyBasicAuth: ref(false),
    }))
    const admin = mountExplorer()
    await flush()
    expect(admin.get('[data-operator-admin-details]').text()).toContain('[ingress.clientIp]')
  })
})
