import { flushPromises, mount } from '@vue/test-utils'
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
import AppUploadPanel from '~/components/AppUploadPanel.vue'
import UiSegment from '~/components/ui/Segment.vue'
import UiSegmented from '~/components/ui/Segmented.vue'
import ContainerSpecForm from '~/components/ContainerSpecForm.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import { useAction } from '~/composables/useAction'

const api = vi.fn()
const push = vi.fn()
const refresh = vi.fn()
const copy = vi.fn()
let hasStandalone = true
let caps: Record<string, unknown> = {}
let templateCatalog: unknown = null
let buildSettings: unknown = { enabled: true, maxUploadBytes: 104_857_600, uploadTtlMs: 86_400_000 }
// `/apps/new` opens the image form only once a source is chosen.
let routeQuery: Record<string, string> = {}
let principalKind: 'admin' | 'member' | null = 'admin'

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
  api.mockReset()
  push.mockReset()
  refresh.mockReset()
  copy.mockReset()
  hasStandalone = true
  caps = {}
  templateCatalog = null
  buildSettings = { enabled: true, maxUploadBytes: 104_857_600, uploadTtlMs: 86_400_000 }
  routeQuery = { team: 'team-1', source: 'image' }
  principalKind = 'admin'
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
      activeTeam: ref('team-1'),
      teams: ref([{ teamId: 'team-1', name: 'Team 1' }]),
      refresh: vi.fn(),
    }),
    useLazyAsyncData: (key: () => string) => ({
      data: ref(
        key().startsWith('container-templates')
          ? templateCatalog
          : key().startsWith('image-build-settings')
            ? buildSettings
            : []
      ),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(),
    }),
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
afterEach(() => vi.unstubAllGlobals())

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

  it('shows the upload card with the selected cell, team and CLI fallback', async () => {
    routeQuery = { team: 'team-1' }
    const w = mountPage(NewContainerPage)
    await flushPromises()
    const card = w.get('[data-upload-card]')
    expect(card.attributes('data-builds')).toBe('enabled')
    expect(card.text()).toContain('Upload a project')
    expect(card.get('[data-upload-command]').text()).toBe(
      'of apps deploy --cell cell-1 --team team-1 .'
    )
    expect(card.text()).toContain('team-1')
    expect(card.find('[data-upload-drop]').exists()).toBe(true)
  })

  it('shows the disabled build state when the plane has image builds off', async () => {
    buildSettings = { enabled: false, maxUploadBytes: 104_857_600, uploadTtlMs: 86_400_000 }
    routeQuery = { team: 'team-1' }
    const w = mountPage(NewContainerPage)
    await flushPromises()
    const card = w.get('[data-upload-card]')
    expect(card.attributes('data-builds')).toBe('disabled')
    expect(card.get('[data-upload-disabled]').text()).toContain('OF_IMAGE_BUILDS_DISABLED')
    expect(card.get('[data-upload-command]').text()).toContain('of apps deploy')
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
    expect(w.get('[data-git-build-disabled]').text()).toContain('OF_IMAGE_BUILDS_DISABLED')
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
    const w = mountPage(NewContainerPage)
    await flushPromises()
    await w.get('form').trigger('submit')
    await flushPromises()
    const alert = w.get('ul[role="alert"]').text()
    expect(alert).toContain('Name must be a lowercase DNS label')
    expect(alert).toContain('Image is required.')
    expect(api).not.toHaveBeenCalledWith(expect.stringContaining('/containers'), expect.anything())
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
    await w.get('input[aria-label="Template app name"]').setValue('db')
    await w.get('select[aria-label="Version"]').setValue('19')
    expect(w.get('[data-version-note]').text()).toBe('New major.')
    await w.get('input[aria-label="Database"]').setValue('shop')
    await w.get('input[aria-label="Volume size"]').setValue(20)
    await w.get('form').trigger('submit')
    await flushPromises()

    const post = api.mock.calls.find(([, o]) => o?.method === 'POST')!
    expect(post[1].body).toEqual({
      name: 'db',
      template: { id: 'postgres', major: '19' },
      templateInput: { database: 'shop', volumeGb: 20 },
    })
    expect(push).not.toHaveBeenCalled()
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

describe('public TCP access card', () => {
  const base = '/api/v1/cells/cell-1/teams/team-1/containers/db'
  const db = {
    ...container,
    name: 'db',
    ports: [{ name: 'pg', containerPort: 5432, protocol: 'tcp' }],
    template: {
      id: 'postgres',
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
      global: { components: { UiBadge, UiBanner, UiButton, UiIcon }, stubs: { teleport: true } },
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
        public: 'postgres://postgres:pw123@203.0.113.10:20100/app?sslmode=prefer',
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
      body: { portName: 'pg', allowCidrs: ['0.0.0.0/0'], confirmOpenToInternet: true },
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

  it('disables exposing when the cell offers no public TCP', () => {
    const w = mountCard(db)
    expect(w.text()).toContain('does not offer public TCP')
    expect(w.text()).toContain('install.sh --reconfigure --standalone-public-tcp-address <address>')
    expect(w.get('[data-internal-port="pg"] button').attributes('disabled')).toBeDefined()
  })
})

describe('standalone container settings', () => {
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
    await w
      .findAll('button')
      .find((b) => b.text() === 'Delete app')!
      .trigger('click')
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
    await confirm().trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(
      '/api/v1/cells/cell-1/teams/team-1/containers/api?purgeVolumes=1',
      { method: 'DELETE' }
    )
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
