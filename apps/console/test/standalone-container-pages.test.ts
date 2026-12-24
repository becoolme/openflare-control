import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import {
  Suspense,
  computed,
  defineComponent,
  h,
  onMounted,
  reactive,
  ref,
  watch,
  type Component,
} from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import NewContainerPage from '~/pages/apps/new.vue'
import SettingsPage from '~/pages/apps/[name]/settings.vue'
import StandalonePublicAccess from '~/components/StandalonePublicAccess.vue'
import AppUploadDropZone from '~/components/AppUploadDropZone.vue'
import I18nText from '~/components/I18nText.vue'
import AppUploadPanel from '~/components/AppUploadPanel.vue'
import UiSegment from '~/components/ui/Segment.vue'
import UiSegmented from '~/components/ui/Segmented.vue'
import ContainerSpecForm from '~/components/ContainerSpecForm.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import { useAction } from '~/composables/useAction'
import { translate, useI18n } from '~/composables/useI18n'
import { dirtyGuardActive } from '~/composables/useDirtyGuard'

enableAutoUnmount(afterEach)

const api = vi.fn()
const push = vi.fn()
const refresh = vi.fn()
const copy = vi.fn()
const refreshBuildSettings = vi.fn()
let hasStandalone = true
let caps: Record<string, unknown> = {}
let templateCatalog: unknown = null
let appCatalog: unknown = null
let buildSettings: unknown = { enabled: true, maxUploadBytes: 104_857_600, uploadTtlMs: 86_400_000 }
let buildSettingsError: string | null = null
// `/apps/new` opens the image form only once a source is chosen.
let routeQuery: Record<string, string> = {}
let principalKind: 'admin' | 'member' | null = 'admin'
let initialActiveTeam: string | null = 'team-1'

const container = {
  name: 'api',
  teamId: 'team-1',
  image: 'ghcr.io/acme/api:1',
  ports: [{ name: 'http', containerPort: 8080 }],
  instance: { vcpuMicros: 1_000_000, memoryMib: 1024, diskMb: 4000 },
  replicas: 1,
  restartPolicy: 'always',
  readonlyRootfs: true,
}

