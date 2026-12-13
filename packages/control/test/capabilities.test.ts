import { describe, expect, it } from 'vitest'
import {
  missingCapabilities,
  requiredCapabilities,
  OF_CELL_CAPABILITY_KEYS,
  type OfCapabilityNeeds,
} from '../src/index.js'

const needs = (over: Partial<OfCapabilityNeeds> = {}): OfCapabilityNeeds => ({
  cronCount: 0,
  bindingTypes: [],
  queueConsumerCount: 0,
  workflowCount: 0,
  crossWorkerWorkflowCount: 0,
  serviceEntrypointCount: 0,
  ...over,
})

describe('capability requirements', () => {
  it('maps optional wire fields to their cell generation bits', () => {
    expect(
      requiredCapabilities(
        needs({
          serviceEntrypointCount: 1,
          servicePropsCount: 1,
          queueDeliveryDelayCount: 1,
          workerLoaderCount: 1,
          nonDefaultQuotaCount: 1,
        })
      )
    ).toEqual(['serviceEntrypoint', 'workerLoader', 'quotas', 'serviceProps', 'queueDeliveryDelay'])
  })

  it('gates outbound quotas on the sub-bit, not plain quotas', () => {
    const outbound = requiredCapabilities(
      needs({ quotaDeviation: true, quotaOutboundDeviation: true })
    )
    expect(outbound).toEqual(['quotas', 'quotasOutboundConnections'])
    expect(missingCapabilities(outbound, { quotas: true })).toEqual(['quotasOutboundConnections'])
    expect(
      missingCapabilities(outbound, { quotas: true, quotasOutboundConnections: true })
    ).toEqual([])
    // A plain quota deviation never requires the outbound sub-bit.
    expect(requiredCapabilities(needs({ quotaDeviation: true }))).toEqual(['quotas'])
  })

  it('treats absent/unknown cells as unsupported', () => {
    const required = requiredCapabilities(needs({ servicePropsCount: 1 }))
    expect(missingCapabilities(required, null)).toEqual(['serviceProps'])
    expect(missingCapabilities(required, { serviceProps: false })).toEqual(['serviceProps'])
    expect(missingCapabilities(required, { serviceProps: true })).toEqual([])
  })

  it('keeps the ACK/derived key list as the single source', () => {
    expect(OF_CELL_CAPABILITY_KEYS).toContain('serviceProps')
    expect(OF_CELL_CAPABILITY_KEYS).toContain('queueDeliveryDelay')
    expect(OF_CELL_CAPABILITY_KEYS).toContain('workerLoader')
    expect(OF_CELL_CAPABILITY_KEYS).toContain('quotas')
    expect(OF_CELL_CAPABILITY_KEYS).toContain('quotasOutboundConnections')
    // Newer runtime bits are accepted so an older control plane never
    // rejects a healthy cell's ACK.
    for (const key of [
      'analyticsEngine',
      'flagship',
      'email',
      'images',
      'k2',
      'observability',
      'secretsStore',
      'streamingTailConsumers',
      'unsafeEval',
      'versionMetadata',
      'browser',
      'browserRun',
      'cachePurge',
      'cache',
      'containers',
      'containerMaxInstances',
      'containerRegistryCredentials',
    ]) {
      expect(OF_CELL_CAPABILITY_KEYS).toContain(key)
    }
  })

  it('gates cache-enabled versions on the cache serving bit', () => {
    const required = requiredCapabilities(needs({ cacheDeclared: true }))
    expect(required).toEqual(['cache'])
    expect(requiredCapabilities(needs({ cacheDeclared: false }))).toEqual([])
    expect(missingCapabilities(required, { cache: true })).toEqual([])
    expect(missingCapabilities(required, null)).toEqual(['cache'])
  })

  it('gates BROWSER bindings on the browser capability bit', () => {
    const required = requiredCapabilities(needs({ bindingTypes: ['BROWSER'] }))
    expect(required).toContain('browser')
    expect(missingCapabilities(required, { browser: true })).toEqual([])
    expect(missingCapabilities(required, null)).toEqual(['browser'])
  })

  it('gates R2 bindings on the r2 capability bit', () => {
    const required = requiredCapabilities(needs({ bindingTypes: ['R2'] }))
    expect(required).toEqual(['r2'])
    expect(missingCapabilities(required, { r2: true })).toEqual([])
    expect(missingCapabilities(required, { r2: false })).toEqual(['r2'])
    expect(missingCapabilities(required, null)).toEqual(['r2'])
  })
  it('requires the containers bit for declared containers', () => {
    const required = requiredCapabilities(needs({ containersDeclared: true }))
    expect(required).toEqual(['containers'])
    expect(requiredCapabilities(needs({ containersDeclared: false }))).toEqual([])
    expect(missingCapabilities(required, { containers: true })).toEqual([])
    expect(missingCapabilities(required, null)).toEqual(['containers'])
  })

  it('requires the max-instances sub-bit only for declared concurrency ceilings', () => {
    const required = requiredCapabilities(
      needs({ containersDeclared: true, containerMaxInstancesDeclared: true })
    )
    expect(required).toEqual(['containers', 'containerMaxInstances'])
    expect(missingCapabilities(required, { containers: true })).toEqual(['containerMaxInstances'])
    expect(
      missingCapabilities(required, { containers: true, containerMaxInstances: true })
    ).toEqual([])
  })

  it('requires the instance-types sub-bit only for explicit container instance ceilings', () => {
    const required = requiredCapabilities(
      needs({ containersDeclared: true, containerInstanceTypesDeclared: true })
    )
    expect(required).toEqual(['containers', 'containerInstanceTypes'])
    expect(missingCapabilities(required, { containers: true })).toEqual(['containerInstanceTypes'])
    expect(
      missingCapabilities(required, { containers: true, containerInstanceTypes: true })
    ).toEqual([])
  })
  it('gates signed container credential provenance on its own sub-bit', () => {
    const required = requiredCapabilities(
      needs({ containersDeclared: true, containerRegistryCredentialsDeclared: true })
    )
    expect(required).toEqual(['containers', 'containerRegistryCredentials'])
    expect(missingCapabilities(required, { containers: true })).toEqual([
      'containerRegistryCredentials',
    ])
    expect(
      missingCapabilities(required, { containers: true, containerRegistryCredentials: true })
    ).toEqual([])
    expect(requiredCapabilities(needs({ containerRegistryCredentialsDeclared: false }))).toEqual([])
  })
})
