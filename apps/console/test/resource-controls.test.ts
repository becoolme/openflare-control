import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { computed, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import I18nText from '~/components/I18nText.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'

type Handler = (path: string, method: string, body?: Record<string, unknown>) => unknown
let handler: Handler = () => ({})
const calls: { path: string; method: string; body?: Record<string, unknown> }[] = []
const state = new Map<string, ReturnType<typeof ref>>()
const shared = (key: string, init?: () => unknown) => {
  if (!state.has(key)) state.set(key, ref(init?.()))
  return state.get(key)
}

vi.stubGlobal('computed', computed)
vi.stubGlobal('ref', ref)
vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
vi.stubGlobal('useCopy', () => ({ copy: vi.fn() }))
vi.stubGlobal('useState', shared)
vi.stubGlobal('useCookie', (key: string, options?: { default?: () => unknown }) =>
  shared(key, options?.default)
)
vi.stubGlobal(
  '$fetch',
  async (path: string, options: { method?: string; body?: Record<string, unknown> } = {}) => {
    const method = options.method ?? 'GET'
    calls.push({ path, method, body: options.body })
    return { data: await handler(path, method, options.body) }
  }
)

const TeamsSettings = (await import('~/components/TeamsSettings.vue')).default
const R2S3Tokens = (await import('~/components/R2S3Tokens.vue')).default
const ExtensionCredentials = (await import('~/components/ExtensionCredentials.vue')).default
const AppStackSharedValues = (await import('~/components/AppStackSharedValues.vue')).default

const global = {
  components: { UiButton, UiBadge, UiBanner, I18nText },
  stubs: { teleport: true, UiIcon: true, UiSkeleton: true },
}
const refuse = (statusCode: number, code: string, message = code) =>
  Object.assign(new Error(message), { statusCode, data: { error: { code, message } } })
const writes = () => calls.filter((call) => call.method !== 'GET')
let wrapper: VueWrapper | undefined
async function show(component: Parameters<typeof mount>[0], props: Record<string, unknown> = {}) {
  wrapper = mount(component, { props, global, attachTo: document.body }) as VueWrapper
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  calls.length = 0
  state.clear()
  handler = () => ({})
})
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
})

