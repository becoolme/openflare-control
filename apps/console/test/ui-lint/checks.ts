/**
 * Generic, app-agnostic layout checks that run inside the page.
 *
 * `inPageLint` is passed to `page.evaluate`, so it must stay self-contained:
 * no imports, no references to module-level values, only its argument.
 *
 * Rules:
 *  - overflow     a control (input/button/select…) sticks out of the box that
 *                 contains it (dialog, card, form…) or out of the viewport.
 *  - page-hscroll the document scrolls horizontally.
 *  - text-clip    text does not fit its button/badge/label and is cut off or
 *                 spills out, without an ellipsis.
 *  - scrollbar    a scroll container overflows by only a few px (a nuisance
 *                 scrollbar), shows `overflow: scroll` with nothing to scroll,
 *                 or a dialog scrolls sideways.
 *  - no-gap       two stacked "boxy" elements (controls, bordered cards,
 *                 filled boxes) touch or overlap vertically.
 *  - table-cell   a <td>/<th> whose display was overridden (a flex utility
 *                 class on the cell): it no longer stretches to the row, so
 *                 its border and baseline drift from its neighbours.
 *  - label-gap    the label (or heading) of the next field sits flush under a
 *                 field or button, so stacked form rows read as one block.
 *  - row-align    controls side by side in one row differ in height, sit at
 *                 different heights, or a checkbox label is not centred on
 *                 the field next to it.
 *  - overlap      two controls (or a control and a checkbox label) in one
 *                 row overlap each other.
 *  - field-clip   a select/input leaves less room between its paddings than
 *                 its font needs, so the text is cut off at the bottom.
 *  - text-gap     a line of text (a note, hint, empty state, row title) sits
 *                 flush against a box above or below it: no-gap only
 *                 compares boxes and label-gap only labels.
 *  - inset        text inside a bordered or filled block touches its left or
 *                 right edge (the block has no padding on that side).
 *  - gutter       page content touches the side of the main area (the page
 *                 forgot the shared `.wrap` gutter).
 *  - repeat       two pieces of text side by side on one line say the same
 *                 word (a status badge next to a select whose option text
 *                 repeats that status), so the UI reads as a stutter.
 *  - untranslated (only with `locale` set to a non-English locale) a phrase
 *                 of three or more English words in the page text, a
 *                 placeholder or an aria-label. Monospace text (ids, code,
 *                 keys) is skipped.
 *  - focus-ring   (only with `focus: true`; it moves focus) a field shows no
 *                 visible change when focused, or an ancestor that clips
 *                 cuts its focus ring off.
 *  - theme        a control paints a color that is not one of the page's
 *                 theme tokens (custom properties on :root), or a field's
 *                 background is far from the surface it sits on (a dark
 *                 input on a light page).
 *  (contrast is checked with axe-core, see ./index.ts)
 *
 * Opt an element (and its subtree) out with `data-lint-ignore="rule …"` or
 * `data-lint-ignore="all"`. A horizontally scrolling region that is meant to
 * scroll can be marked `data-lint-scroll`.
 */

export type UiLintRule =
  | 'overflow'
  | 'page-hscroll'
  | 'text-clip'
  | 'scrollbar'
  | 'no-gap'
  | 'label-gap'
  | 'table-cell'
  | 'row-align'
  | 'overlap'
  | 'field-clip'
  | 'text-gap'
  | 'inset'
  | 'gutter'
  | 'repeat'
  | 'untranslated'
  | 'focus-ring'
  | 'theme'
  | 'contrast'

export interface UiLintConfig {
  /** Only lint inside this element (e.g. an open dialog); default: document. */
  root?: string
  /** Boxes that controls must stay inside. */
  containers: string
  /** Wrappers drawn as the field itself (an input with an icon); the
   * control inside must fit them both ways. */
  fieldBoxes: string
  /** Elements that must not overflow their container. */
  controls: string
  /** Elements whose text must fit (no clipping without ellipsis). */
  textBoxes: string
  /** A scroll overflow of 1..N px counts as an accidental scrollbar. */
  nuisancePx: number
  /** Stacked boxes closer than this (px) count as "no gap". */
  gapPx: number
  /** A label/heading closer than this (px) under a field counts as cramped. */
  labelGapPx: number
  /** Text closer than this (px) to a box above or below counts as flush. */
  textGapPx: number
  /** Text closer than this (px) to the side of the block it sits in. */
  insetPx: number
  /** The page's main area, and how far content must stay from its sides. */
  main: string
  gutterPx: number
  /** Controls side by side may differ in height or top by at most this (px). */
  rowTolerancePx: number
  /** Text that introduces the next control (labels, headings, legends). */
  labels: string
  /** Ancestors whose children are meant to touch (tables, segmented groups…). */
  touchGroups: string
  /** Controls whose colors must come from the theme palette. */
  themed: string
  /** Max per-channel RGB distance (summed) to count as a palette color. */
  paletteTolerance: number
  /** A field background may differ from its surface by at most this
   * contrast ratio (light field on light page, dark on dark). */
  fieldSurfaceRatio: number
  /** UI locale of the page; anything but `en` turns on `untranslated`. */
  locale?: string
  /** Focus every field once to check its focus ring (moves focus). */
  focus?: boolean
}

export interface RawViolation {
  rule: UiLintRule
  selector: string
  text: string
  detail: string
}

