import { flushPromises, mount } from '@vue/test-utils'
import { computed, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ContainerBuildSettings from '~/components/ContainerBuildSettings.vue'
import GitBuildVariables from '~/components/GitBuildVariables.vue'
import UiButton from '~/components/ui/Button.vue'
import { ConsoleApiError, type GitBuildVariable } from '~/composables/useConsoleApi'

const apiPath = '/api/v1/cells/cell-1/teams/team-1/containers/api'
const envPath = apiPath + '/build-environment'
const api = vi.fn()
const principal = ref<{ kind: 'admin' | 'member'; login: string } | null>({
  kind: 'admin',
  login: 'admin',
})

const global = {
  components: { UiButton, GitBuildVariables },
  stubs: { UiIcon: true, teleport: true },
}

type PutCall = {
  method?: string
  headers?: Record<string, string>
  body?: { variables: GitBuildVariable[] }
}

function mountSettings(props: Record<string, unknown> = {}) {
  return mount(ContainerBuildSettings, {
    props: { apiPath, teamId: 'team-1', ...props },
    global,
  })
}

/** A plane stand-in: reads serve `server` state (secret values stripped, as
 *  the plane serves them) and writes check If-Match against its revision. */
function servePlane(
  initial: GitBuildVariable[],
  options: {
    onPut?: (call: PutCall, attempt: number) => GitBuildVariable[]
    identityRole?: string
  } = {}
) {
  let server = initial.map((v) => ({ ...v }))
  let rev = 'rev-1'
  let puts = 0
  const publicRows = (rows: GitBuildVariable[]) =>
    rows.map((v) => (v.secret ? { name: v.name, secret: true } : { ...v }))
  api.mockImplementation(async (path: string, call: PutCall = {}) => {
    if (path === '/api/v1/identity/workers')
      return {
        workers: [],
        teams: [{ teamId: 'team-1', role: options.identityRole ?? 'deployer' }],
      }
    if (path === envPath && !call.method) return { revision: rev, variables: publicRows(server) }
    if (path === envPath && call.method === 'PUT') {
      puts++
      if (options.onPut) server = options.onPut(call, puts)
      else if (call.headers?.['If-Match'] !== `"${rev}"`)
        throw new ConsoleApiError(412, 'Build environment changed. Reload before saving.')
      else server = (call.body?.variables ?? []).map((v) => ({ ...v }))
      rev = `rev-${puts + 1}`
      return { revision: rev, variables: publicRows(server) }
    }
    throw new Error('unexpected ' + path)
  })
  return {
    rows: () => server,
    revision: () => rev,
    putCalls: () =>
      api.mock.calls.filter(([p, c]) => p === envPath && (c as PutCall)?.method === 'PUT') as [
        string,
        PutCall,
      ][],
  }
}

function button(wrapper: ReturnType<typeof mountSettings>, text: string) {
  return wrapper.findAll('button').find((b) => b.text().includes(text))!
}

beforeEach(() => {
  api.mockReset()
  principal.value = { kind: 'admin', login: 'admin' }
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    consoleApi: api,
    useConsoleAuth: () => ({
      principal,
      legacyBasicAuth: ref(false),
      enrollmentRequired: ref(false),
      loaded: ref(true),
      refresh: vi.fn(),
      signOut: vi.fn(),
    }),
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

describe('ContainerBuildSettings', () => {
  const stored: GitBuildVariable[] = [
    { name: 'NPM_TOKEN', secret: true },
    { name: 'RELEASE_CHANNEL', secret: false, value: 'stable' },
  ]

  it('explains that a build-argument/secret name collision is enforced at enqueue', async () => {
    servePlane(stored)
    const wrapper = mountSettings()
    await flushPromises()
    const text = wrapper.text().replace(/\s+/g, ' ')
    expect(text).toContain('rejected when the build is enqueued')
    expect(text).toContain('OF_BUILD_ARG_SECRET_COLLISION')
    expect(text).toContain('not when these entries are saved')
  })

  it('lists entries and never renders or prefills a stored secret value', async () => {
    servePlane(stored)
    const wrapper = mountSettings()
    await flushPromises()
    expect(api.mock.calls[0]![0]).toBe(envPath)
    const names = wrapper.findAll('input[aria-label="Build variable name"]')
    expect(names.map((i) => (i.element as HTMLInputElement).value)).toEqual([
      'NPM_TOKEN',
      'RELEASE_CHANNEL',
    ])
    // The stored secret has no value to show: empty field, stored placeholder,
    // and its name cannot be renamed without entering a new value.
    const secretValue = wrapper.findAll('textarea[aria-label="Build variable value"]')[0]!
    expect((secretValue.element as HTMLTextAreaElement).value).toBe('')
    expect(secretValue.attributes('placeholder')).toBe('Stored secret')
    expect(names[0]!.attributes('readonly')).toBeDefined()
    const secretBox = wrapper.findAll('input[aria-label="Build secret"]')[0]!
    expect((secretBox.element as HTMLInputElement).checked).toBe(true)
    expect((secretBox.element as HTMLInputElement).disabled).toBe(true)
    const channel = wrapper.findAll('textarea[aria-label="Build variable value"]')[1]!
    expect((channel.element as HTMLTextAreaElement).value).toBe('stable')
  })

  it('confirms in an alert dialog before reloading unsaved build-variable edits', async () => {
    servePlane(stored)
    const wrapper = mountSettings()
    await flushPromises()
    const value = wrapper.findAll('textarea[aria-label="Build variable value"]')[1]!
    await value.setValue('beta')
    const reads = () =>
      api.mock.calls.filter(
        ([path, call]) => path === envPath && !(call as PutCall | undefined)?.method
      ).length
    const readsBefore = reads()
    const alertDialog = () => wrapper.get('[role="alertdialog"]')
    const dialogButton = (text: string) =>
      alertDialog()
        .findAll('button')
        .find((candidate) => candidate.text() === text)!

    await button(wrapper, 'Reload').trigger('click')
    await flushPromises()
    expect(reads()).toBe(readsBefore)
    expect(alertDialog().text()).toContain('Discard unsaved changes?')
    expect(alertDialog().text()).toContain('discards the unsaved build variable changes')
    expect(
      (
        wrapper.findAll('textarea[aria-label="Build variable value"]')[1]!
          .element as HTMLTextAreaElement
      ).value
    ).toBe('beta')

    await dialogButton('Cancel').trigger('click')
    await flushPromises()
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
    expect(reads()).toBe(readsBefore)
    expect(
      (
        wrapper.findAll('textarea[aria-label="Build variable value"]')[1]!
          .element as HTMLTextAreaElement
      ).value
    ).toBe('beta')

    await button(wrapper, 'Reload').trigger('click')
    await flushPromises()
    await dialogButton('Reload').trigger('click')
    await flushPromises()
    expect(
      (
        wrapper.findAll('textarea[aria-label="Build variable value"]')[1]!
          .element as HTMLTextAreaElement
      ).value
    ).toBe('stable')
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
  })

  it('adds an entry, marks it secret and saves it behind If-Match', async () => {
    const plane = servePlane([])
    const wrapper = mountSettings()
    await flushPromises()
    expect(wrapper.text()).toContain('No build variables.')
    await button(wrapper, 'Add build variable').trigger('click')
    await wrapper.get('input[aria-label="Build variable name"]').setValue('DEPLOY_TOKEN')
    await wrapper.get('textarea[aria-label="Build variable value"]').setValue('s3cret-value')
    await wrapper.get('input[aria-label="Build secret"]').setValue(true)
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    const puts = plane.putCalls()
    expect(puts).toHaveLength(1)
    expect(puts[0]![1].headers).toEqual({ 'If-Match': '"rev-1"' })
    expect(puts[0]![1].body).toEqual({
      variables: [{ name: 'DEPLOY_TOKEN', value: 's3cret-value', secret: true }],
    })
    expect(wrapper.text()).toContain('Saved for new builds')
    // The plane answers without the secret value, so the field is blank again.
    const after = wrapper.get('textarea[aria-label="Build variable value"]')
    expect((after.element as HTMLTextAreaElement).value).toBe('')
    expect(after.attributes('placeholder')).toBe('Stored secret')
  })

  it('edits a value, keeps a stored secret by omitting its value, then replaces it', async () => {
    const plane = servePlane(stored)
    const wrapper = mountSettings()
    await flushPromises()
    const channel = wrapper.findAll('textarea[aria-label="Build variable value"]')[1]!
    await channel.setValue('beta')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    const [first] = plane.putCalls()
    expect(first![1].headers).toEqual({ 'If-Match': '"rev-1"' })
    const firstBody = first![1].body!.variables
    expect(firstBody).toHaveLength(2)
    // No `value` key at all: an empty string would overwrite the stored secret.
    expect(firstBody[0]).toEqual({ name: 'NPM_TOKEN', secret: true })
    expect('value' in firstBody[0]!).toBe(false)
    expect(firstBody[1]).toEqual({ name: 'RELEASE_CHANNEL', secret: false, value: 'beta' })

    // Entering a value for the stored secret replaces it on the next save.
    const secretValue = wrapper.findAll('textarea[aria-label="Build variable value"]')[0]!
    await secretValue.setValue('rotated-token')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    const [, second] = plane.putCalls()
    expect(second![1].headers).toEqual({ 'If-Match': '"rev-2"' })
    expect(second![1].body!.variables[0]).toEqual({
      name: 'NPM_TOKEN',
      secret: true,
      value: 'rotated-token',
    })
  })

  it('deletes an entry by omitting it from the saved set', async () => {
    const plane = servePlane(stored)
    const wrapper = mountSettings()
    await flushPromises()
    const remove = wrapper
      .findAll('.build-var')
      .find(
        (row) =>
          (row.get('textarea[aria-label="Build variable value"]').element as HTMLTextAreaElement)
            .value === 'stable'
      )!
    await remove
      .findAll('button')
      .find((b) => b.text() === 'Remove')!
      .trigger('click')
    // The row holds a typed value, so removal needs the second click.
    await remove
      .findAll('button')
      .find((b) => b.text() === 'Confirm remove')!
      .trigger('click')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(plane.putCalls()[0]![1].body).toEqual({
      variables: [{ name: 'NPM_TOKEN', secret: true }],
    })
    expect(wrapper.text()).not.toContain('RELEASE_CHANNEL')
    expect(plane.rows()).toEqual([{ name: 'NPM_TOKEN', secret: true }])
  })

  it('reloads on a 412 revision conflict and shows the conflict', async () => {
    let getCount = 0
    let putAttempts = 0
    let rev = 'rev-1'
    let rows: GitBuildVariable[] = [{ name: 'RELEASE_CHANNEL', secret: false, value: 'stable' }]
    api.mockImplementation(async (path: string, call: PutCall = {}) => {
      if (path === '/api/v1/identity/workers')
        return { workers: [], teams: [{ teamId: 'team-1', role: 'deployer' }] }
      if (path === envPath && !call.method) {
        getCount++
        return { revision: rev, variables: rows.map((v) => ({ ...v })) }
      }
      if (path === envPath && call.method === 'PUT') {
        putAttempts++
        if (putAttempts === 1) {
          // Someone else saved first: the stored value moved on.
          rows = [{ name: 'RELEASE_CHANNEL', secret: false, value: 'beta' }]
          rev = 'rev-2'
          throw new ConsoleApiError(412, 'Build environment changed. Reload before saving.')
        }
        expect(call.headers).toEqual({ 'If-Match': '"rev-2"' })
        rows = (call.body?.variables ?? []).map((v) => ({ ...v }))
        rev = 'rev-3'
        return { revision: rev, variables: rows.map((v) => ({ ...v })) }
      }
      throw new Error('unexpected ' + path)
    })
    const wrapper = mountSettings()
    await flushPromises()
    await wrapper.get('textarea[aria-label="Build variable value"]').setValue('gamma')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    const conflict = wrapper.get('[data-test="build-environment-conflict"]')
    expect(conflict.text()).toContain('Build environment changed. Reload before saving.')
    expect(conflict.text()).toContain('reloaded')
    expect(getCount).toBe(2)
    // The local edit is gone; the reloaded value is what a retry would send.
    const reloaded = wrapper.get('textarea[aria-label="Build variable value"]')
    expect((reloaded.element as HTMLTextAreaElement).value).toBe('beta')

    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(putAttempts).toBe(2)
    expect(wrapper.text()).toContain('Saved for new builds')
  })

  it('is read-only for a viewer member and sends no write', async () => {
    principal.value = { kind: 'member', login: 'viewer1' }
    const plane = servePlane(stored, { identityRole: 'viewer' })
    const wrapper = mountSettings()
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/identity/workers')
    expect(wrapper.text()).toContain('read-only for your role')
    const name = wrapper.findAll('input[aria-label="Build variable name"]')[0]!
    expect((name.element as HTMLInputElement).disabled).toBe(true)
    const save = button(wrapper, 'Save build variables')
    expect(save.attributes('disabled')).toBeDefined()
    expect(button(wrapper, 'Add build variable').attributes('disabled')).toBeDefined()
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(plane.putCalls()).toHaveLength(0)
    // Reading and reloading still work for a viewer.
    expect(wrapper.findAll('input[aria-label="Build variable name"]')).toHaveLength(2)
  })

  it('honours an explicit readonly prop', async () => {
    servePlane(stored)
    const wrapper = mountSettings({ readonly: true })
    await flushPromises()
    expect(wrapper.text()).toContain('read-only for your role')
    expect(button(wrapper, 'Save build variables').attributes('disabled')).toBeDefined()
    expect(
      (
        wrapper.findAll('textarea[aria-label="Build variable value"]')[1]!
          .element as HTMLTextAreaElement
      ).disabled
    ).toBe(true)
  })

  it('latches read-only when the plane refuses a write with 403', async () => {
    servePlane(stored, {
      onPut: () => {
        throw new ConsoleApiError(403, 'Only a team deployer may change build variables.')
      },
    })
    const wrapper = mountSettings()
    await flushPromises()
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Only a team deployer may change build variables.')
    expect(wrapper.text()).toContain('You do not have permission to change build variables.')
    expect(
      (
        wrapper.findAll('textarea[aria-label="Build variable value"]')[1]!
          .element as HTMLTextAreaElement
      ).disabled
    ).toBe(true)
    expect(button(wrapper, 'Save build variables').attributes('disabled')).toBeDefined()
  })
})
