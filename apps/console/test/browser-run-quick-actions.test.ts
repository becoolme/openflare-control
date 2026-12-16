import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import BrowserRunQuickActions from '~/components/BrowserRunQuickActions.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiCodeHighlight from '~/components/ui/CodeHighlight.vue'
import { useAction } from '~/composables/useAction'
import { ConsoleApiError } from '~/composables/useConsoleApi'
import { quickActionErrorGuidance } from '~/utils/browserRun'
import { useI18n } from '~/composables/useI18n'
import { zhCN } from '~/locales/zh-CN'
import { en } from '~/locales/en'

/* The component references Nuxt auto-imports bare (house style); wire the
 * real implementations where behavior matters and mock the plane edge. */
const provisionRunner = vi.fn()
const runQuickAction = vi.fn()
const waitForOp = vi.fn()
const downloadArtifact = vi.fn()

beforeEach(() => {
  provisionRunner.mockReset()
  runQuickAction.mockReset()
  waitForOp.mockReset()
  downloadArtifact.mockReset()
  for (const [name, value] of Object.entries({
    ref,
    useAction,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    ConsoleApiError,
    apiProvisionBrowserRunRunner: provisionRunner,
    apiRunBrowserQuickAction: runQuickAction,
    apiDownloadBrowserRunArtifact: downloadArtifact,
    waitForOp,
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => {
  useI18n().setLocale('en')
  vi.unstubAllGlobals()
})

function mountSection(props: {
  supported: boolean
  runnerReady: boolean
  loading?: boolean
  cell?: string
  team?: string
}) {
  return mount(BrowserRunQuickActions, {
    props: { cell: 'cell-1', team: 'team-1', ...props },
    global: { components: { UiButton, UiIcon, UiCodeHighlight } },
  })
}

describe('BrowserRunQuickActions state machine', () => {
  it('setup state: hint and Enable button replace the meaningless form', () => {
    const w = mountSection({ supported: true, runnerReady: false })
    expect(w.text()).toContain('The runner is not enabled for this team')
    expect(w.text().replace(/\s+/g, ' ')).toContain('must be enabled once per team')
    const enable = w.findAll('button').find((b) => b.text().includes('Enable runner'))
    expect(enable).toBeTruthy()
    expect(w.find('form').exists()).toBe(false)
    expect(w.find('select').exists()).toBe(false)
    expect(w.find('textarea').exists()).toBe(false)
    expect(w.findAll('button').some((b) => b.text().includes('Run action'))).toBe(false)
  })

  it('ready state: the full form renders with the redeploy control', () => {
    const w = mountSection({ supported: true, runnerReady: true })
    expect(w.find('form').exists()).toBe(true)
    expect(w.find('select').exists()).toBe(true)
    expect(w.find('textarea').exists()).toBe(true)
    expect(w.findAll('button').some((b) => b.text().includes('Run action'))).toBe(true)
    expect(w.findAll('button').some((b) => b.text().includes('Redeploy runner'))).toBe(true)
    expect(w.text()).not.toContain('The runner is not enabled for this team')
    expect(w.findAll('button').some((b) => b.text().includes('Enable runner'))).toBe(false)
  })

  it('renders zh-CN actions while preserving the in-progress URL input', async () => {
    const { setLocale } = useI18n()
    const w = mountSection({ supported: true, runnerReady: true })
    const input = w.get('input')
    await input.setValue('https://example.com/')

    setLocale('zh-CN')
    await flushPromises()

    expect((input.element as HTMLInputElement).value).toBe('https://example.com/')
    expect(w.text()).toContain(zhCN['browserRun.quick.title'])
    expect(w.text()).toContain(zhCN['browserRun.quick.action'])
    expect(
      w.findAll('button').some((b) => b.text().includes(zhCN['browserRun.quick.runAction']))
    ).toBe(true)
    expect(
      w.findAll('button').some((b) => b.text().includes(zhCN['browserRun.quick.redeployRunner']))
    ).toBe(true)
  })

  it('unsupported state takes precedence over setup: enabling cannot help', () => {
    const w = mountSection({ supported: false, runnerReady: false })
    expect(w.text().replace(/\s+/g, ' ')).toContain(
      `${en['browserRun.quick.unsupportedBefore']} browserRun ${en['browserRun.quick.unsupportedAfter']}`
    )
    expect(w.find('form').exists()).toBe(false)
    expect(w.findAll('button').some((b) => b.text().includes('Enable runner'))).toBe(false)
    expect(w.text()).not.toContain('The runner is not enabled for this team')
  })

  it('unsupported state takes precedence over ready as well', () => {
    const w = mountSection({ supported: false, runnerReady: true })
    expect(w.text()).toContain('has not reported')
    expect(w.find('form').exists()).toBe(false)
    expect(w.findAll('button').some((b) => b.text().includes('Redeploy runner'))).toBe(false)
  })

  it('loading state renders a neutral note instead of flashing any actionable UI', () => {
    const w = mountSection({ supported: false, runnerReady: false, loading: true })
    expect(w.text()).toContain('Loading Browser Run state')
    expect(w.find('form').exists()).toBe(false)
    expect(w.findAll('button').some((b) => b.text().includes('Enable runner'))).toBe(false)
  })

  it('keeps the Enable button busy until the refreshed overview confirms the runner', async () => {
    let resolveProvision: (value: { workerId: string }) => void = () => {}
    provisionRunner.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveProvision = resolve
        })
    )
    const w = mountSection({ supported: true, runnerReady: false })
    const enable = w.findAll('button').find((b) => b.text().includes('Enable runner'))!
    expect(enable.attributes('disabled')).toBeUndefined()
    await enable.trigger('click')
    expect(provisionRunner).toHaveBeenCalledWith('cell-1', 'team-1')
    expect(w.text()).toContain('Enabling runner…')
    expect(enable.attributes('disabled')).toBeDefined()

    resolveProvision({ workerId: 'team-1:browser-run-runner' })
    await flushPromises()
    /* The provision POST is done, but the overview has not confirmed the
     * runner yet — the busy state must not flash back to enabled. */
    expect(w.emitted('refresh-overview')).toBeTruthy()
    expect(w.text()).toContain('Enabling runner…')
    expect(w.find('form').exists()).toBe(false)

    await w.setProps({ runnerReady: true })
    expect(w.find('form').exists()).toBe(true)
    expect(w.text()).not.toContain('Enabling runner…')
  })

  it('shows the provision failure inline instead of only in a toast', async () => {
    provisionRunner.mockRejectedValue(new ConsoleApiError(500, 'plane exploded'))
    const w = mountSection({ supported: true, runnerReady: false })
    await w
      .findAll('button')
      .find((b) => b.text().includes('Enable runner'))!
      .trigger('click')
    await flushPromises()
    /* The setup state is still active, so the operator can retry — the
     * button is no longer busy. */
    expect(w.text()).not.toContain('Enabling runner…')
    expect(w.findAll('button').some((b) => b.text().includes('Enable runner'))).toBe(true)
  })
})

describe('BrowserRunQuickActions run errors', () => {
  it('maps a not-provisioned 409 to actionable guidance and refreshes the overview', async () => {
    runQuickAction.mockRejectedValue(
      new ConsoleApiError(409, 'Browser Run runner is not provisioned for this team')
    )
    const w = mountSection({ supported: true, runnerReady: true })
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.text()).toContain('Enable the runner first, then run the action again')
    expect(w.text()).not.toContain('ended as')
    /* The raw server string must not be what the operator reads inline. */
    expect(w.text()).not.toContain('Browser Run runner is not provisioned for this team')
    expect(w.emitted('refresh-overview')).toBeTruthy()
  })

  it('keeps the Run button busy and disabled for the whole execution, not just submission', async () => {
    runQuickAction.mockResolvedValue({ opId: 'op-busy', channel: 'cell', action: 'content' })
    let resolveOp: ((op: unknown) => void) | undefined
    waitForOp.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveOp = resolve
        })
    )
    const w = mountSection({ supported: true, runnerReady: true })
    const submit = w.get('form').trigger('submit')
    await flushPromises()
    /* The op was minted instantly, but the action is still executing — the
     * button must stay disabled and busy through the wait, or the operator
     * can double-submit. */
    const runButton = () => w.findAll('button').find((b) => b.text().includes('Run'))
    expect(runButton()?.text()).toContain('Running…')
    expect(runButton()?.attributes('disabled')).toBeDefined()
    resolveOp?.({
      id: 'op-busy',
      status: 'DONE',
      result: {
        ok: true,
        action: 'content',
        contentType: 'text/html',
        encoding: 'utf8',
        body: '<p>x</p>',
      },
    })
    await submit
    await flushPromises()
    expect(runButton()?.text()).toContain('Run action')
    expect(runButton()?.attributes('disabled')).toBeUndefined()
  })

  it('passes non-409 failures through unchanged', async () => {
    runQuickAction.mockRejectedValue(new ConsoleApiError(400, 'exactly one of url or html'))
    const w = mountSection({ supported: true, runnerReady: true })
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.text()).toContain('exactly one of url or html')
  })
})

