import { flushPromises, mount } from '@vue/test-utils'
import { computed, reactive, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AddNodeDialog from '~/components/AddNodeDialog.vue'
import UiButton from '~/components/ui/Button.vue'
import UiBanner from '~/components/ui/Banner.vue'
import UiDialog from '~/components/ui/Dialog.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'
import UiField from '~/components/ui/Field.vue'

const api = vi.fn()
const toastOk = vi.fn()
const toastErr = vi.fn()
const writeText = vi.fn()

const ENROLLMENT = { signingKeyId: 'key-2026', signingPublicKey: 'cHVibGljLWtleQ==' }

function routeApi(
  overrides: Record<string, (init?: { method?: string; body?: string }) => unknown> = {}
) {
  api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET'
    const key = `${method} ${path}`
    if (overrides[key]) return overrides[key](init)
    if (key === 'GET /api/v1/cells') return { cells: [{ cellId: 'local' }] }
    if (key === 'POST /api/v1/cells') return { cellId: 'node-east' }
    if (key === 'PUT /api/v1/cells/node-east/endpoint') return {}
    if (key === 'POST /api/v1/cells/node-east/token')
      return { cellId: 'node-east', token: 'tok-once' }
    if (key === 'GET /api/v1/enrollment-info') return ENROLLMENT
    throw new Error(`unexpected ${key}`)
  })
}

async function mountDialog() {
  const wrapper = mount(AddNodeDialog, {
    props: { open: false },
    global: {
      components: { UiBanner, UiButton, UiDialog, UiErrorInline, UiField },
      stubs: { teleport: true },
    },
  })
  await wrapper.setProps({ open: true })
  await flushPromises()
  return wrapper
}

async function fill(
  wrapper: Awaited<ReturnType<typeof mountDialog>>,
  values: Partial<Record<'id' | 'endpoints' | 'plane' | 'cidr', string>> = {}
) {
  await wrapper.get('[data-test="add-node-id"]').setValue(values.id ?? 'node-east')
  await wrapper
    .get('[data-test="add-node-endpoints"]')
    .setValue(values.endpoints ?? '10.8.0.12:8080')
  await wrapper
    .get('[data-test="add-node-plane-url"]')
    .setValue(values.plane ?? 'https://api.example.com')
  await wrapper.get('[data-test="add-node-cidr"]').setValue(values.cidr ?? '203.0.113.10/32')
}

async function submit(wrapper: Awaited<ReturnType<typeof mountDialog>>) {
  await wrapper.get('form').trigger('submit')
  await flushPromises()
}

function calls() {
  return api.mock.calls.map(([path, init]) => `${init?.method ?? 'GET'} ${path}`)
}

