import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, onMounted, ref, useTemplateRef, watch, watchEffect } from 'vue'
import WorkerVersionSettings from '../app/components/WorkerVersionSettings.vue'

beforeEach(() => {
  for (const [name, value] of Object.entries({
    computed,
    nextTick,
    onMounted,
    ref,
    useTemplateRef,
    watch,
    watchEffect,
    consoleApi: vi.fn(async () => ({})),
    useAsyncData: () => ({ data: ref(null), pending: ref(false), error: ref(null) }),
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

const stubs = {
  UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
  UiSelect: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<select class="vs-field" :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><slot /></select>',
  },
  WorkerObservabilitySettings: { template: '<div class="obs-stub" />' },
  WorkerExecutionLimits: true,
  JsonVariableEditor: true,
}

function mountSettings(initialField?: string) {
  return mount(WorkerVersionSettings, {
    props: {
      cell: 'local',
      team: 'team-1',
      worker: 'shop',
      workerId: 'team-1:shop',
      current: {},
      modelValue: {},
      invalid: false,
      initialField,
    },
    global: { stubs },
    attachTo: document.body,
  })
}

describe('WorkerVersionSettings deep link', () => {
  it('opens expanded on the requested configuration field', async () => {
    const wrapper = mountSettings('observability')
    await flushPromises()
    expect(wrapper.get('details.version-settings').attributes('open')).toBeDefined()
    expect(wrapper.find('.obs-stub').exists()).toBe(true)
    wrapper.unmount()
  })

  it('includes the JSON parser detail in the invalid-JSON error', async () => {
    const wrapper = mountSettings()
    await flushPromises()
    const editor = wrapper.get('textarea.vs-json')
    await editor.setValue('{not valid json')
    await flushPromises()
    const alert = wrapper.get('[role="alert"].vs-alert')
    expect(alert.text()).toContain('Invalid JSON:')
    // The parser's own position/reason follows the prefix — not a bare label.
    expect(alert.text()).not.toMatch(/Invalid JSON\s+Discard/)
    expect(alert.text().length).toBeGreaterThan('Invalid JSON:'.length + 10)
    expect(wrapper.emitted('dirty')?.at(-1)).toEqual([true])
    await wrapper.get('.vs-alert button').trigger('click')
    await flushPromises()
    expect(wrapper.emitted('dirty')?.at(-1)).toEqual([false])
    wrapper.unmount()
  })

  it('keeps the remaining flag element focused after removing an earlier flag', async () => {
    const policy = {
      workerdVersion: '1.0',
      maxDate: '2030-01-01',
      maxFlags: 10,
      flags: ['first_flag', 'second_flag'],
      conflicts: [],
    }
    vi.stubGlobal('useAsyncData', () => ({
      data: ref(policy),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(),
    }))
    const edits = ref({ compatibilityFlags: ['first_flag', 'second_flag'] })
    const wrapper = mount(WorkerVersionSettings, {
      attachTo: document.body,
      props: {
        cell: 'local',
        team: 'team-1',
        worker: 'shop',
        workerId: 'team-1:shop',
        current: { compatibilityFlags: ['first_flag', 'second_flag'] },
        modelValue: edits.value,
        'onUpdate:modelValue': (value: typeof edits.value) => (edits.value = value),
        invalid: false,
        initialField: 'compatibilityFlags',
      },
      global: { stubs },
    })
    await flushPromises()
    const removeFirst = wrapper.get('button[aria-label="Remove first_flag"]')
    const second = wrapper.get('button[aria-label="Remove second_flag"]')
      .element as HTMLButtonElement
    second.focus()
    await removeFirst.trigger('click')
    await flushPromises()
    expect(edits.value.compatibilityFlags).toEqual(['second_flag'])
    expect(second.isConnected).toBe(true)
    expect(document.activeElement).toBe(second)
    wrapper.unmount()
  })

  it('stays collapsed on the default field without a deep link', async () => {
    const wrapper = mountSettings()
    await flushPromises()
    expect(wrapper.get('details.version-settings').attributes('open')).toBeUndefined()
    expect(wrapper.find('.obs-stub').exists()).toBe(false)
    wrapper.unmount()
  })
})
