/** Per-cell cache of GET .../of/render-inputs snapshots, keyed by the
 * database invalidation watermark in `plane_render_inputs_dirty`. */
import type { Pool } from 'pg'
import { collectRenderInputs } from './renderInputs.js'
import type { SecretsCipher } from './secretsCipher.js'

export interface CachedRenderInputs {
  /** `plane_render_inputs_dirty.version` read before `body` was rendered;
   * null when the cell has no watermark row yet. */
  watermark: string | null
  body: string
  etag: string
}

export type RenderInputsCache = Map<string, CachedRenderInputs>

export function createRenderInputsCache(): RenderInputsCache {
  return new Map()
}

export function renderInputsEtag(fingerprint: string): string {
  return `"of-render-${fingerprint}"`
}

async function readWatermark(pool: Pool, cellId: string): Promise<string | null> {
  const { rows } = await pool.query<{ version: string }>(
    'select version from plane_render_inputs_dirty where cell_id=$1',
    [cellId]
  )
  return rows[0]?.version ?? null
}

/**
 * Return the cached snapshot while the cell's watermark is unchanged,
 * otherwise rerender it. Reading the watermark before the query set is safe
 * under concurrent writes: a mutation that commits after the read advances
 * the watermark, so the next pull rerenders instead of trusting this entry,
 * and a mutation that commits mid-render leaves the entry tagged with the
 * older watermark for the same reason.
 */
export async function loadRenderInputs(
  cache: RenderInputsCache,
  pool: Pool,
  cellId: string,
  secrets: SecretsCipher
): Promise<CachedRenderInputs> {
  const watermark = await readWatermark(pool, cellId)
  const cached = cache.get(cellId)
  if (cached && cached.watermark === watermark) return cached
  const inputs = await collectRenderInputs(pool, cellId, secrets)
  const snapshot: CachedRenderInputs = {
    watermark,
    body: JSON.stringify(inputs),
    etag: renderInputsEtag(inputs.fingerprint),
  }
  cache.set(cellId, snapshot)
  return snapshot
}