beforeEach(() => {
  useI18n().setLocale('en')
  api.mockReset()
  push.mockReset()
  refresh.mockReset()
  copy.mockReset()
  refreshBuildSettings.mockReset()
  hasStandalone = true
  caps = {}
  templateCatalog = null
  appCatalog = null
  buildSettings = { enabled: true, maxUploadBytes: 104_857_600, uploadTtlMs: 86_400_000 }
  buildSettingsError = null
  routeQuery = { team: 'team-1', source: 'image' }
  principalKind = 'admin'
  initialActiveTeam = 'team-1'
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    reactive,
    onMounted,
    definePageMeta: () => undefined,
    useAction,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useCellSelection: () => ({ activeCell: ref('cell-1') }),
    useCellCapabilities: () => ({
      caps: computed(() => caps),
      has: (k: string) => k === 'standaloneContainers' && hasStandalone,
    }),
    useCopy: () => ({ copy }),
    useConsoleAuth: () => ({
      principal: ref(principalKind ? { kind: principalKind, login: 'test-user' } : null),
      legacyBasicAuth: ref(false),
      enrollmentRequired: ref(false),
      loaded: ref(true),
      refresh: vi.fn(),
      signOut: vi.fn(),
    }),
    useTeamSelection: () => ({
      activeTeam: ref(initialActiveTeam),
      teams: ref([{ teamId: 'team-1', name: 'Team 1' }]),
      refresh: vi.fn(),
    }),
    useLazyAsyncData: (key: () => string) => {
      const builds = key().startsWith('image-build-settings')
      return {
        data: ref(
          key().startsWith('container-templates')
            ? templateCatalog
            : key().startsWith('app-catalog')
              ? appCatalog
              : builds
                ? buildSettings
                : []
        ),
        pending: ref(false),
        error: ref(builds && buildSettingsError ? { message: buildSettingsError } : null),
        refresh: builds ? refreshBuildSettings : vi.fn(),
      }
    },
    useRoute: () => ({ params: { name: 'api' }, query: routeQuery }),
    useRouter: () => ({ push }),
    useStandaloneContainer: () => ({
      detail: ref({ container }),
      apiPath: ref('/api/v1/cells/cell-1/teams/team-1/containers/api'),
      refresh,
    }),
    consoleApi: api,
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => {
  useI18n().setLocale('en')
  vi.unstubAllGlobals()
})

function mountPage(page: Component) {
  return mount(
    defineComponent({ setup: () => () => h(Suspense, null, { default: () => h(page) }) }),
    {
      global: {
        components: {
          ContainerSpecForm,
          ContainerBuildSettings: defineComponent({
            props: { apiPath: String, teamId: String },
            setup: (props) => () =>
              h('div', {
                'data-container-build-settings': '',
                'data-api-path': props.apiPath,
                'data-team-id': props.teamId,
              }),
          }),
          ComposeImportReview: defineComponent({
            props: { cell: String, team: String },
            setup: () => () => h('div', { 'data-compose-review-stub': '' }),
          }),
          AppGitImport: defineComponent({
            props: { cell: String, teamId: String },
            setup: () => () => h('div', { 'data-git-import-stub': '' }),
          }),
          AppUploadDropZone,
          AppUploadPanel,
          I18nText,
          StandalonePublicAccess,
          UiBadge,
          UiBanner,
          UiButton,
          UiIcon,
          UiSegment,
          UiSegmented,
        },
        stubs: {
          teleport: true,
          NuxtLink: defineComponent({
            props: { to: { type: [String, Object], required: true } },
            setup:
              (props, { slots, attrs }) =>
              () =>
                h('a', { ...attrs, 'data-to': JSON.stringify(props.to) }, slots.default?.()),
          }),
        },
      },
    }
  )
}

describe('new app source chooser', () => {
  it('asks for a source first and recommends GitHub before image and compose', async () => {
    routeQuery = { team: 'team-1' }
    const w = mountPage(NewContainerPage)
    await flushPromises()
    expect(w.find('form').exists()).toBe(false)
    const cards = w.findAll('[data-source-chooser] [data-source]')
    expect(cards.map((c) => c.attributes('data-source'))).toEqual(['github', 'image', 'compose'])
    expect(cards[0]!.text()).toContain('Import from GitHub')
    expect(cards[0]!.text()).toContain('recommended')
    expect(JSON.parse(cards[0]!.attributes('data-to')!)).toEqual({
      path: '/apps/new',
      query: { team: 'team-1', source: 'github' },
    })
    expect(cards[1]!.text()).toContain('Deploy an image')
    expect(JSON.parse(cards[1]!.attributes('data-to')!)).toEqual({
      path: '/apps/new',
      query: { team: 'team-1', source: 'image' },
    })
    expect(cards[2]!.text()).toContain('Import compose')
    expect(JSON.parse(cards[2]!.attributes('data-to')!)).toEqual({
      path: '/apps/new',
      query: { team: 'team-1', source: 'compose' },
    })
  })

  it('marks GitHub unavailable rather than recommended when builds are disabled', async () => {
    buildSettings = { enabled: false, maxUploadBytes: 104_857_600, uploadTtlMs: 86_400_000 }
    routeQuery = { team: 'team-1' }
    const w = mountPage(NewContainerPage)
    await flushPromises()
    const github = w.get('[data-source-chooser] [data-source="github"]')
    expect(github.text()).not.toContain('recommended')
    expect(github.text()).toContain('disabled')
  })

  it('renders the source chooser in the selected locale', async () => {
    useI18n().setLocale('zh-CN')
    routeQuery = { team: 'team-1' }
    const w = mountPage(NewContainerPage)
    await flushPromises()
    const cards = w.findAll('[data-source-chooser] [data-source]')
    expect(cards[0]!.text()).toContain(translate('zh-CN', 'appsNew.source.github.title'))
    expect(cards[0]!.text()).toContain(translate('zh-CN', 'appsNew.recommended'))
    expect(cards[0]!.text()).not.toContain('Import from GitHub')
    expect(cards[1]!.text()).toContain(translate('zh-CN', 'appsNew.source.image.title'))
    expect(cards[1]!.text()).not.toContain('Deploy an image')
    expect(w.get('[data-upload-card]').text()).toContain(translate('zh-CN', 'appsNew.uploadTitle'))
  })

  it('keeps the upload card concise and shows the CLI fallback inside the upload flow', async () => {
    routeQuery = { team: 'team-1' }
    const w = mountPage(NewContainerPage)
    await flushPromises()
    const card = w.get('[data-upload-card]')
    expect(card.attributes('data-builds')).toBe('enabled')
    expect(card.text()).toContain('Upload a project')
    expect(card.find('[data-upload-command]').exists()).toBe(false)
    expect(card.find('[data-upload-drop]').exists()).toBe(true)
    await card.get('[data-upload-open-panel]').trigger('click')
    await flushPromises()
    expect(w.find('[data-source-chooser]').exists()).toBe(false)
    expect(w.get('[data-upload-cli-fallback] [data-upload-command]').text()).toBe(
      'of apps deploy --cell cell-1 --team team-1 .'
    )
    await w.get('[data-upload-copy-cli]').trigger('click')
    expect(copy).toHaveBeenCalledWith('of apps deploy --cell cell-1 --team team-1 .')
  })

  it('shows the disabled build state when the plane has image builds off', async () => {
    buildSettings = { enabled: false, maxUploadBytes: 104_857_600, uploadTtlMs: 86_400_000 }
    routeQuery = { team: 'team-1' }
    const w = mountPage(NewContainerPage)
    await flushPromises()
    const card = w.get('[data-upload-card]')
    expect(card.attributes('data-builds')).toBe('disabled')
    expect(card.get('[data-upload-disabled]').text()).toContain('OF_IMAGE_BUILDS_DISABLED')
    expect(card.find('[data-upload-command]').exists()).toBe(false)
  })

  it('shows an image-build settings failure with retry instead of the disabled state', async () => {
    buildSettings = null
    buildSettingsError = 'image build settings unavailable'
    routeQuery = { team: 'team-1' }
    const w = mountPage(NewContainerPage)
    await flushPromises()
    const card = w.get('[data-upload-card]')
    expect(card.attributes('data-builds')).toBe('error')
    const failure = card.get('[data-build-settings-error]')
    expect(failure.text()).toContain('Image build availability could not be loaded')
    expect(failure.text()).toContain('image build settings unavailable')
    expect(card.find('[data-upload-disabled]').exists()).toBe(false)
    await failure.find('button').trigger('click')
    expect(refreshBuildSettings).toHaveBeenCalled()
  })

  it('opens the compose review screen for ?source=compose', async () => {
    routeQuery = { team: 'team-1', source: 'compose' }
    const w = mountPage(NewContainerPage)
    await flushPromises()
    expect(w.find('[data-source-chooser]').exists()).toBe(false)
    expect(w.find('[data-compose-review-stub]').exists()).toBe(true)
    expect(w.find('form').exists()).toBe(false)
    expect(w.text()).toContain('Review a compose file')
  })

  it('opens the GitHub import flow for ?source=github', async () => {
    routeQuery = { team: 'team-1', source: 'github' }
    const w = mountPage(NewContainerPage)
    await flushPromises()
    expect(w.find('[data-source-chooser]').exists()).toBe(false)
    expect(w.find('[data-git-import-stub]').exists()).toBe(true)
    expect(w.find('form').exists()).toBe(false)
    expect(w.text()).toContain('Import a repository')
  })

  it('shows the disabled build state on the GitHub import page', async () => {
    buildSettings = { enabled: false, maxUploadBytes: 104_857_600, uploadTtlMs: 86_400_000 }
    routeQuery = { team: 'team-1', source: 'github' }
    const w = mountPage(NewContainerPage)
    await flushPromises()
    expect(w.find('[data-git-import-stub]').exists()).toBe(false)
    const disabled = w.get('[data-git-build-disabled]')
    expect(disabled.text()).toContain('OF_IMAGE_BUILDS_DISABLED')
    expect(disabled.get('[data-enable-builds-command]').text()).toBe(
      'install.sh --reconfigure --enable-builds'
    )
    expect(disabled.get('[data-operator-docs-link]').attributes('href')).toBe(
      'https://docs.openflare.app/guides/console-setup/#image-builds'
    )
    principalKind = 'member'
    const member = mountPage(NewContainerPage).get('[data-git-build-disabled]')
    await flushPromises()
    expect(member.text()).toContain(
      'This feature is not enabled on this installation. Ask your administrator.'
    )
    expect(member.text()).not.toContain('OF_IMAGE_BUILDS_DISABLED')
    expect(member.text()).not.toContain('install.sh')
    expect(member.find('[data-operator-admin-details]').exists()).toBe(false)
  })

  it('opens the image form for ?source=image', async () => {
    const w = mountPage(NewContainerPage)
    await flushPromises()
    expect(w.find('[data-source-chooser]').exists()).toBe(false)
    expect(w.find('form').exists()).toBe(true)
    expect(w.text()).toContain('New app')
  })

  it('treats an unknown source as not chosen', async () => {
    routeQuery = { source: 'git' }
    const w = mountPage(NewContainerPage)
    await flushPromises()
    expect(w.find('[data-source-chooser]').exists()).toBe(true)
    expect(w.find('form').exists()).toBe(false)
  })
})

describe('new standalone container wizard', () => {
  it('lists validation errors instead of submitting an empty form', async () => {
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus')
    const w = mountPage(NewContainerPage)
    await flushPromises()
    await w.get('form').trigger('submit')
    await flushPromises()
    const alert = w.get('ul[role="alert"]').text()
    expect(alert).toContain('Name must be a lowercase DNS label')
    expect(alert).toContain('Image is required.')
    const name = w.get('input[aria-label="Name"]')
    const image = w.get('input[aria-label="Image reference"]')
    expect(name.attributes('aria-invalid')).toBe('true')
    expect(image.attributes('aria-invalid')).toBe('true')
    expect(w.text()).toContain('Name must be a lowercase DNS label')
    expect(focusSpy).toHaveBeenCalled()
    focusSpy.mockRestore()
    expect(api).not.toHaveBeenCalledWith(expect.stringContaining('/containers'), expect.anything())
  })

  it('localizes validation errors in the selected locale', async () => {
    useI18n().setLocale('zh-CN')
    const w = mountPage(NewContainerPage)
    await flushPromises()
    await w.get('form').trigger('submit')
    await flushPromises()
    const alert = w.get('ul[role="alert"]').text()
    expect(alert).toContain(translate('zh-CN', 'appsNew.validation.dnsLabel'))
    expect(alert).toContain(translate('zh-CN', 'appsNew.validation.imageRequired'))
    expect(alert).not.toContain('Name must be a lowercase DNS label')
    expect(alert).not.toContain('Image is required.')
  })

  it('posts the create body and opens the new container', async () => {
    api.mockImplementation(async (path: string, opts?: { method?: string }) =>
      opts?.method === 'POST' ? { container: { name: 'api', teamId: 'team-1' } } : { projects: [] }
    )
    const w = mountPage(NewContainerPage)
    await flushPromises()
    await w.get('input[aria-label="Name"]').setValue('api')
    await w.get('input[aria-label="Image reference"]').setValue('ghcr.io/acme/api:1')
    expect(w.get('[data-domain-preview]').text()).toBe('api.team-1.<base-domain>')
    const addSecret = w.findAll('button').find((b) => b.text().includes('Add secret'))!
    await addSecret.trigger('click')
    await w.get('input[aria-label="Secret 1 name"]').setValue('TOKEN')
    await w.get('input[aria-label="Secret 1 value"]').setValue('s3cret')
    await w.get('input[aria-label="Mount TOKEN as file"]').setValue(true)
    await w.get('form').trigger('submit')
    await flushPromises()

    const post = api.mock.calls.find(([, o]) => o?.method === 'POST')!
    expect(post[0]).toBe('/api/v1/cells/cell-1/teams/team-1/containers')
    expect(post[1].body).toMatchObject({
      name: 'api',
      image: 'ghcr.io/acme/api:1',
      autoDomain: true,
      secrets: [{ name: 'TOKEN', value: 's3cret', asFile: true }],
    })
    expect(push).toHaveBeenCalledWith('/apps/api?team=team-1')
  })

  it('registers image-form edits with the shared dirty guard only while dirty', async () => {
    const w = mountPage(NewContainerPage)
    await flushPromises()
    expect(dirtyGuardActive.value).toBe(false)

    const name = w.get('input[aria-label="Name"]')
    await name.setValue('api')
    await flushPromises()
    expect(dirtyGuardActive.value).toBe(true)

    await name.setValue('')
    await flushPromises()
    expect(dirtyGuardActive.value).toBe(false)
  })

  it('refuses names that collide with console pages under /apps', async () => {
    const w = mountPage(NewContainerPage)
    await flushPromises()
    await w.get('input[aria-label="Name"]').setValue('new')
    await w.get('input[aria-label="Image reference"]').setValue('ghcr.io/acme/api:1')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.get('ul[role="alert"]').text()).toContain('"new" is reserved by the console')
    expect(api).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ method: 'POST' })
    )
  })

  it('explains why Create app is disabled while no team is selected', async () => {
    initialActiveTeam = null
    routeQuery = { source: 'image' }
    const w = mountPage(NewContainerPage)
    await flushPromises()

    expect(w.get('#app-create-disabled-reason').text()).toContain('Select a cell and team first')
    const submit = w.findAll('button').find((button) => button.text().includes('Create app'))!
    expect(submit.attributes('disabled')).toBeDefined()
    expect(submit.attributes('aria-describedby')).toBe('app-create-disabled-reason')
  })

  it('warns when the cell does not support apps', async () => {
    hasStandalone = false
    const w = mountPage(NewContainerPage)
    await flushPromises()
    expect(w.text()).toContain('does not report support for apps')
  })
})

