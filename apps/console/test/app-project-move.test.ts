import { flushPromises, mount } from '@vue/test-utils'
import { computed, onMounted, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AppProjectMove from '~/components/AppProjectMove.vue'
import UiButton from '~/components/ui/Button.vue'
import { useAction } from '~/composables/useAction'

const api = vi.fn()
const toastOk = vi.fn()
const toastErr = vi.fn()
const props = {
  apiPath: '/api/v1/cells/local/teams/team/containers/api',
  teamId: 'team',
  name: 'api',
  projectName: 'source',
  environmentName: 'production',
}

beforeEach(() => {
  api.mockReset()
  toastOk.mockReset()
  toastErr.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    onMounted,
    consoleApi: api,
    useAction,
    useToasts: () => ({ ok: toastOk, err: toastErr }),
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

describe('AppProjectMove', () => {
  it('moves to an existing project environment only after confirmation', async () => {
    api.mockImplementation((path: string) =>
      Promise.resolve(
        path === '/api/v1/teams/team/projects'
          ? {
              projects: [
                { name: 'source', environments: [{ name: 'production' }] },
                { name: 'target', environments: [{ name: 'staging' }, { name: 'canary' }] },
              ],
            }
          : {}
      )
    )
    const panel = mount(AppProjectMove, {
      props,
      global: { components: { UiButton }, stubs: { teleport: true } },
    })
    await flushPromises()

    const [project, environment] = panel.findAll('form select')
    expect((project!.element as HTMLSelectElement).value).toBe('source')
    expect((environment!.element as HTMLSelectElement).value).toBe('production')
    expect(panel.findAll('form input')).toHaveLength(0)

    await project!.setValue('target')
    await flushPromises()
    await panel.get('form').trigger('submit')
    await flushPromises()

    expect(
      api.mock.calls.some(
        ([path, call]) =>
          path === `${props.apiPath}/move` &&
          (call as { method?: string } | undefined)?.method === 'POST'
      )
    ).toBe(false)
    expect(panel.text()).toContain('Move api?')
    const dialog = panel.get('.dlg')
    const confirm = dialog.findAll('button').find((button) => button.text().trim() === 'Move app')!
    await confirm.trigger('click')
    await flushPromises()

    expect(api).toHaveBeenCalledWith(`${props.apiPath}/move`, {
      method: 'POST',
      body: { project: 'target', environment: 'staging' },
    })
    expect(toastOk).toHaveBeenCalledWith('App moved to target/staging')
  })
})
