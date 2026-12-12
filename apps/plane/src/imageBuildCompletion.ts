/** Image-build completion: manifest verification, atomic activation and
 * idempotent replay (image build pipeline §4.4). */
import type { Context } from 'hono'
import { randomBytes } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'
import { recordAudit } from './audit.js'
import type { AdminDeps } from './admin/context.js'
import { pruneDeploymentHistory } from './containerDeploymentHistory.js'
import { containerLock } from './containerLocks.js'
import { assertContainerSpec, type ContainerSpec } from './containerSpec.js'
import {
  buildEnvSnapshot,
  encryptEnvSnapshot,
  envSnapshotKeys,
  type ContainerSecretValue,
} from './containerRollbackState.js'
import {
  assertCredentialScope,
  createImageDigestResolver,
  normalizeRegistryHost,
  parseImageReference,
  type ResolveImageDigest,
} from './imageResolver.js'
import {
  ensureBuildRegistryPullCredential,
  ensureBuildRegistryPullCredentialInTransaction,
  listBuildRegistryCredentialCells,
} from './buildRegistryCredentialIssuer.js'
import {
  attemptView,
  assertImageBuildAttemptOwnership,
  buildAttemptFenceError,
  defaultImageBuildReadCredentialProvider,
  failImageBuild,
  insertBuildEvent,
  lockImageBuildRow,
  normalizeImageBuildRegistryCredentials,
  supersedeRequested,
  type ImageBuildAttemptView,
  type ImageBuildMutationInput,
  type ImageBuildReadCredentialProvider,
  type ImageBuildRegistryCredentials,
  type TerminalCollector,
} from './imageBuilds.js'
import { enqueueAppPreviewBuildCommitStatus } from './gitCommitStatuses.js'
import { clearCollectedBuildImage } from './imageBuildGc.js'
import { emitImageBuildTerminals } from './metrics/imageBuilds.js'
import { publishCell, publishCellInTransaction } from './publish.js'
import { runPlaneCellClientTransaction } from './store.js'

export interface ImageBuildCompleteInput extends ImageBuildMutationInput {
  buildId: string
  digest: string
  /** Full pushed tag reference, for example registry.example/team/app:build-bld_…. */
  imageRef: string
}

export interface ImageBuildCompletionReference {
  registry: string
  repository: string
  tag: string
  /** Canonical tag reference used for traceability in `plane_image_builds.image_ref`. */
  tagRef: string
  /** Digest-pinned reference stored as the deployment spec image. */
  digestRef: string
}

export interface ImageBuildManifestVerificationInput {
  buildId: string
  deploymentId: string
  teamId: string
  cellId: string
  containerId: string
  containerName: string
  attempt: number
  digest: string
  imageRef: string
  registry: string
  repository: string
  tag: string
}

/** Injectable completion proof. It returns normally only when the pushed tag's
 * registry manifest was read with the team's pull credential and its digest is
 * exactly the reported digest. */
export type ImageBuildManifestVerifier = (
  input: ImageBuildManifestVerificationInput
) => Promise<void>

export class ImageBuildManifestVerificationError extends Error {
  constructor(
    readonly buildErrorCode: 'BUILD_MANIFEST_UNRESOLVED' | 'BUILD_DIGEST_MISMATCH',
    message: string
  ) {
    super(message)
    this.name = 'ImageBuildManifestVerificationError'
  }
}

export interface ImageBuildCompleteResult {
  job: ImageBuildAttemptView
  deploymentId: string
  digest: string
  imageRef: string
  revision: number | null
  replayed: boolean
}

type Queryable = Pick<Pool, 'query'> | PoolClient
type SqlRow = Record<string, unknown>

const text = (value: unknown): string => String(value)
const nullableText = (value: unknown): string | null => (value == null ? null : String(value))

const invalidReference = (message: string, code = 'OF_BUILD_IMAGE_REF_INVALID') =>
  new OfControlError(422, message, code)

/** Validate the completion reference against the one repository and tag a
 * build is allowed to use (§4.2/§7.2). A digest reference is deliberately not
 * accepted here: the verifier must read the pushed tag so a moved tag is proof
 * of failure rather than a silent success. */
