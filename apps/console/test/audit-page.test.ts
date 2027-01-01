import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { computed, onMounted, reactive, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AuditPage from '~/pages/audit.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import UiErrorState from '~/components/ui/ErrorState.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'
import {
  auditActorLabel,
  auditFiltersFromQuery,
  auditOutcomeTone,
  auditQuery,
  auditResourceLabel,
  auditRouteQuery,
  auditSuggestions,
} from '~/utils/audit'
import type { AuditEvent } from '~/utils/audit'
import { NAV_SETTINGS } from '~/utils/nav'
import { ALL_NAV_ICONS } from '~/utils/localIcons'

// Pages from earlier tests would otherwise follow the shared route stub.
enableAutoUnmount(afterEach)

const event = (id: string, overrides: Partial<AuditEvent> = {}): AuditEvent => ({
  id,
  occurredAt: '2026-12-01T10:00:00.000Z',
  actor: { kind: 'member', id: 'alice' },
  teamId: 'acme',
  action: 'worker.secret.set',
  resource: { kind: 'worker.secret', id: 'cell-1/app/API_TOKEN' },
  outcome: 'success',
  requestId: 'req-1',
  sourceIp: '203.0.113.7',
  details: { method: 'PUT', status: 200 },
  ...overrides,
})

describe('audit utils', () => {
  it('builds list and export queries from filters', () => {
    expect(auditQuery({})).toBe('')
    expect(auditQuery({ team: ' acme ', action: 'api_key.', actor: '', outcome: 'denied' })).toBe(
      '?team=acme&action=api_key.*&outcome=denied'
    )
    expect(auditQuery({ resource: 'mcp_access_request:abc' })).toBe(
      '?resource=mcp_access_request%3Aabc'
    )
    expect(auditQuery({ outcome: 'bogus' })).toBe('')
    const q = new URLSearchParams(
      auditQuery(
        { since: '2026-12-01T00:00:00Z', until: 'not a date' },
        { cursor: '42', limit: 100, format: 'csv' }
      ).slice(1)
    )
    expect(Object.fromEntries(q)).toEqual({
      since: '2026-12-01T00:00:00.000Z',
      cursor: '42',
      limit: '100',
      format: 'csv',
    })
  })

  it('labels actors, resources and outcomes', () => {
    expect(auditActorLabel({ kind: 'admin', id: 'master' })).toBe('admin:master')
    expect(auditActorLabel({ kind: 'api_key', id: '' })).toBe('api_key')
    expect(auditResourceLabel(event('1'))).toBe('worker.secret cell-1/app/API_TOKEN')
    expect(auditResourceLabel(event('1', { resource: { kind: '', id: '' } }))).toBe('—')
    expect(auditOutcomeTone('success')).toBe('ok')
    expect(auditOutcomeTone('denied')).toBe('warn')
    expect(auditOutcomeTone('failed')).toBe('err')
  })

  it('round-trips filters through the page query string', () => {
    expect(auditRouteQuery({ team: ' acme ', action: '', outcome: 'denied' })).toEqual({
      team: 'acme',
      outcome: 'denied',
    })
    expect(auditFiltersFromQuery({ team: 'acme', actor: ['a', 'b'], other: 'x' })).toEqual({
      since: '',
      until: '',
      team: 'acme',
      action: '',
      actor: '',
      resource: '',
      outcome: '',
    })
  })

  it('suggests filter values from the patterns and the loaded events', () => {
    const s = auditSuggestions([
      event('1'),
      event('2', {
        teamId: null,
        actor: { kind: 'api_key', id: 'k1' },
        action: 'api_key.create',
        resource: { kind: 'api_key', id: '' },
      }),
    ])
    expect(s.team).toEqual(['acme'])
    expect(s.action).toEqual(
      expect.arrayContaining([
        'security.*',
        'worker.*',
        'worker.secret.*',
        'worker.secret.set',
        'api_key.*',
        'api_key.create',
      ])
    )
    expect(s.actor).toEqual(expect.arrayContaining(['member', 'member:alice', 'api_key:k1']))
    expect(s.resource).toEqual(['api_key', 'worker.secret', 'worker.secret:cell-1/app/API_TOKEN'])
    expect(auditSuggestions([], 2).action).toHaveLength(2)
  })

  it('has a footer nav entry with an icon', () => {
    expect(NAV_SETTINGS.find((item) => item.key === 'Audit')).toMatchObject({ to: '/audit' })
    expect(ALL_NAV_ICONS.Audit).toBeTruthy()
  })
})

describe('audit page', () => {
  const api = vi.fn()
  const download = vi.fn()
  // The route the page reads and the router it writes to share one query,
  // as in the app: replace() changes what route.query returns.
  const route = reactive<{ query: Record<string, unknown> }>({ query: {} })
  const replaceRoute = vi.fn(async ({ query }: { query: Record<string, string> }) => {
    route.query = query
  })
  beforeEach(() => {
    api.mockReset()
    download.mockReset()
    replaceRoute.mockClear()
    route.query = {}
    for (const [name, value] of Object.entries({
      computed,
      ref,
      reactive,
      onMounted,
      definePageMeta: () => undefined,
      consoleApi: api,
      useRoute: () => route,
      useRouter: () => ({ replace: replaceRoute }),
      stepUpDownload: download,
    }))
      vi.stubGlobal(name, value)
  })
  afterEach(() => vi.unstubAllGlobals())

  const mountPage = () =>
    mount(AuditPage, {
      global: { components: { UiBadge, UiButton, UiErrorState, UiErrorInline } },
    })

  it('lists events, expands details and pages with the cursor', async () => {
    api
      .mockResolvedValueOnce({
        events: [event('9'), event('8', { outcome: 'denied' })],
        nextCursor: '8',
      })
      .mockResolvedValueOnce({
        events: [event('7', { action: 'api_key.create' })],
        nextCursor: null,
      })
    const page = mountPage()
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/audit-events?limit=100')
    const rows = page.findAll('.audit-row')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.text()).toContain('member:alice')
    expect(rows[0]!.text()).toContain('worker.secret.set')
    expect(rows[1]!.find('.badge').classes()).toContain('b-warn')

    const toggle = rows[0]!.get('.audit-row-toggle')
    expect(toggle.attributes('type')).toBe('button')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(toggle.attributes('aria-controls')).toBeUndefined()
    expect(toggle.attributes('aria-label')).toBe('Expand audit event 9')
    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    const detail = page.get('.audit-detail')
    expect(toggle.attributes('aria-controls')).toBe(detail.attributes('id'))
    expect(toggle.attributes('aria-label')).toBe('Collapse audit event 9')
    expect(detail.text()).toContain('"status": 200')
    expect(detail.text()).toContain('req-1')

    await page.find('[data-more]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenLastCalledWith('/api/v1/audit-events?cursor=8&limit=100')
    expect(page.findAll('.audit-row')).toHaveLength(3)
    expect(page.find('[data-more]').exists()).toBe(false)
  })

  it('keeps loaded events visible when loading more fails', async () => {
    api
      .mockResolvedValueOnce({ events: [event('9'), event('8')], nextCursor: '8' })
      .mockRejectedValueOnce(new Error('append failed'))
    const page = mountPage()
    await flushPromises()
    expect(page.findAll('.audit-row')).toHaveLength(2)

    await page.find('[data-more]').trigger('click')
    await flushPromises()
    expect(page.findAll('.audit-row')).toHaveLength(2)
    expect(page.text()).toContain('worker.secret.set')
    expect(page.find('[role="alert"]').text()).toContain('append failed')
    expect(page.find('[data-more]').exists()).toBe(true)
  })

  it('applies filters to the query and the export links', async () => {
    api.mockResolvedValue({ events: [], nextCursor: null })
    const page = mountPage()
    await flushPromises()
    expect(page.text()).toContain('No audit events match')
    await page.find('input[name="team"]').setValue('acme')
    await page.find('input[name="action"]').setValue('api_key.*')
    await page.find('form').trigger('submit')
    await flushPromises()
    expect(api).toHaveBeenLastCalledWith(
      '/api/v1/audit-events?team=acme&action=api_key.*&limit=100'
    )
    // Exports go through the step-up aware download, not a bare link.
    expect(page.find('[data-export="csv"]').attributes('href')).toBeUndefined()
    download.mockResolvedValue(undefined)
    await page.find('[data-export="csv"]').trigger('click')
    await flushPromises()
    expect(download).toHaveBeenLastCalledWith(
      '/api/v1/audit-events?team=acme&action=api_key.*&format=csv',
      'audit-events.csv'
    )
    await page.find('[data-export="json"]').trigger('click')
    await flushPromises()
    expect(download.mock.lastCall![0]).toContain('format=json')
  })

  it('shows an export that was refused or cancelled', async () => {
    api.mockResolvedValue({ events: [], nextCursor: null })
    download.mockRejectedValue(
      new Error('Not confirmed: Read or export the audit log was cancelled.')
    )
    const page = mountPage()
    await flushPromises()
    await page.find('[data-export="csv"]').trigger('click')
    await flushPromises()
    expect(page.find('[role="alert"]').text()).toContain('was cancelled')
  })

  it('starts from review-link query parameters', async () => {
    route.query = {
      action: 'mcp.access_request',
      resource: 'mcp_access_request:0123456789abcdef',
    }
    api.mockResolvedValue({ events: [], nextCursor: null })
    const page = mountPage()
    await flushPromises()
    expect(api).toHaveBeenCalledWith(
      '/api/v1/audit-events?action=mcp.access_request&resource=mcp_access_request%3A0123456789abcdef&limit=100'
    )
    expect(page.find('input[name="action"]').element.value).toBe('mcp.access_request')
    expect(page.find('input[name="resource"]').element.value).toBe(
      'mcp_access_request:0123456789abcdef'
    )
  })

  it('ignores a stale load that resolves after Clear started a newer one', async () => {
    const pending: {
      resolve: (page: { events: AuditEvent[]; nextCursor: string | null }) => void
    }[] = []
    api.mockImplementation(
      () =>
        new Promise<{ events: AuditEvent[]; nextCursor: string | null }>((resolve) => {
          pending.push({ resolve })
        })
    )
    const page = mountPage()
    // Load #1 (initial mount) is in flight. Clear starts load #2, and the
    // stale load #1 settling must not clear `pending` nor commit its page.
    const clear = page.findAll('button').find((b) => b.text() === 'Clear')!
    await clear.trigger('click')
    expect(pending).toHaveLength(2)
    pending[0]!.resolve({ events: [event('stale')], nextCursor: 'stale-cursor' })
    await flushPromises()
    expect(page.findAll('.audit-row')).toHaveLength(0)
    // Load #2 still runs, so Apply stays disabled.
    const apply = page.findAll('button').find((b) => b.text() === 'Apply')!
    expect((apply.element as HTMLButtonElement).disabled).toBe(true)

    pending[1]!.resolve({ events: [event('fresh')], nextCursor: 'fresh-cursor' })
    await flushPromises()
    const rows = page.findAll('.audit-row')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.text()).toContain('worker.secret.set')

    // Load-more extends the visible (cleared) filter's cursor, not the stale one.
    const more = page.find('[data-more]')
    expect(more.exists()).toBe(true)
    await more.trigger('click')
    expect(api).toHaveBeenLastCalledWith('/api/v1/audit-events?cursor=fresh-cursor&limit=100')
    pending[2]!.resolve({ events: [event('older')], nextCursor: null })
    await flushPromises()
    expect(page.findAll('.audit-row')).toHaveLength(2)
  })

  it('keeps the filters in the URL and follows Back', async () => {
    api.mockResolvedValue({ events: [event('9')], nextCursor: null })
    const page = mountPage()
    await flushPromises()
    expect(replaceRoute).not.toHaveBeenCalled()
    await page.find('input[name="action"]').setValue(' worker.* ')
    await page.find('form').trigger('submit')
    await flushPromises()
    expect(replaceRoute).toHaveBeenLastCalledWith({ query: { action: 'worker.*' } })
    // The URL change the page made itself does not load a second time.
    expect(api).toHaveBeenCalledTimes(2)

    // Back to the unfiltered URL: the form follows and the list reloads.
    route.query = {}
    await flushPromises()
    expect((page.find('input[name="action"]').element as HTMLInputElement).value).toBe('')
    expect(api).toHaveBeenCalledTimes(3)
    expect(api).toHaveBeenLastCalledWith('/api/v1/audit-events?limit=100')

    await page.find('input[name="team"]').setValue('acme')
    const clear = page.findAll('button').find((b) => b.text() === 'Clear')!
    await clear.trigger('click')
    await flushPromises()
    expect(replaceRoute).toHaveBeenCalledTimes(1)
  })

  it('offers values from the loaded events in the filter fields', async () => {
    api.mockResolvedValue({ events: [event('9')], nextCursor: null })
    const page = mountPage()
    await flushPromises()
    const options = (list: string) =>
      page.findAll(`[data-test="audit-suggest-${list}"] option`).map((o) => o.attributes('value'))
    expect(page.find('input[name="team"]').attributes('list')).toBe('audit-teams')
    expect(options('team')).toEqual(['acme'])
    expect(options('action')).toContain('worker.secret.*')
    expect(options('actor')).toContain('member:alice')
    expect(options('resource')).toContain('worker.secret:cell-1/app/API_TOKEN')
  })

  it('retries a first load that failed', async () => {
    api
      .mockRejectedValueOnce(new Error('plane down'))
      .mockResolvedValueOnce({ events: [event('9')], nextCursor: null })
    const page = mountPage()
    await flushPromises()
    expect(page.text()).toContain('plane down')
    await page
      .findAll('button')
      .find((b) => b.text() === 'Retry')!
      .trigger('click')
    await flushPromises()
    expect(page.findAll('.audit-row')).toHaveLength(1)
  })

  it('shows the plane error (non-master access is refused)', async () => {
    api.mockRejectedValue(new Error('The audit log requires the master admin token'))
    const page = mountPage()
    await flushPromises()
    expect(page.find('[role="alert"]').text()).toContain('master admin token')
  })
})
