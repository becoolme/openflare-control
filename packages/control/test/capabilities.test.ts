import { describe, expect, it } from 'vitest'
import {
  missingCapabilities,
  normalizeOfCellCapabilities,
  ofCellCapabilitiesSchema,
  requiredCapabilities,
  d1StoreOf,
  doPlacementStoreOf,
  storageDomainOf,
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
    expect(OF_CELL_CAPABILITY_KEYS).toContain('workflowsQueueAdmission')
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
      'containerStoppedVolumeArchive',
    ]) {
      expect(OF_CELL_CAPABILITY_KEYS).toContain(key)
    }
  })

  it('drops unknown ACK bits and public-TCP fields while keeping known types strict', () => {
    const parsed = ofCellCapabilitiesSchema.safeParse({
      cron: true,
      assets: true,
      containerTcpPorts: true,
      someFutureBit: true,
      standaloneContainersPublicTcp: {
        address: '203.0.113.10',
        portRange: [20000, 20999],
        someFutureField: 'ignored',
      },
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data).not.toHaveProperty('someFutureBit')
      expect(parsed.data.standaloneContainersPublicTcp).toEqual({
        address: '203.0.113.10',
        portRange: [20000, 20999],
      })
    }

    expect(
      ofCellCapabilitiesSchema.safeParse({ cron: 'yes', assets: true, someFutureBit: true }).success
    ).toBe(false)
    expect(
      ofCellCapabilitiesSchema.safeParse({
        cron: true,
        assets: true,
        containerTcpPorts: 'yes',
      }).success
    ).toBe(false)
    expect(
      ofCellCapabilitiesSchema.safeParse({
        cron: true,
        assets: true,
        standaloneContainersPublicTcp: {
          address: '203.0.113.10',
          portRange: [20999, 20000],
        },
      }).success
    ).toBe(false)
  })

  it('gates workflow queue admission fields on the admission capability bit', () => {
    const required = requiredCapabilities(needs({ workflowQueueAdmissionDeclared: true }))
    expect(required).toEqual(['workflowsQueueAdmission'])
    expect(requiredCapabilities(needs())).toEqual([])
    expect(missingCapabilities(required, { workflows: true })).toEqual(['workflowsQueueAdmission'])
    expect(missingCapabilities(required, { workflowsQueueAdmission: true })).toEqual([])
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

describe('storageDomain capability', () => {
  const domain = 'a'.repeat(64)

  it('keeps a well-formed fingerprint on the ACK', () => {
    const parsed = ofCellCapabilitiesSchema.parse({
      cron: true,
      assets: true,
      storageDomain: domain,
    })
    expect(parsed.storageDomain).toBe(domain)
    expect(storageDomainOf(parsed)).toBe(domain)
  })

  it('accepts an ACK without it (local storage)', () => {
    const parsed = ofCellCapabilitiesSchema.parse({ cron: true, assets: true })
    expect(parsed).not.toHaveProperty('storageDomain')
    expect(storageDomainOf(parsed)).toBeNull()
  })

  it('rejects a malformed fingerprint like any other known field', () => {
    for (const bad of [
      '',
      'ABCDEF0123456789',
      'a'.repeat(15),
      'a'.repeat(65),
      'zz'.repeat(10),
      1,
    ]) {
      expect(
        ofCellCapabilitiesSchema.safeParse({ cron: true, assets: true, storageDomain: bad })
          .success,
        String(bad)
      ).toBe(false)
    }
  })

  it('survives normalisation of a stored capability object', () => {
    expect(normalizeOfCellCapabilities({ cron: true, storageDomain: domain })?.storageDomain).toBe(
      domain
    )
    expect(
      normalizeOfCellCapabilities({ cron: true, storageDomain: 'not-hex' })
    ).not.toHaveProperty('storageDomain')
    expect(storageDomainOf({ storageDomain: null })).toBeNull()
    expect(storageDomainOf(null)).toBeNull()
  })
})

describe('doPlacementStore capability', () => {
  const store = {
    fingerprint: 'b'.repeat(64),
    snapshotsEnabled: true,
    walEnabled: false,
  }

  it('keeps a well-formed placement-store descriptor on the ACK', () => {
    const parsed = ofCellCapabilitiesSchema.parse({
      cron: true,
      assets: true,
      doPlacementStore: { ...store, someFutureField: 'ignored' },
    })
    expect(parsed.doPlacementStore).toEqual(store)
    expect(doPlacementStoreOf(parsed)).toEqual(store)
  })

  it('accepts an ACK without it (local placement)', () => {
    const parsed = ofCellCapabilitiesSchema.parse({ cron: true, assets: true })
    expect(parsed).not.toHaveProperty('doPlacementStore')
    expect(doPlacementStoreOf(parsed)).toBeNull()
  })

  it('rejects malformed descriptors like any other known field', () => {
    for (const bad of [
      {},
      { ...store, fingerprint: '' },
      { ...store, fingerprint: 'ABCDEF0123456789' },
      { ...store, fingerprint: 'b'.repeat(15) },
      { ...store, fingerprint: 'b'.repeat(65) },
      { ...store, fingerprint: 'zz'.repeat(10) },
      { ...store, snapshotsEnabled: 'yes' },
      { ...store, walEnabled: 0 },
      'not-an-object',
    ]) {
      expect(
        ofCellCapabilitiesSchema.safeParse({ cron: true, assets: true, doPlacementStore: bad })
          .success,
        JSON.stringify(bad)
      ).toBe(false)
    }
  })

  it('survives normalisation of a stored capability object', () => {
    expect(
      normalizeOfCellCapabilities({ cron: true, doPlacementStore: store })?.doPlacementStore
    ).toEqual(store)
    expect(
      normalizeOfCellCapabilities({
        cron: true,
        doPlacementStore: { ...store, fingerprint: 'not-hex' },
      })
    ).not.toHaveProperty('doPlacementStore')
    expect(doPlacementStoreOf({ doPlacementStore: null })).toBeNull()
    expect(doPlacementStoreOf(null)).toBeNull()
  })
})

describe('d1Store capability', () => {
  const fingerprint = 'c'.repeat(64)
  const writerAddr = 'http://of-sql-writer:8082'

  it('accepts a fingerprint string or an object with the target writer address', () => {
    const parsedString = ofCellCapabilitiesSchema.parse({
      cron: true,
      assets: true,
      d1Takeover: true,
      d1Store: fingerprint,
    })
    expect(parsedString.d1Takeover).toBe(true)
    expect(parsedString.d1Store).toBe(fingerprint)
    expect(d1StoreOf(parsedString)).toEqual({ fingerprint })

    const parsedObject = ofCellCapabilitiesSchema.parse({
      cron: true,
      assets: true,
      d1Store: { fingerprint, writerAddr, someFutureField: 'ignored' },
    })
    expect(parsedObject.d1Store).toEqual({ fingerprint, writerAddr })
    expect(d1StoreOf(parsedObject)).toEqual({ fingerprint, writerAddr })

    const separate = ofCellCapabilitiesSchema.parse({
      cron: true,
      assets: true,
      d1Store: fingerprint,
      d1WriterAddr: writerAddr,
    })
    expect(d1StoreOf(separate)).toEqual({ fingerprint, writerAddr })
  })

  it('drops malformed descriptors and rejects malformed known fields', () => {
    for (const bad of [
      '',
      'ABCDEF0123456789',
      'c'.repeat(15),
      'c'.repeat(65),
      'zz'.repeat(10),
      1,
      { fingerprint: 'not-hex' },
      { fingerprint: 'c'.repeat(16), writerAddr: 'ftp://writer' },
      { fingerprint: 'c'.repeat(16), writerAddr: 'http://writer/' },
    ]) {
      expect(
        ofCellCapabilitiesSchema.safeParse({ cron: true, assets: true, d1Store: bad }).success,
        JSON.stringify(bad)
      ).toBe(false)
    }
    expect(
      normalizeOfCellCapabilities({ cron: true, d1Store: { fingerprint: 'not-hex' } })
    ).not.toHaveProperty('d1Store')
    expect(
      normalizeOfCellCapabilities({ cron: true, d1Store: fingerprint, d1WriterAddr: 'no-scheme' })
    ).not.toHaveProperty('d1WriterAddr')
    expect(d1StoreOf({ d1Store: null })).toBeNull()
    expect(d1StoreOf(null)).toBeNull()
  })
})
