/** Notification emission for terminal image-build failures. */
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { logPlaneEvent } from './observability.js'
import { enqueueNotification } from './notifications/outbox.js'

/** Structured `data` contract for the `container.build.failed` event. */
export const containerBuildFailedDataSchema = z
  .object({
    app: z
      .object({
        id: z.string().min(1),
        name: z.string().min(1),
      })
      .strict(),
    deploymentId: z.string().min(1),
    buildId: z.string().regex(/^bld_[0-9a-f]{24}$/),
    cellId: z.string().min(1),
    attempt: z.number().int().min(0),
    errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
    errorMessage: z.string().max(2048).nullable(),
  })
  .strict()

export type ContainerBuildFailedData = z.infer<typeof containerBuildFailedDataSchema>

export interface ImageBuildFailureNotificationInput {
  teamId: string
  cellId: string
  containerId: string
  containerName?: string | null
  deploymentId: string
  buildId: string
  attempt: number
  errorCode: string
  errorMessage: string | null
  /** Exact attempt secrets already used for runner-log redaction. */
  secrets?: readonly (string | null | undefined)[]
}

/**
 * Enqueue the team notification inside the build state transaction. The
 * dedupe key is per build, so even a duplicated terminal transition cannot
 * produce a second delivery for the same subscribed channel.
 */
export async function enqueueImageBuildFailedNotification(
  client: PoolClient,
  input: ImageBuildFailureNotificationInput
): Promise<void> {
  const appName = input.containerName || input.containerId
  const parsed = containerBuildFailedDataSchema.safeParse({
    app: { id: input.containerId, name: appName },
    deploymentId: input.deploymentId,
    buildId: input.buildId,
    cellId: input.cellId,
    attempt: input.attempt,
    errorCode: input.errorCode,
    errorMessage: input.errorMessage,
  })
  if (!parsed.success) {
    // A notification schema bug must never roll back the terminal build
    // transition itself. The mismatch is still loud in the plane logs.
    logPlaneEvent('error', 'container build failure notification payload invalid', {
      details: { buildId: input.buildId, issues: parsed.error.issues.map((issue) => issue.code) },
    })
    return
  }
  const reason = input.errorMessage ?? input.errorCode
  await enqueueNotification(
    client,
    {
      type: 'container.build.failed',
      teamId: input.teamId,
      title: `Image build for ${appName} failed (${input.errorCode})`,
      summary:
        `Image build ${input.buildId} for app ${appName} on cell ${input.cellId} failed ` +
        `before deployment ${input.deploymentId} activated: ${reason}`,
      data: parsed.data,
      dedupeKey: `container.build.failed:${input.buildId}`,
      secrets: input.secrets,
    },
    { inTransaction: true }
  )
}
