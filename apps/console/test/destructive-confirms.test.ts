import { flushPromises, mount } from '@vue/test-utils'
import { Suspense, computed, defineComponent, h, onMounted, reactive, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import GitBuildVariables from '~/components/GitBuildVariables.vue'
import JsonVariableEditor from '~/components/JsonVariableEditor.vue'
import EnvVarsSecrets from '~/components/EnvVarsSecrets.vue'
import MemberWorker from '~/components/MemberWorker.vue'
import HyperdriveConnectionDialog from '~/components/HyperdriveConnectionDialog.vue'
import SecurityApiKeys from '~/components/SecurityApiKeys.vue'
import SecuritySessions from '~/components/SecuritySessions.vue'
import R2PublicAccessDialog from '~/components/R2PublicAccessDialog.vue'
import ApiKeysPage from '~/pages/api-keys.vue'
import BackupsPage from '~/pages/backups.vue'
import BrowserRunPage from '~/pages/browser-run.vue'
import AppSettingsPage from '~/pages/apps/[name]/settings.vue'
import WorkflowPage from '~/pages/workflows/[name].vue'
import KvPage from '~/pages/kv/[namespace].vue'
import IconButton from '~/components/ui/IconButton.vue'
import Dialog from '~/components/ui/Dialog.vue'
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
  it.each([
    ['Restart', 'Restart app', 'Restart api?', 'replacement replicas are ready', 'restart'],
    ['Stop', 'Stop app', 'Stop api?', 'takes every replica offline immediately', 'stop'],
  ])('app settings confirms before %s', async (label, confirm, title, interruption, operation) => {
    const refresh = vi.fn()
    const appPath = '/api/v1/cells/cell-1/teams/team-1/containers/api'
    vi.stubGlobal('definePageMeta', () => undefined)
    vi.stubGlobal('useRoute', () => ({ params: { name: 'api' }, query: { team: 'team-1' } }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    vi.stubGlobal('useStandaloneContainer', () => ({
      detail: ref({
        container: {
          name: 'api',
          teamId: 'team-1',
          image: 'ghcr.io/acme/api:1',
          ports: [{ name: 'http', containerPort: 8080 }],
          instance: { vcpuMicros: 1_000_000, memoryMib: 1024, diskMb: 4000 },
          replicas: 1,
          restartPolicy: 'always',
          readonlyRootfs: true,
        },
      }),
      apiPath: ref(appPath),
      refresh,
    }))
    api.mockImplementation(async (_path: string, opts?: { method?: string }) =>
      opts?.method ? {} : { volumes: [] }
    )
    const wrapper = mount(AppSettingsPage, {
      global: {
        components: { ...global.components, UiDialog: Dialog },
        stubs: { teleport: true },
      },
    })
    await flushPromises()
    const click = async (text: string) => {
      await button(wrapper, text).trigger('click')
      await flushPromises()
    }
    const postCalls = () => api.mock.calls.filter(([, o]) => o?.method === 'POST')

    await click(label)
    expect(postCalls()).toHaveLength(0)
    expect(wrapper.text()).toContain(title)
    expect(wrapper.text()).toContain(interruption)
    await click('Cancel')
    expect(postCalls()).toHaveLength(0)
    await click(label)
    await click(confirm)
    expect(api).toHaveBeenCalledWith(`${appPath}/${operation}`, { method: 'POST' })
    expect(refresh).toHaveBeenCalled()
  })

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

  it('GitBuildVariables keeps the confirmation on the armed row when an earlier row is removed', async () => {
    const entries = ref([
      { name: 'A', value: '', secret: false },
      { name: 'B', value: 'x', secret: false },
      { name: 'C', value: 'y', secret: false },
    ])
    const wrapper = mount(
      defineComponent({
        setup: () => () =>
          h(GitBuildVariables, {
            modelValue: entries.value,
            'onUpdate:modelValue': (v: typeof entries.value) => (entries.value = v),
          }),
      }),
      { global }
    )
    const rowFor = (name: string) =>
      wrapper.findAll('.build-var').find((r) => r.get('input').element.value === name)!
    const rowButton = (name: string, text: string) =>
      rowFor(name)
        .findAll('button')
        .find((b) => b.text() === text)!
    // Arm B, then remove the empty row A at once: the armed confirmation is
    // cleared rather than sliding onto C (the next row at B's old index).
    await rowButton('B', 'Remove').trigger('click')
    await rowButton('A', 'Remove').trigger('click')
    expect(entries.value.map((e) => e.name)).toEqual(['B', 'C'])
    expect(
      rowFor('B')
        .findAll('button')
        .some((b) => b.text() === 'Confirm remove')
    ).toBe(false)
    expect(
      rowFor('C')
        .findAll('button')
        .some((b) => b.text() === 'Confirm remove')
    ).toBe(false)
    // Re-arming B and confirming deletes B, leaving C untouched.
    await rowButton('B', 'Remove').trigger('click')
    await rowButton('B', 'Confirm remove').trigger('click')
    expect(entries.value.map((e) => e.name)).toEqual(['C'])
  })

  it('GitBuildVariables drops an armed confirmation when the parent replaces the list', async () => {
    const entries = ref([
      { name: 'B', value: 'x', secret: false },
      { name: 'C', value: 'y', secret: false },
    ])
    const wrapper = mount(
      defineComponent({
        setup: () => () =>
          h(GitBuildVariables, {
            modelValue: entries.value,
            'onUpdate:modelValue': (v: typeof entries.value) => (entries.value = v),
          }),
      }),
      { global }
    )
    await button(wrapper, 'Remove').trigger('click')
    expect(wrapper.findAll('button').some((b) => b.text() === 'Confirm remove')).toBe(true)
    // Parent reloads a fresh (identical) list: the armed confirmation must not
    // survive onto the new generation of rows.
    entries.value = [
      { name: 'B', value: 'x', secret: false },
      { name: 'C', value: 'y', secret: false },
    ]
    await flushPromises()
    expect(wrapper.findAll('button').some((b) => b.text() === 'Confirm remove')).toBe(false)
  })

  it('GitBuildVariables confirms before removing a stored secret row (value never sent back)', async () => {
    const wrapper = mount(GitBuildVariables, {
      props: { modelValue: [{ name: 'TOKEN', secret: true }] },
      global,
    })
    await button(wrapper, 'Remove').trigger('click')
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    await button(wrapper, 'Confirm remove').trigger('click')
    expect(wrapper.emitted('update:modelValue')).toEqual([[[]]])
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
    // Starting to edit a var disarms the armed secret confirmation.
    const varRowEarly = () => wrapper.findAll('tr').find((r) => r.text().includes('MODE'))!
    await varRowEarly()
      .findAll('button')
      .find((b) => b.text() === 'Edit')!
      .trigger('click')
    expect(
      secretRow()
        .findAll('button')
        .some((b) => b.text() === 'Confirm remove')
    ).toBe(false)
    await varRowEarly()
      .findAll('button')
      .find((b) => b.text() === 'Cancel')!
      .trigger('click')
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
    // The var branch is gated the same way.
    api.mockClear()
    const varRow = () => wrapper.findAll('tr').find((r) => r.text().includes('MODE'))!
    const varButton = (text: string) =>
      varRow()
        .findAll('button')
        .find((b) => b.text() === text)!
    await varButton('Remove').trigger('click')
    expect(api).not.toHaveBeenCalled()
    await varButton('Confirm remove').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/x/vars/MODE', {
      method: 'DELETE',
      body: undefined,
    })
  })

  it('EnvVarsSecrets attaches an invalid variable name to its input and focuses it', async () => {
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus')
    const wrapper = mount(EnvVarsSecrets, {
      props: { path: '/api/v1/x', vars: [], secretKeys: [] },
      global,
      attachTo: document.body,
    })
    const addVar = wrapper.findAll('button').find((b) => b.text() === 'Add var')!
    await addVar.trigger('click')
    await flushPromises()

    const keyCaption = wrapper.findAll('label').find((l) => l.text() === 'Variable name')!
    const key = wrapper.get(`input[id="${keyCaption.attributes('for')}"]`)
    expect(key.attributes('aria-invalid')).toBe('true')
    const describedBy = key.attributes('aria-describedby')
    expect(describedBy).toBeTruthy()
    expect(wrapper.get(`#${describedBy}`).text()).toContain('Var keys start with a letter')
    expect(focusSpy).toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()
    focusSpy.mockRestore()
    wrapper.unmount()
    document.body.innerHTML = ''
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
    // Reloading a clean editor asks nothing and refetches at once.
    const cleanFetches = api.mock.calls.length
    await button(wrapper, 'Reload source').trigger('click')
    await flushPromises()
    expect(api.mock.calls.length).toBeGreaterThan(cleanFetches)
    expect(wrapper.text()).not.toContain('discards your unsaved source edits')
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

  it('MemberWorker offers the deploy surface to a team owner but not to a viewer', () => {
    for (const [role, offered] of [
      ['owner', true],
      ['deployer', true],
      ['viewer', false],
    ] as const) {
      const wrapper = mount(MemberWorker, {
        props: { cell: 'cell-1', team: 'team-1', name: 'shop', role },
        global,
      })
      expect(button(wrapper, 'Open source editor') !== undefined, `${role} source editor`).toBe(
        offered
      )
      wrapper.unmount()
    }
  })

  it('MemberWorker moves focus into the reload and publish confirmations and back', async () => {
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
      attachTo: document.body,
    })
    await button(wrapper, 'Open source editor').trigger('click')
    await flushPromises()
    await wrapper.get('textarea').setValue('export default { fetch() {} }')
    // Reload bar: focus moves in on arm, Escape cancels without refetching,
    // and focus returns to the Reload button.
    const fetches = api.mock.calls.length
    const reloadButton = () => button(wrapper, 'Reload source')
    ;(reloadButton().element as HTMLElement).focus()
    await reloadButton().trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(wrapper.get('[data-test="member-confirm-reload"]').element)
    expect(api.mock.calls.length).toBe(fetches)
    await wrapper.get('[data-test="member-confirm-reload"]').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(wrapper.find('[data-test="member-confirm-reload"]').exists()).toBe(false)
    expect(api.mock.calls.length).toBe(fetches)
    expect(document.activeElement).toBe(reloadButton().element)
    // Confirming the reload also returns focus to the Reload button.
    await reloadButton().trigger('click')
    await flushPromises()
    await button(wrapper, 'Confirm reload').trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(reloadButton().element)
    // Publish bar: same in-and-back behaviour around its Cancel button.
    const publishButton = () => button(wrapper, 'Publish source')
    ;(publishButton().element as HTMLElement).focus()
    await publishButton().trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(wrapper.get('[data-test="member-confirm-publish"]').element)
    await button(wrapper, 'Cancel').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="member-confirm-publish"]').exists()).toBe(false)
    expect(document.activeElement).toBe(publishButton().element)
    expect(deploySource).not.toHaveBeenCalled()
    // A failed publish keeps the edits and returns focus to Publish source.
    deploySource.mockRejectedValueOnce(new Error('cell unreachable'))
    ;(publishButton().element as HTMLElement).focus()
    await publishButton().trigger('click')
    await flushPromises()
    await button(wrapper, 'Confirm publish').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Publish failed')
    expect(document.activeElement).toBe(publishButton().element)
    wrapper.unmount()
  })

  it('EnvVarsSecrets names the paste-.env textarea for its target', async () => {
    api.mockResolvedValue({ revision: 3 })
    const wrapper = mount(EnvVarsSecrets, {
      props: { path: '/api/v1/x', vars: [], secretKeys: [] },
      global,
    })
    // The UiDialog stub renders its slot unconditionally, so the textarea is
    // present; its accessible name must say which target it pastes into.
    const area = wrapper.get('textarea')
    expect(wrapper.get(`label[for="${area.attributes('id')}"]`).text()).toBe(
      'Paste .env contents for vars'
    )
    wrapper.unmount()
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
    // Unchecking again just disarms: no PUT for a bucket never enabled.
    await wrapper.get('input[type="checkbox"]').setValue(false)
    await flushPromises()
    expect(putCalls()).toHaveLength(0)
    expect(wrapper.text()).not.toContain('Every object in this bucket becomes')
    await wrapper.get('input[type="checkbox"]').setValue(true)
    await flushPromises()
    await button(wrapper, 'Enable public access').trigger('click')
    await flushPromises()
    expect(putCalls()).toHaveLength(1)
    // Domain removal likewise needs its second click in the row.
    const trash = wrapper.get('[aria-label="Remove files.example.com"]')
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

  it('SecurityApiKeys moves focus into the revoke confirmation and back on cancel and Escape', async () => {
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
    let failRevoke = false
    api.mockImplementation(async (path: string, options: { method?: string } = {}) => {
      if (path === '/api/v1/auth/member-api-keys' && !options.method)
        return {
          keys: [key],
          policy: { enabled: true, maxExpiryDays: 90, maxKeysPerMember: 5 },
          requiresPassword: false,
        }
      if (path === '/api/v1/identity/workers') return { teams: [] }
      if (options.method === 'DELETE') {
        if (failRevoke) throw new Error('revoke refused')
        return {}
      }
      throw new Error('unexpected ' + path)
    })
    const wrapper = mount(SecurityApiKeys, { global, attachTo: document.body })
    await flushPromises()
    const revokeButton = () => wrapper.get('[data-test="revoke-member-api-key"]')
    const confirmButton = () => wrapper.get('[data-test="confirm-revoke-member-api-key"]')
    expect(revokeButton().attributes('aria-label')).toBe('Revoke ci-deploy')
    ;(revokeButton().element as HTMLElement).focus()
    await revokeButton().trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(confirmButton().element)
    // Cancel returns focus to the re-rendered Revoke button in the same row.
    const row = wrapper.get('[data-member-api-key="k1"]')
    await row
      .findAll('button')
      .find((b) => b.text() === 'Cancel')!
      .trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="confirm-revoke-member-api-key"]').exists()).toBe(false)
    expect(document.activeElement).toBe(revokeButton().element)
    // Escape cancels the same way and submits nothing.
    ;(revokeButton().element as HTMLElement).focus()
    await revokeButton().trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(confirmButton().element)
    await confirmButton().trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(wrapper.find('[data-test="confirm-revoke-member-api-key"]').exists()).toBe(false)
    expect(document.activeElement).toBe(revokeButton().element)
    expect(
      api.mock.calls.some(([, o]) => (o as { method?: string } | undefined)?.method === 'DELETE')
    ).toBe(false)
    // A failed revoke restores focus to the row's Revoke button and keeps the
    // key listed (not revoked) for a retry.
    failRevoke = true
    ;(revokeButton().element as HTMLElement).focus()
    await revokeButton().trigger('click')
    await flushPromises()
    await confirmButton().trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('revoke refused')
    expect(document.activeElement).toBe(revokeButton().element)
    // A successful revoke removes the Revoke button, so focus lands on the
    // outcome message instead of falling to <body>.
    failRevoke = false
    ;(revokeButton().element as HTMLElement).focus()
    await revokeButton().trigger('click')
    await flushPromises()
    key.revokedAt = '2026-01-01T00:00:00Z' as unknown as null
    await confirmButton().trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="revoke-member-api-key"]').exists()).toBe(false)
    expect(document.activeElement).toBe(wrapper.get('p[role="status"]').element)
    wrapper.unmount()
  })

  it('SecuritySessions moves focus into both confirmations and back on cancel, Escape and confirm', async () => {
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
    const wrapper = mount(SecuritySessions, { global, attachTo: document.body })
    await flushPromises()
    // The sign-out-others bar: focus in on arm, Escape cancels and restores.
    const othersButton = () => wrapper.get('[data-test="revoke-others"]')
    ;(othersButton().element as HTMLElement).focus()
    await othersButton().trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(wrapper.get('[data-test="confirm-revoke-others"]').element)
    await wrapper.get('[data-test="confirm-revoke-others"]').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(wrapper.find('[data-test="confirm-revoke-others"]').exists()).toBe(false)
    expect(document.activeElement).toBe(othersButton().element)
    // The per-session bar replaces its button; cancel restores to the new one.
    const row = () => wrapper.get('[data-session="s2"]')
    const revokeButton = () => row().get('[data-test="revoke-session"]')
    expect(revokeButton().attributes('aria-label')).toContain('Revoke Firefox session')
    ;(revokeButton().element as HTMLElement).focus()
    await revokeButton().trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(wrapper.get('[data-test="confirm-revoke-session"]').element)
    await row()
      .findAll('button')
      .find((b) => b.text() === 'Cancel')!
      .trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="confirm-revoke-session"]').exists()).toBe(false)
    expect(document.activeElement).toBe(revokeButton().element)
    // Confirming sign-out-others returns focus to the (still mounted) header button.
    ;(othersButton().element as HTMLElement).focus()
    await othersButton().trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="confirm-revoke-others"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/auth/sessions/revoke-others', { method: 'POST' })
    expect(document.activeElement).toBe(othersButton().element)
    wrapper.unmount()
  })

  it('SecuritySessions disarms sign-out-everywhere when no other sessions remain', async () => {
    vi.stubGlobal('useConsoleAuth', () => ({
      legacyBasicAuth: ref(false),
      refresh: vi.fn(),
    }))
    let sessions = [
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
      if (options.method === 'DELETE') {
        sessions = sessions.filter((s) => s.id !== 's2')
        return {}
      }
      throw new Error('unexpected ' + path)
    })
    const wrapper = mount(SecuritySessions, { global })
    await flushPromises()
    await wrapper.get('[data-test="revoke-others"]').trigger('click')
    expect(wrapper.text()).toContain('Sign out all 1 other session?')
    await wrapper.get('[data-test="revoke-session"]').trigger('click')
    await wrapper.get('[data-test="confirm-revoke-session"]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('Sign out all')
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
    vi.stubGlobal('userinfoEncodingProblemDetails', () => null)
    vi.stubGlobal('SSLMODE_OPTIONS', ['require', 'disable'])
    vi.stubGlobal('apiUpdateHyperdriveConnection', update)
    const wrapper = mount(HyperdriveConnectionDialog, {
      props: {
        cell: 'cell-1',
        hyperdrive: { hyperdrive_id: 'hd1', name: 'pg', origin: 'postgres://db.example.com/app' },
      },
      global: { ...global, stubs: { teleport: true } },
    })
    // Typing (not pasting) into the paste-URL box alone also counts as dirty:
    // that text may itself be a connection URL carrying a password.
    await wrapper.findAll('input')[0]!.setValue('postgres://user:pass@db.example.com/app')
    await button(wrapper, 'Cancel').trigger('click')
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(wrapper.text()).toContain('Discard entered connection details?')
    await button(wrapper, 'Keep editing').trigger('click')
    await wrapper.findAll('input')[0]!.setValue('')
    // Typing a credential makes the dialog dirty; Cancel now asks instead of closing.
    await wrapper.get('input#hyperdrive-password').setValue('s3cret')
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

  it('api-keys page revokes only from its confirmation dialog and cannot be cancelled mid-delete', async () => {
    vi.stubGlobal('definePageMeta', () => undefined)
    const refresh = vi.fn(async () => undefined)
    const key = {
      id: 'k1',
      label: 'ci-key',
      scopes: ['workers:read'],
      createdAt: '2026-01-01T00:00:00Z',
      expiresAt: null,
      revokedAt: null,
      lastUsedAt: null,
    }
    vi.stubGlobal('useLazyAsyncData', () => ({
      data: ref({ keys: [key] }),
      pending: ref(false),
      error: ref(null),
      refresh,
    }))
    let resolveDelete!: (v: unknown) => void
    api.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve
        })
    )
    vi.stubGlobal('useTeamSelection', () => ({
      activeTeam: ref('team-1'),
      teams: ref([{ teamId: 'team-1', name: 'Team One' }]),
      refresh: vi.fn(),
    }))
    vi.stubGlobal('onMounted', onMounted)
    const wrapper = mount(ApiKeysPage, {
      global: {
        components: { ...global.components, UiDialog: Dialog },
        stubs: { teleport: true },
      },
    })
    expect(wrapper.text()).toContain('Cloudflare DNS')
    await button(wrapper, 'Revoke').trigger('click')
    expect(wrapper.text()).toContain("Revoke 'ci-key'?")
    expect(api).not.toHaveBeenCalled()
    await button(wrapper, 'Revoke key').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/api-keys/k1', { method: 'DELETE' })
    // While the delete is in flight the dialog cannot be dismissed.
    expect(button(wrapper, 'Cancel').attributes('disabled')).toBeDefined()
    await wrapper.get('.dlg-backdrop').trigger('click')
    expect(wrapper.text()).toContain("Revoke 'ci-key'?")
    resolveDelete({})
    await flushPromises()
    expect(refresh).toHaveBeenCalled()
    expect(wrapper.text()).not.toContain("Revoke 'ci-key'?")
  })

  it('backups page removes a destination only from its confirmation dialog', async () => {
    vi.stubGlobal('definePageMeta', () => undefined)
    vi.stubGlobal('useRoute', () => ({ query: { tab: 'destinations' } }))
    vi.stubGlobal('useVisiblePolling', () => undefined)
    vi.stubGlobal('useI18n', () => ({ t: (key: string) => key }))
    vi.stubGlobal('stepUpDownload', vi.fn())
    const refreshDests = vi.fn(async () => undefined)
    vi.stubGlobal('useLazyAsyncData', (key: string) =>
      key === 'backup-destinations'
        ? {
            data: ref({
              destinations: [
                {
                  id: 'd1',
                  name: 'offsite-1',
                  endpoint: 'https://acct.example.com',
                  bucket: 'bk',
                  region: 'auto',
                  prefix: 'nightly',
                  enabled: true,
                },
              ],
            }),
            refresh: refreshDests,
          }
        : { data: ref({ backups: [] }), pending: ref(false), error: ref(null), refresh: vi.fn() }
    )
    let rejectDelete!: (e: Error) => void
    api.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectDelete = reject
        })
    )
    const wrapper = mount(BackupsPage, {
      global: {
        components: { ...global.components, UiDialog: Dialog },
        stubs: { teleport: true },
      },
    })
    await flushPromises()
    // The enable/disable toggle names its destination and current state, and
    // the row's Remove button names the destination too.
    const toggle = wrapper.get('.st-toggle')
    expect(toggle.attributes('aria-label')).toBe('Disable destination offsite-1')
    // The label already names the action, so the toggle is not also a
    // pressed-state button (that would announce the opposite state).
    expect(toggle.attributes('aria-pressed')).toBeUndefined()
    expect(toggle.attributes('title')).toBe('Disable destination')
    expect(button(wrapper, 'Remove').attributes('aria-label')).toBe('Remove destination offsite-1')
    await button(wrapper, 'Remove').trigger('click')
    expect(wrapper.text()).toContain("Remove 'offsite-1'?")
    expect(api).not.toHaveBeenCalled()
    await button(wrapper, 'Cancel').trigger('click')
    expect(wrapper.text()).not.toContain("Remove 'offsite-1'?")
    await button(wrapper, 'Remove').trigger('click')
    await wrapper.get('input[aria-label="Confirm offsite-1"]').setValue('offsite-1')
    await wrapper.get('form.confirm-delete').trigger('submit')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/backup-destinations/d1', { method: 'DELETE' })
    // Mid-flight the dialog cannot be cancelled or backdrop-dismissed…
    expect(button(wrapper, 'Cancel').attributes('disabled')).toBeDefined()
    await wrapper.get('.dlg-backdrop').trigger('click')
    expect(wrapper.text()).toContain("Remove 'offsite-1'?")
    // …and a failed delete leaves it open for a retry.
    rejectDelete(new Error('boom'))
    await flushPromises()
    expect(wrapper.text()).toContain("Remove 'offsite-1'?")
    expect(refreshDests).not.toHaveBeenCalled()
    api.mockResolvedValue({})
    await wrapper.get('form.confirm-delete').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).not.toContain("Remove 'offsite-1'?")
    expect(refreshDests).toHaveBeenCalled()
  })

  it('browser-run page removes a binding only from its confirmation dialog', async () => {
    vi.stubGlobal('definePageMeta', () => undefined)
    vi.stubGlobal('useRoute', () => ({ query: {} }))
    vi.stubGlobal('useTeamSelection', () => ({ activeTeam: ref('team-1') }))
    let rejectSet!: (e: Error) => void
    const setBinding = vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          rejectSet = reject
        })
    )
    vi.stubGlobal('apiSetBrowserBinding', setBinding)
    vi.stubGlobal('apiListBrowserRuns', async () => ({ runs: [] }))
    const support = { status: 'unavailable', note: 'n/a' }
    vi.stubGlobal('useLazyAsyncData', () => ({
      data: ref({
        capability: true,
        capabilitiesKnown: true,
        totals: { workers: 1, bindings: 1 },
        engine: 'test',
        runnerName: 'runner',
        support: {
          browserSessions: support,
          quickActions: support,
          runs: support,
          liveSessions: support,
        },
        workers: [
          {
            workerId: 'team-1:shop',
            name: 'shop',
            teamId: 'team-1',
            bindings: [{ name: 'BROWSER' }],
            activeVersionId: 'v1234567890123456789',
            hostnames: ['shop.example.com'],
          },
        ],
      }),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(),
    }))
    api.mockImplementation(async (path: string) =>
      path.includes('/workers') ? { workers: [] } : {}
    )
    const wrapper = mount(
      defineComponent({
        setup: () => () => h(Suspense, null, { default: () => h(BrowserRunPage) }),
      }),
      {
        global: {
          components: { ...global.components, UiDialog: Dialog },
          stubs: { teleport: true },
        },
      }
    )
    await flushPromises()
    await button(wrapper, 'Remove').trigger('click')
    expect(wrapper.text()).toContain('Remove browser binding from shop?')
    expect(setBinding).not.toHaveBeenCalled()
    await button(wrapper, 'Remove binding').trigger('click')
    await flushPromises()
    expect(setBinding).toHaveBeenCalledWith('cell-1', 'team-1', 'shop', { action: 'remove' })
    // Mid-flight the dialog cannot be cancelled or backdrop-dismissed, and a
    // failed removal leaves it open.
    expect(button(wrapper, 'Cancel').attributes('disabled')).toBeDefined()
    await wrapper.get('.dlg-backdrop').trigger('click')
    expect(wrapper.text()).toContain('Remove browser binding from shop?')
    rejectSet(new Error('boom'))
    await flushPromises()
    expect(wrapper.text()).toContain('Remove browser binding from shop?')
    setBinding.mockResolvedValue({})
    await button(wrapper, 'Remove binding').trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('Remove browser binding from shop?')
    expect(setBinding).toHaveBeenCalledTimes(2)
  })

  it('workflow action confirmations disarm when the inspected instance or cell scope changes', async () => {
    vi.stubGlobal('definePageMeta', () => undefined)
    vi.stubGlobal('useRoute', () => ({ params: { name: 'order-flow' }, query: {} }))
    const activeCell = ref('cell-1')
    vi.stubGlobal('useCellSelection', () => ({ activeCell }))
    vi.stubGlobal('useLazyAsyncData', () => ({
      data: ref({ instances: [] }),
      refresh: vi.fn(async () => undefined),
    }))
    vi.stubGlobal('waitForOp', async () => ({
      status: 'DONE',
      result: { status: 'queued', instanceId: 'inst-1' },
    }))
    api.mockImplementation(async (path: string, options: { method?: string } = {}) => {
      if (path.endsWith('/services') && !options.method)
        return {
          workflows: [
            {
              workflowId: 'wf1',
              workerId: 'team-1:shop',
              name: 'order-flow',
              className: 'OrderFlow',
              teamId: 'team-1',
            },
          ],
        }
      if (options.method === 'POST') return { opId: 'op-1' }
      throw new Error('unexpected ' + path)
    })
    const wrapper = mount(WorkflowPage, {
      global: { components: global.components, stubs: { teleport: true } },
    })
    const actionOps = () =>
      api.mock.calls.filter(
        ([, o]) =>
          (o as { method?: string; body?: { kind?: string } } | undefined)?.method === 'POST' &&
          (o as { body?: { kind?: string } }).body?.kind === 'WF_ACTION'
      )
    const inspect = async () => {
      await wrapper.get('input[aria-label="Instance id"]').setValue('inst-1')
      await button(wrapper, 'Inspect').trigger('click')
      await flushPromises()
    }

    await flushPromises()
    await inspect()
    await button(wrapper, 'Pause').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Pause instance inst-1?')
    await wrapper.get('input[aria-label="Instance id"]').setValue('inst-2')
    await flushPromises()
    expect(wrapper.text()).not.toContain('Pause instance inst-1?')
    expect(actionOps()).toHaveLength(0)

    await inspect()
    await button(wrapper, 'Pause').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Pause instance inst-1?')
    activeCell.value = 'cell-2'
    await flushPromises()
    expect(wrapper.text()).not.toContain('Pause instance inst-1?')
    expect(actionOps()).toHaveLength(0)
    wrapper.unmount()
  })

  it('workflow page confirms terminate and stays quiet on a pending-blocked inspect', async () => {
    vi.stubGlobal('definePageMeta', () => undefined)
    vi.stubGlobal('useRoute', () => ({ params: { name: 'order-flow' }, query: {} }))
    const toastOk = vi.fn()
    const toastErr = vi.fn()
    vi.stubGlobal('useToasts', () => ({ ok: toastOk, err: toastErr }))
    vi.stubGlobal('useLazyAsyncData', () => ({
      data: ref({ instances: [] }),
      refresh: vi.fn(async () => undefined),
    }))
    let resolveOp!: (v: unknown) => void
    let opCalls = 0
    let deferNextOp = false
    const waitForOp = vi.fn(() => {
      if (deferNextOp) {
        deferNextOp = false
        return new Promise((resolve) => {
          resolveOp = resolve
        })
      }
      opCalls++
      // Ops: 1 inspect, 2 terminate, 3 re-inspect, 4 pause (deferred), 5 re-inspect.
      if (opCalls === 4)
        return new Promise((resolve) => {
          resolveOp = resolve
        })
      return Promise.resolve({
        status: 'DONE',
        result: { status: 'queued', instanceId: 'inst-1' },
      })
    })
    vi.stubGlobal('waitForOp', waitForOp)
    api.mockImplementation(async (path: string, options: { method?: string } = {}) => {
      if (path.endsWith('/services') && !options.method)
        return {
          workflows: [
            {
              workflowId: 'wf1',
              workerId: 'team-1:shop',
              name: 'order-flow',
              className: 'OrderFlow',
              teamId: 'team-1',
            },
          ],
        }
      if (options.method === 'POST') return { opId: 'op-1' }
      throw new Error('unexpected ' + path)
    })
    const wrapper = mount(WorkflowPage, {
      global: { components: global.components, stubs: { teleport: true } },
    })
    await flushPromises()
    await wrapper.get('input[aria-label="Instance id"]').setValue('inst-1')
    await button(wrapper, 'Inspect').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Pause')
    // Terminate asks first; cancelling submits nothing.
    await button(wrapper, 'Terminate').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Terminate instance inst-1?')
    const actionOps = () =>
      api.mock.calls.filter(
        ([, o]) =>
          (o as { method?: string; body?: { kind?: string } } | undefined)?.method === 'POST' &&
          (o as { body?: { kind?: string } }).body?.kind === 'WF_ACTION'
      )
    expect(actionOps()).toHaveLength(0)
    await button(wrapper, 'Cancel').trigger('click')
    expect(actionOps()).toHaveLength(0)
    // While a Pause op is in flight, Inspect is disabled and an Enter-key
    // inspect cannot produce the misleading pending-guard failure toast.
    await button(wrapper, 'Terminate').trigger('click')
    await button(wrapper, 'Terminate instance').trigger('click')
    await flushPromises()
    expect(actionOps()).toHaveLength(1)
    toastErr.mockClear()
    // Pause is a two-step production action: the first click only explains
    // what happens to in-flight work, and cancelling submits nothing.
    await button(wrapper, 'Pause').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Pause instance inst-1?')
    expect(wrapper.text()).toContain('A step already in flight can finish')
    expect(actionOps()).toHaveLength(1)
    await button(wrapper, 'Cancel').trigger('click')
    await flushPromises()
    expect(actionOps()).toHaveLength(1)
    await button(wrapper, 'Pause').trigger('click')
    await button(wrapper, 'Pause instance').trigger('click')
    await flushPromises()
    expect(actionOps()).toHaveLength(2)
    expect(button(wrapper, 'Working…').attributes('disabled')).toBeDefined()
    await wrapper.get('input[aria-label="Instance id"]').trigger('keydown.enter')
    await flushPromises()
    expect(toastErr).not.toHaveBeenCalledWith(expect.stringContaining('op did not complete'))
    resolveOp({ status: 'DONE', result: { status: 'paused', instanceId: 'inst-1' } })
    await flushPromises()
    // Restart likewise explains that current progress is not resumed before
    // the operator confirms it.
    const actionsBeforeRestart = actionOps().length
    await button(wrapper, 'Restart').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Restart instance inst-1?')
    expect(wrapper.text()).toContain('instead of resuming current progress')
    expect(actionOps()).toHaveLength(actionsBeforeRestart)
    await button(wrapper, 'Restart instance').trigger('click')
    await flushPromises()
    expect(actionOps()).toHaveLength(actionsBeforeRestart + 1)
    // A duplicate create submit while one is in flight is likewise quiet:
    // the pending guard adds no misleading "create failed" toast.
    toastErr.mockClear()
    deferNextOp = true
    await button(wrapper, 'New instance').trigger('click')
    const createForm = () =>
      wrapper.findAll('form').find((f) => f.text().includes('Start instance'))!
    await createForm().get('textarea').setValue('{}')
    await button(wrapper, 'Start instance').trigger('click')
    await flushPromises()
    await createForm().trigger('submit')
    await flushPromises()
    expect(toastErr).not.toHaveBeenCalledWith(expect.stringContaining('create failed'))
    resolveOp({ status: 'DONE', result: { instanceId: 'inst-2' } })
    await flushPromises()
  })

  it('KV bulk delete validates key names and previews the distinct count before submitting', async () => {
    vi.stubGlobal('definePageMeta', () => undefined)
    vi.stubGlobal('useRoute', () => ({ params: { namespace: 'ns1' }, query: {} }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    vi.stubGlobal('waitForOp', async (_cell: string, opId: string) =>
      opId === 'KV_LIST'
        ? { status: 'DONE', result: { keys: [], complete: true } }
        : { status: 'DONE', result: { deleted: 2 } }
    )
    api.mockImplementation(
      async (path: string, options: { method?: string; body?: { kind?: string } } = {}) => {
        if (path.endsWith('/kv/namespaces'))
          return {
            namespaces: [{ namespaceId: 'ns1', title: 'ns1', createdAt: '2026-01-01T00:00:00Z' }],
          }
        if (options.method === 'POST') return { opId: options.body?.kind ?? 'op' }
        return {}
      }
    )
    const wrapper = mount(KvPage, {
      global: { components: global.components, stubs: { teleport: true } },
    })
    await flushPromises()
    await button(wrapper, 'Bulk delete').trigger('click')
    const form = () =>
      wrapper.findAll('form').find((f) => f.text().includes('Keys to delete (JSON)'))!
    const bulkDeleteOps = () =>
      api.mock.calls.filter(
        ([, o]) => (o as { body?: { kind?: string } } | undefined)?.body?.kind === 'KV_BULK_DELETE'
      )
    // Non-string and empty keys are rejected inline, before any confirmation.
    await wrapper.get('textarea').setValue('["a", 1]')
    await form().trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('valid KV key names')
    expect(bulkDeleteOps()).toHaveLength(0)
    await wrapper.get('textarea').setValue('[""]')
    await form().trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('valid KV key names')
    expect(bulkDeleteOps()).toHaveLength(0)
    // A valid list previews the distinct count; confirming submits exactly those keys.
    await wrapper.get('textarea').setValue('["a", "a", "b"]')
    await form().trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Delete 2 keys?')
    expect(bulkDeleteOps()).toHaveLength(0)
    await form().trigger('submit')
    await flushPromises()
    expect(bulkDeleteOps()).toHaveLength(1)
    expect(
      (bulkDeleteOps()[0]![1] as { body: { payload: { keys: string[] } } }).body.payload.keys
    ).toEqual(['a', 'b'])
  })
})
