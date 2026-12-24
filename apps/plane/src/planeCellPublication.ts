import type { PoolClient } from 'pg'
import { OfControlError, type OfStorePublication } from 'openflare-control'
import { mapPublication, type Row } from './storeRows.js'
import { appendPlaneEvent } from './planeEvents.js'

interface AssetManifestPin {
  readonly teamId: string
  readonly digest: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * Extract the exact `(tenant, manifest)` asset references that survived
 * desired-state validation and are therefore part of the envelope about to be
 * recorded. Malformed/non-asset entries are not pins; desired-state validation
 * is responsible for rejecting or excluding them before this point.
 */
function assetManifestPinsFromEnvelope(envelope: Record<string, unknown>): AssetManifestPin[] {
  const payload = isRecord(envelope.payload) ? envelope.payload : undefined
  const tenants = Array.isArray(payload?.tenants) ? payload.tenants : []
  const pins = new Map<string, AssetManifestPin>()
  for (const tenantValue of tenants) {
    if (!isRecord(tenantValue) || typeof tenantValue.tenantId !== 'string') continue
    const teamId = tenantValue.tenantId
    const workers = Array.isArray(tenantValue.workers) ? tenantValue.workers : []
    for (const workerValue of workers) {
      if (!isRecord(workerValue)) continue
      const bindings = Array.isArray(workerValue.bindings) ? workerValue.bindings : []
      for (const bindingValue of bindings) {
        if (!isRecord(bindingValue)) continue
        const digest = bindingValue.manifestDigest
        if (
          bindingValue.type === 'assets' &&
          typeof digest === 'string' &&
          /^[0-9a-f]{64}$/.test(digest)
        ) {
          pins.set(`${teamId}\0${digest}`, { teamId, digest })
        }
      }
    }
  }
  return [...pins.values()].sort((left, right) =>
    left.teamId === right.teamId
      ? left.digest < right.digest
        ? -1
        : left.digest > right.digest
          ? 1
          : 0
      : left.teamId < right.teamId
        ? -1
        : 1
  )
}

function assetObjectDigests(value: unknown, manifestDigest: string): string[] {
  if (!Array.isArray(value)) {
    throw new OfControlError(
      409,
      `asset manifest ${manifestDigest} has invalid object metadata`,
      'OF_ASSET_PUBLICATION_PIN_INVALID'
    )
  }
  const out = new Set<string>()
  for (const entry of value) {
    const digest = isRecord(entry) ? entry.digest : undefined
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new OfControlError(
        409,
        `asset manifest ${manifestDigest} has invalid object metadata`,
        'OF_ASSET_PUBLICATION_PIN_INVALID'
      )
    }
    out.add(digest)
  }
  return [...out].sort()
}

export interface CreatePlaneCellPublicationInput {
  cause: string
  workerId?: string | null
  versionId?: string
  publishedById: string | null
  publishedBySource?: 'USER' | 'SYSTEM_RENEWAL'
  revision: number
  envelope: Record<string, unknown>
  payloadDigest: string
  envelopeDigest: string
  issuedAt: Date
  expiresAt: Date
}

export async function createPlaneCellPublication(
  client: PoolClient,
  cellId: string,
  input: CreatePlaneCellPublicationInput
): Promise<OfStorePublication> {
  const rows = async (sql: string, params: unknown[] = []): Promise<Row[]> => {
    const res = await client.query(sql, params)
    return res.rows as Row[]
  }
  // Pin asset rows in the same transaction — and before inserting the
  // publication row — so retention's row-lock recheck can order itself either
  // before this first use (its delete wins and this publish fails) or after
  // it (the pin becomes visible and the bytes survive). Updating in sorted
  // order also gives cross-cell publications a deterministic lock order.
  const manifestPins = assetManifestPinsFromEnvelope(input.envelope)
  const objectPins = new Map<string, { teamId: string; digest: string }>()
  for (const pin of manifestPins) {
    const updated = await rows(
      `update plane_asset_manifests
          set last_referenced_at=now()
        where team_id=$1 and digest=$2
        returning objects`,
      [pin.teamId, pin.digest]
    )
    if (updated.length !== 1) {
      throw new OfControlError(
        409,
        `asset manifest is no longer registered: ${pin.digest}`,
        'OF_ASSET_PUBLICATION_PIN_MISSING'
      )
    }
    for (const objectDigest of assetObjectDigests(updated[0]!.objects, pin.digest)) {
      objectPins.set(`${pin.teamId}\0${objectDigest}`, {
        teamId: pin.teamId,
        digest: objectDigest,
      })
    }
  }
  for (const pin of [...objectPins.values()].sort((left, right) =>
    `${left.teamId}\0${left.digest}` < `${right.teamId}\0${right.digest}` ? -1 : 1
  )) {
    const updated = await rows(
      `update plane_asset_objects
          set last_referenced_at=now()
        where team_id=$1 and digest=$2
        returning digest`,
      [pin.teamId, pin.digest]
    )
    if (updated.length !== 1) {
      throw new OfControlError(
        409,
        `asset object is no longer registered: ${pin.digest}`,
        'OF_ASSET_PUBLICATION_PIN_MISSING'
      )
    }
  }
  const [r] = await rows(
    `insert into plane_publications
      (cell_id, revision, envelope, payload_digest, envelope_digest, cause, worker_id, version_id,
       published_by_id, published_by_source, issued_at, expires_at, scoped_worker_env, assets_indexed)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true,true)
     returning *`,
    [
      cellId,
      input.revision,
      JSON.stringify(input.envelope),
      input.payloadDigest,
      input.envelopeDigest,
      input.cause,
      input.workerId ?? null,
      input.versionId ?? null,
      input.publishedById,
      input.publishedBySource ?? 'USER',
      input.issuedAt,
      input.expiresAt,
    ]
  )
  const pub = mapPublication(r!)
  // Record the asset references in the same transaction as the publication.
  // Asset retention reads these rows instead of expanding every stored
  // envelope; they cascade away with the publication.
  if (manifestPins.length > 0) {
    await rows(
      `insert into plane_publication_assets (publication_id, team_id, digest)
       select $1, ref.team_id, ref.digest
         from unnest($2::text[], $3::text[]) as ref(team_id, digest)
       on conflict do nothing`,
      [pub.id, manifestPins.map((pin) => pin.teamId), manifestPins.map((pin) => pin.digest)]
    )
  }
  await appendPlaneEvent(client, {
    kind: 'publication.created',
    resourceKind: 'publication',
    resourceId: `${pub.cellId}:${pub.revision}`,
    payload: {
      cellId: pub.cellId,
      revision: pub.revision,
      publicationId: pub.id,
      cause: input.cause,
      workerId: input.workerId ?? null,
      versionId: input.versionId ?? null,
    },
  })
  return {
    id: pub.id,
    cellId: pub.cellId,
    revision: pub.revision,
    payloadDigest: pub.payloadDigest,
    envelopeDigest: pub.envelopeDigest,
  }
}
