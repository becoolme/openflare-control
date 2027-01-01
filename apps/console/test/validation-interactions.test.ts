import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, h, nextTick, reactive, ref, watch } from 'vue'
import RuntimeBindingFields from '~/components/RuntimeBindingFields.vue'
import TeamMonthlyUsage from '~/components/TeamMonthlyUsage.vue'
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

const toastOk = vi.fn()
const toastErr = vi.fn()
const consoleApiMock = vi.fn()

vi.stubGlobal('computed', computed)
vi.stubGlobal('reactive', reactive)
vi.stubGlobal('ref', ref)
vi.stubGlobal('useAction', useAction)
vi.stubGlobal('useToasts', () => ({ ok: toastOk, err: toastErr }))
vi.stubGlobal('buildHyperdriveOrigin', buildHyperdriveOrigin)
vi.stubGlobal('parseHyperdriveOrigin', parseHyperdriveOrigin)
vi.stubGlobal('SSLMODE_OPTIONS', SSLMODE_OPTIONS)
vi.stubGlobal('summarizeHyperdriveOrigin', summarizeHyperdriveOrigin)
vi.stubGlobal('userinfoEncodingProblem', userinfoEncodingProblem)
vi.stubGlobal('watch', watch)
vi.stubGlobal('consoleApi', consoleApiMock)
vi.stubGlobal('useLazyAsyncData', (_key: unknown, fetcher: () => Promise<unknown>) => {
  const data = ref<unknown>(null)
  const status = ref('pending')
  const error = ref<Error | null>(null)
  const refresh = async () => {
    status.value = 'pending'
    try {
      data.value = await fetcher()
      status.value = 'success'
      error.value = null
    } catch (e) {
      error.value = e as Error
      status.value = 'error'
    }
  }
  void refresh()
  return { data, status, error, refresh }
})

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
    const namespaceError = `${namespace!.attributes('id')}-error`
    expect(wrapper.get(`[id="${namespaceError}"]`).text()).toContain('numeric namespace ID')
    expect(namespace!.attributes('aria-invalid')).toBe('true')
    expect(namespace!.attributes('aria-describedby')).toBe(namespaceError)

    await limit!.setValue('0')
    await limit!.trigger('blur')
    expect(wrapper.get(`[id="${limit!.attributes('id')}-error"]`).text()).toContain(
      '1 to 1,000,000'
    )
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

    expect(wrapper.get(`[id="${recipient.attributes('id')}-error"]`).text()).toContain(
      'valid destination email'
    )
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

    const propsError = `${textarea.attributes('id')}-error`
    expect(wrapper.get(`[id="${propsError}"]`).text()).toContain('JSON object')
    expect(textarea.attributes('aria-describedby')).toBe(propsError)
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
    expect(wrapper.emitted('dirty')?.at(-1)).toEqual([false])
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Enter a JSON value')
    expect(wrapper.text()).not.toContain('Use 1–64 letters')

    const apply = wrapper.findAll('button').find((button) => button.text() === 'Apply variable')!
    await apply.trigger('click')
    expect(wrapper.text()).toContain('Enter a JSON value')
    expect(wrapper.text()).toContain('Use 1–64 letters')
    expect(wrapper.emitted('change')).toBeUndefined()
    expect(wrapper.emitted('dirty')?.at(-1)).toEqual([false])
  })

  it('confirms in an alert dialog before reloading unsaved JSON variable edits', async () => {
    const editor = defineComponent({
      emits: ['editing', 'dirty'],
      template:
        '<button type="button" data-edit @click="$emit(\'editing\', true); $emit(\'dirty\', true)">edit</button>',
    })
    const wrapper = mount(WorkerJsonVariables, {
      props: {
        path: '/worker',
        supported: true,
        version: 'version-1',
        values: {},
      },
      global: {
        components: { JsonVariableEditor: editor, UiButton },
        stubs: { teleport: true },
      },
    })
    const alertDialog = () => wrapper.get('[role="alertdialog"]')
    const dialogButton = (text: string) =>
      alertDialog()
        .findAll('button')
        .find((button) => button.text() === text)!

    await wrapper.get('[data-edit]').trigger('click')
    await wrapper.setProps({ version: 'version-2' })
    const reload = wrapper.findAll('button').find((button) => button.text() === 'Reload variables')!
    await reload.trigger('click')
    await flushPromises()
    expect(alertDialog().text()).toContain('Discard unsaved changes?')
    expect(alertDialog().text()).toContain('Reloading discards the unsaved JSON edits.')
    expect(wrapper.emitted('reload')).toBeUndefined()
    await dialogButton('Cancel').trigger('click')
    await flushPromises()
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
    expect(wrapper.emitted('reload')).toBeUndefined()

    await wrapper.setProps({ version: 'version-3' })
    await wrapper.get('[data-edit]').trigger('click')
    await reload.trigger('click')
    await flushPromises()
    await dialogButton('Reload variables').trigger('click')
    await flushPromises()
    expect(wrapper.emitted('reload')).toHaveLength(1)
  })
  it('treats reverted JSON variable edits as clean when reloading', async () => {
    const editor = defineComponent({
      emits: ['change', 'editing'],
      template: `
        <button type="button" data-dirty @click="$emit('change', { FEATURES: false })">dirty</button>
        <button type="button" data-clean @click="$emit('change', { FEATURES: true })">clean</button>`,
    })
    const wrapper = mount(WorkerJsonVariables, {
      props: {
        path: '/worker',
        supported: true,
        version: 'version-1',
        values: { FEATURES: true },
      },
      global: { components: { JsonVariableEditor: editor, UiButton } },
    })

    await wrapper.get('[data-dirty]').trigger('click')
    await wrapper.get('[data-clean]').trigger('click')
    await wrapper.setProps({ version: 'version-2' })
    const reload = wrapper.findAll('button').find((button) => button.text() === 'Reload variables')!
    await reload.trigger('click')

    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
    expect(wrapper.emitted('reload')).toHaveLength(1)
    wrapper.unmount()
  })

  it('toasts and notes the revision beside the button when JSON variables deploy', async () => {
    consoleApiMock.mockReset()
    toastOk.mockClear()
    consoleApiMock.mockResolvedValue({ versionId: 'version-2', revision: 7 })
    const editor = defineComponent({
      emits: ['change', 'editing'],
      template:
        '<button type="button" data-change @click="$emit(\'change\', { FEATURES: false })">change</button>',
    })
    const wrapper = mount(WorkerJsonVariables, {
      props: { path: '/worker', supported: true, version: 'version-1', values: {} },
      global: { components: { JsonVariableEditor: editor, UiButton } },
    })
    await wrapper.get('[data-change]').trigger('click')
    const deploy = wrapper.findAll('button').find((b) => b.text() === 'Deploy changes')!
    await deploy.trigger('click')
    await flushPromises()

    expect(consoleApiMock).toHaveBeenCalledWith('/worker/json-vars', {
      method: 'POST',
      body: { baseVersionId: 'version-1', jsonVars: { FEATURES: false }, activate: true },
    })
    expect(wrapper.emitted('saved')).toEqual([[7]])
    expect(toastOk).toHaveBeenCalledWith('JSON variables deployed — revision 7')
    expect(wrapper.text()).toContain('JSON variables deployed')
    expect(wrapper.text()).toContain('revision 7')

    // The parent refresh after the deploy must not clear the inline note.
    await wrapper.setProps({ version: 'version-2', values: { FEATURES: false } })
    await flushPromises()
    expect(wrapper.text()).toContain('revision 7')
  })

  it('reports quota saves and no-op saves instead of closing silently', async () => {
    consoleApiMock.mockReset()
    const limits: Record<string, string | null> = {
      requestsMonth: '100',
      cpuMsMonth: null,
      workersMax: '5',
    }
    const usage = () => ({
      teamId: 'team-1',
      month: '2026-12',
      requests: { used: '10', limit: limits.requestsMonth, status: 'below' },
      cpuMs: { used: null, limit: limits.cpuMsMonth, status: null },
      currentWorkers: { used: '1', limit: limits.workersMax, status: 'below' },
      workers: [],
      subrequests: {},
    })
    let patchGate: Promise<void> | null = null
    let releasePatch: (() => void) | null = null
    consoleApiMock.mockImplementation(
      async (
        path: string,
        opts?: { method?: string; body?: { quotas?: Record<string, number> } }
      ) => {
        if (path.includes('/usage?month=')) return usage()
        if (opts?.method === 'PATCH') {
          const apply = () => {
            for (const [key, value] of Object.entries(opts.body?.quotas ?? {}))
              limits[key] = String(value)
            return {}
          }
          if (!patchGate) return apply()
          const gate = patchGate
          patchGate = null
          await gate
          return apply()
        }
        throw new Error('unexpected ' + path)
      }
    )
    const NumStub = defineComponent({
      props: { value: { type: String, default: undefined }, kind: { type: String, default: '' } },
      setup(props) {
        return () => h('span', {}, String(props.value ?? '—'))
      },
    })
    const BadgeStub = defineComponent({
      setup(_, { slots }) {
        return () => h('span', {}, slots.default?.())
      },
    })
    const wrapper = mount(TeamMonthlyUsage, {
      props: { team: 'team-1', canEdit: true },
      global: {
        components: { UiButton, UiNum: NumStub, UiBadge: BadgeStub },
        stubs: { UiSkeleton: true },
      },
    })
    await flushPromises()
    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Edit thresholds')!
      .trigger('click')

    // Saving with nothing changed says so, sends no PATCH, and stays open.
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toBe('No changes to save.')
    expect(consoleApiMock.mock.calls.some(([, opts]) => opts?.method === 'PATCH')).toBe(false)
    expect(wrapper.find('form').exists()).toBe(true)

    // An invalid value replaces that outcome with the field error instead
    // of leaving the stale "No changes" note on screen.
    await wrapper.get('#tmu-requestsMonth').setValue('abc')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Enter a valid whole number for Requests')
    expect(wrapper.find('[role="status"]').exists()).toBe(false)
    expect(consoleApiMock.mock.calls.some(([, opts]) => opts?.method === 'PATCH')).toBe(false)

    // A real change PATCHes; while it is in flight the button says so.
    patchGate = new Promise<void>((resolve) => {
      releasePatch = resolve
    })
    await wrapper.get('#tmu-requestsMonth').setValue('200')
    const submitting = wrapper.get('form').trigger('submit')
    await nextTick()
    await flushPromises()
    const savingButton = wrapper.findAll('button').find((b) => b.text().includes('Saving'))!
    expect(savingButton).toBeDefined()
    expect(savingButton.attributes('disabled')).toBeDefined()

    releasePatch!()
    await submitting
    await flushPromises()
    const patch = consoleApiMock.mock.calls.find(([, opts]) => opts?.method === 'PATCH')!
    expect(patch[1].body).toEqual({ quotas: { requestsMonth: 200 } })
    expect(wrapper.find('form').exists()).toBe(false)
    expect(wrapper.get('[role="status"]').text()).toBe('Thresholds saved.')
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

    const secretsSection = () =>
      wrapper
        .findAll('section.binding-section')
        .find((candidate) => candidate.get('h2').text() === 'Secrets Store')!
    await secretsSection()
      .findAll('button')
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
