import { flushPromises, mount } from '@vue/test-utils'
import {
  Suspense,
  computed,
  defineComponent,
  h,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  watch,
  type Component,
} from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import NewContainerPage from '~/pages/apps/new.vue'
import AppUploadPanel from '~/components/AppUploadPanel.vue'
import AppUploadDropZone from '~/components/AppUploadDropZone.vue'
import I18nText from '~/components/I18nText.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiSelect from '~/components/ui/Select.vue'
import UiSkeleton from '~/components/ui/Skeleton.vue'
import UiSegment from '~/components/ui/Segment.vue'
import UiSegmented from '~/components/ui/Segmented.vue'
import ContainerSpecForm from '~/components/ContainerSpecForm.vue'
import { useAction } from '~/composables/useAction'
import { dirtyGuardActive } from '~/composables/useDirtyGuard'
import {
  appUploadPath,
  buildContextOversizeMessage,
  isBuildContextArchive,
  pickerBuildContextInputs,
} from '~/utils/appUpload'

const mocks = vi.hoisted(() => ({
  upload: vi.fn(),
  leaveGuards: [] as Array<() => unknown>,
}))
vi.mock('~/composables/useAppUpload', () => ({ uploadAppBuildContext: mocks.upload }))
vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-router')>()
  return {
    ...actual,
    onBeforeRouteLeave: (guard: () => unknown) => {
      mocks.leaveGuards.push(guard)
    },
    onBeforeRouteUpdate: (guard: () => unknown) => {
      mocks.leaveGuards.push(guard)
    },
  }
})

const api = vi.fn()
const push = vi.fn()
const replace = vi.fn()
const copy = vi.fn()
let buildSettings: unknown = { enabled: true, maxUploadBytes: 1024 * 1024, uploadTtlMs: 86_400_000 }
let routeQuery: Record<string, string> = {}

const encoder = new TextEncoder()

function droppedFile(name: string, content: string) {
  const bytes = encoder.encode(content)
  return {
    kind: 'file',
    getAsFile: () => ({
      name,
      size: bytes.byteLength,
      arrayBuffer: async () => bytes.buffer.slice(0),
    }),
    webkitGetAsEntry: () => null,
  }
}

const Dockerfile = 'FROM node:22-alpine\nCOPY . .\nCMD ["node", "src/index.js"]\n'

