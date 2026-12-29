import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mount, flushPromises } from '@vue/test-utils'
import { ref, watch, computed } from 'vue'
import { it, expect, vi, afterEach } from 'vitest'
import EdgeSecurity from '~/components/EdgeSecurity.vue'
import { dirtyGuardActive } from '~/composables/useDirtyGuard'
import { en } from '~/locales/en'
import { zhCN } from '~/locales/zh-CN'
import { useI18n } from '~/composables/useI18n'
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
    props: { section: 'firewall', team: 'alpha', resource: 'app-1' },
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
  expect(w.emitted('section')).toEqual([['limits']])
  await w.setProps({ section: 'limits' })
  await w
    .findAll('button')
    .find((b) => b.text().includes('New rule'))!
    .trigger('click')
  expect(dirtyGuardActive.value).toBe(false)
  await w.get('input[maxlength="80"]').setValue('Test')
  expect(dirtyGuardActive.value).toBe(true)
  await w.get('select').setValue('web')
  await w.get('form').trigger('submit')
  await flushPromises()
  expect(dirtyGuardActive.value).toBe(false)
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

it('labels path templates with the canonical matching warning in the chooser and editor', async () => {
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
  const api = vi.fn().mockResolvedValue(securityView())
  vi.stubGlobal('consoleApi', api)
  const w = mount(EdgeSecurity, {
    props: { section: 'firewall', team: 'alpha' },
    global: { components: { UiButton: Button }, stubs: { UiBadge: true } },
  })
  await flushPromises()
  const warning = en['edge.pathWarning']
  expect(warning).toMatch(/percent-encoded/i)
  expect(warning).toMatch(/percent-decoded once/i)
  expect(warning).toMatch(/duplicate slashes/i)
  expect(warning).toMatch(/dot segments/i)
  expect(warning).toMatch(/malformed encoding/i)
  expect(warning).toContain('not complete sensitive-file protection')
  expect(warning).toMatch(/case-sensitive/i)
  expect(warning).not.toMatch(/raw path/i)
  expect(w.find('[role="note"]').text()).toBe(warning)
  const formConditions = () => ({
    values: w
      .findAll('form input[maxlength="256"]')
      .map((el) => (el.element as HTMLInputElement).value),
    operators: w
      .findAll('form select[aria-label="Operator"]')
      .map((el) => (el.element as HTMLSelectElement).value),
  })
  await w
    .findAll('button')
    .find((b) => b.text() === 'Sensitive files')!
    .trigger('click')
  expect(w.find('form [role="note"]').text()).toBe(warning)
  expect(formConditions()).toEqual({
    values: ['/.env', '/.git/', '/.git'],
    operators: ['is', 'prefix', 'is'],
  })
  await w
    .findAll('button')
    .find((b) => b.text() === 'Cancel')!
    .trigger('click')
  await w
    .findAll('button')
    .find((b) => b.text() === 'Admin paths')!
    .trigger('click')
  expect(w.find('form [role="note"]').text()).toBe(warning)
  expect(formConditions()).toEqual({
    values: ['/admin', '/admin/'],
    operators: ['is', 'prefix'],
  })
  w.unmount()
})

it('documents canonical path and query matching in the edge-security guide', () => {
  const docs = readFileSync(join(process.cwd(), '../../docs/edge-security.md'), 'utf8')
  const text = docs.replace(/\s+/g, ' ')
  expect(text).toMatch(/condition values may be written decoded or percent-encoded/i)
  expect(text).toMatch(/percent-decoded once/i)
  expect(text).toMatch(/duplicate slash/i)
  expect(text).toMatch(/dot segment/i)
  expect(text).toMatch(/up to three canonical forms/i)
  expect(text).toMatch(/malformed percent triplet/i)
  expect(text).toMatch(/matches every condition on that field/i)
  expect(text).toContain('/%2eenv')
  expect(text).toContain('/%2egit/config')
  expect(text).toContain('/admin/../admin')
  expect(text).toContain('/%2561dmin')
  expect(text).toMatch(/not complete sensitive-file protection/i)
  expect(text).toMatch(/upstream rewrites/i)
  expect(text).not.toMatch(/without URL decoding/i)
  expect(text).not.toMatch(/raw request path/i)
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
      section: 'firewall',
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
    props: { section: 'firewall', team: 'alpha' },
    global: { components: { UiButton: Button }, stubs: { UiBadge: true } },
  })
  await flushPromises()
  await w.setProps({ section: 'lists' })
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

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function securityView(overrides: Record<string, unknown> = {}) {
  return {
    revision: 1,
    rules: [],
    lists: [],
    events: [],
    resources: [],
    ...overrides,
  }
}

