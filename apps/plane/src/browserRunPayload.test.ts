import { describe, expect, it } from 'vitest'
import { createSecretsCipher } from './secretsCipher.js'
import {
  MAX_BROWSER_RUN_EXPIRY_SECONDS,
  browserRunPayloadForCell,
  openBrowserRunToken,
  sealBrowserRunToken,
} from './browserRunPayload.js'

const secrets = createSecretsCipher('browser-run-payload-test-key')

describe('browser-run op payload sealing', () => {
  it('never stores the runner token as plaintext in the payload', () => {
    const token = 'runner-token-0123456789abcdef0123456789'
    const sealed = sealBrowserRunToken(secrets, token)

    expect(sealed).not.toBe(token)
    expect(sealed).toMatch(/^enc:v1:/)
    expect(openBrowserRunToken(secrets, sealed)).toBe(token)
  })

  it('opens a sealed token only for the cell delivery path', () => {
    const token = 'runner-token-0123456789abcdef0123456789'
    const payload = {
      host: 'br-example.browser-run.internal',
      action: 'content',
      input: { html: '<h1>Hello</h1>' },
      token: sealBrowserRunToken(secrets, token),
    }

    expect(browserRunPayloadForCell(secrets, 'BROWSER_RUN', payload)).toEqual({
      ...payload,
      token,
    })
    expect(browserRunPayloadForCell(secrets, 'WF_GET', payload)).toBe(payload)
  })

  it('keeps legacy plaintext rows dispatchable during a rolling upgrade', () => {
    const token = 'runner-token-0123456789abcdef0123456789'
    const payload = { host: 'br-example.browser-run.internal', token }

    expect(browserRunPayloadForCell(secrets, 'BROWSER_RUN', payload)).toBe(payload)
    expect(openBrowserRunToken(secrets, token)).toBe(token)
  })

  it('fails one op closed instead of blocking the cell when the key changed', () => {
    const token = 'runner-token-0123456789abcdef0123456789'
    const sealed = createSecretsCipher('a-different-secrets-key').encrypt(token)
    const payload = { host: 'br-example.browser-run.internal', token: sealed }

    expect(browserRunPayloadForCell(secrets, 'BROWSER_RUN', payload)).toEqual({
      host: 'br-example.browser-run.internal',
      token: '',
    })
  })

  it('caps caller-selected expiries to a short window', () => {
    expect(MAX_BROWSER_RUN_EXPIRY_SECONDS).toBe(300)
  })
})