describe('TeamsSettings', () => {
  let teams: { teamId: string; name: string; workers: number }[]
  let containers: { name: string; teamId: string }[]
  let refuseDelete = false
  beforeEach(() => {
    teams = [
      { teamId: 'acme', name: 'Acme', workers: 0 },
      { teamId: 'busy', name: 'Busy', workers: 2 },
    ]
    containers = [{ name: 'web', teamId: 'busy' }]
    refuseDelete = false
    handler = (path, method, body) => {
      if (path === '/api/v1/teams') return { teams: teams.map((team) => ({ ...team })) }
      if (path === '/api/v1/cells') return { cells: [{ cellId: 'c1', workerCount: 1 }] }
      if (path.startsWith('/api/v1/cells/c1/containers?kind=standalone&teamId='))
        return { containers }
      if (path.startsWith('/api/v1/cells/c1/workers?teamId='))
        return { workers: [{ name: 'api', teamId: 'busy' }] }
      const team = teams.find((entry) => path === `/api/v1/teams/${entry.teamId}`)!
      if (method === 'PATCH') {
        team.name = String(body?.name)
        return { team }
      }
      if (method === 'DELETE') {
        if (refuseDelete) {
          team.workers = 1
          throw refuse(409, 'OF_TEAM_NOT_EMPTY')
        }
        teams = teams.filter((entry) => entry !== team)
        return {}
      }
      throw new Error(`unexpected ${method} ${path}`)
    }
  })

  it('renames a team and keeps its ID', async () => {
    const view = await show(TeamsSettings)
    await view.get('[data-team="acme"] [data-team-rename]').trigger('click')
    const input = view.get<HTMLInputElement>('input[name="team-name"]')
    expect(input.element.value).toBe('Acme')
    await input.setValue('   ')
    await view.get('form').trigger('submit')
    expect(writes()).toEqual([])
    expect(view.text()).toContain('Enter a team name.')
    await input.setValue(' Acme Corp ')
    await view.get('form').trigger('submit')
    await flushPromises()
    expect(writes()).toEqual([
      { path: '/api/v1/teams/acme', method: 'PATCH', body: { name: 'Acme Corp' } },
    ])
    expect(view.get('[data-team="acme"]').text()).toContain('Acme Corp')
    expect(view.find('input[name="team-name"]').exists()).toBe(false)
  })

  it('deletes an empty team only after its ID is typed', async () => {
    const view = await show(TeamsSettings)
    await view.get('[data-team="acme"] [data-team-delete]').trigger('click')
    await flushPromises()
    expect(view.text()).toContain('No Workers or containers are left in this team.')
    const confirm = () =>
      view.findAll('button').filter((button) => button.text() === 'Delete team')[0]!
    expect(confirm().attributes('disabled')).toBeDefined()
    await view.get('[data-confirm-name]').setValue('Acme')
    expect(confirm().attributes('disabled')).toBeDefined()
    await view.get('[data-confirm-name]').setValue('acme')
    await confirm().trigger('click')
    await flushPromises()
    expect(writes()).toEqual([{ path: '/api/v1/teams/acme', method: 'DELETE', body: undefined }])
    expect(view.find('[data-team="acme"]').exists()).toBe(false)
    expect(view.emitted('deleted')).toEqual([['acme']])
  })

  it('lists the Workers and containers that block the deletion', async () => {
    const view = await show(TeamsSettings)
    await view.get('[data-team="busy"] [data-team-delete]').trigger('click')
    await flushPromises()
    expect(view.text()).toContain('2 Workers')
    const links = view.findAll('a')
    expect(links.map((link) => link.text())).toEqual(['api', 'web'])
    expect(links[0]!.attributes('href')).toBe('/workers/api?team=busy')
    await view.get('[data-confirm-name]').setValue('busy')
    const confirm = view.findAll('button').find((button) => button.text() === 'Delete team')!
    expect(confirm.attributes('disabled')).toBeDefined()
    expect(writes()).toEqual([])
  })

  it('explains a failed check for blockers without raw server text', async () => {
    const answer = handler
    handler = (path, method, body) => {
      if (path.includes('/containers?')) throw refuse(502, 'OF_CELL_NOT_ACTIVE', 'raw cell text')
      return answer(path, method, body)
    }
    const view = await show(TeamsSettings)
    await view.get('[data-team="acme"] [data-team-delete]').trigger('click')
    await flushPromises()
    expect(view.text()).toContain('References could not be loaded')
    expect(view.text()).not.toContain('raw cell text')
  })

  it('explains a refusal and shows what appeared since the check', async () => {
    refuseDelete = true
    const view = await show(TeamsSettings)
    await view.get('[data-team="acme"] [data-team-delete]').trigger('click')
    await flushPromises()
    await view.get('[data-confirm-name]').setValue('acme')
    await view
      .findAll('button')
      .find((button) => button.text() === 'Delete team')!
      .trigger('click')
    await flushPromises()
    expect(view.text()).toContain('This team still has Workers or containers.')
    expect(view.text()).toContain('1 Worker')
  })
})

