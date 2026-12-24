import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Button from '~/components/ui/Button.vue'
import Segment from '~/components/ui/Segment.vue'
import Segmented from '~/components/ui/Segmented.vue'
import { translate, useI18n } from '~/composables/useI18n'
import {
  deployHookCurl,
  deployHookPath,
  deployHookSecretPath,
  isValidDeployHookEnv,
} from '~/utils/deployHook'

const hookApi = vi.hoisted(() => ({
  worker: vi.fn(),
  app: vi.fn(),
  consoleApi: vi.fn(),
  list: vi.fn(),
  create: vi.fn(),
  revokeSecret: vi.fn(),
}))

vi.mock('~/composables/useConsoleApi', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    apiWorkerDeployHook: (...args: unknown[]) => hookApi.worker(...args),
    apiAppDeployHook: (...args: unknown[]) => hookApi.app(...args),
    apiListDeployHooks: (...args: unknown[]) => hookApi.list(...args),
    apiCreateDeployHook: (...args: unknown[]) => hookApi.create(...args),
    apiRevokeDeployHook: (...args: unknown[]) => hookApi.revokeSecret(...args),
    consoleApi: (...args: unknown[]) => hookApi.consoleApi(...args),
  }
})

const writeText = vi.fn()
// useAction/useCopy rely on Nuxt auto-imported globals in the app; stub them
// the way app-source.test.ts does so the composables run outside Nuxt.
vi.stubGlobal('ref', ref)
vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
vi.stubGlobal('navigator', { clipboard: { writeText }, language: 'en-US', languages: ['en-US'] })

const { default: DeployHookCard } = await import('~/components/DeployHookCard.vue')

const global = { components: { UiButton: Button, UiSegmented: Segmented, UiSegment: Segment } }

function mountCard(props: Record<string, unknown>) {
  return mount(DeployHookCard, { props, global })
}

describe('deployHook utils', () => {
  it('builds worker and container paths with encoded segments and full query', () => {
    expect(
      deployHookPath('worker', 'cell 1', 'team-1', 'api', {
        env: 'prod',
        build: 'latest',
        cache: false,
      })
    ).toBe(
      '/api/v1/cells/cell%201/teams/team-1/workers/api/deploy-hook?env=prod&build=latest&cache=0'
    )
    expect(
      deployHookPath('container', 'local', 'team-1', 'web-app', {
        env: null,
        build: 'current',
        cache: true,
      })
    ).toBe('/api/v1/cells/local/teams/team-1/containers/web-app/deploy-hook?build=current&cache=1')
  })

  it('omits an empty env and renders a curl with a placeholder credential', () => {
    const path = deployHookPath('worker', 'local', 't', 'w', {
      env: '  ',
      build: 'latest',
      cache: true,
    })
    expect(path).not.toContain('env=')
    expect(deployHookCurl(path)).toBe(
      `curl -X POST -H "Authorization: Bearer YOUR_API_KEY" "${path}"`
    )
    expect(deployHookCurl('/x?y=1', 'https://plane.example.com/')).toBe(
      'curl -X POST -H "Authorization: Bearer YOUR_API_KEY" "https://plane.example.com/x?y=1"'
    )
  })

  it('builds secret trigger paths and credential-free curls', () => {
    expect(deployHookSecretPath('worker', 'dh_1', 'dhk_s')).toBe(
      '/api/v1/deploy-hooks/workers/dh_1/dhk_s/trigger'
    )
    expect(deployHookSecretPath('container', 'dh_2', 'dhk_s')).toBe(
      '/api/v1/deploy-hooks/containers/dh_2/dhk_s/trigger'
    )
    expect(
      deployHookCurl('/api/v1/deploy-hooks/workers/dh_1/dhk_s/trigger', null, {
        authorization: false,
      })
    ).toBe('curl -X POST "/api/v1/deploy-hooks/workers/dh_1/dhk_s/trigger"')
  })

  it('validates environment slugs the way the plane does', () => {
    expect(isValidDeployHookEnv('')).toBe(true)
    expect(isValidDeployHookEnv('prod-1')).toBe(true)
    expect(isValidDeployHookEnv('Prod')).toBe(false)
    expect(isValidDeployHookEnv('bad env')).toBe(false)
    expect(isValidDeployHookEnv('a'.repeat(64))).toBe(false)
  })
})

