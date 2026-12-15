import { flushPromises, mount } from '@vue/test-utils'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import GitBuildVariables from '~/components/GitBuildVariables.vue'
import JsonVariableEditor from '~/components/JsonVariableEditor.vue'
import EnvVarsSecrets from '~/components/EnvVarsSecrets.vue'
import MemberWorker from '~/components/MemberWorker.vue'
import HyperdriveConnectionDialog from '~/components/HyperdriveConnectionDialog.vue'
import SecurityApiKeys from '~/components/SecurityApiKeys.vue'
import SecuritySessions from '~/components/SecuritySessions.vue'
import R2PublicAccessDialog from '~/components/R2PublicAccessDialog.vue'
import IconButton from '~/components/ui/IconButton.vue'
import Skeleton from '~/components/ui/Skeleton.vue'
import Badge from '~/components/ui/Badge.vue'
import Banner from '~/components/ui/Banner.vue'
import Button from '~/components/ui/Button.vue'
import Icon from '~/components/ui/Icon.vue'
import Num from '~/components/ui/Num.vue'
import { useAction } from '~/composables/useAction'

const api = vi.fn()
const deploySource = vi.fn()

const global = {
  components: {
    UiBadge: Badge,
    UiBanner: Banner,
    UiButton: Button,
    UiIcon: Icon,
    UiNum: Num,
    UiSelect: { template: '<select><slot /></select>' },
    UiIconButton: IconButton,
    UiSkeleton: Skeleton,
    UiDialog: { template: '<div><slot /><slot name="title" /></div>' },
    ConfigPublication: true,
    WorkerModules: true,
  },
}

const button = (wrapper: ReturnType<typeof mount>, text: string) =>
  wrapper.findAll('button').find((b) => b.text() === text)!

