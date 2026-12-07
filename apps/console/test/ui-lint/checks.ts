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
 *  (contrast is checked with axe-core, see ./index.ts)
 *
 * Opt an element (and its subtree) out with `data-lint-ignore="rule …"` or
 * `data-lint-ignore="all"`. A horizontally scrolling region that is meant to
 * scroll can be marked `data-lint-scroll`.
 */

export type UiLintRule =
  'overflow' | 'page-hscroll' | 'text-clip' | 'scrollbar' | 'no-gap' | 'contrast'

export interface UiLintConfig {
  /** Only lint inside this element (e.g. an open dialog); default: document. */
  root?: string
  /** Boxes that controls must stay inside. */
  containers: string
  /** Elements that must not overflow their container. */
  controls: string
  /** Elements whose text must fit (no clipping without ellipsis). */
  textBoxes: string
  /** A scroll overflow of 1..N px counts as an accidental scrollbar. */
  nuisancePx: number
  /** Stacked boxes closer than this (px) count as "no gap". */
  gapPx: number
  /** Ancestors whose children are meant to touch (tables, segmented groups…). */
  touchGroups: string
}

export interface RawViolation {
  rule: UiLintRule
  selector: string
  text: string
  detail: string
}

export const DEFAULT_CONFIG: UiLintConfig = {
  containers: '[role="dialog"], [role="alertdialog"], .dlg, .card, form, fieldset',
  controls:
    'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), select, textarea, button, [role="button"], [role="combobox"], a.btn',
  textBoxes:
    'button, a.btn, [role="button"], [role="tab"], [role="menuitem"], [role="option"], .badge, .chip, .pill, .tag, th, label',
  nuisancePx: 6,
  gapPx: 2,
  touchGroups:
    'table, [role="tablist"], [role="menu"], [role="listbox"], [role="radiogroup"], [role="group"], [role="toolbar"], .seg, .btn-group, .input-group',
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
        push('overflow', el, `sticks out of ${sel(box)} by ${Math.round(by)}px`)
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
  const boxy = (el: Element) => {
    if (el.matches(FIELD)) return true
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

  return out
}