describe('R2S3Tokens', () => {
  const token = {
    id: 't1',
    label: 'backup',
    accessKeyId: 'AK1',
    bucketId: null,
    bucketName: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
    revokedAt: null as string | null,
    lastUsedAt: null,
  }
  let list: (typeof token)[]
  beforeEach(() => {
    list = [{ ...token }]
    handler = (path, method, body) => {
      if (method === 'POST')
        return { token: { ...token, ...body, id: 't2', secretAccessKey: 'S3CRET' } }
      if (method === 'DELETE') {
        list[0]!.revokedAt = '2026-01-02T00:00:00.000Z'
        return {}
      }
      return path === '/api/v1/teams/acme/r2/tokens'
        ? { tokens: list, truncated: false }
        : { tokens: [], truncated: false }
    }
  })

  it('creates a bucket-pinned token and shows the secret once', async () => {
    const view = await show(R2S3Tokens, { team: 'acme', buckets: ['media'] })
    await view.get('[data-token-create]').trigger('click')
    await view.get('form').trigger('submit')
    expect(writes()).toEqual([])
    await view.get('input[name="r2-token-label"]').setValue('ci')
    await view.get('select[name="r2-token-bucket"]').setValue('media')
    await view.get('form').trigger('submit')
    await flushPromises()
    expect(writes()).toEqual([
      {
        path: '/api/v1/teams/acme/r2/tokens',
        method: 'POST',
        body: { label: 'ci', bucketName: 'media' },
      },
    ])
    expect(view.get('[data-one-time-secret]').text()).toContain('S3CRET')
    await view.get('[data-secret-done]').trigger('click')
    expect(view.text()).not.toContain('S3CRET')
  })

  it('drops the shown secret and an old revoke error when the context changes', async () => {
    const view = await show(R2S3Tokens, { team: 'acme', buckets: [] })
    await view.get('[data-token-create]').trigger('click')
    await view.get('input[name="r2-token-label"]').setValue('ci')
    await view.get('form').trigger('submit')
    await flushPromises()
    expect(view.text()).toContain('S3CRET')
    await view.setProps({ team: 'other' })
    await flushPromises()
    expect(view.text()).not.toContain('S3CRET')

    await view.setProps({ team: 'acme' })
    await flushPromises()
    const answer = handler
    handler = (path, method, body) => {
      if (method === 'DELETE') throw refuse(503, 'OF_CELL_NOT_ACTIVE', 'revoke failed')
      return answer(path, method, body)
    }
    await view.get('[data-token-revoke]').trigger('click')
    await view.get('[data-token-revoke-confirm]').trigger('click')
    await flushPromises()
    expect(view.text()).toContain('revoke failed')
    await view.get('[data-token-revoke]').trigger('click')
    expect(view.text()).not.toContain('revoke failed')
  })

  it('rejects an expiry in the past before calling the plane', async () => {
    const view = await show(R2S3Tokens, { team: 'acme', buckets: [] })
    await view.get('[data-token-create]').trigger('click')
    await view.get('input[name="r2-token-label"]').setValue('ci')
    await view.get('input[name="r2-token-expiry"]').setValue('2020-01-01T00:00')
    await view.get('form').trigger('submit')
    expect(view.text()).toContain('Choose a time in the future.')
    expect(writes()).toEqual([])
  })

  it('revokes after confirmation and follows the active team', async () => {
    const view = await show(R2S3Tokens, { team: 'acme', buckets: [] })
    await view.get('[data-token-revoke]').trigger('click')
    expect(writes()).toEqual([])
    await view.get('[data-token-revoke-confirm]').trigger('click')
    await flushPromises()
    expect(writes()).toEqual([
      { path: '/api/v1/teams/acme/r2/tokens/t1', method: 'DELETE', body: undefined },
    ])
    expect(view.find('[data-token-revoke]').exists()).toBe(false)
    await view.setProps({ team: 'other' })
    await flushPromises()
    expect(calls.at(-1)!.path).toBe('/api/v1/teams/other/r2/tokens')
    expect(view.find('[data-token]').exists()).toBe(false)
  })
})

describe('ExtensionCredentials', () => {
  const base = '/api/v1/system/extensions/hello/credentials'
  const credential = {
    id: 'k1',
    extensionId: 'hello',
    label: 'prod',
    scopes: ['workers:read'],
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
    revoked: false,
    revokedAt: null,
    lastUsedAt: null,
  }
  beforeEach(() => {
    handler = (_path, method, body) =>
      method === 'POST'
        ? { credential: { ...credential, ...body, id: 'k2', token: 'ofk_once' } }
        : method === 'DELETE'
          ? {}
          : { credentials: [credential], truncated: false }
  })

  it('issues a scoped credential and shows it once', async () => {
    const view = await show(ExtensionCredentials, { extensionId: 'hello' })
    await view.get('[data-credential-create]').trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(
      view.get('input[name="extension-credential-label"]').element
    )
    await view.get('input[name="extension-credential-label"]').setValue('ci')
    await view.get('form').trigger('submit')
    expect(writes()).toEqual([])
    expect(view.get('#extension-credential-scopes-error').text()).not.toBe('')
    await view.get('#extension-credential-permission-first').setValue('read')
    await view.get('form').trigger('submit')
    await flushPromises()
    const [write] = writes()
    expect(write).toMatchObject({ path: base, method: 'POST', body: { label: 'ci' } })
    expect(write!.body!.scopes).toEqual(['workers:read'])
    expect(view.get('[data-one-time-secret]').text()).toContain('ofk_once')
    await view.get('[data-secret-done]').trigger('click')
    expect(view.text()).not.toContain('ofk_once')
  })

  it('revokes only after confirmation', async () => {
    const view = await show(ExtensionCredentials, { extensionId: 'hello' })
    await view.get('[data-credential-revoke]').trigger('click')
    expect(writes()).toEqual([])
    await view.get('[data-credential-revoke-confirm]').trigger('click')
    await flushPromises()
    expect(writes()).toEqual([{ path: `${base}/k1`, method: 'DELETE', body: undefined }])
  })
})

