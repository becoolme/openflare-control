import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, nextTick, reactive, ref, watch } from 'vue'
import RuntimeBindingFields from '~/components/RuntimeBindingFields.vue'
import InputBox from '~/components/ui/InputBox.vue'
import UiButton from '~/components/ui/Button.vue'
import WorkerJsonVariables from '~/components/WorkerJsonVariables.vue'
import JsonVariableEditor from '~/components/JsonVariableEditor.vue'
import HyperdriveConnectionDialog from '~/components/HyperdriveConnectionDialog.vue'
import BindingResourcesPage from '~/pages/binding-resources.vue'
import { useAction } from '~/composables/useAction'
import {
  buildHyperdriveOrigin,
  parseHyperdriveOrigin,
  SSLMODE_OPTIONS,
  summarizeHyperdriveOrigin,
  userinfoEncodingProblem,
} from '~/utils/hyperdriveOrigin'

vi.stubGlobal('computed', computed)
vi.stubGlobal('reactive', reactive)
vi.stubGlobal('ref', ref)
vi.stubGlobal('useAction', useAction)
vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
vi.stubGlobal('buildHyperdriveOrigin', buildHyperdriveOrigin)
vi.stubGlobal('parseHyperdriveOrigin', parseHyperdriveOrigin)
vi.stubGlobal('SSLMODE_OPTIONS', SSLMODE_OPTIONS)
vi.stubGlobal('summarizeHyperdriveOrigin', summarizeHyperdriveOrigin)
vi.stubGlobal('userinfoEncodingProblem', userinfoEncodingProblem)
vi.stubGlobal('watch', watch)
vi.stubGlobal('consoleApi', vi.fn())

interface BindingExposed {
  binding: (name: string) => Record<string, unknown>
}

