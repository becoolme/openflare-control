import { describe, expect, it } from 'vitest'
import {
  installCallbackQuery,
  manifestCallbackQuery,
  manifestStartBody,
} from './admin/githubApps.js'
import { logQuery, numericLogQuery } from './admin/logs.js'
import { hostQuery, numericHostQuery } from './admin/metrics.js'
import { metricsQuery, numericMetricsQuery } from './admin/standaloneContainers.js'
import { listJobsQuery } from './admin/gitDeployments.js'
import { browserRunQuickActionInput } from './admin/browserRun.js'
import { workerEnvBatchInput, workerEnvValueInput } from './admin/config.js'
import { containerEnvBatchInput, containerSecretBatchInput } from './admin/standaloneContainers.js'
import { deploySourceInput, jsonVariableMap } from './admin/workerVersionSchemas.js'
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

describe('jsonVars string values point at the text-variable endpoint', () => {
  it('names PUT .../vars/{key} for a string under a valid name', () => {
    const parsed = jsonVariableMap.safeParse({ NAME: 'text' })
    expect(parsed.success).toBe(false)
    if (parsed.success) return
    expect(parsed.error.issues[0]?.path).toEqual(['NAME'])
    expect(parsed.error.issues[0]?.message).toContain('PUT .../vars/{key}')
  })

  it('keeps the binding-name guidance for an invalid name', () => {
    const parsed = jsonVariableMap.safeParse({ 'not a name': 1 })
    expect(parsed.success).toBe(false)
    if (parsed.success) return
    expect(parsed.error.issues[0]?.message).toContain('valid binding name')
    expect(parsed.error.issues[0]?.message).not.toContain('PUT .../vars/{key}')
  })

  it('accepts non-string JSON values', () => {
    expect(jsonVariableMap.safeParse({ X: 1, Y: [true, null] }).success).toBe(true)
  })
})

