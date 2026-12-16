/**
 * Contract between the Console's hand-written API types and the generated
 * Plane OpenAPI schemas.
 *
 * The Console talks to the Plane through its own same-origin proxy, so the
 * response shapes pages consume are declared in `useConsoleApi.ts`. The
 * generated `plane-openapi.v1.ts` is the published Plane contract. These tests
 * keep the schema-backed part of that surface mapped and checked, and require
 * every other exported Console API type to be listed explicitly as
 * console-only instead of silently missing a schema check.
 *
 * The assignability assertions themselves live in
 * `app/types/console-openapi-contract.ts` so the normal Console typecheck gate
 * checks them; this file verifies the inventory and recorded fixtures.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { consoleOpenApiContract } from '~/types/console-openapi-contract'

const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8')
const consoleApiSource = read('app/composables/useConsoleApi.ts')
const generatedSource = read('app/types/generated/plane-openapi.v1.ts')

const exportedConsoleApiTypes = [
  ...consoleApiSource.matchAll(/^export (?:interface|type) (\w+)/gm),
].map((match) => match[1])

const mappedConsoleTypes = new Set(
  Object.values(consoleOpenApiContract).map((entry) => entry.consoleType)
)

/**
 * Console API types that have no published schema component. Each group has
 * to say why, so a new type cannot join the inventory without a decision.
 */
const consoleOnlyTypes = {
  // Cell-wide aggregates and page view models assembled by the Console.
  aggregates: ['CellInfo', 'CellPublicTcpCapability', 'WorkerDetail', 'ServiceCatalog'],
  // Git-deploy jobs and installation records publish no component schemas;
  // preview rows and settings are mapped above.
  gitDeploy: [
    'GitDeploymentStatus',
    'GitInstallationStatus',
    'GitInstallationAccountType',
    'GitInstallationInfo',
    'GitProviderId',
    'GitTargetType',
    'GitTargetInfo',
    'GitConnectionCreateInput',
    'GitConnectionPatchInput',
    'GitRepositoryBindingInfo',
    'GitDeploymentBuildLogTail',
    'GitDeploymentJobMetadata',
    'GitDeploymentJobInfo',
    'VersionInfo',
    'GitBindingInput',
    'GitInstallationInput',
    'GitDeploymentCancelOutcome',
    'GitPreviewStatus',
    'GitImportInput',
    'GitCatalogRepository',
    'GitBranchTip',
    'GitSource',
    'GitBuildVariable',
  ],
  // Resource details that are not part of the published component schemas.
  resources: ['R2MountTarget', 'WorkflowInfo'],
  // Console server features with no Plane OpenAPI route.
  browserRun: [
    'BrowserRunBindingInfo',
    'BrowserRunWorkerInfo',
    'BrowserRunSupportInfo',
    'BrowserRunOverview',
    'BrowserRunListItem',
    'BrowserRunQuickActionResult',
  ],
  metricsAndStats: [
    'WorkerMetricsInfo',
    'MetricsInfo',
    'D1StatsInfo',
    'R2StatsInfo',
    'QueueStatsInfo',
    'WorkflowStatsInfo',
    'DoStatsInfo',
    'InstanceInfo',
    'InstanceListInfo',
    'OpInfo',
    'MetricSeries',
    'MetricRangeParams',
    'HostMetricsInfo',
    'ContainerMetricsInfo',
    'MetricAlert',
  ],
  updater: [
    'UpdateJobStatus',
    'UpdateJob',
    'UpdateReleaseNotesVersion',
    'UpdateReleaseNotes',
    'UpdateStatus',
    'UpdateCheck',
  ],
  deployInput: ['DeploySourceInput'],
  gitHubApp: [
    'GitHubAppInfo',
    'GitHubAppManifestStart',
    'GitHubAppManifestTarget',
    'GitHubAppConnectInput',
  ],
  // Signed advisory feed view; the system advisories route publishes no
  // component schemas.
  advisories: [
    'AdvisorySeverity',
    'AdvisoryAnnounce',
    'SystemAdvisory',
    'AdvisoryFeedSummary',
    'SystemAdvisories',
  ],
} as const

const consoleOnlyTypeNames = Object.values(consoleOnlyTypes).flat()