const catalog = {
  publicTcp: true,
  templates: [
    {
      id: 'postgres',
      name: 'PostgreSQL',
      description: 'PostgreSQL relational database (official image).',
      license: 'PostgreSQL License',
      versions: [
        { major: '18', image: 'postgres:18', default: true },
        { major: '19', image: 'postgres:19', default: false, note: 'New major.' },
      ],
      defaults: { volumeGb: 10, instance: 'basic', database: 'app' },
      port: { name: 'pg', containerPort: 5432, protocol: 'tcp' },
      available: true,
    },
    {
      id: 'redis',
      name: 'Redis',
      description: 'Redis.',
      license: 'AGPLv3 / RSALv2 / SSPLv1',
      versions: [{ major: '8', image: 'redis:8', default: true }],
      defaults: { volumeGb: 5, instance: 'basic', persistence: true },
      port: { name: 'redis', containerPort: 6379, protocol: 'tcp' },
      available: true,
    },
  ],
}

describe('new container from a template', () => {
  it('posts the template body and shows the generated password', async () => {
    templateCatalog = catalog
    api.mockImplementation(async (_path: string, opts?: { method?: string }) =>
      opts?.method === 'POST'
        ? {
            container: { name: 'db', teamId: 'team-1' },
            generatedSecrets: [{ name: 'POSTGRES_PASSWORD', value: 'pw123' }],
            connection: {
              internal: 'postgres://postgres:pw123@db.internal:5432/shop',
              public: null,
              cli: 'psql "postgres://postgres:pw123@db.internal:5432/shop"',
            },
          }
        : { projects: [] }
    )
    const w = mountPage(NewContainerPage)
    await flushPromises()
    expect(w.find('input[aria-label="Image reference"]').exists()).toBe(false)
    expect(w.get('[data-template="postgres"]').attributes('aria-pressed')).toBe('true')
    expect(dirtyGuardActive.value).toBe(false)
    await w.get('input[aria-label="Template app name"]').setValue('db')
    await w.get('select[aria-label="Version"]').setValue('19')
    expect(w.get('[data-version-note]').text()).toBe('New major.')
    await w.get('input[aria-label="Database"]').setValue('shop')
    await w.get('input[aria-label="Volume size"]').setValue(20)
    await flushPromises()
    expect(dirtyGuardActive.value).toBe(true)
    await w.get('form').trigger('submit')
    await flushPromises()

    const post = api.mock.calls.find(([, o]) => o?.method === 'POST')!
    expect(post[1].body).toEqual({
      name: 'db',
      template: { id: 'postgres', major: '19' },
      templateInput: { database: 'shop', volumeGb: 20 },
    })
    expect(push).not.toHaveBeenCalled()
    expect(dirtyGuardActive.value).toBe(false)
    expect(w.get('[data-generated-secret]').text()).toContain('pw123')
    expect(w.get('[data-connection="internal"]').text()).toContain('db.internal:5432/shop')
    const copyBtn = w.get('[data-generated-secret] button')
    await copyBtn.trigger('click')
    expect(copy).toHaveBeenCalledWith('pw123')
    await w
      .findAll('button')
      .find((b) => b.text().includes("I've saved it"))!
      .trigger('click')
    expect(push).toHaveBeenCalledWith('/apps/db?team=team-1')
  })

  it('sends redis persistence and drops the volume when off', async () => {
    templateCatalog = catalog
    api.mockImplementation(async (_p: string, opts?: { method?: string }) =>
      opts?.method === 'POST'
        ? { container: { name: 'cache', teamId: 'team-1' } }
        : { projects: [] }
    )
    const w = mountPage(NewContainerPage)
    await flushPromises()
    await w.get('[data-template="redis"]').trigger('click')
    await w.get('input[aria-label="Template app name"]').setValue('cache')
    await w.get('input[aria-label="Persistence"]').setValue(false)
    expect(w.find('input[aria-label="Volume size"]').exists()).toBe(false)
    await w.get('form').trigger('submit')
    await flushPromises()
    const post = api.mock.calls.find(([, o]) => o?.method === 'POST')!
    expect(post[1].body).toEqual({
      name: 'cache',
      template: { id: 'redis', major: '8' },
      templateInput: { persistence: false },
    })
  })

  it('switches to the custom image form', async () => {
    templateCatalog = catalog
    const w = mountPage(NewContainerPage)
    await flushPromises()
    await w
      .findAll('button')
      .find((b) => b.text() === 'Custom image')!
      .trigger('click')
    expect(w.find('input[aria-label="Image reference"]').exists()).toBe(true)
  })
})

