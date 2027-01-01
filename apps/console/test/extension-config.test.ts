import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ExtensionDetailPage from '~/pages/extensions/[id].vue'
import { ConsoleApiError } from '~/composables/useConsoleApi'
import { en } from '~/locales/en'

const mocks = vi.hoisted(() => ({
  consoleApi: vi.fn(),
  stepUpFetch: vi.fn(),
}))

vi.mock('~/composables/useConsoleApi', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    consoleApi: mocks.consoleApi,
    stepUpFetch: mocks.stepUpFetch,
  }
})

vi.mock('~/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key: keyof typeof en, params: Record<string, unknown> = {}) =>
      en[key].replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? '')),
  }),
}))

const ButtonStub = defineComponent({
  props: { disabled: Boolean, loading: Boolean },
  template: '<button v-bind="$attrs" :disabled="disabled"><slot /></button>',
})

beforeEach(() => {
  mocks.consoleApi.mockReset()
  mocks.stepUpFetch.mockReset()
  vi.stubGlobal('definePageMeta', () => undefined)
  vi.stubGlobal('useRoute', () => ({
    params: { id: 'ext-alpha' },
    query: {},
    path: '/extensions/ext-alpha',
  }))
})

function mountPage() {
  return mount(ExtensionDetailPage, {
    global: { components: { UiButton: ButtonStub } },
  })
}

async function chooseFile(wrapper: ReturnType<typeof mountPage>, file: File) {
  const input = wrapper.get('input[type="file"]')
  Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
  await input.trigger('change')
}

describe('extension configuration upload control', () => {
  it('reads the current revision and uploads exact file bytes with step-up handling', async () => {
    mocks.consoleApi.mockResolvedValue({
      config: {
        extensionId: 'ext-alpha',
        key: 'entitlement',
        contentType: 'application/x-test',
        revision: 7,
        updatedBy: 'admin:master',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    })
    mocks.stepUpFetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            config: {
              extensionId: 'ext-alpha',
              key: 'entitlement',
              contentType: 'application/x-test',
              revision: 8,
              updatedBy: 'admin:master',
              updatedAt: '2026-01-01T00:00:01Z',
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )
    const wrapper = mountPage()
    expect(wrapper.text()).toContain('Upload configuration file')

    await wrapper.get('input[type="text"]').setValue('entitlement')
    const bytes = new Uint8Array([0, 1, 65, 255])
    await chooseFile(wrapper, new File([bytes], 'entitlement.bin', { type: 'application/x-test' }))
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(mocks.consoleApi).toHaveBeenCalledWith(
      '/api/v1/system/extensions/ext-alpha/config/entitlement'
    )
    expect(mocks.stepUpFetch).toHaveBeenCalledTimes(1)
    const [path, init] = mocks.stepUpFetch.mock.calls[0] as [string, RequestInit]
    expect(path).toBe('/api/v1/system/extensions/ext-alpha/config/entitlement?revision=7')
    expect(init.method).toBe('PUT')
    expect((init.headers as Record<string, string>)['content-type']).toBe('application/x-test')
    expect((init.headers as Record<string, string>)['x-openflare-console-request']).toBe('1')
    expect(new Uint8Array((init.body as Uint8Array).buffer)).toEqual(bytes)
    expect(wrapper.get('[data-test="extension-config-note"]').text()).toContain('revision 8')
  })

  it('creates with revision zero when the key does not exist yet', async () => {
    mocks.consoleApi.mockRejectedValue(
      new ConsoleApiError(404, 'missing', 'OF_EXTENSION_CONFIG_NOT_FOUND')
    )
    mocks.stepUpFetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            config: {
              extensionId: 'ext-alpha',
              key: 'endpoint',
              contentType: 'application/octet-stream',
              revision: 1,
              updatedBy: 'admin:master',
              updatedAt: '2026-01-01T00:00:01Z',
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )
    const wrapper = mountPage()
    await wrapper.get('input[type="text"]').setValue('endpoint')
    await chooseFile(wrapper, new File([new Uint8Array([1, 2])], 'endpoint.bin'))
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    const [path] = mocks.stepUpFetch.mock.calls[0] as [string]
    expect(path).toBe('/api/v1/system/extensions/ext-alpha/config/endpoint?revision=0')
  })

  it('explains a revision conflict as a retryable operator decision', async () => {
    mocks.consoleApi.mockResolvedValue({
      config: {
        extensionId: 'ext-alpha',
        key: 'endpoint',
        contentType: 'application/octet-stream',
        revision: 2,
        updatedBy: 'admin:master',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    })
    mocks.stepUpFetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { code: 'OF_EXTENSION_CONFIG_CONFLICT', message: 'stale revision' },
        }),
        { status: 409, headers: { 'content-type': 'application/json' } }
      )
    )
    const wrapper = mountPage()
    await wrapper.get('input[type="text"]').setValue('endpoint')
    await chooseFile(wrapper, new File([new Uint8Array([1])], 'endpoint.bin'))
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(wrapper.get('[data-test="extension-config-error"]').text()).toContain(
      'changed while uploading'
    )
  })
})