function stubSecurityGlobals(api: unknown, toast?: { ok: (message: string) => void }) {
  for (const [key, val] of Object.entries({ ref, watch, computed })) vi.stubGlobal(key, val)
  vi.stubGlobal('useConsoleAuth', () => ({
    principal: ref({ kind: 'admin' }),
    legacyBasicAuth: ref(false),
  }))
  const pending = ref(false)
  const error = ref<string | null>(null)
  const run = vi.fn(
    async (
      fn: () => Promise<unknown>,
      opts: { success?: string | ((result: unknown) => string) } = {}
    ) => {
      if (pending.value) return undefined
      pending.value = true
      error.value = null
      try {
        const result = await fn()
        const message = typeof opts.success === 'function' ? opts.success(result) : opts.success
        if (message) toast?.ok(message)
        return result
      } catch (e) {
        error.value = e instanceof Error ? e.message : String(e)
        return undefined
      } finally {
        pending.value = false
      }
    }
  )
  vi.stubGlobal('useAction', () => ({ pending, error, run }))
  vi.stubGlobal('consoleApi', api)
  return { pending, error, run }
}

it('disables the rule editor while publishing and preserves a newer local draft', async () => {
  const put = deferred<{ revision: number }>()
  const toasts: string[] = []
  const view = securityView()
  const api = vi.fn().mockResolvedValueOnce(view).mockReturnValueOnce(put.promise)
  stubSecurityGlobals(api, { ok: (message) => toasts.push(message) })
  const w = mount(EdgeSecurity, {
    props: { section: 'firewall', team: 'alpha' },
    global: { components: { UiButton: Button }, stubs: { UiBadge: true } },
  })
  await flushPromises()
  await w
    .findAll('button')
    .find((b) => b.text() === 'Sensitive files')!
    .trigger('click')
  const name = w.get('input[maxlength="80"]')
  expect((name.element as HTMLInputElement).value).toBe('Sensitive files')
  await w.get('form').trigger('submit')
  await flushPromises()
  expect(w.get('input[maxlength="80"]').attributes('disabled')).toBeDefined()
  expect(
    w
      .get('form')
      .findAll('input, select, textarea, button')
      .every((el) => (el.element as HTMLInputElement).disabled)
  ).toBe(true)
  const nameEl = name.element as HTMLInputElement
  nameEl.value = 'Second draft'
  nameEl.dispatchEvent(new Event('input', { bubbles: true }))
  await flushPromises()
  expect(api).toHaveBeenCalledTimes(2)
  expect(api.mock.calls[1]?.[1]).toMatchObject({
    method: 'PUT',
    body: { rules: [{ name: 'Sensitive files' }] },
  })
  put.resolve({ revision: 2 })
  await flushPromises()
  expect(w.find('form').exists()).toBe(true)
  expect((w.get('input[maxlength="80"]').element as HTMLInputElement).value).toBe('Second draft')
  expect((w.get('input[maxlength="80"]').element as HTMLInputElement).disabled).toBe(false)
  expect(toasts).toEqual(['Policy published: Sensitive files'])
  expect(api.mock.calls.filter((call) => call[1]?.method === 'PUT')).toHaveLength(1)
  w.unmount()
})

