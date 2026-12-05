import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const page = readFileSync(join(process.cwd(), 'app/pages/browser-run.vue'), 'utf8')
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
    expect(page).toContain('apiProvisionBrowserRunRunner')
    expect(page).toContain('apiRunBrowserQuickAction')
    expect(page).not.toContain('Math.random')
  })

  it('keeps Cloudflare binding semantics and honest support boundaries visible', () => {
    expect(page).toContain('[browser]')
    expect(page).toContain('binding = "BROWSER"')
    expect(page).toContain('puppeteer.launch(env.BROWSER)')
    expect(page).toContain('singleton per worker')
    expect(page).toContain('Quick Actions')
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
})
