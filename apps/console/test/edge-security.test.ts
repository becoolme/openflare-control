import { mount, flushPromises } from '@vue/test-utils'
import { ref, watch, computed } from 'vue'
import { it, expect, vi, afterEach } from 'vitest'
import EdgeSecurity from '~/components/EdgeSecurity.vue'
import Button from '~/components/ui/Button.vue'

afterEach(() => vi.unstubAllGlobals())
it('keeps team rules read-only and creates a simulated limit on one HTTP port', async () => {
  for (const [k, v] of Object.entries({ ref, watch, computed })) vi.stubGlobal(k, v)
  vi.stubGlobal('useConsoleAuth', () => ({
    principal: ref({ kind: 'admin' }),
    legacyBasicAuth: ref(false),
  }))
  vi.stubGlobal('useAction', () => ({
    pending: ref(false),
    error: ref(null),
    run: (fn: () => unknown) => fn(),
  }))
  const inherited = {
    id: 'base',
    name: 'Team rule',
    action: 'block',
    enabled: true,
    resource: '',
    host: '',
    port: '',
    groups: [],
    simulate: false,
    rate: 60,
    period: 60,
    burst: 1,
  }
  const view = {
    revision: 4,
    lists: [],
    events: [],
    resources: [{ id: 'app-1', kind: 'App', name: 'demo', ports: ['web'], hosts: [], cell: 'a' }],
    rules: [inherited, { ...inherited, resource: 'other', name: 'Elsewhere' }],
  }
  const api = vi.fn().mockResolvedValue(view)
  vi.stubGlobal('consoleApi', api)
  const w = mount(EdgeSecurity, {
    props: { team: 'alpha', resource: 'app-1' },
    global: { components: { UiButton: Button }, stubs: { UiBadge: true } },
  })
  await flushPromises()
  expect(w.text()).toContain('Inherited from team')
  expect(w.text()).not.toContain('Elsewhere')
  expect(w.text()).not.toContain('Edit')
  await w
    .findAll('button')
    .find((b) => b.text() === 'Rate limiting')!
    .trigger('click')
  await w
    .findAll('button')
    .find((b) => b.text().includes('New rule'))!
    .trigger('click')
  await w.get('input[maxlength="80"]').setValue('Test')
  await w.get('select').setValue('web')
  await w.get('form').trigger('submit')
  await flushPromises()
  expect(api.mock.calls[1]?.[1]).toMatchObject({
    method: 'PUT',
    body: {
      revision: 4,
      rules: [
        inherited,
        view.rules[1],
        { resource: 'app-1', port: 'web', action: 'limit', simulate: true },
      ],
    },
  })
  w.unmount()
})

it('discards stale team responses, filters app ports by host and clears data on permission loss', async () => {
  for (const [key, val] of Object.entries({ ref, watch, computed })) vi.stubGlobal(key, val)
  const principal = ref({ kind: 'admin' })
  vi.stubGlobal('useConsoleAuth', () => ({ principal, legacyBasicAuth: ref(false) }))
  vi.stubGlobal('useAction', () => ({ pending: ref(false), error: ref(null) }))
  let resolveOld!: (view: unknown) => void
  const old = new Promise((resolve) => {
    resolveOld = resolve
  })
  const view = {
    revision: 1,
    lists: [],
    events: [],
    resources: [{ id: 'app', hosts: ['a.example', 'b.example'], ports: ['web', 'api'] }],
    rules: ['web', 'api'].map((port) => ({
      id: port,
      name: 'Rule ' + port,
      action: 'block',
      resource: 'app',
      port,
      enabled: true,
    })),
  }
  const api = vi.fn().mockReturnValueOnce(old).mockResolvedValue(view)
  vi.stubGlobal('consoleApi', api)
  const w = mount(EdgeSecurity, {
    props: {
      team: 'old',
      resource: 'app',
      hostname: 'a.example',
      domains: [
        { hostname: 'a.example', portName: 'web' },
        { hostname: 'b.example', portName: 'api' },
      ],
    },
    global: { components: { UiButton: Button }, stubs: { UiBadge: true } },
  })
  await w.setProps({ team: 'new' })
  await flushPromises()
  expect(api).toHaveBeenLastCalledWith('/api/v1/teams/new/edge-security')
  resolveOld({ ...view, rules: [] })
  await flushPromises()
  expect(w.text()).toContain('Rule web')
  expect(w.text()).not.toContain('Rule api')
  await w.setProps({ hostname: 'b.example' })
  expect(w.text()).toContain('Rule api')
  expect(w.text()).not.toContain('Rule web')
  principal.value = { kind: 'member' }
  await flushPromises()
  expect(w.find('button').exists()).toBe(false)
  expect(w.text()).not.toContain('Rule api')
  expect(api).toHaveBeenCalledTimes(2)
  w.unmount()
})

it('shows the server error and keeps the list form open when a CIDR is rejected', async () => {
  for (const [key, val] of Object.entries({ ref, watch, computed })) vi.stubGlobal(key, val)
  vi.stubGlobal('useConsoleAuth', () => ({
    principal: ref({ kind: 'admin' }),
    legacyBasicAuth: ref(false),
  }))
  const error = ref<string | null>(null)
  const run = vi.fn(async (fn: () => Promise<unknown>) => {
    try {
      return await fn()
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
      return undefined
    }
  })
  vi.stubGlobal('useAction', () => ({ pending: ref(false), error, run }))
  const view = { revision: 1, rules: [], lists: [], events: [], resources: [] }
  const api = vi
    .fn()
    .mockResolvedValueOnce(view)
    .mockRejectedValueOnce(
      new Error(
        'Invalid request: Invalid IP network: use a canonical CIDR without host bits or IPv4-mapped IPv6'
      )
    )
  vi.stubGlobal('consoleApi', api)
  const w = mount(EdgeSecurity, {
    props: { team: 'alpha' },
    global: { components: { UiButton: Button }, stubs: { UiBadge: true } },
  })
  await flushPromises()
  await w
    .findAll('button')
    .find((b) => b.text().includes('IP lists'))!
    .trigger('click')
  await w
    .findAll('button')
    .find((b) => b.text().includes('New list'))!
    .trigger('click')
  await w.get('input[maxlength="80"]').setValue('Office')
  await w.get('textarea').setValue('192.0.2.5/24')
  await w.get('form').trigger('submit')
  await flushPromises()
  expect(run).toHaveBeenCalledTimes(1)
  expect(api.mock.calls[1]?.[1]).toMatchObject({
    method: 'PUT',
    body: { revision: 1, rules: [], lists: [{ name: 'Office', entries: ['192.0.2.5/24'] }] },
  })
  expect(w.get('[role="alert"]').text()).toContain('Invalid IP network')
  expect((w.get('textarea').element as HTMLTextAreaElement).value).toBe('192.0.2.5/24')
  w.unmount()
})