beforeEach(() => {
  api.mockReset()
  toastOk.mockReset()
  toastErr.mockReset()
  writeText.mockReset()
  writeText.mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  for (const [name, value] of Object.entries({
    computed,
    reactive,
    ref,
    watch,
    consoleApi: api,
    useToasts: () => ({ ok: toastOk, err: toastErr }),
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('add cell wizard', () => {
  it('registers, sets endpoints, mints once and prints the installer command', async () => {
    routeApi()
    const wrapper = await mountDialog()
    await fill(wrapper)
    await submit(wrapper)

    expect(calls()).toEqual([
      'GET /api/v1/cells',
      'POST /api/v1/cells',
      'PUT /api/v1/cells/node-east/endpoint',
      'POST /api/v1/cells/node-east/token',
      'GET /api/v1/enrollment-info',
    ])
    expect(JSON.parse(api.mock.calls[1]![1].body)).toEqual({ cellId: 'node-east' })
    expect(JSON.parse(api.mock.calls[2]![1].body)).toEqual({ endpoints: ['10.8.0.12:8080'] })

    const command = wrapper.get('[data-test="add-node-command"]').text()
    expect(command).toContain("export OF_CELL_ID='node-east'")
    expect(command).toContain("export OF_CELL_TOKEN='tok-once'")
    expect(command).toContain("export OF_SIGNING_KEY_ID='key-2026'")
    expect(command).toContain("export OF_SIGNING_PUBLIC_KEY='cHVibGljLWtleQ=='")
    expect(command).toContain('sudo -E bash ./scripts/install-node.sh')
    expect(command).toContain("--plane-url 'https://api.example.com'")
    expect(command).toContain("--trusted-cidr '203.0.113.10/32'")
    expect(command).toContain("--bind '10.8.0.12'")
    expect(command).not.toContain('--plane-ca')
    expect(wrapper.emitted('changed')).toBeTruthy()
  })

  it('adds --plane-ca for a private CA and skips --bind for a DNS endpoint', async () => {
    routeApi()
    const wrapper = await mountDialog()
    await fill(wrapper, { endpoints: 'node-east.internal:8080' })
    await wrapper.get('[data-test="add-node-private-ca"]').setValue(true)
    await submit(wrapper)

    const command = wrapper.get('[data-test="add-node-command"]').text()
    expect(command).toContain('--plane-ca ./plane-ca.pem')
    expect(command).not.toContain('--bind')
  })

  it('refuses an existing cell id instead of rotating its live token', async () => {
    routeApi({ 'GET /api/v1/cells': () => ({ cells: [{ cellId: 'node-east' }] }) })
    const wrapper = await mountDialog()
    await fill(wrapper)
    await submit(wrapper)

    expect(calls()).toEqual(['GET /api/v1/cells'])
    expect(wrapper.text()).toContain('A cell named node-east already exists')
    expect(wrapper.find('[data-test="add-node-command"]').exists()).toBe(false)
  })

  it('validates every field locally before calling the API', async () => {
    routeApi()
    const wrapper = await mountDialog()
    await fill(wrapper, {
      id: 'Node_East',
      endpoints: '',
      plane: "http://api.example.com'",
      cidr: '203.0.113.10',
    })
    await submit(wrapper)

    expect(api).not.toHaveBeenCalled()
    const text = wrapper.text()
    expect(text).toContain('Use 1–63 lowercase letters')
    expect(text).toContain('Enter at least one endpoint.')
    expect(text).toContain('Enter an https:// URL')
    expect(text).toContain('Enter a CIDR')
  })

  it('retries from the failed step without re-registering or re-minting', async () => {
    let enrollmentFails = true
    routeApi({
      'GET /api/v1/enrollment-info': () => {
        if (enrollmentFails) throw new Error('signing unavailable')
        return ENROLLMENT
      },
    })
    const wrapper = await mountDialog()
    await fill(wrapper)
    await submit(wrapper)
    expect(wrapper.text()).toContain('Could not read the signing key')
    expect(wrapper.text()).toContain('signing unavailable')

    enrollmentFails = false
    api.mockClear()
    await submit(wrapper)

    expect(calls()).toEqual(['PUT /api/v1/cells/node-east/endpoint', 'GET /api/v1/enrollment-info'])
    expect(wrapper.get('[data-test="add-node-command"]').text()).toContain(
      "OF_CELL_TOKEN='tok-once'"
    )
  })

  it('asks before closing when the command was not copied, and not after copying', async () => {
    routeApi()
    const wrapper = await mountDialog()
    await fill(wrapper)
    await submit(wrapper)

    await wrapper.get('[data-test="add-node-done"]').trigger('click')
    expect(wrapper.emitted('close')).toBeFalsy()
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(true)

    await wrapper.get('[data-test="add-node-copy"]').trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("OF_CELL_TOKEN='tok-once'"))
    expect(toastOk).toHaveBeenCalledWith('Install command copied')
    expect(toastOk.mock.calls.flat().join(' ')).not.toContain('tok-once')

    await wrapper.get('[data-test="add-node-done"]').trigger('click')
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('shows the cell as connected once its first poll is recorded', async () => {
    vi.useFakeTimers()
    let polled = false
    routeApi({
      'GET /api/v1/cells': () => ({
        cells: [
          { cellId: 'local' },
          ...(polled ? [{ cellId: 'node-east', lastPollAt: '2026-12-29T00:00:00Z' }] : []),
        ],
      }),
    })
    const wrapper = await mountDialog()
    await fill(wrapper)
    await submit(wrapper)
    expect(wrapper.get('[data-test="add-node-status"]').text()).toContain(
      "Waiting for the cell's first poll"
    )

    polled = true
    await vi.advanceTimersByTimeAsync(5000)
    await flushPromises()
    expect(wrapper.get('[data-test="add-node-status"]').text()).toContain('node-east is connected.')

    await wrapper.get('[data-test="add-node-done"]').trigger('click')
    expect(wrapper.emitted('close')).toHaveLength(1)
  })
})