beforeEach(() => {
  api.mockReset()
  push.mockReset()
  replace.mockReset()
  copy.mockReset()
  mocks.upload.mockReset()
  mocks.leaveGuards.length = 0
  buildSettings = { enabled: true, maxUploadBytes: 1024 * 1024, uploadTtlMs: 86_400_000 }
  routeQuery = { team: 'team-1' }
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    reactive,
    onMounted,
    onBeforeUnmount,
    definePageMeta: () => undefined,
    useAction,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useCopy: () => ({ copy }),
    useCellSelection: () => ({ activeCell: ref('cell-1') }),
    useCellCapabilities: () => ({
      caps: computed(() => ({})),
      has: (k: string) => k === 'standaloneContainers',
    }),
    useTeamSelection: () => ({
      activeTeam: ref('team-1'),
      teams: ref([{ teamId: 'team-1', name: 'Team 1' }]),
      refresh: vi.fn(),
    }),
    useLazyAsyncData: (key: () => string) => ({
      data: ref(key().startsWith('image-build-settings') ? buildSettings : []),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(),
    }),
    useRoute: () => ({ params: { name: 'api' }, query: routeQuery }),
    useRouter: () => ({ push, replace }),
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

const globalComponents = {
  NuxtLink,
  AppUploadDropZone,
  AppUploadPanel,
  I18nText,
  UiBadge,
  UiBanner,
  UiButton,
  UiIcon,
  UiSegment,
  UiSegmented,
  UiSelect,
  UiSkeleton,
  ContainerSpecForm,
}

function mountPanel(
  props: Record<string, unknown>,
  attrs: Record<string, unknown> = {},
  attach = false
) {
  return mount(AppUploadPanel, {
    ...(attach ? { attachTo: document.body } : {}),
    props: props as never,
    attrs,
    global: { components: globalComponents, stubs: { teleport: true } },
  })
}

function mountPage(page: Component) {
  return mount(
    defineComponent({ setup: () => () => h(Suspense, null, { default: () => h(page) }) }),
    {
      global: {
        components: globalComponents,
        stubs: {
          teleport: true,
          ComposeImportReview: defineComponent({
            props: { cell: String, team: String },
            setup: () => () => h('div', { 'data-compose-review-stub': '' }),
          }),
        },
      },
    }
  )
}

describe('app upload helpers', () => {
  it('builds the upload path from cell, team and app name', () => {
    expect(appUploadPath('cell-1', 'team 1', 'api/v1')).toBe(
      '/api/v1/cells/cell-1/teams/team%201/containers/api%2Fv1/uploads'
    )
  })

  it('strips the picker root folder but keeps plain file names', () => {
    const folder = pickerBuildContextInputs([
      { name: 'Dockerfile', webkitRelativePath: 'shop/Dockerfile' },
      { name: 'index.js', webkitRelativePath: 'shop/src/index.js' },
    ])
    expect(folder.map((f) => f.path)).toEqual(['Dockerfile', 'src/index.js'])
    const plain = pickerBuildContextInputs([{ name: 'Dockerfile' }, { name: 'app.js' }])
    expect(plain.map((f) => f.path)).toEqual(['Dockerfile', 'app.js'])
  })

  it('detects archives and a root Dockerfile', () => {
    expect(isBuildContextArchive('app.tar.gz')).toBe(true)
    expect(isBuildContextArchive('app.tgz')).toBe(true)
    expect(isBuildContextArchive('app.zip')).toBe(true)
    expect(isBuildContextArchive('app.tar')).toBe(false)
  })

  it('names the packed size, the cap and the CLI command', () => {
    const message = buildContextOversizeMessage(
      2 * 1024 * 1024,
      1024 * 1024,
      'of apps deploy --cell c .'
    )
    expect(message).toContain('2.0 MiB')
    expect(message).toContain('1.0 MiB')
    expect(message).toContain('of apps deploy --cell c .')
    expect(message).toContain('Nothing was uploaded')
  })
})

describe('app upload panel', () => {
  it('packs a dropped folder, uploads with progress and creates an app with build logs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let finishUpload!: (value: unknown) => void
    mocks.upload.mockImplementation(
      (_path: string, _archive: Uint8Array, onProgress?: (fraction: number) => void) => {
        onProgress?.(0.5)
        return new Promise((resolve) => {
          finishUpload = resolve
        })
      }
    )
    const uploadId = 'upl_0123456789abcdef01234567'
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (options?.method === 'POST') {
        return {
          container: { name: 'api', teamId: 'team-1', status: 'BUILDING' },
          deployment: {
            deploymentId: 'dep_1',
            status: 'BUILDING',
            createdAt: '2026-12-10T00:00:00Z',
          },
          build: { buildId: 'bld_1', status: 'QUEUED' },
        }
      }
      if (path.endsWith('/deployments')) {
        return {
          deployments: [
            { deploymentId: 'dep_1', status: 'ACTIVE', createdAt: '2026-12-10T00:00:00Z' },
          ],
        }
      }
      if (path.endsWith('/logs')) {
        return { logs: [{ attempt: 1, stage: 'build', bytes: 9, truncated: false }] }
      }
      if (path.endsWith('/logs/1/build')) {
        return { log: { stdout: 'built ok', stderr: '', truncated: false } }
      }
      throw new Error(`unexpected ${path}`)
    })

    const w = mountPanel({
      cell: 'cell-1',
      teamId: 'team-1',
      mode: 'create',
      maxUploadBytes: 1024 * 1024,
    })
    await w.get('[data-upload-drop]').trigger('drop', {
      dataTransfer: {
        items: [droppedFile('Dockerfile', Dockerfile), droppedFile('index.js', 'console.log(1)\n')],
      },
    })
    await flushPromises()
    expect(w.get('[data-upload-summary]').text()).toContain('2')
    expect(w.get('[data-upload-summary]').text()).toContain('files')
    expect(w.get('[data-detection-state]').attributes('data-detection-state')).toBe('dockerfile')
    expect(w.get('[data-dockerfile-path]').text()).toBe('Dockerfile')

    await w.get('[data-upload-name]').setValue('api')
    await w.get('[data-upload-port]').setValue(3000)
    await w.get('[data-upload-submit]').trigger('click')
    await flushPromises()

    expect(w.get('[data-upload-progress]').attributes('data-percent')).toBe('50')
    expect(mocks.upload.mock.calls[0]![0]).toBe(
      '/api/v1/cells/cell-1/teams/team-1/containers/api/uploads'
    )

    finishUpload({
      uploadId,
      sha256: 'a'.repeat(64),
      bytes: 128,
      expiresAt: '2026-12-11T00:00:00Z',
    })
    await flushPromises()

    const post = api.mock.calls.find(([, o]) => o?.method === 'POST')!
    expect(post[0]).toBe('/api/v1/cells/cell-1/teams/team-1/containers')
    expect(post[1].body).toEqual({
      name: 'api',
      ports: [{ name: 'http', containerPort: 3000, protocol: 'http' }],
      instance: 'basic',
      autoDomain: true,
      source: {
        upload: uploadId,
        strategy: 'dockerfile',
        dockerfile: 'Dockerfile',
      },
    })

    const result = w.get('[data-upload-result]')
    expect(result.get('[data-upload-status]').text()).toBe('Building')
    expect(result.text()).toContain('dep_1')
    const logs = result.get('details')
    expect(logs.text()).toContain('Stage logs')

    const details = logs.element as HTMLDetailsElement
    details.open = true
    await logs.trigger('toggle')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(
      '/api/v1/cells/cell-1/teams/team-1/containers/api/deployments/dep_1/logs'
    )
    await w.get('select[aria-label="Attempt and stage"]').setValue('1/build')
    await flushPromises()
    expect(w.text()).toContain('built ok')

    await vi.advanceTimersByTimeAsync(2500)
    expect(w.get('[data-upload-status]').text()).toBe('Active')
    w.unmount()
  })

  it('does not create the app when the panel is unmounted mid-upload', async () => {
    let finishUpload!: (value: unknown) => void
    mocks.upload.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishUpload = resolve
        })
    )
    const busyChanges: boolean[] = []
    const packedChanges: boolean[] = []
    const w = mountPanel(
      {
        cell: 'cell-1',
        teamId: 'team-1',
        mode: 'create',
        maxUploadBytes: 1024 * 1024,
      },
      {
        onBusyChange: (busy: boolean) => busyChanges.push(busy),
        onPackedContextChange: (packed: boolean) => packedChanges.push(packed),
      }
    )
    await w.get('[data-upload-drop]').trigger('drop', {
      dataTransfer: { items: [droppedFile('Dockerfile', Dockerfile)] },
    })
    await flushPromises()
    await w.get('[data-upload-name]').setValue('api')
    await w.get('[data-upload-submit]').trigger('click')
    await flushPromises()
    expect(mocks.upload).toHaveBeenCalled()
    expect(w.emitted('busy-change')?.some(([busy]) => busy === true)).toBe(true)

    w.unmount()
    finishUpload({
      uploadId: 'upl_0123456789abcdef01234567',
      sha256: 'a'.repeat(64),
      bytes: 128,
      expiresAt: '2026-12-11T00:00:00Z',
    })
    await flushPromises()
    expect(api.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false)
    expect(busyChanges.at(-1)).toBe(false)
    expect(packedChanges.at(-1)).toBe(false)
  })

  it('marks invalid create fields inline and focuses the first invalid control', async () => {
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus')
    const w = mountPanel(
      {
        cell: 'cell-1',
        teamId: 'team-1',
        mode: 'create',
        maxUploadBytes: 1024 * 1024,
      },
      {},
      true
    )
    await w.get('[data-upload-drop]').trigger('drop', {
      dataTransfer: { items: [droppedFile('Dockerfile', Dockerfile)] },
    })
    await flushPromises()
    expect(w.get('[data-detection-state]').attributes('data-detection-state')).toBe('dockerfile')

    await w.get('[data-upload-submit]').trigger('click')
    await flushPromises()
    const name = w.get('#app-upload-name')
    expect(name.attributes('aria-invalid')).toBe('true')
    expect(name.attributes('aria-describedby')).toBe('app-upload-name-error')
    expect(w.get('#app-upload-name-error').text()).toContain('lowercase DNS label')
    expect(mocks.upload).not.toHaveBeenCalled()
    expect(focusSpy).toHaveBeenCalled()

    await name.setValue('api')
    await w.get('[data-upload-port]').setValue(0)
    await w.get('[data-upload-submit]').trigger('click')
    await flushPromises()
    const port = w.get('#app-upload-port')
    expect(port.attributes('aria-invalid')).toBe('true')
    expect(port.attributes('aria-describedby')).toBe('app-upload-port-error')
    expect(w.get('#app-upload-port-error').text()).toContain('between 1 and 65535')
    expect(mocks.upload).not.toHaveBeenCalled()
    focusSpy.mockRestore()
    w.unmount()
    document.body.innerHTML = ''
  })

  it('puts a server validation failure on the named upload field', async () => {
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus')
    mocks.upload.mockResolvedValue({
      uploadId: 'upl_0123456789abcdef01234567',
      sha256: 'a'.repeat(64),
      bytes: 128,
      expiresAt: '2026-12-11T00:00:00Z',
    })
    api.mockImplementation(async (_path: string, options?: { method?: string }) => {
      if (options?.method === 'POST') {
        throw Object.assign(new Error('Invalid request: ports.0.containerPort'), {
          status: 400,
          code: 'OF_BAD_REQUEST',
        })
      }
      throw new Error('unexpected read')
    })
    const w = mountPanel(
      {
        cell: 'cell-1',
        teamId: 'team-1',
        mode: 'create',
        maxUploadBytes: 1024 * 1024,
      },
      {},
      true
    )
    await w.get('[data-upload-drop]').trigger('drop', {
      dataTransfer: { items: [droppedFile('Dockerfile', Dockerfile)] },
    })
    await flushPromises()
    await w.get('[data-upload-name]').setValue('api')
    await w.get('[data-upload-port]').setValue(8080)
    await w.get('[data-upload-submit]').trigger('click')
    await flushPromises()
    await flushPromises()

    const port = w.get('#app-upload-port')
    expect(port.attributes('aria-invalid')).toBe('true')
    expect(port.attributes('aria-describedby')).toBe('app-upload-port-error')
    expect(w.get('#app-upload-port-error').text()).toBe('Invalid request: ports.0.containerPort')
    expect(w.find('[data-upload-submit-error]').exists()).toBe(false)
    expect(focusSpy).toHaveBeenCalled()
    focusSpy.mockRestore()
    w.unmount()
    document.body.innerHTML = ''
  })

  it('detects a framework and deploys a generated build', async () => {
    mocks.upload.mockResolvedValue({
      uploadId: 'upl_0123456789abcdef01234567',
      sha256: 'c'.repeat(64),
      bytes: 96,
      expiresAt: '2026-12-11T00:00:00Z',
    })
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (options?.method === 'POST') {
        return {
          container: { name: 'web', teamId: 'team-1' },
          deployment: {
            deploymentId: 'dep_3',
            status: 'BUILDING',
            createdAt: '2026-12-10T00:00:00Z',
          },
        }
      }
      if (path.endsWith('/deployments')) return { deployments: [] }
      throw new Error(`unexpected ${path}`)
    })
    const w = mountPanel({
      cell: 'cell-1',
      teamId: 'team-1',
      mode: 'create',
      maxUploadBytes: 1024 * 1024,
    })
    await w.get('[data-upload-drop]').trigger('drop', {
      dataTransfer: {
        items: [
          droppedFile(
            'package.json',
            JSON.stringify({ scripts: { build: 'next build' }, dependencies: { next: '^15.0.0' } })
          ),
          droppedFile('app/page.tsx', 'export default function Page() { return null }\n'),
        ],
      },
    })
    await flushPromises()

    expect(w.get('[data-detection-state]').attributes('data-detection-state')).toBe('generated')
    expect(w.get('[data-detected-framework]').text()).toBe('Next.js')
    expect(w.get('[data-dockerfile-preview]').text()).toContain('FROM')
    expect((w.get('[data-upload-port]').element as HTMLInputElement).value).toBe('3000')

    await w.get('[data-override-start]').setValue('node server.js')
    await w.get('[data-override-port]').setValue('4000')
    await flushPromises()
    expect((w.get('[data-upload-port]').element as HTMLInputElement).value).toBe('4000')
    await w.get('[data-upload-name]').setValue('web')
    await w.get('[data-upload-submit]').trigger('click')
    await flushPromises()

    const post = api.mock.calls.find(([, o]) => o?.method === 'POST')!
    expect(post[0]).toBe('/api/v1/cells/cell-1/teams/team-1/containers')
    expect(post[1].body).toEqual({
      name: 'web',
      ports: [{ name: 'http', containerPort: 4000, protocol: 'http' }],
      instance: 'basic',
      autoDomain: true,
      source: {
        upload: 'upl_0123456789abcdef01234567',
        strategy: 'generated',
        overrides: { start: 'node server.js', port: 4000 },
      },
    })
    w.unmount()
  })

  it('uses a Dockerfile chosen by path', async () => {
    const w = mountPanel({
      cell: 'cell-1',
      teamId: 'team-1',
      mode: 'deploy',
      appName: 'api',
      maxUploadBytes: 1024 * 1024,
    })
    await w.get('[data-upload-drop]').trigger('drop', {
      dataTransfer: {
        items: [
          droppedFile('docker/Dockerfile', Dockerfile),
          droppedFile('src/index.js', 'console.log(1)\n'),
        ],
      },
    })
    await flushPromises()
    expect(w.get('[data-detection-state]').attributes('data-detection-state')).toBe('none')

    await w.get('[data-upload-dockerfile-path]').setValue('docker/Dockerfile')
    await flushPromises()
    expect(w.get('[data-detection-state]').attributes('data-detection-state')).toBe('dockerfile')
    expect(w.get('[data-dockerfile-path]').text()).toBe('docker/Dockerfile')
  })

  it('refuses a context with neither a Dockerfile nor a detectable framework', async () => {
    const w = mountPanel({
      cell: 'cell-1',
      teamId: 'team-1',
      mode: 'create',
      maxUploadBytes: 1024 * 1024,
    })
    await w.get('[data-upload-drop]').trigger('drop', {
      dataTransfer: { items: [droppedFile('README.md', '# Notes\n')] },
    })
    await flushPromises()

    expect(w.get('[data-detection-state]').attributes('data-detection-state')).toBe('none')
    expect(w.get('[data-detection-message]').text()).toContain('No Dockerfile')
    const message = w.get('[data-upload-detection-error]').text()
    expect(message).toContain('Nothing was uploaded')
    expect(message).toContain('of apps deploy')

    const submit = w.get('[data-upload-submit]')
    expect(submit.attributes('disabled')).toBeDefined()
    await submit.trigger('click')
    expect(mocks.upload).not.toHaveBeenCalled()
    w.unmount()
  })

  it('refuses an oversized project before uploading and points at the CLI', async () => {
    const w = mountPanel({
      cell: 'cell-1',
      teamId: 'team-1',
      mode: 'create',
      maxUploadBytes: 32,
    })
    await w.get('[data-upload-drop]').trigger('drop', {
      dataTransfer: { items: [droppedFile('Dockerfile', Dockerfile)] },
    })
    await flushPromises()
    const error = w.get('[data-upload-error]').text()
    expect(error).toContain('over the 32 B upload limit')
    expect(error).toContain('of apps deploy --cell cell-1 --team team-1 .')
    expect(mocks.upload).not.toHaveBeenCalled()
    expect(w.find('[data-upload-submit]').exists()).toBe(false)
  })

  it('falls back to an archive when a dropped folder cannot be read', async () => {
    const w = mountPanel({
      cell: 'cell-1',
      teamId: 'team-1',
      mode: 'deploy',
      appName: 'api',
      maxUploadBytes: 1024 * 1024,
    })
    await w.get('[data-upload-drop]').trigger('drop', {
      dataTransfer: {
        items: [
          {
            kind: 'file',
            getAsFile: () => null,
            webkitGetAsEntry: () => ({ isFile: false, isDirectory: true, name: 'app' }),
          },
        ],
      },
    })
    await flushPromises()
    const error = w.get('[data-upload-error]').text()
    expect(error).toContain('cannot read a dropped folder')
    expect(error).toContain('.zip or .tar.gz')
    expect(error).toContain('of apps deploy')
  })

  it('deploys an uploaded context into an existing app', async () => {
    mocks.upload.mockResolvedValue({
      uploadId: 'upl_0123456789abcdef01234567',
      sha256: 'b'.repeat(64),
      bytes: 64,
      expiresAt: '2026-12-11T00:00:00Z',
    })
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (options?.method === 'POST') {
        return {
          container: { name: 'api', teamId: 'team-1' },
          deployment: {
            deploymentId: 'dep_2',
            status: 'BUILDING',
            createdAt: '2026-12-10T00:00:00Z',
          },
        }
      }
      if (path.endsWith('/deployments')) return { deployments: [] }
      throw new Error(`unexpected ${path}`)
    })
    const w = mountPanel({
      cell: 'cell-1',
      teamId: 'team-1',
      mode: 'deploy',
      appName: 'api',
      maxUploadBytes: 1024 * 1024,
    })
    await w.get('[data-upload-drop]').trigger('drop', {
      dataTransfer: { items: [droppedFile('Dockerfile', Dockerfile)] },
    })
    await flushPromises()
    await w.get('[data-upload-submit]').trigger('click')
    await flushPromises()

    expect(mocks.upload.mock.calls[0]![0]).toBe(
      '/api/v1/cells/cell-1/teams/team-1/containers/api/uploads'
    )
    const post = api.mock.calls.find(([, o]) => o?.method === 'POST')!
    expect(post[0]).toBe('/api/v1/cells/cell-1/teams/team-1/containers/api/deployments')
    expect(post[1].body).toEqual({
      source: {
        upload: 'upl_0123456789abcdef01234567',
        strategy: 'dockerfile',
        dockerfile: 'Dockerfile',
      },
    })
    expect(w.get('[data-upload-status]').text()).toBe('Building')
    expect(w.emitted('deployed')).toEqual([['dep_2']])
    w.unmount()
  })

  it('surfaces a stale-status warning when build polling fails and stops silent retries', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    mocks.upload.mockResolvedValue({
      uploadId: 'upl_0123456789abcdef01234567',
      sha256: 'd'.repeat(64),
      bytes: 64,
      expiresAt: '2026-12-11T00:00:00Z',
    })
    let deploymentsDown = true
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (options?.method === 'POST') {
        return {
          container: { name: 'api', teamId: 'team-1' },
          deployment: {
            deploymentId: 'dep_9',
            status: 'BUILDING',
            createdAt: '2026-12-10T00:00:00Z',
          },
        }
      }
      if (path.endsWith('/deployments')) {
        if (deploymentsDown) throw new Error('deployments endpoint down')
        return {
          deployments: [
            { deploymentId: 'dep_9', status: 'ACTIVE', createdAt: '2026-12-10T00:00:00Z' },
          ],
        }
      }
      throw new Error(`unexpected ${path}`)
    })
    const deploymentReads = () =>
      api.mock.calls.filter(
        ([path, o]) => String(path).endsWith('/deployments') && o?.method !== 'POST'
      ).length

    const w = mountPanel({
      cell: 'cell-1',
      teamId: 'team-1',
      mode: 'deploy',
      appName: 'api',
      maxUploadBytes: 1024 * 1024,
    })
    await w.get('[data-upload-drop]').trigger('drop', {
      dataTransfer: { items: [droppedFile('Dockerfile', Dockerfile)] },
    })
    await flushPromises()
    await w.get('[data-upload-submit]').trigger('click')
    await flushPromises()
    expect(w.get('[data-upload-status]').text()).toBe('Building')
    expect(w.find('[data-upload-poll-error]').exists()).toBe(false)

    await vi.advanceTimersByTimeAsync(2500)
    await flushPromises()
    expect(deploymentReads()).toBe(1)
    const warning = w.get('[data-upload-poll-error]')
    expect(warning.text()).toContain('Could not refresh the build status')
    expect(warning.text()).toContain('deployments endpoint down')
    expect(w.get('[data-upload-status]').text()).toBe('Building')
    expect(w.text()).toContain('This status may be out of date.')

    // Automatic polling has stopped: no silent background retries.
    await vi.advanceTimersByTimeAsync(10_000)
    await flushPromises()
    expect(deploymentReads()).toBe(1)

    deploymentsDown = false
    await w.get('[data-upload-refresh-status]').trigger('click')
    await flushPromises()
    expect(deploymentReads()).toBe(2)
    expect(w.get('[data-upload-status]').text()).toBe('Active')
    expect(w.find('[data-upload-poll-error]').exists()).toBe(false)
    w.unmount()
  })

  it('excludes detected secret files by default and can include them', async () => {
    const w = mountPanel({
      cell: 'cell-1',
      teamId: 'team-1',
      mode: 'create',
      maxUploadBytes: 1024 * 1024,
    })
    await w.get('[data-upload-drop]').trigger('drop', {
      dataTransfer: {
        items: [droppedFile('Dockerfile', Dockerfile), droppedFile('.env', 'TOKEN=secret')],
      },
    })
    await flushPromises()
    expect(w.get('[data-upload-secrets]').text()).toContain(
      'Excluded 1 file that looks like a secret'
    )
    expect(w.get('[data-upload-secrets]').text()).toContain('.env')
    const include = w.get('[data-upload-include-secrets]')
    await include.setValue(true)
    await flushPromises()
    expect((include.element as HTMLInputElement).checked).toBe(true)
    expect(w.get('[data-upload-secrets]').text()).toContain(
      'Included 1 file that looks like a secret'
    )
  })
})