it('closes a rule editor after a delayed success only when its draft is unchanged', async () => {
  const put = deferred<{ revision: number }>()
  const toasts: string[] = []
  const view = securityView()
  const api = vi
    .fn()
    .mockResolvedValueOnce(view)
    .mockReturnValueOnce(put.promise)
    .mockResolvedValue({ ...view, revision: 2 })
  stubSecurityGlobals(api, { ok: (message) => toasts.push(message) })
  const w = mount(EdgeSecurity, {
    props: { section: 'firewall', team: 'alpha' },
    global: { components: { UiButton: Button }, stubs: { UiBadge: true } },
  })
  await flushPromises()
  await w
    .findAll('button')
    .find((b) => b.text() === 'Sensitive files')!
    .trigger('click')
  await w.get('input[maxlength="80"]').setValue('First draft')
  await w.get('form').trigger('submit')
  await flushPromises()
  expect(w.get('input[maxlength="80"]').attributes('disabled')).toBeDefined()
  expect(
    w
      .findAll('button')
      .find((b) => b.text() === 'Cancel')!
      .attributes('disabled')
  ).toBeDefined()
  put.resolve({ revision: 2 })
  await flushPromises()
  expect(w.find('form').exists()).toBe(false)
  expect(toasts).toEqual(['Policy published: First draft'])
  expect(api.mock.calls.filter((call) => call[1]?.method === 'PUT')).toHaveLength(1)
  w.unmount()
})

it('keeps the rule editor open with its draft and re-enables editing after a delayed failure', async () => {
  const put = deferred<{ revision: number }>()
  const view = securityView()
  const api = vi.fn().mockResolvedValueOnce(view).mockReturnValueOnce(put.promise)
  stubSecurityGlobals(api)
  const w = mount(EdgeSecurity, {
    props: { section: 'firewall', team: 'alpha' },
    global: { components: { UiButton: Button }, stubs: { UiBadge: true } },
  })
  await flushPromises()
  await w
    .findAll('button')
    .find((b) => b.text() === 'Sensitive files')!
    .trigger('click')
  const name = w.get('input[maxlength="80"]')
  await name.setValue('Keep draft')
  await w.get('form').trigger('submit')
  await flushPromises()
  expect(name.attributes('disabled')).toBeDefined()
  put.reject(new Error('Revision conflict'))
  await flushPromises()
  expect(w.find('form').exists()).toBe(true)
  expect((w.get('input[maxlength="80"]').element as HTMLInputElement).disabled).toBe(false)
  expect((w.get('input[maxlength="80"]').element as HTMLInputElement).value).toBe('Keep draft')
  expect(w.get('[role="alert"]').text()).toContain('Revision conflict')
  w.unmount()
})

it('disables the list editor while publishing and preserves a newer local draft', async () => {
  const put = deferred<{ revision: number }>()
  const toasts: string[] = []
  const view = securityView()
  const api = vi.fn().mockResolvedValueOnce(view).mockReturnValueOnce(put.promise)
  stubSecurityGlobals(api, { ok: (message) => toasts.push(message) })
  const w = mount(EdgeSecurity, {
    props: { section: 'firewall', team: 'alpha' },
    global: { components: { UiButton: Button }, stubs: { UiBadge: true } },
  })
  await flushPromises()
  await w.setProps({ section: 'lists' })
  await w
    .findAll('button')
    .find((b) => b.text().includes('New list'))!
    .trigger('click')
  await w.get('input[maxlength="80"]').setValue('Office')
  await w.get('textarea').setValue('192.0.2.1')
  await w.get('form').trigger('submit')
  await flushPromises()
  expect(w.get('input[maxlength="80"]').attributes('disabled')).toBeDefined()
  expect(w.get('textarea').attributes('disabled')).toBeDefined()
  expect(
    w
      .findAll('button')
      .find((b) => b.text() === 'Cancel')!
      .attributes('disabled')
  ).toBeDefined()
  const addressEl = w.get('textarea').element as HTMLTextAreaElement
  addressEl.value = '192.0.2.2'
  addressEl.dispatchEvent(new Event('input', { bubbles: true }))
  await flushPromises()
  put.resolve({ revision: 2 })
  await flushPromises()
  expect(w.find('form').exists()).toBe(true)
  expect((w.get('input[maxlength="80"]').element as HTMLInputElement).value).toBe('Office')
  expect((w.get('textarea').element as HTMLTextAreaElement).value).toBe('192.0.2.2')
  expect(toasts).toEqual(['Policy published: Office'])
  expect(api.mock.calls.filter((call) => call[1]?.method === 'PUT')).toHaveLength(1)
  w.unmount()
})

