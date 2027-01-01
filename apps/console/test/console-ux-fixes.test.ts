import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import TeamMembers from '~/components/TeamMembers.vue'
import WorkerApiTokens from '~/components/WorkerApiTokens.vue'
import CodeEditor from '~/components/ui/CodeEditor.vue'
import KeyValueRow from '~/components/ui/KeyValueRow.vue'
import MenuItem from '~/components/ui/MenuItem.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import { ConsoleApiError } from '~/composables/useConsoleApi'
import { passkeySetupLine } from '~/utils/passkeys'

/* Nuxt auto-imports used bare by these components, wired to the real Vue
 * implementations; the plane edge (`consoleApi`) is mocked per test. */
vi.stubGlobal('ref', ref)
vi.stubGlobal('computed', computed)
vi.stubGlobal('watch', watch)
vi.stubGlobal('onMounted', onMounted)
vi.stubGlobal('onBeforeUnmount', onBeforeUnmount)
vi.stubGlobal('ConsoleApiError', ConsoleApiError)
vi.stubGlobal('useCopy', () => ({ copy: vi.fn() }))

const api = vi.fn()
vi.stubGlobal('consoleApi', api)

vi.mock('@simplewebauthn/browser', () => ({ startRegistration: vi.fn() }))
vi.mock('~/utils/passkeys', () => ({
  PasskeyRequestError: class PasskeyRequestError extends Error {},
  passkeyErrorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  passkeyProof: vi.fn(),
  passkeySetupLine: vi.fn(() => null),
  passkeySupport: vi.fn(() => ({ ok: true })),
}))

const principal = ref<{ kind: string; login: string } | null>({ kind: 'admin', login: 'admin' })
vi.stubGlobal('useConsoleAuth', () => ({
  principal,
  legacyBasicAuth: ref(false),
  enrollmentRequired: ref(false),
  refresh: async () => {},
}))
vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))

const SecurityTwoFactor = (await import('~/components/SecurityTwoFactor.vue')).default

enableAutoUnmount(afterEach)

const src = (path: string) => readFileSync(join(process.cwd(), path), 'utf8')
const read = {
  quickActions: src('app/components/BrowserRunQuickActions.vue'),
  containerClass: src('app/components/WorkerContainerClass.vue'),
  logsExplorer: src('app/components/observability/LogsExplorer.vue'),
  browserRunPage: src('app/pages/browser-run.vue'),
  kvDetailPage: src('app/pages/kv/[namespace].vue'),
  queueDetailPage: src('app/pages/queues/[name].vue'),
  r2ObjectsPage: src('app/pages/r2/[bucket]/objects/[[...path]].vue'),
  tailPage: src('app/pages/observability/tail.vue'),
  usersPage: src('app/pages/users.vue'),
  doClassPage: src('app/pages/durable-objects/[class].vue'),
  doCss: src('app/assets/css/pages/durable-objects.css'),
  cronPage: src('app/pages/workers/[name]/cron.vue'),
  formControlsCss: src('app/assets/css/form-controls.css'),
}

async function setDetailsOpen(wrapper: ReturnType<typeof mount>, open: boolean) {
  const details = wrapper.get('details')
  ;(details.element as HTMLDetailsElement).open = open
  await details.trigger('toggle')
  await flushPromises()
}

beforeEach(() => {
  api.mockReset()
})
afterEach(() => {
  document.body.innerHTML = ''
})

