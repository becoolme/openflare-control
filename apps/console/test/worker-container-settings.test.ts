import { mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { describe, expect, it } from 'vitest'
import WorkerContainerSettings from '~/components/WorkerContainerSettings.vue'

const UiSelect = defineComponent({
  inheritAttrs: false,
  setup(_, { attrs, slots }) {
    return () => h('select', attrs, slots.default?.())
  },
})
const global = { stubs: { UiSelect } }
const baseContainer = {
  className: 'Sandbox',
  schedulingPolicy: 'default' as const,
  imageName: 'nginx@sha256:abcdef0123456789',
  maxInstances: 1,
}

describe('WorkerContainerSettings', () => {
  it('emits a named instance type as explicit control-plane resources', async () => {
    const wrapper = mount(WorkerContainerSettings, {
      props: { containers: [baseContainer] },
      global,
    })
    await wrapper.get('select').setValue('basic')
    const changes = wrapper.emitted('change') ?? []
    expect(changes.at(-1)?.[0]).toEqual([
      {
        ...baseContainer,
        instance: { vcpuMicros: 250_000, memoryMib: 1_024, diskMb: 4_000 },
      },
    ])
    expect(wrapper.emitted('validity')?.at(-1)).toEqual([true])
  })

  it('emits custom resources only while they satisfy platform bounds', async () => {
    const wrapper = mount(WorkerContainerSettings, {
      props: { containers: [baseContainer] },
      global,
    })
    await wrapper.get('select').setValue('custom')
    const inputs = wrapper.findAll('input')
    expect(inputs).toHaveLength(4)
    await inputs[1]!.setValue('0.125')
    await inputs[2]!.setValue('512')
    await inputs[3]!.setValue('3000')
    const changes = wrapper.emitted('change') ?? []
    expect(changes.at(-1)?.[0]?.[0]).toMatchObject({
      instance: { vcpuMicros: 125_000, memoryMib: 512, diskMb: 3_000 },
    })
    expect(wrapper.emitted('validity')?.at(-1)).toEqual([true])

    await wrapper.setProps({
      containers: [
        {
          ...baseContainer,
          instance: { vcpuMicros: 125_000, memoryMib: 512, diskMb: 3_000 },
        },
      ],
    })
    await inputs[1]!.setValue('5')
    expect(wrapper.emitted('validity')?.at(-1)).toEqual([false])
    expect(wrapper.text()).toContain('outside the platform bounds')
    const vcpuError = `${inputs[1]!.attributes('id')}-error`
    expect(wrapper.get(`[id="${vcpuError}"]`).text()).toContain('0.0625 to 4')
    expect(inputs[1]!.attributes('aria-invalid')).toBe('true')
    expect(inputs[1]!.attributes('aria-describedby')).toBe(vcpuError)

    await wrapper.get('select').setValue('basic')
    expect(wrapper.emitted('validity')?.at(-1)).toEqual([true])
  })

  it('edits max instances and rejects out-of-range values without emitting them', async () => {
    const wrapper = mount(WorkerContainerSettings, {
      props: { containers: [baseContainer] },
      global,
    })
    const max = wrapper.get('input')
    await max.setValue('4')
    expect(wrapper.emitted('change')?.at(-1)?.[0]?.[0]).toMatchObject({ maxInstances: 4 })

    const before = (wrapper.emitted('change') ?? []).length
    await max.setValue('1025')
    expect((wrapper.emitted('change') ?? []).length).toBe(before)
    expect(wrapper.emitted('validity')?.at(-1)).toEqual([false])
    expect(wrapper.text()).toContain('max instances must be an integer')
    const maxError = `${max.attributes('id')}-error`
    expect(wrapper.get(`[id="${maxError}"]`).text()).toContain('whole number from 0 to 1024')
    expect(max.attributes('aria-invalid')).toBe('true')
    expect(max.attributes('aria-describedby')).toBe(maxError)
  })
})
