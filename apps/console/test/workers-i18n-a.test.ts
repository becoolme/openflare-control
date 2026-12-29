import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  computed,
  nextTick,
  onMounted,
  reactive,
  ref,
  useTemplateRef,
  watch,
  watchEffect,
} from 'vue'
import ConfigPublication from '~/components/ConfigPublication.vue'
import WorkerModules from '~/components/WorkerModules.vue'
import WorkerObservabilitySettings from '~/components/WorkerObservabilitySettings.vue'
import WorkerVersionDiff from '~/components/WorkerVersionDiff.vue'
import WorkerVersionSettings from '~/components/WorkerVersionSettings.vue'
import { translate, useI18n } from '~/composables/useI18n'
import { diffVersions } from '~/utils/versionDiff'

const api = vi.fn()
const cn = (key: string, params?: Record<string, string | number>) =>
  translate('zh-CN', key, params)
const tw = (key: string, params?: Record<string, string | number>) =>
  translate('zh-TW', key, params)

beforeEach(() => {
  api.mockReset()
  api.mockResolvedValue({})
  for (const [name, value] of Object.entries({
    computed,
    nextTick,
    onMounted,
    reactive,
    ref,
    useTemplateRef,
    watch,
    watchEffect,
    consoleApi: api,
    useAsyncData: () => ({ data: ref(null), pending: ref(false), error: ref(null) }),
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => {
  useI18n().setLocale('en')
  vi.unstubAllGlobals()
})

const stubs = {
  UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
  UiIcon: { template: '<i />' },
  UiSelect: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<select :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><slot /></select>',
  },
  WorkerObservabilitySettings: { template: '<div class="obs-stub" />' },
  WorkerExecutionLimits: true,
  JsonVariableEditor: true,
  WorkerQueueConsumers: true,
  CronTriggers: true,
  RuntimeBindingFields: true,
}

describe('workers batch A localization', () => {
  it('renders version settings copy and validation in zh-CN', async () => {
    useI18n().setLocale('zh-CN')
    const wrapper = mount(WorkerVersionSettings, {
      props: {
        cell: 'local',
        team: 'team-1',
        worker: 'shop',
        workerId: 'team-1:shop',
        current: {},
        modelValue: {},
        invalid: false,
      },
      global: { stubs },
    })
    await flushPromises()
    const text = wrapper.text()
    expect(text).toContain(cn('workerVersionSettings.title'))
    expect(text).toContain(cn('workerVersionSettings.compatibilityDate'))
    expect(text).toContain(cn('workerVersionSettings.errorDate'))
    expect(text).toContain(cn('workerVersionSettings.noBindings'))
    expect(text).toContain(cn('workerVersionSettings.field.crons'))
    expect(text).not.toContain('Version settings')
    expect(wrapper.get('textarea.vs-json').attributes('aria-label')).toBe(
      cn('workerVersionSettings.field.crons')
    )

    await wrapper.get('textarea.vs-json').setValue('{not valid json')
    await flushPromises()
    const alert = wrapper.get('[role="alert"].vs-alert')
    expect(alert.text()).toContain(cn('workerVersionSettings.invalidJsonDetail', { detail: '' }))
    expect(alert.text()).toContain(cn('workerVersionSettings.discardInvalid'))
    wrapper.unmount()
  })

  it('renders the observability confirmation with the retention period in zh-TW', async () => {
    useI18n().setLocale('zh-TW')
    api.mockResolvedValue({ requestBody: 'allow', logRetentionDays: 14 })
    const wrapper = mount(WorkerObservabilitySettings, {
      props: { configured: null },
      global: { components: stubs },
    })
    await flushPromises()
    expect(wrapper.text()).toContain(tw('workerObservability.logCollection'))
    const toggle = wrapper.get(`input[aria-label="${tw('workerObservability.captureAria')}"]`)
    await toggle.setValue(true)
    await flushPromises()
    expect(wrapper.text()).toContain(
      tw('workerObservability.confirmBody', {
        retention: tw('workerObservability.retentionDays', { days: 14 }),
        redacted: '[REDACTED]',
      })
    )
    expect(wrapper.findAll('button').map((b) => b.text())).toEqual([
      tw('workerObservability.enableCapture'),
      tw('common.cancel'),
    ])

    await wrapper.get(`button`).trigger('click')
    const inputByCaption = (text: string) => {
      const caption = wrapper.findAll('label').find((l) => l.text() === text)!
      return wrapper.get(`input[id="${caption.attributes('for')}"]`)
    }
    await inputByCaption(
      tw('workerObservability.maxBytesLabel', { fallback: 8192, max: 16_384 })
    ).setValue('99999')
    expect(wrapper.text()).toContain(
      tw('workerObservability.maxBytesError', { max: 16384, fallback: 8192 })
    )
    await inputByCaption(tw('workerObservability.headSamplingLabel', { max: 1_000_000 })).setValue(
      '-1'
    )
    expect(wrapper.text()).toContain(tw('workerObservability.headSamplingError', { max: 1000000 }))
    wrapper.unmount()
  })

  it('localizes the version diff labels, summaries and empty state', async () => {
    useI18n().setLocale('zh-CN')
    const versions = [
      { versionId: 'v2', compatibilityDate: '2025-01-02', bindings: [] },
      { versionId: 'v1', compatibilityDate: '2025-01-01', bindings: [{ name: 'KV' }] },
    ]
    const wrapper = mount(WorkerVersionDiff, {
      props: { versions, from: 'v1', to: 'v2' },
      global: { components: stubs },
    })
    await flushPromises()
    const text = wrapper.text()
    expect(text).toContain(cn('workerVersionDiff.change'))
    expect(text).toContain(cn('versionDiff.field.compatibilityDate'))
    expect(text).toContain(`KV → ${cn('versionDiff.none')}`)
    expect(text).toContain(
      cn('workerVersionDiff.rawValues', { label: cn('versionDiff.field.bindings') })
    )
    expect(text).not.toContain('Compatibility date')

    const same = mount(WorkerVersionDiff, {
      props: { versions: [versions[0]!, { ...versions[0]!, versionId: 'v3' }] },
      global: { components: stubs },
    })
    expect(same.text()).toContain(cn('workerVersionDiff.empty'))
    // Without a translator the util keeps its English copy.
    expect(diffVersions(versions, 'v1', 'v2')[0]!.label).toBe('Compatibility date')
  })

  it('labels version selectors with date, note, active marker and ID last', async () => {
    const versions = [
      {
        versionId: 'v-new',
        status: 'ACTIVE',
        isActive: true,
        createdAt: '2026-01-02T12:00:00.000Z',
        changeNote: 'Smoke test',
        compatibilityDate: '2026-01-02',
      },
      {
        versionId: 'v-old',
        status: 'SUPERSEDED',
        isActive: false,
        createdAt: '2026-01-01T12:00:00.000Z',
        compatibilityDate: '2026-01-01',
      },
    ]
    const wrapper = mount(WorkerVersionDiff, {
      props: { versions, from: 'v-old', to: 'v-new' },
      global: { components: stubs },
    })
    await flushPromises()
    const options = wrapper.findAll('option').map((option) => option.text())
    const active = options.find((label) => label.includes('v-new'))!
    expect(active).toContain('Smoke test')
    expect(active).toContain(translate('en', 'versionLabel.active'))
    expect(active?.endsWith(' · v-new')).toBe(true)
    expect(active).toMatch(/2026/)
    expect(wrapper.find('.vd-key').exists()).toBe(false)
    expect(wrapper.find('[data-field-key="compatibilityDate"]').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('compatibilityDate')
  })

  it('localizes module manager validation and the publication bar', async () => {
    useI18n().setLocale('zh-CN')
    const modules = mount(WorkerModules, {
      props: {
        modelValue: [{ name: 'index.js', type: 'esModule', text: '' }],
        main: 'index.js',
        selected: 'index.js',
        loading: false,
      },
      global: { components: stubs },
    })
    expect(modules.text()).toContain(cn('workerModules.title'))
    const add = modules.findAll('button').find((b) => b.text() === cn('workerModules.add'))!
    await add.trigger('click')
    expect(modules.get('[role="alert"]').text()).toBe(cn('workerModules.errorPath'))

    const bar = mount(ConfigPublication, {
      props: { cell: 'local', revision: null },
      global: { components: stubs },
    })
    expect(bar.text()).toBe(cn('configPublication.unpublished'))
    api.mockResolvedValue({ publication: { ackStatus: 'APPLIED' } })
    await bar.setProps({ revision: 7 })
    await flushPromises()
    expect(bar.text()).toBe(
      cn('configPublication.revision', {
        revision: 7,
        state: cn('configPublication.status.applied'),
      })
    )
  })
})
