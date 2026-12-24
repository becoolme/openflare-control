import { flushPromises, mount } from '@vue/test-utils'
import { computed, defineComponent, h, onMounted, ref, watch, watchEffect } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WorkerAssetDirectory from '~/components/WorkerAssetDirectory.vue'
import WorkflowSettings from '~/components/WorkflowSettings.vue'
import { translate, useI18n } from '~/composables/useI18n'

const api = vi.fn()

const DialogStub = defineComponent({
  props: { open: { type: Boolean, default: false }, label: { type: String, default: '' } },
  setup(props, { slots }) {
    return () =>
      props.open
        ? h('div', { 'data-label': props.label }, [slots.title?.(), slots.default?.()])
        : null
  },
})
const ButtonStub = { template: '<button v-bind="$attrs"><slot /></button>' }
const SelectStub = {
  props: ['modelValue'],
  emits: ['update:modelValue'],
  template:
    '<select :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><slot /></select>',
}

beforeEach(() => {
  api.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    watchEffect,
    onMounted,
    consoleApi: api,
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => {
  useI18n().setLocale('en')
  vi.unstubAllGlobals()
})

describe('workers batch C localization', () => {
  it('renders the workflow settings dialog in Simplified Chinese', async () => {
    useI18n().setLocale('zh-CN')
    api.mockRejectedValue(new Error('boom'))
    const wrapper = mount(WorkflowSettings, {
      props: { cell: 'cell-1', workflow: null },
      global: { components: { UiDialog: DialogStub, UiButton: ButtonStub, UiSelect: SelectStub } },
    })
    await flushPromises()
    const text = wrapper.text()
    expect(text).toContain(translate('zh-CN', 'workflowSettings.titleCreate'))
    expect(text).toContain(translate('zh-CN', 'workflowSettings.workflowName'))
    expect(text).toContain(translate('zh-CN', 'workflowSettings.limitsAndRetention'))
    expect(text).toContain(
      translate('zh-CN', 'workflowSettings.loadWorkersFailed', { message: 'boom' })
    )
    expect(text).toContain(translate('zh-CN', 'common.create'))
    expect(text).not.toContain('Workflow name')
    expect(text).not.toContain('Could not load workers')
    expect(wrapper.find('[data-label]').attributes('data-label')).toBe(
      translate('zh-CN', 'workflowSettings.titleCreate')
    )
  })

  it('summarizes excluded hidden asset files in Traditional Chinese', async () => {
    useI18n().setLocale('zh-TW')
    const wrapper = mount(WorkerAssetDirectory, {
      props: { cell: 'cell-1', team: 'team-1', worker: 'shop', busy: false, config: {} },
      global: { stubs: { UiButton: ButtonStub, UiSelect: SelectStub } },
    })
    await flushPromises()
    const files = ['/index.html', '/.env', '/.git/a', '/.git/b', '/.cache/c'].map((path) => {
      const file = new File(['x'], path.split('/').pop()!)
      Object.defineProperty(file, 'webkitRelativePath', { value: 'public' + path })
      return file
    })
    const input = wrapper.find('input[type="file"]')
    Object.defineProperty(input.element, 'files', { value: files })
    await input.trigger('change')
    const text = wrapper.text()
    expect(text).toContain(
      translate('zh-TW', 'workerAssets.excludedMany', {
        count: 4,
        paths: translate('zh-TW', 'workerAssets.excludedMore', {
          paths: '/.env, /.git/a, /.git/b',
          count: 1,
        }),
      })
    )
    expect(text).not.toContain('hidden file')
  })
})