it('keeps the list editor open with its draft and re-enables editing after a delayed failure', async () => {
  const put = deferred<{ revision: number }>()
  const view = securityView()
  const api = vi.fn().mockResolvedValueOnce(view).mockReturnValueOnce(put.promise)
  stubSecurityGlobals(api)
  const w = mount(EdgeSecurity, {
    props: { section: 'firewall', team: 'alpha' },
    global: { components: { UiButton: Button }, stubs: { UiBadge: true } },
  })
  await flushPromises()
  await w.setProps({ section: 'lists' })
  await w
    .findAll('button')
    .find((b) => b.text().includes('New list'))!
    .trigger('click')
  await w.get('input[maxlength="80"]').setValue('Office')
  await w.get('textarea').setValue('192.0.2.5/24')
  await w.get('form').trigger('submit')
  await flushPromises()
  expect(w.get('textarea').attributes('disabled')).toBeDefined()
  put.reject(new Error('Invalid CIDR'))
  await flushPromises()
  expect(w.find('form').exists()).toBe(true)
  expect((w.get('textarea').element as HTMLTextAreaElement).value).toBe('192.0.2.5/24')
  expect((w.get('textarea').element as HTMLTextAreaElement).disabled).toBe(false)
  expect(w.get('[role="alert"]').text()).toContain('Invalid CIDR')
  w.unmount()
})

it('does not let cancel or tab switches discard an in-flight draft', async () => {
  const put = deferred<{ revision: number }>()
  const view = securityView({
    resources: [
      {
        id: 'app',
        hosts: ['a.example', 'b.example'],
        ports: [],
        kind: 'App',
        name: 'app',
        cell: 'a',
      },
    ],
  })
  const api = vi.fn().mockResolvedValueOnce(view).mockReturnValueOnce(put.promise)
  stubSecurityGlobals(api)
  const w = mount(EdgeSecurity, {
    props: { section: 'firewall', team: 'alpha', resource: 'app', hostname: 'a.example' },
    global: { components: { UiButton: Button }, stubs: { UiBadge: true } },
  })
  await flushPromises()
  await w
    .findAll('button')
    .find((b) => b.text() === 'Sensitive files')!
    .trigger('click')
  await w.get('input[maxlength="80"]').setValue('Draft')
  await w.get('form').trigger('submit')
  await flushPromises()
  const cancel = w.findAll('button').find((b) => b.text() === 'Cancel')!
  expect(cancel.attributes('disabled')).toBeDefined()
  await cancel.trigger('click')
  const limitsTab = w.findAll('button').find((b) => b.text() === 'Rate limiting')!
  expect(limitsTab.attributes('disabled')).toBeDefined()
  await limitsTab.trigger('click')
  expect(w.emitted('section')).toBeUndefined()
  expect(w.find('form').exists()).toBe(true)
  expect((w.get('input[maxlength="80"]').element as HTMLInputElement).value).toBe('Draft')
  await w.setProps({ hostname: 'b.example' })
  expect(w.find('form').exists()).toBe(true)
  expect((w.get('input[maxlength="80"]').element as HTMLInputElement).value).toBe('Draft')
  put.resolve({ revision: 2 })
  await flushPromises()
  expect(w.find('form').exists()).toBe(false)
  w.unmount()
})