const catalogSummary = {
  source: {
    repository: 'test-fixtures/app-catalog',
    revision: '0123456789abcdef0123456789abcdef01234567',
    license: 'test-fixture',
    contentSha256: 'a'.repeat(64),
  },
  templates: [
    {
      id: 'acme-notes',
      name: 'Acme Notes',
      description: 'Note taking.',
      tags: ['productivity'],
      status: 'compatible-current',
      verification: 'not-run',
      serviceCount: 1,
      multiService: false,
      available: true,
      reasons: [],
    },
    {
      id: 'acme-stack',
      name: 'Acme Stack',
      description: 'Grouped services.',
      tags: ['database'],
      status: 'blocked-platform',
      verification: 'not-run',
      serviceCount: 2,
      multiService: true,
      available: false,
      unavailableReason: 'blocked-platform',
      reasons: [
        {
          severity: 'platform',
          code: 'multi-service',
          message: 'template has 2 default-active services',
        },
      ],
    },
  ],
}

const notesDetail = {
  ...catalogSummary.templates[0],
  diagnostics: [
    {
      severity: 'hard',
      code: 'host-socket',
      message: 'mounting the host control socket gives host control',
      optional: true,
    },
  ],
  recipe: {
    image: 'docker.io/acme/notes:1.0',
    ports: [{ name: 'p8080', containerPort: 8080, protocol: 'http' }],
    volumes: [{ name: 'notes-data', mountPath: '/data', readOnly: false, sizeGb: 1 }],
    autoDomain: true,
    domainRequests: [{ requestedHost: '<automatic hostname>', portName: 'p8080' }],
    settings: [
      {
        key: 'TIMEZONE',
        kind: 'env',
        sensitive: false,
        required: false,
        inputPlaceholder: false,
        generated: false,
        editable: true,
        defaultValue: 'Europe/Berlin',
      },
      {
        key: 'NOTES_SECRET_KEY',
        kind: 'secret',
        sensitive: true,
        required: false,
        inputPlaceholder: false,
        generated: true,
        editable: true,
        defaultValue: null,
      },
    ],
  },
}

const stackDetail = {
  ...catalogSummary.templates[1],
  diagnostics: [
    {
      severity: 'platform',
      code: 'multi-service',
      message:
        'template has 2 default-active services; current runtime model has no grouped lifecycle',
      directive: 'services',
    },
  ],
}

describe('new app from the application catalog', () => {
  it('lists deployable and unavailable templates with reasons and refuses unavailable creation', async () => {
    appCatalog = catalogSummary
    api.mockImplementation(async (path: string) => {
      if (path.endsWith('/app-catalog/acme-stack')) return { template: stackDetail }
      return { projects: [] }
    })
    const w = mountPage(NewContainerPage)
    await flushPromises()
    expect(w.find('[data-app-catalog]').exists()).toBe(true)
    expect(w.findAll('[data-catalog-template]')).toHaveLength(2)
    expect(w.get('[data-catalog-template="acme-stack"]').text()).toContain(
      'Not available on this platform'
    )
    expect(w.get('[data-catalog-template="acme-stack"]').text()).not.toContain('Platform gap')

    await w.get('[data-catalog-template="acme-stack"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-catalog-reasons]').text()).toContain('multi-service')
    expect(w.text()).toContain('has not been runtime-verified')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.get('ul[role="alert"]').text()).toContain('cannot be deployed')
    expect(api).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ method: 'POST' })
    )
  })

  it('hides the catalog entrypoint when the loaded catalog is empty', async () => {
    appCatalog = { ...catalogSummary, templates: [] }
    const w = mountPage(NewContainerPage)
    await flushPromises()
    const segments = w.findAll('[role="group"] button').map((b) => b.text())
    expect(segments).not.toContain('App catalog')
    expect(w.find('[data-app-catalog]').exists()).toBe(false)
  })

  it('filters the catalog client-side', async () => {
    appCatalog = catalogSummary
    const w = mountPage(NewContainerPage)
    await flushPromises()
    await w.get('input[aria-label="Search app catalog"]').setValue('stack')
    await flushPromises()
    expect(w.findAll('[data-catalog-template]')).toHaveLength(1)
    expect(w.get('[data-catalog-template="acme-stack"]').exists()).toBe(true)
    await w.get('select[aria-label="Catalog status filter"]').setValue('deployable')
    await flushPromises()
    expect(w.findAll('[data-catalog-template]')).toHaveLength(0)
    expect(w.text()).toContain('No catalog templates match')
  })

  it('keeps placeholder settings visible before the advanced toggle', async () => {
    appCatalog = catalogSummary
    const normalSetting = (index: number) => ({
      key: `SETTING_${index}`,
      kind: 'env',
      sensitive: false,
      required: false,
      inputPlaceholder: false,
      generated: false,
      editable: true,
      defaultValue: `value-${index}`,
    })
    const detail = {
      ...notesDetail,
      recipe: {
        ...notesDetail.recipe,
        settings: [
          ...Array.from({ length: 10 }, (_, index) => normalSetting(index)),
          {
            key: 'EXTERNAL_URL',
            kind: 'env',
            sensitive: false,
            required: false,
            inputPlaceholder: true,
            generated: false,
            editable: true,
            defaultValue: null,
          },
        ],
      },
    }
    api.mockImplementation(async (path: string) => {
      if (path.endsWith('/app-catalog/acme-notes')) return { template: detail }
      return { projects: [] }
    })
    const w = mountPage(NewContainerPage)
    await flushPromises()
    await w.get('[data-catalog-template="acme-notes"]').trigger('click')
    await flushPromises()

    expect(w.find('input[aria-label="Setting EXTERNAL_URL"]').exists()).toBe(true)
    expect(w.find('input[aria-label="Setting SETTING_6"]').exists()).toBe(true)
    expect(w.find('input[aria-label="Setting SETTING_7"]').exists()).toBe(false)
    await w
      .findAll('button')
      .find((button) => button.text().includes('Show advanced settings'))!
      .trigger('click')
    await flushPromises()
    expect(w.find('input[aria-label="Setting SETTING_7"]').exists()).toBe(true)
  })

  it('posts settings, volume and custom domain overrides and shows generated secrets once', async () => {
    appCatalog = catalogSummary
    api.mockImplementation(async (path: string, opts?: { method?: string }) => {
      if (opts?.method === 'POST') {
        return {
          container: {
            name: 'notes-app',
            teamId: 'team-1',
            hostnames: [{ hostname: 'notes.example.com' }],
          },
          generatedSecrets: [{ name: 'NOTES_SECRET_KEY', value: 'generated-secret' }],
          connection: null,
        }
      }
      if (path.endsWith('/app-catalog/acme-notes')) return { template: notesDetail }
      return { projects: [] }
    })
    const w = mountPage(NewContainerPage)
    await flushPromises()
    await w.get('[data-catalog-template="acme-notes"]').trigger('click')
    await flushPromises()

    expect(w.get('[data-catalog-detail]').text()).toContain('docker.io/acme/notes:1.0')
    expect(w.get('[data-catalog-ports]').text()).toContain('8080 · http')
    expect(w.get('[data-catalog-optional-diagnostics]').text()).toContain(
      'Optional template profiles are not deployed'
    )
    expect((w.get('input[aria-label="Setting TIMEZONE"]').element as HTMLInputElement).value).toBe(
      'Europe/Berlin'
    )
    expect(w.find('[data-catalog-instance-hint]').exists()).toBe(false)
    await w.get('input[aria-label="Catalog app name"]').setValue('notes-app')
    await w.get('input[aria-label="Setting TIMEZONE"]').setValue('UTC')
    await w.get('input[aria-label="Setting NOTES_SECRET_KEY"]').setValue('chosen-secret')
    await w.get('input[aria-label="Volume notes-data size"]').setValue(3)
    await w.get('select[aria-label="Catalog domain mode"]').setValue('custom')
    await w.get('input[aria-label="Hostname for p8080"]').setValue('notes.example.com')
    await w.get('form').trigger('submit')
    await flushPromises()

    const post = api.mock.calls.find(([, o]) => o?.method === 'POST')!
    expect(post[0]).toBe('/api/v1/cells/cell-1/teams/team-1/containers')
    expect(post[1].body).toEqual({
      name: 'notes-app',
      template: { source: 'catalog', id: 'acme-notes' },
      templateInput: {
        values: { TIMEZONE: 'UTC', NOTES_SECRET_KEY: 'chosen-secret' },
        volumes: { 'notes-data': 3 },
        autoDomain: false,
        domains: [{ hostname: 'notes.example.com', portName: 'p8080' }],
      },
    })
    expect(w.get('[data-generated-secret]').text()).toContain('generated-secret')
    expect(w.get('[data-created-hostnames]').text()).toContain('notes.example.com')
    expect(w.text()).toContain('only once')
  })
})

