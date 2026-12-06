import { z } from 'zod'
import { createApiKeyInput, patchApiKeyInput } from '../admin/apiKeys.js'
import { bindingRecordSchema } from '../admin/bindingSchema.js'
import { addHostnameInput, defaultHostnameInput, workerEnvValueInput } from '../admin/config.js'
import { createContainerInput, patchContainerInput } from '../containerSpec.js'
import {
  createEnvironmentInput,
  createProjectInput,
  patchEnvironmentInput,
  patchProjectInput,
} from '../admin/projects.js'
import { createD1DatabaseInput, d1QueryInput } from '../admin/services/d1.js'
import { createHyperdriveInput } from '../admin/services/hyperdrive.js'
import { createKvNamespaceInput } from '../admin/services/kv.js'
import {
  createQueueInput,
  patchQueueInput,
  sendQueueMessagesInput,
} from '../admin/services/queues.js'
import { createR2BucketInput } from '../admin/services/r2.js'
import { createTeamInput, patchTeamInput } from '../admin/teams.js'
import { createWorkerInput, deployBody, patchWorkerInput, versionBody } from '../admin/workers.js'

/**
 * Typed request/response contracts for the stable management surface.
 *
 * Request schemas are the exact zod validators the handlers run, imported
 * from the route modules — the spec cannot drift from validation. Response
 * schemas mirror the module mappers (`mapTeam`, `mapWorker`, ...) and the raw
 * row shapes the service endpoints return; they are loose objects, so adding
 * a field is never a breaking change, while removing a documented one is
 * caught by `scripts/openapi-diff.mjs`.
 *
 * Operations without an entry here are still documented (path, parameters,
 * auth, scope) with a generic `{data}` envelope and `x-openflare-typed: false`.
 */

/** Named schemas, emitted under `components.schemas`. */
export const components = z.registry<{ id: string; description?: string }>()

const named = <T extends z.ZodType>(id: string, schema: T, description?: string): T => {
  components.add(schema, description ? { id, description } : { id })
  return schema
}

// Large request fragments shared by several operations.
named('WorkerBinding', bindingRecordSchema)
named('ContainerInput', createContainerInput)
named('ContainerPatch', patchContainerInput)

/** ISO-8601 timestamp; `null` where the column is unset. */
const timestamp = z.string().nullable()
const revision = z.number().int().nullable()

export const ApiKey = named(
  'ApiKey',
  z.looseObject({
    id: z.string(),
    label: z.string(),
    scopes: z.array(z.string()),
    createdAt: timestamp,
    expiresAt: timestamp,
    revokedAt: timestamp,
    lastUsedAt: timestamp,
  }),
  'Operator API key metadata. The token hash is never returned.'
)

export const Identity = named(
  'Identity',
  z.looseObject({
    login: z.string(),
    authType: z.enum(['master', 'member', 'api-key']),
    key: z
      .looseObject({
        id: z.string(),
        label: z.string(),
        scopes: z.array(z.string()),
        createdAt: timestamp,
        expiresAt: timestamp,
        lastUsedAt: timestamp,
      })
      .optional(),
  }),
  'The authenticated principal. `key` is present only for API-key callers.'
)

export const Team = named(
  'Team',
  z.looseObject({
    teamId: z.string(),
    name: z.string(),
    plan: z.string().nullable(),
    createdAt: timestamp,
    allowMemberContainerDeploy: z.boolean(),
    workers: z.number().int().optional(),
    quotas: z
      .looseObject({
        requestsMonth: z.number().nullable(),
        cpuMsMonth: z.number().nullable(),
        workersMax: z.number().nullable(),
      })
      .optional(),
  })
)

export const Environment = named(
  'Environment',
  z.looseObject({
    environmentId: z.string(),
    name: z.string(),
    egressMode: z.enum(['internet', 'none']),
    createdAt: timestamp,
    updatedAt: timestamp,
    resourceCount: z.number().int().optional(),
  })
)

export const Project = named(
  'Project',
  z.looseObject({
    projectId: z.string(),
    teamId: z.string(),
    name: z.string(),
    createdAt: timestamp,
    updatedAt: timestamp,
    environments: z.array(Environment),
    resourceCount: z.number().int().optional(),
  })
)

export const Worker = named(
  'Worker',
  z.looseObject({
    workerId: z.string(),
    teamId: z.string(),
    clusterId: z.string(),
    name: z.string(),
    runtime: z.string(),
    status: z.string(),
    activeVersionId: z.string().nullable(),
    entrypoint: z.string(),
    compatibilityDate: z.string(),
    statusReason: z.string().nullable(),
    deployedAt: timestamp,
    pendingTemplate: z.looseObject({ name: z.string(), attemptId: z.string() }).optional(),
  })
)