export function validateImageBuildCompletionReference(input: {
  buildId: string
  teamId: string
  containerName: string
  digest: string
  imageRef: string
}): ImageBuildCompletionReference {
  if (!/^sha256:[0-9a-f]{64}$/.test(input.digest)) {
    throw invalidReference(
      'Build completion digest must be sha256:<64 lowercase hex characters>',
      'OF_BUILD_DIGEST_INVALID'
    )
  }
  let parsed: ReturnType<typeof parseImageReference>
  try {
    parsed = parseImageReference(input.imageRef)
  } catch {
    throw invalidReference(
      'Build completion imageRef is not a valid OCI image reference',
      'OF_BUILD_IMAGE_REF_INVALID'
    )
  }
  const registry = normalizeRegistryHost(parsed.registry)
  if (!registry) {
    throw invalidReference(
      'Build completion imageRef has an invalid registry host',
      'OF_BUILD_IMAGE_REF_INVALID'
    )
  }
  const expectedRepository = `${input.teamId}/${input.containerName}`
  if (parsed.repository !== expectedRepository) {
    throw invalidReference(
      `Build completion repository must be ${expectedRepository}`,
      'OF_BUILD_IMAGE_REPOSITORY_INVALID'
    )
  }
  const expectedTag = `build-${input.buildId}`
  if (parsed.reference !== expectedTag) {
    throw invalidReference(
      `Build completion tag must be ${expectedTag}; digest references are not accepted`,
      'OF_BUILD_IMAGE_TAG_INVALID'
    )
  }
  const tagRef = `${registry}/${parsed.repository}:${parsed.reference}`
  return {
    registry,
    repository: parsed.repository,
    tag: parsed.reference,
    tagRef,
    digestRef: `${registry}/${parsed.repository}@${input.digest}`,
  }
}

function verificationMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.slice(0, 500)
}

/** Default verifier seam: the existing SSRF-pinned OCI resolver, authenticated
 * with the team-scoped read credential supplied by the registry credential
 * issuer. The credential itself is never persisted or logged here. */
export function createImageBuildManifestVerifier(options: {
  resolveImageDigest: ResolveImageDigest
  readCredentialProvider?: ImageBuildReadCredentialProvider
}): ImageBuildManifestVerifier {
  const readCredentialProvider =
    options.readCredentialProvider ?? defaultImageBuildReadCredentialProvider
  return async (input) => {
    let issuedCredentials: ImageBuildRegistryCredentials | null = null
    try {
      issuedCredentials = await readCredentialProvider({
        buildId: input.buildId,
        deploymentId: input.deploymentId,
        teamId: input.teamId,
        cellId: input.cellId,
        containerId: input.containerId,
        containerName: input.containerName,
        attempt: input.attempt,
      })
    } catch {
      // Credential issuer failures are terminal verification failures. Do not
      // forward issuer error text: unlike resolver errors it cannot be swept
      // for a credential value that was never returned.
      throw new ImageBuildManifestVerificationError(
        'BUILD_MANIFEST_UNRESOLVED',
        'Team registry read credential is unavailable for the build registry'
      )
    }
    const credentials = normalizeImageBuildRegistryCredentials(issuedCredentials)
    const credentialRegistry = credentials
      ? (normalizeRegistryHost(credentials.registry) ?? credentials.registry)
      : null
    if (!credentials || credentialRegistry !== input.registry) {
      throw new ImageBuildManifestVerificationError(
        'BUILD_MANIFEST_UNRESOLVED',
        'Team registry read credential is unavailable for the build registry'
      )
    }
    let resolved: string
    try {
      resolved = await options.resolveImageDigest(input.imageRef, {
        credential: {
          registry: credentialRegistry,
          username: credentials.username,
          password: credentials.password,
          repositoryPrefix: `${input.teamId}/`,
        },
      })
    } catch (error) {
      let detail = verificationMessage(error)
      if (credentials.password) {
        detail = detail
          .replaceAll(credentials.password, '[redacted]')
          .replaceAll(encodeURIComponent(credentials.password), '[redacted]')
      }
      throw new ImageBuildManifestVerificationError(
        'BUILD_MANIFEST_UNRESOLVED',
        `Build manifest could not be resolved with the team read credential: ${detail}`
      )
    }
    const manifestDigest = resolved.match(/@(sha256:[0-9a-f]{64})$/)?.[1]
    if (manifestDigest !== input.digest) {
      throw new ImageBuildManifestVerificationError(
        'BUILD_DIGEST_MISMATCH',
        'Build manifest digest does not match the reported digest; the tag moved or the report is incorrect'
      )
    }
  }
}

