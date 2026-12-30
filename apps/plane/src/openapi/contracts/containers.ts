import { cloudflareDnsStatus } from '../../admin/cloudflareDns.js'
import { containerBuildEnvironmentInput } from '../../admin/containerBuildEnvironment.js'
import {
  confirmContainerMigrationCutoverInput,
  createContainerMigrationInput,
  requestContainerMigrationRollbackInput,
} from '../../admin/containerMigrations.js'
import { logQuery } from '../../admin/logs.js'
import {
  composeDeployInput,
  composeImportInput,
  containerDeploymentInput,
  containerEnvBatchInput,
  containerSecretBatchInput,
  createContainerFromGitHubInput,
  createContainerFromUploadInput,
  exposePublicPortInput,
  metricsQuery,
  rotateContainerStackSharedValueInput,
  updatePublicPortInput,
} from '../../admin/standaloneContainers.js'
import { moveContainerInput } from '../../admin/containerMove.js'
import { restoreContainerElsewhereInput } from '../../admin/containerRestoreElsewhere.js'
import { createFromCatalogTemplateInput } from '../../appCatalog.js'
import { containerExecInput } from '../../containerExec.js'
import { rollbackContainerInput, rollbackRetentionInput } from '../../containerRollbackPlanner.js'
import {
  containerSecretValueInput,
  containerVarValueInput,
  createContainerInput,
  domainEntry,
  patchContainerInput,
} from '../../containerSpec.js'
import { createFromTemplateInput } from '../../containerTemplates.js'
import {
  AppGitBinding,
  AppGitSourceJob,
  Cell,
  D1OperationRecord,
  DoPlacementStore,
  LogPage,
  MetricSeries,
  OperationRecord,
  Publication,
  PublicationDetail,
} from '../resourceSchemas.js'
import {
  CatalogSource,
  CatalogTemplateDetail,
  CatalogTemplateSummary,
  Container,
  ContainerBuild,
  ContainerBuildCancellation,
  ContainerBuildEnvironment,
  ContainerBuildStageLog,
  ContainerBuildStageLogSummary,
  ContainerDeployment,
  ContainerDeploymentWithBuild,
  ContainerExec,
  ContainerExecSummary,
  ContainerMigration,
  ContainerMigrationStep,
  ContainerPostgresTlsCa,
  ContainerPublicPort,
  ContainerRollbackEnvDiff,
  ContainerRollbackPlan,
  ContainerSecretReveal,
  ContainerStackMembership,
  ContainerStackSharedValueRotation,
  ContainerWarning,
  DomainConnectOffer,
  TlsCheckResult,
} from '../schemas.js'
import { revision, timestamp } from '../schemaSupport.js'
import { C, deletedWithRevision, OperationContract, opStatusQuery, T, teamQuery } from './shared.js'
import { z } from 'zod'

