/**
 * Registry-side per-team storage quota (docs/image-build-pipeline.md §7.5,
 * §13.3).
 *
 * The upstream Distribution registry stores content-addressed blobs under
 * `<storage>/docker/registry/v2/blobs/sha256/<prefix>/<bare hex>/data` and
 * links them from each repository's `_layers` / `_manifests` revision
 * directories. The auth shim mounts that tree read-only and, at the moment a
 * manifest PUT would commit new layers, charges only the digests the team
 * does not already reference:
 *
 *   current team bytes + bytes of declared digests not already linked
 *     to the team <= quota
 *
 * Digests already linked to the team (a re-push of the same layers) are
 * free. The check is best-effort against concurrent pushes — two racing
 * manifest PUTs can both pass — which is why the plane re-checks the quota
 * before activation (team image storage quota). A single push can never
 * exceed the quota through this path. Blob uploads, which Distribution links
 * into the repository as soon as they complete, are bounded separately by
 * `teamUploadAllowance` before they reach storage. Unreferenced blobs from failed
 * pushes are reclaimed by the registry's own GC, not by this accounting,
 * which only counts blobs a manifest actually references.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { isBuildRegistryTeamId } from './buildRegistryCredentials.js'

/** Platform-default per-team image storage quota (§13.1). 0 disables the registry-side check. */
export const DEFAULT_BUILD_REGISTRY_TEAM_QUOTA_BYTES = 10 * 1024 * 1024 * 1024

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/
/** Hard bound on the storage walk so a pathological tree cannot stall pushes. */
const MAX_WALK_ENTRIES = 200_000

export interface DeclaredBlob {
  digest: string
  size: number
}

function declaredEntry(value: unknown, into: Map<string, number>): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const entry = value as { digest?: unknown; size?: unknown }
  if (typeof entry.digest !== 'string' || !DIGEST_PATTERN.test(entry.digest)) return
  if (typeof entry.size !== 'number' || !Number.isSafeInteger(entry.size) || entry.size < 0) {
    return
  }
  const known = into.get(entry.digest)
  if (known === undefined || entry.size > known) into.set(entry.digest, entry.size)
}

/**
 * Extract the digests a manifest declares (config + layers + child
 * manifests of an index) with their sizes. Malformed entries are ignored:
 * the upstream registry remains the authority on manifest validity, this
 * pass only feeds the quota pre-check.
 */
export function declaredBlobsFromManifest(body: Buffer | string): DeclaredBlob[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8')) as unknown
  } catch {
    // ignore: an unparseable manifest declares no blobs; the upstream registry rejects it
    return []
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  const manifest = parsed as Record<string, unknown>
  const into = new Map<string, number>()
  declaredEntry(manifest.config, into)
  if (Array.isArray(manifest.layers)) {
    for (const layer of manifest.layers) declaredEntry(layer, into)
  }
  if (Array.isArray(manifest.manifests)) {
    for (const child of manifest.manifests) declaredEntry(child, into)
  }
  return [...into.entries()].map(([digest, size]) => ({ digest, size }))
}

function repositoriesRoot(storageDir: string): string {
  return join(storageDir, 'docker', 'registry', 'v2', 'repositories')
}

function blobsRoot(storageDir: string): string {
  return join(storageDir, 'docker', 'registry', 'v2', 'blobs', 'sha256')
}

/**
 * Collect the blob digests linked from one team's repositories. A link file
 * lives at `<repo>/_layers/sha256/<digest>/link` (or the `_manifests`
 * equivalent) and contains `sha256:<digest>`. Any other layout is ignored.
 */
export function teamLinkedDigests(storageDir: string, teamId: string): Set<string> {
  return walkTeamStorage(storageDir, teamId).digests
}

/**
 * One bounded pass over a team's repositories: the digests its link files
 * reference, plus the bytes of in-progress uploads
 * (`<repo>/_uploads/<uuid>/data`) that are not linked to anything yet.
 */