it('disables list row actions while a removal is pending', async () => {
  const put = deferred<{ revision: number }>()
  const rule = {
    id: 'rule-1',
    name: 'Rule one',
    action: 'block',
    enabled: true,
    simulate: false,
    resource: '',
    host: '',
    port: '',
    rate: 60,
    period: 60,
    burst: 10,
    groups: [],
  }
  const view = securityView({ rules: [rule, { ...rule, id: 'rule-2', name: 'Rule two' }] })
  const api = vi.fn().mockResolvedValueOnce(view).mockReturnValueOnce(put.promise)
  stubSecurityGlobals(api)
  const w = mount(EdgeSecurity, {
    props: { section: 'firewall', team: 'alpha' },
    global: { components: { UiButton: Button }, stubs: { UiBadge: true } },
  })
  await flushPromises()
  await w
    .findAll('button')
    .find((b) => b.text() === 'Remove')!
    .trigger('click')
  await w
    .findAll('button')
    .find((b) => b.text() === 'Confirm removal')!
    .trigger('click')
  await flushPromises()
  const edit = w.findAll('button').find((b) => b.text() === 'Edit')!
  expect(edit.attributes('disabled')).toBeDefined()
  const remove = w.findAll('button').find((b) => b.text() === 'Remove')!
  expect(remove.attributes('disabled')).toBeDefined()
  const cancel = w.findAll('button').find((b) => b.text() === 'Cancel')!
  expect(cancel.attributes('disabled')).toBeDefined()
  await edit.trigger('click')
  expect(w.find('form').exists()).toBe(false)
  put.resolve({ revision: 2 })
  await flushPromises()
  expect(api.mock.calls.filter((call) => call[1]?.method === 'PUT')).toHaveLength(1)
  w.unmount()
})

it('discards a stale failure message after the team context changes', async () => {
  const put = deferred<{ revision: number }>()
  const view = securityView()
  const next = securityView({ revision: 7 })
  const api = vi
    .fn()
    .mockResolvedValueOnce(view)
    .mockReturnValueOnce(put.promise)
    .mockResolvedValue(next)
  stubSecurityGlobals(api)
  const w = mount(EdgeSecurity, {
    props: { section: 'firewall', team: 'alpha' },
    global: { components: { UiButton: Button }, stubs: { UiBadge: true } },
  })
  await flushPromises()
  await w
    .findAll('button')
    .find((b) => b.text() === 'Sensitive files')!
    .trigger('click')
  await w.get('form').trigger('submit')
  await flushPromises()
  await w.setProps({ team: 'beta' })
  put.reject(new Error('Old team failure'))
  await flushPromises()
  expect(w.text()).not.toContain('Old team failure')
  expect(w.get('button').exists()).toBe(true)
  w.unmount()
})

it('orders app rules by phase and priority and restricts Skip to later local rules', async () => {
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
  const base = {
    name: 'Late',
    id: 'late',
    resource: 'app',
    host: '',
    port: '',
    action: 'block',
    enabled: true,
    simulate: false,
    rate: 1,
    period: 60,
    burst: 1,
    groups: [],
  }
  const view = {
    revision: 1,
    lists: [],
    events: [],
    resources: [{ id: 'app', kind: 'App', name: 'web', ports: ['http'], hosts: ['site.test'] }],
    rules: [
      base,
      { ...base, id: 'inherited', name: 'Inherited', resource: '' },
      { ...base, id: 'early', name: 'Early', priority: 0 },
      { ...base, id: 'quota', name: 'Quota', priority: 0, action: 'limit' },
    ],
  }
  const api = vi.fn().mockResolvedValue(view)
  vi.stubGlobal('consoleApi', api)
  const w = mount(EdgeSecurity, {
    props: { section: 'firewall', team: 'alpha', resource: 'app', hostname: 'site.test' },
    global: { components: { UiButton: Button }, stubs: { UiBadge: true } },
  })
  await flushPromises()
  expect(w.findAll('.line strong').map((x) => x.text())).toEqual(['Early', 'Late', 'Inherited'])
  const press = (label: string) =>
    w
      .findAll('button')
      .find((x) => x.text() === label)!
      .trigger('click')
  await press('Sensitive files')
  const actionFor = w
    .findAll('label')
    .find((l) => l.text() === 'Action')!
    .attributes('for')
  await w.get(`select[id="${actionFor}"]`).setValue('skip')
  expect(w.get('fieldset').text()).toContain('Late')
  expect(w.get('fieldset').text()).toContain('Quota')
  expect(w.get('fieldset').text()).not.toMatch(/Early|Inherited/)
  await w.get('fieldset input[value="late"]').setValue(true)
  await w.get('input[max="10000"]').setValue('1500')
  expect(w.get('button[type="submit"]').attributes('disabled')).toBeDefined()
  await w.get('fieldset input[value="quota"]').setValue(true)
  await w.get('form').trigger('submit')
  await flushPromises()
  expect(api.mock.calls[1]?.[1].body.rules.at(-1)).toMatchObject({
    action: 'skip',
    priority: 1500,
    skipRules: ['quota'],
  })
  await press('Security Analytics')
  expect(w.emitted('section')).toEqual([['analytics']])
  await w.setProps({ section: 'analytics' })
  await flushPromises()
  expect(api).toHaveBeenLastCalledWith(
    '/api/v1/teams/alpha/edge-security?window=24h&resource=app&host=site.test'
  )
  await press('7 days')
  await flushPromises()
  expect(api).toHaveBeenLastCalledWith(
    '/api/v1/teams/alpha/edge-security?window=7d&resource=app&host=site.test'
  )
  w.unmount()
})

