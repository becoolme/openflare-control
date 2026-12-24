import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WorkerVersionPreview from '~/components/WorkerVersionPreview.vue'
import UiButton from '~/components/ui/Button.vue'
import UiDialog from '~/components/ui/Dialog.vue'
import UiErrorState from '~/components/ui/ErrorState.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'

const api = vi.hoisted(() => vi.fn())
const copy = vi.hoisted(() => vi.fn())

const base = '/api/v1/cells/local/teams/team/workers/shop'
const preview = {
  previewId: 'pv0123456789abcdefghijklmn',
  teamId: 'team',
  cellId: 'local',
  baseWorkerId: 'team:shop',
  baseWorkerName: 'shop',
  versionId: 'v2',
  previewWorkerId: 'team:vp-v2-12345678-shop',
  previewWorkerName: 'vp-v2-12345678-shop',
  previewVersionId: 'pv-version',
  hostname: 'vp-v2-12345678-shop.preview.test',
  url: 'https://vp-v2-12345678-shop.preview.test/',
  accessMode: 'TOKEN',
  status: 'ACTIVE',
  statusReason: null,
  expiresAt: '2999-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  closedAt: null,
}

function mountDialog(versionId: string | null = 'v2') {
  return mount(WorkerVersionPreview, {
    props: { cell: 'local', team: 'team', worker: 'shop', versionId },
    global: {
      components: { UiButton, UiDialog, UiErrorState, UiErrorInline },
      stubs: { teleport: true },
    },
  })
}

beforeEach(() => {
  api.mockReset()
  copy.mockReset()
  for (const [name, value] of Object.entries({
    consoleApi: api,
    useCopy: () => ({ copy }),
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

describe('Saved Worker version preview dialog', () => {
  it('creates a preview and copies its share link', async () => {
    api.mockImplementation(async (path: string, options: { method?: string } = {}) => {
      if (path === base + '/versions/v2/preview' && options.method === 'POST') return { preview }
      if (path === base + '/version-previews/pv0123456789abcdefghijklmn/link')
        return { preview, accessUrl: preview.url + '?openflare_preview_token=tok' }
      throw new Error('unexpected ' + path)
    })
    const wrapper = mountDialog()
    await flushPromises()
    expect(api).toHaveBeenCalledWith(base + '/versions/v2/preview', {
      method: 'POST',
      body: {},
    })
    expect(wrapper.get('[data-version-preview-url]').text()).toBe(preview.url)
    expect(wrapper.get('[data-version-preview-status]').text()).toBe('ACTIVE')

    await wrapper.get('[data-version-preview-copy]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(base + '/version-previews/pv0123456789abcdefghijklmn/link', {
      method: 'POST',
      body: {},
    })
    expect(copy).toHaveBeenCalledWith(preview.url + '?openflare_preview_token=tok')
    expect(wrapper.get('[data-version-preview-copied]').exists()).toBe(true)
  })

  it('requires a second click before deleting and closes after revocation', async () => {
    api.mockImplementation(async (path: string, options: { method?: string } = {}) => {
      if (path === base + '/versions/v2/preview') return { preview }
      if (path === base + '/version-previews/pv0123456789abcdefghijklmn/link') return { preview }
      if (
        path === base + '/version-previews/pv0123456789abcdefghijklmn' &&
        options.method === 'DELETE'
      )
        return { preview: { ...preview, status: 'DELETED' } }
      throw new Error('unexpected ' + path)
    })
    const wrapper = mountDialog()
    await flushPromises()
    await wrapper.get('[data-version-preview-delete]').trigger('click')
    expect(api).not.toHaveBeenCalledWith(
      base + '/version-previews/pv0123456789abcdefghijklmn',
      expect.anything()
    )
    expect(wrapper.get('[data-version-preview-delete]').text()).toBe('Confirm delete')
    await wrapper.get('[data-version-preview-delete]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(base + '/version-previews/pv0123456789abcdefghijklmn', {
      method: 'DELETE',
      body: {},
    })
    expect(wrapper.emitted('close')).toBeTruthy()
  })

  it('shows a create failure instead of a fake URL', async () => {
    api.mockRejectedValueOnce(new Error('Team preview quota reached (1/1)'))
    const wrapper = mountDialog()
    await flushPromises()
    expect(wrapper.get('[data-version-preview-error]').text()).toContain('Team preview quota')
    expect(wrapper.find('[data-version-preview-url]').exists()).toBe(false)
  })
})
