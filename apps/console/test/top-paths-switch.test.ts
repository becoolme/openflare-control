import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import TopPathsSwitch from '~/components/TopPathsSwitch.vue'
import UiButton from '~/components/ui/Button.vue'
import UiErrorState from '~/components/ui/ErrorState.vue'
import UiDialog from '~/components/ui/Dialog.vue'
import UiToggle from '~/components/ui/Toggle.vue'
import { useAction } from '~/composables/useAction'

enableAutoUnmount(afterEach)

const api = vi.hoisted(() => vi.fn())
vi.mock('~/composables/useConsoleApi', async (original) => ({
  ...(await original<typeof import('~/composables/useConsoleApi')>()),
  consoleApi: api,
}))

const SETTINGS = '/api/v1/teams/team-1/analytics/settings'
let enabled = true
let failPut = false
const puts = () =>
  api.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([, i]) => i.body)

beforeEach(() => {
  enabled = true
  failPut = false
  api.mockReset()
  api.mockImplementation(async (path: string, init?: { method?: string; body?: unknown }) => {
    expect(path).toBe(SETTINGS)
    if (init?.method === 'PUT') {
      if (failPut) throw new Error('plane said no')
      enabled = (init.body as { topPathsEnabled: boolean }).topPathsEnabled
      return { setting: { projectId: 'prj-1', projectName: 'shop', topPathsEnabled: enabled } }
    }
    return {
      projects: [
        { projectId: 'prj-0', projectName: 'other', topPathsEnabled: !enabled },
        { projectId: 'prj-1', projectName: 'shop', topPathsEnabled: enabled },
      ],
    }
  })
  vi.stubGlobal('ref', ref)
  vi.stubGlobal('useAction', useAction)
  vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
})

async function open() {
  const w = mount(TopPathsSwitch, {
    props: { team: 'team-1', project: 'shop' },
    attrs: { 'aria-label': 'Top paths' },
    global: {
      components: { UiButton, UiDialog, UiErrorState, UiToggle },
      stubs: { teleport: true },
    },
  })
  await flushPromises()
  const input = () => w.get('input[role="switch"]').element as HTMLInputElement
  return { w, input }
}

describe('TopPathsSwitch', () => {
  it('shows the setting of its own project', async () => {
    const { w, input } = await open()
    expect(input().checked).toBe(true)
    expect(input().disabled).toBe(false)
    expect(w.get('input').attributes('aria-label')).toBe('Top paths')
  })

  it('asks before turning off, and cancelling keeps it on', async () => {
    const { w, input } = await open()
    await w.get('input').setValue(false)
    expect(w.find('[data-top-paths-confirm]').text()).toContain('deleted and cannot be restored')
    expect(puts()).toEqual([])
    await w.findAll('[data-top-paths-confirm] button')[0]!.trigger('click')
    await flushPromises()
    expect(input().checked).toBe(true)
    expect(puts()).toEqual([])
    expect(w.find('[data-top-paths-confirm]').exists()).toBe(false)
  })

  it('turns off after the confirmation and back on without one', async () => {
    const { w, input } = await open()
    await w.get('input').setValue(false)
    await w.findAll('[data-top-paths-confirm] button')[1]!.trigger('click')
    await flushPromises()
    expect(input().checked).toBe(false)
    await w.get('input').setValue(true)
    await flushPromises()
    expect(input().checked).toBe(true)
    expect(puts()).toEqual([
      { projectId: 'prj-1', topPathsEnabled: false },
      { projectId: 'prj-1', topPathsEnabled: true },
    ])
    expect(w.emitted('changed')).toEqual([[false], [true]])
  })

  it('keeps the dialog open with the error when turning off fails', async () => {
    const { w } = await open()
    failPut = true
    await w.get('input').setValue(false)
    await w.findAll('[data-top-paths-confirm] button')[1]!.trigger('click')
    await flushPromises()
    expect(w.get('[data-top-paths-confirm] [role="alert"]').text()).toContain('plane said no')
    expect(w.emitted('changed')).toBeUndefined()
  })

  it('offers a retry when the setting cannot be loaded', async () => {
    api.mockRejectedValueOnce(new Error('plane is away'))
    const { w, input } = await open()
    expect(w.find('input[role="switch"]').exists()).toBe(false)
    expect(w.get('[role="alert"]').text()).toContain('plane is away')
    await w.get('button').trigger('click')
    await flushPromises()
    expect(input().checked).toBe(true)
  })

  it('falls back to off when turning on fails', async () => {
    enabled = false
    const { w, input } = await open()
    failPut = true
    await w.get('input').setValue(true)
    await flushPromises()
    expect(input().checked).toBe(false)
  })
})