it('protects referenced rules from deletion or moving before a Skip', async () => {
  const rule = {
    id: 'deny',
    name: 'Deny',
    action: 'block',
    enabled: true,
    simulate: false,
    resource: '',
    host: '',
    port: '',
    rate: 1,
    period: 60,
    burst: 1,
    groups: [[{ field: 'path', name: '', op: 'is', value: '/admin' }]],
  }
  const exception = {
    ...rule,
    id: 'office',
    name: 'Office',
    action: 'skip',
    priority: 100,
    skipRules: ['deny'],
  }
  const api = vi.fn().mockResolvedValue(securityView({ rules: [rule, exception] }))
  stubSecurityGlobals(api)
  const w = mount(EdgeSecurity, {
    props: { section: 'firewall', team: 'alpha' },
    global: { components: { UiButton: Button }, stubs: { UiBadge: true } },
  })
  await flushPromises()
  const row = w.findAll('.line').find((x) => x.text().includes('Deny'))!
  expect(row.text()).toContain('Used by Skip · Office')
  expect(row.text()).not.toContain('Remove')
  await row
    .findAll('button')
    .find((x) => x.text() === 'Edit')!
    .trigger('click')
  await w.get('input[max="10000"]').setValue(100)
  expect(w.get('button[type="submit"]').attributes('disabled')).toBeDefined()
  await w.get('form').trigger('submit')
  expect(api).toHaveBeenCalledTimes(1)
  await w.get('input[max="10000"]').setValue(101)
  expect(w.get('button[type="submit"]').attributes('disabled')).toBeUndefined()
  w.unmount()
})

it('renders list entry counts through the edge.ip label and event times in the active locale', async () => {
  const original = zhCN['edge.ip']
  ;(zhCN as Record<string, string>)['edge.ip'] = 'IP probe-localized'
  useI18n().setLocale('zh-CN')
  try {
    const view = securityView({
      lists: [{ id: 'list-1', name: 'Office', entries: ['192.0.2.5/24'] }],
      events: [
        {
          time: 1_700_000_000_000,
          action: 'block',
          simulate: false,
          rule: 'r1',
          resource: '',
          host: 'app.example.test',
          country: null,
          asn: null,
        },
      ],
    })
    const api = vi.fn().mockResolvedValue(view)
    stubSecurityGlobals(api)
    const w = mount(EdgeSecurity, {
      props: { section: 'firewall', team: 'alpha' },
      global: { components: { UiButton: Button }, stubs: { UiBadge: true } },
    })
    await flushPromises()
    await w.setProps({ section: 'events' })
    const zhTime = new Intl.DateTimeFormat('zh-CN').format(1_700_000_000_000)
    // zh-CN orders the date year-first; catching a formatter that ignores the
    // active locale and renders the en month-first order instead.
    expect(zhTime).not.toBe(new Intl.DateTimeFormat('en').format(1_700_000_000_000))
    expect(w.text()).toContain(zhTime)
    await w.setProps({ section: 'lists' })
    expect(w.text()).toContain('1 IP probe-localized')
    w.unmount()
  } finally {
    ;(zhCN as Record<string, string>)['edge.ip'] = original
    useI18n().setLocale('en')
  }
})
