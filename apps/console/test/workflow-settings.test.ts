import { flushPromises, mount } from '@vue/test-utils'
import { computed, defineComponent, h, onMounted, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WorkflowSettings from '~/components/WorkflowSettings.vue'
import { ConsoleApiError, type ServiceCatalog } from '~/composables/useConsoleApi'

const api = vi.fn()

const DialogStub = defineComponent({
  props: { open: { type: Boolean, default: false }, label: { type: String, default: '' } },
  setup(props, { slots }) {
    return () => (props.open ? h('div', {}, [slots.title?.(), slots.default?.()]) : null)
  },
})
const ButtonStub = defineComponent({
  props: {
    disabled: { type: Boolean, default: false },
    loading: { type: Boolean, default: false },
    type: { type: String, default: 'button' },
    variant: { type: String, default: '' },
  },
  setup(props, { attrs, slots }) {
    return () =>
      h(
        'button',
        { ...attrs, type: props.type, disabled: props.disabled || props.loading },
        slots.default?.()
      )
  },
})
const SelectStub = {
  props: ['modelValue'],
  emits: ['update:modelValue'],
  template: '<select><slot /></select>',
}

type Workflow = ServiceCatalog['workflows'][number]
const baseWorkflow: Workflow = {
  workflowId: 'wf-1',
  bindingName: 'ORDER_PIPELINE',
  configEtag: 'etag-1',
  limitsSteps: 10,
  serviceWorkerId: null,
  successRetentionMs: null,
  errorRetentionMs: null,
  concurrencyLimit: null,
  workerId: 'team-1:api',
  name: 'order-pipeline',
  className: 'OrderPipeline',
  teamId: 'team-1',
}

function mountSettings(workflow: Workflow | null = baseWorkflow) {
  return mount(WorkflowSettings, {
    props: { cell: 'cell-1', workflow },
    global: {
      components: {
        UiDialog: DialogStub,
        UiButton: ButtonStub,
        UiSelect: SelectStub,
      },
    },
  })
}

type Call = { method?: string; headers?: Record<string, string>; body?: Record<string, unknown> }

beforeEach(() => {
  api.mockReset()
  for (const [name, value] of Object.entries({ computed, ref, watch, onMounted, consoleApi: api }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

function serveWorkers() {
  api.mockImplementation(async (path: string) => {
    if (path === '/api/v1/cells/cell-1/workers')
      return {
        workers: [
          {
            workerId: 'team-1:api',
            teamId: 'team-1',
            name: 'api',
            activeVersionId: 'v1',
            status: 'ACTIVE',
          },
        ],
      }
    throw new Error('unexpected ' + path)
  })
}

describe('WorkflowSettings 412 recovery', () => {
  it('refreshes the config etag on 412, keeps typed edits, and saves on re-confirm', async () => {
    serveWorkers()
    let serverEtag = 'etag-2'
    let posts = 0
    const inner = api.getMockImplementation()!
    api.mockImplementation(async (path: string, call: Call = {}) => {
      if (path === '/api/v1/cells/cell-1/services')
        return { workflows: [{ ...baseWorkflow, configEtag: serverEtag }] }
      if (call.method === 'POST') {
        posts++
        if (posts === 1) {
          expect(call.headers).toEqual({ 'if-match': '"etag-1"' })
          throw new ConsoleApiError(412, 'Workflow changed. Reload before saving.')
        }
        expect(call.headers).toEqual({ 'if-match': '"etag-2"' })
        return { revision: 7 }
      }
      return inner(path, call)
    })
    const wrapper = mountSettings()
    await flushPromises()
    const classInput = wrapper
      .findAll('input')
      .find((i) => i.attributes('pattern')?.includes('A-Za-z_$'))!
    await classInput.setValue('RenamedPipeline')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    const conflict = wrapper.get('[data-test="workflow-conflict"]')
    expect(conflict.text()).toContain('Workflow changed. Reload before saving.')
    expect(conflict.text()).toContain('edits were kept')
    // Typed edit preserved across the in-place etag refresh.
    expect((classInput.element as HTMLInputElement).value).toBe('RenamedPipeline')

    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(posts).toBe(2)
    expect(wrapper.emitted('saved')).toEqual([[7]])
  })

  it('disables Save when the workflow no longer exists after a 412', async () => {
    serveWorkers()
    const inner = api.getMockImplementation()!
    api.mockImplementation(async (path: string, call: Call = {}) => {
      if (path === '/api/v1/cells/cell-1/services') return { workflows: [] }
      if (call.method === 'POST')
        throw new ConsoleApiError(412, 'Workflow changed. Reload before saving.')
      return inner(path, call)
    })
    const wrapper = mountSettings()
    await flushPromises()
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(wrapper.get('[data-test="workflow-conflict"]').text()).toContain('no longer exists')
    const save = wrapper.findAll('button').find((b) => b.text() === 'Save')!
    expect((save.element as HTMLButtonElement).disabled).toBe(true)
  })
})
