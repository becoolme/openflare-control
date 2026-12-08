import { describe, expect, it } from 'vitest'
import { browserRunRunnerSource } from './admin/browserRunner.js'

const runnerEntry = `data:text/javascript;base64,${Buffer.from(browserRunRunnerSource).toString(
  'base64'
)}`

const loadRunner = async () =>
  (await import(/* @vite-ignore */ runnerEntry)) as {
    default: {
      fetch(request: Request, env: Record<string, unknown>): Promise<Response>
    }
  }

async function authorize(token: string | null, expected: string | null) {
  const headers: Record<string, string> = {}
  if (token !== null) headers.authorization = `Bearer ${token}`
  const runner = await loadRunner()
  return runner.default.fetch(
    new Request('https://runner.example/__openflare/browser-run', {
      method: 'POST',
      headers,
      body: 'not json',
    }),
    { BROWSER_RUN_TOKEN: expected }
  )
}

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

describe('browser-run runner token check', () => {
  const token = 'browser-run-token-0123456789abcdef'

  it('does not compare the token with !== or ==', () => {
    expect(browserRunRunnerSource).not.toMatch(/presented\s*[!=]==\s*env\.BROWSER_RUN_TOKEN/)
    expect(browserRunRunnerSource).not.toMatch(/env\.BROWSER_RUN_TOKEN\s*[!=]==/)
    expect(browserRunRunnerSource).toContain('crypto.subtle.digest')
  })

  it('accepts the correct token and then rejects the malformed body', async () => {
    const response = await authorize(token, token)
    // Reaching body parsing proves authentication passed; the body itself is
    // invalid so the request stops there without touching the browser.
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'invalid json' })
  })

  it('accepts the x-openflare-browser-run-token header', async () => {
    const runner = await loadRunner()
    const response = await runner.default.fetch(
      new Request('https://runner.example/__openflare/browser-run', {
        method: 'POST',
        headers: { 'x-openflare-browser-run-token': token },
        body: 'not json',
      }),
      { BROWSER_RUN_TOKEN: token }
    )
    expect(response.status).toBe(400)
  })

  it('rejects a wrong token, a short token and an empty token', async () => {
    for (const presented of [`${token}x`, token.slice(0, 20), '']) {
      const response = await authorize(presented, token)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'unauthorized' })
    }
    expect((await authorize(null, token)).status).toBe(401)
  })

  it('rejects every token when the runner has no configured secret', async () => {
    expect((await authorize(token, null)).status).toBe(401)
    expect((await authorize(token, '')).status).toBe(401)
  })
})