describe('DeployHookCard', () => {
  afterEach(() => useI18n().setLocale('en'))

  beforeEach(() => {
    hookApi.worker.mockReset()
    hookApi.app.mockReset()
    hookApi.consoleApi.mockReset()
    hookApi.list.mockReset()
    hookApi.list.mockResolvedValue({ hooks: [] })
    hookApi.create.mockReset()
    hookApi.revokeSecret.mockReset()
    writeText.mockReset()
    writeText.mockResolvedValue(undefined)
  })

  it('prefills the hook URL from the current parameters and updates cache/build live', async () => {
    const wrapper = mountCard({
      kind: 'container',
      cell: 'local',
      teamId: 'team-1',
      name: 'web',
      environment: 'production',
    })
    const url = () =>
      (wrapper.get('[data-test="deploy-hook-url"]').element as HTMLInputElement).value
    expect(url()).toBe(
      '/api/v1/cells/local/teams/team-1/containers/web/deploy-hook?env=production&build=latest&cache=1'
    )

    await wrapper.get('[data-test="deploy-hook-cache"]').setValue(false)
    expect(url()).toContain('cache=0')

    const segments = wrapper.findAll('[data-deploy-hook-card] .seg button')
    expect(segments).toHaveLength(2)
    await segments[1]!.trigger('click')
    expect(url()).toContain('build=current')
  })

  it('blocks triggering with an invalid env and names the problem inline', async () => {
    const wrapper = mountCard({
      kind: 'worker',
      cell: 'local',
      teamId: 'team-1',
      name: 'api',
      environment: 'prod',
    })
    await wrapper.get('[data-test="deploy-hook-env"]').setValue('Bad Env')
    const trigger = wrapper.get('[data-test="deploy-hook-trigger"]')
    expect((trigger.element as HTMLButtonElement).disabled).toBe(true)
    expect(wrapper.text()).toContain('lowercase slug')
    await trigger.trigger('click')
    expect(hookApi.worker).not.toHaveBeenCalled()
  })

  it('triggers through the API with the chosen parameters and emits the result', async () => {
    hookApi.app.mockResolvedValue({
      action: 'rebuild',
      built: true,
      hook: { env: 'production', build: 'latest', cache: false },
    })
    const wrapper = mountCard({
      kind: 'container',
      cell: 'local',
      teamId: 'team-1',
      name: 'web',
      environment: 'production',
      deploymentsTo: '/apps/web/deployments?team=team-1',
    })
    await wrapper.get('[data-test="deploy-hook-cache"]').setValue(false)
    await wrapper.get('[data-test="deploy-hook-trigger"]').trigger('click')
    await flushPromises()

    expect(hookApi.app).toHaveBeenCalledWith('local', 'team-1', 'web', {
      env: 'production',
      build: 'latest',
      cache: false,
    })
    const emitted = wrapper.emitted('triggered')
    expect(emitted).toHaveLength(1)
    expect(emitted![0]![0]).toMatchObject({ action: 'rebuild', built: true })
    const link = wrapper.find('a[href="/apps/web/deployments?team=team-1"]')
    expect(link.exists()).toBe(true)
  })

  it('localizes the API keys link', () => {
    useI18n().setLocale('zh-CN')
    const wrapper = mountCard({
      kind: 'worker',
      cell: 'local',
      teamId: 'team-1',
      name: 'api',
      environment: 'prod',
    })
    expect(wrapper.get('a[href="/api-keys"]').text()).toBe(translate('zh-CN', 'adminApiKeys.title'))
    expect(wrapper.text()).not.toContain('API keys')
  })

  it('formats secret hook timestamps in the active locale', async () => {
    hookApi.list.mockResolvedValue({
      hooks: [
        {
          id: 'dh_9',
          label: 'nightly',
          targetKind: 'app',
          targetId: 'ctr_1',
          teamId: 'team-1',
          cellId: 'local',
          createdAt: '2026-12-15T00:00:00Z',
          lastUsedAt: '2026-12-16T00:00:00Z',
          revokedAt: null,
        },
      ],
    })
    useI18n().setLocale('zh-CN')
    const wrapper = mountCard({
      kind: 'container',
      cell: 'local',
      teamId: 'team-1',
      name: 'web',
      environment: 'production',
    })
    await flushPromises()
    const options: Intl.DateTimeFormatOptions = {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
    }
    const zhTime = new Intl.DateTimeFormat('zh-CN', options).format(
      new Date('2026-12-16T00:00:00Z')
    )
    // zh-CN renders the date year-first with a 24-hour clock, so this catches
    // a formatter that ignores the active locale.
    expect(zhTime).not.toBe(
      new Intl.DateTimeFormat('en', options).format(new Date('2026-12-16T00:00:00Z'))
    )
    expect(wrapper.text()).toContain(zhTime)
  })

  it('copies a curl with a placeholder credential, never a real key', async () => {
    const wrapper = mountCard({
      kind: 'worker',
      cell: 'local',
      teamId: 'team-1',
      name: 'api',
      environment: 'prod',
    })
    await wrapper.get('[data-test="deploy-hook-copy-curl"]').trigger('click')
    expect(writeText).toHaveBeenCalledTimes(1)
    const copied = String(writeText.mock.calls[0]![0])
    expect(copied).toContain('curl -X POST')
    expect(copied).toContain('Bearer YOUR_API_KEY')
    expect(copied).toContain('/workers/api/deploy-hook?env=prod&build=latest&cache=1')
  })

  it('prefills a Worker environment from the environment endpoint when not given', async () => {
    hookApi.consoleApi.mockResolvedValue({ environment: 'staging' })
    const wrapper = mountCard({
      kind: 'worker',
      cell: 'local',
      teamId: 'team-1',
      name: 'api',
    })
    await flushPromises()
    expect(hookApi.consoleApi).toHaveBeenCalledWith(
      '/api/v1/cells/local/teams/team-1/workers/api/environment'
    )
    const input = wrapper.get('[data-test="deploy-hook-env"]').element as HTMLInputElement
    expect(input.value).toBe('staging')
  })

  it('disables triggering when the caller cannot deploy', async () => {
    const wrapper = mountCard({
      kind: 'container',
      cell: 'local',
      teamId: 'team-1',
      name: 'web',
      environment: 'production',
      canTrigger: false,
    })
    const trigger = wrapper.get('[data-test="deploy-hook-trigger"]')
    expect((trigger.element as HTMLButtonElement).disabled).toBe(true)
    await trigger.trigger('click')
    expect(hookApi.app).not.toHaveBeenCalled()
  })

  it('creates a secret hook URL, shows it once, and copies a credential-free curl', async () => {
    hookApi.create.mockResolvedValue({
      hook: { id: 'dh_1', label: 'ci' },
      secret: 'dhk_deadbeef',
      path: '/api/v1/deploy-hooks/workers/dh_1/dhk_deadbeef/trigger',
    })
    const wrapper = mountCard({
      kind: 'worker',
      cell: 'local',
      teamId: 'team-1',
      name: 'api',
      environment: 'prod',
    })
    await flushPromises()
    await wrapper.get('[data-test="deploy-hook-secret-label"]').setValue('ci')
    await wrapper.get('[data-test="deploy-hook-secret-create"]').trigger('click')
    await flushPromises()

    expect(hookApi.create).toHaveBeenCalledWith('worker', 'local', 'team-1', 'api', 'ci')
    const input = wrapper.get('[data-test="deploy-hook-secret-url"]')
    expect((input.element as HTMLInputElement).value).toContain(
      '/api/v1/deploy-hooks/workers/dh_1/dhk_deadbeef/trigger'
    )

    await wrapper.get('[data-test="deploy-hook-secret-copy-curl"]').trigger('click')
    const copied = String(writeText.mock.calls.at(-1)![0])
    expect(copied).toContain('dhk_deadbeef')
    expect(copied).not.toContain('Authorization')
  })

  it('revokes a listed secret hook only after inline confirmation', async () => {
    hookApi.list.mockResolvedValue({
      hooks: [
        {
          id: 'dh_9',
          label: 'nightly',
          targetKind: 'app',
          targetId: 'ctr_1',
          teamId: 'team-1',
          cellId: 'local',
          createdAt: '2026-12-15T00:00:00Z',
          lastUsedAt: null,
          revokedAt: null,
        },
      ],
    })
    hookApi.revokeSecret.mockResolvedValue({ revoked: true })
    const wrapper = mountCard({
      kind: 'container',
      cell: 'local',
      teamId: 'team-1',
      name: 'web',
      environment: 'production',
    })
    await flushPromises()
    expect(wrapper.text()).toContain('nightly')

    await wrapper.get('[data-test="deploy-hook-secret-revoke"]').trigger('click')
    expect(hookApi.revokeSecret).not.toHaveBeenCalled()
    await wrapper.get('[data-test="deploy-hook-secret-revoke-confirm"]').trigger('click')
    await flushPromises()
    expect(hookApi.revokeSecret).toHaveBeenCalledWith('container', 'local', 'team-1', 'web', 'dh_9')
  })

  it('hides secret management in sessions without the master grant', async () => {
    hookApi.list.mockRejectedValue(new Error('403'))
    const wrapper = mountCard({
      kind: 'container',
      cell: 'local',
      teamId: 'team-1',
      name: 'web',
      environment: 'production',
    })
    await flushPromises()
    expect(wrapper.find('[data-test="deploy-hook-secret-create"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('master token')
  })
})
