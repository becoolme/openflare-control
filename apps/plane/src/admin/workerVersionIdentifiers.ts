import { z } from 'zod'
import { OfControlError, type OfStoreVersion } from 'openflare-control'
import { rows, type AdminDeps } from './context.js'

export const VERSION_IDENTIFIER_EXPECTATION =
  'expected a versionId (for example v-...) or a version rowId UUID'

export function versionNotFoundError(): OfControlError {
  return new OfControlError(
    404,
    `Version not found: ${VERSION_IDENTIFIER_EXPECTATION}`,
    'OF_VERSION_NOT_FOUND'
  )
}

export const BASE_VERSION_IDENTIFIER_EXPECTATION =
  'baseVersionId must identify the active version by its versionId (for example v-...) or its rowId UUID'

export function baseVersionNotFoundError(): OfControlError {
  return new OfControlError(
    409,
    `Base version no longer exists. ${BASE_VERSION_IDENTIFIER_EXPECTATION}.`
  )
}

export function workerVersionWire(
  version: OfStoreVersion,
  activeVersionId?: string | null
): OfStoreVersion & { rowId: string; isActive?: boolean } {
  const wire = { ...version, rowId: version.id } as OfStoreVersion & {
    rowId: string
    isActive?: boolean
  }
  delete wire.isActive
  if (activeVersionId !== undefined) wire.isActive = version.versionId === activeVersionId
  return wire
}

const uuid = z.string().uuid()

export async function resolveVersionByIdentifier(
  deps: AdminDeps,
  workerId: string,
  identifier: string
): Promise<OfStoreVersion | null> {
  const exact = await deps.store.getVersionByVersionId(workerId, identifier)
  if (exact) return exact
  if (!uuid.safeParse(identifier).success) return null
  const rowId = identifier.toLowerCase()
  const matches = await rows(
    deps,
    `select version_id from plane_versions
      where worker_id=$1 and row->>'id'=$2
      order by created_at desc, version_id desc limit 2`,
    [workerId, rowId]
  )
  if (matches.length === 0) return null
  if (matches.length > 1) {
    throw new OfControlError(
      409,
      'Version rowId is ambiguous; use the versionId instead',
      'OF_VERSION_IDENTIFIER_AMBIGUOUS'
    )
  }
  return deps.store.getVersionByVersionId(workerId, String(matches[0]!.version_id))
}
