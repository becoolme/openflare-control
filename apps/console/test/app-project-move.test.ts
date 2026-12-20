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

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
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

  it('clears a failed move error before the confirmation dialog is reopened', async () => {
    api.mockImplementation((path: string) => {
      if (path === '/api/v1/teams/team/projects')
        return Promise.resolve({
          projects: [
            { name: 'source', environments: [{ name: 'production' }] },
            { name: 'target', environments: [{ name: 'staging' }] },
          ],
        })
      if (path === `${props.apiPath}/move`) return Promise.reject(new Error('move failed'))
      return Promise.resolve({})
    })
    const panel = mount(AppProjectMove, {
      props,
      global: { components: { UiButton }, stubs: { teleport: true } },
    })
    await flushPromises()

    const [project] = panel.findAll('form select')
    await project!.setValue('target')
    await flushPromises()
    await panel.get('form').trigger('submit')
    await flushPromises()
    const confirm = panel
      .get('.dlg')
      .findAll('button')
      .find((button) => button.text().trim() === 'Move app')!
    await confirm.trigger('click')
    await flushPromises()

    expect(panel.get('.dlg').find('[role="alert"]').text()).toContain('move failed')

    const cancel = panel
      .get('.dlg')
      .findAll('button')
      .find((button) => button.text().trim() === 'Cancel')!
    await cancel.trigger('click')
    await flushPromises()
    expect(panel.find('.dlg').exists()).toBe(false)

    await panel.get('form').trigger('submit')
    await flushPromises()
    expect(panel.get('.dlg').find('[role="alert"]').exists()).toBe(false)
  })

  it('ignores a late project list response for a previous team', async () => {
    const first = deferred<unknown>()
    api.mockImplementation((path: string) => {
      if (path === '/api/v1/teams/team/projects') return first.promise
      if (path === '/api/v1/teams/other/projects')
        return Promise.resolve({
          projects: [{ name: 'new-team-project', environments: [{ name: 'production' }] }],
        })
      return Promise.resolve({})
    })
    const panel = mount(AppProjectMove, {
      props,
      global: { components: { UiButton }, stubs: { teleport: true } },
    })
    await flushPromises()

    await panel.setProps({ teamId: 'other' })
    await flushPromises()

    const projectValues = () =>
      panel
        .findAll('form select')[0]!
        .findAll('option')
        .map((option) => option.attributes('value'))
    expect(projectValues()).toContain('new-team-project')

    first.resolve({
      projects: [{ name: 'stale-team-project', environments: [{ name: 'production' }] }],
    })
    await flushPromises()
    expect(projectValues()).toContain('new-team-project')
    expect(projectValues()).not.toContain('stale-team-project')
  })

  it('clears project options when the team becomes empty', async () => {
    const second = deferred<unknown>()
    api.mockImplementation((path: string) => {
      if (path === '/api/v1/teams/team/projects')
        return Promise.resolve({
          projects: [{ name: 'old-team-project', environments: [{ name: 'production' }] }],
        })
      if (path === '/api/v1/teams/other/projects') return second.promise
      return Promise.resolve({})
    })
    const panel = mount(AppProjectMove, {
      props,
      global: { components: { UiButton }, stubs: { teleport: true } },
    })
    await flushPromises()
    const projectValues = () =>
      panel
        .findAll('form select')[0]!
        .findAll('option')
        .map((option) => option.attributes('value'))
    expect(projectValues()).toContain('old-team-project')

    await panel.setProps({ teamId: 'other' })
    await flushPromises()
    expect(panel.find('[role="status"]').exists()).toBe(true)
    await panel.setProps({ teamId: '' })
    await flushPromises()

    expect(panel.find('[role="status"]').exists()).toBe(false)
    expect(projectValues()).toEqual(['source'])

    second.resolve({
      projects: [{ name: 'stale-team-project', environments: [{ name: 'production' }] }],
    })
    await flushPromises()
    expect(projectValues()).toEqual(['source'])
  })

  it('ignores a late project list failure for a previous team', async () => {
    const first = deferred<unknown>()
    api.mockImplementation((path: string) => {
      if (path === '/api/v1/teams/team/projects') return first.promise
      if (path === '/api/v1/teams/other/projects')
        return Promise.resolve({
          projects: [{ name: 'new-team-project', environments: [{ name: 'production' }] }],
        })
      return Promise.resolve({})
    })
    const panel = mount(AppProjectMove, {
      props,
      global: { components: { UiButton }, stubs: { teleport: true } },
    })
    await flushPromises()

    await panel.setProps({ teamId: 'other' })
    await flushPromises()
    expect(panel.text()).toContain('new-team-project')

    first.reject(new Error('stale failure'))
    await flushPromises()
    expect(panel.text()).toContain('new-team-project')
    expect(panel.text()).not.toContain('stale failure')
  })

  it('keeps the latest project list request pending when an older request settles', async () => {
    const first = deferred<unknown>()
    const second = deferred<unknown>()
    api.mockImplementation((path: string) => {
      if (path === '/api/v1/teams/team/projects') return first.promise
      if (path === '/api/v1/teams/other/projects') return second.promise
      return Promise.resolve({})
    })
    const panel = mount(AppProjectMove, {
      props,
      global: { components: { UiButton }, stubs: { teleport: true } },
    })
    await flushPromises()

    await panel.setProps({ teamId: 'other' })
    await flushPromises()
    first.resolve({
      projects: [{ name: 'stale-team-project', environments: [{ name: 'production' }] }],
    })
    await flushPromises()

    expect(panel.find('[role="status"]').exists()).toBe(true)
    expect(panel.text()).not.toContain('stale-team-project')

    second.resolve({
      projects: [{ name: 'new-team-project', environments: [{ name: 'production' }] }],
    })
    await flushPromises()
    expect(panel.find('[role="status"]').exists()).toBe(false)
    expect(panel.text()).toContain('new-team-project')
    expect(panel.text()).not.toContain('stale-team-project')
  })
})
