// Prune old local release-train images after a successful upgrade.
//
// A deployment keeps the image tags it is running and the tags of the release
// it just came from so an offline rollback still works. Every older
// release-tagged first-party image is dead weight on the root disk. This
// module only ever removes exact `registry/openflare-*:vX.Y.Z[-rc.N]`
// references that are older than the previous release, never untagged images,
// tenant images or third-party images, and it never forces removal: an image
// referenced by a container is skipped.

import { readEnvValue } from './envFile.mjs'
import { compareReleaseVersions, parseReleaseVersion } from './semver.mjs'

export const DEFAULT_RELEASE_REGISTRY = 'ghcr.io/becoolme'
const REGISTRY_PREFIX_PATTERN =
  /^[a-z0-9](?:[a-z0-9.-]{0,252}[a-z0-9])?(?::[0-9]{1,5})?(?:\/[a-z0-9]+(?:[._-]*[a-z0-9]+)*)+$/
const RELEASE_IMAGE_NAME_PATTERN = /^openflare-[a-z0-9]+(?:-[a-z0-9]+)*$/

export function releaseRegistryPrefix(envText) {
  const configured = (readEnvValue(envText ?? '', 'OPENFLARE_REGISTRY') ?? '').trim()
  const registry = configured || DEFAULT_RELEASE_REGISTRY
  if (!REGISTRY_PREFIX_PATTERN.test(registry)) {
    throw new Error(`OPENFLARE_REGISTRY is not a valid release image registry prefix: ${registry}`)
  }
  return registry
}

