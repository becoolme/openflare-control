import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { computed, defineComponent, h, onBeforeUnmount, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AppGitImport from '~/components/AppGitImport.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'
import UiSelect from '~/components/ui/Select.vue'
import { ConsoleApiError } from '~/composables/useConsoleApi'
import { dirtyGuardActive } from '~/composables/useDirtyGuard'
import type { GitDetectionPreview } from '~/types/generated/plane-openapi.v1'

const api = vi.fn()
const push = vi.fn()

const COMMIT = 'a'.repeat(40)
const BRANCH_COMMIT = 'c'.repeat(40)
const INSTALLATIONS = '/api/v1/cells/cell-1/teams/team-1/containers/git-deploy/installations'
const DETECTION = `${INSTALLATIONS}/101/detection-preview`
const OPERATOR_DETECTION = '/api/v1/cells/cell-1/teams/team-1/git-deploy/detection-preview'

const FRAMEWORK_DETECTION = {
  framework: 'next' as const,
  confidence: 'high' as const,
  evidence: ['package.json depends on next@^15'],
  packageManager: 'pnpm' as const,
  packageManagerVersion: null,
  runtimeVersion: '22',
  install: 'pnpm install --frozen-lockfile',
  build: 'pnpm run build',
  start: 'pnpm start',
  outputDir: '.next',
  port: 3000,
  templateId: 'next@1',
  outputMode: 'standalone' as const,
  lockfile: 'pnpm-lock.yaml',
  manifestFiles: ['package.json', 'pnpm-lock.yaml'],
  hasPublicDir: false,
}

function dockerfilePreview(): GitDetectionPreview {
  return {
    plan: {
      ok: true,
      plan: {
        strategy: 'dockerfile',
        strategyVersion: 'dockerfile-v1',
        dockerfilePath: 'Dockerfile',
        dockerfile: null,
        dockerignore: null,
        dockerignorePath: '.dockerignore',
        templateId: null,
        detection: null,
        evidence: ['Dockerfile found at ./Dockerfile'],
        port: null,
        baseImages: [],
      },
    },
    dockerfilePresent: true,
    portHint: 4321,
    portHintSource: 'dockerfile',
    commitSha: COMMIT,
  }
}

function generatedPreview(): GitDetectionPreview {
  return {
    plan: {
      ok: true,
      plan: {
        strategy: 'generated',
        strategyVersion: 'generated-v1',
        dockerfilePath: 'Dockerfile',
        dockerfile: 'FROM node:22-alpine\nCMD ["node", "server.js"]\n',
        dockerignore: 'node_modules\n',
        dockerignorePath: '.dockerignore',
        templateId: 'next@1',
        detection: FRAMEWORK_DETECTION,
        evidence: FRAMEWORK_DETECTION.evidence,
        port: 3000,
        baseImages: [
          {
            image: 'node:22-bookworm-slim',
            digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          },
        ],
      },
    },
    dockerfilePresent: false,
    portHint: 3000,
    portHintSource: 'detection',
    commitSha: COMMIT,
  }
}

function noMatchPreview(): GitDetectionPreview {
  return {
    plan: {
      ok: false,
      error: {
        code: 'NO_FRAMEWORK_DETECTED',
        message:
          'No Dockerfile exists at ./Dockerfile and no supported framework was detected. Add a Dockerfile or use a supported framework.',
        checked: ['Dockerfile at the configured path', 'package.json framework dependencies'],
      },
    },
    dockerfilePresent: false,
    portHint: null,
    portHintSource: null,
    commitSha: COMMIT,
  }
}

beforeEach(() => {
  api.mockReset()
  push.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    onBeforeUnmount,
    useRouter: () => ({ push }),
    consoleApi: api,
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const NuxtLink = defineComponent({
  props: { to: { type: [String, Object], default: '' } },
  setup:
    (props, { slots, attrs }) =>
    () =>
      h('a', { ...attrs, href: typeof props.to === 'string' ? props.to : '' }, slots.default?.()),
})

function mountImport() {
  return mount(AppGitImport, {
    props: { cell: 'cell-1', teamId: 'team-1' },
    global: {
      components: { NuxtLink, UiBadge, UiBanner, UiButton, UiSelect },
      stubs: { teleport: true },
    },
  })
}

function mockApi(
  preview: GitDetectionPreview | (() => GitDetectionPreview),
  branchPages: { name: string; sha: string }[][] = [[{ name: 'main', sha: BRANCH_COMMIT }]]
) {
  api.mockImplementation(async (path: string, options?: { method?: string }) => {
    const url = new URL(path, 'http://console.test')
    if (url.pathname === INSTALLATIONS) {
      return {
        installations: [
          {
            installationId: '101',
            appId: '7',
            accountLogin: 'acme',
            accountType: 'Organization',
            status: 'ACTIVE',
          },
        ],
        nextPage: null,
      }
    }
    if (url.pathname === `${INSTALLATIONS}/101/catalog`) {
      if (url.searchParams.has('repositoryId')) {
        const page = Number(url.searchParams.get('page') ?? '1')
        return {
          branches: branchPages[page - 1] ?? [],
          nextPage: page < branchPages.length ? page + 1 : null,
        }
      }
      return {
        repositories: [{ id: 42, name: 'acme/site', defaultBranch: 'main' }],
        nextPage: null,
      }
    }
    if (url.pathname === DETECTION) return typeof preview === 'function' ? preview() : preview
    if (
      options?.method === 'POST' &&
      url.pathname === '/api/v1/cells/cell-1/teams/team-1/containers'
    ) {
      return { container: { name: 'site', teamId: 'team-1' } }
    }
    throw new Error(`unexpected ${path}`)
  })
}

async function chooseRepository(w: VueWrapper) {
  await flushPromises()
  expect((w.get('select[aria-label="GitHub account"]').element as HTMLSelectElement).value).toBe(
    '101'
  )
  await w.get('input[aria-label="Authorized repository"]').trigger('focus')
  await w.get('[role="option"][data-repository="acme/site"]').trigger('click')
  await flushPromises()
  expect((w.get('select[aria-label="Repository branch"]').element as HTMLSelectElement).value).toBe(
    'main'
  )
}

function previewUrl() {
  const call = api.mock.calls.map(([path]) => String(path)).find((path) => path.includes(DETECTION))
  expect(call).toBeTruthy()
  return new URL(call!, 'http://console.test')
}

describe('GitHub app import', () => {
  it('previews a Dockerfile, prefills EXPOSE and creates the reviewed commit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    mockApi(dockerfilePreview())
    const w = mountImport()
    await chooseRepository(w)
    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()

    const url = previewUrl()
    // The member-scoped preview takes the installation in the path, under the
    // same discovery scope as the picker; the operator route is never used.
    expect(url.pathname).toBe(DETECTION)
    expect(url.searchParams.has('installationId')).toBe(false)
    expect(api.mock.calls.some(([path]) => String(path).includes(OPERATOR_DETECTION))).toBe(false)
    expect(url.searchParams.get('repositoryOwner')).toBe('acme')
    expect(url.searchParams.get('repositoryName')).toBe('site')
    expect(url.searchParams.get('branch')).toBe('main')
    expect(url.searchParams.get('rootDirectory')).toBe('.')
    expect(
      api.mock.calls.some(([path]) =>
        String(path).startsWith(
          '/api/v1/cells/cell-1/teams/team-1/containers/git-deploy/installations/101/catalog'
        )
      )
    ).toBe(true)

    expect(w.get('[data-detection-state]').attributes('data-detection-state')).toBe('dockerfile')
    expect(w.get('[data-dockerfile-path]').text()).toBe('Dockerfile')
    expect((w.get('[data-git-port]').element as HTMLInputElement).value).toBe('4321')
    expect((w.get('[data-git-name]').element as HTMLInputElement).value).toBe('site')
    expect(w.get('[data-git-review-commit]').text()).toContain(COMMIT.slice(0, 12))

    await w.get('form').trigger('submit')
    await flushPromises()

    const post = api.mock.calls.find(([, options]) => options?.method === 'POST')!
    expect(post[0]).toBe('/api/v1/cells/cell-1/teams/team-1/containers')
    expect(post[1].body).toEqual({
      name: 'site',
      ports: [{ name: 'http', containerPort: 4321, protocol: 'http' }],
      instance: 'basic',
      autoDomain: true,
      source: {
        github: {
          installationId: '101',
          repository: 'acme/site',
          branch: 'main',
          rootDirectory: '.',
          commitSha: COMMIT,
        },
      },
    })
    expect(push).toHaveBeenCalledWith('/apps/site/deployments?team=team-1')
  })

  it('disables Cancel and reports busy while the create request is in flight', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    mockApi(dockerfilePreview())
    const baseImplementation = api.getMockImplementation()!
    let finishCreate!: () => void
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      const url = new URL(path, 'http://console.test')
      if (
        options?.method === 'POST' &&
        url.pathname === '/api/v1/cells/cell-1/teams/team-1/containers'
      ) {
        await new Promise<void>((resolve) => {
          finishCreate = resolve
        })
        return { container: { name: 'site', teamId: 'team-1' } }
      }
      return baseImplementation(path, options)
    })
    const w = mountImport()
    await chooseRepository(w)
    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()
    let busyAtNavigation: boolean | undefined
    push.mockImplementation(async () => {
      busyAtNavigation = w.emitted('busy-change')?.at(-1)?.[0] as boolean | undefined
    })

    await w.get('form').trigger('submit')
    await flushPromises()
    const cancel = w.findAll('a').find((link) => link.text() === 'Cancel')!
    expect(cancel.attributes('aria-disabled')).toBe('true')
    expect(w.emitted('busy-change')?.some(([busy]) => busy === true)).toBe(true)

    finishCreate()
    await flushPromises()
    expect(push).toHaveBeenCalledWith('/apps/site/deployments?team=team-1')
    // The parent's route guard must see the busy flag cleared before navigation.
    expect(busyAtNavigation).toBe(false)
    expect(w.emitted('busy-change')?.at(-1)).toEqual([false])
  })

  it('uses the selected root directory and sends editable generated overrides', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    mockApi(generatedPreview())
    const w = mountImport()
    await chooseRepository(w)
    expect(dirtyGuardActive.value).toBe(false)
    await w.get('[data-git-root]').setValue('apps/web')
    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()

    expect(previewUrl().searchParams.get('rootDirectory')).toBe('apps/web')
    expect(w.get('[data-detection-state]').attributes('data-detection-state')).toBe('generated')
    expect(w.get('[data-detected-framework]').text()).toBe('Next.js')
    expect((w.get('[data-git-port]').element as HTMLInputElement).value).toBe('3000')

    await flushPromises()
    expect(dirtyGuardActive.value).toBe(true)
    await w.get('[data-override-start]').setValue('node server.js')
    await w.get('[data-override-port]').setValue('4000')
    await flushPromises()
    expect((w.get('[data-git-port]').element as HTMLInputElement).value).toBe('4000')
    await w.get('form').trigger('submit')
    await flushPromises()

    const post = api.mock.calls.find(([, options]) => options?.method === 'POST')!
    expect(post[1].body).toEqual({
      name: 'site',
      ports: [{ name: 'http', containerPort: 4000, protocol: 'http' }],
      instance: 'basic',
      autoDomain: true,
      source: {
        github: {
          installationId: '101',
          repository: 'acme/site',
          branch: 'main',
          rootDirectory: 'apps/web',
          commitSha: COMMIT,
          overrides: { start: 'node server.js', port: 4000 },
        },
      },
    })
    expect(push).toHaveBeenCalledWith('/apps/site/deployments?team=team-1')
    expect(dirtyGuardActive.value).toBe(false)
    w.unmount()
  })

  it('shows the no-match state and refuses to create until detection succeeds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    mockApi(noMatchPreview())
    const w = mountImport()
    await chooseRepository(w)
    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()

    expect(w.get('[data-detection-state]').attributes('data-detection-state')).toBe('none')
    expect(w.get('[data-detection-code]').text()).toBe('NO_FRAMEWORK_DETECTED')
    expect(w.get('[data-detection-message]').text()).toContain('no supported framework')
    expect(w.get('[data-git-submit]').attributes('disabled')).toBeDefined()
    await w.get('[data-git-submit]').trigger('click')
    await flushPromises()
    expect(api.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false)
    expect(push).not.toHaveBeenCalled()
  })

  it('creates the catalog commit without a content preview when the installation is unclaimed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    mockApi(() => {
      throw new ConsoleApiError(
        403,
        'GitHub installation is not owned by this team',
        'OF_GIT_INSTALLATION_NOT_OWNED'
      )
    })
    const w = mountImport()
    await chooseRepository(w)
    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()

    const banner = w.get('[data-git-detection-error]')
    expect(banner.text()).toContain(
      'Build detection is unavailable before the installation is claimed.'
    )
    expect(banner.text()).toContain('creating the app claims the installation')
    expect(banner.get('[data-git-detection-error-message]').text()).toBe(
      'GitHub installation is not owned by this team'
    )
    expect(w.get('[data-git-review-commit]').text()).toContain(BRANCH_COMMIT.slice(0, 12))
    expect(w.get('[data-git-submit]').attributes('disabled')).toBeUndefined()

    await w.get('form').trigger('submit')
    await flushPromises()

    const post = api.mock.calls.find(([, options]) => options?.method === 'POST')!
    expect(post[1].body).toEqual({
      name: 'site',
      ports: [{ name: 'http', containerPort: 8080, protocol: 'http' }],
      instance: 'basic',
      autoDomain: true,
      source: {
        github: {
          installationId: '101',
          repository: 'acme/site',
          branch: 'main',
          rootDirectory: '.',
          commitSha: BRANCH_COMMIT,
        },
      },
    })
    expect(push).toHaveBeenCalledWith('/apps/site/deployments?team=team-1')
  })

  it('shows a preview error usably and keeps Create disabled until a retry succeeds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let fail = true
    mockApi(() => {
      if (fail) throw new Error('GitHub installation is not owned by this team')
      return dockerfilePreview()
    })
    const w = mountImport()
    await chooseRepository(w)
    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()

    const banner = w.get('[data-git-detection-error]')
    expect(banner.attributes('role')).toBe('alert')
    expect(banner.get('[data-git-detection-error-message]').text()).toBe(
      'GitHub installation is not owned by this team'
    )
    expect(banner.text()).toContain('Build detection failed.')
    expect(banner.text()).toContain('created once detection succeeds')
    expect(w.get('[data-git-submit]').attributes('disabled')).toBeDefined()
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(api.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false)
    expect(push).not.toHaveBeenCalled()

    fail = false
    await w.get('[data-git-detection-retry]').trigger('click')
    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()
    expect(w.find('[data-git-detection-error]').exists()).toBe(false)
    expect(w.get('[data-detection-state]').attributes('data-detection-state')).toBe('dockerfile')
    expect(w.get('[data-git-submit]').attributes('disabled')).toBeUndefined()
  })

  it('offers a retry when loading GitHub installations fails', async () => {
    let failInstallations = true
    mockApi(dockerfilePreview())
    const working = api.getMockImplementation()!
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      const url = new URL(path, 'http://console.test')
      if (url.pathname === INSTALLATIONS && failInstallations) {
        throw new Error('installations endpoint unavailable')
      }
      return working(path, options)
    })
    const w = mountImport()
    await flushPromises()

    const banner = w.get('[data-git-installations-error]')
    expect(banner.text()).toContain('Could not load GitHub accounts.')
    expect(banner.text()).toContain('installations endpoint unavailable')
    expect(w.findAll('button').some((b) => b.text() === 'Retry')).toBe(true)

    failInstallations = false
    await w.get('[data-git-installations-retry]').trigger('click')
    await flushPromises()
    expect(w.find('[data-git-installations-error]').exists()).toBe(false)
    expect((w.get('select[aria-label="GitHub account"]').element as HTMLSelectElement).value).toBe(
      '101'
    )
  })

  it('retries the failed installations page, not page 1', async () => {
    let failSecondPage = true
    mockApi(dockerfilePreview())
    const working = api.getMockImplementation()!
    const installation = (id: string, login: string) => ({
      installationId: id,
      appId: '7',
      accountLogin: login,
      accountType: 'Organization',
      status: 'ACTIVE',
    })
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      const url = new URL(path, 'http://console.test')
      if (url.pathname === INSTALLATIONS && url.searchParams.get('page') === '1') {
        return { installations: [installation('101', 'acme')], nextPage: 2 }
      }
      if (url.pathname === INSTALLATIONS && url.searchParams.get('page') === '2') {
        if (failSecondPage) throw new Error('second page unavailable')
        return { installations: [installation('102', 'globex')], nextPage: null }
      }
      return working(path, options)
    })
    const w = mountImport()
    await flushPromises()
    expect((w.get('select[aria-label="GitHub account"]').element as HTMLSelectElement).value).toBe(
      '101'
    )

    await w.get('[data-git-more-installations]').trigger('click')
    await flushPromises()
    expect(w.get('[data-git-installations-error]').text()).toContain('second page unavailable')

    failSecondPage = false
    await w.get('[data-git-installations-retry]').trigger('click')
    await flushPromises()
    expect(w.find('[data-git-installations-error]').exists()).toBe(false)
    expect(w.findAll('select[aria-label="GitHub account"] option').map((o) => o.text())).toContain(
      'globex (organization)'
    )
    const pageTwoCalls = api.mock.calls.filter(([p]) =>
      String(p).endsWith('installations?page=2')
    ).length
    expect(pageTwoCalls).toBe(2)
  })

  it('keeps the detection result when more branches load for the same selection', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    mockApi(dockerfilePreview(), [
      [{ name: 'main', sha: BRANCH_COMMIT }],
      [{ name: 'release', sha: 'd'.repeat(40) }],
    ])
    const w = mountImport()
    await chooseRepository(w)
    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()
    expect(w.get('[data-detection-state]').attributes('data-detection-state')).toBe('dockerfile')
    const previews = () =>
      api.mock.calls.filter(([path]) => String(path).includes(DETECTION)).length
    expect(previews()).toBe(1)

    const more = w.findAll('button').find((button) => button.text() === 'Load branches')
    expect(more).toBeTruthy()
    await more!.trigger('click')
    await flushPromises()
    expect(
      w.findAll('select[aria-label="Repository branch"] option').map((option) => option.text())
    ).toContain('release')
    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()

    expect(previews()).toBe(1)
    expect(w.get('[data-detection-state]').attributes('data-detection-state')).toBe('dockerfile')
    expect(w.get('[data-git-submit]').attributes('disabled')).toBeUndefined()
  })
})