const stackSetting = (
  key: string,
  extra: Partial<{
    kind: 'env' | 'secret'
    sensitive: boolean
    required: boolean
    inputPlaceholder: boolean
    generated: boolean
    editable: boolean
    defaultValue: string | null
  }> = {}
) => ({
  key,
  kind: 'env' as const,
  sensitive: false,
  required: false,
  inputPlaceholder: false,
  generated: false,
  editable: true,
  defaultValue: null,
  ...extra,
})

const plausibleSummary = {
  id: 'plausible',
  name: 'Plausible',
  description: 'Web analytics.',
  tags: ['analytics'],
  status: 'compatible-current',
  verification: 'not-run',
  serviceCount: 3,
  multiService: true,
  available: true,
  reasons: [],
}

const plausibleDetail = {
  ...plausibleSummary,
  diagnostics: [],
  stack: {
    services: [
      {
        key: 'web',
        primary: true,
        dependsOn: ['db', 'events-db'],
        recipe: {
          image: 'ghcr.io/plausible/community-edition:v3',
          ports: [{ name: 'p8000', containerPort: 8000, protocol: 'http' }],
          volumes: [],
          autoDomain: true,
          domainRequests: [{ requestedHost: '<automatic hostname>', portName: 'p8000' }],
          settings: [
            stackSetting('BASE_URL', { editable: false }),
            stackSetting('SECRET_KEY_BASE', {
              kind: 'secret',
              sensitive: true,
              generated: true,
            }),
            stackSetting('MAILER_EMAIL', { defaultValue: 'hello@example.com' }),
          ],
        },
      },
      {
        key: 'db',
        primary: false,
        dependsOn: [],
        recipe: {
          image: 'docker.io/library/postgres:16',
          ports: [{ name: 'pg', containerPort: 5432, protocol: 'tcp' }],
          volumes: [
            { name: 'data', mountPath: '/var/lib/postgresql/data', readOnly: false, sizeGb: 2 },
          ],
          autoDomain: false,
          domainRequests: [],
          settings: [
            stackSetting('POSTGRES_PASSWORD', { kind: 'secret', sensitive: true, generated: true }),
          ],
        },
      },
      {
        key: 'events-db',
        primary: false,
        dependsOn: [],
        recipe: {
          image: 'docker.io/clickhouse/clickhouse-server:24',
          ports: [],
          volumes: [{ name: 'data', mountPath: '/var/lib/clickhouse', readOnly: false, sizeGb: 5 }],
          autoDomain: false,
          domainRequests: [],
          settings: [stackSetting('CLICKHOUSE_DB', { defaultValue: 'plausible_events' })],
        },
      },
    ],
  },
}

