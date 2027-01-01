import { describe, expect, it } from 'vitest'
import {
  collectCrossWorkerTargets,
  isCloudflareR2BucketName,
  isOfPrefixedHostname,
  matchPrefixedRouteBase,
  normalizeOfCellCapabilities,
  ofCellCapabilitiesSchema,
  validOfCronExpression,
  validOfServiceEntrypoint,
  ofQuotaSchema,
  wildcardOverlapsOfPrefix,
} from '../src/index.js'

describe('cross-worker target collection', () => {
  it('dedupes and excludes self references', () => {
    const targets = collectCrossWorkerTargets(
      'self',
      [
        { type: 'SERVICE', resourceId: 'a' },
        { type: 'SERVICE', resourceId: 'a' },
        { type: 'DO', resourceId: 'b:K' },
        { type: 'DO', resourceId: 'self:K' },
        { type: 'KV', resourceId: 'ignored' },
      ],
      ['c', null, 'self']
    )
    expect(targets).toEqual([
      { workerId: 'a', requireActive: true, kind: 'service' },
      { workerId: 'b', requireActive: false, kind: 'durableObject' },
      { workerId: 'c', requireActive: false, kind: 'workflow' },
    ])
  })
})

describe('capability bits', () => {
  it('normalizes unknown keys away and non-true bits to false', () => {
    expect(
      normalizeOfCellCapabilities({
        cron: true,
        assets: 'yes',
        kv: 1,
        extra: true,
        containerStoppedVolumeArchive: true,
      })
    ).toEqual({
      cron: true,
      assets: false,
      edgeSecurity: false,
      edgeSecurityV2: false,
      d1: false,
      queue: false,
      workflows: false,
      workflowsOps: false,
      workflowsCrossWorker: false,
      workflowsQueueAdmission: false,
      d1CellOps: false,
      d1Takeover: false,
      d1Transfer: false,
      storagePurge: false,
      vectorizePurge: false,
      kv: false,
      r2: false,
      serviceEntrypoint: false,
      workerLoader: false,
      quotas: false,
      quotasOutboundConnections: false,
      serviceProps: false,
      standaloneContainers: false,
      queueDeliveryDelay: false,
      queueMessageRetention: false,
      analyticsEngine: false,
      flagship: false,
      email: false,
      images: false,
      k2: false,
      vectorize: false,
      observability: false,
      secretsStore: false,
      tailConsumers: false,
      streamingTailConsumers: false,
      unsafeEval: false,
      versionMetadata: false,
      jsonBindings: false,
      browser: false,
      ai: false,
      browserRun: false,
      cachePurge: false,
      containers: false,
      containerInstanceTypes: false,
      containerMaxInstances: false,
      containerRegistryCredentials: false,
      queueHttpDlq: false,
      queueHttpPull: false,
      cache: false,
      containerTcpPorts: false,
      containerVolumeBackup: false,
      containerStoppedVolumeArchive: true,
      containerExec: false,
      containerVolumeRestore: false,
      containerMigrationPrepare: false,
      containerStoppedState: false,
      containerStopTimeout: false,
      versionTrafficSplits: false,
      mtlsCertificates: false,
      nodeUpdater: false,
      doExport: false,
      doPreDeployRestore: false,
      doFailoverFence: false,
      placementGeneration: false,
      tcpIngress: false,
    })
    expect(normalizeOfCellCapabilities(null)).toBeNull()
    expect(normalizeOfCellCapabilities([])).toBeNull()
  })

  it('preserves a release-train version and validates malformed trainVersion values', () => {
    expect(
      normalizeOfCellCapabilities({
        cron: true,
        assets: true,
        nodeUpdater: true,
        trainVersion: 'v2.1.0',
      })
    ).toMatchObject({ nodeUpdater: true, trainVersion: 'v2.1.0' })
    expect(
      normalizeOfCellCapabilities({ cron: true, assets: true, trainVersion: 'latest' })
    ).not.toHaveProperty('trainVersion')
    expect(
      ofCellCapabilitiesSchema.safeParse({ cron: true, assets: true, trainVersion: 'v2.1.0-rc.2' })
        .success
    ).toBe(true)
    expect(
      ofCellCapabilitiesSchema.safeParse({ cron: true, assets: true, trainVersion: 'latest' })
        .success
    ).toBe(false)
  })
})

describe('route-base guards', () => {
  const policies = [{ domain: 'example.com', labelPrefix: 'w-' }]

  it('matches only prefixed labels inside the domain', () => {
    expect(matchPrefixedRouteBase('w-a.example.com', policies)).toEqual(policies[0])
    expect(matchPrefixedRouteBase('a.example.com', policies)).toBeUndefined()
    expect(matchPrefixedRouteBase('w-a.other.com', policies)).toBeUndefined()
    expect(isOfPrefixedHostname('W-B.Example.com', policies)).toBe(true)
  })

  it('refuses wildcards that would cover a prefixed namespace', () => {
    expect(wildcardOverlapsOfPrefix('*.example.com', policies)).toBe(true)
    expect(wildcardOverlapsOfPrefix('*.other.com', policies)).toBe(false)
    expect(wildcardOverlapsOfPrefix('example.com', policies)).toBe(true)
  })
})

