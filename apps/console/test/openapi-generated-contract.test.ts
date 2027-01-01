/**
 * Contract between the Console's hand-written API types and the generated
 * Plane OpenAPI schemas.
 *
 * The Console talks to the Plane through its own same-origin proxy, so the
 * response shapes pages consume are declared in `useConsoleApi.ts` (or in a
 * type module split out of it). The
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
// useConsoleApi.ts is the Console API surface; types split out of it under
// the shrink-only file-size budget are scanned with it.
const consoleApiSource = [
  read('app/composables/useConsoleApi.ts'),
  read('app/composables/cellApiTypes.ts'),
  read('app/composables/queueApiTypes.ts'),
  read('app/composables/workflowApiTypes.ts'),
].join('\n')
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
  // Cell capability and page view models assembled by the Console.
  aggregates: [
    'CellPublicTcpCapability',
    'CellDoPlacementStore',
    'CellD1Store',
    'WorkerDetail',
    'ServiceCatalog',
  ],
  // Git-deploy input drafts, status aliases and the Worker deployment job row.
  // Installation and repository-binding records are mapped above;
  // GitDeploymentJobInfo stays console-only because its Console type keeps
  // the older worker status set (without PACKING/HANDED_OFF) and allows null
  // metadata, while WorkerGitDeployment publishes the full status union and
  // an object metadata.
  gitDeploy: [
    'GitDeploymentStatus',
    'GitInstallationStatus',
    'GitInstallationAccountType',
    'GitProviderId',
    'GitTargetType',
    'GitTargetInfo',
    'GitConnectionCreateInput',
    'GitConnectionPatchInput',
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
  // R2 mount target is published inline inside R2Bucket rather than as a
  // separate component schema. KV/R2 deletion answers either the synchronous
  // `{ deleted }` body or the 202 purge-op body inline; the Console reads both
  // through one optional-field view rather than a published component.
  resources: ['R2MountTarget', 'ResourceDeleteResponse'],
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
  // GitHub App setup inputs; GitHubAppInfo is mapped above.
  gitHubApp: ['GitHubAppManifestStart', 'GitHubAppManifestTarget', 'GitHubAppConnectInput'],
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

/**
 * Console-only type names that look like a generated schema (exact or without
 * the `Info` suffix) and the reason the two shapes intentionally differ. Keep
 * this empty while every such type is mapped above; a new entry needs a
 * written reason or a contract mapping instead.
 */
const justifiedConsoleOnlySchemaMatches: Record<string, string> = {}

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
      'message_retention_period_seconds',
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

  it('maps or justifies every console-only type that shadows a generated schema name', () => {
    const generatedSchemaNames = new Set(
      [...generatedSource.matchAll(/^export type (\w+) =/gm)].map((match) => match[1])
    )
    const shadowing = consoleOnlyTypeNames.filter(
      (name) =>
        generatedSchemaNames.has(name) || generatedSchemaNames.has(name.replace(/Info$/, ''))
    )
    expect(shadowing.filter((name) => !justifiedConsoleOnlySchemaMatches[name]?.trim())).toEqual([])
  })

  it('covers resource schemas beyond Queue and Worker', () => {
    expect(Object.keys(consoleOpenApiContract).sort()).toEqual([
      'AppPreviewSettings',
      'Cell',
      'ContainerBuildEnvironment',
      'D1Database',
      'GitConnection',
      'GitHubApp',
      'GitHubInstallation',
      'KvNamespace',
      'MetricSeries',
      'Op',
      'Preview',
      'PreviewSettings',
      'Queue',
      'R2Bucket',
      'Team',
      'VersionPreview',
      'Worker',
      'WorkerBinding',
      'WorkerGitBinding',
      'Workflow',
    ])
  })

  it('keeps the generated Queue fields the Console consumes', () => {
    for (const field of [
      'queue_id: string',
      'team_id: string',
      'cluster_id: string',
      'name: string',
      'delivery_delay_seconds: number | null',
      'message_retention_period_seconds: number | null',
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
      'bucket_id: string',
      'shared_storage: boolean',
      'public_access: boolean',
      'backend:',
      'backend_state:',
      'last_probe?:',
      'checked_at?:',
      'domains?: Array<string>',
      'teamId: string',
      'plan: string | null',
      'workers?: number',
      'quotas?: {',
    ]) {
      expect(generatedSource).toContain(field)
    }
  })

  it('keeps the generated Cell, GitHub App, installation, workflow, op and metric fields', () => {
    for (const field of [
      'capabilities: Record<string, unknown> | null',
      "status?: 'ACTIVE' | 'DRAINING'",
      "credentialSource: 'MANIFEST' | 'CONNECTED' | 'LEGACY'",
      "ownerType: 'User' | 'Organization' | null",
      "accountType: 'User' | 'Organization'",
      'workflow_id: string',
      'class_name: string',
      'seq: number',
      'databaseId: string | null',
      'points: Array<{',
    ]) {
      expect(generatedSource).toContain(field)
    }
  })

  it('keeps the generated preview settings environment fields', () => {
    for (const field of [
      'secret: boolean',
      'value?: string',
      'status:',
      "accessMode: 'TOKEN' | 'PUBLIC'",
    ]) {
      expect(generatedSource).toContain(field)
    }
  })

  it('keeps the generated Git connection, preview and binding fields the Console consumes', () => {
    for (const field of [
      'connectionId: string',
      "provider: 'gitlab' | 'gitea'",
      "status: 'ACTIVE' | 'SUSPENDED' | 'REMOVED'",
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
