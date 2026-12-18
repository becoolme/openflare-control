/**
 * Gradual/percentage version deployments: request-body validation and
 * member resolution for the weighted activation path. Kept apart from
 * workers.ts so the rules are unit-testable without booting the router.
 */
import { z } from 'zod'
import {
  OfControlError,
  OF_MAX_TRAFFIC_SPLIT_VERSIONS,
  normalizeTrafficSplit,
  trafficSplitIssue,
  type OfStoreVersion,
  type OfTrafficSplitEntry,
} from 'openflare-control'
import type { AdminDeps } from './context.js'
import { resolveVersionByIdentifier, versionNotFoundError } from './workerVersionIdentifiers.js'

export const trafficSplitEntryInput = z
  .object({
    versionId: z.string().min(1).max(128),
    percentage: z.number().int().min(1).max(100),
  })
  .strict()

/**
 * Body of `POST .../versions/:versionId/activate`. Empty body (the legacy
 * shape) activates the path version at 100%. `versions` carries a weighted
 * set — Cloudflare's `strategy: "percentage"` deployment model — whose
 * percentages must total exactly 100.
 */
export const activateVersionInput = z
  .object({
    strategy: z.literal('percentage').optional(),
    versions: z.array(trafficSplitEntryInput).min(1).max(OF_MAX_TRAFFIC_SPLIT_VERSIONS).optional(),
  })
  .strict()

function invalidSplit(message: string): OfControlError {
  return new OfControlError(400, `Invalid traffic split: ${message}`, 'OF_VERSION_TRAFFIC_INVALID')
}

/**
 * Validate and resolve one requested weighted set against the worker's
 * version rows. The activation path version must be a member: the endpoint
 * activates that version, the weights only say by how much. Members must
 * share one runtimeConfigDigest — the snapshot renders worker-level config
 * (bindings, crons, quotas) once per worker, so a split is only meaningful
 * between configuration-identical versions in this iteration.
 */
export async function resolveTrafficSplitMembers(
  deps: AdminDeps,
  workerIdValue: string,
  pathVersion: OfStoreVersion,
  entries: readonly OfTrafficSplitEntry[]
): Promise<{ version: OfStoreVersion; percentage: number }[]> {
  const issue = trafficSplitIssue(entries)
  if (issue) throw invalidSplit(issue)
  const members: { version: OfStoreVersion; percentage: number }[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    const version = await resolveVersionByIdentifier(deps, workerIdValue, entry.versionId)
    if (!version) throw versionNotFoundError()
    // The input validator rejects textual duplicates, but two identifiers
    // (a versionId and its rowId UUID) can resolve to the same row.
    if (seen.has(version.versionId)) {
      throw invalidSplit(`duplicate version ${version.versionId}`)
    }
    seen.add(version.versionId)
    members.push({ version, percentage: entry.percentage })
  }
  if (!seen.has(pathVersion.versionId)) {
    throw invalidSplit('the activated version must be a member of the weighted set')
  }
  const digest = members[0]!.version.runtimeConfigDigest
  for (const member of members) {
    if (!member.version.runtimeConfigDigest) {
      throw new OfControlError(
        409,
        'Traffic splits require versions with a runtime configuration digest; ' +
          `${member.version.versionId} predates it. Redeploy the version first.`,
        'OF_VERSION_TRAFFIC_CONFIG_MISMATCH'
      )
    }
    if (member.version.runtimeConfigDigest !== digest) {
      throw new OfControlError(
        409,
        'Traffic-split versions must share one runtime configuration ' +
          '(bindings, vars, crons, quotas); deploy the canary with the stable ' +
          "version's configuration or promote it instead",
        'OF_VERSION_TRAFFIC_CONFIG_MISMATCH'
      )
    }
  }
  return members
}

export { normalizeTrafficSplit }