describe('responsive layouts stack on narrow viewports', () => {
  it('stacks the Browser Run quick-action form below 640px', () => {
    expect(read.quickActions).toContain('class="bra-form"')
    expect(read.quickActions).toMatch(
      /@media \(max-width: 640px\) \{\s*\.bra-form \{\s*grid-template-columns: 1fr;/
    )
    /* The stacked bound must cover the fixed tracks plus the Run button,
     * otherwise the form overflows just above the breakpoint. */
    expect(read.quickActions).toMatch(/grid-template-columns: 170px minmax\(220px, 1fr\) auto;/)
  })

  it('collapses container metrics and wraps its tables in a scroll container', () => {
    expect(read.containerClass).toContain('class="ctr-metrics"')
    expect(read.containerClass).toMatch(
      /@media \(max-width: 720px\) \{\s*\.ctr-metrics \{\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/
    )
    expect(read.containerClass).toMatch(
      /@media \(max-width: 420px\) \{\s*\.ctr-metrics \{\s*grid-template-columns: minmax\(0, 1fr\);/
    )
    const wraps = read.containerClass.match(/class="ctr-table-wrap"/g) ?? []
    expect(wraps.length).toBe(2)
    expect(read.containerClass).toMatch(/\.ctr-table-wrap \{\s*overflow-x: auto;/)
  })

  it('stacks the logs explorer aside below the table below 900px', () => {
    expect(read.logsExplorer).toContain('class="logs-layout"')
    expect(read.logsExplorer).toMatch(/\.logs-layout \{\s*display: grid;/)
    expect(read.logsExplorer).toMatch(
      /@media \(max-width: 900px\) \{\s*\.logs-layout \{\s*grid-template-columns: minmax\(0, 1fr\);/
    )
    // The invocation path ellipsizes within the drawer instead of forcing a
    // fixed 380px track, and form rows stack on narrow viewports.
    expect(read.logsExplorer).toMatch(
      /\.inv-path \{\s*overflow: hidden;\s*text-overflow: ellipsis;\s*white-space: nowrap;\s*max-width: 100%;\s*min-width: 0;/
    )
    expect(read.logsExplorer).toMatch(
      /@media \(max-width: 520px\) \{\s*\.rb-row \{\s*grid-template-columns: minmax\(0, 1fr\);/
    )
  })

  it('keeps the localized resource detail actions wrapped or scrollable on narrow screens', () => {
    expect(read.kvDetailPage).toContain('flex-wrap: wrap')
    expect(read.kvDetailPage).toMatch(
      /\.kv-key-cell \{\s*max-width: 420px;\s*overflow-wrap: anywhere;/
    )
    expect(read.r2ObjectsPage).toContain('class="r2o-scroll"')
    expect(read.r2ObjectsPage).toMatch(/\.r2o-scroll \{\s*overflow-x: auto;/)
    // Page header actions live in UiPageHeader, whose .pg-head-acts wraps.
    expect(read.formControlsCss).toMatch(/\.pg-head-acts \{[^}]*flex-wrap: wrap;/)
    expect(read.r2ObjectsPage).toContain('<template #actions>')
    expect(read.queueDetailPage).toMatch(
      /\.q-metrics \{\s*display: grid;\s*grid-template-columns: repeat\(auto-fit, minmax\(160px, 1fr\)\);/
    )
    expect(read.queueDetailPage).toContain('<template #actions>')
    expect(read.tailPage).toContain('flex-wrap:wrap')
    expect(read.tailPage).toContain('max-height:680px;overflow:auto')
  })

  it('stacks the browser-run page grids and widens the search field on narrow screens', () => {
    expect(read.browserRunPage).toContain('class="br-metrics"')
    expect(read.browserRunPage).toContain('class="br-attach"')
    expect(read.browserRunPage).toContain('class="br-bottom"')
    expect(read.browserRunPage).toContain('class="inp br-search"')
    /* Above the stacking breakpoint the attach tracks must be able to shrink
     * below their old 220px/180px minimums instead of overflowing. */
    expect(read.browserRunPage).toMatch(
      /\.br-attach \{\s*display: grid;\s*grid-template-columns: minmax\(0, 1\.4fr\) minmax\(0, 0\.8fr\) auto;/
    )
    expect(read.browserRunPage).toMatch(
      /@media \(max-width: 720px\) \{[\s\S]*?\.br-metrics \{\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/
    )
    expect(read.browserRunPage).toMatch(
      /@media \(max-width: 720px\) \{[\s\S]*?\.br-attach \{\s*grid-template-columns: minmax\(0, 1fr\);/
    )
    expect(read.browserRunPage).toMatch(
      /@media \(max-width: 720px\) \{[\s\S]*?\.br-bottom \{\s*grid-template-columns: minmax\(0, 1fr\);/
    )
    expect(read.browserRunPage).toMatch(
      /@media \(max-width: 720px\) \{[\s\S]*?\.br-search \{\s*width: 100%;/
    )
  })

  it('keeps both Users tables scrolling inside their own region on narrow screens', () => {
    /* Both the accounts and the open-invites tables share the tbl-wrap class;
     * the wrapper (not the document) must absorb the horizontal overflow. */
    const wraps = read.usersPage.match(/class="tbl-wrap"/g) ?? []
    expect(wraps.length).toBe(2)
    expect(read.usersPage).toMatch(/\.tbl-wrap \{\s*overflow-x: auto;/)
    /* The sections are flex items of .pnl, so they must be allowed to shrink
     * below the tables' min-content for the wrappers to contain them. */
    expect(read.usersPage).toMatch(/\.users-section \{[\s\S]*?min-width: 0;/)
  })

  it('lets the Durable Object unique key wrap while keeping its full value copyable', () => {
    /* The scoped override beats .do-id's shared nowrap only inside the
     * facts list, where the full key is printed. */
    expect(read.doCss).toMatch(
      /:where\(\.pg-durable-objects\) \.do-facts \.do-id \{\s*white-space: normal;\s*overflow-wrap: anywhere;/
    )
    /* The full value stays available as text, as a title, and via the copy
     * button whose accessible name carries the whole key. */
    expect(read.doClassPage).toContain(':title="meta.uniqueKey"')
    expect(read.doClassPage).toContain("t('doClass.copyUniqueKey', { id: meta.uniqueKey })")
    expect(read.doClassPage).toContain('@click="copy(meta.uniqueKey)"')
  })

  it('hides the edge-security host filter while editing an IP list', () => {
    // The toolbar with the host filter is hidden while any form is open.
    const edge = src('app/components/EdgeSecurity.vue')
    expect(edge).toContain('<header v-if="!editing" class="pnl-h">')
    expect(edge).toContain('const editing = computed(() => !!edit.value || !!list.value)')
  })

  it('wraps the Cron ad hoc hint and scrolls the schedule table locally', () => {
    expect(read.cronPage).toContain('class="sm dim cron-adhoc-hint"')
    /* The adhoc run-status and load-error lines carry the same .sm no-wrap
     * trap; long server messages there must wrap too. */
    expect(read.cronPage).toContain('class="sm inline-row cron-status-text"')
    expect(read.cronPage).toContain('class="sm cron-status-text"')
    expect(read.cronPage).toMatch(
      /\.cron-adhoc-hint,\s*\.cron-adhoc-confirm,\s*\.cron-status-text \{\s*white-space: normal;\s*overflow-wrap: anywhere;/
    )
    expect(read.cronPage).toContain('class="cron-table-wrap"')
    expect(read.cronPage).toMatch(/\.cron-table-wrap \{\s*overflow-x: auto;/)
    /* The sr-only actions label must be anchored in its cell, or its
     * absolutely positioned box escapes the scroll region and re-expands
     * the document width to the header's offset inside the wide table. */
    expect(read.cronPage).toMatch(/\.cron-table-wrap th \{\s*position: relative;/)
    expect(read.cronPage).toContain('class="sr-only"')
  })
})

describe('UiKeyValueRow long values', () => {
  it('forwards valueTitle as the title and applies the wrap class', () => {
    const long = 'a-very-long-monospaced-value-that-would-otherwise-be-ellipsized'
    const wrapper = mount(KeyValueRow, {
      props: { label: 'Database ID', valueTitle: long, valueWrap: true },
      slots: { default: long },
    })
    const value = wrapper.get('.v')
    expect(value.attributes('title')).toBe(long)
    expect(value.classes()).toContain('kvr-wrap')
    expect(value.text()).toBe(long)
  })

  it('renders no title and no wrap class by default', () => {
    const wrapper = mount(KeyValueRow, {
      props: { label: 'Name' },
      slots: { default: 'short' },
    })
    const value = wrapper.get('.v')
    expect(value.attributes('title')).toBeUndefined()
    expect(value.classes()).not.toContain('kvr-wrap')
  })
})

describe('UiMenuItem without a route', () => {
  it('renders a button with role menuitem instead of an href="#" anchor', async () => {
    let clicks = 0
    const wrapper = mount(MenuItem, {
      slots: { default: 'Refresh' },
      attrs: { onClick: () => clicks++ },
    })
    const el = wrapper.element
    expect(el.tagName).toBe('BUTTON')
    expect(wrapper.attributes()).toMatchObject({ type: 'button', role: 'menuitem' })
    expect(wrapper.attributes('href')).toBeUndefined()
    await wrapper.trigger('click')
    expect(clicks).toBe(1)
  })

  it('still renders a link when a route is given', () => {
    const wrapper = mount(MenuItem, {
      props: { to: '/workers' },
      slots: { default: 'Workers' },
    })
    expect(wrapper.element.tagName).toBe('A')
    expect(wrapper.attributes('href')).toBe('/workers')
  })
})

describe('one-time secrets survive collapsing their panel', () => {
  it('TeamMembers loads its lazy data when rendered already open', async () => {
    api.mockImplementation(async (path: string) => {
      if (path === '/api/v1/teams') return { teams: [{ teamId: 'team-1' }] }
      if (path === '/api/v1/members') return { members: [] }
      throw new Error('unexpected ' + path)
    })
    const wrapper = mount(TeamMembers, {
      attrs: { open: '' },
      global: { components: { UiButton, UiBadge, UiIcon } },
    })
    expect(wrapper.findAll('[data-stub="UiSkeleton"]')).toHaveLength(1)
    await flushPromises()

    expect(wrapper.find('[data-stub="UiSkeleton"]').exists()).toBe(false)
    expect((wrapper.get('details').element as HTMLDetailsElement).open).toBe(true)
    expect(api.mock.calls.map(([path]) => path)).toEqual(['/api/v1/teams', '/api/v1/members'])
    expect(wrapper.text()).toContain('team-1')
  })

  it('TeamMembers keeps a newly issued credential until Done is clicked', async () => {
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === '/api/v1/teams') return { teams: [{ teamId: 'team-1' }] }
      if (path === '/api/v1/members' && !options?.method) return { members: [] }
      if (path === '/api/v1/members' && options?.method === 'POST')
        return { credential: 'member-secret-1' }
      if (path === '/api/v1/members') return { members: [] }
      throw new Error('unexpected ' + path)
    })
    const wrapper = mount(TeamMembers, {
      attachTo: document.body,
      global: { components: { UiButton, UiBadge, UiIcon } },
    })
    await setDetailsOpen(wrapper, true)

    await wrapper.get('input[placeholder="e.g. alice"]').setValue('alice')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    const secretInput = () =>
      wrapper
        .findAll('input')
        .find((i) => (i.element as HTMLInputElement).value === 'member-secret-1')
    expect(secretInput()).toBeTruthy()

    /* Collapsing (and reopening) the panel must not destroy the only copy. */
    await setDetailsOpen(wrapper, false)
    await setDetailsOpen(wrapper, true)
    expect(secretInput()).toBeTruthy()

    const done = wrapper.findAll('button').find((b) => b.text().trim() === 'Done')
    expect(done).toBeTruthy()
    await done!.trigger('click')
    expect(secretInput()).toBeFalsy()
  })

  it('TeamMembers drops a deleted team but keeps an unread credential', async () => {
    let teams = [{ teamId: 'team-1' }, { teamId: 'team-2' }]
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === '/api/v1/teams') return { teams }
      if (options?.method === 'POST') return { credential: 'member-secret-1' }
      return { members: [] }
    })
    const wrapper = mount(TeamMembers, {
      attrs: { open: '' },
      attachTo: document.body,
      global: { components: { UiButton, UiBadge, UiIcon } },
    })
    await flushPromises()
    await wrapper.get('input[placeholder="e.g. alice"]').setValue('alice')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    teams = [{ teamId: 'team-2' }]
    await wrapper.setProps({ deletedTeam: 'team-1' })
    await flushPromises()
    expect(wrapper.text()).not.toContain('team-1')
    expect(wrapper.text()).toContain('team-2')
    expect(
      wrapper
        .findAll('input')
        .some((i) => (i.element as HTMLInputElement).value === 'member-secret-1')
    ).toBe(true)
  })

  it('TeamMembers confirms remove, rotate and revoke in alert dialogs before mutating', async () => {
    let grants: Record<string, string> = { 'team-1': 'deployer' }
    let revokedAt: string | null = null
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === '/api/v1/teams') return { teams: [{ teamId: 'team-1' }] }
      if (path === '/api/v1/members' && !options?.method)
        return { members: [{ login: 'alice', grants, revokedAt }] }
      if (path === '/api/v1/members/alice/rotate' && options?.method === 'POST')
        return { credential: 'member-secret-2' }
      if (path === '/api/v1/teams/team-1/members/alice' && options?.method === 'DELETE') {
        grants = {}
        return {}
      }
      if (path === '/api/v1/members/alice' && options?.method === 'DELETE') {
        revokedAt = '2026-01-02T00:00:00Z'
        return {}
      }
      throw new Error('unexpected ' + path + ' ' + (options?.method ?? 'GET'))
    })
    const wrapper = mount(TeamMembers, {
      attachTo: document.body,
      global: {
        components: { UiButton, UiBadge, UiIcon },
        stubs: { teleport: true },
      },
    })
    await setDetailsOpen(wrapper, true)
    await wrapper.get('.tm-who').trigger('click')
    await flushPromises()
    const alertDialog = () => wrapper.get('[role="alertdialog"]')
    const dialogButton = (text: string) =>
      alertDialog()
        .findAll('button')
        .find((candidate) => candidate.text() === text)!
    const calls = (method: string, suffix: string) =>
      api.mock.calls.filter(
        ([path, options]) =>
          String(path).endsWith(suffix) &&
          (options as { method?: string } | undefined)?.method === method
      ).length
    const accountDeletes = () =>
      api.mock.calls.filter(
        ([path, options]) =>
          path === '/api/v1/members/alice' &&
          (options as { method?: string } | undefined)?.method === 'DELETE'
      ).length
    const trigger = (text: string) =>
      wrapper.findAll('button').find((candidate) => candidate.text().trim() === text)!

    await trigger('Remove from team').trigger('click')
    await flushPromises()
    expect(alertDialog().text()).toContain('Remove alice from team-1?')
    expect(alertDialog().text()).toContain('immediately loses access to this team')
    expect(calls('DELETE', '/teams/team-1/members/alice')).toBe(0)
    await dialogButton('Cancel').trigger('click')
    await flushPromises()
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
    expect(calls('DELETE', '/teams/team-1/members/alice')).toBe(0)

    await trigger('Remove from team').trigger('click')
    await flushPromises()
    await dialogButton('Remove from team').trigger('click')
    await flushPromises()
    expect(calls('DELETE', '/teams/team-1/members/alice')).toBe(1)

    await trigger('Rotate credential').trigger('click')
    await flushPromises()
    expect(alertDialog().text()).toContain('Replace the login credential for alice?')
    expect(alertDialog().text()).toContain('current credential stops working immediately')
    expect(calls('POST', '/members/alice/rotate')).toBe(0)
    await dialogButton('Cancel').trigger('click')
    await flushPromises()

    await trigger('Rotate credential').trigger('click')
    await flushPromises()
    await dialogButton('Replace credential').trigger('click')
    await flushPromises()
    expect(calls('POST', '/members/alice/rotate')).toBe(1)
    expect(
      wrapper
        .findAll('input')
        .some((input) => (input.element as HTMLInputElement).value === 'member-secret-2')
    ).toBe(true)
    await trigger('Done').trigger('click')

    await trigger('Revoke all access').trigger('click')
    await flushPromises()
    expect(alertDialog().text()).toContain('Revoke all access for alice?')
    expect(alertDialog().text()).toContain(
      'credential and existing sessions stop working immediately'
    )
    expect(accountDeletes()).toBe(0)
    await dialogButton('Revoke all access').trigger('click')
    await flushPromises()
    expect(accountDeletes()).toBe(1)
  })

  it('WorkerApiTokens keeps a newly issued token until Done is clicked', async () => {
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (!options?.method)
        return {
          tokens: [
            {
              id: 'tok-old',
              label: 'old token',
              scopes: ['logs:read'],
              createdAt: '2026-01-01T00:00:00Z',
              expiresAt: '2999-01-31T00:00:00Z',
              revokedAt: null,
            },
          ],
        }
      if (options.method === 'POST')
        return {
          token: 'token-secret-1',
          record: {
            id: 'tok-1',
            label: 'ci',
            scopes: ['logs:read'],
            createdAt: '2026-01-01T00:00:00Z',
            expiresAt: '2999-01-31T00:00:00Z',
            revokedAt: null,
          },
        }
      if (options.method === 'DELETE' && path.endsWith('/tok-old'))
        return {
          record: {
            id: 'tok-old',
            label: 'old token',
            scopes: ['logs:read'],
            createdAt: '2026-01-01T00:00:00Z',
            expiresAt: '2999-01-31T00:00:00Z',
            revokedAt: '2026-01-02T00:00:00Z',
          },
        }
      throw new Error('unexpected ' + path)
    })
    const wrapper = mount(WorkerApiTokens, {
      props: { cell: 'cell-1', team: 'team-1', worker: 'app-1' },
      attachTo: document.body,
      global: { components: { UiButton, UiBadge, UiIcon } },
    })
    await setDetailsOpen(wrapper, true)

    await wrapper.get('input[maxlength="80"]').setValue('ci')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    const secretInput = () =>
      wrapper
        .findAll('input')
        .find((i) => (i.element as HTMLInputElement).value === 'token-secret-1')
    expect(secretInput()).toBeTruthy()

    const oldRow = wrapper.findAll('tbody tr').find((row) => row.text().includes('old token'))
    expect(oldRow).toBeTruthy()
    await oldRow!
      .findAll('button')
      .find((button) => button.text().trim() === 'Revoke')!
      .trigger('click')
    const confirmRevoke = wrapper
      .findAll('button')
      .find((button) => button.text().trim() === 'Confirm revoke')
    expect(confirmRevoke).toBeTruthy()
    await confirmRevoke!.trigger('click')
    await flushPromises()
    expect(secretInput()).toBeTruthy()

    await setDetailsOpen(wrapper, false)
    await setDetailsOpen(wrapper, true)
    expect(secretInput()).toBeTruthy()

    const done = wrapper.findAll('button').find((b) => b.text().trim() === 'Done')
    expect(done).toBeTruthy()
    await done!.trigger('click')
    expect(secretInput()).toBeFalsy()
  })
})

describe('SecurityTwoFactor gated form focus', () => {
  it('moves focus into the proof form when it is opened from the header', async () => {
    api.mockResolvedValue({
      totp: { enrolled: true, confirmedAt: '2026-01-01T00:00:00Z', pendingExpiresAt: null },
      passkeys: { items: [], max: 20 },
      recoveryCodes: { remaining: 8 },
    })
    const wrapper = mount(SecurityTwoFactor, {
      attachTo: document.body,
      global: { components: { UiButton, UiBadge, UiIcon } },
    })
    await flushPromises()
    await nextTick()

    await wrapper.get('[data-test="mfa-regenerate"]').trigger('click')
    await flushPromises()
    await nextTick()

    expect(wrapper.find('[data-test="mfa-gated"]').exists()).toBe(true)
    const code = wrapper.get('input[name="mfa-gated-code"]').element
    expect(document.activeElement).toBe(code)
  })
})

describe('SecurityTwoFactor passkey setup', () => {
  const mfaStatus = {
    totp: { enrolled: false, confirmedAt: null, pendingExpiresAt: null },
    passkeys: { available: false, unavailableReason: 'not_configured', max: 20, items: [] },
    recoveryCodes: { remaining: 0 },
  }

  it('shows members a plain message and lets admins expand the origin line', async () => {
    vi.mocked(passkeySetupLine).mockReturnValue('CONSOLE_PUBLIC_ORIGIN=https://console.example.com')
    try {
      api.mockResolvedValue(mfaStatus)
      principal.value = { kind: 'member', login: 'alice' }
      const member = mount(SecurityTwoFactor, {
        global: { components: { UiButton, UiBadge, UiIcon } },
      })
      await flushPromises()
      await nextTick()
      const memberNotice = member.get('[data-test="passkey-unavailable"]')
      expect(memberNotice.text()).toContain(
        'Passkeys are not enabled on this installation. Ask your administrator.'
      )
      expect(memberNotice.get('[data-operator-docs-link]').attributes('href')).toBe(
        'https://docs.openflare.app/guides/console-setup/#passkeys'
      )
      expect(memberNotice.find('[data-test="passkey-setup-line"]').exists()).toBe(false)
      expect(memberNotice.text()).not.toContain('CONSOLE_PUBLIC_ORIGIN')
      member.unmount()

      principal.value = { kind: 'admin', login: 'admin' }
      const admin = mount(SecurityTwoFactor, {
        global: { components: { UiButton, UiBadge, UiIcon } },
      })
      await flushPromises()
      await nextTick()
      const adminNotice = admin.get('[data-test="passkey-unavailable"]')
      expect(adminNotice.get('[data-operator-admin-details]').text()).toContain(
        'CONSOLE_PUBLIC_ORIGIN=https://console.example.com'
      )
      expect(adminNotice.get('[data-test="passkey-setup-line"]').text()).toBe(
        'CONSOLE_PUBLIC_ORIGIN=https://console.example.com'
      )
    } finally {
      vi.mocked(passkeySetupLine).mockReturnValue(null)
      principal.value = { kind: 'admin', login: 'admin' }
    }
  })
})

describe('UiCodeEditor readonly prop', () => {
  it('applies readonly changes after mount without remounting', async () => {
    const wrapper = mount(CodeEditor, {
      props: { modelValue: 'export default {}', readonly: false },
      attachTo: document.body,
    })
    await nextTick()
    const content = () => wrapper.get('.cm-content').element
    expect(content().getAttribute('contenteditable')).toBe('true')

    await wrapper.setProps({ readonly: true })
    await nextTick()
    expect(content().getAttribute('contenteditable')).toBe('false')

    await wrapper.setProps({ readonly: false })
    await nextTick()
    expect(content().getAttribute('contenteditable')).toBe('true')
  })
})
