// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  RELAY_PARAM,
  githubAppCallbackRelay,
  githubAppRelayPage,
  // @ts-expect-error — plain .mjs module, no types
} from '../server/githubAppRelay.mjs'

const MANIFEST = '/api/v1/git-deploy/github-app/manifest/callback'
const INSTALL = '/api/v1/git-deploy/github-app/install/callback'

describe('githubAppCallbackRelay', () => {
  it('ignores other paths and non-GET methods', () => {
    expect(githubAppCallbackRelay('/api/v1/apps', '/api/v1/apps', 'GET')).toBeNull()
    expect(githubAppCallbackRelay(`${MANIFEST}?code=a`, MANIFEST, 'POST')).toBeNull()
    expect(githubAppCallbackRelay(`${MANIFEST}?code=a`, MANIFEST, 'HEAD')).toBeNull()
  })

  it('marks the first hop and keeps the forwarded query unchanged', () => {
    const relay = githubAppCallbackRelay(`${MANIFEST}?code=abc&state=s1`, MANIFEST, 'GET')
    expect(relay).toEqual({
      relayed: false,
      url: `${MANIFEST}?code=abc&state=s1`,
      relayUrl: `${MANIFEST}?code=abc&state=s1&${RELAY_PARAM}=1`,
    })
  })

  it('strips the marker before the request reaches the plane', () => {
    const relay = githubAppCallbackRelay(
      `${INSTALL}?installation_id=42&setup_action=install&state=s2&${RELAY_PARAM}=1`,
      INSTALL,
      'GET'
    )
    expect(relay.relayed).toBe(true)
    expect(relay.url).toBe(`${INSTALL}?installation_id=42&setup_action=install&state=s2`)
  })

  it('matches on the canonical path, so an encoded request path still relays', () => {
    const relay = githubAppCallbackRelay(
      '/api/v1/git-deploy/github-app/manifest/callback/?code=a&state=b',
      MANIFEST,
      'GET'
    )
    expect(relay?.relayed).toBe(false)
  })
})

describe('githubAppRelayPage', () => {
  it('escapes the URL in the refresh and the link, with no inline script', () => {
    const page = githubAppRelayPage(`${MANIFEST}?code="</script><b>&state=x`)
    expect(page).not.toContain('</script><b>')
    expect(page).not.toContain('<script')
    expect(page).toContain('&quot;&lt;/script&gt;&lt;b&gt;&amp;state=x')
    // The second navigation (which carries the Strict cookie) is a meta
    // refresh to the relay URL, with the anchor as a fallback: a script
    // would be blocked by the console CSP, which has no per-request hash.
    expect(page).toContain(
      `<meta http-equiv="refresh" content="0; url=${MANIFEST}?code=&quot;&lt;/script&gt;&lt;b&gt;&amp;state=x">`
    )
    expect(page).toContain(`href="${MANIFEST}?code=&quot;&lt;/script&gt;&lt;b&gt;&amp;state=x"`)
  })
})