export const WorkerVersion = named(
  'WorkerVersion',
  z.looseObject({
    id: z.string(),
    workerId: z.string(),
    versionId: z.string(),
    bundleSha256: z.string(),
    bundleBytes: z.number(),
    mainModule: z.string(),
    compatibilityDate: z.string(),
    compatibilityFlags: z.array(z.string()),
    status: z.enum(['UPLOADED', 'ACTIVE', 'SUPERSEDED', 'FAILED']),
    statusReason: z.string().nullable(),
    createdAt: z.string(),
    bindings: z.array(z.looseObject({})),
  }),
  'An immutable Worker version. Additional configuration fields are returned verbatim.'
)

export const KvNamespace = named(
  'KvNamespace',
  z.looseObject({
    namespace_id: z.string(),
    physical_id: z.string(),
    team_id: z.string(),
    cluster_id: z.string(),
    title: z.string(),
    created_at: z.string(),
  })
)

export const R2Bucket = named(
  'R2Bucket',
  z.looseObject({
    team_id: z.string(),
    cluster_id: z.string(),
    bucket_name: z.string(),
    created_at: z.string(),
  })
)

export const D1Database = named(
  'D1Database',
  z.looseObject({
    database_id: z.string(),
    team_id: z.string(),
    cluster_id: z.string(),
    name: z.string(),
    created_at: z.string(),
  })
)

export const Queue = named(
  'Queue',
  z.looseObject({
    queue_id: z.string(),
    team_id: z.string(),
    cluster_id: z.string(),
    name: z.string(),
    delivery_delay_seconds: z.number().int(),
    created_at: z.string(),
  })
)

export const Hyperdrive = named(
  'Hyperdrive',
  z.looseObject({
    hyperdrive_id: z.string(),
    team_id: z.string(),
    cluster_id: z.string(),
    name: z.string(),
    origin: z.string(),
    credentialConfigured: z.boolean(),
  }),
  'Hyperdrive configuration. The origin is masked and credentials are never returned.'
)

const ContainerHostname = z.looseObject({
  hostname: z.string(),
  portName: z.string(),
  status: z.string(),
  kind: z.string(),
  verification: z
    .looseObject({ name: z.string(), value: z.string(), expiresAt: timestamp })
    .optional(),
})

