/**
 * Release-train skew between a cell node and the control plane.
 *
 * Cells may trail the plane by at most one minor release and may never run
 * ahead of it: wire contracts only move forward with the release train, so a
 * newer cell can reject an older plane's desired state and a cell two minors
 * behind can reject fields the plane already treats as normal. Such a cell
 * keeps serving its existing workloads but receives no new placements until
 * the operator upgrades it (or the plane) back inside the window.
 */
import {
  OF_CELL_TRAIN_VERSION_PATTERN,
  OPENFLARE_VERSION,
  OfControlError,
  type OfCellCapabilities,
} from 'openflare-control'

export interface ParsedTrainVersion {
  readonly tag: string
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly rc: number | null
}

const RELEASE_TAG_RE = OF_CELL_TRAIN_VERSION_PATTERN

export function parseTrainVersion(value: unknown): ParsedTrainVersion | null {
  if (typeof value !== 'string' || value.length > 64) return null
  const match = RELEASE_TAG_RE.exec(value)
  if (!match) return null
  return {
    tag: value,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    rc: match[4] === undefined ? null : Number(match[4]),
  }
}

export function compareTrainVersions(a: ParsedTrainVersion, b: ParsedTrainVersion): number {
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  if (a.rc === null && b.rc === null) return 0
  if (a.rc === null) return 1
  if (b.rc === null) return -1
  if (a.rc !== b.rc) return a.rc < b.rc ? -1 : 1
  return 0
}

/** The control plane's own release tag. The release image carries it in
 * `OPENFLARE_VERSION`; local/test builds fall back to the pinned package
 * version so skew evaluation stays deterministic. */
export function planeReleaseVersion(env: NodeJS.ProcessEnv = process.env): string {
  for (const raw of [env.OPENFLARE_PLATFORM_VERSION, env.OPENFLARE_VERSION]) {
    const value = raw?.trim()
    if (!value) continue
    const withV = value.startsWith('v') ? value : `v${value}`
    if (parseTrainVersion(withV)) return withV
  }
  return `v${OPENFLARE_VERSION}`
}

export interface CellVersionGate {
  readonly trainVersion: string | null
  readonly allowed: boolean
  readonly reason: string | null
}

/** Evaluate the version-skew placement gate from persisted capabilities. A
 * cell that has not reported a train version yet keeps the pre-feature
 * behavior (allowed) until its first report arrives. */
export function evaluateCellVersionGate(
  capabilities:
    Pick<OfCellCapabilities, 'trainVersion' | 'trainVersionVerified'> | null | undefined,
  planeVersion: string = planeReleaseVersion()
): CellVersionGate {
  const cellVersion =
    typeof capabilities?.trainVersion === 'string' && parseTrainVersion(capabilities.trainVersion)
  if (capabilities?.trainVersionVerified === false) {
    return {
      trainVersion: cellVersion ? cellVersion.tag : null,
      allowed: false,
      reason: 'The node updater has not verified a consistent running release',
    }
  }
  if (!cellVersion) return { trainVersion: null, allowed: true, reason: null }
  const plane = parseTrainVersion(planeVersion)
  if (!plane) {
    return {
      trainVersion: cellVersion.tag,
      allowed: false,
      reason: `plane release version ${planeVersion} is unreadable; refusing new placements until the skew can be verified`,
    }
  }
  const cmp = compareTrainVersions(cellVersion, plane)
  if (cmp > 0) {
    return {
      trainVersion: cellVersion.tag,
      allowed: false,
      reason: `cell train version ${cellVersion.tag} is ahead of the plane's ${plane.tag}; upgrade the plane before placing new workloads on this cell`,
    }
  }
  if (cmp < 0 && (cellVersion.major !== plane.major || plane.minor - cellVersion.minor > 1)) {
    return {
      trainVersion: cellVersion.tag,
      allowed: false,
      reason: `cell train version ${cellVersion.tag} is more than one minor version behind the plane's ${plane.tag}; upgrade this cell before placing new workloads on it`,
    }
  }
  return { trainVersion: cellVersion.tag, allowed: true, reason: null }
}

export interface Queryable {
  query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>
}

/** Refuse a new placement with 409 `OF_CELL_VERSION_SKEW` when the cell is
 * outside the one-minor version-skew window. */
export async function assertCellVersionAllowsPlacement(
  db: Queryable,
  cellId: string,
  planeVersion: string = planeReleaseVersion()
): Promise<void> {
  const gate = await cellVersionGateFor(db, cellId, planeVersion)
  if (!gate.allowed) {
    throw new OfControlError(
      409,
      gate.reason ?? 'Cell is outside the version-skew window',
      'OF_CELL_VERSION_SKEW'
    )
  }
}

/** Query the cell's persisted capabilities and evaluate the placement gate. */
export async function cellVersionGateFor(
  db: Queryable,
  cellId: string,
  planeVersion: string = planeReleaseVersion()
): Promise<CellVersionGate> {
  const result = await db.query('select capabilities from plane_cells where cell_id=$1', [cellId])
  const row = result.rows[0] as { capabilities?: OfCellCapabilities | null } | undefined
  return evaluateCellVersionGate(row?.capabilities ?? null, planeVersion)
}