describe('new app upload card', () => {
  it('opens the upload panel from a drop on the card', async () => {
    const w = mountPage(NewContainerPage)
    await flushPromises()
    expect(w.get('[data-upload-card]').text()).toContain('Upload a project')
    await w.get('[data-upload-card] [data-upload-drop]').trigger('drop', {
      dataTransfer: { items: [droppedFile('Dockerfile', Dockerfile)] },
    })
    await flushPromises()
    expect(w.find('[data-upload-page]').exists()).toBe(true)
    expect(w.get('[data-upload-summary]').text()).toContain('files')
    expect(w.find('[data-source-chooser]').exists()).toBe(false)
    const alertDialog = () => w.get('[role="alertdialog"]')
    const dialogButton = (text: string) =>
      alertDialog()
        .findAll('button')
        .find((button) => button.text() === text)!
    await w.get('[data-upload-back]').trigger('click')
    await flushPromises()
    expect(alertDialog().text()).toContain('Discard unsaved changes?')
    expect(alertDialog().text()).toContain('packed project has not been uploaded yet')
    expect(w.find('[data-upload-page]').exists()).toBe(true)
    await dialogButton('Cancel').trigger('click')
    await flushPromises()
    expect(w.find('[role="alertdialog"]').exists()).toBe(false)
    expect(w.find('[data-upload-page]').exists()).toBe(true)
    await w.get('[data-upload-back]').trigger('click')
    await flushPromises()
    await dialogButton('Discard upload').trigger('click')
    await flushPromises()
    expect(w.find('[data-upload-page]').exists()).toBe(false)
    expect(w.find('[data-source-chooser]').exists()).toBe(true)
  })

  it('registers a packed upload context with the shared dirty guard', async () => {
    const w = mountPage(NewContainerPage)
    await flushPromises()
    expect(dirtyGuardActive.value).toBe(false)
    await w.get('[data-upload-card] [data-upload-drop]').trigger('drop', {
      dataTransfer: { items: [droppedFile('Dockerfile', Dockerfile)] },
    })
    await flushPromises()
    expect(w.find('[data-upload-page]').exists()).toBe(true)
    expect(dirtyGuardActive.value).toBe(true)

    // The page-local guard still only blocks in-flight work; the dirty
    // confirmation itself is owned by the shared route middleware.
    const guard = mocks.leaveGuards.at(-1)!
    expect(await guard()).toBe(true)
    expect(w.find('[role="alertdialog"]').exists()).toBe(false)
    expect(w.find('[data-upload-page]').exists()).toBe(true)
    w.unmount()
    expect(dirtyGuardActive.value).toBe(false)
  })

  it('does not accept a drop while image builds are disabled', async () => {
    buildSettings = { enabled: false, maxUploadBytes: 1024 * 1024, uploadTtlMs: 86_400_000 }
    const w = mountPage(NewContainerPage)
    await flushPromises()
    const card = w.get('[data-upload-card]')
    expect(card.attributes('data-builds')).toBe('disabled')
    expect(card.get('[data-upload-drop]').classes()).toContain('audz-off')
    await card.get('[data-upload-drop]').trigger('drop', {
      dataTransfer: { items: [droppedFile('Dockerfile', Dockerfile)] },
    })
    await flushPromises()
    expect(w.find('[data-upload-page]').exists()).toBe(false)
  })
})