export const Container = named(
  'Container',
  z.looseObject({
    containerId: z.string(),
    name: z.string(),
    teamId: z.string(),
    cellId: z.string(),
    projectName: z.string(),
    environmentName: z.string(),
    environmentId: z.string(),
    status: z.string(),
    activeDeploymentId: z.string().nullable(),
    spec: z.looseObject({}).nullable(),
    hostnames: z.array(ContainerHostname),
    secrets: z.array(z.string()),
    runtime: z.looseObject({}).nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
)

export const ContainerDeployment = named(
  'ContainerDeployment',
  z.looseObject({
    deploymentId: z.string(),
    cause: z.string(),
    createdBy: z.string().nullable(),
    createdAt: timestamp,
    active: z.boolean(),
    spec: z.looseObject({}),
  })
)

export const Op = named(
  'Op',
  z.looseObject({
    id: z.string(),
    kind: z.string(),
    status: z.string(),
    result: z.unknown(),
    error: z.string().nullable(),
  }),
  'An asynchronous cell or D1 operation. Poll until `status` is terminal.'
)

const deleted = z.looseObject({ deleted: z.literal(true) })
const deletedWithRevision = z.looseObject({ deleted: z.literal(true), revision })
const asyncOp = z.looseObject({ opId: z.string(), channel: z.enum(['cell', 'd1']) })
const teamQuery = z.object({
  teamId: z.string().optional().describe('Only return resources owned by this team.'),
})

export interface OperationContract {
  summary?: string
  description?: string
  /** Query parameters (all optional unless the schema says otherwise). */
  query?: z.ZodObject
  /** JSON request body, validated by the handler with exactly this schema. */
  body?: z.ZodType
  /** The handler accepts an empty body (`readJsonOrEmpty`). */
  bodyOptional?: boolean
  /** The `data` member of the success envelope. */
  response: z.ZodType
  /** Primary success status (default 200). */
  status?: number
  /** Further success statuses that return the same envelope. */
  alsoStatus?: number[]
}

const W = '/api/v1/cells/:cellId/teams/:teamId/workers/:name'
const C = '/api/v1/cells/:cellId/teams/:teamId/containers'
const P = '/api/v1/teams/:teamId/projects'

/** Keyed by `METHOD <hono route path>`. */
export const contracts: Record<string, OperationContract> = {
  // ------------------------------------------------------------- identity
  'GET /api/v1/identity': {
    summary: 'Describe the calling credential',
    response: Identity,
  },
  // ------------------------------------------------------------- api keys
  'GET /api/v1/api-keys': {
    summary: 'List API keys',
    response: z.looseObject({ keys: z.array(ApiKey) }),
  },
  'POST /api/v1/api-keys': {
    summary: 'Create an API key',
    description: 'The plaintext `ofk_` token is returned once, by this call only.',
    body: createApiKeyInput,
    status: 201,
    response: z.looseObject({ key: ApiKey.extend({ token: z.string() }) }),
  },
  'PATCH /api/v1/api-keys/:id': {
    summary: 'Update an API key',
    body: patchApiKeyInput,
    response: z.looseObject({ key: ApiKey }),
  },
  'DELETE /api/v1/api-keys/:id': {
    summary: 'Revoke an API key',
    response: z.looseObject({ revoked: z.literal(true) }),
  },
  // ---------------------------------------------------------------- teams
  'GET /api/v1/teams': {
    summary: 'List teams',
    response: z.looseObject({ teams: z.array(Team) }),
  },
  'POST /api/v1/teams': {
    summary: 'Create or update a team',
    body: createTeamInput,
    status: 201,
    response: z.looseObject({ team: Team }),
  },
  'GET /api/v1/teams/:teamId': {
    summary: 'Get a team',
    response: z.looseObject({ team: Team }),
  },
  'PATCH /api/v1/teams/:teamId': {
    summary: 'Update a team',
    body: patchTeamInput,
    response: z.looseObject({ team: Team }),
  },
  'DELETE /api/v1/teams/:teamId': {
    summary: 'Delete a team',
    response: deleted,
  },
  // ------------------------------------------------- projects/environments
  [`GET ${P}`]: {
    summary: 'List projects',
    response: z.looseObject({ projects: z.array(Project) }),
  },
  [`POST ${P}`]: {
    summary: 'Create a project',
    body: createProjectInput,
    status: 201,
    response: z.looseObject({ project: Project }),
  },
  [`GET ${P}/:project`]: {
    summary: 'Get a project',
    response: z.looseObject({ project: Project }),
  },
  [`PATCH ${P}/:project`]: {
    summary: 'Rename a project',
    body: patchProjectInput,
    response: z.looseObject({ project: Project }),
  },
  [`DELETE ${P}/:project`]: {
    summary: 'Delete a project',
    response: deleted,
  },
  [`GET ${P}/:project/environments`]: {
    summary: 'List environments',
    response: z.looseObject({ environments: z.array(Environment) }),
  },
  [`POST ${P}/:project/environments`]: {
    summary: 'Create an environment',
    body: createEnvironmentInput,
    status: 201,
    response: z.looseObject({ environment: Environment }),
  },
  [`GET ${P}/:project/environments/:env`]: {
    summary: 'Get an environment',
    response: z.looseObject({ environment: Environment }),
  },
  [`PATCH ${P}/:project/environments/:env`]: {
    summary: 'Update an environment',
    body: patchEnvironmentInput,
    response: z.looseObject({ environment: Environment }),
  },
  [`DELETE ${P}/:project/environments/:env`]: {
    summary: 'Delete an environment',
    response: deleted,
  },
  // -------------------------------------------------------------- workers
  'GET /api/v1/cells/:cellId/workers': {
    summary: 'List workers in a cell',
    query: teamQuery,
    response: z.looseObject({ workers: z.array(Worker) }),
  },
  'POST /api/v1/cells/:cellId/workers': {
    summary: 'Create a worker',
    description:
      'With a `creationKey`, a retried request returns 200 and `resumed: true` instead of 201.',
    body: createWorkerInput,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({
      worker: Worker,
      resumed: z.boolean().optional(),
      gitDeploymentId: z.string().nullish(),
    }),
  },
  [`GET ${W}`]: {
    summary: 'Get a worker with its versions and configuration',
    response: z.looseObject({
      worker: Worker,
      versions: z.array(WorkerVersion),
      vars: z.array(z.looseObject({ key: z.string(), value: z.string() })),
      secretKeys: z.array(z.string()),
      defaultHostname: z.string().nullable(),
      bindings: z.array(z.looseObject({})),
      hostnames: z.array(
        z.looseObject({ hostname: z.string(), status: z.string(), kind: z.string() })
      ),
    }),
  },
  [`PATCH ${W}`]: {
    summary: 'Update worker settings',
    body: patchWorkerInput,
    response: z.looseObject({ worker: Worker, revision }),
  },
  [`DELETE ${W}`]: {
    summary: 'Delete a worker',
    response: deletedWithRevision,
  },
  [`GET ${W}/versions`]: {
    summary: 'List worker versions',
    response: z.looseObject({ versions: z.array(WorkerVersion) }),
  },
  [`POST ${W}/versions`]: {
    summary: 'Create a version from an uploaded bundle',
    description: 'Idempotent on `versionId`: an existing identical version returns 200.',
    body: versionBody,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({ version: WorkerVersion, created: z.boolean() }),
  },
  [`POST ${W}/deploy`]: {
    summary: 'Create and (by default) activate a version',
    body: deployBody,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({
      version: WorkerVersion,
      created: z.boolean(),
      activated: z.boolean(),
      revision,
    }),
  },
  [`POST ${W}/versions/:versionId/activate`]: {
    summary: 'Activate (roll back to) an existing version',
    response: z.looseObject({
      workerId: z.string(),
      versionId: z.string(),
      activated: z.literal(true),
      revision,
    }),
  },
  // -------------------------------------------------------- vars/secrets
  [`GET ${W}/vars`]: {
    summary: 'List plain-text variables',
    response: z.looseObject({
      vars: z.array(z.looseObject({ key: z.string(), value: z.string() })),
    }),
  },
  [`PUT ${W}/vars/:key`]: {
    summary: 'Set a plain-text variable',
    body: workerEnvValueInput,
    response: z.looseObject({ key: z.string(), value: z.string(), revision }),
  },
  [`DELETE ${W}/vars/:key`]: {
    summary: 'Delete a variable',
    response: deletedWithRevision,
  },
  [`GET ${W}/secrets`]: {
    summary: 'List secret names',
    description: 'Secret values are write-only and never returned.',
    response: z.looseObject({ keys: z.array(z.string()) }),
  },
  [`PUT ${W}/secrets/:key`]: {
    summary: 'Set a secret',
    body: workerEnvValueInput,
    response: z.looseObject({ key: z.string(), revision }),
  },
  [`DELETE ${W}/secrets/:key`]: {
    summary: 'Delete a secret',
    response: deletedWithRevision,
  },
  // ------------------------------------------------------------ hostnames
  [`POST ${W}/hostnames`]: {
    summary: 'Attach a hostname',
    description: 'Custom hostnames start `PENDING` and return a DNS TXT `verification` challenge.',
    body: addHostnameInput,
    status: 201,
    response: z.looseObject({
      hostname: z.string(),
      status: z.string(),
      verification: z
        .looseObject({ name: z.string(), value: z.string(), expiresAt: timestamp })
        .optional(),
    }),
  },
  [`POST ${W}/hostnames/:hostname/verify`]: {
    summary: 'Verify a pending hostname',
    response: z.looseObject({ hostname: z.string(), status: z.string() }),
  },
  [`DELETE ${W}/hostnames/:hostname`]: {
    summary: 'Detach a hostname',
    response: deletedWithRevision,
  },
  [`PUT ${W}/default-hostname`]: {
    summary: 'Enable or disable the default workers hostname',
    body: defaultHostnameInput,
    response: z.looseObject({ hostname: z.string(), enabled: z.boolean(), revision }),
  },
  // -------------------------------------------------------------- storage
  'GET /api/v1/cells/:cellId/kv/namespaces': {
    summary: 'List KV namespaces',
    query: teamQuery,
    response: z.looseObject({ namespaces: z.array(KvNamespace) }),
  },
  'POST /api/v1/cells/:cellId/kv/namespaces': {
    summary: 'Create a KV namespace',
    body: createKvNamespaceInput,
    status: 201,
    response: z.looseObject({ namespace: KvNamespace }),
  },
  'DELETE /api/v1/cells/:cellId/kv/namespaces/:namespaceId': {
    summary: 'Delete a KV namespace',
    response: deleted,
  },
  'GET /api/v1/cells/:cellId/r2/buckets': {
    summary: 'List R2 buckets',
    query: teamQuery,
    response: z.looseObject({ buckets: z.array(R2Bucket) }),
  },
  'POST /api/v1/cells/:cellId/r2/buckets': {
    summary: 'Create an R2 bucket',
    body: createR2BucketInput,
    status: 201,
    response: z.looseObject({ bucket: R2Bucket }),
  },
  'GET /api/v1/cells/:cellId/d1/databases': {
    summary: 'List D1 databases',
    query: teamQuery,
    response: z.looseObject({ databases: z.array(D1Database) }),
  },
  'POST /api/v1/cells/:cellId/d1/databases': {
    summary: 'Create a D1 database',
    description: 'Idempotent on `(teamId, name)`: an existing database returns 200.',
    body: createD1DatabaseInput,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({ database: D1Database }),
  },
  'GET /api/v1/cells/:cellId/d1/databases/:databaseId': {
    summary: 'Get a D1 database',
    response: z.looseObject({ database: D1Database }),
  },
  'POST /api/v1/cells/:cellId/d1/databases/:databaseId/query': {
    summary: 'Submit a SQL statement',
    description: 'Asynchronous: poll `GET /api/v1/cells/{cellId}/ops/{opId}` for the result.',
    body: d1QueryInput,
    status: 202,
    response: asyncOp,
  },
  'GET /api/v1/cells/:cellId/queues': {
    summary: 'List queues',
    query: teamQuery,
    response: z.looseObject({ queues: z.array(Queue) }),
  },
  'POST /api/v1/cells/:cellId/queues': {
    summary: 'Create a queue',
    description: 'Idempotent on `(teamId, name)`: an existing queue returns 200.',
    body: createQueueInput,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({ queue: Queue }),
  },
  'PATCH /api/v1/cells/:cellId/queues/:queueId': {
    summary: 'Update queue settings',
    body: patchQueueInput,
    response: z.looseObject({ queue: Queue }),
  },
  'POST /api/v1/cells/:cellId/queues/:queueId/messages': {
    summary: 'Send messages to a queue',
    body: sendQueueMessagesInput,
    status: 202,
    response: asyncOp.extend({ messages: z.number().int() }),
  },
  'GET /api/v1/cells/:cellId/hyperdrive': {
    summary: 'List Hyperdrive configurations',
    query: teamQuery,
    response: z.looseObject({ hyperdrives: z.array(Hyperdrive) }),
  },
  'POST /api/v1/cells/:cellId/hyperdrive': {
    summary: 'Create a Hyperdrive configuration',
    body: createHyperdriveInput,
    status: 201,
    response: z.looseObject({ hyperdrive: Hyperdrive }),
  },
  'GET /api/v1/cells/:cellId/hyperdrive/:hyperdriveId': {
    summary: 'Get a Hyperdrive configuration',
    response: z.looseObject({ hyperdrive: Hyperdrive }),
  },
  'DELETE /api/v1/cells/:cellId/hyperdrive/:hyperdriveId': {
    summary: 'Delete a Hyperdrive configuration',
    response: deleted,
  },
  // ----------------------------------------------------------- operations
  'GET /api/v1/cells/:cellId/ops/:id': {
    summary: 'Poll an asynchronous operation',
    query: z.object({
      waitMs: z
        .string()
        .regex(/^\d+$/)
        .optional()
        .describe('Long-poll for up to this many milliseconds (max 30000).'),
    }),
    response: Op,
  },
  // ----------------------------------------------------------- containers
  [`GET ${C}`]: {
    summary: 'List standalone containers',
    response: z.looseObject({ containers: z.array(Container) }),
  },
  [`POST ${C}`]: {
    summary: 'Create a standalone container',
    body: createContainerInput,
    status: 201,
    response: z.looseObject({
      container: Container,
      deployment: ContainerDeployment,
      revision,
    }),
  },
  [`GET ${C}/:name`]: {
    summary: 'Get a standalone container',
    response: z.looseObject({ container: Container }),
  },
  [`PATCH ${C}/:name`]: {
    summary: 'Update a standalone container (creates a deployment)',
    body: patchContainerInput,
    bodyOptional: true,
    response: z.looseObject({
      container: Container,
      deployment: ContainerDeployment,
      revision,
    }),
  },
  [`DELETE ${C}/:name`]: {
    summary: 'Delete a standalone container',
    query: z.object({
      purgeVolumes: z
        .enum(['1', 'true'])
        .optional()
        .describe('Also purge attached volumes instead of retaining them.'),
    }),
    response: deletedWithRevision,
  },
  [`GET ${C}/:name/deployments`]: {
    summary: 'List container deployments',
    response: z.looseObject({ deployments: z.array(ContainerDeployment) }),
  },
  [`POST ${C}/:name/deployments`]: {
    summary: 'Redeploy a container, optionally with a spec change',
    body: patchContainerInput,
    bodyOptional: true,
    status: 201,
    response: z.looseObject({
      container: Container,
      deployment: ContainerDeployment,
      revision,
    }),
  },
}
