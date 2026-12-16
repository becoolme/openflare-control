import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const page = readFileSync(join(process.cwd(), 'app/pages/browser-run.vue'), 'utf8')
const quickActions = readFileSync(
  join(process.cwd(), 'app/components/BrowserRunQuickActions.vue'),
  'utf8'
)
const api = readFileSync(join(process.cwd(), 'app/composables/useConsoleApi.ts'), 'utf8')
const nav = readFileSync(join(process.cwd(), 'app/utils/nav.ts'), 'utf8')

describe('browser run console surface', () => {
  it('uses the real plane Browser Run endpoints rather than fabricated run data', () => {
    expect(api).toContain('/browser-run`')
    expect(api).toContain('/browser-binding`')
    expect(api).toContain('/browser-run/runner`')
    expect(api).toContain('/browser-run/runs`')
    expect(api).toContain('/browser-run/quick-actions/${enc(action)}`')
    expect(page).toContain('apiGetBrowserRun(activeCell.value)')
    expect(page).toContain('apiSetBrowserBinding(activeCell.value')
    expect(quickActions).toContain('apiProvisionBrowserRunRunner')
    expect(quickActions).toContain('apiRunBrowserQuickAction')
    expect(page).not.toContain('Math.random')
    expect(quickActions).not.toContain('Math.random')
  })

  it('keeps Cloudflare binding semantics and honest support boundaries visible', () => {
    expect(page).toContain('[browser]')
    expect(page).toContain('binding = "BROWSER"')
    expect(page).toContain('puppeteer.launch(env.BROWSER)')
    expect(page).toContain('singleton per worker')
    expect(quickActions).toContain('Quick Actions')
    expect(page).toContain('User-initiated CDP sessions are not included yet')
  })

  it('does not deploy an unauthenticated browser-control probe', () => {
    expect(page).not.toContain('browser-run-probe')
    expect(page).not.toContain('POST /acquire')
    expect(page).not.toContain('env.BROWSER.fetch("http://browser/v1/devtools/browser"')
  })

  it('is capability-gated in navigation like other opt-in runtime features', () => {
    expect(nav).toContain("key: 'BrowserRun'")
    expect(nav).toContain("requires: 'browser'")
  })

  it('replaces the quick action form instead of decorating it when no runner is provisioned', () => {
    /* The state machine must be explicit: unsupported beats every other
     * state, and the setup state renders the enable CTA instead of a form
     * whose every submission would 409. */
    expect(quickActions).toContain("if (!props.supported) return 'unsupported'")
    expect(quickActions).toContain("props.runnerReady ? 'ready' : 'setup'")
    expect(quickActions).toContain('v-else-if="sectionState === \'setup\'"')
    expect(quickActions).toContain('Enable runner')
    expect(quickActions.replace(/\s+/g, ' ')).toContain('must be enabled once per team')
  })

  it('maps runner-state 409s to actionable guidance instead of raw server strings', () => {
    expect(quickActions).toContain('quickActionErrorGuidance')
    const util = readFileSync(join(process.cwd(), 'app/utils/browserRun.ts'), 'utf8')
    expect(util).toContain('not provisioned')
    expect(util).toContain('Enable the runner first')
  })

  it('highlights textual quick action results instead of dumping a plain pre', () => {
    expect(quickActions).toContain('UiCodeHighlight')
    expect(quickActions).toContain('detectCodeLang')
    /* Untrusted page output must render as text, never as markup. */
    const component = readFileSync(
      join(process.cwd(), 'app/components/ui/CodeHighlight.vue'),
      'utf8'
    )
    expect(component).not.toContain('v-html')
  })
})
