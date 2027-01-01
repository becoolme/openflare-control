import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, ref, watch, watchEffect } from 'vue'
import WorkerAssetDirectory from '~/components/WorkerAssetDirectory.vue'

const api = vi.fn()

beforeEach(() => {
  api.mockReset()
  api.mockResolvedValue({
    schemaVersion: 1,
    files: [],
    htmlHandling: 'auto-trailing-slash',
    notFoundHandling: 'none',
  })
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    watchEffect,
    consoleApi: api,
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

const stubs = {
  UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
  UiSelect: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<select :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><slot /></select>',
  },
}

function mountDirectory() {
  return mount(WorkerAssetDirectory, {
    props: {
      cell: 'cell-1',
      team: 'team-1',
      worker: 'shop',
      busy: false,
      config: {
        bindings: [{ name: 'ASSETS', type: 'ASSETS', resourceId: 'digest' }],
        assetsRouting: 'ASSETS_FIRST',
        assetsRunWorkerFirst: ['/api/*'],
        assetsBasePath: '/docs/',
      },
    },
    global: { stubs },
    attachTo: document.body,
  })
}

describe('WorkerAssetDirectory dirty state', () => {
  it('reports route edits as dirty and clears again when they are reverted', async () => {
    const wrapper = mountDirectory()
    await flushPromises()
    expect(wrapper.emitted('dirty')?.at(-1)).toEqual([false])

    const routing = wrapper.findAll('select').at(3)!
    await routing.setValue('WORKER_FIRST')
    await flushPromises()
    expect(wrapper.emitted('dirty')?.at(-1)).toEqual([true])

    await routing.setValue('ASSETS_FIRST')
    await flushPromises()
    expect(wrapper.emitted('dirty')?.at(-1)).toEqual([false])
    wrapper.unmount()
  })
})
