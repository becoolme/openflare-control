// @vitest-environment node
/**
 * Self-test for the UI lint rules (test/ui-lint): each rule must fire on a
 * known-bad fixture and stay quiet on the matching good one. Needs only
 * Chromium, no plane/database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { lintPage, type UiLintRule } from './ui-lint/index.js'

const STYLE = `<style>
  body { margin: 0; font: 14px/1.4 sans-serif; color: #111; background: #fff }
  .card { border: 1px solid #ccc; border-radius: 8px; padding: 12px; width: 300px; margin: 12px }
  button { font: inherit; padding: 4px 10px; border: 1px solid #888; background: #eee; color: #111 }
  input { font: inherit; border: 1px solid #888; padding: 4px }
</style>`

describe('ui lint rules', () => {
  let browser: Browser
  let page: Page
  beforeAll(async () => {
    browser = await chromium.launch()
    const ctx = await browser.newContext({ viewport: { width: 800, height: 600 } })
    page = await ctx.newPage()
  })
  afterAll(() => browser?.close())

  const rules = async (body: string, root?: string) => {
    await page.setContent(STYLE + body)
    const vs = await lintPage(page, { where: 'fixture', root, allowlist: [] })
    return [...new Set(vs.map((v) => v.rule))].sort() as UiLintRule[]
  }

  it('passes a clean layout', async () => {
    expect(
      await rules(`<div class="card"><input style="width:100%;box-sizing:border-box">
        <div style="margin-top:8px"><button>Save</button></div></div>
        <div class="card"><div style="overflow:auto;height:60px"><div style="height:200px">long</div></div></div>`)
    ).toEqual([])
  })

  it('overflow: control sticks out of its card', async () => {
    expect(
      await rules(
        `<div class="card"><div style="display:flex"><input style="width:280px;flex:none"><button>Show</button></div></div>`
      )
    ).toContain('overflow')
  })

  it('page-hscroll: content wider than the viewport', async () => {
    expect(await rules(`<div style="width:1200px;height:10px"></div>`)).toContain('page-hscroll')
  })

  it('text-clip: button text cut off without ellipsis', async () => {
    expect(
      await rules(
        `<button style="width:60px;white-space:nowrap;overflow:hidden">Create a new namespace</button>`
      )
    ).toContain('text-clip')
    expect(
      await rules(
        `<button style="width:60px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">Create a new namespace</button>`
      )
    ).toEqual([])
  })

  it('scrollbar: a box that scrolls by a couple of px', async () => {
    expect(
      await rules(`<div style="overflow:auto;height:100px"><div style="height:103px"></div></div>`)
    ).toContain('scrollbar')
    expect(
      await rules(
        `<div style="overflow-y:scroll;height:100px"><div style="height:10px"></div></div>`
      )
    ).toContain('scrollbar')
  })

  it('no-gap: stacked controls / cards touching', async () => {
    expect(
      await rules(
        `<div style="width:300px"><input style="display:block;width:280px"><button style="display:block">Save</button></div>`
      )
    ).toContain('no-gap')
    expect(
      await rules(
        `<div class="card" style="margin:0">a</div><div class="card" style="margin:0">b</div>`
      )
    ).toContain('no-gap')
    // Content of a closed <details> is not on screen.
    expect(
      await rules(`<details><summary>More</summary><input style="display:block"></details>
        <div style="margin-top:-20px"><button>Save</button></div>`)
    ).toEqual([])
    // Borderless, unfilled buttons are list rows and may stack.
    expect(
      await rules(`<div style="width:200px"><button style="display:block;border:0;background:none">a.js</button>
        <button style="display:block;border:0;background:none">b.js</button></div>`)
    ).toEqual([])
    // Rows of a table are meant to touch.
    expect(
      await rules(
        `<table><tr><td><button>a</button></td></tr><tr><td><button>b</button></td></tr></table>`
      )
    ).toEqual([])
  })

  it('contrast: unreadable button text', async () => {
    expect(
      await rules(`<button style="background:#3b82f6;color:#60a5fa">Deploy</button>`)
    ).toContain('contrast')
  })

  it('data-lint-ignore opts an element out', async () => {
    expect(
      await rules(
        `<div data-lint-ignore="scrollbar" style="overflow:auto;height:100px"><div style="height:103px"></div></div>`
      )
    ).toEqual([])
  })

  it('root limits linting to one element', async () => {
    expect(
      await rules(
        `<div style="width:1200px;height:10px"></div><div id="d" role="dialog" class="card"><button>ok</button></div>`,
        '#d'
      )
    ).toEqual([])
  })
})