describe('AppStackSharedValues', () => {
  const props = { cell: 'c1', team: 'acme', stackId: 's1' }
  const rotatePath = '/api/v1/cells/c1/teams/acme/container-stacks/s1/shared-values/v1/rotate'
  const member = (serviceKey: string, key: string, id = 's1') => ({
    stack: {
      id,
      serviceKey,
      sharedValues: [
        {
          valueId: 'v1',
          helper: 'password',
          sensitive: true,
          references: [{ kind: 'secret', key }],
        },
      ],
    },
  })
  let containers: unknown[]
  beforeEach(() => {
    containers = [
      member('db', 'POSTGRES_PASSWORD'),
      member('web', 'DB_PASSWORD'),
      member('other', 'NOPE', 's2'),
      { stack: null },
    ]
    handler = (path, method, body) => {
      if (path === '/api/v1/cells') return { cells: [{ cellId: 'c1', workerCount: 1 }] }
      return method === 'POST'
        ? {
            stackId: 's1',
            valueId: 'v1',
            generated: body?.value === undefined,
            ...(body?.value === undefined ? { value: 'fresh-value' } : {}),
            rotated: [{}, {}],
          }
        : { containers }
    }
  })

  it('stays hidden for a stack without shared values', async () => {
    containers = [{ stack: { id: 's1', serviceKey: 'web', sharedValues: [] } }]
    const view = await show(AppStackSharedValues, props)
    expect(view.find('[data-stack-values]').exists()).toBe(false)
  })

  it('names every affected service, rotates and shows the generated value once', async () => {
    const view = await show(AppStackSharedValues, props)
    expect(view.findAll('[data-stack-value]')).toHaveLength(1)
    expect(view.text()).not.toContain('NOPE')
    await view.get('[data-stack-rotate]').trigger('click')
    expect(view.get('form').text()).toContain('db, web')
    expect(view.get('form').text()).toContain('An existing database keeps its old password')
    expect(writes()).toEqual([])
    await view.get('form').trigger('submit')
    await flushPromises()
    expect(writes()).toEqual([{ path: rotatePath, method: 'POST', body: { confirm: true } }])
    expect(view.emitted('rotated')).toHaveLength(1)
    expect(view.get('[data-one-time-secret]').text()).toContain('fresh-value')
    await view.get('[data-secret-done]').trigger('click')
    expect(view.text()).not.toContain('fresh-value')
  })

  it('names services that moved to another cell and refuses a partial list', async () => {
    const answer = handler
    let reachable = true
    handler = (path, method, body) => {
      if (path === '/api/v1/cells')
        return {
          cells: [
            { cellId: 'c1', workerCount: 1 },
            { cellId: 'c2', workerCount: 0 },
          ],
        }
      if (path === '/api/v1/cells/c2/teams/acme/containers') {
        if (!reachable) throw refuse(503, 'OF_CELL_NOT_ACTIVE', 'cell c2 is away')
        return { containers: [member('worker', 'QUEUE_PASSWORD')] }
      }
      return answer(path, method, body)
    }
    let view = await show(AppStackSharedValues, props)
    expect(view.text()).toContain('(c2)')
    await view.get('[data-stack-rotate]').trigger('click')
    expect(view.get('form').text()).toContain('db, web, worker')
    view.unmount()

    reachable = false
    view = await show(AppStackSharedValues, props)
    expect(view.find('[data-stack-rotate]').exists()).toBe(false)
    expect(view.text()).toContain('cell c2 is away')
  })

  it('requires and sends a value entered by the operator', async () => {
    const view = await show(AppStackSharedValues, props)
    await view.get('[data-stack-rotate]').trigger('click')
    await view.get('select[name="stack-value-mode"]').setValue('custom')
    await view.get('form').trigger('submit')
    expect(view.text()).toContain('Enter the new value.')
    expect(writes()).toEqual([])
    await view.get('input[name="stack-value-custom"]').setValue('from-database')
    await view.get('form').trigger('submit')
    await flushPromises()
    expect(writes()[0]!.body).toEqual({ confirm: true, value: 'from-database' })
    expect(view.find('[data-one-time-secret]').exists()).toBe(false)
  })

  it('keeps the dialog open and explains a refused rotation', async () => {
    const view = await show(AppStackSharedValues, props)
    handler = (_path, method) => {
      if (method === 'POST') throw refuse(409, 'OF_STACK_VALUE_REFERENCE_CHANGED')
      return { containers }
    }
    await view.get('[data-stack-rotate]').trigger('click')
    await view.get('form').trigger('submit')
    await flushPromises()
    expect(view.get('form').text()).toContain('no longer uses the shared value')
    expect(view.emitted('rotated')).toBeUndefined()
  })
})