describe('new app from a multi-service catalog stack', () => {
  async function openPlausible(post?: unknown) {
    appCatalog = { ...catalogSummary, templates: [...catalogSummary.templates, plausibleSummary] }
    api.mockImplementation(async (path: string, opts?: { method?: string }) => {
      if (opts?.method === 'POST') return post
      if (path.endsWith('/app-catalog/plausible')) return { template: plausibleDetail }
      return { projects: [] }
    })
    const w = mountPage(NewContainerPage)
    await flushPromises()
    await w.get('[data-catalog-template="plausible"]').trigger('click')
    await flushPromises()
    return w
  }

  it('badges stack cards with their service count', async () => {
    appCatalog = { ...catalogSummary, templates: [...catalogSummary.templates, plausibleSummary] }
    const w = mountPage(NewContainerPage)
    await flushPromises()
    expect(w.get('[data-catalog-template="plausible"] [data-catalog-stack-badge]').text()).toBe(
      '3 services'
    )
    expect(w.find('[data-catalog-template="acme-notes"] [data-catalog-stack-badge]').exists()).toBe(
      false
    )
  })

  it('groups settings per service, locks non-editable ones and lists every container name', async () => {
    const w = await openPlausible()
    const detail = w.get('[data-catalog-detail]')
    expect(
      detail.findAll('[data-catalog-service]').map((el) => el.attributes('data-catalog-service'))
    ).toEqual(['web', 'db', 'events-db'])
    expect(w.get('[data-catalog-service="db"]').text()).toContain('docker.io/library/postgres:16')
    const locked = w.get('[data-catalog-service="web"] input[aria-label="Setting BASE_URL"]')
    expect(locked.attributes('readonly')).toBeDefined()
    expect(locked.attributes('placeholder')).toBe(
      'Set automatically from the domain or a value shared across services'
    )
    expect(w.get('[data-catalog-instance-hint]').text()).toBe(
      'Applies to the primary service; other services use their template defaults.'
    )
    const open = w.get('[data-catalog-service="web"] input[aria-label="Setting MAILER_EMAIL"]')
    expect(open.attributes('readonly')).toBeUndefined()
    expect(
      w.find('[data-catalog-service="db"] input[aria-label="Setting POSTGRES_PASSWORD"]').exists()
    ).toBe(true)
    // Domains only appear under services that declare them.
    expect(w.find('[data-catalog-service="db"] [data-catalog-domain]').exists()).toBe(false)

    await w.get('input[aria-label="Catalog app name"]').setValue('myplausible')
    const hint = w.get('[data-catalog-container-names]').text()
    expect(hint).toContain('myplausible')
    expect(hint).toContain('myplausible-db')
    expect(hint).toContain('myplausible-events-db')
  })

  it('posts per-service overrides and never sends locked settings', async () => {
    const w = await openPlausible({
      container: { name: 'myplausible', teamId: 'team-1', hostnames: [] },
      services: [],
      generatedSecrets: [],
    })
    await w.get('input[aria-label="Catalog app name"]').setValue('myplausible')
    // A non-blank draft value for a locked setting must still never be sent.
    const lockedInput = w.get('input[aria-label="Setting BASE_URL"]').element as HTMLInputElement
    lockedInput.value = 'https://forced.example.com'
    lockedInput.dispatchEvent(new Event('input'))
    await w.get('[data-catalog-service="db"] input[aria-label="Volume data size"]').setValue(7)
    await w
      .get('[data-catalog-service="web"] input[aria-label="Setting MAILER_EMAIL"]')
      .setValue('ops@example.com')
    await w.get('form').trigger('submit')
    await flushPromises()

    const post = api.mock.calls.find(([, o]) => o?.method === 'POST')!
    expect(post[1].body).toEqual({
      name: 'myplausible',
      template: { source: 'catalog', id: 'plausible' },
      templateInput: {
        services: {
          web: { values: { MAILER_EMAIL: 'ops@example.com' } },
          db: { volumes: { data: 7 } },
          'events-db': { volumes: { data: 5 } },
        },
        autoDomain: true,
      },
    })
    expect(JSON.stringify(post[1].body)).not.toContain('BASE_URL')
    expect(JSON.stringify(post[1].body)).not.toContain('forced.example.com')
  })

  it('shows field errors inline under the stack service that owns them', async () => {
    const w = await openPlausible()
    await w.get('input[aria-label="Catalog app name"]').setValue('myplausible')
    const dbVolume = w.get('[data-catalog-service="db"] input[aria-label="Volume data size"]')
    await dbVolume.setValue(0)
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(dbVolume.attributes('aria-invalid')).toBe('true')
    const errorId = dbVolume.attributes('aria-describedby')!
    expect(errorId).toBe('catalog-volume-db-data-error')
    expect(w.get(`[data-catalog-service="db"] #${errorId}`).text()).toBe(
      'Enter a whole number from 1 to 100 GB.'
    )
    expect(
      w
        .get('[data-catalog-service="events-db"] input[aria-label="Volume data size"]')
        .attributes('aria-invalid')
    ).toBe('false')
    expect(api.mock.calls.some(([, o]) => o?.method === 'POST')).toBe(false)
  })

  it('rejects names whose derived service container names exceed 63 characters', async () => {
    const w = await openPlausible()
    // 55 chars: valid on its own, but `${name}-events-db` is 65.
    const long = 'a'.repeat(55)
    await w.get('input[aria-label="Catalog app name"]').setValue(long)
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.get('ul[role="alert"]').text()).toContain(`${long}-events-db`)
    expect(api.mock.calls.some(([, o]) => o?.method === 'POST')).toBe(false)

    await w.get('input[aria-label="Catalog app name"]').setValue('myplausible')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.find('ul[role="alert"]').exists()).toBe(false)
  })

  it('lists every created app and shows each generated secret once, grouped by service', async () => {
    const databaseUrl = 'postgres://postgres:example@myplausible-db.internal:5432/plausible_db'
    const w = await openPlausible({
      container: {
        name: 'myplausible',
        teamId: 'team-1',
        hostnames: [{ hostname: 'stats.example.com' }],
      },
      services: [
        { key: 'web', name: 'myplausible', container: {}, deployment: {}, revision: 1 },
        { key: 'db', name: 'myplausible-db', container: {}, deployment: {}, revision: 1 },
        {
          key: 'events-db',
          name: 'myplausible-events-db',
          container: {},
          deployment: {},
          revision: 1,
        },
      ],
      generatedSecrets: [
        { service: 'web', name: 'DATABASE_URL', value: databaseUrl },
        { service: 'web', name: 'SECRET_KEY_BASE', value: 'web-secret-value' },
        { service: 'db', name: 'POSTGRES_PASSWORD', value: 'db-secret-value' },
      ],
      connection: null,
    })
    await w.get('input[aria-label="Catalog app name"]').setValue('myplausible')
    await w.get('form').trigger('submit')
    await flushPromises()

    expect(w.findAll('[data-created-app]').map((el) => el.attributes('data-created-app'))).toEqual([
      'myplausible',
      'myplausible-db',
      'myplausible-events-db',
    ])
    const groups = w.findAll('[data-generated-service]')
    expect(groups.map((el) => el.attributes('data-generated-service'))).toEqual(['web', 'db'])
    expect(w.findAll('[data-generated-secret]')).toHaveLength(3)
    const webSecrets = groups[0]!.findAll('[data-generated-secret]')
    expect(webSecrets).toHaveLength(2)
    await webSecrets[0]!.get('button').trigger('click')
    expect(copy).toHaveBeenLastCalledWith(databaseUrl)
    await webSecrets[1]!.get('button').trigger('click')
    expect(copy).toHaveBeenLastCalledWith('web-secret-value')
    expect(w.get('[data-generated-service="db"]').text()).toContain('db-secret-value')
    expect(w.get('[data-generated-service="db"]').text()).not.toContain('web-secret-value')
    expect(w.text().split('db-secret-value').length - 1).toBe(1)
    expect(w.text()).toContain('only once')
  })
})