describe('validation interaction regressions', () => {
  it('InputBox forwards invalid state and its error id to the slotted control', async () => {
    const wrapper = mount(InputBox, {
      props: { invalid: true, errorId: 'field-error' },
      slots: { default: '<input aria-label="Example">' },
    })
    const input = wrapper.get('input')
    expect(input.attributes('aria-invalid')).toBe('true')
    expect(input.attributes('aria-describedby')).toBe('field-error')

    await wrapper.setProps({ invalid: false })
    expect(input.attributes('aria-invalid')).toBeUndefined()
    expect(input.attributes('aria-describedby')).toBeUndefined()
  })

  it('rate-limit binding fields show inline field errors before parent submit', async () => {
    const wrapper = mount(RuntimeBindingFields, { props: { kind: 'RATELIMIT' } })
    const [namespace, limit] = wrapper.findAll('input')

    await namespace!.setValue('abc')
    await namespace!.trigger('blur')
    expect(wrapper.get('#rb-namespace-error').text()).toContain('numeric namespace ID')
    expect(namespace!.attributes('aria-invalid')).toBe('true')
    expect(namespace!.attributes('aria-describedby')).toBe('rb-namespace-error')

    await limit!.setValue('0')
    await limit!.trigger('blur')
    expect(wrapper.get('#rb-limit-error').text()).toContain('1 to 1,000,000')
    expect(() => (wrapper.vm as unknown as BindingExposed).binding('RATE')).toThrow(
      'numeric namespace ID'
    )
  })

  it('rejects malformed email addresses beside the email field', async () => {
    const wrapper = mount(RuntimeBindingFields, { props: { kind: 'SEND_EMAIL' } })
    await wrapper.get('select').setValue('fixed')
    const recipient = wrapper.get('input[type="email"]')
    await recipient.setValue('not-an-address')
    await recipient.trigger('blur')

    expect(wrapper.get('#rb-recipient-error').text()).toContain('valid destination email')
    expect(recipient.attributes('aria-invalid')).toBe('true')
    expect(() => (wrapper.vm as unknown as BindingExposed).binding('EMAIL')).toThrow(
      'valid destination email'
    )
  })

  it('rejects malformed service JSON beside the textarea', async () => {
    const wrapper = mount(RuntimeBindingFields, { props: { kind: 'SERVICE' } })
    const textarea = wrapper.get('textarea')
    await textarea.setValue('[1]')
    await textarea.trigger('blur')

    expect(wrapper.get('#rb-service-props-error').text()).toContain('JSON object')
    expect(textarea.attributes('aria-describedby')).toBe('rb-service-props-error')
    expect(() => (wrapper.vm as unknown as BindingExposed).binding('SERVICE')).toThrow(
      'JSON object'
    )
  })
  it('keeps a pristine JSON variable form quiet until it is touched or submitted', async () => {
    const wrapper = mount(JsonVariableEditor, {
      props: { values: {} },
      global: { components: { UiButton }, stubs: { UiBadge: true } },
    })
    const add = wrapper.findAll('button').find((button) => button.text() === 'Add JSON variable')!
    await add.trigger('click')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Enter a JSON value')
    expect(wrapper.text()).not.toContain('Use 1–64 letters')

    const apply = wrapper.findAll('button').find((button) => button.text() === 'Apply variable')!
    await apply.trigger('click')
    expect(wrapper.text()).toContain('Enter a JSON value')
    expect(wrapper.text()).toContain('Use 1–64 letters')
    expect(wrapper.emitted('change')).toBeUndefined()
  })

  it('confirms before reloading unsaved JSON variable edits', async () => {
    const confirm = vi.fn().mockReturnValue(false)
    Object.defineProperty(window, 'confirm', { configurable: true, value: confirm })
    const editor = defineComponent({
      emits: ['editing'],
      template: '<button type="button" data-edit @click="$emit(\'editing\', true)">edit</button>',
    })
    const wrapper = mount(WorkerJsonVariables, {
      props: {
        path: '/worker',
        supported: true,
        version: 'version-1',
        values: {},
      },
      global: { components: { JsonVariableEditor: editor, UiButton } },
    })

    await wrapper.get('[data-edit]').trigger('click')
    await wrapper.setProps({ version: 'version-2' })
    const reload = wrapper.findAll('button').find((button) => button.text() === 'Reload variables')!
    await reload.trigger('click')
    expect(confirm).toHaveBeenCalledWith('Reload variables and discard the unsaved JSON edits?')
    expect(wrapper.emitted('reload')).toBeUndefined()

    confirm.mockReturnValue(true)
    await wrapper.setProps({ version: 'version-3' })
    await wrapper.get('[data-edit]').trigger('click')
    await reload.trigger('click')
    expect(wrapper.emitted('reload')).toHaveLength(1)
  })
  it('attaches hyperdrive connection validation to the invalid fields', async () => {
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus')
    const wrapper = mount(HyperdriveConnectionDialog, {
      props: {
        cell: 'cell-1',
        hyperdrive: {
          hyperdrive_id: 'hd-1',
          name: 'database',
          origin: 'postgres://old.example.com:5432/app',
        },
      },
      global: { stubs: { teleport: true } },
      attachTo: document.body,
    })

    const port = wrapper.get('#hyperdrive-port')
    await port.setValue('99999')
    await port.trigger('blur')
    expect(wrapper.get('#hyperdrive-port-error').text()).toContain('1 to 65535')
    expect(wrapper.get('#hyperdrive-port').attributes('aria-invalid')).toBe('true')

    await wrapper.get('form').trigger('submit')
    await wrapper.vm.$nextTick()
    expect(focusSpy).toHaveBeenCalled()
    expect(wrapper.get('#hyperdrive-user-error').text()).toContain('Username is required')
    expect(wrapper.emitted('saved')).toBeUndefined()
    focusSpy.mockRestore()
    wrapper.unmount()
    document.body.innerHTML = ''
  })

  it('keeps a pristine Secrets Store value field quiet until submit', async () => {
    const api = vi.fn()
    vi.stubGlobal('consoleApi', api)
    vi.stubGlobal('definePageMeta', () => undefined)
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('useTeamSelection', () => ({ activeTeam: ref('team-1') }))
    vi.stubGlobal('useLazyAsyncData', () => ({
      data: ref([]),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(),
    }))
    vi.stubGlobal('waitForOp', vi.fn())
    const wrapper = mount(BindingResourcesPage, {
      global: {
        components: { UiButton },
        stubs: {
          CachePurges: true,
          UiSkeleton: true,
          UiDialog: { template: '<div><slot name="title" /><slot /></div>' },
        },
      },
    })

    await wrapper
      .findAll('nav button')
      .find((button) => button.text() === 'Secrets Store')!
      .trigger('click')
    await nextTick()
    await wrapper
      .findAll('header button')
      .find((button) => button.text() === 'Add')!
      .trigger('click')
    await nextTick()
    expect(wrapper.text()).not.toContain('Enter a non-empty secret value')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)

    const inputs = wrapper.findAll('form input')
    await inputs[0]!.setValue('store-1')
    await inputs[1]!.setValue('API_KEY')
    await wrapper.get('form').trigger('submit')
    await nextTick()
    expect(wrapper.text()).toContain('Enter a non-empty secret value')
    expect(wrapper.find('[role="alert"]')!.exists()).toBe(true)
    expect(api).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('binding resources Cancel keeps the dirty-form confirm', () => {
    // close(force = false): a bare `@click="close"` passes the MouseEvent as
    // `force`, which is truthy and discards a dirty draft without asking.
    const src = readFileSync(join(process.cwd(), 'app/pages/binding-resources.vue'), 'utf8')
    expect(src).toContain('function close(force = false)')
    expect(src).not.toMatch(/@(click|close)="close"/)
  })
})
