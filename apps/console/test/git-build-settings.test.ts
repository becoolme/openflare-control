import { flushPromises, mount } from '@vue/test-utils'
import { computed, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import GitBuildSettings from '~/components/GitBuildSettings.vue'
import GitBuildVariables from '~/components/GitBuildVariables.vue'
import UiButton from '~/components/ui/Button.vue'
import UiErrorState from '~/components/ui/ErrorState.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'
import { ConsoleApiError, type GitBuildVariable } from '~/composables/useConsoleApi'

const PATH = '/api/v1/cells/cell-1/teams/team-1/workers/api/git-deploy/build-environment'
const api = vi.fn()

type Call = {
  method?: string
  headers?: Record<string, string>
  body?: GitBuildVariable[]
}

function mountSettings(expand = false) {
  return mount(GitBuildSettings, {
    props: { cell: 'cell-1', team: 'team-1', worker: 'api', expand },
    global: {
      components: { UiButton, UiErrorState, UiErrorInline, GitBuildVariables },
      stubs: { UiIcon: true, teleport: true },
    },
  })
}

function button(wrapper: ReturnType<typeof mountSettings>, text: string) {
  return wrapper.findAll('button').find((b) => b.text().includes(text))!
}

beforeEach(() => {
  api.mockReset()
  for (const [name, value] of Object.entries({ computed, ref, watch, consoleApi: api }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

describe('GitBuildSettings 412 recovery', () => {
  it('refreshes the revision token on 412, keeps typed edits, and saves on re-confirm', async () => {
    let rev = 'rev-1'
    let rows: GitBuildVariable[] = [{ name: 'MODE', value: 'stable', secret: false }]
    let puts = 0
    api.mockImplementation(async (path: string, call: Call = {}) => {
      expect(path).toBe(PATH)
      if (!call.method) return { revision: rev, variables: rows.map((v) => ({ ...v })) }
      puts++
      if (puts === 1) {
        // Someone else saved first: the stored revision moved on.
        rev = 'rev-2'
        rows = [{ name: 'MODE', value: 'other', secret: false }]
        throw new ConsoleApiError(412, 'Build environment changed. Reload before saving.')
      }
      expect(call.headers).toEqual({ 'If-Match': '"rev-2"' })
      rows = (call.body ?? []).map((v) => ({ ...v }))
      rev = 'rev-3'
      return { revision: rev, variables: rows.map((v) => ({ ...v })) }
    })
    const wrapper = mountSettings()
    await button(wrapper, 'Reload').trigger('click')
    await flushPromises()
    const value = wrapper.get('textarea[aria-label="Build variable value"]')
    await value.setValue('mine')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    const conflict = wrapper.get('[data-test="git-build-conflict"]')
    expect(conflict.text()).toContain('Build environment changed')
    expect(conflict.text()).toContain('edits were kept')
    // The typed edit survives the conflict refresh (only the token moved).
    expect(
      (wrapper.get('textarea[aria-label="Build variable value"]').element as HTMLTextAreaElement)
        .value
    ).toBe('mine')

    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(puts).toBe(2)
    expect(rows).toEqual([{ name: 'MODE', value: 'mine', secret: false }])
    expect(wrapper.find('[data-test="git-build-conflict"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Saved for new builds')
    expect(wrapper.emitted('saved')).toHaveLength(1)
  })

  it('asks in an alert dialog before reloading dirty build settings', async () => {
    let gets = 0
    api.mockImplementation(async () => {
      gets++
      return { revision: 'rev-1', variables: [{ name: 'MODE', value: 'stable', secret: false }] }
    })
    const wrapper = mountSettings(true)
    await flushPromises()
    expect(gets).toBe(1)
    await wrapper.get('textarea[aria-label="Build variable value"]').setValue('beta')
    const alertDialog = () => wrapper.get('[role="alertdialog"]')
    const dialogButton = (text: string) =>
      alertDialog()
        .findAll('button')
        .find((button) => button.text() === text)!

    await button(wrapper, 'Reload').trigger('click')
    await flushPromises()
    expect(gets).toBe(1)
    expect(alertDialog().text()).toContain('Discard unsaved changes?')
    expect(alertDialog().text()).toContain(
      'Reload build variables and discard the unsaved changes?'
    )
    await dialogButton('Cancel').trigger('click')
    await flushPromises()
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
    expect(gets).toBe(1)
    expect(
      (wrapper.get('textarea[aria-label="Build variable value"]').element as HTMLTextAreaElement)
        .value
    ).toBe('beta')

    await button(wrapper, 'Reload').trigger('click')
    await flushPromises()
    await dialogButton('Reload').trigger('click')
    await flushPromises()
    expect(gets).toBe(2)
    expect(
      (wrapper.get('textarea[aria-label="Build variable value"]').element as HTMLTextAreaElement)
        .value
    ).toBe('stable')
  })

  it('opens and loads when the settings hash link asks for build variables', async () => {
    api.mockResolvedValue({ revision: 'rev-1', variables: [] })
    const wrapper = mountSettings()
    expect((wrapper.element as HTMLDetailsElement).open).toBe(false)

    const scrollIntoView = vi.fn()
    Object.defineProperty(wrapper.element, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })
    await wrapper.setProps({ expand: true })
    await flushPromises()

    expect((wrapper.element as HTMLDetailsElement).open).toBe(true)
    expect(api).toHaveBeenCalledTimes(1)
    expect(api).toHaveBeenCalledWith(PATH, {})
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' })
  })

  it('opens on initial mount when the settings URL already targets build variables', async () => {
    api.mockResolvedValue({ revision: 'rev-1', variables: [] })
    const wrapper = mountSettings(true)
    const scrollIntoView = vi.fn()
    Object.defineProperty(wrapper.element, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })
    await flushPromises()

    expect((wrapper.element as HTMLDetailsElement).open).toBe(true)
    expect(api).toHaveBeenCalledTimes(1)
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' })
  })

  it('drops the revision token when the post-412 refresh fails, so Save cannot dead-loop', async () => {
    let gets = 0
    api.mockImplementation(async (_path: string, call: Call = {}) => {
      if (!call.method) {
        gets++
        if (gets === 1)
          return {
            revision: 'rev-1',
            variables: [{ name: 'MODE', value: 'stable', secret: false }],
          }
        throw new Error('latest unavailable')
      }
      throw new ConsoleApiError(412, 'Build environment changed. Reload before saving.')
    })
    const wrapper = mountSettings()
    await button(wrapper, 'Reload').trigger('click')
    await flushPromises()
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    const conflict = wrapper.get('[data-test="git-build-conflict"]')
    expect(conflict.text()).toContain('could not be loaded')
    const save = button(wrapper, 'Save build settings')
    expect((save.element as HTMLButtonElement).disabled).toBe(true)
  })
})
