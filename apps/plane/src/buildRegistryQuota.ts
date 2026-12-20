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
import type { Dirent } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isBuildRegistryTeamId } from './buildRegistryCredentials.js'

/** Platform-default per-team image storage quota (§13.1). 0 disables the registry-side check. */
export const DEFAULT_BUILD_REGISTRY_TEAM_QUOTA_BYTES = 10 * 1024 * 1024 * 1024

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/
/** Hard bound on the storage walk so a pathological tree cannot stall pushes. */
const MAX_WALK_ENTRIES = 200_000
const WALK_CONCURRENCY = 16
const USAGE_CACHE_TTL_MS = 1_000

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
 * One bounded pass over a team's repositories: the digests its link files
 * reference, plus the bytes of in-progress uploads
 * (`<repo>/_uploads/<uuid>/data`) that are not linked to anything yet.
 */
async function walkTeamStorage(
  storageDir: string,
  teamId: string
): Promise<{ digests: Set<string>; uploadBytes: number }> {
  const digests = new Set<string>()
  let uploadBytes = 0
  if (!isBuildRegistryTeamId(teamId)) return { digests, uploadBytes }
  const teamRoot = join(repositoriesRoot(storageDir), teamId)
  let budget = MAX_WALK_ENTRIES
  const queue: Array<() => Promise<void>> = []
  let active = 0
  let finished = false
  let resolveFinished!: () => void
  const completion = new Promise<void>((resolve) => {
    resolveFinished = resolve
  })

  const pump = (): void => {
    while (!finished && active < WALK_CONCURRENCY && queue.length > 0) {
      const task = queue.pop() as () => Promise<void>
      active += 1
      void task()
        .catch(() => undefined)
        .finally(() => {
          active -= 1
          pump()
        })
    }
    if (!finished && active === 0 && queue.length === 0) {
      finished = true
      resolveFinished()
    }
  }

  const enqueue = (task: () => Promise<void>): void => {
    if (finished) return
    queue.push(task)
    pump()
  }

  const scanDirectory = async (dir: string): Promise<void> => {
    if (budget <= 0) return
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      // ignore: a directory removed mid-GC only narrows this usage pass
      return
    }
    for (const entry of entries) {
      if (budget <= 0) break
      budget -= 1
      const path = join(dir, entry.name)
      if (entry.name === 'link') {
        try {
          const content = (await readFile(path, 'utf8')).trim()
          if (DIGEST_PATTERN.test(content)) digests.add(content)
        } catch {
          // ignore: a vanished link mid-GC only narrows this usage pass
        }
        continue
      }
      if (entry.name === 'data' && basename(dirname(dir)) === '_uploads') {
        try {
          uploadBytes += (await stat(path)).size
        } catch {
          // ignore: an upload committed or purged mid-walk only narrows this usage pass
        }
        continue
      }
      if (!entry.isFile()) enqueue(() => scanDirectory(path))
    }
  }

  enqueue(() => scanDirectory(teamRoot))
  await completion
  return { digests, uploadBytes }
}

/**
 * Collect the blob digests linked from one team's repositories. A link file
 * lives at `<repo>/_layers/sha256/<digest>/link` (or the `_manifests`
 * equivalent) and contains `sha256:<digest>`. Any other layout is ignored.
 */
export async function teamLinkedDigests(storageDir: string, teamId: string): Promise<Set<string>> {
  return (await walkTeamStorage(storageDir, teamId)).digests
}

async function blobSizeBytes(storageDir: string, digest: string): Promise<number> {
  const hex = digest.slice('sha256:'.length)
  try {
    // Real layout: blobs/sha256/<first two hex>/<bare hex>/data — the blob
    // directory is the bare hex digest, not the `sha256:`-prefixed form.
    return (await stat(join(blobsRoot(storageDir), hex.slice(0, 2), hex, 'data'))).size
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

async function blobSizesBytes(storageDir: string, digests: readonly string[]): Promise<number[]> {
  const sizes = new Array<number>(digests.length)
  let next = 0
  const workers = Array.from({ length: Math.min(WALK_CONCURRENCY, digests.length) }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= digests.length) return
      sizes[index] = await blobSizeBytes(storageDir, digests[index] as string)
    }
  })
  await Promise.all(workers)
  return sizes
}

async function scanTeamStorageUsage(storageDir: string, teamId: string): Promise<TeamStorageUsage> {
  const { digests, uploadBytes } = await walkTeamStorage(storageDir, teamId)
  let bytes = 0
  for (const size of await blobSizesBytes(storageDir, [...digests])) bytes += size
  return { bytes, digests, uploadBytes }
}

interface UsageCacheEntry {
  promise: Promise<TeamStorageUsage>
  expiresAt: number
  timeout: NodeJS.Timeout | null
}

const usageCache = new Map<string, UsageCacheEntry>()

function usageCacheKey(storageDir: string, teamId: string): string {
  return `${storageDir}\0${teamId}`
}

function deleteUsageCacheEntry(key: string): void {
  const entry = usageCache.get(key)
  if (entry?.timeout) clearTimeout(entry.timeout)
  usageCache.delete(key)
}

export function invalidateTeamStorageUsageCache(storageDir: string, teamId: string): void {
  deleteUsageCacheEntry(usageCacheKey(storageDir, teamId))
}

/** Current bytes the team references through repository links. */
export async function teamStorageUsage(
  storageDir: string,
  teamId: string
): Promise<TeamStorageUsage> {
  const key = usageCacheKey(storageDir, teamId)
  const cached = usageCache.get(key)
  if (cached) {
    if (cached.expiresAt > Date.now()) return cached.promise
    deleteUsageCacheEntry(key)
  }
  const promise = scanTeamStorageUsage(storageDir, teamId)
  const entry: UsageCacheEntry = {
    promise,
    expiresAt: Number.POSITIVE_INFINITY,
    timeout: null,
  }
  usageCache.set(key, entry)
  void promise.then(
    () => {
      if (usageCache.get(key) !== entry) return
      entry.expiresAt = Date.now() + USAGE_CACHE_TTL_MS
      entry.timeout = setTimeout(() => {
        if (usageCache.get(key) === entry) usageCache.delete(key)
      }, USAGE_CACHE_TTL_MS)
      entry.timeout.unref()
    },
    () => {
      if (usageCache.get(key) === entry) deleteUsageCacheEntry(key)
    }
  )
  return promise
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
export async function teamUploadAllowance(input: {
  storageDir: string
  teamId: string
  quotaBytes: number
}): Promise<TeamUploadAllowance> {
  if (input.quotaBytes <= 0) {
    return {
      allowed: true,
      remainingBytes: Number.POSITIVE_INFINITY,
      usageBytes: 0,
      quotaBytes: input.quotaBytes,
    }
  }
  const usage = await teamStorageUsage(input.storageDir, input.teamId)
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
export async function checkTeamStorageQuota(input: {
  storageDir: string
  teamId: string
  quotaBytes: number
  declared: readonly DeclaredBlob[]
}): Promise<TeamQuotaDecision> {
  const usage = await teamStorageUsage(input.storageDir, input.teamId)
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
