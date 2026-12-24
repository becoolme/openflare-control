import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AppGitPreviews from '~/components/AppGitPreviews.vue'
import GitBuildVariables from '~/components/GitBuildVariables.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import { ConsoleApiError } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { zhCN } from '~/locales/zh-CN'

const api = vi.hoisted(() => vi.fn())
const copy = vi.hoisted(() => vi.fn())

vi.mock('~/composables/useConsoleApi', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    consoleApi: (...args: unknown[]) => api(...args),
  }
})
vi.mock('~/composables/useCopy', () => ({ useCopy: () => ({ copy }) }))

const team = 'team'
const apiPath = '/api/v1/cells/local/teams/team/containers/shop'
const base = apiPath + '/git-deploy'
const sha = 'a'.repeat(40)
const global = {
  components: { UiButton, UiBadge, GitBuildVariables },
  stubs: { UiIcon: true, teleport: true },
}

const settings = {
  enabled: true,
  ttlSeconds: 2 * 86400,
  idleStopAfterSeconds: 86400,
  approvalLabel: 'safe-to-preview',
  accessMode: 'TOKEN' as const,
  instancePreset: 'lite' as const,
  portName: 'http',
  volumeMode: 'NONE' as const,
  ephemeralVolumeSizeGb: 1,
  environment: [{ name: 'PREVIEW_KEY', secret: true }],
  previewDomain: 'preview.test',
}

const preview = (prNumber: number, status: string, extra: Record<string, unknown> = {}) => ({
  previewId: `pv${prNumber}`,
  bindingId: 'gb1',
  targetType: 'app',
  baseWorkerId: null,
  baseContainerId: 'ctr1',
  baseContainerName: 'shop',
  previewContainerId: status === 'ACTIVE' ? `ctrp${prNumber}` : null,
  previewContainerName: status === 'ACTIVE' ? `pr-${prNumber}--shop` : null,
  portName: 'http',
  teamId: team,
  cellId: 'local',
  provider: 'github',
  prNumber,
  isFork: false,
  headBranch: `feature-${prNumber}`,
  headSha: sha,
  approvedSha: null,
  workerName: null,
  hostname: `pr-${prNumber}--shop.preview.test`,
  url: `https://pr-${prNumber}--shop.preview.test/`,
  accessMode: 'TOKEN',
  status,
  statusReason: null,
  lastDeploymentId: null,
  expiresAt: '2999-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  closedAt: null,
  ...extra,
})

function respond(previews: unknown[], settingsOverride: Record<string, unknown> = {}) {
  const current = { ...settings, ...settingsOverride }
  api.mockImplementation(async (path: string, options: { method?: string } = {}) => {
    if (path === base + '/preview-settings')
      return options.method === 'PUT' ? { settings: current, tornDown: 0 } : { settings: current }
    if (path.startsWith(base + '/previews?')) return { previews }
    if (path === '/api/v1/teams/team')
      return {
        team: {
          teamId: team,
          name: 'Team',
          quotas: { previewsMax: 10, appPreviewsMax: 3 },
        },
      }
    if (path.endsWith('/approve')) return { preview: preview(9, 'ACTIVE', { isFork: true }) }
    if (path.endsWith('/link'))
      return { preview: preview(7, 'ACTIVE'), accessUrl: 'https://pr-7--shop.preview.test/?t=x' }
    if (options.method === 'DELETE') return { preview: preview(7, 'DELETED') }
    throw new Error('unexpected ' + path)
  })
}

async function open() {
  const panel = mount(AppGitPreviews, {
    props: { apiPath, teamId: team, name: 'shop' },
    global,
  })
  const details = panel.get('details')
  ;(details.element as HTMLDetailsElement).open = true
  await details.trigger('toggle')
  await flushPromises()
  return panel
}

beforeEach(() => {
  api.mockReset()
  copy.mockReset()
})
afterEach(() => {
  vi.clearAllMocks()
  useI18n().setLocale('en')
})

