import { describe, expect, it } from 'vitest'
import { OfControlError } from 'openflare-control'
import {
  assertGitHubAppMatchesDeployment,
  gitHubAppConfigFromEnv,
  normalizeGitHubAppDeploymentConfig,
} from './githubAppConfig.js'

const enabledTuple = {
  appId: '123456',
  privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
  webhookSecretRef: 'file:/run/secrets/github_webhook_secret',
}

describe('normalizeGitHubAppDeploymentConfig', () => {
  it('enables a complete valid tuple and trims it', () => {
    expect(
      normalizeGitHubAppDeploymentConfig({
        appId: ' 123456 ',
        privateKeySecretRef: ' file:/run/secrets/github_app_private_key ',
        webhookSecretRef: 'file:/run/secrets/github_webhook_secret',
      })
    ).toEqual({ ...enabledTuple, enabled: true })
  })

  it('stays disabled when any piece is missing or invalid', () => {
    expect(normalizeGitHubAppDeploymentConfig(undefined)).toEqual({
      appId: null,
      privateKeySecretRef: null,
      webhookSecretRef: null,
      enabled: false,
    })
    expect(normalizeGitHubAppDeploymentConfig({ ...enabledTuple, appId: 'x123' }).enabled).toBe(
      false
    )
    expect(normalizeGitHubAppDeploymentConfig({ ...enabledTuple, appId: 'x123' }).appId).toBeNull()
    expect(
      normalizeGitHubAppDeploymentConfig({
        ...enabledTuple,
        privateKeySecretRef: '-----BEGIN PRIVATE KEY-----abc',
      })
    ).toMatchObject({ privateKeySecretRef: null, enabled: false })
    expect(
      normalizeGitHubAppDeploymentConfig({ ...enabledTuple, webhookSecretRef: 'env:GITHUB_X' })
    ).toMatchObject({ webhookSecretRef: null, enabled: false })
  })

  it('never carries secret-shaped values through a ref slot', () => {
    const config = normalizeGitHubAppDeploymentConfig({
      appId: '123456',
      privateKeySecretRef: 'super-secret-key-material',
      webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
    })
    expect(config.privateKeySecretRef).toBeNull()
    expect(JSON.stringify(config)).not.toContain('super-secret')
  })
})

describe('gitHubAppConfigFromEnv', () => {
  it('derives file references from the *_FILE path variables without reading them', () => {
    expect(
      gitHubAppConfigFromEnv({
        GITHUB_APP_ID: '123456',
        GITHUB_APP_PRIVATE_KEY_FILE: '/run/secrets/github_app_private_key',
        GITHUB_WEBHOOK_SECRET_FILE: '/run/secrets/github_webhook_secret',
      })
    ).toEqual({ ...enabledTuple, enabled: true })
  })

  it('falls back to the installer-level app id variable', () => {
    const config = gitHubAppConfigFromEnv({
      OPENFLARE_GITHUB_APP_ID: '123456',
      GITHUB_APP_PRIVATE_KEY_FILE: '/run/secrets/github_app_private_key',
      GITHUB_WEBHOOK_SECRET_FILE: '/run/secrets/github_webhook_secret',
    })
    expect(config).toEqual({ ...enabledTuple, enabled: true })
  })

  it('prefers an explicit secret reference over the file path variable', () => {
    const config = gitHubAppConfigFromEnv({
      GITHUB_APP_ID: '123456',
      PLANE_GITHUB_APP_PRIVATE_KEY_SECRET_REF: 'env-file:GITHUB_APP_PRIVATE_KEY_FILE',
      GITHUB_APP_PRIVATE_KEY_FILE: '/run/secrets/github_app_private_key',
      GITHUB_WEBHOOK_SECRET_FILE: '/run/secrets/github_webhook_secret',
    })
    expect(config.privateKeySecretRef).toBe('env-file:GITHUB_APP_PRIVATE_KEY_FILE')
    expect(config.enabled).toBe(true)
  })

  it('stays disabled for the empty disabled-install values', () => {
    expect(
      gitHubAppConfigFromEnv({
        GITHUB_APP_ID: '',
        GITHUB_APP_PRIVATE_KEY_FILE: '',
        GITHUB_WEBHOOK_SECRET_FILE: '',
      })
    ).toEqual({ appId: null, privateKeySecretRef: null, webhookSecretRef: null, enabled: false })
  })

  it('rejects relative or whitespace file paths instead of guessing a reference', () => {
    const config = gitHubAppConfigFromEnv({
      GITHUB_APP_ID: '123456',
      GITHUB_APP_PRIVATE_KEY_FILE: 'relative/key.pem',
      GITHUB_WEBHOOK_SECRET_FILE: '/run/secrets/has space',
    })
    expect(config).toMatchObject({
      privateKeySecretRef: null,
      webhookSecretRef: null,
      enabled: false,
    })
  })
})

describe('assertGitHubAppMatchesDeployment', () => {
  const config = normalizeGitHubAppDeploymentConfig(enabledTuple)

  it('accepts the deployment tuple itself', () => {
    expect(() => assertGitHubAppMatchesDeployment(config, enabledTuple)).not.toThrow()
  })

  it('rejects each mismatching field with a clear, value-free error', () => {
    const cases: Array<[patch: Partial<typeof enabledTuple>, field: string]> = [
      [{ appId: '654321' }, 'GitHub App id'],
      [{ privateKeySecretRef: 'file:/run/secrets/other_key' }, 'private key secret reference'],
      [{ webhookSecretRef: 'env-file:OTHER_WEBHOOK_FILE' }, 'webhook secret reference'],
    ]
    for (const [patch, field] of cases) {
      try {
        assertGitHubAppMatchesDeployment(config, { ...enabledTuple, ...patch })
        expect.unreachable('mismatch must throw')
      } catch (error) {
        // ignore: the test intentionally captures the typed rejection for assertions
        expect(error).toBeInstanceOf(OfControlError)
        const err = error as OfControlError
        expect(err.status).toBe(409)
        expect(err.errorCode).toBe('OF_GITHUB_APP_DEPLOYMENT_MISMATCH')
        expect(err.message).toContain(field)
        expect(err.message).toContain('does not match the GitHub App configured')
        // Neither the submitted nor the configured reference value is echoed.
        expect(err.message).not.toContain('other_key')
        expect(err.message).not.toContain('OTHER_WEBHOOK_FILE')
        expect(err.message).not.toContain('654321')
        expect(err.message).not.toContain('github_app_private_key')
      }
    }
  })

  it('does not constrain registrations when the deployment has no complete tuple', () => {
    const disabled = normalizeGitHubAppDeploymentConfig({ appId: '123456' })
    expect(() =>
      assertGitHubAppMatchesDeployment(disabled, {
        appId: '654321',
        privateKeySecretRef: 'file:/run/secrets/other_key',
        webhookSecretRef: 'env-file:OTHER_WEBHOOK_FILE',
      })
    ).not.toThrow()
  })
})
