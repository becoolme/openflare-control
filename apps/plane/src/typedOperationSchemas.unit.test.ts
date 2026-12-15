import { describe, expect, it } from 'vitest'
import { manifestStartBody } from './admin/githubApps.js'
import { browserRunQuickActionInput } from './admin/browserRun.js'
import { workerEnvValueInput } from './admin/config.js'
import { deploySourceInput } from './admin/workerVersionSchemas.js'
import { envValue as containerEnvValue } from './containerSpec.js'
import { isValidGitHubOwner } from './gitDeploymentModel.js'

describe('GitHub App manifest organization', () => {
  it('accepts exactly the owners isValidGitHubOwner accepts', () => {
    const samples = [
      'a',
      'ab',
      'a-b',
      'a--b',
      'a1',
      '1',
      'a-1',
      'a'.repeat(39),
      'a'.repeat(37) + '-b',
      '',
      '-a',
      'a-',
      'ab-',
      'a_b',
      'a b',
      'a'.repeat(40),
      'a'.repeat(38) + '-',
    ]
    for (const organization of samples) {
      expect(
        manifestStartBody.safeParse({ ownerType: 'Organization', organization }).success,
        organization
      ).toBe(isValidGitHubOwner(organization))
    }
  })

  it('keeps organization optional and nullable for user-owned Apps', () => {
    expect(manifestStartBody.safeParse({}).success).toBe(true)
    expect(manifestStartBody.safeParse({ organization: null }).success).toBe(true)
  })
})

describe('deploy-source input schema', () => {
  const modules = [{ name: 'main.js', text: 'export default {}' }]

  it('applies the deploy defaults to a minimal source deploy', () => {
    const parsed = deploySourceInput.parse({ modules })
    expect(parsed.activate).toBe(true)
    expect(parsed.publish).toBe(true)
    expect(parsed.compatibilityDate).toBe('2025-01-01')
  })

  it('rejects unknown fields and empty module lists', () => {
    expect(deploySourceInput.safeParse({ modules, nope: 1 }).success).toBe(false)
    expect(deploySourceInput.safeParse({ modules: [] }).success).toBe(false)
  })

  it('accepts a null baseVersionId and non-string jsonVars values only', () => {
    expect(deploySourceInput.safeParse({ modules, baseVersionId: null }).success).toBe(true)
    expect(
      deploySourceInput.safeParse({ modules, baseVersionId: 'v1', jsonVars: { X: 1 } }).success
    ).toBe(true)
    expect(
      deploySourceInput.safeParse({ modules, baseVersionId: 'v1', jsonVars: { X: 'str' } }).success
    ).toBe(false)
  })
})

describe('env value NUL rejection', () => {
  // Postgres `text` cannot store NUL: a value containing one must be a
  // field-level 400 at the schema, not a 500 at insert.
  const withNul = 'a\u0000b'

  it('rejects NUL in worker var/secret values', () => {
    expect(workerEnvValueInput.safeParse({ value: withNul }).success).toBe(false)
    expect(workerEnvValueInput.safeParse({ value: 'plain' }).success).toBe(true)
  })

  it('rejects NUL in container env values', () => {
    expect(containerEnvValue.safeParse(withNul).success).toBe(false)
    expect(containerEnvValue.safeParse('plain').success).toBe(true)
  })

  it('rejects NUL in deploy-source string vars', () => {
    const modules = [{ name: 'main.js', text: 'export default {}' }]
    expect(deploySourceInput.safeParse({ modules, vars: { X: withNul } }).success).toBe(false)
    expect(deploySourceInput.safeParse({ modules, vars: { X: 'plain' } }).success).toBe(true)
  })
})

describe('Browser Run quick-action input schema', () => {
  it('requires exactly one of url or html, with an http/https url', () => {
    expect(
      browserRunQuickActionInput.safeParse({ input: { url: 'https://example.test/' } }).success
    ).toBe(true)
    expect(browserRunQuickActionInput.safeParse({ input: { html: '<p>x</p>' } }).success).toBe(true)
    expect(
      browserRunQuickActionInput.safeParse({
        input: { url: 'https://example.test/', html: '<p>x</p>' },
      }).success
    ).toBe(false)
    expect(browserRunQuickActionInput.safeParse({ input: {} }).success).toBe(false)
    expect(
      browserRunQuickActionInput.safeParse({ input: { url: 'ftp://example.test/x' } }).success
    ).toBe(false)
  })

  it('leaves the expiresAt distance bound to the handler', () => {
    // The structural schema accepts any in-range epoch; the handler rejects
    // values more than MAX_BROWSER_RUN_EXPIRY_SECONDS ahead.
    expect(
      browserRunQuickActionInput.safeParse({
        input: { html: '<p>x</p>' },
        expiresAt: 4_102_444_800,
      }).success
    ).toBe(true)
  })
})
