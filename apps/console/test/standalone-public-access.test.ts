import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import StandalonePublicAccess from '~/components/StandalonePublicAccess.vue'
import I18nText from '~/components/I18nText.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import { useAction } from '~/composables/useAction'
import { useI18n } from '~/composables/useI18n'

enableAutoUnmount(afterEach)

const api = vi.fn()
const copy = vi.fn()
let caps: Record<string, unknown> = {}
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
  useI18n().setLocale('en')
  api.mockReset()
  copy.mockReset()
  caps = {}
  principalKind = 'admin'
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    reactive,
    onMounted,
    useAction,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useCellCapabilities: () => ({
      caps: computed(() => caps),
      has: () => true,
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
    consoleApi: api,
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => {
  useI18n().setLocale('en')
  vi.unstubAllGlobals()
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