describe('app pull request previews panel', () => {
  it('shows TTL with its bounds and saves opt-in, TTL and preview variables as a partial update', async () => {
    respond([])
    const panel = await open()

    expect(panel.get('[data-ttl-display]').text()).toContain('TTL 2 days')
    expect(panel.get('[data-ttl-display]').text()).toContain('1 hour to 90 days')
    const ttl = panel.get('input[name="ttl"]')
    expect((ttl.element as HTMLInputElement).value).toBe('2')
    expect(ttl.attributes('min')).toBe('1')
    expect(ttl.attributes('max')).toBe('90')

    await panel.get('select[name="ttlUnit"]').setValue('hours')
    expect(panel.get('input[name="ttl"]').attributes('max')).toBe('2160')
    expect((panel.get('input[name="ttl"]').element as HTMLInputElement).value).toBe('48')
    await panel.get('input[name="ttl"]').setValue(36)
    await panel.get('form').trigger('submit')
    await flushPromises()
    // Shortening the lifetime (48h -> 36h) warns and confirms before saving.
    expect(panel.text()).toContain('shortens the preview lifetime')
    expect(panel.findAll('button').some((b) => b.text() === 'Confirm save')).toBe(true)
    await panel.get('form').trigger('submit')
    await flushPromises()

    const saveCall = api.mock.calls.find(
      ([path, options]) =>
        path === base + '/preview-settings' &&
        (options as { method?: string } | undefined)?.method === 'PUT'
    )
    expect(saveCall).toBeTruthy()
    const body = (saveCall![1] as { body: Record<string, unknown> }).body
    expect(body).toEqual({
      enabled: true,
      ttlSeconds: 36 * 3600,
      environment: [{ name: 'PREVIEW_KEY', secret: true }],
    })
    expect(body).not.toHaveProperty('approvalLabel')
    expect(body).not.toHaveProperty('accessMode')
    expect(body).not.toHaveProperty('instancePreset')
    expect(panel.text()).toContain('Saved')
  })

  it('enforces the TTL input limits before saving', async () => {
    respond([], { ttlSeconds: 3600 })
    const panel = await open()

    expect(panel.get('[data-ttl-display]').text()).toContain('TTL 1 hour')
    expect((panel.get('input[name="ttl"]').element as HTMLInputElement).value).toBe('1')
    expect(panel.get('input[name="ttl"]').attributes('max')).toBe('2160')

    await panel.get('input[name="ttl"]').setValue(0)
    await panel.get('form').trigger('submit')
    await flushPromises()
    expect(panel.text()).toContain('Lifetime must be between 1 hour and 90 days')
    expect(
      api.mock.calls.some(
        ([path, options]) =>
          path === base + '/preview-settings' &&
          (options as { method?: string } | undefined)?.method === 'PUT'
      )
    ).toBe(false)

    await panel.get('input[name="ttl"]').setValue(2160)
    await panel.get('form').trigger('submit')
    await flushPromises()
    const saveCall = api.mock.calls.find(
      ([path, options]) =>
        path === base + '/preview-settings' &&
        (options as { method?: string } | undefined)?.method === 'PUT'
    )
    expect((saveCall![1] as { body: { ttlSeconds: number } }).body.ttlSeconds).toBe(90 * 86400)
  })

  it('confirms in alert dialogs before reloading or closing dirty app preview settings', async () => {
    respond([])
    const panel = await open()
    const alertDialog = () => panel.get('[role="alertdialog"]')
    const dialogButton = (text: string) =>
      alertDialog()
        .findAll('button')
        .find((button) => button.text() === text)!
    const ttl = panel.get('input[name="ttl"]')
    await ttl.setValue(1)
    await panel
      .findAll('button')
      .find((button) => button.text() === 'Reload')!
      .trigger('click')
    await flushPromises()
    expect(alertDialog().text()).toContain(
      'Reload preview settings and discard the unsaved changes?'
    )
    expect((panel.get('input[name="ttl"]').element as HTMLInputElement).value).toBe('1')
    await dialogButton('Cancel').trigger('click')
    await flushPromises()
    expect(panel.find('[role="alertdialog"]').exists()).toBe(false)

    const details = panel.get('details')
    const summary = details.get('summary')
    const declinedClose = new MouseEvent('click', { bubbles: true, cancelable: true })
    summary.element.dispatchEvent(declinedClose)
    await flushPromises()
    expect(declinedClose.defaultPrevented).toBe(true)
    expect(alertDialog().text()).toContain('Close and discard the unsaved preview setting changes?')
    expect((details.element as HTMLDetailsElement).open).toBe(true)
    await dialogButton('Cancel').trigger('click')
    await flushPromises()
    expect((details.element as HTMLDetailsElement).open).toBe(true)

    const acceptedClose = new MouseEvent('click', { bubbles: true, cancelable: true })
    summary.element.dispatchEvent(acceptedClose)
    await flushPromises()
    expect(acceptedClose.defaultPrevented).toBe(true)
    await dialogButton('Discard and close').trigger('click')
    await flushPromises()
    expect((details.element as HTMLDetailsElement).open).toBe(false)
    expect((panel.get('input[name="ttl"]').element as HTMLInputElement).value).toBe('2')

    ;(details.element as HTMLDetailsElement).open = true
    await details.trigger('toggle')
    await flushPromises()
    await panel.get('input[name="ttl"]').setValue(1)
    await panel
      .findAll('button')
      .find((button) => button.text() === 'Reload')!
      .trigger('click')
    await flushPromises()
    await dialogButton('Cancel').trigger('click')
    await flushPromises()
    expect((panel.get('input[name="ttl"]').element as HTMLInputElement).value).toBe('1')
    await panel
      .findAll('button')
      .find((button) => button.text() === 'Reload')!
      .trigger('click')
    await flushPromises()
    await dialogButton('Reload').trigger('click')
    await flushPromises()
    expect((panel.get('input[name="ttl"]').element as HTMLInputElement).value).toBe('2')
  })

  it('lists live previews with status, URL, expiry and quota usage; terminal rows are opt-in', async () => {
    respond([
      preview(7, 'ACTIVE'),
      preview(8, 'QUOTA_BLOCKED', {
        statusReason: 'App preview quota reached (3/3)',
      }),
      preview(3, 'CLOSED'),
    ])
    const panel = await open()

    expect(api).toHaveBeenCalledWith(base + '/previews?state=all&limit=200')
    expect(panel.findAll('tr[data-preview]').map((r) => r.attributes('data-preview'))).toEqual([
      '7',
      '8',
    ])
    const active = panel.get('tr[data-preview="7"]')
    expect(active.text()).toContain('active')
    expect(active.get('a').attributes('href')).toBe('https://pr-7--shop.preview.test/')
    expect(active.text()).toContain('pr-7--shop.preview.test')
    // Expiry renders in the browser's local time zone, formatted for the
    // active locale — compute the expectation the same way.
    const expectedExpiry = new Intl.DateTimeFormat('en', {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date('2999-01-01T00:00:00Z'))
    expect(active.text()).toContain(expectedExpiry)
    expect(panel.get('tr[data-preview="8"]').text()).toContain('quota blocked')
    expect(panel.get('tr[data-preview="8"]').text()).toContain('App preview quota reached (3/3)')
    const quotaText = panel.get('[data-quota-usage]').text().replace(/\s+/g, ' ')
    expect(quotaText).toContain('1 live in this app')
    expect(quotaText).toContain('3 app / 10 total per team')
    const count = panel.get('[data-preview-count]').text().replace(/\s+/g, ' ')
    expect(count).toContain('2 shown · 3 fetched')
    expect(count).not.toContain('server limit')

    await panel.get('input[name="showClosed"]').setValue(true)
    expect(panel.findAll('tr[data-preview]')).toHaveLength(3)
  })

  it('renders a preview hostname as plain text when its URL is not http(s)', async () => {
    respond([preview(7, 'ACTIVE', { url: 'javascript:alert(1)' })])
    const panel = await open()

    const row = panel.get('tr[data-preview="7"]')
    expect(row.find('a').exists()).toBe(false)
    expect(row.text()).toContain('pr-7--shop.preview.test')
  })

  it('allows an http preview URL for local installs', async () => {
    respond([preview(7, 'ACTIVE', { url: 'http://pr-7--shop.preview.local/' })])
    const panel = await open()

    expect(panel.get('tr[data-preview="7"] a').attributes('href')).toBe(
      'http://pr-7--shop.preview.local/'
    )
  })

  it('approves the exact head SHA, copies a share link and deletes after confirmation', async () => {
    respond([preview(7, 'ACTIVE'), preview(9, 'AWAITING_APPROVAL', { isFork: true })])
    const panel = await open()

    const fork = panel.get('tr[data-preview="9"]')
    await fork
      .findAll('button')
      .find((b) => b.text().startsWith('Approve'))!
      .trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(base + '/previews/pv9/approve', {
      method: 'POST',
      body: { headSha: sha },
    })

    const row = panel.get('tr[data-preview="7"]')
    await row
      .findAll('button')
      .find((b) => b.text().includes('Copy link'))!
      .trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(base + '/previews/pv7/link', { method: 'POST', body: {} })
    expect(copy).toHaveBeenCalledWith('https://pr-7--shop.preview.test/?t=x')

    await row
      .findAll('button')
      .find((b) => b.text() === 'Delete')!
      .trigger('click')
    expect(api).not.toHaveBeenCalledWith(base + '/previews/pv7', { method: 'DELETE' })
    await panel
      .get('tr[data-preview="7"]')
      .findAll('button')
      .find((b) => b.text() === 'Confirm delete')!
      .trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(base + '/previews/pv7', { method: 'DELETE' })
    expect(panel.find('tr[data-preview="7"]').exists()).toBe(false)
  })

  it('states the fetched count and warns when the server-side list limit is full', async () => {
    respond(Array.from({ length: 200 }, (_, index) => preview(index + 1, 'ACTIVE')))
    const panel = await open()

    const count = panel.get('[data-preview-count]').text().replace(/\s+/g, ' ')
    expect(count).toContain('200 shown · 200 fetched')
    expect(count).toContain('200-preview server limit is reached')
    expect(count).toContain('older previews may be missing')
  })

  it('explains that previews need a git binding instead of showing the settings form', async () => {
    api.mockImplementation(async (path: string) => {
      if (path === '/api/v1/teams/team') return { team: { teamId: team, name: 'Team', quotas: {} } }
      throw new ConsoleApiError(404, 'Git repository binding not found', 'OF_GIT_BINDING_NOT_FOUND')
    })
    const panel = await open()
    expect(panel.get('[data-previews-unbound]').text()).toContain('Connect a Git repository')
    expect(panel.find('form').exists()).toBe(false)
  })

  it('renders the app preview settings and list in zh-CN without untranslated English copy', async () => {
    useI18n().setLocale('zh-CN')
    try {
      respond([preview(7, 'ACTIVE'), preview(9, 'AWAITING_APPROVAL', { isFork: true })])
      const panel = await open()
      const text = panel.text().replace(/\s+/g, ' ')
      expect(text).toContain(zhCN['gitPreviews.title'])
      expect(text).toContain(zhCN['gitPreviews.appSubtitle'])
      expect(text).toContain(zhCN['gitPreviews.lifetime'])
      expect(text).toContain(zhCN['gitPreviews.previewVariablesTitle'])
      expect(text).toContain(zhCN['gitPreviews.status.ACTIVE'])
      expect(text).toContain(zhCN['gitPreviews.status.AWAITING_APPROVAL'])
      expect(text).toContain(zhCN['gitPreviews.url'])
      expect(text).toContain(zhCN['gitPreviews.quotaUsage'].split('{')[0]!.trim())
      for (const english of [
        'Pull request previews',
        'One isolated app container per open pull request',
        'Lifetime',
        'Preview variables',
        'Status',
        'Expires',
        'Approve',
        'Copy link',
        'Delete',
        'Save preview settings',
        'Quota:',
        'Show closed and expired previews',
      ]) {
        expect(text, english).not.toContain(english)
      }
    } finally {
      useI18n().setLocale('en')
    }
  })
})