describe('batch var/secret inputs', () => {
  it('accepts distinct worker entries and rejects duplicates, empty and oversized batches', () => {
    const entries = [
      { key: 'A', value: '1' },
      { key: 'B', value: '2' },
    ]
    expect(workerEnvBatchInput.safeParse({ entries }).success).toBe(true)
    expect(workerEnvBatchInput.safeParse({ entries: [entries[0], entries[0]] }).success).toBe(false)
    expect(workerEnvBatchInput.safeParse({ entries: [] }).success).toBe(false)
    expect(
      workerEnvBatchInput.safeParse({
        entries: Array.from({ length: 129 }, (_, i) => ({ key: `K${i}`, value: 'v' })),
      }).success
    ).toBe(false)
    expect(
      workerEnvBatchInput.safeParse({ entries: [{ key: 'A', value: 'a\u0000b' }] }).success
    ).toBe(false)
    expect(workerEnvBatchInput.safeParse({ entries, extra: true }).success).toBe(false)
  })

  it('accepts distinct container entries, secret file mounts, and rejects duplicates', () => {
    const entries = [
      { key: 'A', value: '1' },
      { key: 'B', value: '2' },
    ]
    expect(containerEnvBatchInput.safeParse({ entries }).success).toBe(true)
    expect(containerEnvBatchInput.safeParse({ entries: [entries[0], entries[0]] }).success).toBe(
      false
    )
    // Environment entries have no file-mount flag; secret entries do.
    expect(
      containerEnvBatchInput.safeParse({ entries: [{ key: 'A', value: '1', asFile: true }] })
        .success
    ).toBe(false)
    expect(
      containerSecretBatchInput.safeParse({ entries: [{ key: 'A', value: '1', asFile: true }] })
        .success
    ).toBe(true)
    expect(
      containerSecretBatchInput.safeParse({
        entries: [
          { key: 'A', value: '1' },
          { key: 'A', value: '2' },
        ],
      }).success
    ).toBe(false)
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

describe('numeric query conversion for typed read operations', () => {
  it('accepts numeric strings exactly like coercion did', () => {
    for (const raw of <Record<string, string>[]>[
      { limit: '250', since: '1000', until: '2000' },
      { limit: '0' },
      { limit: '-5' },
    ]) {
      const parsed = logQuery.safeParse(numericLogQuery(raw))
      expect(parsed.success, JSON.stringify(raw)).toBe(true)
    }
    expect(logQuery.parse(numericLogQuery({})).limit).toBe(100)
  })

  it('parses the includeInternal flag strictly', () => {
    expect(logQuery.parse(numericLogQuery({ includeInternal: 'true' })).includeInternal).toBe(true)
    expect(logQuery.parse(numericLogQuery({ includeInternal: '1' })).includeInternal).toBe(true)
    expect(logQuery.parse(numericLogQuery({ includeInternal: 'false' })).includeInternal).toBe(
      false
    )
    expect(logQuery.parse(numericLogQuery({})).includeInternal).toBeUndefined()
    expect(logQuery.safeParse(numericLogQuery({ includeInternal: 'yes' })).success).toBe(false)
  })

  it('rejects non-numeric strings and NaN instead of coercing them silently', () => {
    expect(logQuery.safeParse(numericLogQuery({ limit: 'abc' })).success).toBe(false)
    expect(logQuery.safeParse(numericLogQuery({ since: 'soon' })).success).toBe(false)
    expect(hostQuery.safeParse(numericHostQuery({ step: 'fast' })).success).toBe(false)
    expect(metricsQuery.safeParse(numericMetricsQuery({ from: 'x' })).success).toBe(false)
  })

  it('rejects null numeric members instead of coercing them to zero', () => {
    expect(logQuery.safeParse({ since: null }).success).toBe(false)
    expect(logQuery.safeParse({ limit: null }).success).toBe(false)
    expect(hostQuery.safeParse({ from: null }).success).toBe(false)
    expect(hostQuery.safeParse({ to: null }).success).toBe(false)
    expect(metricsQuery.safeParse({ step: null }).success).toBe(false)
  })

  it('keeps the window bounds authoritative after conversion', () => {
    expect(hostQuery.safeParse(numericHostQuery({ step: '999' })).success).toBe(false)
    expect(hostQuery.safeParse(numericHostQuery({ step: '1000' })).success).toBe(true)
    expect(logQuery.safeParse(numericLogQuery({ since: '-1' })).success).toBe(false)
  })

  it('rejects fractional or unsafe magnitudes', () => {
    expect(logQuery.safeParse(numericLogQuery({ limit: '1.5' })).success).toBe(false)
    expect(logQuery.safeParse(numericLogQuery({ limit: '1e30' })).success).toBe(false)
  })
})

describe('typed read-operation query schemas', () => {
  it('pins the git job list filters', () => {
    expect(listJobsQuery.safeParse({ commit: 'aaaa' }).success).toBe(true)
    expect(listJobsQuery.safeParse({ commit: 'not-hex!' }).success).toBe(false)
    expect(listJobsQuery.safeParse({ limit: '20' }).success).toBe(true)
    expect(listJobsQuery.safeParse({ limit: '0' }).success).toBe(false)
    expect(listJobsQuery.safeParse({ limit: '101' }).success).toBe(false)
    expect(listJobsQuery.safeParse({ status: 'QUEUED' }).success).toBe(true)
  })

  it('pins the GitHub App callback query shapes', () => {
    expect(manifestCallbackQuery.safeParse({ code: 'c', state: 's' }).success).toBe(true)
    expect(manifestCallbackQuery.safeParse({ code: 'c' }).success).toBe(false)
    expect(
      installCallbackQuery.safeParse({ setup_action: 'install', state: 's', installation_id: '1' })
        .success
    ).toBe(true)
    expect(installCallbackQuery.safeParse({ setup_action: 'install', state: 's' }).success).toBe(
      true
    )
    expect(installCallbackQuery.safeParse({ setup_action: 'bogus', state: 's' }).success).toBe(
      false
    )
  })
})