export const DEFAULT_CONFIG: UiLintConfig = {
  containers: '[role="dialog"], [role="alertdialog"], .dlg, .card, form, fieldset',
  fieldBoxes: 'div.inp, div.inp-grp',
  controls:
    'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), select, textarea, button, [role="button"], [role="combobox"], a.btn',
  textBoxes:
    'button, a.btn, [role="button"], [role="tab"], [role="menuitem"], [role="option"], .badge, .chip, .pill, .tag, th, label',
  nuisancePx: 6,
  gapPx: 2,
  labelGapPx: 6,
  rowTolerancePx: 2,
  textGapPx: 4,
  insetPx: 6,
  main: '#main-content',
  gutterPx: 24,
  labels: 'label, legend, h1, h2, h3, h4, h5, h6, .csf-l, .ch-h, [role="heading"]',
  touchGroups:
    'table, [role="tablist"], [role="menu"], [role="listbox"], [role="radiogroup"], [role="group"], [role="toolbar"], .seg, .btn-group, .input-group',
  themed:
    'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]), select, textarea, button, a.btn, [role="button"], [role="combobox"]',
  paletteTolerance: 6,
  fieldSurfaceRatio: 1.6,
}

export function inPageLint(cfg: UiLintConfig): RawViolation[] {
  const out: RawViolation[] = []
  const root: Element | null = cfg.root ? document.querySelector(cfg.root) : document.body
  if (!root) return out
  const vw = document.documentElement.clientWidth

  const ignored = (el: Element, rule: string) => {
    const host = el.closest('[data-lint-ignore]')
    if (!host) return false
    const v = (host.getAttribute('data-lint-ignore') || 'all').split(/\s+/)
    return v.includes('all') || v.includes(rule)
  }
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect()
    if (r.width < 1 || r.height < 1) return false
    // checkVisibility also catches content of a closed <details>.
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
      return false
    const cs = getComputedStyle(el)
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05
  }
  const sel = (el: Element) => {
    const part = (e: Element) => {
      let s = e.tagName.toLowerCase()
      if (e.id) return `${s}#${e.id}`
      const cls = [...e.classList].filter((c) => !/^(on|hl|open|active|v-|data-v)/.test(c))
      if (cls.length) s += '.' + cls.slice(0, 2).join('.')
      return s
    }
    const parts: string[] = []
    let e: Element | null = el
    while (e && e !== document.body && parts.length < 4) {
      parts.unshift(part(e))
      if (e.id) break
      e = e.parentElement
    }
    return parts.join(' > ')
  }
  const label = (el: Element) =>
    (
      el.getAttribute('aria-label') ||
      el.getAttribute('placeholder') ||
      (el as HTMLElement).innerText ||
      el.textContent ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 40)
  const push = (rule: UiLintRule, el: Element, detail: string) => {
    if (ignored(el, rule)) return
    out.push({ rule, selector: sel(el), text: label(el), detail })
  }
  const scrollsX = (el: Element) => /(auto|scroll|hidden|clip)/.test(getComputedStyle(el).overflowX)
  /** True if some ancestor between el (exclusive) and stop (exclusive) clips or scrolls x. */
  const clippedBetween = (el: Element, stop: Element | null) => {
    for (let p = el.parentElement; p && p !== stop; p = p.parentElement)
      if (scrollsX(p)) return true
    return false
  }
  const all = (q: string) => [...(root.matches?.(q) ? [root] : []), ...root.querySelectorAll(q)]

  // ---- overflow -----------------------------------------------------------
  const seen = new Set<Element>()
  for (const box of all(cfg.containers)) {
    if (!visible(box)) continue
    const b = box.getBoundingClientRect()
    for (const el of box.querySelectorAll(cfg.controls)) {
      if (seen.has(el) || !visible(el) || clippedBetween(el, box)) continue
      const r = el.getBoundingClientRect()
      const by = Math.max(r.right - b.right, b.left - r.left)
      if (by > 1) {
        seen.add(el)
        // A box that scrolls sideways is how narrow screens fit a wide table;
        // on a desktop-wide window, a control behind that scroll is still lost.
        const scrolls = /(auto|scroll)/.test(getComputedStyle(box).overflowX)
        if (scrolls && vw < 1024) continue
        push(
          'overflow',
          el,
          scrolls
            ? `only reachable by scrolling ${sel(box)} sideways (${Math.round(by)}px past its edge)`
            : `sticks out of ${sel(box)} by ${Math.round(by)}px`
        )
      }
    }
  }
  // A control taller or wider than the field box drawn around it (a
  // textarea inside a one-line input wrapper) spills over what follows.
  for (const box of all(cfg.fieldBoxes)) {
    if (!visible(box)) continue
    const b = box.getBoundingClientRect()
    for (const el of box.querySelectorAll(cfg.controls)) {
      if (seen.has(el) || !visible(el)) continue
      const r = el.getBoundingClientRect()
      const by = Math.max(r.bottom - b.bottom, b.top - r.top, r.right - b.right, b.left - r.left)
      if (by > 1) {
        seen.add(el)
        push('overflow', el, `sticks out of its field box ${sel(box)} by ${Math.round(by)}px`)
      }
    }
  }
  for (const el of all(cfg.controls)) {
    if (seen.has(el) || !visible(el) || clippedBetween(el, null)) continue
    const r = el.getBoundingClientRect()
    if (r.right > vw + 1 || r.left < -1)
      push(
        'overflow',
        el,
        `outside the viewport (${Math.round(r.left)}..${Math.round(r.right)} of ${vw}px)`
      )
  }

  // ---- page-hscroll ---------------------------------------------------------
  if (!cfg.root) {
    const se = document.scrollingElement || document.documentElement
    if (se.scrollWidth > se.clientWidth + 1) {
      // Name the widest offenders that are not inside a scroll container.
      const culprits = [...document.body.querySelectorAll('*')]
        .filter((el) => {
          const r = el.getBoundingClientRect()
          return r.right > vw + 1 && r.width > 0 && !clippedBetween(el, null)
        })
        .filter((el, _i, arr) => !arr.some((o) => o !== el && el.contains(o)))
        .slice(0, 3)
      const who = culprits.map(sel).join(', ') || 'unknown element'
      push(
        'page-hscroll',
        culprits[0] || document.body,
        `page is ${se.scrollWidth}px wide in a ${se.clientWidth}px viewport (${who})`
      )
    }
  }

  // ---- text-clip ------------------------------------------------------------
  for (const el of all(cfg.textBoxes)) {
    if (!visible(el)) continue
    const h = el as HTMLElement
    if (!h.innerText?.trim()) continue
    const cs = getComputedStyle(el)
    // Screen-reader-only text (.sr-only) is clipped to a 1px box on purpose.
    if (h.clientWidth <= 1 && h.clientHeight <= 1 && (cs.clip !== 'auto' || cs.clipPath !== 'none'))
      continue
    if (cs.textOverflow === 'ellipsis' || cs.webkitLineClamp !== 'none') continue
    // A descendant that ellipsizes is handling the overflow itself.
    if ([...el.querySelectorAll('*')].some((c) => getComputedStyle(c).textOverflow === 'ellipsis'))
      continue
    if (/(auto|scroll)/.test(cs.overflowX)) continue
    const dx = h.scrollWidth - h.clientWidth
    const dy = /(hidden|clip)/.test(cs.overflowY) ? h.scrollHeight - h.clientHeight : 0
    if (dx > 1 || dy > 2)
      push(
        'text-clip',
        el,
        `text needs ${h.scrollWidth}x${h.scrollHeight}px but box is ${h.clientWidth}x${h.clientHeight}px`
      )
  }

  // ---- scrollbar -----------------------------------------------------------
  for (const el of all('*')) {
    const cs = getComputedStyle(el)
    const sx = /(auto|scroll)/.test(cs.overflowX)
    const sy = /(auto|scroll)/.test(cs.overflowY)
    if ((!sx && !sy) || !visible(el)) continue
    const h = el as HTMLElement
    const dx = h.scrollWidth - h.clientWidth
    const dy = h.scrollHeight - h.clientHeight
    if (sy && dy > 0 && dy <= cfg.nuisancePx)
      push('scrollbar', el, `scrolls vertically by only ${dy}px`)
    else if (sx && dx > 0 && dx <= cfg.nuisancePx)
      push('scrollbar', el, `scrolls horizontally by only ${dx}px`)
    else if (
      sx &&
      dx > 0 &&
      el.closest('[role="dialog"], [role="alertdialog"]') &&
      !el.closest('pre, code, table, [data-lint-scroll]') &&
      !el.querySelector('pre, table, [data-lint-scroll]')
    )
      push('scrollbar', el, `dialog content scrolls sideways by ${dx}px`)
    else if ((cs.overflowY === 'scroll' && dy <= 0) || (cs.overflowX === 'scroll' && dx <= 0))
      push('scrollbar', el, 'overflow: scroll shows a scrollbar with nothing to scroll')
  }

  // ---- no-gap ----------------------------------------------------------------
  const FIELD = 'input, select, textarea, [role="combobox"]'
  const transparent = (c: string) => c === 'transparent' || /rgba\([^)]*,\s*0\)$/.test(c)
  // Fields always read as boxes; buttons/cards only when they draw one
  // (a borderless, unfilled button is a list row or link, meant to stack).
  const boxy = (el: Element) => el.matches(FIELD) || drawn(el)
  // Has a visible border or filled, rounded background of its own. A
  // borderless input inside an input group is not its own box.
  const drawn = (el: Element) => {
    const cs = getComputedStyle(el)
    const sides = (['Top', 'Right', 'Bottom', 'Left'] as const).filter(
      (s) =>
        parseFloat(cs.getPropertyValue(`border-${s.toLowerCase()}-width`)) > 0 &&
        cs.getPropertyValue(`border-${s.toLowerCase()}-style`) !== 'none' &&
        !transparent(cs.getPropertyValue(`border-${s.toLowerCase()}-color`))
    ).length
    if (sides >= 3) return true
    if (cs.boxShadow !== 'none' && el.matches('button, [role="button"], a.btn')) return true
    return !transparent(cs.backgroundColor) && parseFloat(cs.borderTopLeftRadius) > 0
  }
  // Elements that float above the flow (popovers, badges) only collide with
  // their own layer.
  const layer = (el: Element) => {
    for (let p: Element | null = el; p; p = p.parentElement) {
      const pos = getComputedStyle(p).position
      if (pos === 'absolute' || pos === 'fixed' || pos === 'sticky') return p
    }
    return document.body
  }
  const boxes = all('*')
    .filter((el) => {
      if (el.closest(cfg.touchGroups) && el.closest(cfg.touchGroups) !== el) return false
      if (!boxy(el) || !visible(el)) return false
      // Inline controls inside running text are not stacked blocks.
      const d = getComputedStyle(el).display
      return d !== 'inline' && d !== 'table-cell' && d !== 'table-row'
    })
    .map((el) => ({ el, r: el.getBoundingClientRect(), layer: layer(el) }))
  for (const a of boxes) {
    let best: { el: Element; gap: number } | null = null
    for (const b of boxes) {
      if (a === b || a.layer !== b.layer || a.el.contains(b.el) || b.el.contains(a.el)) continue
      const overlapX = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left)
      if (overlapX < 8) continue
      // b must start below a's top (it is "the next thing down").
      if (b.r.top <= a.r.top + 1 || b.r.bottom <= a.r.bottom) continue
      const gap = b.r.top - a.r.bottom
      if (!best || gap < best.gap) best = { el: b.el, gap }
    }
    if (!best) continue
    // Ignore if the pair shares a touch group (e.g. both inside one table).
    if (best.gap < cfg.gapPx && best.gap > -Math.min(a.r.height, 40)) {
      if (ignored(best.el, 'no-gap')) continue
      const what =
        best.gap < -0.5
          ? `overlaps ${sel(best.el)} by ${Math.round(-best.gap)}px`
          : `touches ${sel(best.el)} below it (gap ${Math.round(best.gap)}px)`
      push('no-gap', a.el, what)
    }
  }

  // ---- row-align / overlap ---------------------------------------------------
  // Controls laid out side by side should line up: same height, same top, and
  // a checkbox label centred on the field next to it. Each item is compared
  // with its nearest neighbour to the right in the same visual row.
  const CHECK = 'input[type="checkbox"], input[type="radio"]'
  // A native control laid transparently over a styled wrapper (a custom
  // select) is drawn by the wrapper: measure that, and make sure the
  // invisible control does not reach past it and swallow clicks next door.
  const drawnBy = (el: Element) => {
    const p = el.parentElement
    if (!p || getComputedStyle(el).position !== 'absolute') return el
    const r = el.getBoundingClientRect()
    const b = p.getBoundingClientRect()
    const by = Math.max(r.right - b.right, b.left - r.left, r.bottom - b.bottom, b.top - r.top)
    if (by > 1 && !ignored(el, 'overlap'))
      push(
        'overlap',
        el,
        `transparent control reaches ${Math.round(by)}px past the box that draws it (${sel(p)}) and catches clicks there`
      )
    return p
  }
  /** Both sit in one flex row (a label + field pair counts as one item). */
  const sameFlexRow = (a: Element, b: Element) => {
    let p = a.parentElement
    while (p && !p.contains(b)) p = p.parentElement
    if (!p) return false
    const cs = getComputedStyle(p)
    return cs.display.includes('flex') && !cs.flexDirection.startsWith('column')
  }
  const rowItems = [
    ...new Set(
      all(cfg.controls)
        .filter((el) => !el.matches(CHECK))
        .map((el) =>
          visible(el) || getComputedStyle(el).position === 'absolute' ? drawnBy(el) : el
        )
        .filter(visible)
    ),
    ...all('label').filter((el) => visible(el) && !!el.querySelector(CHECK)),
  ]
    .filter((el) => el.matches('label') || boxy(el))
    .filter((el) => !(el.closest(cfg.touchGroups) && el.closest(cfg.touchGroups) !== el))
    .map((el) => ({ el, r: el.getBoundingClientRect(), check: el.matches('label') }))
  for (const a of rowItems) {
    let best: { b: (typeof rowItems)[number]; gap: number } | null = null
    for (const b of rowItems) {
      if (a === b || a.el.contains(b.el) || b.el.contains(a.el)) continue
      if (layer(a.el) !== layer(b.el)) continue
      // b starts to the right of a's start and shares some of a's height.
      if (b.r.left <= a.r.left + 1) continue
      const overlapY = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top)
      if (overlapY <= 0) continue
      const gap = b.r.left - a.r.right
      if (gap < -a.r.width / 2) continue
      if (gap > 48 && !(gap <= 240 && sameFlexRow(a.el, b.el))) continue
      if (!best || gap < best.gap) best = { b, gap }
    }
    if (!best) continue
    const { b, gap } = best
    if (ignored(b.el, 'row-align') && ignored(b.el, 'overlap')) continue
    const overlapY = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top)
    if (gap < -1 && overlapY > 2) {
      push('overlap', a.el, `overlaps ${sel(b.el)} "${label(b.el)}" by ${Math.round(-gap)}px`)
      continue
    }
    const tol = cfg.rowTolerancePx
    const name = `${sel(b.el)} "${label(b.el)}"`
    if (a.check || b.check) {
      const mid = (r: DOMRect) => (r.top + r.bottom) / 2
      const d = mid(b.r) - mid(a.r)
      if (Math.abs(d) > tol + 1)
        push(
          'row-align',
          a.el,
          `centre is ${Math.round(Math.abs(d))}px ${d > 0 ? 'above' : 'below'} ${name} next to it`
        )
      continue
    }
    const dh = Math.round(a.r.height - b.r.height)
    const dt = Math.round(b.r.top - a.r.top)
    if (Math.abs(dh) > tol)
      push(
        'row-align',
        a.el,
        `${Math.round(a.r.height)}px tall next to ${name} (${Math.round(b.r.height)}px)`
      )
    else if (Math.abs(dt) > tol)
      push(
        'row-align',
        a.el,
        `top is ${Math.abs(dt)}px ${dt > 0 ? 'above' : 'below'} ${name} next to it`
      )
  }

  // ---- field-clip ------------------------------------------------------------
  for (const el of all(
    'select, input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]):not([type="hidden"])'
  )) {
    if (!visible(el)) continue
    const cs = getComputedStyle(el)
    if (cs.position === 'absolute' && Number(cs.opacity) < 0.05) continue
    const fs = parseFloat(cs.fontSize)
    const inner = el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom)
    const need = Math.ceil(fs * 1.15)
    if (inner + 0.5 < need)
      push(
        'field-clip',
        el,
        `${Math.round(inner)}px between paddings for ${fs}px text (needs ≥ ${need}px); height ${el.clientHeight}px, padding ${cs.paddingTop}/${cs.paddingBottom}`
      )
  }

  // ---- table-cell ------------------------------------------------------------
  for (const el of all('td, th')) {
    if (!visible(el)) continue
    const tbl = el.closest('table')
    if (!tbl || getComputedStyle(tbl).display !== 'table') continue
    const d = getComputedStyle(el).display
    if (d !== 'table-cell')
      push(
        'table-cell',
        el,
        `display: ${d} on a table cell; put layout classes on an inner element`
      )
  }

  // ---- label-gap -------------------------------------------------------------
  // The text that names the next row must not sit flush under the previous
  // control: rows of label + input stacked with no gap read as one block.
  // The control's own field (its <label>/.csf-f wrapper and hints) is exempt.
  const labelEls = all(cfg.labels).filter(visible)
  for (const a of boxes) {
    const own = a.el.closest('label, .csf-f, fieldset')
    let best: { el: Element; gap: number } | null = null
    for (const el of labelEls) {
      if (el.contains(a.el) || (own && own.contains(el)) || layer(el) !== a.layer) continue
      // Use the first text line, not a label box that wraps its own input.
      const r = el.getBoundingClientRect()
      const overlapX = Math.min(a.r.right, r.right) - Math.max(a.r.left, r.left)
      if (overlapX < 8 || r.top < a.r.bottom - Math.min(a.r.height / 2, 8)) continue
      const gap = r.top - a.r.bottom
      if (!best || gap < best.gap) best = { el, gap }
    }
    if (best && best.gap < cfg.labelGapPx && !ignored(best.el, 'label-gap'))
      push(
        'label-gap',
        a.el,
        `${sel(best.el)} "${label(best.el)}" starts ${Math.round(best.gap)}px below it (want ≥ ${cfg.labelGapPx}px)`
      )
  }

  // ---- text-gap / inset / gutter ------------------------------------------
  // Measure the glyph boxes of each element's own text (not its line box or
  // padding), so a paragraph with margin 0 under a control is caught even
  // though its line-height leaves a pixel or two of air.
  const CONTROL = `${cfg.controls}, ${FIELD}`
  const texts: { el: Element; r: DOMRect }[] = []
  {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const byEl = new Map<Element, DOMRect>()
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement
      if (!el || !n.textContent?.trim() || el.closest('script, style, svg, [aria-hidden="true"]'))
        continue
      if (el.closest(CONTROL) || !visible(el)) continue
      const range = document.createRange()
      range.selectNodeContents(n)
      const r = range.getBoundingClientRect()
      if (r.width < 1 || r.height < 1) continue
      const prev = byEl.get(el)
      byEl.set(
        el,
        prev
          ? new DOMRect(
              Math.min(prev.left, r.left),
              Math.min(prev.top, r.top),
              Math.max(prev.right, r.right) - Math.min(prev.left, r.left),
              Math.max(prev.bottom, r.bottom) - Math.min(prev.top, r.top)
            )
          : r
      )
    }
    for (const [el, r] of byEl) texts.push({ el, r })
  }
  const inlineish = (el: Element) => getComputedStyle(el).display.startsWith('inline')
  // A box inside a scroller only shows the part the scroller lets through, so
  // measure the gap to what is on screen, not to the overflowing rect.
  const shown = (el: Element, r: DOMRect) => {
    let top = r.top
    let bottom = r.bottom
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      if (getComputedStyle(p).overflowY === 'visible') continue
      const c = p.getBoundingClientRect()
      top = Math.max(top, c.top)
      bottom = Math.min(bottom, c.bottom)
    }
    return { top, bottom }
  }
  for (const tx of texts) {
    // Stacked nav/menu rows are meant to sit close; tables have their own rules.
    if (tx.el.closest(`table, nav, [role="menu"], ${cfg.labels}, ${cfg.textBoxes}`)) continue
    const own = tx.el.closest('label, .csf-f, fieldset, .control-field')
    const tLayer = layer(tx.el)
    let best: { el: Element; gap: number; dir: string } | null = null
    for (const b of boxes) {
      if (b.layer !== tLayer || b.el.contains(tx.el) || (own && own.contains(b.el))) continue
      const overlapX = Math.min(tx.r.right, b.r.right) - Math.max(tx.r.left, b.r.left)
      if (overlapX < 8) continue
      const vis = shown(b.el, b.r)
      if (vis.bottom <= vis.top) continue
      const below = tx.r.top - vis.bottom
      const above = vis.top - tx.r.bottom
      for (const [gap, dir] of [
        [below, 'below'],
        [above, 'above'],
      ] as const)
        if (gap > -2 && (!best || gap < best.gap)) best = { el: b.el, gap, dir }
    }
    if (best && best.gap < cfg.textGapPx && !ignored(best.el, 'text-gap'))
      push(
        'text-gap',
        tx.el,
        `text sits ${Math.round(best.gap)}px ${best.dir === 'below' ? 'below' : 'above'} ${sel(best.el)} (want ≥ ${cfg.textGapPx}px)`
      )
  }
  for (const tx of texts) {
    if (tx.el.closest(cfg.textBoxes + ', td, th')) continue
    let box: Element | null = null
    for (let p: Element | null = tx.el; p && p !== document.body; p = p.parentElement) {
      if (p.matches(CONTROL)) break
      if (boxy(p) && !inlineish(p)) {
        box = p
        break
      }
    }
    if (!box) continue
    const b = box.getBoundingClientRect()
    const cs = getComputedStyle(box)
    const left = tx.r.left - b.left - parseFloat(cs.borderLeftWidth)
    const right = b.right - parseFloat(cs.borderRightWidth) - tx.r.right
    const side = left < right ? left : right
    // Past the edge: fine when the box scrolls or clips it (a code block),
    // a bug when the text just spills out of the box.
    if (side < -1 && !scrollsX(box) && !clippedBetween(tx.el, box))
      push(
        'inset',
        tx.el,
        `text runs ${Math.round(-side)}px past the ${left < right ? 'left' : 'right'} edge of ${sel(box)}`
      )
    else if (side < cfg.insetPx && side >= -1)
      push(
        'inset',
        tx.el,
        `text is ${Math.round(side)}px from the ${left < right ? 'left' : 'right'} edge of ${sel(box)} (want ≥ ${cfg.insetPx}px padding)`
      )
  }
  // A field that draws a box (its border, or the focus ring while focused) must
  // not touch the box around it either: e.g. a dialog's search input whose
  // focus ring runs into the dialog edge.
  for (const f of all('input, textarea, select')) {
    if (!visible(f) || f.closest('td, th') || ignored(f, 'inset')) continue
    const fcs = getComputedStyle(f)
    if (!drawn(f) && !(f === document.activeElement && fcs.boxShadow !== 'none')) continue
    let box: Element | null = null
    for (let p = f.parentElement; p && p !== document.body; p = p.parentElement)
      if (boxy(p) && !inlineish(p)) {
        box = p
        break
      }
    if (!box) continue
    const r = f.getBoundingClientRect()
    const b = box.getBoundingClientRect()
    const cs = getComputedStyle(box)
    const gaps = {
      left: r.left - b.left - parseFloat(cs.borderLeftWidth),
      right: b.right - parseFloat(cs.borderRightWidth) - r.right,
      top: r.top - b.top - parseFloat(cs.borderTopWidth),
    }
    const [side, gap] = Object.entries(gaps).sort((a, z) => a[1] - z[1])[0]!
    if (gap < cfg.insetPx && gap >= -1)
      push(
        'inset',
        f,
        `field is ${Math.round(gap)}px from the ${side} edge of ${sel(box)} (want ≥ ${cfg.insetPx}px)`
      )
  }
  const mainEl = cfg.root ? null : document.querySelector(cfg.main)
  if (mainEl && visible(mainEl)) {
    const m = mainEl.getBoundingClientRect()
    // .wrap narrows its gutter to 16px below the 900px breakpoint.
    const gutter = vw <= 900 ? Math.min(cfg.gutterPx, 16) : cfg.gutterPx
    const items = [
      ...texts.filter((t) => mainEl.contains(t.el)),
      ...boxes.filter((b) => mainEl.contains(b.el) && b.layer === document.body),
    ]
    for (const it of items) {
      if (ignored(it.el, 'gutter') || clippedBetween(it.el, mainEl)) continue
      const left = it.r.left - m.left
      const right = m.right - it.r.right
      if (left < gutter || right < gutter) {
        push(
          'gutter',
          it.el,
          `${Math.round(Math.min(left, right))}px from the ${left < right ? 'left' : 'right'} side of the main area (want ≥ ${gutter}px; wrap the page in .wrap)`
        )
        break
      }
    }
  }

  // ---- theme -----------------------------------------------------------------
  type RGBA = [number, number, number, number]
  const probe = document.createElement('i')
  probe.style.display = 'none'
  document.body.appendChild(probe)
  const rgba = (css: string): RGBA | null => {
    const m = css.match(/rgba?\(([^)]+)\)/)
    if (!m) return null
    const [r, g, b, a = '1'] = m[1].split(/[\s,/]+/).filter(Boolean)
    return [Number(r), Number(g), Number(b), Number(a)]
  }
  const resolve = (css: string): RGBA | null => {
    probe.style.color = ''
    probe.style.color = css
    if (!probe.style.color) return null
    return rgba(getComputedStyle(probe).color)
  }
  // The palette: every color-valued custom property on :root, as resolved
  // for the current theme.
  // Computed styles don't enumerate custom properties, so collect the names
  // from the style sheets, then read each value off :root.
  const names = new Set<string>()
  const collect = (rules: CSSRuleList) => {
    for (const r of rules) {
      const st = (r as CSSStyleRule).style
      if (st) for (let i = 0; i < st.length; i++) if (st[i].startsWith('--')) names.add(st[i])
      if ((r as CSSGroupingRule).cssRules) collect((r as CSSGroupingRule).cssRules)
    }
  }
  for (const sh of document.styleSheets) {
    try {
      collect(sh.cssRules)
    } catch {
      // cross-origin sheet
    }
  }
  const palette: RGBA[] = []
  const rootStyle = getComputedStyle(document.documentElement)
  for (const name of names) {
    const c = resolve(rootStyle.getPropertyValue(name).trim())
    if (c) palette.push(c)
  }
  probe.remove()
  const near = (a: RGBA, b: RGBA) =>
    Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) <= cfg.paletteTolerance
  const inPalette = (c: RGBA) => palette.some((p) => near(c, p))
  const hex = (c: RGBA) =>
    '#' +
    c
      .slice(0, 3)
      .map((n) => Math.round(n).toString(16).padStart(2, '0'))
      .join('') +
    (c[3] < 1 ? ` @${c[3]}` : '')
  const lum = (c: RGBA) => {
    const f = (v: number) => {
      v /= 255
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2])
  }
  const ratio = (a: RGBA, b: RGBA) => {
    const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m)
    return (x + 0.05) / (y + 0.05)
  }
  /** The opaque background behind el (nearest ancestor that paints one). */
  const surface = (el: Element): RGBA | null => {
    for (let p = el.parentElement; p; p = p.parentElement) {
      const c = rgba(getComputedStyle(p).backgroundColor)
      if (c && c[3] > 0.9) return c
    }
    return rgba(getComputedStyle(document.documentElement).backgroundColor)
  }
  const isField = (el: Element) => el.matches('input, select, textarea, [role="combobox"]')

  if (palette.length) {
    for (const el of all(cfg.themed)) {
      if (!visible(el) || ignored(el, 'theme')) continue
      const cs = getComputedStyle(el)
      const bad: string[] = []
      const bg = rgba(cs.backgroundColor)
      if (bg && bg[3] > 0.05 && cs.backgroundImage === 'none' && !inPalette(bg))
        bad.push(`background ${hex(bg)}`)
      const hasText =
        !!((el as HTMLElement).innerText || '').trim() ||
        !!(el as HTMLInputElement).value ||
        !!el.getAttribute('placeholder')
      const fg = rgba(cs.color)
      if (hasText && fg && fg[3] > 0.05 && !inPalette(fg)) bad.push(`text ${hex(fg)}`)
      for (const side of ['Top', 'Right', 'Bottom', 'Left'] as const) {
        if (parseFloat(cs.getPropertyValue(`border-${side.toLowerCase()}-width`)) < 0.5) continue
        if (cs.getPropertyValue(`border-${side.toLowerCase()}-style`) === 'none') continue
        const bc = rgba(cs.getPropertyValue(`border-${side.toLowerCase()}-color`))
        if (bc && bc[3] > 0.05 && !inPalette(bc)) {
          bad.push(`border ${hex(bc)}`)
          break
        }
      }
      if (bad.length) push('theme', el, `color not in the theme palette: ${bad.join(', ')}`)
      if (isField(el) && bg && bg[3] > 0.9) {
        const s = surface(el)
        if (s) {
          const r = ratio(bg, s)
          if (r > cfg.fieldSurfaceRatio)
            push(
              'theme',
              el,
              `field background ${hex(bg)} is ${r.toFixed(1)}:1 against its surface ${hex(s)} (max ${cfg.fieldSurfaceRatio})`
            )
        }
      }
    }
  }

  // ---- repeat ---------------------------------------------------------------
  {
    // A status badge followed by a select whose shown option repeats the
    // status ("● active  active · local"). Only badges and closed selects are
    // compared: a heading and its subtitle, or a row of segment buttons,
    // share words by design.
    type Piece = { el: Element; text: string; r: DOMRect; select?: boolean }
    const pieces: Piece[] = []
    const seen = new Set<Element>()
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement
      if (!el || seen.has(el) || el.closest('option, script, style, svg, select')) continue
      const text = (n.textContent || '').replace(/\s+/g, ' ').trim()
      if (!text || text.length > 60 || !visible(el)) continue
      if (!el.closest('.st, .badge, .pill, .tag, [data-test$="status"]')) continue
      seen.add(el)
      const range = document.createRange()
      range.selectNodeContents(n)
      const r = range.getBoundingClientRect()
      if (r.width && r.height) pieces.push({ el, text, r })
    }
    for (const el of all('select')) {
      const opt = (el as HTMLSelectElement).selectedOptions[0]
      if (opt && visible(el))
        pieces.push({
          el,
          text: opt.text.replace(/\s+/g, ' ').trim(),
          r: el.getBoundingClientRect(),
          select: true,
        })
    }
    // Words of two or more letters; numbers and punctuation do not count.
    const words = (t: string) =>
      new Set(
        t
          .toLowerCase()
          .split(/[\s·•|:/,()[\]—–-]+/)
          .filter((w) => w.length >= 2 && !/^[\d.%]+$/.test(w))
      )
    const done = new Set<Element>()
    for (const a of pieces) {
      for (const b of pieces) {
        if (a === b || done.has(b.el) || a.el.contains(b.el) || b.el.contains(a.el)) continue
        if (!a.select && !b.select) continue
        // b starts right after a on the same line.
        const gap = b.r.left - a.r.right
        const sameLine = Math.abs(a.r.top + a.r.height / 2 - (b.r.top + b.r.height / 2)) <= 4
        if (!sameLine || gap < 0 || gap > 24) continue
        const wa = words(a.text)
        const shared = [...words(b.text)].filter((w) => wa.has(w))
        if (!shared.length) continue
        done.add(b.el)
        push(
          'repeat',
          b.el,
          `says "${shared[0]}" again right after "${a.text.slice(0, 30)}" (${sel(a.el)})`
        )
      }
    }
  }

  // ---- untranslated -------------------------------------------------------
  if (cfg.locale && cfg.locale !== 'en') {
    // Three or more English words in a row: a sentence or label left in English.
    // A hyphenated token (a kebab-case name) counts as one word.
    const english =
      /[A-Za-z][a-z']+(?:-[A-Za-z0-9][a-z0-9']*)*(?: [A-Za-z][a-z']+(?:-[A-Za-z0-9][a-z0-9']*)*){2,}/
    const skip = 'code, pre, kbd, samp, script, style, textarea, svg, [translate="no"]'
    const mono = (el: Element) => /mono/i.test(getComputedStyle(el).fontFamily.split(',')[0] || '')
    // English the console's own catalog holds was translated when it was shown
    // (an error or toast from before the language switch), not left out.
    const known = String((window as unknown as Record<string, unknown>).__uiLintEnglish ?? '')
    const flag = (text: string) => {
      const m = text.replace(/\s+/g, ' ').match(english)
      if (!m) return null
      const run = m[0]
      // Every word capitalised: a product or proper name ("Cloudflare Browser Run").
      if (run.split(' ').every((w) => /^[A-Z]/.test(w))) return null
      if (known && known.includes(run.toLowerCase())) return null
      return run
    }
    const reported = new Set<Element>()
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement
      if (!el || reported.has(el) || el.closest(skip)) continue
      const run = flag(n.textContent || '')
      if (!run || !visible(el) || mono(el)) continue
      reported.add(el)
      push('untranslated', el, `English text "${run.slice(0, 48)}" in the ${cfg.locale} UI`)
    }
    for (const el of all('[placeholder], [aria-label]')) {
      if (el.closest(skip) || !visible(el)) continue
      for (const attr of ['placeholder', 'aria-label']) {
        const run = flag(el.getAttribute(attr) || '')
        if (run)
          push('untranslated', el, `English ${attr} "${run.slice(0, 48)}" in the ${cfg.locale} UI`)
      }
    }
  }

  // ---- focus-ring ---------------------------------------------------------
  if (cfg.focus) {
    // Read the focused style at once, not mid-transition.
    const still = document.createElement('style')
    still.textContent =
      '*, *::before, *::after { transition: none !important; animation: none !important }'
    document.head.appendChild(still)
    const prev = document.activeElement as HTMLElement | null
    const look = (cs: CSSStyleDeclaration) =>
      [
        cs.outlineStyle,
        cs.outlineWidth,
        cs.outlineColor,
        cs.boxShadow,
        cs.borderColor,
        cs.backgroundColor,
      ].join('|')
    /** How far the focus indicator reaches outside the border box (px). */
    const reach = (cs: CSSStyleDeclaration) => {
      let r = 0
      if (cs.outlineStyle !== 'none')
        r = parseFloat(cs.outlineWidth) + (parseFloat(cs.outlineOffset) || 0)
      if (cs.boxShadow !== 'none')
        for (const sh of cs.boxShadow.split(/,(?![^(]*\))/)) {
          if (/inset/.test(sh)) continue
          const [x = 0, y = 0, blur = 0, spread = 0] = (
            sh.replace(/rgba?\([^)]*\)/g, '').match(/-?[\d.]+px/g) || []
          ).map(parseFloat)
          r = Math.max(r, spread + blur / 2 + Math.max(Math.abs(x), Math.abs(y)))
        }
      return r
    }
    const fields = all(
      'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="file"]):not([type="color"]), select, textarea'
    )
    /** The field and the wrappers that draw its ring with :focus-within (up to two levels). */
    const ringBoxes = (f: Element) => {
      const out: Element[] = [f]
      for (let p = f.parentElement, i = 0; p && i < 2; p = p.parentElement, i++) out.push(p)
      return out
    }
    for (const f of fields as HTMLInputElement[]) {
      if (!visible(f) || f.disabled || f.readOnly) continue
      // An autofocused field is already focused: blur it so "before" is the resting look.
      if (document.activeElement === f) f.blur()
      const boxes = ringBoxes(f)
      const before = boxes.map((b) => look(getComputedStyle(b)))
      f.focus({ preventScroll: true })
      if (document.activeElement !== f) continue
      const ringAt = boxes.find((b, i) => look(getComputedStyle(b)) !== before[i])
      if (!ringAt) {
        push(
          'focus-ring',
          f,
          'no visible focus indicator: outline, shadow, border and background stay the same'
        )
      } else {
        const ext = reach(getComputedStyle(ringAt))
        const r = ringAt.getBoundingClientRect()
        for (
          let p = ringAt.parentElement;
          ext > 1 && p && p !== document.body;
          p = p.parentElement
        ) {
          const pcs = getComputedStyle(p)
          if (!/(hidden|clip|auto|scroll)/.test(pcs.overflowX + pcs.overflowY)) continue
          const b = p.getBoundingClientRect()
          const left = b.left + p.clientLeft
          const top = b.top + p.clientTop
          const right = left + p.clientWidth
          const bottom = top + p.clientHeight
          // Only fields fully inside the clip box: one scrolled out of view is not cut.
          if (
            r.left < left - 0.5 ||
            r.right > right + 0.5 ||
            r.top < top - 0.5 ||
            r.bottom > bottom + 0.5
          )
            break
          const cut = Math.max(
            left - (r.left - ext),
            r.right + ext - right,
            top - (r.top - ext),
            r.bottom + ext - bottom
          )
          if (cut > 1)
            push(
              'focus-ring',
              ringAt,
              `focus ring is cut off ${Math.round(cut)}px by ${sel(p)} (overflow ${pcs.overflow})`
            )
          break
        }
      }
      f.blur()
    }
    still.remove()
    prev?.focus?.({ preventScroll: true })
  }

  return out
}
