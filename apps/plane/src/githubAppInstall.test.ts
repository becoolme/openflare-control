import { describe, expect, it } from 'vitest'
import {
  DEFAULT_GITHUB_APP_PRIVATE_KEY_REF,
  DEFAULT_GITHUB_WEBHOOK_SECRET_REF,
  githubAppInstallConfigFromEnv,
} from './githubAppInstall.js'

describe('GitHub App install configuration', () => {
  it('is disabled without an App id', () => {
    expect(githubAppInstallConfigFromEnv({})).toBeUndefined()
    expect(githubAppInstallConfigFromEnv({ GITHUB_APP_ID: '  ' })).toBeUndefined()
  })

  it('defaults the credential references to the one-click compose paths', () => {
    expect(githubAppInstallConfigFromEnv({ GITHUB_APP_ID: '12345' })).toEqual({
      appId: '12345',
      privateKeySecretRef: DEFAULT_GITHUB_APP_PRIVATE_KEY_REF,
      webhookSecretRef: DEFAULT_GITHUB_WEBHOOK_SECRET_REF,
    })
  })

  it('turns configured file paths into the stored reference shape', () => {
    expect(
      githubAppInstallConfigFromEnv({
        GITHUB_APP_ID: '12345',
        GITHUB_APP_PRIVATE_KEY_FILE: '/run/secrets/app.pem',
        GITHUB_WEBHOOK_SECRET_FILE: '/run/secrets/hook',
      })
    ).toEqual({
      appId: '12345',
      privateKeySecretRef: 'file:/run/secrets/app.pem',
      webhookSecretRef: 'file:/run/secrets/hook',
    })
  })

  it('fails startup on a malformed explicitly configured App id', () => {
    expect(() => githubAppInstallConfigFromEnv({ GITHUB_APP_ID: '12x' })).toThrow(
      /GITHUB_APP_ID must be a numeric/
    )
  })
})
