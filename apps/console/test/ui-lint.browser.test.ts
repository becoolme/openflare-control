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

  it('overflow: a textarea inside a one-line field box', async () => {
    expect(
      await rules(
        `<div class="card"><div class="inp" style="height:32px;display:flex;align-items:center"><textarea rows="3" style="width:100%"></textarea></div></div>`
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

  it('label-gap: next field label flush under the previous input', async () => {
    const row = (k: string) =>
      `<div><label style="display:flex;flex-direction:column;gap:6px"><span class="csf-l">${k}</span><input></label></div>`
    // The catalog Settings bug: rows stacked in a plain block.
    expect(await rules(`<section style="width:300px">${row('A')}${row('B')}</section>`)).toContain(
      'label-gap'
    )
    // Same rows in a flex column with a gap are fine.
    expect(
      await rules(
        `<section style="width:300px;display:flex;flex-direction:column;gap:12px">${row('A')}${row('B')}</section>`
      )
    ).toEqual([])
    // A hint inside the same field may sit right under its input.
    expect(
      await rules(
        `<label style="display:flex;flex-direction:column;width:300px"><input><span class="csf-l">hint</span></label>`
      )
    ).toEqual([])
  })

  it('table-cell: a flex class on a <td> breaks the row', async () => {
    const table = (cell: string) =>
      `<table><tr><td>a</td>${cell}<td>c</td></tr><tr><td>d</td><td>e</td><td>f</td></tr></table>`
    expect(await rules(table('<td style="display:flex">b</td>'))).toContain('table-cell')
    expect(await rules(table('<td><span style="display:flex">b</span></td>'))).toEqual([])
  })

  it('row-align: controls side by side differ in height or top', async () => {
    const row = (inner: string, align = 'center') =>
      `<div style="display:flex;align-items:${align};gap:12px;width:700px">${inner}</div>`
    // The firewall form: a 38px input next to a 32px select.
    expect(
      await rules(
        row(
          `<input style="height:38px;box-sizing:border-box"><select style="height:32px"><option>All</option></select>`
        )
      )
    ).toContain('row-align')
    // A primary button next to a smaller secondary one.
    expect(
      await rules(
        row(
          `<button style="height:34px">Publish</button><button style="height:28px">Cancel</button>`
        )
      )
    ).toContain('row-align')
    // Step-up: fields bottom-aligned because one has a hint under it.
    const field = (ctl: string, hint = '') =>
      `<label style="display:grid;gap:5px">Label${ctl}${hint}</label>`
    expect(
      await rules(
        row(
          field('<input style="height:32px;box-sizing:border-box">', '<span>1 to 60</span>') +
            field('<input style="height:32px;box-sizing:border-box">'),
          'flex-end'
        )
      )
    ).toContain('row-align')
    // A checkbox label pinned to the bottom of a taller row.
    expect(
      await rules(
        row(
          `<input style="height:60px;box-sizing:border-box"><label><input type="checkbox"> Ask at sign-in</label>`,
          'flex-end'
        )
      )
    ).toContain('row-align')
    // Matching controls on one line are fine.
    expect(
      await rules(
        row(
          `<input style="height:32px;box-sizing:border-box"><select style="height:32px;box-sizing:border-box"><option>All</option></select><button style="height:32px;box-sizing:border-box">Go</button><label><input type="checkbox"> On</label>`
        )
      )
    ).toEqual([])
  })

  it('overlap: a transparent native select reaching past its wrapper', async () => {
    const wrap = (w: number) =>
      `<div style="display:flex;gap:12px;align-items:center">
        <span style="position:relative;display:inline-block;width:140px;height:30px;border:1px solid #888;border-radius:6px;box-sizing:border-box">
          <select style="position:absolute;left:0;top:0;width:${w}px;height:100%;opacity:0"><option>Not required</option></select></span>
        <label><input type="checkbox"> Ask at sign-in</label></div>`
    expect(await rules(wrap(160))).toContain('overlap')
    expect(await rules(wrap(140))).toEqual([])
  })

  it('field-clip: select text cut off by its padding', async () => {
    expect(
      await rules(
        `<select style="height:30px;padding:8px;font-size:13px;box-sizing:border-box"><option>App / clickhouse</option></select>`
      )
    ).toContain('field-clip')
    expect(
      await rules(
        `<select style="height:32px;padding:4px 8px;font-size:13px;box-sizing:border-box"><option>App / clickhouse</option></select>`
      )
    ).toEqual([])
  })

  it('repeat: a badge next to a select whose option repeats it', async () => {
    expect(
      await rules(
        `<div style="display:flex;align-items:center;gap:6px"><span class="st" style="font-size:12px">active</span><select style="height:32px;padding:4px 8px"><option>active · local</option></select></div>`
      )
    ).toContain('repeat')
    expect(
      await rules(
        `<div style="display:flex;align-items:center;gap:6px"><span class="st" style="font-size:12px">active</span><select style="height:32px;padding:4px 8px"><option>local</option></select></div>`
      )
    ).toEqual([])
    // A title and its subtitle may share a word.
    expect(
      await rules(
        `<div style="display:flex;align-items:center;gap:8px"><h3 style="margin:0;font-size:14px">Worker dependencies</h3><span style="font-size:12px">Bindings to this Worker</span></div>`
      )
    ).toEqual([])
  })

  it('contrast: unreadable button text', async () => {
    expect(
      await rules(`<button style="background:#3b82f6;color:#60a5fa">Deploy</button>`)
    ).toContain('contrast')
  })

  it('theme: control colors outside the palette, dark field on a light page', async () => {
    const tokens = `<style>:root { --bg: #fafaf8; --s1: #ffffff; --b1: #d2d2ca; --t1: #0e0e10; --accent: #0e0e10; --on-accent: #fafaf8 }
      body { background: var(--bg); color: var(--t1) }
      .t button, .t input { background: var(--s1); color: var(--t1); border: 1px solid var(--b1) }
      .t .p { background: var(--accent); color: var(--on-accent); border: 0 }</style>`
    const ok = `<div class="t"><input value="x"> <button>Cancel</button> <button class="p">Save</button></div>`
    expect(await rules(tokens + ok)).toEqual([])
    // A blue button that is not a theme token.
    expect(
      await rules(
        tokens +
          `<div class="t"><button style="background:#2f81f7;color:#fff;border:0">Run</button></div>`
      )
    ).toContain('theme')
    // A near-black input on the light page (its color is not a token either,
    // but even a token like --t1 as a field background must be flagged).
    expect(
      await rules(
        tokens +
          `<div class="t"><input value="x" style="background:var(--t1);color:var(--bg)"></div>`
      )
    ).toContain('theme')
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