beforeEach(() => {
  api.mockReset()
  deploySource.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    reactive,
    ref,
    watch,
    onMounted,
    consoleApi: api,
    apiDeploySource: deploySource,
    useAction,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useCopy: () => ({ copy: vi.fn() }),
    useCellSelection: () => ({ activeCell: ref('cell-1') }),
    useLazyAsyncData: () => ({
      data: ref({ metrics: { requests: 1, errors: 0, windowMs: 60000 }, logs: [] }),
      error: ref(null),
      pending: ref(false),
      refresh: vi.fn(),
    }),
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

describe('destructive confirmations', () => {
  it('JsonVariableEditor removes a variable only after an inline confirmation', async () => {
    const wrapper = mount(JsonVariableEditor, {
      props: { values: { CONFIG: { nested: true } } },
      global,
    })
    await button(wrapper, 'Remove').trigger('click')
    expect(wrapper.emitted('change')).toBeUndefined()
    await button(wrapper, 'Cancel').trigger('click')
    expect(wrapper.emitted('change')).toBeUndefined()
    await button(wrapper, 'Remove').trigger('click')
    await button(wrapper, 'Confirm remove').trigger('click')
    expect(wrapper.emitted('change')).toEqual([[{}]])
  })

  it('GitBuildVariables removes a valued row only after confirmation, an empty row at once', async () => {
    const wrapper = mount(GitBuildVariables, {
      props: {
        modelValue: [
          { name: 'TOKEN', value: 'long-value', secret: true },
          { name: 'EMPTY', value: '', secret: false },
        ],
      },
      global,
    })
    const rows = () => wrapper.findAll('.build-var')
    // Valued row: first click only arms the confirmation.
    await rows()[0]!
      .findAll('button')
      .find((b) => b.text() === 'Remove')!
      .trigger('click')
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    await rows()[0]!
      .findAll('button')
      .find((b) => b.text() === 'Cancel')!
      .trigger('click')
    await rows()[0]!
      .findAll('button')
      .find((b) => b.text() === 'Remove')!
      .trigger('click')
    await rows()[0]!
      .findAll('button')
      .find((b) => b.text() === 'Confirm remove')!
      .trigger('click')
    expect(wrapper.emitted('update:modelValue')).toEqual([
      [[{ name: 'EMPTY', value: '', secret: false }]],
    ])
    // Empty row (now first after the parent would apply the emit; still mounted
    // with both rows here) goes immediately in a fresh mount.
    const empty = mount(GitBuildVariables, {
      props: { modelValue: [{ name: 'EMPTY', value: '', secret: false }] },
      global,
    })
    await button(empty, 'Remove').trigger('click')
    expect(empty.emitted('update:modelValue')).toEqual([[[]]])
  })

  it('EnvVarsSecrets deletes a secret only after confirmation', async () => {
    api.mockResolvedValue({ revision: 3 })
    const wrapper = mount(EnvVarsSecrets, {
      props: { path: '/api/v1/x', vars: [{ key: 'MODE', value: 'a' }], secretKeys: ['API_SECRET'] },
      global,
    })
    const secretRow = () => wrapper.findAll('tr').find((r) => r.text().includes('API_SECRET'))!
    const rowButton = (text: string) =>
      secretRow()
        .findAll('button')
        .find((b) => b.text() === text)!
    await rowButton('Remove').trigger('click')
    await flushPromises()
    expect(api).not.toHaveBeenCalled()
    await rowButton('Cancel').trigger('click')
    expect(api).not.toHaveBeenCalled()
    await rowButton('Remove').trigger('click')
    const confirm = secretRow()
      .findAll('button')
      .find((b) => b.text() === 'Confirm remove')!
    expect(confirm.attributes('aria-label')).toContain('API_SECRET')
    await confirm.trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/x/secrets/API_SECRET', {
      method: 'DELETE',
      body: undefined,
    })
  })

  it('MemberWorker guards reloading a dirty editor and confirms publishing', async () => {
    api.mockImplementation(async (path: string) => {
      if (path.endsWith('/deployment-state')) return { activeVersionId: 'v1' }
      if (path.endsWith('/versions/v1/source'))
        return {
          mainModule: 'main.js',
          modules: [{ name: 'main.js', type: 'esModule', text: 'export default {}' }],
        }
      throw new Error('unexpected ' + path)
    })
    deploySource.mockResolvedValue({ revision: 7 })
    const wrapper = mount(MemberWorker, {
      props: { cell: 'cell-1', team: 'team-1', name: 'shop', role: 'deployer' },
      global,
    })
    await button(wrapper, 'Open source editor').trigger('click')
    await flushPromises()
    const source = wrapper.get('textarea')
    await source.setValue('export default { fetch() {} }')
    const fetches = api.mock.calls.length
    // Reloading a dirty editor asks first and does not fetch yet.
    await button(wrapper, 'Reload source').trigger('click')
    await flushPromises()
    expect(api.mock.calls.length).toBe(fetches)
    expect(wrapper.text()).toContain('discards your unsaved source edits')
    await button(wrapper, 'Confirm reload').trigger('click')
    await flushPromises()
    expect(api.mock.calls.length).toBeGreaterThan(fetches)
    // Publishing also asks first, summarising the main module.
    await button(wrapper, 'Publish source').trigger('click')
    expect(deploySource).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('Publish main.js (1 module)?')
    await button(wrapper, 'Confirm publish').trigger('click')
    await flushPromises()
    expect(deploySource).toHaveBeenCalledWith('cell-1', 'team-1', 'shop', {
      baseVersionId: 'v1',
      mainModule: 'main.js',
      modules: [{ name: 'main.js', type: 'esModule', text: 'export default {}' }],
      activate: true,
      publish: true,
    })
    expect(wrapper.text()).toContain('Published revision 7')
  })

  it('R2PublicAccessDialog confirms enabling public access and removing a domain', async () => {
    const bucket = {
      bucket_name: 'files',
      public_access: false,
      domains: ['files.example.com'],
    }
    api.mockImplementation(async (path: string, options: { method?: string } = {}) => {
      if (path.endsWith('/r2/buckets') && !options.method)
        return {
          buckets: [
            {
              ...bucket,
              public_access: path.includes('files'),
              domains: ['files.example.com'],
            },
          ],
        }
      if (options.method === 'PUT') return { ...bucket, public_access: true }
      if (options.method === 'DELETE') return {}
      throw new Error('unexpected ' + path)
    })
    const wrapper = mount(R2PublicAccessDialog, {
      props: { cell: 'cell-1', bucket },
      global,
    })
    const putCalls = () =>
      api.mock.calls.filter(([, o]) => (o as { method?: string } | undefined)?.method === 'PUT')
    // Checking the box only arms the confirmation; the bucket stays private.
    await wrapper.get('input[type="checkbox"]').setValue(true)
    await flushPromises()
    expect(putCalls()).toHaveLength(0)
    expect(wrapper.text().replace(/\s+/g, ' ')).toContain(
      'Every object in this bucket becomes publicly reachable'
    )
    await button(wrapper, 'Enable public access').trigger('click')
    await flushPromises()
    expect(putCalls()).toHaveLength(1)
    // Domain removal likewise needs its second click in the row.
    const trash = wrapper.get('[aria-label="Remove domain files.example.com"]')
    await trash.trigger('click')
    expect(
      api.mock.calls.some(([, o]) => (o as { method?: string } | undefined)?.method === 'DELETE')
    ).toBe(false)
    await button(wrapper, 'Confirm remove').trigger('click')
    await flushPromises()
    expect(
      api.mock.calls.some(
        ([path, o]) =>
          path.endsWith('/domains/files.example.com') &&
          (o as { method?: string } | undefined)?.method === 'DELETE'
      )
    ).toBe(true)
  })

  it('SecurityApiKeys revokes a key only after confirmation', async () => {
    const key = {
      id: 'k1',
      label: 'ci-deploy',
      prefix: 'ofp_abc',
      scopes: ['workers:read'],
      teams: null,
      createdAt: null,
      expiresAt: null,
      revokedAt: null,
      lastUsedAt: null,
    }
    api.mockImplementation(async (path: string, options: { method?: string } = {}) => {
      if (path === '/api/v1/auth/member-api-keys' && !options.method)
        return {
          keys: [key],
          policy: { enabled: true, maxExpiryDays: 90, maxKeysPerMember: 5 },
          requiresPassword: false,
        }
      if (path === '/api/v1/identity/workers') return { teams: [] }
      if (options.method === 'DELETE') return {}
      throw new Error('unexpected ' + path)
    })
    const wrapper = mount(SecurityApiKeys, { global })
    await flushPromises()
    api.mockClear()
    await wrapper.get('[data-test="revoke-member-api-key"]').trigger('click')
    expect(
      api.mock.calls.some(([, o]) => (o as { method?: string } | undefined)?.method === 'DELETE')
    ).toBe(false)
    const confirm = wrapper.get('[data-test="confirm-revoke-member-api-key"]')
    expect(confirm.attributes('aria-label')).toContain('ci-deploy')
    await confirm.trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/auth/member-api-keys/k1', { method: 'DELETE' })
  })

  it('SecuritySessions confirms signing out other sessions and revoking one', async () => {
    vi.stubGlobal('useConsoleAuth', () => ({
      legacyBasicAuth: ref(false),
      refresh: vi.fn(),
    }))
    const sessions = [
      {
        id: 's1',
        current: true,
        userAgent: 'Chrome',
        ip: '1.2.3.4',
        createdAt: null,
        lastSeenAt: null,
      },
      {
        id: 's2',
        current: false,
        userAgent: 'Firefox',
        ip: '5.6.7.8',
        createdAt: null,
        lastSeenAt: null,
      },
    ]
    api.mockImplementation(async (path: string, options: { method?: string } = {}) => {
      if (path === '/api/v1/auth/sessions' && !options.method) return sessions
      if (path.endsWith('/revoke-others')) return { revoked: 1 }
      if (options.method === 'DELETE') return {}
      throw new Error('unexpected ' + path)
    })
    const wrapper = mount(SecuritySessions, { global })
    await flushPromises()
    api.mockClear()
    await wrapper.get('[data-test="revoke-others"]').trigger('click')
    expect(api).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('Sign out all 1 other session?')
    await wrapper.get('[data-test="confirm-revoke-others"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/auth/sessions/revoke-others', { method: 'POST' })
    api.mockClear()
    await wrapper.get('[data-test="revoke-session"]').trigger('click')
    expect(api).not.toHaveBeenCalled()
    await wrapper.get('[data-test="confirm-revoke-session"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/auth/sessions/s2', { method: 'DELETE' })
  })

  it('HyperdriveConnectionDialog guards a dirty close and blocks closing while saving', async () => {
    const update = vi.fn()
    let resolveUpdate!: () => void
    update.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveUpdate = resolve
        })
    )
    vi.stubGlobal('summarizeHyperdriveOrigin', () => ({
      scheme: 'postgres',
      host: 'db.example.com',
      port: '5432',
      database: 'app',
      sslmode: 'require',
      sslrootcertRaw: null,
    }))
    vi.stubGlobal('parseHyperdriveOrigin', () => null)
    vi.stubGlobal('buildHyperdriveOrigin', () => 'postgres://db.example.com/app')
    vi.stubGlobal('userinfoEncodingProblem', () => null)
    vi.stubGlobal('SSLMODE_OPTIONS', ['require', 'disable'])
    vi.stubGlobal('apiUpdateHyperdriveConnection', update)
    const wrapper = mount(HyperdriveConnectionDialog, {
      props: {
        cell: 'cell-1',
        hyperdrive: { hyperdrive_id: 'hd1', name: 'pg', origin: 'postgres://db.example.com/app' },
      },
      global: { ...global, stubs: { teleport: true } },
    })
    // Typing a credential makes the dialog dirty; Cancel now asks instead of closing.
    await wrapper.get('input[aria-label="Password"]').setValue('s3cret')
    await button(wrapper, 'Cancel').trigger('click')
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(wrapper.text()).toContain('Discard entered connection details?')
    await button(wrapper, 'Keep editing').trigger('click')
    expect(wrapper.text()).not.toContain('Discard entered connection details?')
    // While a save is pending, Cancel is disabled and closing is refused.
    // Inputs in order: paste URL, host, port, database, username, password.
    await wrapper.findAll('input')[4]!.setValue('user')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(update).toHaveBeenCalled()
    const cancel = button(wrapper, 'Cancel')
    expect(cancel.attributes('disabled')).toBeDefined()
    await cancel.trigger('click')
    expect(wrapper.emitted('close')).toBeUndefined()
    resolveUpdate()
    await flushPromises()
  })
})
