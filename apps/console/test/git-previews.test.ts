import { flushPromises, mount } from '@vue/test-utils'
import { computed, reactive, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import GitPreviews from '~/components/GitPreviews.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'

const base = '/api/v1/cells/local/teams/team/workers/shop/git-deploy'
const sha = 'a'.repeat(40)
const api = vi.fn()
const copy = vi.fn()
const global = {
  components: { UiButton, UiBadge },
  stubs: {
    GitBuildVariables: true,
    UiIcon: true,
    UiSelect: { template: '<select><slot /></select>' },
    teleport: true,
  },
}

const settings = {
  enabled: true,
  ttlSeconds: 604800,
  approvalLabel: 'safe-to-preview',
  accessMode: 'TOKEN',
  allowResourceBindings: false,
  environment: [{ name: 'PREVIEW_KEY', secret: true }],
  previewDomain: 'preview.test',
}
const preview = (prNumber: number, status: string, extra: Record<string, unknown> = {}) => ({
  previewId: `pv${prNumber}`,
  prNumber,
  isFork: false,
  headBranch: `feature-${prNumber}`,
  headSha: sha,
  approvedSha: null,
  workerName: `pr-${prNumber}--shop`,
  hostname: `pr-${prNumber}--shop.preview.test`,
  url: `https://pr-${prNumber}--shop.preview.test/`,
  accessMode: 'TOKEN',
  status,
  statusReason: null,
  lastDeploymentId: null,
  expiresAt: '2999-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  closedAt: null,
  ...extra,
})

function respond(previews: unknown[]) {
  api.mockImplementation(async (path: string, options: { method?: string } = {}) => {
    if (path === base + '/preview-settings')
      return options.method === 'PUT' ? { settings, tornDown: 0 } : { settings }
    if (path.startsWith(base + '/previews?')) return { previews }
    if (path.endsWith('/approve')) return { preview: preview(9, 'ACTIVE', { isFork: true }) }
    if (path.endsWith('/link')) return { accessUrl: 'https://pr-7--shop.preview.test/?t=x' }
    if (options.method === 'DELETE') return { preview: preview(7, 'DELETED') }
    throw new Error('unexpected ' + path)
  })
}

async function open() {
  const panel = mount(GitPreviews, {
    props: { cell: 'local', team: 'team', worker: 'shop' },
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
  for (const [name, value] of Object.entries({
    computed,
    reactive,
    ref,
    consoleApi: api,
    useCopy: () => ({ copy }),
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

describe('Pull request previews panel', () => {
  it('lists live previews and hides terminal ones until asked', async () => {
    respond([
      preview(7, 'ACTIVE'),
      preview(9, 'AWAITING_APPROVAL', { isFork: true }),
      preview(3, 'CLOSED'),
    ])
    const panel = await open()
    expect(api).toHaveBeenCalledWith(base + '/previews?state=all&limit=200')
    expect(panel.findAll('tr[data-preview]').map((r) => r.attributes('data-preview'))).toEqual([
      '7',
      '9',
    ])
    expect(panel.text()).toContain('pr-7--shop.preview.test')
    expect(panel.text()).toContain('pr-<n>--shop.preview.test')
    const count = panel.get('[data-preview-count]').text().replace(/\s+/g, ' ')
    expect(count).toContain('2 shown · 3 fetched')
    expect(count).not.toContain('server limit')
    await panel.get('input[name="showClosed"]').setValue(true)
    expect(panel.findAll('tr[data-preview]')).toHaveLength(3)
  })

  it('approves the exact head SHA shown, copies a share link and deletes after confirmation', async () => {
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
    expect(panel.get('tr[data-preview="9"]').text()).toContain('active')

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

  it('saves settings with the TTL in seconds and a nullable approval label', async () => {
    respond([])
    const panel = await open()
    expect(panel.text()).toContain('No open pull request previews.')
    await panel.get('input[name="ttl"]').setValue(3)
    await panel.get('input[name="approvalLabel"]').setValue('  ')
    await panel.get('form').trigger('submit')
    await flushPromises()
    // Shortening the lifetime (7d -> 3d) warns and confirms before saving.
    expect(panel.text()).toContain('shortens the preview lifetime')
    expect(
      api.mock.calls.some(
        ([path, options]) =>
          path === base + '/preview-settings' &&
          (options as { method?: string } | undefined)?.method === 'PUT'
      )
    ).toBe(false)
    expect(panel.findAll('button').some((b) => b.text() === 'Confirm save')).toBe(true)
    await panel.get('form').trigger('submit')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(base + '/preview-settings', {
      method: 'PUT',
      body: {
        enabled: true,
        ttlSeconds: 3 * 86400,
        approvalLabel: null,
        accessMode: 'TOKEN',
        allowResourceBindings: false,
        environment: [{ name: 'PREVIEW_KEY', secret: true }],
      },
    })
    expect(panel.text()).toContain('Saved')
  })

  it('confirms in alert dialogs before reloading or closing dirty preview settings', async () => {
    respond([])
    const panel = await open()
    const alertDialog = () => panel.get('[role="alertdialog"]')
    const dialogButton = (text: string) =>
      alertDialog()
        .findAll('button')
        .find((button) => button.text() === text)!
    const settingsGets = () =>
      api.mock.calls.filter(
        ([path, options]) =>
          path === base + '/preview-settings' &&
          !(options as { method?: string } | undefined)?.method
      ).length

    await panel.get('input[name="ttl"]').setValue(3)
    const getsBefore = settingsGets()
    await panel
      .findAll('button')
      .find((button) => button.text() === 'Reload')!
      .trigger('click')
    await flushPromises()
    expect(settingsGets()).toBe(getsBefore)
    expect(alertDialog().text()).toContain(
      'Reload preview settings and discard the unsaved changes?'
    )
    expect((panel.get('input[name="ttl"]').element as HTMLInputElement).value).toBe('3')

    await dialogButton('Cancel').trigger('click')
    await flushPromises()
    expect(panel.find('[role="alertdialog"]').exists()).toBe(false)
    expect(settingsGets()).toBe(getsBefore)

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
    expect(panel.find('[role="alertdialog"]').exists()).toBe(false)
    expect((details.element as HTMLDetailsElement).open).toBe(true)

    const acceptedClose = new MouseEvent('click', { bubbles: true, cancelable: true })
    summary.element.dispatchEvent(acceptedClose)
    await flushPromises()
    expect(acceptedClose.defaultPrevented).toBe(true)
    await dialogButton('Discard and close').trigger('click')
    await flushPromises()
    expect(panel.find('[role="alertdialog"]').exists()).toBe(false)
    expect((details.element as HTMLDetailsElement).open).toBe(false)
    expect((panel.get('input[name="ttl"]').element as HTMLInputElement).value).toBe('7')

    ;(details.element as HTMLDetailsElement).open = true
    await details.trigger('toggle')
    await flushPromises()
    await panel.get('input[name="ttl"]').setValue(3)
    await panel
      .findAll('button')
      .find((button) => button.text() === 'Reload')!
      .trigger('click')
    await flushPromises()
    expect(alertDialog().text()).toContain(
      'Reload preview settings and discard the unsaved changes?'
    )
    await dialogButton('Cancel').trigger('click')
    await flushPromises()
    expect((panel.get('input[name="ttl"]').element as HTMLInputElement).value).toBe('3')
    await panel
      .findAll('button')
      .find((button) => button.text() === 'Reload')!
      .trigger('click')
    await flushPromises()
    await dialogButton('Reload').trigger('click')
    await flushPromises()
    expect((panel.get('input[name="ttl"]').element as HTMLInputElement).value).toBe('7')
  })

  it('rejects an out-of-range lifetime on its field without saving', async () => {
    respond([])
    const panel = await open()
    const ttl = panel.get('input[name="ttl"]')
    await ttl.setValue(91)
    await panel.get('form').trigger('submit')
    await flushPromises()
    expect(ttl.attributes('aria-invalid')).toBe('true')
    expect(panel.text()).toContain('Lifetime must be a whole number between 1 and 90 days')
    expect(
      api.mock.calls.some(
        ([path, options]) =>
          path === base + '/preview-settings' && (options as { method?: string })?.method === 'PUT'
      )
    ).toBe(false)
  })

  it('reports how many previews a disabling save tore down', async () => {
    respond([preview(7, 'ACTIVE')])
    api.mockImplementation(async (path: string, options: { method?: string } = {}) => {
      if (path === base + '/preview-settings')
        return options.method === 'PUT'
          ? { settings: { ...settings, enabled: false }, tornDown: 2 }
          : { settings }
      if (path.startsWith(base + '/previews?')) return { previews: [] }
      throw new Error('unexpected ' + path)
    })
    const panel = await open()
    await panel.get('input[name="enabled"]').setValue(false)
    await panel.get('form').trigger('submit')
    await flushPromises()
    expect(panel.text()).toContain('turns previews off')
    expect(panel.findAll('button').some((b) => b.text() === 'Confirm save')).toBe(true)
    await panel.get('form').trigger('submit')
    await flushPromises()
    expect(panel.text().replace(/\s+/g, ' ')).toContain('Saved — 2 previews torn down')
    // Editing the form afterwards invalidates the stale saved/teardown note.
    await panel.get('input[name="ttl"]').setValue(5)
    expect(panel.text()).not.toContain('previews torn down')
  })

  it('states the fetched count and warns when the server-side list limit is full', async () => {
    respond(Array.from({ length: 200 }, (_, index) => preview(index + 1, 'ACTIVE')))
    const panel = await open()

    const count = panel.get('[data-preview-count]').text().replace(/\s+/g, ' ')
    expect(count).toContain('200 shown · 200 fetched')
    expect(count).toContain('200-preview server limit is reached')
    expect(count).toContain('older previews may be missing')
  })
})