const recordedFixtures = [
  {
    file: 'd1-list.recorded.v1.json',
    collection: 'databases',
    required: ['database_id', 'team_id', 'cluster_id', 'name', 'created_at'],
  },
  {
    file: 'hyperdrive-list.recorded.v1.json',
    collection: 'hyperdrives',
    required: ['hyperdrive_id', 'team_id', 'cluster_id', 'name', 'origin'],
  },
  {
    file: 'kv-list.recorded.v1.json',
    collection: 'namespaces',
    required: [
      'namespaceId',
      'physicalId',
      'teamId',
      'clusterId',
      'title',
      'sharedStorage',
      'createdAt',
    ],
  },
  {
    file: 'queue-list.recorded.v1.json',
    collection: 'queues',
    required: [
      'queue_id',
      'team_id',
      'cluster_id',
      'name',
      'delivery_delay_seconds',
      'http_pull',
      'http_max_retries',
      'http_dead_letter_queue',
      'created_at',
    ],
  },
  {
    file: 'r2-list.recorded.v1.json',
    collection: 'buckets',
    required: ['bucket_id', 'bucket_name', 'team_id', 'cluster_id', 'created_at'],
  },
  {
    file: 'worker-list.recorded.v1.json',
    collection: 'workers',
    required: [
      'workerId',
      'teamId',
      'clusterId',
      'name',
      'status',
      'activeVersionId',
      'entrypoint',
      'compatibilityDate',
      'statusReason',
      'deployedAt',
    ],
  },
] as const

describe('generated Console/OpenAPI contract types', () => {
  it('classifies every exported Console API type as schema-backed or console-only', () => {
    const classified = [...mappedConsoleTypes, ...consoleOnlyTypeNames]
    expect(new Set(classified).size).toBe(classified.length)
    expect([...new Set(exportedConsoleApiTypes)].sort()).toEqual([...classified].sort())
  })

  it('maps only schemas and Console types that exist in the sources', () => {
    for (const schemaName of Object.keys(consoleOpenApiContract)) {
      expect(generatedSource).toMatch(new RegExp(`^export type ${schemaName} =`, 'm'))
    }
    for (const consoleType of mappedConsoleTypes) {
      expect(consoleApiSource).toMatch(
        new RegExp(`^export (?:interface|type) ${consoleType}\\b`, 'm')
      )
    }
  })

  it('keeps every schema assignment satisfied', () => {
    for (const entry of Object.values(consoleOpenApiContract)) {
      expect(['schema-consumed', 'console-subset']).toContain(entry.direction)
      expect(entry.compatible).toBe(true)
    }
  })

  it('covers resource schemas beyond Queue and Worker', () => {
    expect(Object.keys(consoleOpenApiContract).sort()).toEqual([
      'AppPreviewSettings',
      'ContainerBuildEnvironment',
      'D1Database',
      'GitConnection',
      'KvNamespace',
      'Preview',
      'PreviewSettings',
      'Queue',
      'R2Bucket',
      'Team',
      'VersionPreview',
      'Worker',
      'WorkerBinding',
    ])
  })

  it('keeps the generated Queue fields the Console consumes', () => {
    for (const field of [
      'queue_id: string',
      'team_id: string',
      'cluster_id: string',
      'name: string',
      'delivery_delay_seconds: number | null',
      'http_pull: boolean',
      'http_max_retries: number',
      'http_dead_letter_queue: string | null',
      'created_at: string',
    ]) {
      expect(generatedSource).toContain(field)
    }
  })

  it('keeps the generated Worker fields the Console consumes', () => {
    for (const field of [
      'workerId: string',
      'teamId: string',
      'name: string',
      'status: string',
      'activeVersionId: string | null',
      'entrypoint: string',
      'compatibilityDate: string',
      'statusReason: string | null',
      'deployedAt: string | null',
    ]) {
      expect(generatedSource).toContain(field)
    }
  })

  it('keeps the generated D1 and KV fields the Console consumes', () => {
    for (const field of [
      'database_id: string',
      'team_id: string',
      'cluster_id: string',
      'namespaceId: string',
      'physicalId: string',
      'title: string',
      'createdAt: string',
    ]) {
      expect(generatedSource).toContain(field)
    }
  })

  it('keeps the generated R2 and Team fields the Console consumes', () => {
    for (const field of [
      'bucket_name: string',
      'teamId: string',
      'plan: string | null',
      'workers?: number',
      'quotas?: {',
    ]) {
      expect(generatedSource).toContain(field)
    }
  })

  it('keeps the generated Git connection, preview and binding fields the Console consumes', () => {
    for (const field of [
      'connectionId: string',
      'provider: string',
      'hasAccessToken: true',
      'accessMode: ',
      'permissionRead?: boolean',
      'permissionWrite?: boolean',
    ]) {
      expect(generatedSource).toContain(field)
    }
  })

  it('keeps recorded Console proxy fixtures aligned with the Console resource fields', () => {
    for (const { file, collection, required } of recordedFixtures) {
      const fixture = JSON.parse(
        readFileSync(join(process.cwd(), '../../contract/fixtures/console', file), 'utf8')
      ) as {
        source: string
        response: { status: number; body: { data: Record<string, Record<string, unknown>[]> } }
      }
      expect(fixture.source).toContain('real Plane through real Console')
      expect(fixture.response.status).toBe(200)
      const rows = fixture.response.body.data[collection]
      expect(Array.isArray(rows)).toBe(true)
      expect(rows.length).toBeGreaterThan(0)
      for (const row of rows) {
        expect(Object.keys(row)).toEqual(expect.arrayContaining(required))
      }
    }
  })
})
