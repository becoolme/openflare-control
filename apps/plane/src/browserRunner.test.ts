import { describe, expect, it } from 'vitest'
import { browserRunRunnerSource } from './admin/browserRunner.js'

describe('browser-run runner source escaping', () => {
  it('keeps the CDP newline escape intact through the outer template literal', () => {
    const backslash = String.fromCharCode(92)
    const match = browserRunRunnerSource.match(
      /location\.href \+ '([^']+)' \+ document\.readyState/
    )

    // browserRunRunnerSource is the worker source text. It must contain TWO
    // backslashes before n so evaluating that worker source produces a CDP
    // expression whose single-quoted string literal still carries an escaped
    // newline (\n), not a raw line break. A raw line break makes the page
    // expression itself syntactically invalid.
    expect(match?.[1]).toBe(`${backslash}${backslash}n`)
  })

  it('splits the evaluated href/state value on the runtime newline character', () => {
    const backslash = String.fromCharCode(92)
    const match = browserRunRunnerSource.match(/state\.split\("([^"]+)"\)/)

    // The page evaluates the escape above into one real newline in the
    // returned value, so the split delimiter in worker source is one escaped
    // newline. These two levels are easy to confuse; keep them pinned apart.
    expect(match?.[1]).toBe(`${backslash}n`)
  })
})