describe('public TCP access card', () => {
  const base = '/api/v1/cells/cell-1/teams/team-1/containers/db'
  const db = {
    ...container,
    name: 'db',
    ports: [{ name: 'pg', containerPort: 5432, protocol: 'tcp' }],
    template: {
      id: 'postgres',
      unverifiedConnectionPort: 'pg',
      major: '18',
      passwordEnv: 'POSTGRES_PASSWORD',
      connection: {
        internal: 'postgres://postgres:***@db.internal:5432/app',
        public: null,
        cli: 'psql',
      },
    },
    publicPorts: [] as unknown[],
  }
  function mountCard(c: unknown) {
    return mount(StandalonePublicAccess, {
      props: { container: c as never, apiPath: base },
      global: {
        components: { UiBadge, UiBanner, UiButton, UiIcon, I18nText },
        stubs: { teleport: true },
      },
    })
  }

  it('shows the masked connection and an internal tcp port', () => {
    caps = { standaloneContainersPublicTcp: { address: '203.0.113.10', portRange: [20000, 20999] } }
    const w = mountCard(db)
    expect(w.get('[data-connection-card]').text()).toContain('postgres://postgres:***@db.internal')
    expect(w.get('[data-internal-port="pg"]').text()).toContain('db.internal:5432')
  })

  it('reveals the template password on demand and hides it again', async () => {
    const revealed = {
      name: 'POSTGRES_PASSWORD',
      value: 'pw123',
      connection: {
        internal: 'postgres://postgres:pw123@db.internal:5432/app',
        public: 'postgres://postgres:pw123@203.0.113.10:20100/app?sslmode=require',
        cli: 'psql "postgres://postgres:pw123@db.internal:5432/app"',
      },
    }
    api.mockImplementation(async (path: string) => {
      if (path.endsWith('/secrets/POSTGRES_PASSWORD/reveal')) return revealed
      return {}
    })
    const w = mountCard(db)
    const toggle = w.get('[data-test="toggle-password"]')
    expect(toggle.text()).toBe('Show')
    await toggle.trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`${base}/secrets/POSTGRES_PASSWORD/reveal`, { method: 'POST' })
    expect(w.get('[data-revealed-password]').text()).toContain('pw123')
    expect(w.get('[data-connection="internal"]').text()).toContain('postgres:pw123@db.internal')
    expect(w.get('[data-connection="public"]').text()).toContain('postgres:pw123@203.0.113.10')
    expect(w.get('[data-connection="cli"]').text()).toContain('psql "postgres://postgres:pw123')
    await w.get('[data-revealed-password] button').trigger('click')
    expect(copy).toHaveBeenCalledWith('pw123')

    await w.get('[data-test="toggle-password"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-revealed-password]').exists()).toBe(false)
    expect(w.get('[data-connection="internal"]').text()).toContain('postgres://postgres:***@')
    expect(api).toHaveBeenCalledTimes(1)
  })

  it('hides the password reveal control for a member principal', () => {
    principalKind = 'member'
    const w = mountCard(db)
    expect(w.find('[data-test="toggle-password"]').exists()).toBe(false)
    expect(w.get('[data-connection-card]').text()).toContain('password is masked')
  })

  it('requires confirmation before opening to the internet', async () => {
    caps = { standaloneContainersPublicTcp: { address: '203.0.113.10', portRange: [20000, 20999] } }
    api.mockResolvedValue({})
    const w = mountCard(db)
    await w.get('[data-internal-port="pg"] button').trigger('click')
    const hint = w.get('input[type="checkbox"]')
    expect((hint.element as HTMLInputElement).checked).toBe(false)
    await hint.setValue(true)
    expect(w.text()).toContain('203.0.113.5/32')
    expect(w.text()).toContain('/128')
    expect(w.text()).toContain('0.0.0.0/0')
    expect(w.text()).toMatch(/requires\s+explicit\s+confirmation/)
    expect(w.text()).toMatch(/no\s+OpenFlare\s+edge\s+filtering/)
    await w.get('textarea[aria-label="Allowed CIDRs"]').setValue('0.0.0.0/0')
    expect(w.text()).toContain(
      'I understand anyone on the internet can connect directly to this port'
    )
    const expose = () => w.findAll('button').find((b) => b.text() === 'Expose')!
    expect(expose().attributes('disabled')).toBeDefined()
    await w.get('.csf-check input').setValue(true)
    expect(expose().attributes('disabled')).toBeUndefined()
    await expose().trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`${base}/public-ports`, {
      method: 'POST',
      body: {
        portName: 'pg',
        showUnverifiedConnection: true,
        allowCidrs: ['0.0.0.0/0'],
        confirmOpenToInternet: true,
      },
    })
    expect(w.emitted('changed')).toHaveLength(1)
  })

  it('rejects malformed CIDRs', async () => {
    caps = { standaloneContainersPublicTcp: { address: '203.0.113.10', portRange: [20000, 20999] } }
    const w = mountCard(db)
    await w.get('[data-internal-port="pg"] button').trigger('click')
    await w.get('textarea[aria-label="Allowed CIDRs"]').setValue('10.0.0.1/40 nope')
    expect(w.text()).toContain('invalid prefix length')
    expect(w.text()).toContain('"nope" is not an IP address')
  })

  it('discards a pending reveal after switching containers', async () => {
    let finish!: (value: unknown) => void
    api.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      })
    )
    const w = mountCard(db)
    await w.get('[data-test="toggle-password"]').trigger('click')
    await w.setProps({ apiPath: base + '-other' })
    finish({ name: 'POSTGRES_PASSWORD', value: 'old-secret', connection: db.template.connection })
    await flushPromises()
    expect(w.find('[data-revealed-password]').exists()).toBe(false)
  })

  it.each([true, false])(
    'only sends an edited connection preference (toggle %s)',
    async (toggle) => {
      api.mockResolvedValue({})
      const w = mountCard({
        ...db,
        publicPorts: [
          {
            portName: 'pg',
            hostPort: 20100,
            address: '203.0.113.10',
            status: 'ACTIVE',
            allowCidrs: ['198.51.100.0/24'],
            showUnverifiedConnection: true,
          },
        ],
      })
      await w
        .get('[data-public-port="pg"]')
        .findAll('button')
        .find((b) => b.text() === 'Edit')!
        .trigger('click')
      const hint = w.get('input[type="checkbox"]')
      expect((hint.element as HTMLInputElement).checked).toBe(true)
      if (toggle) await hint.setValue(false)
      await w.get('textarea[aria-label="Allowed CIDRs"]').setValue('192.0.2.1/32')
      await w
        .findAll('button')
        .find((b) => b.text() === 'Save')!
        .trigger('click')
      await flushPromises()
      expect(api).toHaveBeenCalledWith(`${base}/public-ports/pg`, {
        method: 'PATCH',
        body: {
          allowCidrs: ['192.0.2.1/32'],
          ...(toggle ? { showUnverifiedConnection: false } : {}),
        },
      })
    }
  )

  it('copies the full public URI from the exposed port row', async () => {
    const exposedPg = {
      portName: 'pg',
      hostPort: 20100,
      address: '203.0.113.10',
      allowCidrs: ['0.0.0.0/0'],
      openToInternet: true,
      status: 'ACTIVE',
      listener: { state: 'listening', error: null },
    }
    api.mockImplementation(async (path: string) =>
      path.endsWith('/reveal')
        ? {
            name: 'POSTGRES_PASSWORD',
            value: 'pw123',
            connection: {
              internal: 'postgres://postgres:pw123@db.internal:5432/app',
              public: 'postgres://postgres:pw123@203.0.113.10:20100/app?sslmode=require',
              cli: 'psql',
            },
          }
        : {}
    )
    const w = mountCard({
      ...db,
      template: {
        ...db.template,
        connection: {
          ...db.template.connection,
          public: 'postgres://postgres:***@203.0.113.10:20100/app?sslmode=require',
        },
      },
      publicPorts: [exposedPg],
    })
    expect(w.find('[data-connection="public"]').exists()).toBe(false)
    const button = w.get('[data-public-port="pg"] [data-test="copy-public"]')
    expect(button.text()).toBe('Copy URL')
    await button.trigger('click')
    expect(copy).toHaveBeenLastCalledWith(
      'postgres://postgres:***@203.0.113.10:20100/app?sslmode=require'
    )

    await w.get('[data-test="toggle-password"]').trigger('click')
    await flushPromises()
    await w.get('[data-public-port="pg"] [data-test="copy-public"]').trigger('click')
    expect(copy).toHaveBeenLastCalledWith(
      'postgres://postgres:pw123@203.0.113.10:20100/app?sslmode=require'
    )
  })

  it('lists an exposed port and unexposes it', async () => {
    api.mockResolvedValue({})
    const w = mountCard({
      ...db,
      publicPorts: [
        {
          portName: 'pg',
          hostPort: 20100,
          address: '203.0.113.10',
          allowCidrs: ['198.51.100.0/24'],
          openToInternet: false,
          status: 'ACTIVE',
          listener: { state: 'listening', error: null },
        },
      ],
    })
    const row = w.get('[data-public-port="pg"]')
    expect(row.text()).toContain('203.0.113.10:20100')
    expect(row.text()).toContain('198.51.100.0/24')
    expect(row.text()).toContain('listening')
    await row
      .findAll('button')
      .find((b) => b.text() === 'Make internal')!
      .trigger('click')
    await w
      .findAll('button')
      .filter((b) => b.text() === 'Make internal')
      .at(-1)!
      .trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`${base}/public-ports/pg`, { method: 'DELETE' })
  })

  it('shows a listener error as visible text in the port row, not only as a hover title', () => {
    api.mockResolvedValue({})
    const w = mountCard({
      ...db,
      publicPorts: [
        {
          portName: 'pg',
          hostPort: 20100,
          address: '203.0.113.10',
          allowCidrs: ['198.51.100.0/24'],
          openToInternet: false,
          status: 'ACTIVE',
          listener: { state: 'error', error: 'address already in use on the cell host' },
        },
      ],
    })
    const row = w.get('[data-public-port="pg"]')
    const detail = row.get('[data-listener-error="pg"]')
    expect(detail.text()).toContain('address already in use on the cell host')
    // The badge itself no longer relies on hover for the explanation.
    const badge = row.get('.badge')
    expect(badge.attributes('title')).toBeUndefined()
  })

  it('disables exposing when the cell offers no public TCP', () => {
    const w = mountCard(db)
    expect(w.text()).toContain('Public TCP access is not enabled on this installation.')
    expect(w.text()).toContain('install.sh --reconfigure --standalone-public-tcp-address <address>')
    expect(w.get('[data-internal-port="pg"] button').attributes('disabled')).toBeDefined()
    principalKind = 'member'
    const notice = mountCard(db).get('[data-public-tcp-not-offered]')
    expect(notice.text()).toContain('Ask your administrator.')
    expect(notice.text()).not.toContain('install.sh')
    expect(notice.find('[data-operator-admin-details]').exists()).toBe(false)
  })
})

