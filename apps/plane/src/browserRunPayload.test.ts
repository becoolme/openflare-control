import { describe, expect, it } from 'vitest'
import { createSecretsCipher } from './secretsCipher.js'
import {
  MAX_BROWSER_RUN_EXPIRY_SECONDS,
  browserRunPayloadForCell,
  openBrowserRunToken,
  sealBrowserRunToken,
} from './browserRunPayload.js'
import { secretContexts } from './secretContexts.js'

const secrets = createSecretsCipher('browser-run-payload-test-key')

describe('browser-run op payload sealing', () => {
  it('never stores the runner token as plaintext in the payload', () => {
    const token = 'runner-token-0123456789abcdef0123456789'
    const sealed = sealBrowserRunToken(secrets, token, 'op_test')

    expect(sealed).not.toBe(token)
    expect(sealed).toMatch(/^enc:v2:/)
    expect(openBrowserRunToken(secrets, sealed, 'op_test')).toBe(token)
  })

  it('opens a sealed token only for the cell delivery path', () => {
    const token = 'runner-token-0123456789abcdef0123456789'
    const payload = {
      host: 'br-example.browser-run.internal',
      action: 'content',
      input: { html: '<h1>Hello</h1>' },
      token: sealBrowserRunToken(secrets, token, 'op_test'),
    }

    expect(browserRunPayloadForCell(secrets, 'BROWSER_RUN', payload, 'op_test')).toEqual({
      ...payload,
      token,
    })
    expect(browserRunPayloadForCell(secrets, 'WF_GET', payload, 'op_test')).toBe(payload)
  })

  it('rejects plaintext rows outside the boot migration instead of dispatching them', () => {
    const token = 'runner-token-0123456789abcdef0123456789'
    const payload = { host: 'br-example.browser-run.internal', token }

    expect(browserRunPayloadForCell(secrets, 'BROWSER_RUN', payload, 'op_test')).toEqual({
      host: 'br-example.browser-run.internal',
      token: '',
    })
    expect(() => openBrowserRunToken(secrets, token, 'op_test')).toThrow(/unsealed/)
  })

  it('fails one op closed instead of blocking the cell when the key changed', () => {
    const token = 'runner-token-0123456789abcdef0123456789'
    const sealed = createSecretsCipher('a-different-secrets-key').encrypt(
      token,
      secretContexts.browserRunToken('op_test')
    )
    const payload = { host: 'br-example.browser-run.internal', token: sealed }

    expect(browserRunPayloadForCell(secrets, 'BROWSER_RUN', payload, 'op_test')).toEqual({
      host: 'br-example.browser-run.internal',
      token: '',
    })
  })

  it('caps caller-selected expiries to a short window', () => {
    expect(MAX_BROWSER_RUN_EXPIRY_SECONDS).toBe(300)
  })
})
