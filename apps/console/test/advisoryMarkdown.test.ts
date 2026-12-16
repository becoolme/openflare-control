import { describe, expect, it } from 'vitest'
import { renderAdvisoryMarkdown } from '../app/utils/advisoryMarkdown'

describe('advisory markdown', () => {
  it('renders the supported subset while escaping all input HTML', () => {
    expect(renderAdvisoryMarkdown('Upgrade to **0.11.2** and run `of upgrade`')).toBe(
      'Upgrade to <strong>0.11.2</strong> and run <code>of upgrade</code>'
    )
    expect(renderAdvisoryMarkdown('- back up\n- upgrade')).toBe(
      '<span class="md-li">• back up</span><br><span class="md-li">• upgrade</span>'
    )
  })

  it('never emits script tags or event handlers from feed text', () => {
    const rendered = renderAdvisoryMarkdown('<script>alert(1)</script> <img src=x onerror="x">')
    expect(rendered).not.toContain('<script')
    expect(rendered).not.toContain('<img')
    expect(rendered).not.toContain('onerror="x"')
    expect(rendered).toContain('&lt;script&gt;')
  })

  it('only links explicit https destinations', () => {
    expect(renderAdvisoryMarkdown('[notes](https://example.test/advisory)')).toContain(
      'href="https://example.test/advisory"'
    )
    expect(renderAdvisoryMarkdown('[bad](javascript:alert(1))')).toBe('[bad](javascript:alert(1))')
    expect(renderAdvisoryMarkdown('[quote](https://example.test/?a="b)')).not.toContain('href="b"')
  })
})