describe('quotas and cron validation', () => {
  it('bounds quotas and rejects unknown keys', () => {
    expect(
      ofQuotaSchema.safeParse({
        cpuMs: 50,
        memoryMb: 128,
        subrequests: 50,
        outboundConnections: 16,
      }).success
    ).toBe(true)
    expect(
      ofQuotaSchema.safeParse({
        cpuMs: 0,
        memoryMb: 128,
        subrequests: 50,
        outboundConnections: 16,
      }).success
    ).toBe(false)
    expect(
      ofQuotaSchema.safeParse({
        cpuMs: 50,
        memoryMb: 128,
        subrequests: 50,
        outboundConnections: 16,
        extra: true,
      }).success
    ).toBe(false)
  })

  it('accepts five-field cron expressions only', () => {
    expect(validOfCronExpression('*/5 * * * *')).toBe(true)
    expect(validOfCronExpression('0 0 * * MON')).toBe(true)
    expect(validOfCronExpression('@daily')).toBe(false)
    expect(validOfCronExpression('* * * *')).toBe(false)
    expect(validOfCronExpression('60 * * * *')).toBe(false)
    expect(validOfCronExpression('* * * * * *')).toBe(false)
  })

  it('uses Cloudflare day-of-week numbering (1=Sunday..7=Saturday, no 0)', () => {
    expect(validOfCronExpression('0 0 * * 1-7')).toBe(true)
    expect(validOfCronExpression('0 0 * * 5-7')).toBe(true)
    expect(validOfCronExpression('0 0 * * 0')).toBe(false)
    expect(validOfCronExpression('0 0 * * 0-7')).toBe(false)
    expect(validOfCronExpression('0 0 * * 7-5')).toBe(false)
    expect(validOfCronExpression('0 0 * * 6-8')).toBe(false)
    // Mixed name/numeric ranges order on the same internal scale:
    // 2 and MON are the same day, so 2-MON is a valid degenerate range.
    expect(validOfCronExpression('0 0 * * 2-MON')).toBe(true)
    expect(validOfCronExpression('0 0 * * MON-2')).toBe(true)
    expect(validOfCronExpression('0 0 * * FRI-SUN')).toBe(true)
    expect(validOfCronExpression('0 0 * * SUN-SUN')).toBe(true)
    expect(validOfCronExpression('0 0 * * SAT-SUN')).toBe(true)
  })

  it('accepts Cloudflare day modifiers in dom/dow positions only', () => {
    // day-of-month: L (last day), LW (last weekday), nW (nearest weekday)
    expect(validOfCronExpression('0 0 L * *')).toBe(true)
    expect(validOfCronExpression('0 0 LW * *')).toBe(true)
    expect(validOfCronExpression('0 0 lw * *')).toBe(true)
    expect(validOfCronExpression('0 0 15W * *')).toBe(true)
    expect(validOfCronExpression('0 0 15w * *')).toBe(true)
    expect(validOfCronExpression('0 0 L,15W * *')).toBe(true)
    expect(validOfCronExpression('0 0 32W * *')).toBe(false)
    expect(validOfCronExpression('0 0 W * *')).toBe(false)
    expect(validOfCronExpression('0 0 L/2 * *')).toBe(false)
    // day-of-week: xL (last x-weekday), x#n (nth x-weekday, n 1-5)
    expect(validOfCronExpression('0 0 * * 6L')).toBe(true)
    expect(validOfCronExpression('0 0 * * FRIL')).toBe(true)
    expect(validOfCronExpression('0 0 * * MON#2')).toBe(true)
    expect(validOfCronExpression('0 0 * * 5#3')).toBe(true)
    expect(validOfCronExpression('0 0 * * MON#6')).toBe(false)
    expect(validOfCronExpression('0 0 * * L#2')).toBe(false)
    expect(validOfCronExpression('0 0 * * L')).toBe(false)
    expect(validOfCronExpression('0 0 * * 8L')).toBe(false)
    // modifiers are not valid in other positions
    expect(validOfCronExpression('L * * * *')).toBe(false)
    expect(validOfCronExpression('0 L * * *')).toBe(false)
    expect(validOfCronExpression('0 0 * L *')).toBe(false)
  })
})

describe('service entrypoints and R2 bucket names', () => {
  it('reserves the Of/of prefix for system entrypoints', () => {
    expect(validOfServiceEntrypoint('MyEntry')).toBe(true)
    expect(validOfServiceEntrypoint('OfInternal')).toBe(false)
    expect(validOfServiceEntrypoint('ofInternal')).toBe(false)
    expect(validOfServiceEntrypoint('Of')).toBe(false)
    expect(validOfServiceEntrypoint('of_x')).toBe(false)
    expect(validOfServiceEntrypoint('Of2')).toBe(false)
  })

  it('keeps ordinary words that merely start with "of" available', () => {
    for (const name of ['offer', 'Office', 'OfficeHours', 'often']) {
      expect(validOfServiceEntrypoint(name)).toBe(true)
    }
  })

  it('accepts bucket names the platform may create', () => {
    expect(isCloudflareR2BucketName('my-bucket')).toBe(true)
    expect(isCloudflareR2BucketName('of-mine')).toBe(false)
    expect(isCloudflareR2BucketName('ab')).toBe(false)
    expect(isCloudflareR2BucketName('UPPER')).toBe(false)
  })
})