describe('new app validation timing', () => {
  it('keeps the name error hidden while editing and shows it next to the field on blur', async () => {
    routeQuery = { team: 'team-1', source: 'image' }
    const w = mountPage(NewContainerPage)
    await flushPromises()
    await w
      .findAll('button')
      .find((button) => button.text() === 'Custom image')!
      .trigger('click')
    await flushPromises()

    const input = w.get('[data-validate="custom-name"]')
    await input.setValue('Bad_Name')
    expect(w.find('#app-custom-name-error').exists()).toBe(false)

    await input.trigger('focusout')
    await flushPromises()
    expect(w.get('#app-custom-name-error').text()).toContain('lowercase DNS label')
    expect(w.get('[data-validate="custom-name"]').attributes('aria-invalid')).toBe('true')
    expect(w.get('[data-validate="custom-name"]').attributes('aria-describedby')).toBe(
      'app-custom-name-error'
    )

    await w.get('[data-validate="custom-name"]').setValue('good-name')
    expect(w.find('#app-custom-name-error').exists()).toBe(false)

    const image = w.get('[data-validate="image"]')
    await image.setValue('bad image')
    expect(w.text()).not.toContain('Image reference cannot contain spaces.')
    await image.trigger('focusout')
    await flushPromises()
    expect(w.text()).toContain('Image reference cannot contain spaces.')
    expect(w.get('[data-validate="image"]').attributes('aria-invalid')).toBe('true')
  })

  it('keeps blur validation attached to a repeatable row when an earlier row is removed', async () => {
    routeQuery = { team: 'team-1', source: 'image' }
    const w = mountPage(NewContainerPage)
    await flushPromises()
    await w
      .findAll('button')
      .find((button) => button.text() === 'Custom image')!
      .trigger('click')
    await flushPromises()
    const addVariable = () =>
      w.findAll('button').find((button) => button.text().includes('Add variable'))!
    await addVariable().trigger('click')
    await addVariable().trigger('click')
    await flushPromises()

    let rows = w.findAll('[data-env-row]')
    expect(rows).toHaveLength(2)
    const secondName = rows[1]!.findAll('input')[0]!
    await secondName.setValue('bad-key')
    await secondName.trigger('focusout')
    await flushPromises()
    expect(rows[1]!.text()).toContain('Use a letter or underscore first')

    await rows[0]!.find('button').trigger('click')
    await flushPromises()
    rows = w.findAll('[data-env-row]')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.text()).toContain('Use a letter or underscore first')
    expect(rows[0]!.findAll('input')[0]!.attributes('aria-invalid')).toBe('true')
  })
})