export const containersContracts: Record<string, OperationContract> = {
  // ----------------------------------------------------------- containers
  [`GET ${C}`]: {
    summary: 'List standalone containers',
    response: z.looseObject({ containers: z.array(Container) }),
  },
  [`GET /api/v1/cells/:cellId/teams/:teamId/container-templates`]: {
    summary: 'List standalone container templates (PostgreSQL, Redis, ...)',
    response: z.looseObject({
      templates: z.array(
        z.looseObject({
          id: z.string(),
          name: z.string(),
          license: z.string(),
          versions: z.array(
            z.looseObject({ major: z.string(), image: z.string(), default: z.boolean() })
          ),
          available: z.boolean(),
        })
      ),
      publicTcp: z.boolean(),
    }),
  },
  [`GET /api/v1/cells/:cellId/teams/:teamId/app-catalog`]: {
    summary: 'List the application template catalog with compatibility status',
    response: z.looseObject({
      source: CatalogSource,
      templates: z.array(CatalogTemplateSummary),
    }),
  },
  [`GET /api/v1/cells/:cellId/teams/:teamId/app-catalog/:templateId`]: {
    summary: 'Get one catalog template with its settings schema and compatibility diagnostics',
    response: z.looseObject({
      source: CatalogSource,
      template: CatalogTemplateDetail,
    }),
  },
  [`POST /api/v1/cells/:cellId/teams/:teamId/compose/import`]: {
    summary: 'Fold a compose file and preview per-service changes',
    description:
      'Parses and normalizes compose into standalone container services. Blocking issues are returned instead of dropping unsupported keys. The response includes an HMAC revision of the exact compose text; deploying requires that revision.',
    body: composeImportInput,
    response: z.looseObject({
      revision: z.string(),
      compose: z.looseObject({
        name: z.string().nullable(),
        project: z.string(),
        environment: z.string(),
      }),
      services: z.array(
        z.looseObject({
          name: z.string(),
          composeName: z.string(),
          action: z.enum(['create', 'conflict']),
          changes: z.array(
            z.looseObject({ field: z.string(), from: z.unknown(), to: z.unknown() })
          ),
          service: z.looseObject({}),
        })
      ),
      skippedServices: z.array(z.string()),
      issues: z.array(
        z.looseObject({
          severity: z.enum(['error', 'warning']),
          code: z.string(),
          service: z.string().optional(),
          path: z.string(),
          message: z.string(),
        })
      ),
      canDeploy: z.boolean(),
    }),
  },
  [`POST /api/v1/cells/:cellId/teams/:teamId/compose/deploy`]: {
    summary: 'Deploy a reviewed compose file',
    description:
      'Recomputes the revision from the exact compose text and refuses a mismatch, deleted services, or blocking issues. Every service is created with the same validation as a single container create. A durable deploy intent records the planned names before the first create. If a plane restart interrupts the loop, retrying the same revision adopts the services tagged with that intent instead of reporting `OF_COMPOSE_NAME_CONFLICT`, and creates only the missing ones. A same-name container from another deployment still conflicts. Within one live request, when a later service fails, services this request created are deleted newest first and the original error is returned. If that compensation fails the request answers 500 `OF_COMPOSE_DEPLOY_PARTIAL` naming the services left deployed; an abandoned intent is marked interrupted and rolled back after a grace period by the job sweeper.',
    body: composeDeployInput,
    status: 201,
    response: z.looseObject({
      revision: z.string(),
      compose: z.looseObject({
        name: z.string().nullable(),
        project: z.string(),
        environment: z.string(),
      }),
      services: z.array(
        z.looseObject({
          name: z.string(),
          composeName: z.string(),
          container: Container,
          deployment: ContainerDeployment,
          revision,
        })
      ),
      skippedServices: z.array(z.string()),
      issues: z.array(z.looseObject({ severity: z.enum(['error', 'warning']), code: z.string() })),
    }),
  },
  [`POST /api/v1/cells/:cellId/teams/:teamId/container-stacks/:stackId/shared-values/:valueId/rotate`]:
    {
      summary: 'Rotate a generated value shared by members of a container stack',
      description:
        'Uses the stack provenance recorded at catalog-stack creation, so shared values embedded inside larger env or secret values are re-rendered rather than matched as whole secrets. Every affected live container is updated and redeployed in dependency order, on whichever cell each member is currently placed. If any redeploy fails, containers already rotated by the request are restored and redeployed in reverse order. Entries embedding more than one rotatable shared value, or depending on a value derived from one, are rejected rather than partially rewritten. Secret plaintext is never included in audit details; a server-generated replacement is returned once in this response.',
      body: rotateContainerStackSharedValueInput,
      response: ContainerStackSharedValueRotation,
    },
  [`POST ${C}`]: {
    summary:
      'Create a standalone container (from an image, an upload, a GitHub repository or a template)',
    description:
      'Exactly one of `image`, `source` or `template` is required. An image or template create activates immediately and returns 201. ' +
      'An upload source creates the container in `BUILDING` state with a `BUILDING` first deployment and a `QUEUED` build; ' +
      'ports, env, volumes and domains are validated before the build is enqueued, and the cell receives nothing until the first build succeeds. ' +
      'A GitHub source (`source.github`, the same settings as connecting an existing app) creates the container in `BUILDING` state ' +
      'with a reserved first `BUILDING` deployment, stores an ACTIVE app binding and enqueues the first source job for the exact ' +
      'branch-head commit (supplied as `commitSha`, or resolved from the branch at create time); `build` is absent until the checkout ' +
      'hands off to the image build queue, and the cell receives nothing until that first build succeeds. ' +
      'A failed first build leaves the container `ERROR` and deletable, and a later deployment (or, for GitHub, the next push) can retry the build.',
    body: z.union([
      createContainerInput,
      createFromTemplateInput,
      createFromCatalogTemplateInput,
      createContainerFromUploadInput,
      createContainerFromGitHubInput,
    ]),
    status: 201,
    response: z.looseObject({
      container: Container,
      deployment: ContainerDeployment.describe(
        'For upload and GitHub creates, the reserved first BUILDING deployment (GitHub stamps its source and commit at handoff).'
      ),
      build: ContainerBuild.optional().describe(
        'The queued first image build for upload creates. Absent for a GitHub create until the source-job handoff enqueues one; read it back from the deployment.'
      ),
      binding: AppGitBinding.optional().describe(
        'GitHub creates only: the ACTIVE app source binding created with the container.'
      ),
      job: AppGitSourceJob.nullable()
        .optional()
        .describe(
          'GitHub creates only: the first QUEUED source job, for the exact branch-head commit the git-runner will check out.'
        ),
      revision,
      warnings: z.array(ContainerWarning),
      generatedSecrets: z
        .array(
          z.looseObject({
            name: z.string(),
            value: z.string(),
            service: z
              .string()
              .optional()
              .describe('Stack template creates only: the stack service key owning the entry.'),
          })
        )
        .optional()
        .describe('Template creates only: generated passwords, returned once.'),
      services: z
        .array(
          z.looseObject({
            key: z.string(),
            name: z.string(),
            container: Container,
            deployment: ContainerDeployment,
            warnings: z.array(ContainerWarning),
          })
        )
        .optional()
        .describe(
          'Stack template creates only: every created service, dependencies first. The top-level container and deployment are the primary service.'
        ),
      connection: z
        .looseObject({ internal: z.string(), public: z.string().nullable(), cli: z.string() })
        .nullable()
        .optional()
        .describe('Template creates only: connection strings including the password.'),
    }),
  },
  [`GET ${C}/:name`]: {
    summary: 'Get a standalone container',
    response: z.looseObject({ container: Container }),
  },

  [`POST ${C}/:name/move`]: {
    summary: 'Move a standalone container to an existing project environment',
    description:
      'Changes project/environment membership without deleting or recreating the container. The target ' +
      'must already exist (404 `OF_ENVIRONMENT_NOT_FOUND`); moving never creates a project or environment. ' +
      'The container does not have to be stopped: the same active deployment is republished with the new ' +
      'environment as its network identity, so internal environment-scoped service discovery is registered ' +
      'in the target network when the cell converges. A name already used by a Worker or container in the ' +
      'target environment answers 409 `OF_ENVIRONMENT_NAME_TAKEN`. A container actively consumed through a ' +
      'service binding cannot change environment because that binding is environment-scoped; remove the ' +
      'binding first (409 `OF_CONTAINER_REFERENCED`). A member of a multi-service stack cannot be moved ' +
      'individually; a single-service stack row follows its container. Moving within the same environment ' +
      'is accepted as a no-op membership rewrite.',
    body: moveContainerInput,
    response: z.looseObject({ container: Container, revision }),
  },

  [`POST ${C}/:name/restart`]: {
    summary: 'Restart a standalone container',
    description:
      'Redeploys the exact current specification as a fresh desired deployment. The response container is re-read after the transaction so its state reflects the restart.',
    response: z.looseObject({
      container: Container,
      deployment: ContainerDeployment,
      revision,
    }),
  },
  [`POST ${C}/:name/domains`]: {
    summary: 'Attach a custom domain to a standalone container port',
    description:
      'The named port must be an HTTP port. New claims start PENDING with a `_openflare.<host>` TXT challenge; an unverified squatted claim can produce a caller-specific preemption challenge instead.',
    body: domainEntry,
    status: 201,
    response: z.looseObject({
      cloudflareDns: cloudflareDnsStatus.optional(),
      hostname: z.string(),
      portName: z.string(),
      status: z.enum(['PENDING', 'VERIFIED']),
      preemption: z
        .boolean()
        .optional()
        .describe(
          'True when this response is a competing challenge for a hostname still held by another unverified pending claim.'
        ),
      verification: z
        .looseObject({ name: z.string(), value: z.string(), expiresAt: z.string() })
        .optional(),
      revision,
    }),
  },
  [`POST ${C}/:name/domains/:hostname/verify`]: {
    summary: 'Verify a standalone container custom domain TXT challenge',
    response: z.looseObject({
      hostname: z.string(),
      status: z.literal('VERIFIED'),
      revision,
    }),
  },
  [`DELETE ${C}/:name/domains/:hostname`]: {
    summary: 'Detach a custom domain from a standalone container',
    response: deletedWithRevision,
  },
  [`GET ${C}/:name/postgres-tls-ca`]: {
    summary: 'Download the PostgreSQL template CA bundle',
    description:
      'Returns the installation PostgreSQL template CA as PEM content for `sslmode=verify-full` clients. Available only for PostgreSQL template containers carrying platform-issued server certificate files; legacy self-signed containers answer 404. The CA certificate is public trust material, not a secret.',
    response: ContainerPostgresTlsCa,
  },
  [`PUT ${C}/:name/vars`]: {
    summary: 'Set container environment variables in batch',
    description:
      'Applies every entry in one redeploy (one new deployment and publication), or none when any entry is invalid. Entries upsert by key; duplicate keys are rejected.',
    body: containerEnvBatchInput,
    response: z.looseObject({ keys: z.array(z.string()), revision }),
  },
  [`PUT ${C}/:name/secrets`]: {
    summary: 'Set container secrets in batch',
    description:
      'Applies every entry in one redeploy (one new deployment and publication), or none when any entry is invalid or platform-managed. Entries upsert by key (including the optional file mount); duplicate keys are rejected. Secret values are write-only and never returned.',
    body: containerSecretBatchInput,
    response: z.looseObject({ keys: z.array(z.string()), revision }),
  },
  [`POST ${C}/:name/secrets/:key/reveal`]: {
    summary: 'Reveal a template-generated database password',
    description:
      'Sensitive read expressed as POST so it is never cached or prefetched. Only the password environment variable of a container created from a template is served; every other secret answers 404. The response carries the plaintext password and connection strings rendered with it.',
    response: ContainerSecretReveal,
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
  [`GET ${C}/:name/public-ports`]: {
    summary: 'List public TCP ports of a container',
    response: z.looseObject({ publicPorts: z.array(ContainerPublicPort) }),
  },
  [`POST ${C}/:name/public-ports`]: {
    summary: 'Expose a container tcp port on the cell public address',
    body: exposePublicPortInput,
    status: 201,
    response: z.looseObject({ publicPort: ContainerPublicPort, revision }),
  },
  [`PATCH ${C}/:name/public-ports/:portName`]: {
    summary: 'Change the source CIDR allowlist of a public TCP port',
    body: updatePublicPortInput,
    response: z.looseObject({ publicPort: ContainerPublicPort, revision }),
  },
  [`DELETE ${C}/:name/public-ports/:portName`]: {
    summary: 'Stop exposing a public TCP port (host port enters a 24h cooldown)',
    response: deletedWithRevision,
  },
  [`POST ${C}/:name/domains/:hostname/tls-check`]: {
    summary: 'Probe a verified custom container domain TLS state now',
    description:
      'Manual retry for certificate verification. It shares the per-host issuance lock and the 30-second per-host minimum probe interval with post-deploy audits and the automatic sweep; inside the interval the stored verdict is returned with `cached: true`. 409 OF_TLS_CHECK_IN_PROGRESS when another check for the hostname is running. 429 OF_TLS_CHECK_THROTTLED when the process-wide probe bound or this team’s on-demand probe bound is already full — the request is refused before any probe connection is taken, and the stored verdict is untouched. Inconclusive failures (probe-runner errors, local resolver or network errors) return 503 OF_TLS_CHECK_UNKNOWN and leave stored state unchanged.',
    response: TlsCheckResult,
  },
  [`GET ${C}/:name/domains/:hostname/domain-connect`]: {
    summary: 'Discover one-click Domain Connect setup for a pending container hostname',
    description:
      'Queries `_domainconnect.<zone>` TXT, reads the DNS provider settings, checks whether this service template is onboarded, and returns a signed apply URL. Any non-actionable outcome is `supported: false` with a reason; the manual TXT/CNAME guidance remains the fallback. The apply URL is signed with the plane’s configured RSA key.',
    response: DomainConnectOffer,
  },
  [`GET ${C}/:name/hostnames/:hostname/domain-connect`]: {
    summary: 'Discover one-click Domain Connect setup for a pending container hostname',
    description:
      'Alias of the container domains Domain Connect route, mirroring the worker hostnames route naming. Queries `_domainconnect.<zone>` TXT, reads the DNS provider settings, checks whether this service template is onboarded, and returns a signed apply URL. Any non-actionable outcome is `supported: false` with a reason; the manual TXT/CNAME guidance remains the fallback. The apply URL is signed with the plane’s configured RSA key.',
    response: DomainConnectOffer,
  },
  [`GET ${C}/:name/deployments`]: {
    summary: 'List container deployments',
    description:
      'Each deployment carries its linked `build` summary (strategy, framework, template id, detection evidence, overrides) or `null` for image deployments.',
    response: z.looseObject({ deployments: z.array(ContainerDeploymentWithBuild) }),
  },
  [`POST ${C}/:name/deployments/:deploymentId/cancel`]: {
    summary: 'Cancel a build-backed container deployment',
    description:
      'Returns 202 after recording cancellation. A queued build becomes CANCELED atomically; a running build keeps its state with `cancelRequested: true` until the owning runner reports the CANCELED terminal state. Once activation committed the route returns 409 OF_BUILD_TERMINAL and rollback is the recovery path. The route remains available while the plane image-build flag is off so an operator can explicitly cancel a running build.',
    status: 202,
    response: ContainerBuildCancellation,
  },
  [`GET ${C}/:name/vars`]: {
    summary: 'List plain-text container variables',
    response: z.looseObject({
      vars: z.array(z.looseObject({ key: z.string(), value: z.string() })),
    }),
  },
  [`PUT ${C}/:name/vars/:key`]: {
    summary: 'Set a plain-text container variable',
    description:
      'Redeploys the container spec with the variable set. The response echoes the stored plain-text value.',
    body: containerVarValueInput,
    response: z.looseObject({ key: z.string(), value: z.string(), revision }),
  },
  [`DELETE ${C}/:name/vars/:key`]: {
    summary: 'Delete a container variable',
    response: deletedWithRevision,
  },
  [`GET ${C}/:name/secrets`]: {
    summary: 'List container secret names',
    description: 'Secret values are write-only, sealed at rest, and never returned.',
    response: z.looseObject({ keys: z.array(z.string()) }),
  },
  [`PUT ${C}/:name/secrets/:key`]: {
    summary: 'Set a container secret',
    description:
      'The value is sealed with the plane secrets cipher and write-only: the response carries only the key name and the new revision, never the value. Platform-managed template secrets cannot be overwritten here.',
    body: containerSecretValueInput,
    response: z.looseObject({ key: z.string(), revision }),
  },
  [`DELETE ${C}/:name/secrets/:key`]: {
    summary: 'Delete a container secret',
    response: deletedWithRevision,
  },
  [`GET ${C}/:name/volumes`]: {
    summary: 'List the persistent volumes of a container',
    description:
      '`usedBytes`/`usedBytesAt` are the last cell-reported usage; both are `null` before the first report. `mountPath`/`readOnly` come from the current spec mount of the volume name.',
    response: z.looseObject({
      volumes: z.array(
        z.looseObject({
          volumeId: z.string(),
          name: z.string(),
          sizeGb: z.number(),
          mountPath: z.string().nullable(),
          readOnly: z.boolean(),
          createdAt: z.string(),
          usedBytes: z
            .number()
            .nullable()
            .describe(
              'Bytes in use on disk as last reported by the cell; null before the first report.'
            ),
          usedBytesAt: timestamp,
        })
      ),
    }),
  },
  [`GET ${C}/:name/build-environment`]: {
    summary: 'Get the sealed container build environment',
    description:
      'Lists the per-app build variables. Secret entries return only their name and `secret: true` — secret values are write-only and never returned. The response revision is the `If-Match` value for the next write.',
    response: ContainerBuildEnvironment,
  },
  [`PUT ${C}/:name/build-environment`]: {
    summary: 'Set the sealed container build environment',
    description:
      'Replaces the whole variable set and requires the current revision in `If-Match` (412 when stale). A secret entry that omits `value` keeps its stored value; an entry omitted from the array is deleted. Values are sealed with the plane secrets cipher and are never stored on a build job row, written to stage logs or audited. This write does not compare names with future per-build public arguments; the `OF_BUILD_ARG_SECRET_COLLISION` check runs when a build is enqueued.',
    body: containerBuildEnvironmentInput,
    response: ContainerBuildEnvironment,
  },
  [`DELETE ${C}/:name/build-environment/:variableName`]: {
    summary: 'Delete one sealed container build variable',
    description:
      'Removes one build variable and requires the current revision in `If-Match` (412 when stale, 404 when the variable does not exist). The response carries the new revision and the remaining variables, with secret values omitted.',
    response: z.looseObject({
      revision: z.string(),
      variables: z.array(
        z.looseObject({
          name: z.string(),
          secret: z.boolean(),
          value: z.string().optional(),
        })
      ),
      name: z.string(),
      deleted: z.boolean(),
    }),
  },
  [`GET ${C}/:name/deployments/:deploymentId/logs`]: {
    summary: 'List retained build-stage logs for a container deployment',
    description:
      'Returns stage summaries for the image build linked to the deployment. ' +
      'A deployment without a build answers `404 OF_BUILD_NOT_FOUND`. Log access ' +
      'uses the container read boundary and is never public.',
    response: z.looseObject({ logs: z.array(ContainerBuildStageLogSummary) }),
  },
  [`GET ${C}/:name/deployments/:deploymentId/logs/:attempt/:stage`]: {
    summary: 'Read one retained redacted build-stage capture',
    description:
      'Returns the stored stdout/stderr for one `(attempt, stage)` pair of the image ' +
      'build linked to the deployment, plus the `truncated` capture flag. The text is ' +
      'the already-redacted capture; the build context and secret values are never returned.',
    response: z.looseObject({ log: ContainerBuildStageLog }),
  },
  [`POST ${C}/:name/deployments`]: {
    summary: 'Deploy a container from an image or enqueue an upload-backed build',
    description:
      'Exactly one of `image` or `source` is required. An image deployment activates immediately and returns 201. ' +
      'An upload source creates a BUILDING deployment and a QUEUED build without changing the active deployment, then returns 202. ' +
      'Public `source.buildArgs` values can appear in image metadata and must never contain secrets. ' +
      'A key that names a sealed build secret is rejected during this enqueue with `400 OF_BUILD_ARG_SECRET_COLLISION` ' +
      'before any deployment or build row is created. The build-environment write cannot perform that check because ' +
      'build arguments arrive with each deployment; if a matching secret is added while a build is queued, the queued ' +
      'build fails at claim with the same error code. ' +
      '`source.strategy` is `auto` (default), `dockerfile` or `generated`; `source.overrides` carries the app-build overrides ' +
      '(framework, install/build/start commands, output directory, port, runtime version) validated by the openflare-app-build ' +
      'validator — invalid overrides return `400 OF_BUILD_OVERRIDES_INVALID`. The runner resolves `auto` builds and reports the ' +
      'resolved strategy, detection and rendered Dockerfile; all are exposed on the build and on each deployment (`build`).',
    body: containerDeploymentInput,
    status: 201,
    alsoStatus: [202],
    response: z.looseObject({
      container: Container,
      deployment: ContainerDeploymentWithBuild,
      build: ContainerBuild.optional(),
      revision,
    }),
  },
  [`GET ${C}/:name/rollback/:deploymentId/plan`]: {
    summary: 'Plan a container rollback and show the key-only environment diff',
    description:
      'A target whose image digest was collected by build-image garbage collection (§12.2) plans as ' +
      '`rollbackable: false` with reason `image-gone` unless the container is still present locally or the ' +
      'deployment froze a source commit to rebuild from. A frozen deployment whose sealed environment ' +
      'snapshot cannot be decrypted with the current secrets key plans with reason `snapshot-corrupt`, ' +
      'distinct from the `legacy-deployment` reason for rows that never froze one.',
    response: z.looseObject({
      plan: ContainerRollbackPlan,
      envDiff: ContainerRollbackEnvDiff,
    }),
  },
  [`POST ${C}/:name/rollback`]: {
    summary: 'Roll back a container after confirming the exact plan and key-only diff',
    description:
      '409 `OF_DEPLOYMENT_IMAGE_GONE` when the target deployment’s image digest was already collected by ' +
      'build-image garbage collection and no local container or source commit can restore it; ' +
      '409 `OF_ROLLBACK_UNAVAILABLE` for every other non-rollbackable target.',
    body: rollbackContainerInput,
    response: z.looseObject({
      container: Container,
      deployment: ContainerDeployment,
      revision,
    }),
  },
  [`POST ${C}/:name/stop`]: {
    summary: 'Stop a standalone container, retaining volumes and deployment history',
    description:
      'Marks the container STOPPED and republishes the same active deployment with `stopped: true`: ' +
      'the cell converges every replica to stopped and starts no replacements, while volumes, secrets, ' +
      'hostnames, public-port allocations and deployment history are retained. Public TCP allocations ' +
      'stay configured but render no active listeners while stopped. Requires the cell ' +
      '`containerStoppedState` capability (409 `OF_CELL_CAPABILITY_MISSING`). ' +
      '409 `OF_CONTAINER_ALREADY_STOPPED` when already stopped, `OF_CONTAINER_NOT_ACTIVE` for a ' +
      'BUILDING/ERROR container, and `OF_CONTAINER_MIGRATION_ACTIVE_EXISTS` while a cross-cell ' +
      'migration is active. No new deployment is created; start restores this exact deployment.',
    response: z.looseObject({
      container: Container,
      revision,
    }),
  },
  [`POST ${C}/:name/start`]: {
    summary: 'Start a stopped standalone container with its retained deployment',
    description:
      'Marks a STOPPED container ACTIVE again and republishes the same deployment without `stopped`, ' +
      'so the cell starts the retained volumes with the deployment that was active when it was stopped ' +
      '(or the latest deployment activated while stopped). 409 `OF_CONTAINER_NOT_STOPPED` when the ' +
      'container is not stopped, and `OF_CONTAINER_MIGRATION_ACTIVE_EXISTS` while a cross-cell ' +
      'migration is active.',
    response: z.looseObject({
      container: Container,
      revision,
    }),
  },
  [`PUT ${C}/:name/rollback-settings`]: {
    summary: 'Set bounded rollback deployment retention',
    body: rollbackRetentionInput,
    response: z.looseObject({
      rollbackRetention: z.number().int(),
      prunedDeployments: z.number().int(),
    }),
  },
  [`POST ${C}/:name/exec`]: {
    summary: 'Run a mediated read-only fixed-template command in a container',
    description:
      'No shell and no arbitrary argv: `readFile`, `listDirectory`, or `postgresDump`. ' +
      'Requires the cell `containerExec` capability. 409 `OF_CELL_CAPABILITY_MISSING` when absent, `OF_CONTAINER_EXEC_BUSY` while another exec is active. ' +
      'Output is returned through the plane only, base64-encoded and truncation-aware.',
    body: containerExecInput,
    status: 202,
    response: z.looseObject({ exec: ContainerExec }),
  },
  [`GET ${C}/:name/exec`]: {
    summary: 'List recent mediated exec operations of a container',
    description:
      'Returns the 50 most recent operations without their output; read one operation to get its bounded output. ' +
      '`truncated` is true when older rows exist.',
    response: z.looseObject({ execs: z.array(ContainerExecSummary), truncated: z.boolean() }),
  },
  [`GET ${C}/:name/exec/:execId`]: {
    summary: 'Get a mediated exec operation and bounded output',
    response: z.looseObject({ exec: ContainerExec }),
  },
  [`POST ${C}/:name/migrations`]: {
    summary: 'Create or resume a cross-cell migration of a standalone container',
    description:
      'Creates a `planned` migration frozen to the active deployment and returns 201; replaying the ' +
      'same `callerKey` with the same target and cutover configuration resumes the existing migration ' +
      'with 200 and `resumed: true`. The migration reconciler then mints target preparation ' +
      '(`CONTAINER_MIGRATION_PREPARE`) on the target cell to pre-pull the exact image digest, generate ' +
      'the ephemeral migration age recipient, and prove target volumes are absent or empty before the ' +
      'source is stopped. Legacy or incomplete deployments answer 409 ' +
      '`OF_CONTAINER_MIGRATION_DEPLOYMENT_NOT_FROZEN`; the target cell must exist, be ACTIVE, report the ' +
      '`standaloneContainers` and `containerMigrationPrepare` capabilities (plus `containerTcpPorts` for tcp ports and a public TCP pool ' +
      'when the container exposes ports, and `containerExec` when the frozen spec has volumes), hold a ' +
      'registered edge endpoint when verified hostnames exist, and have no same-name container or ' +
      'source service-binding consumer. Public TCP exposures must also fit the target pool after active ' +
      'and cooling-down allocations; otherwise the request answers 409 ' +
      '`OF_CONTAINER_MIGRATION_PUBLIC_PORT_POOL_EXHAUSTED`. When the frozen spec has volumes, the ' +
      'source cell must report `containerStoppedVolumeArchive` and `containerVolumeBackup`, the target ' +
      'cell must report `containerVolumeRestore`, age backup recipients must be configured, and every ' +
      'volume must resolve to an enabled backup destination; otherwise the request answers 409 ' +
      '`OF_CELL_CAPABILITY_MISSING` for a missing cell capability, or the matching 409 ' +
      '`OF_CONTAINER_MIGRATION_BACKUP_ENCRYPTION_UNSUPPORTED` / ' +
      '`OF_CONTAINER_MIGRATION_BACKUP_DESTINATION_UNSUPPORTED` before a migration row exists. The same ' +
      'volume readiness is re-checked immediately before the source is stopped. The rollback planner ' +
      'must prove the frozen image can be re-pulled or rebuilt for the target and that the source ' +
      'container is still present for an in-place restore; otherwise the request answers 409 ' +
      '`OF_CONTAINER_MIGRATION_NOT_ROLLBACKABLE` with the planner reason. `cutoverMode` defaults to ' +
      '`manual`; `automatic` requires `acknowledgeEndpointChange: true` when the planned public TCP ' +
      'address or host-port mapping changes, and the acknowledgement field is accepted only for ' +
      'automatic cutover. `sourceRetentionHours` is bounded to 1-168 hours. Reusing the key for ' +
      'different inputs answers 409 `OF_CONTAINER_MIGRATION_CALLER_KEY_CONFLICT`, and a different ' +
      'active migration answers 409 `OF_CONTAINER_MIGRATION_ACTIVE_EXISTS`.',
    body: createContainerMigrationInput,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({
      migration: ContainerMigration,
      resumed: z.boolean().optional(),
    }),
  },
  [`POST ${C}/:name/restore-elsewhere`]: {
    summary: 'Restore a volume-backed container from backups onto another cell',
    description:
      'Disaster recovery for a container whose source cell has explicitly been declared LOST. ' +
      'The request selects the newest completed restorable backup of every frozen volume, or pins ' +
      'the volume owning `backupId` to that backup while the other volumes use their newest completed ' +
      'backups. `confirmDataLossSince` must equal the recovery point exactly; that point comes from ' +
      'recorded capture evidence (or a conservative bound with `recoveryPointUncertain` for online ' +
      'and legacy backups), and for multiple volumes it is the oldest selected recovery point. ' +
      '`deploymentId` and `backups` bind the confirmation to the frozen deployment and every selected ' +
      'backup id/sha256; a changed deployment or selection answers 409 ' +
      '`OF_CONTAINER_RESTORE_CONFIRMATION_STALE`. The operation seeds the durable migration workflow at moving-data, restores every ' +
      'volume through staged prepare/apply on the target, verifies the frozen deployment, and then ' +
      'performs the same placement/publication cutover as a migration. The target runner must ' +
      'already hold the age identity for the first configured native backup recipient. The source ' +
      'volume is never deleted; a stopped source shadow is retained indefinitely in case the lost cell returns. ' +
      'Because creation quiesces the control-plane row, repeating the same request while that exact restore ' +
      'is still active returns the in-flight migration with 200 and `resumed: true` instead of a stopped-container ' +
      'conflict; a different active migration answers 409 `OF_CONTAINER_MIGRATION_ACTIVE_EXISTS`. Once the ' +
      'restore is terminal, the same request is a new operation: after a rollback it re-attempts the restore.',
    body: restoreContainerElsewhereInput,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({
      migration: ContainerMigration,
      recoveryPoint: timestamp,
      recoveryPointUncertain: z.boolean(),
      volumes: z.array(
        z.looseObject({
          volumeId: z.string(),
          volumeName: z.string(),
          backupId: z.string(),
          backupSha256: z.string(),
          backupFinishedAt: timestamp,
          recoveryPoint: timestamp,
          recoveryPointBasis: z.enum(['captured', 'capture-window', 'legacy-bound']),
          recoveryPointUncertain: z.boolean(),
          capturedAt: timestamp,
          capturedUntil: timestamp,
          captureConsistency: z.enum(['offline', 'crash-consistent']).nullable(),
        })
      ),
      resumed: z.boolean().optional(),
    }),
  },
  [`GET ${C}/:name/migrations/:migrationId`]: {
    summary: 'Get a container migration and its step evidence',
    description:
      'Returns the frozen deployment coordinates, the public TCP plan with the endpoint-diff digest a ' +
      'cutover confirmation must bind to, the current error/conflict summary and every persisted step attempt.',
    response: z.looseObject({
      migration: ContainerMigration,
      steps: z.array(ContainerMigrationStep),
    }),
  },
  [`POST ${C}/:name/migrations/:migrationId/rollback`]: {
    summary: 'Request rollback of a container migration before cutover',
    description:
      'Transitions the migration to `rolling-back`; the driver then compensates back to the source. ' +
      '409 `OF_CONTAINER_MIGRATION_INVALID_TRANSITION` once cutover has been entered or the migration is terminal.',
    body: requestContainerMigrationRollbackInput,
    bodyOptional: true,
    response: z.looseObject({ migration: ContainerMigration }),
  },
  [`POST ${C}/:name/migrations/:migrationId/confirm-cutover`]: {
    summary: 'Confirm cutover of a container migration awaiting confirmation',
    description:
      'Enters `cutover` only from `awaiting-cutover` and only when `endpointDiffDigest` equals the ' +
      'digest of the planned endpoint diff returned by the get operation. When the public TCP address ' +
      'or host-port mapping changes, `acknowledgeEndpointChange: true` is also required. The placement ' +
      'transaction itself is executed by the migration driver; before changing ownership it recomputes ' +
      'the target allocation, and a stale mapping refreshes the plan, returns the migration to ' +
      '`awaiting-cutover`, and requires confirmation of the new digest.',
    body: confirmContainerMigrationCutoverInput,
    response: z.looseObject({ migration: ContainerMigration }),
  },
  // ------------------------------------------------------------ cells
  'GET /api/v1/cells': {
    summary: 'List cells',
    response: z.looseObject({ planeVersion: z.string().optional(), cells: z.array(Cell) }),
  },
  'GET /api/v1/cells/:cellId': {
    summary: 'Get a cell with fleet counts and the latest publication marker',
    response: z.looseObject({
      cellId: z.string(),
      clusterId: z.string(),
      revision: z.number(),
      capabilities: z.looseObject({}).nullable(),
      doPlacementStore: DoPlacementStore.nullable(),
      enrolledAt: z
        .string()
        .optional()
        .describe(
          'ISO 8601 time the cell enrolled. Approximate for cells that existed before enrollment times were recorded.'
        ),
      lastPollAt: timestamp.describe(
        'Time of the cell controller last successful authenticated desired-state poll (200 or 304); null before the first poll. Writes are throttled to at most once every 5 seconds.'
      ),
      health: z
        .enum(['healthy', 'stale', 'silent'])
        .describe(
          'Periodic-report liveness: healthy while the newest report is within one observed reporting period, stale once the next report is overdue, and silent after the configured missed-report alert threshold (or before the first report).'
        ),
      lastHeartbeatAt: timestamp.describe(
        'Sample time of the newest periodic cell report ingested into plane metrics; null before the first report.'
      ),
      status: z.string().optional(),
      endpoints: z.array(z.string()).nullable().optional(),
      endpointsUpdatedAt: timestamp.optional(),
      workerCount: z.number().int(),
      publicationCount: z.number().int(),
      d1Ops: z.number().int(),
      cellOps: z.number().int(),
      latestRevision: z.number().nullable(),
      trainVersion: z.string().nullable().optional(),
      placementGate: z
        .looseObject({ allowed: z.boolean(), reason: z.string().nullable() })
        .optional(),
      placementBlockedReason: z.string().nullable().optional(),
      upgradeTargetVersion: z.string().nullable().optional(),
      canUpgrade: z.boolean().optional(),
      lastUpgrade: z
        .looseObject({
          id: z.string(),
          seq: z.number().int(),
          status: z.string(),
          result: z.unknown(),
          error: z.string().nullable(),
          version: z.string().nullable(),
          createdAt: z.string().nullable().optional(),
          finishedAt: z.string().nullable().optional(),
        })
        .nullable()
        .optional(),
      latestPublication: z
        .looseObject({
          revision: z.number(),
          ack_status: z.string(),
          issued_at: z.string(),
          expires_at: z.string(),
        })
        .nullable(),
    }),
  },
  'GET /api/v1/cells/:cellId/publications': {
    summary: 'List the signed publication history of a cell',
    query: z.object({
      limit: z
        .string()
        .max(16)
        .optional()
        .describe('Page size; non-numeric or out-of-range values clamp into 1-200, default 50.'),
      workerId: z
        .string()
        .min(1)
        .max(128)
        .optional()
        .describe('Filter to publications caused by one worker deploy.'),
      before: z
        .string()
        .max(24)
        .optional()
        .describe('Only return revisions below this one (positive integer).'),
      includeSystem: z
        .enum(['true'])
        .optional()
        .describe('`true` includes system renewal re-signings hidden by default.'),
    }),
    description:
      'Newest first. System renewal re-signings are hidden unless `includeSystem=true`; ' +
      '`workerId` filters to one Worker and `before` pages backwards by revision.',
    response: z.looseObject({
      publications: z.array(Publication),
      nextCursor: z.number().int().nullable(),
    }),
  },
  'GET /api/v1/cells/:cellId/publications/:revision': {
    summary: 'Get one signed cell publication with its envelope and ack state',
    response: z.looseObject({ publication: PublicationDetail }),
  },
  'GET /api/v1/cells/:cellId/hostnames/external': {
    summary: 'List verified external custom hostnames routed at a cell',
    query: z.object({
      limit: z
        .string()
        .regex(/^([1-9]|[1-9][0-9]|[1-4][0-9]{2}|500)$/)
        .optional()
        .describe(
          'Page size; must be an integer between 1 and 500. Omitting both `limit` and `cursor` returns the full list.'
        ),
      cursor: z
        .string()
        .max(253)
        .optional()
        .describe('Hostnames strictly after this one (must be a valid hostname).'),
    }),
    description:
      'Single-label subdomains of the platform default Worker domain are wildcard-covered and ' +
      'omitted. Without `limit`/`cursor` the full list is returned; otherwise pages of up to 500 ' +
      'carry a `nextCursor`.',
    response: z.looseObject({
      hostnames: z.array(z.string()),
      nextCursor: z.string().nullable().optional(),
    }),
  },
  'GET /api/v1/cells/:cellId/bundles/:digest': {
    summary: 'Download a bundle object by digest',
    opaque: {
      contentType: 'application/octet-stream',
      description: 'The raw bundle bytes stored under this SHA-256 digest.',
    },
  },
  'GET /api/v1/cells/:cellId/logs': {
    summary: 'Query the ingested log store of a cell',
    query: logQuery,
    response: LogPage,
  },
  'GET /api/v1/cells/:cellId/d1-ops': {
    summary: 'List D1 channel operations of a cell',
    query: z.object({ status: opStatusQuery }),
    description:
      '`status` filters to one operation status; at most 200 rows, oldest first. `truncated` is true when more rows match.',
    response: z.looseObject({ ops: z.array(D1OperationRecord), truncated: z.boolean() }),
  },
  'GET /api/v1/cells/:cellId/cell-ops': {
    summary: 'List cell channel operations of a cell',
    query: z.object({ status: opStatusQuery }),
    description:
      '`status` filters to one operation status; at most 200 rows, oldest first. `truncated` is true when more rows match.',
    response: z.looseObject({ ops: z.array(OperationRecord), truncated: z.boolean() }),
  },
  'GET /api/v1/cells/:cellId/do-alarms': {
    summary: 'Read the durable-object alarm snapshot a cell pushed',
    description:
      'A known cell that has not pushed a snapshot yet answers an empty one with `updatedAt: null`. ' +
      'The snapshot payload is cell-reported and not re-validated field by field.',
    response: z.looseObject({
      updatedAt: timestamp,
      snapshot: z.looseObject({
        entries: z.array(z.unknown()),
        unknown: z.array(z.unknown()),
        truncated: z.array(z.unknown()),
        observed: z.array(z.unknown()),
      }),
    }),
  },
  // ------------------------------------------------- container instances
  'GET /api/v1/cells/:cellId/containers': {
    summary: 'List container declarations on a cell (Worker DO containers and standalone apps)',
    query: z.object({
      kind: z
        .enum(['worker', 'standalone'])
        .optional()
        .describe('Restrict to worker-declared or standalone containers.'),
      teamId: teamQuery.shape.teamId,
    }),
    description:
      '`teamId` filters by owner and `kind` to `worker` or `standalone`. Worker-backed rows are ' +
      'container declarations of the ACTIVE version; live instance counts are not reported yet, ' +
      'so `instances` is always null.',
    response: z.looseObject({
      containers: z.array(
        z.looseObject({
          kind: z.enum(['worker', 'standalone']),
          name: z.string(),
          className: z.string().optional(),
          schedulingPolicy: z.string().optional(),
          image: z.string().nullable(),
          status: z.string(),
          hostnames: z.array(
            z.looseObject({ hostname: z.string(), portName: z.string(), status: z.string() })
          ),
          projectName: z.string().nullable(),
          environmentName: z.string().nullable(),
          stack: ContainerStackMembership.pick({
            id: true,
            source: true,
            serviceKey: true,
            primary: true,
          })
            .nullable()
            .optional(),
          containerId: z.string().optional(),
          teamId: z.string(),
          workerId: z.string().optional(),
          workerName: z.string().optional(),
          versionId: z.string().optional(),
          registryCredential: z.boolean().optional(),
          namedImages: z
            .array(
              z.looseObject({
                name: z.string(),
                image: z.string(),
                registryCredential: z.boolean(),
              })
            )
            .optional(),
          instance: z.string().nullable().optional(),
          maxInstances: z.number().nullable().optional(),
          instances: z.null(),
          runtime: z.string().nullable().optional(),
          updatedAt: z.string().nullable().optional(),
          git: z
            .looseObject({
              repository: z.string(),
              branch: z.string(),
              status: z.string(),
            })
            .nullable()
            .optional(),
        })
      ),
    }),
  },
  'GET /api/v1/cells/:cellId/containers/:className': {
    summary: 'Get one Worker-declared container class with its declaration history',
    query: z.object({
      workerId: z
        .string()
        .max(256)
        .optional()
        .describe(
          'Disambiguate to the containers of one worker (`team:name`) when several declare the class.'
        ),
    }),
    description:
      '`workerId` (team:name) disambiguates when several Workers on the cell declare the same ' +
      'class name; without it several matches are a 409.',
    response: z.looseObject({
      container: z.looseObject({
        className: z.string(),
        schedulingPolicy: z.string(),
        image: z.string().nullable(),
        registryCredential: z.boolean(),
        namedImages: z.array(
          z.looseObject({ name: z.string(), image: z.string(), registryCredential: z.boolean() })
        ),
        instance: z.string().nullable(),
        maxInstances: z.number().nullable(),
        workerId: z.string(),
        workerName: z.string(),
        teamId: z.string(),
        versionId: z.string(),
        activatedVersionCreatedAt: z.string().nullable(),
        instances: z.null(),
      }),
      durableObjectClass: z.looseObject({
        className: z.string(),
        enableSql: z.boolean().nullable(),
      }),
      history: z.array(
        z.looseObject({
          versionId: z.string(),
          status: z.string(),
          active: z.boolean(),
          createdAt: z.string().nullable(),
          container: z.looseObject({}).nullable(),
        })
      ),
    }),
  },
  // ---------------------------------------------------------- services
  'GET /api/v1/cells/:cellId/services': {
    summary: 'Catalog the resources a cell owns, each with its binding template',
    query: teamQuery,
    description:
      'One catalog for "what does this cell own?" used by the console and CLI to assemble ' +
      'Worker bindings without knowing every resource table. `teamId` filters by owner.',
    response: z.looseObject({
      d1: z.array(
        z.looseObject({
          databaseId: z.string(),
          teamId: z.string(),
          name: z.string(),
          binding: z.looseObject({
            type: z.literal('D1'),
            resourceId: z.string(),
            permissionRead: z.boolean(),
            permissionWrite: z.boolean(),
          }),
        })
      ),
      r2: z.array(
        z.looseObject({
          bucketName: z.string(),
          bucketId: z.string(),
          teamId: z.string(),
          binding: z.looseObject({
            type: z.literal('R2'),
            resourceId: z.string(),
            permissionRead: z.boolean(),
            permissionWrite: z.boolean(),
          }),
        })
      ),
      kv: z.array(
        z.looseObject({
          namespaceId: z.string(),
          title: z.string(),
          teamId: z.string(),
          binding: z.looseObject({
            type: z.literal('KV'),
            resourceId: z.string(),
            permissionRead: z.boolean(),
            permissionWrite: z.boolean(),
          }),
        })
      ),
      queues: z.array(
        z.looseObject({
          queueId: z.string(),
          name: z.string(),
          teamId: z.string(),
          deliveryDelaySeconds: z.number().nullable(),
          binding: z.looseObject({
            type: z.literal('QUEUE'),
            resourceId: z.string(),
            permissionRead: z.boolean(),
            permissionWrite: z.boolean(),
            deliveryDelaySeconds: z.number().optional(),
          }),
        })
      ),
      workflows: z.array(
        z.looseObject({
          workflowId: z.string(),
          bindingName: z.string().nullable(),
          configEtag: z.string(),
          limitsSteps: z.number().nullable(),
          serviceWorkerId: z.string().nullable(),
          workerId: z.string(),
          name: z.string(),
          className: z.string(),
          teamId: z.string(),
          successRetentionMs: z.number().nullable(),
          errorRetentionMs: z.number().nullable(),
          concurrencyLimit: z.number().nullable(),
          admissionMode: z.enum(['reject', 'queue']).nullable(),
          queueDepthLimit: z.number().nullable(),
        })
      ),
      hyperdrive: z.array(
        z.looseObject({
          hyperdriveId: z.string(),
          teamId: z.string(),
          name: z.string(),
          origin: z.string(),
          caching: z.boolean(),
          credentialConfigured: z.boolean(),
          binding: z.looseObject({
            type: z.literal('HYPERDRIVE'),
            resourceId: z.string(),
            permissionRead: z.boolean(),
            permissionWrite: z.boolean(),
          }),
        })
      ),
      vectorize: z.array(
        z.looseObject({
          indexId: z.string(),
          teamId: z.string(),
          name: z.string(),
          dimensions: z.number(),
          metric: z.string(),
          binding: z.looseObject({
            type: z.literal('VECTORIZE'),
            resourceId: z.string(),
            indexName: z.string(),
            dimensions: z.number(),
            metric: z.string(),
            permissionRead: z.boolean(),
            permissionWrite: z.boolean(),
          }),
        })
      ),
      k2: z.array(
        z.looseObject({
          streamId: z.string(),
          teamId: z.string(),
          name: z.string(),
          binding: z.looseObject({
            type: z.literal('K2'),
            resourceId: z.string(),
            permissionRead: z.boolean(),
            permissionWrite: z.boolean(),
          }),
        })
      ),
      pg: z.array(
        z.looseObject({
          pgId: z.string(),
          teamId: z.string(),
          name: z.string(),
          endpoint: z.string(),
          tenantSlug: z.string(),
          readOnly: z.boolean(),
          credentialConfigured: z.boolean(),
          binding: z.looseObject({
            type: z.literal('PG'),
            resourceId: z.string(),
            permissionRead: z.boolean(),
            permissionWrite: z.boolean(),
          }),
        })
      ),
    }),
  },
  // -------------------------------------------------------- browser run
  'GET /api/v1/cells/:cellId/browser-run': {
    summary: 'Read the Browser Run capability inventory of a cell',
    description:
      'Workers whose ACTIVE version binds the browser, the runner support matrix and honest ' +
      'per-feature support notes. Unsupported features say so instead of being hidden.',
    response: z.looseObject({
      cellId: z.string(),
      capability: z.boolean(),
      capabilitiesKnown: z.boolean(),
      engine: z.string(),
      bindingResourceId: z.string(),
      runnerName: z.string(),
      totals: z.looseObject({
        workers: z.number().int(),
        bindings: z.number().int(),
      }),
      workers: z.array(
        z.looseObject({
          workerId: z.string(),
          teamId: z.string(),
          name: z.string(),
          compatibilityDate: z.string(),
          activeVersionId: z.string(),
          hostnames: z.array(z.string()),
          bindings: z.array(
            z.looseObject({
              name: z.string(),
              resourceId: z.string(),
            })
          ),
        })
      ),
      support: z.looseObject({
        browserSessions: z.looseObject({
          status: z.string(),
          noteCode: z.string(),
          note: z.string(),
        }),
        quickActions: z.looseObject({ status: z.string(), noteCode: z.string(), note: z.string() }),
        runs: z.looseObject({ status: z.string(), noteCode: z.string(), note: z.string() }),
        liveSessions: z.looseObject({ status: z.string(), noteCode: z.string(), note: z.string() }),
      }),
    }),
  },
  [`GET ${T}/browser-run/runs`]: {
    summary: 'List control-plane Browser Run quick-action operations of a team',
    description:
      'Summaries only: captured content stays in the operation result or its artifact. ' +
      'Tenant Workers opening CDP sessions themselves are not inventoried. At most 50 rows; ' +
      '`truncated` is true when older runs exist.',
    response: z.looseObject({
      scope: z.string(),
      truncated: z.boolean(),
      runs: z.array(
        z.looseObject({
          id: z.string(),
          status: z.string(),
          action: z.string().nullable(),
          runner: z.string(),
          host: z.string().nullable(),
          input: z.looseObject({}).nullable(),
          result: z
            .looseObject({
              contentType: z.string().nullable(),
              encoding: z.string().nullable(),
              bytes: z.number(),
              sha256: z.string().nullable(),
              artifact: z.boolean(),
            })
            .nullable(),
          error: z.string().nullable(),
          createdAt: z.string(),
          expiresAt: timestamp,
        })
      ),
    }),
  },
  [`GET ${T}/browser-run/runs/:opId/artifact`]: {
    summary: 'Download the captured artifact of a Browser Run operation',
    description:
      'Explicitly resolves the digest-checked artifact reference of a completed run; inline ' +
      'results are a 409. The response is an attachment so captured markup can never execute ' +
      'as same-origin console content.',
    opaque: {
      contentType: 'application/octet-stream',
      description:
        'The captured bytes as an attachment. The content type is the one the runner recorded ' +
        '(text/html, image/png or application/pdf); the octet-stream type here is the safe ' +
        'download default.',
    },
  },
  // ---------------------------------------------------- container reads
  [`GET ${C}/:name/deployments/:deploymentId/dockerfile`]: {
    summary: 'Download the effective Dockerfile of one container deployment',
    opaque: {
      contentType: 'text/plain',
      description:
        'The effective Dockerfile text as an attachment. 404 until the image build has ' +
        'reported one.',
    },
  },
  [`GET ${C}/:name/logs`]: {
    summary: 'Query the ingested logs of one container',
    query: logQuery,
    response: LogPage,
  },
  [`GET ${C}/:name/domains`]: {
    summary: 'List the custom domains of one container',
    response: z.looseObject({
      domains: z.array(
        z.looseObject({
          hostname: z.string(),
          portName: z.string(),
          status: z.string(),
          kind: z.string(),
          preemption: z.boolean().optional(),
          verification: z
            .looseObject({
              name: z.string(),
              value: z.string(),
              expiresAt: timestamp,
            })
            .optional(),
          tlsStatus: z.string().nullable().optional(),
          tlsError: z.string().nullable().optional(),
          tlsErrorKind: z.string().nullable().optional(),
          tlsCheckedAt: timestamp.optional(),
          certExpiresAt: timestamp.optional(),
          tlsActionRequired: z.boolean().optional(),
          tlsNextRetryAt: timestamp.optional(),
          tlsStale: z.boolean().optional(),
        })
      ),
    }),
  },
  [`GET ${C}/:name/metrics`]: {
    summary: 'Read container CPU/memory/restart metrics series',
    description:
      'Cell-scoped like the route: while a container moves between cells both cells report it ' +
      'under the same id and summing them double-counts. `cpu_cores` derives from the counter ' +
      'at the reporting step size; `instance` filters to one instance.',
    query: metricsQuery,
    response: z.looseObject({
      instances: z.array(z.string()),
      series: z.array(MetricSeries),
    }),
  },
}