function asVerificationError(error: unknown): ImageBuildManifestVerificationError {
  if (error instanceof ImageBuildManifestVerificationError) return error
  return new ImageBuildManifestVerificationError(
    'BUILD_MANIFEST_UNRESOLVED',
    `Build manifest verification failed: ${verificationMessage(error)}`
  )
}

function completionConflict(): OfControlError {
  return new OfControlError(
    409,
    'Build completion does not match the recorded successful result',
    'OF_BUILD_COMPLETION_CONFLICT'
  )
}

function revisionOf(metadata: unknown): number | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null
  const value = (metadata as Record<string, unknown>).publicationRevision
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null
}

function completionDeploymentId(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null
  const value = (metadata as Record<string, unknown>).deploymentId
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** Immutable successful completion row, if present. Terminal rows cannot be
 * reactivated, so this can be read before verification and again inside the
 * activation transaction after the row lock. */
async function completedResult(
  db: Queryable,
  input: ImageBuildCompleteInput,
  reference: ImageBuildCompletionReference
): Promise<ImageBuildCompleteResult | null> {
  const selected = await db.query(
    `select b.*,
            (
              select event.metadata
                from plane_image_build_events event
               where event.build_id=b.build_id and event.state='SUCCEEDED'
               order by event.event_id desc
               limit 1
            ) as completion_metadata
       from plane_image_builds b
      where b.build_id=$1`,
    [input.buildId]
  )
  const row = selected.rows[0] as SqlRow | undefined
  if (!row || text(row.status) !== 'SUCCEEDED') return null
  if (
    nullableText(row.runner_id) !== input.runnerId ||
    Number(row.attempt_count) !== input.attempt
  ) {
    throw buildAttemptFenceError()
  }
  if (
    nullableText(row.digest) !== input.digest ||
    nullableText(row.image_ref) !== reference.tagRef
  ) {
    throw completionConflict()
  }
  const deploymentId =
    completionDeploymentId(row.completion_metadata) ?? nullableText(row.deployment_id)
  if (!deploymentId) throw completionConflict()
  return {
    job: await attemptView(db as PoolClient, row),
    deploymentId,
    digest: text(row.digest),
    imageRef: text(row.image_ref),
    revision: revisionOf(row.completion_metadata),
    replayed: true,
  }
}

interface BuildCoordinates {
  buildId: string
  deploymentId: string
  teamId: string
  cellId: string
  containerId: string
  containerName: string
}

async function loadBuildCoordinates(pool: Pool, buildId: string): Promise<BuildCoordinates> {
  const selected = await pool.query(
    `select b.build_id, b.deployment_id, b.team_id, b.cell_id, b.container_id,
            c.name as container_name
       from plane_image_builds b
       join plane_containers c on c.container_id=b.container_id
      where b.build_id=$1`,
    [buildId]
  )
  const row = selected.rows[0] as SqlRow | undefined
  if (!row) throw new OfControlError(404, 'Image build not found', 'OF_BUILD_NOT_FOUND')
  return {
    buildId: text(row.build_id),
    deploymentId: text(row.deployment_id),
    teamId: text(row.team_id),
    cellId: text(row.cell_id),
    containerId: text(row.container_id),
    containerName: text(row.container_name),
  }
}

async function secretValues(
  client: PoolClient,
  cipher: AdminDeps['secrets'],
  containerId: string
): Promise<ContainerSecretValue[]> {
  const selected = await client.query(
    'select key, value, as_file from plane_container_secrets where container_id=$1 order by key',
    [containerId]
  )
  return selected.rows.map((row) => ({
    name: text(row.key),
    value: cipher.decrypt(text(row.value)),
    asFile: row.as_file === true,
  }))
}

function timestampMs(value: unknown): number | null {
  if (value == null) return null
  const ms = value instanceof Date ? value.getTime() : new Date(String(value)).getTime()
  return Number.isFinite(ms) ? ms : null
}

async function activateImageBuild(
  deps: AdminDeps,
  c: Context,
  coordinates: BuildCoordinates,
  input: ImageBuildCompleteInput,
  reference: ImageBuildCompletionReference
): Promise<ImageBuildCompleteResult> {
  // Terminal transitions are emitted only after the cell transaction commits,
  // so a rolled-back activation never counts as a success.
  const terminal: TerminalCollector = []
  const result = await runPlaneCellClientTransaction(
    deps.pool,
    coordinates.cellId,
    async (tx, client) => {
      // The row lock is the first container-specific lock inside this cell
      // transaction; the compatible advisory lock was already taken before the
      // cell lock by the transaction wrapper.
      const lockedBuild = await lockImageBuildRow(client, input.buildId, terminal)
      const replay = await completedResult(client, input, reference)
      if (replay) return replay
      assertImageBuildAttemptOwnership(lockedBuild, input.runnerId, input.attempt)
      if (lockedBuild.cancel_requested_at != null) {
        throw new OfControlError(
          409,
          'Build cancellation was requested before activation',
          'OF_BUILD_CANCEL_REQUESTED'
        )
      }
      if (await supersedeRequested(client, lockedBuild)) {
        throw new OfControlError(
          409,
          'Build was superseded before activation',
          'OF_BUILD_SUPERSEDED'
        )
      }
      const build = lockedBuild
      const containerRows = await client.query(
        `select c.container_id, c.active_deployment_id, c.deleted_at,
                active.spec as active_spec,
                pending.spec as pending_spec
           from plane_containers c
           left join plane_container_deployments active
             on active.deployment_id=c.active_deployment_id
           left join plane_container_deployments pending
             on pending.deployment_id=$2
          where c.container_id=$1
          for update of c`,
        [coordinates.containerId, coordinates.deploymentId]
      )
      const container = containerRows.rows[0] as SqlRow | undefined
      if (!container || container.deleted_at != null) {
        throw new OfControlError(409, 'Container no longer exists', 'OF_CONTAINER_NOT_FOUND')
      }
      const baseSpec =
        (container.pending_spec as ContainerSpec | null) ??
        (container.active_spec as ContainerSpec | null)
      if (!baseSpec) {
        throw new OfControlError(
          409,
          'Container has no base deployment spec for the build activation',
          'OF_BUILD_BASE_SPEC_UNAVAILABLE'
        )
      }

      // A built image is pulled by the cell with the team's hidden read
      // credential. Ensure it exists (and rotate it when the configured host
      // or shared secret changed) in this transaction; the cell publication
      // below carries the new revision, so a rotation republishes immediately.
      let imageCredentialRef = baseSpec.imageCredentialRef
      if (deps.imageBuilds?.buildRegistry) {
        const pull = await ensureBuildRegistryPullCredentialInTransaction(
          client,
          deps.secrets,
          deps.imageBuilds.buildRegistry,
          coordinates.teamId
        )
        assertCredentialScope(reference.digestRef, {
          registry: pull.registry,
          username: pull.username,
          password: pull.password,
          repositoryPrefix: pull.repositoryPrefix,
        })
        imageCredentialRef = pull.credentialRef
      }

      const secrets = await secretValues(client, deps.secrets, coordinates.containerId)
      const spec: ContainerSpec = JSON.parse(
        JSON.stringify({
          ...baseSpec,
          image: reference.digestRef,
          imageRef: reference.tagRef,
          ...(imageCredentialRef ? { imageCredentialRef } : {}),
        })
      ) as ContainerSpec
      assertContainerSpec(
        spec,
        secrets.map((entry) => entry.name)
      )
      const snapshot = buildEnvSnapshot(spec, secrets)
      const snapshotId = 'env_' + randomBytes(10).toString('hex')
      await client.query(
        `insert into plane_container_env_snapshots (snapshot_id, container_id, ciphertext)
         values ($1,$2,$3)`,
        [snapshotId, coordinates.containerId, encryptEnvSnapshot(deps.secrets, snapshot)]
      )

      const publicationRevision = deps.signing ? await tx.allocateRevision() : null
      const deploymentRows = await client.query(
        `update plane_container_deployments
            set spec=$2::jsonb,
                status='ACTIVE',
                image_digest=$3,
                freeze_state='frozen',
                env_snapshot_id=$4,
                env_keys=$5::jsonb,
                error_code=null,
                error_message=null,
                activated_at=now()
          where deployment_id=$1 and container_id=$6 and status='BUILDING'
          returning *`,
        [
          coordinates.deploymentId,
          JSON.stringify(spec),
          input.digest,
          snapshotId,
          JSON.stringify(envSnapshotKeys(snapshot)),
          coordinates.containerId,
        ]
      )
      if ((deploymentRows.rowCount ?? 0) !== 1) {
        throw new OfControlError(
          409,
          'Build deployment is no longer pending activation',
          'OF_BUILD_DEPLOYMENT_NOT_PENDING'
        )
      }
      const containerUpdate = await client.query(
        // A build that finishes for a stopped container activates the new
        // deployment spec but keeps the container stopped; starting it
        // later runs the new deployment.
        `update plane_containers
            set active_deployment_id=$2,
                status=(case when status='STOPPED' then 'STOPPED' else 'ACTIVE' end),
                updated_at=now()
          where container_id=$1 and deleted_at is null`,
        [coordinates.containerId, coordinates.deploymentId]
      )
      if ((containerUpdate.rowCount ?? 0) !== 1) {
        throw new OfControlError(409, 'Container no longer exists', 'OF_CONTAINER_NOT_FOUND')
      }
      await pruneDeploymentHistory(client, coordinates.containerId)
      // This activation proves the registry serves the digest again: a
      // collection recorded for an earlier identical build no longer
      // describes it, so rollbacks to this digest are valid once more.
      await clearCollectedBuildImage(client, {
        registry: reference.registry,
        repository: reference.repository,
        digest: input.digest,
      })
      const buildRows = await client.query(
        `update plane_image_builds
            set status='SUCCEEDED', digest=$2, image_ref=$3,
                finished_at=now(), lease_expires_at=null, updated_at=now()
          where build_id=$1 and status in ('PREPARING','BUILDING','PUSHING')
          returning *`,
        [input.buildId, input.digest, reference.tagRef]
      )
      const updatedBuild = buildRows.rows[0] as SqlRow | undefined
      if (!updatedBuild) throw buildAttemptFenceError()
      terminal.push({
        cellId: coordinates.cellId,
        strategy: text(updatedBuild.strategy),
        state: 'SUCCEEDED',
        createdAtMs: timestampMs(updatedBuild.created_at),
        claimedAtMs: timestampMs(updatedBuild.claimed_at),
      })

      await insertBuildEvent(client, input.buildId, {
        state: 'SUCCEEDED',
        step: 'complete',
        message: 'image build digest verified and deployment activated',
        metadata: {
          attempt: input.attempt,
          deploymentId: coordinates.deploymentId,
          digest: input.digest,
          imageRef: reference.tagRef,
          ...(publicationRevision === null ? {} : { publicationRevision }),
        },
      })
      // Success is reported only after digest verification and activation
      // committed in this transaction. The helper is a no-op for non-preview
      // builds.
      await enqueueAppPreviewBuildCommitStatus(client, input.buildId, { outcome: 'SUCCEEDED' })
      await recordAudit(
        c,
        {
          action: 'container.build.complete',
          teamId: coordinates.teamId,
          resourceKind: 'container.build',
          resourceId: input.buildId,
          actor: { kind: 'system', id: 'image-build-runner' },
          details: {
            containerId: coordinates.containerId,
            containerName: coordinates.containerName,
            deploymentId: coordinates.deploymentId,
            buildId: input.buildId,
            sha256: text(build.source_ref),
            strategy: text(build.strategy),
            strategyVersion: text(build.strategy_version),
            digest: input.digest,
            imageRef: reference.tagRef,
            ...(publicationRevision === null ? {} : { publicationRevision }),
          },
        },
        client
      )

      if (deps.signing) {
        await publishCellInTransaction(tx, {
          cellId: coordinates.cellId,
          signing: deps.signing,
          cause: 'CONTAINER_BUILD_COMPLETE',
          workerId: coordinates.containerId,
          requestTeamId: coordinates.teamId,
          ...(publicationRevision === null ? {} : { revision: publicationRevision }),
        })
      }
      return {
        job: await attemptView(client, updatedBuild),
        deploymentId: coordinates.deploymentId,
        digest: input.digest,
        imageRef: reference.tagRef,
        revision: publicationRevision,
        replayed: false,
      }
    },
    {
      beforeCellLock: containerLock(
        coordinates.teamId,
        coordinates.cellId,
        coordinates.containerName
      ),
    }
  )
  emitImageBuildTerminals(deps.metrics, terminal)
  return result
}

/**
 * Publish every cell that renders the rotated hidden credential. The build's
 * own cell is included even before its deployment acquires the reference, so
 * the new revision is visible there immediately.
 */
async function publishRotatedBuildRegistryCredential(
  deps: AdminDeps,
  coordinates: { teamId: string; cellId: string; containerId: string },
  credentialRef: string
): Promise<void> {
  if (!deps.signing) return
  const cells = new Set(
    await listBuildRegistryCredentialCells(deps.pool, coordinates.teamId, credentialRef)
  )
  cells.add(coordinates.cellId)
  for (const cellId of [...cells].sort()) {
    await publishCell(deps.store, {
      cellId,
      signing: deps.signing,
      cause: 'CONTAINER_BUILD_REGISTRY_CREDENTIAL_ROTATED',
      workerId: cellId === coordinates.cellId ? coordinates.containerId : null,
      requestTeamId: coordinates.teamId,
    })
  }
}

/** Complete one fenced build attempt. Malformed completion coordinates are
 * rejected without mutating the build. A registry-side verification failure is
 * terminal for the build but still leaves the previous active deployment and
 * publishes nothing; a successful activation, audit row and cell publication
 * share one transaction. */
export async function completeImageBuild(
  deps: AdminDeps,
  c: Context,
  input: ImageBuildCompleteInput
): Promise<ImageBuildCompleteResult> {
  const coordinates = await loadBuildCoordinates(deps.pool, input.buildId)
  const reference = validateImageBuildCompletionReference({
    buildId: input.buildId,
    teamId: coordinates.teamId,
    containerName: coordinates.containerName,
    digest: input.digest,
    imageRef: input.imageRef,
  })

  // A retry after success is a read-only replay and must keep succeeding even
  // when the mutable tag has since moved or been deleted.
  const replay = await completedResult(deps.pool, input, reference)
  if (replay) return replay

  // Rotate the hidden read credential before manifest verification. A secret
  // or host change must republish even if this completion later fails: the
  // previous credential stopped verifying the moment the shared secret
  // changed, and already active deployments on other cells still reference
  // it. Every one of those cells must receive the new revision.
  if (deps.imageBuilds?.buildRegistry) {
    const rotation = await ensureBuildRegistryPullCredential(
      deps.pool,
      deps.secrets,
      deps.imageBuilds.buildRegistry,
      coordinates.teamId
    )
    if (rotation.rotated) {
      await publishRotatedBuildRegistryCredential(deps, coordinates, rotation.credentialRef)
    }
  }

  const verifier =
    deps.imageBuilds?.manifestVerifier ??
    createImageBuildManifestVerifier({
      resolveImageDigest:
        deps.resolveImageDigest ??
        createImageDigestResolver({
          // Only the configured first-party registry host may resolve to a
          // private address, and only in this completion/manifest-resolution
          // path (§7.4). User image deploys keep the strict resolver.
          allowedPrivateRegistryHosts: deps.imageBuilds?.buildRegistry
            ? [deps.imageBuilds.buildRegistry.registry]
            : [],
        }),
      readCredentialProvider: deps.imageBuilds?.readCredentialProvider,
    })
  try {
    await verifier({
      ...coordinates,
      attempt: input.attempt,
      digest: input.digest,
      imageRef: reference.tagRef,
      registry: reference.registry,
      repository: reference.repository,
      tag: reference.tag,
    })
  } catch (error) {
    const failure = asVerificationError(error)
    try {
      await failImageBuild(
        deps.pool,
        input.buildId,
        {
          runnerId: input.runnerId,
          attempt: input.attempt,
          errorCode: failure.buildErrorCode,
          errorMessage: failure.message.slice(0, 2048),
          step: 'manifest-verification',
          message: failure.message.slice(0, 2048),
          metadata: { attempt: input.attempt, reason: 'manifest-verification' },
        },
        { metrics: deps.metrics }
      )
    } catch (failureError) {
      // A concurrent exact completion may have activated while this verifier
      // was failing. In that race the durable successful result wins; a stale
      // runner or a terminal failure still receives the original fence.
      const replay = await completedResult(deps.pool, input, reference)
      if (replay) return replay
      throw failureError
    }
    throw new OfControlError(
      422,
      failure.message,
      failure.buildErrorCode === 'BUILD_DIGEST_MISMATCH'
        ? 'OF_BUILD_DIGEST_MISMATCH'
        : 'OF_BUILD_MANIFEST_UNRESOLVED'
    )
  }

  return activateImageBuild(deps, c, coordinates, input, reference)
}