describe('BrowserRunQuickActions results', () => {
  it('renders an html result with syntax-highlighted spans, not a plain pre', async () => {
    runQuickAction.mockResolvedValue({ opId: 'op-1', channel: 'cell', action: 'content' })
    waitForOp.mockResolvedValue({
      id: 'op-1',
      status: 'DONE',
      result: {
        ok: true,
        action: 'content',
        contentType: 'text/html',
        encoding: 'utf8',
        body: '<html><body><h1 class="t">Hello</h1></body></html>',
      },
    })
    const w = mountSection({ supported: true, runnerReady: true })
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.text()).toContain('Hello')
    expect(w.emitted('refresh-runs')).toBeTruthy()
    const code = w.findComponent(UiCodeHighlight)
    expect(code.exists()).toBe(true)
    const html = code.html()
    expect(html).toContain('chl-tag')
    expect(html).toContain('chl-attr')
    expect(html).toContain('chl-string')
    /* The textual content survives intact inside the highlighted output. */
    expect(code.text()).toContain('<html><body><h1 class="t">Hello</h1></body></html>')
  })

  it('downloads an artifact screenshot and renders it through the existing image path', async () => {
    downloadArtifact.mockResolvedValue(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }))
    runQuickAction.mockResolvedValue({ opId: 'op-artifact', channel: 'cell', action: 'screenshot' })
    waitForOp.mockResolvedValue({
      id: 'op-artifact',
      status: 'DONE',
      result: {
        ok: true,
        action: 'screenshot',
        contentType: 'image/png',
        encoding: 'artifact',
        bodyBytes: 3,
        bodySha256: 'a'.repeat(64),
        bodyRef: { kind: 'plane-browser-run-artifact', opId: 'op-artifact' },
      },
    })
    const w = mountSection({ supported: true, runnerReady: true })
    await w.get('form').trigger('submit')
    await flushPromises()
    // FileReader completion is task-based rather than promise-based in some
    // DOM implementations; wait for the rehydrated render instead of timing it.
    await vi.waitFor(() => {
      expect(w.find('img[alt="Browser Run screenshot"]').exists()).toBe(true)
    })
    expect(downloadArtifact).toHaveBeenCalledWith('cell-1', 'team-1', 'op-artifact')
    const img = w.find('img[alt="Browser Run screenshot"]')
    expect(img.attributes('src')).toBe('data:image/png;base64,AQID')
    expect(w.text()).not.toContain('artifact decode failed')
  })

  it('surfaces runner op failures with their own error text', async () => {
    runQuickAction.mockResolvedValue({ opId: 'op-2', channel: 'cell', action: 'content' })
    waitForOp.mockResolvedValue({ id: 'op-2', status: 'FAILED', error: 'runner timed out' })
    const w = mountSection({ supported: true, runnerReady: true })
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.text()).toContain('runner timed out')
    expect(w.findComponent(UiCodeHighlight).exists()).toBe(false)
  })
})
const guidanceMessages = {
  notProvisioned: en['browserRun.quick.notProvisionedGuidance'],
  reprovisionSuffix: en['browserRun.quick.reprovisionSuffix'],
}
const guidance = (status: number | undefined, message: string) =>
  quickActionErrorGuidance(status, message, guidanceMessages)

describe('quickActionErrorGuidance', () => {
  it('rewrites the not-provisioned 409 into enable guidance', () => {
    const mapped = guidance(409, 'Browser Run runner is not provisioned for this team')
    expect(mapped).toContain('Enable the runner first')
    expect(mapped).not.toBe('Browser Run runner is not provisioned for this team')
  })

  it('points degraded-runner 409s at the runner button', () => {
    const mapped = guidance(409, 'Browser Run runner lost its BROWSER binding; reprovision it')
    expect(mapped).toContain('runner button')
    expect(mapped).toContain('lost its BROWSER binding')
  })

  it('passes capability and non-conflict errors through untouched', () => {
    expect(guidance(409, 'Cell lacks capabilities: browser')).toBe(
      'Cell lacks capabilities: browser'
    )
    expect(guidance(400, 'bad input')).toBe('bad input')
    expect(guidance(undefined, 'network failure')).toBe('network failure')
  })
})