function walkTeamStorage(
  storageDir: string,
  teamId: string
): { digests: Set<string>; uploadBytes: number } {
  const digests = new Set<string>()
  let uploadBytes = 0
  if (!isBuildRegistryTeamId(teamId)) return { digests, uploadBytes }
  const teamRoot = join(repositoriesRoot(storageDir), teamId)
  let budget = MAX_WALK_ENTRIES
  const walk = (dir: string): void => {
    if (budget <= 0) return
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      // ignore: a directory removed mid-GC only narrows this usage pass
      return
    }
    for (const entry of entries) {
      if (budget <= 0) return
      budget -= 1
      const path = join(dir, entry)
      if (entry === 'link') {
        try {
          const content = readFileSync(path, 'utf8').trim()
          if (DIGEST_PATTERN.test(content)) digests.add(content)
        } catch {
          // ignore: a vanished link mid-GC only narrows this usage pass
        }
        continue
      }
      if (entry === 'data' && basename(dirname(dir)) === '_uploads') {
        try {
          uploadBytes += statSync(path).size
        } catch {
          // ignore: an upload committed or purged mid-walk only narrows this usage pass
        }
        continue
      }
      walk(path)
    }
  }
  walk(teamRoot)
  return { digests, uploadBytes }
}

function blobSizeBytes(storageDir: string, digest: string): number {
  const hex = digest.slice('sha256:'.length)
  try {
    // Real layout: blobs/sha256/<first two hex>/<bare hex>/data — the blob
    // directory is the bare hex digest, not the `sha256:`-prefixed form.
    return statSync(join(blobsRoot(storageDir), hex.slice(0, 2), hex, 'data')).size
  } catch {
    // ignore: a blob missing from storage contributes no bytes
    return 0
  }
}

export interface TeamStorageUsage {
  /** Bytes of blobs the team references through repository links. */
  bytes: number
  digests: Set<string>
  /** Bytes already written to the team's in-progress (uncommitted) uploads. */
  uploadBytes: number
}

/** Current bytes the team references through repository links. */
export function teamStorageUsage(storageDir: string, teamId: string): TeamStorageUsage {
  const { digests, uploadBytes } = walkTeamStorage(storageDir, teamId)
  let bytes = 0
  for (const digest of digests) bytes += blobSizeBytes(storageDir, digest)
  return { bytes, digests, uploadBytes }
}

export interface TeamUploadAllowance {
  allowed: boolean
  /** Bytes one more upload request may still stream; Infinity when the check is disabled. */
  remainingBytes: number
  /** Linked bytes plus in-progress upload bytes. */
  usageBytes: number
  quotaBytes: number
}

/**
 * Bound blob uploads before they reach storage. Distribution links a blob
 * into the repository as soon as its upload completes, so without this a
 * push credential could fill the shared registry volume with layers that no
 * manifest ever commits. Like the manifest check this is best-effort
 * against concurrent uploads; it bounds a single request to the team's
 * remaining quota.
 */
export function teamUploadAllowance(input: {
  storageDir: string
  teamId: string
  quotaBytes: number
}): TeamUploadAllowance {
  if (input.quotaBytes <= 0) {
    return {
      allowed: true,
      remainingBytes: Number.POSITIVE_INFINITY,
      usageBytes: 0,
      quotaBytes: input.quotaBytes,
    }
  }
  const usage = teamStorageUsage(input.storageDir, input.teamId)
  const usageBytes = usage.bytes + usage.uploadBytes
  const remainingBytes = Math.max(0, input.quotaBytes - usageBytes)
  // A team exactly at its quota may still finish an upload whose bytes are
  // already stored (the final zero-length PUT); any new body byte is refused.
  return {
    allowed: usageBytes <= input.quotaBytes,
    remainingBytes,
    usageBytes,
    quotaBytes: input.quotaBytes,
  }
}

export interface TeamQuotaDecision {
  allowed: boolean
  /** Bytes the team already references before this push. */
  usageBytes: number
  /** Bytes this manifest would add (digests not already linked to the team). */
  newBytes: number
  quotaBytes: number
}

/**
 * Decide whether a manifest push fits the team's storage quota. A quota of
 * 0 disables the registry-side check (the plane-side quota still applies);
 * operators should treat that as an explicit opt-out, not a default.
 */
export function checkTeamStorageQuota(input: {
  storageDir: string
  teamId: string
  quotaBytes: number
  declared: readonly DeclaredBlob[]
}): TeamQuotaDecision {
  const usage = teamStorageUsage(input.storageDir, input.teamId)
  let newBytes = 0
  for (const blob of input.declared) {
    if (!usage.digests.has(blob.digest)) newBytes += blob.size
  }
  const allowed = input.quotaBytes <= 0 || usage.bytes + newBytes <= input.quotaBytes
  return {
    allowed,
    usageBytes: usage.bytes,
    newBytes,
    quotaBytes: input.quotaBytes,
  }
}