describe('standalone container settings', () => {
  it('shows spec validation beside the invalid field and focuses it', async () => {
    api.mockResolvedValue({ volumes: [] })
    const focused: HTMLInputElement[] = []
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus').mockImplementation(function (
      this: HTMLInputElement
    ) {
      focused.push(this)
    })
    const w = mountPage(SettingsPage)
    await flushPromises()
    const image = w.get('input[aria-label="Image reference"]')
    await image.setValue('')
    expect(image.attributes('aria-invalid')).not.toBe('true')
    await w.get('form').trigger('submit')
    await flushPromises()

    expect(image.attributes('aria-invalid')).toBe('true')
    const errorId = image.attributes('aria-describedby')
    expect(errorId).toBeTruthy()
    expect(w.find(`[id="${errorId}"]`).text()).toContain('Image is required')
    expect(focused[0]).toBe(image.element)
    expect(api.mock.calls.some(([, o]) => o?.method === 'PATCH')).toBe(false)
    focusSpy.mockRestore()
  })

  it('shows the build environment section for this app', async () => {
    api.mockResolvedValue({ volumes: [] })
    const w = mountPage(SettingsPage)
    await flushPromises()
    const section = w.get('[data-container-build-settings]')
    expect(section.attributes('data-api-path')).toBe(
      '/api/v1/cells/cell-1/teams/team-1/containers/api'
    )
    expect(section.attributes('data-team-id')).toBe('team-1')
  })

  async function openDelete() {
    api.mockResolvedValue({ volumes: [] })
    const w = mountPage(SettingsPage)
    await flushPromises()
    await w
      .findAll('button')
      .find((b) => b.text() === 'Delete')!
      .trigger('click')
    await flushPromises()
    return w
  }

  it('deletes without purging by default', async () => {
    const w = await openDelete()
    api.mockResolvedValue({})
    await w.get('input[aria-label="Confirm app name"]').setValue('api')
    await w.get('form.confirm-delete').trigger('submit')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/cells/cell-1/teams/team-1/containers/api', {
      method: 'DELETE',
    })
    expect(push).toHaveBeenCalledWith('/apps')
  })

  it('requires the container name before purging volumes', async () => {
    const w = await openDelete()
    await w.get('input[aria-label="Also purge volumes"]').setValue(true)
    const confirm = () => w.findAll('button').find((b) => b.text() === 'Delete and purge')!
    expect(confirm().attributes('disabled')).toBeDefined()
    await w.get('input[aria-label="Confirm app name"]').setValue('ap')
    expect(confirm().attributes('disabled')).toBeDefined()
    await w.get('input[aria-label="Confirm app name"]').setValue('api')
    expect(confirm().attributes('disabled')).toBeUndefined()
    api.mockResolvedValue({})
    await w.get('form.confirm-delete').trigger('submit')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(
      '/api/v1/cells/cell-1/teams/team-1/containers/api?purgeVolumes=1',
      { method: 'DELETE' }
    )
  })

  it('disables Reset while clean and confirms before discarding edits', async () => {
    api.mockResolvedValue({ volumes: [] })
    const w = mountPage(SettingsPage)
    await flushPromises()
    const reset = () => w.findAll('button').find((b) => b.text() === 'Reset')!
    expect(reset().attributes('disabled')).toBeDefined()
    const image = w.get('input[aria-label="Image reference"]')
    await image.setValue('ghcr.io/acme/api:2')
    expect(reset().attributes('disabled')).toBeUndefined()
    await reset().trigger('click')
    await flushPromises()
    // Nothing discarded yet: the dialog asks first.
    expect(w.text()).toContain('Discard unsaved changes?')
    expect((w.get('input[aria-label="Image reference"]').element as HTMLInputElement).value).toBe(
      'ghcr.io/acme/api:2'
    )
    await w
      .findAll('button')
      .find((b) => b.text() === 'Reset settings')!
      .trigger('click')
    await flushPromises()
    expect((w.get('input[aria-label="Image reference"]').element as HTMLInputElement).value).toBe(
      'ghcr.io/acme/api:1'
    )
    expect(reset().attributes('disabled')).toBeDefined()
  })

  it('saves the spec as a PATCH', async () => {
    api.mockResolvedValue({ volumes: [] })
    const w = mountPage(SettingsPage)
    await flushPromises()
    await w.get('input[aria-label="Image reference"]').setValue('ghcr.io/acme/api:2')
    await w.get('form').trigger('submit')
    await flushPromises()
    const patch = api.mock.calls.find(([, o]) => o?.method === 'PATCH')!
    expect(patch[1].body).toMatchObject({ image: 'ghcr.io/acme/api:2', replicas: 1 })
    expect(refresh).toHaveBeenCalled()
  })
})