export function formatByteCount(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[unit]}`
}

/** Parse `docker image ls --no-trunc --format '{{.Repository}}|{{.Tag}}|{{.ID}}'`. */
export function parseDockerImageList(stdout) {
  const entries = []
  for (const rawLine of String(stdout ?? '').split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split('|')
    if (parts.length !== 3) {
      throw new Error(`docker returned a malformed image list line: ${line}`)
    }
    const [repository, tag, id] = parts
    if (!repository || !tag || !id) {
      throw new Error(`docker returned an incomplete image list line: ${line}`)
    }
    entries.push({ repository, tag, id })
  }
  return entries
}

/** Select local release-tagged first-party image references older than the
 *  previous release, excluding the current and previous release tags. */
export function selectPrunableReleaseImages(
  entries,
  { registry, currentVersion, previousVersion }
) {
  if (!parseReleaseVersion(currentVersion) || !parseReleaseVersion(previousVersion)) {
    return []
  }
  const prefix = `${registry}/`
  const candidates = []
  for (const entry of entries ?? []) {
    if (typeof entry?.repository !== 'string' || typeof entry?.tag !== 'string') continue
    if (!entry.repository.startsWith(prefix)) continue
    const name = entry.repository.slice(prefix.length)
    if (!RELEASE_IMAGE_NAME_PATTERN.test(name)) continue
    if (!parseReleaseVersion(entry.tag)) continue
    if (entry.tag === currentVersion || entry.tag === previousVersion) continue
    if (compareReleaseVersions(entry.tag, previousVersion) >= 0) continue
    candidates.push({
      image: `${entry.repository}:${entry.tag}`,
      repository: entry.repository,
      tag: entry.tag,
      id: entry.id,
    })
  }
  return candidates.sort((left, right) => left.image.localeCompare(right.image))
}

/** Parse `docker inspect --format 'image={{.Image}}' ...containerIds`. */
export function parseContainerImageIds(stdout) {
  const ids = new Set()
  for (const rawLine of String(stdout ?? '').split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    if (!line.startsWith('image=')) {
      throw new Error(`docker returned malformed container image evidence: ${line}`)
    }
    const id = line.slice('image='.length).trim()
    if (!id) throw new Error('docker returned an empty container image id')
    ids.add(id)
  }
  return ids
}

/** Parse `docker image inspect <id> --format '{{.Id}}|{{.Size}}'`. */
export function parseImageInspectSize(stdout) {
  const line = String(stdout ?? '').trim()
  const match = /^(\S+)\|([0-9]+)$/.exec(line)
  if (!match) throw new Error(`docker returned malformed image size evidence: ${line || '(empty)'}`)
  return { id: match[1], size: Number(match[2]) }
}

export const RELEASE_IMAGE_QUERY_TIMEOUT_MS = 30_000
export const RELEASE_IMAGE_REMOVE_TIMEOUT_MS = 300_000

/**
 * Prune local release images older than `previousVersion`, keeping
 * `currentVersion` and `previousVersion`. Every Docker call is bounded and
 * removal is never forced. Throws before deleting anything when the image
 * inventory or container references cannot be read, so a partial or unknown
 * view never turns into an unsafe deletion.
 */
export async function pruneReleaseImages({
  envText,
  currentVersion,
  previousVersion,
  execTextImpl,
  redact = (value) => value,
  queryTimeoutMs = RELEASE_IMAGE_QUERY_TIMEOUT_MS,
  removeTimeoutMs = RELEASE_IMAGE_REMOVE_TIMEOUT_MS,
}) {
  const registry = releaseRegistryPrefix(envText)
  const keptTags = [...new Set([currentVersion, previousVersion])]
  if (!parseReleaseVersion(currentVersion) || !parseReleaseVersion(previousVersion)) {
    return {
      ran: false,
      reason: 'release-tag-unavailable',
      registry,
      keptTags,
      removedTags: [],
      skippedTags: [],
      removedImages: [],
      bytesReclaimed: 0,
    }
  }

  const listed = await execTextImpl(
    'docker',
    ['image', 'ls', '--no-trunc', '--format', '{{.Repository}}|{{.Tag}}|{{.ID}}'],
    { timeoutMs: queryTimeoutMs }
  )
  const entries = parseDockerImageList(listed.stdout)
  const candidates = selectPrunableReleaseImages(entries, {
    registry,
    currentVersion,
    previousVersion,
  })
  if (candidates.length === 0) {
    return {
      ran: true,
      registry,
      keptTags,
      removedTags: [],
      skippedTags: [],
      removedImages: [],
      bytesReclaimed: 0,
    }
  }

  const containerList = await execTextImpl('docker', ['ps', '-aq', '--no-trunc'], {
    timeoutMs: queryTimeoutMs,
  })
  const containerIds = String(containerList.stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  let referencedImageIds = new Set()
  if (containerIds.length > 0) {
    const inspected = await execTextImpl(
      'docker',
      ['inspect', '--format', 'image={{.Image}}', ...containerIds],
      { timeoutMs: queryTimeoutMs }
    )
    referencedImageIds = parseContainerImageIds(inspected.stdout)
  }

  const candidateIds = [...new Set(candidates.map((candidate) => candidate.id))]
  const sizes = new Map()
  for (const id of candidateIds) {
    const inspected = await execTextImpl(
      'docker',
      ['image', 'inspect', id, '--format', '{{.Id}}|{{.Size}}'],
      { timeoutMs: queryTimeoutMs }
    )
    const parsed = parseImageInspectSize(inspected.stdout)
    if (parsed.id !== id) {
      throw new Error(`docker returned size evidence for ${parsed.id}, expected ${id}`)
    }
    sizes.set(id, parsed.size)
  }

  const removedTags = []
  const skippedTags = []
  for (const candidate of candidates) {
    if (referencedImageIds.has(candidate.id)) {
      skippedTags.push({ image: candidate.image, reason: 'in-use' })
      continue
    }
    if (!sizes.has(candidate.id)) {
      skippedTags.push({ image: candidate.image, reason: 'size-unavailable' })
      continue
    }
    try {
      await execTextImpl('docker', ['image', 'rm', candidate.image], {
        timeoutMs: removeTimeoutMs,
      })
      removedTags.push(candidate.image)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      skippedTags.push({ image: candidate.image, reason: redact(message) })
    }
  }

  const removedImages = []
  let bytesReclaimed = 0
  const touchedIds = [
    ...new Set(
      candidates
        .filter((candidate) => removedTags.includes(candidate.image))
        .map((candidate) => candidate.id)
    ),
  ]
  for (const id of touchedIds) {
    try {
      await execTextImpl('docker', ['image', 'inspect', id, '--format', '{{.Id}}|{{.Size}}'], {
        timeoutMs: queryTimeoutMs,
      })
      // Another tag still refers to this image, so no bytes are reclaimed.
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/no such (image|object)/i.test(message)) {
        skippedTags.push({ image: id, reason: redact(`reclaim-check-failed: ${message}`) })
        continue
      }
      removedImages.push(id)
      bytesReclaimed += sizes.get(id) ?? 0
    }
  }

  return {
    ran: true,
    registry,
    keptTags,
    removedTags,
    skippedTags,
    removedImages,
    bytesReclaimed,
  }
}

/** Best-effort post-upgrade wrapper: never throws, so a pruning problem cannot
 *  fail or roll back an already converged upgrade. */
export async function pruneReleaseImagesForUpgrade({
  envText,
  currentVersion,
  previousVersion,
  keepImages = false,
  execTextImpl,
  log = async () => {},
  redact = (value) => value,
}) {
  const keptTags = [...new Set([currentVersion, previousVersion])]
  const skipped = (reason, extra = {}) => ({
    ran: false,
    reason,
    registry: null,
    keptTags,
    removedTags: [],
    skippedTags: [],
    removedImages: [],
    bytesReclaimed: 0,
    ...extra,
  })
  const safeLog = async (line) => {
    try {
      await log(line)
    } catch {
      // Pruning logs are best-effort like pruning itself.
    }
  }
  if (keepImages === true) {
    await safeLog('prune: skipped old release image cleanup (--keep-images)')
    return skipped('keep-images')
  }
  try {
    const result = await pruneReleaseImages({
      envText,
      currentVersion,
      previousVersion,
      execTextImpl,
      redact,
    })
    if (!result.ran) {
      await safeLog(`prune: skipped old release image cleanup (${result.reason})`)
    } else if (result.removedTags.length === 0 && result.skippedTags.length === 0) {
      await safeLog(`prune: no release images older than ${previousVersion} to remove`)
    } else {
      if (result.removedTags.length > 0) {
        await safeLog(
          `prune: removed ${result.removedTags.length} release image tag(s) from ${result.removedImages.length} image(s); reclaimed ${result.bytesReclaimed} bytes (${formatByteCount(result.bytesReclaimed)})`
        )
      }
      if (result.skippedTags.length > 0) {
        await safeLog(
          `prune: kept ${result.skippedTags.length} release image tag(s) that could not be removed`
        )
      }
    }
    return {
      ...result,
      summary: `reclaimed ${result.bytesReclaimed} bytes of old release images`,
    }
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : String(error))
    await safeLog(`prune: WARNING — old release image cleanup skipped (${message})`)
    return skipped('error', { error: message })
  }
}
