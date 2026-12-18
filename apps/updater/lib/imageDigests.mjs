// Exact repository-digest evidence for images pulled by the updater. Compose
// continues to select first-party images by immutable release tag; the
// release-published digest record is the admission check that proves what that
// tag resolved to before rollout. Records retain every valid RepoDigest alias
// Docker reports rather than silently discarding ambiguity evidence.

import { randomUUID } from 'node:crypto'
import { chmod, chown, lstat, open, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

function assertReferencePart(value, what) {
  if (typeof value !== 'string' || value.length === 0 || /\s/.test(value)) {
    throw new Error(`${what} must be a non-empty single-token image reference`)
  }
}

/** Gate for a reference about to become a `docker pull` argv entry: it must
 *  start with an alphanumeric (never `-`, which docker would read as an
 *  option) and contain only reference characters. */
export function assertPullableImageReference(reference) {
  if (typeof reference !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._\-/:@]*$/.test(reference)) {
    throw new Error(`refusing to pull a malformed image reference: ${JSON.stringify(reference)}`)
  }
  return reference
}

/** Strip tag/digest syntax and return the repository portion of an image
 *  reference. The first slash-containing component is not mistaken for a tag
 *  separator, so registry ports such as localhost:5555 remain intact. */
export function imageReferenceRepository(reference) {
  assertReferencePart(reference, 'image reference')
  let name = reference
  const digestAt = name.lastIndexOf('@')
  if (digestAt !== -1) name = name.slice(0, digestAt)
  const slashAt = name.lastIndexOf('/')
  const tagAt = name.lastIndexOf(':')
  if (tagAt > slashAt) name = name.slice(0, tagAt)
  if (!name) throw new Error(`image reference has no repository: ${reference}`)
  return name
}

function repositoryCandidates(repository) {
  const parts = repository.split('/')
  const first = parts[0] ?? ''
  const explicitRegistry = first.includes('.') || first.includes(':') || first === 'localhost'
  if (explicitRegistry) return [repository]
  if (parts.length === 1) {
    return [repository, `docker.io/library/${repository}`, `index.docker.io/library/${repository}`]
  }
  return [repository, `docker.io/${repository}`, `index.docker.io/${repository}`]
}

function validRepositoryDigests(repoDigests) {
  if (!Array.isArray(repoDigests)) return []
  return repoDigests.filter(
    (entry) =>
      typeof entry === 'string' && /^[^\s/@]+(?:\/[^\s/@]+)*@sha256:[0-9a-f]{64}$/.test(entry)
  )
}

/** Pick the repo digest belonging to an image reference. Docker normalizes
 *  short Docker Hub names differently across engine versions, so a single
 *  otherwise-unambiguous RepoDigest is accepted; multiple mismatched digests
 *  are ambiguous evidence and fail closed. */
export function selectRepositoryDigest(image, repoDigests) {
  const valid = validRepositoryDigests(repoDigests)
  if (valid.length === 0) {
    throw new Error(`no repository digest recorded for image: ${image}`)
  }
  const candidates = new Set(repositoryCandidates(imageReferenceRepository(image)))
  const matches = valid.filter((entry) => candidates.has(entry.slice(0, entry.indexOf('@'))))
  if (matches.length > 0) {
    const digestParts = new Set(matches.map((entry) => entry.slice(entry.indexOf('@') + 1)))
    if (digestParts.size !== 1) {
      throw new Error(`ambiguous repository digests recorded for image: ${image}`)
    }
    return matches[0]
  }
  if (valid.length === 1) return valid[0]
  throw new Error(`no repository digest matches image: ${image}`)
}

export function digestFromRepositoryDigest(repositoryDigest) {
  const at = repositoryDigest.lastIndexOf('@')
  if (at <= 0 || at === repositoryDigest.length - 1) {
    throw new Error(`invalid repository digest: ${repositoryDigest}`)
  }
  return repositoryDigest.slice(at + 1)
}

function parseRepoDigests(stdout, image) {
  const text = stdout.trim()
  if (!text) return []
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`docker returned unreadable repository-digest JSON for image: ${image}`)
  }
  if (parsed === null) return []
  if (!Array.isArray(parsed)) {
    throw new Error(`docker returned non-array repository digests for image: ${image}`)
  }
  return parsed
}

/** Inspect local images immediately after a pull and return exact evidence.
 *  The full repository digest (`repo@algorithm:hex`) is retained because it is
 *  the artifact identity Docker actually resolved; the digest field is a
 *  convenient machine-readable copy of the digest portion. execOptions (for
 *  example a timeoutMs deadline) are forwarded to every docker invocation. */
export async function inspectImageDigestEvidence(images, execTextImpl, execOptions = {}) {
  const uniqueImages = [...new Set(images)]
  const entries = []
  for (const image of uniqueImages) {
    assertReferencePart(image, 'image reference')
    let stdout
    try {
      const result = await execTextImpl(
        'docker',
        ['image', 'inspect', image, '--format', '{{json .RepoDigests}}'],
        execOptions
      )
      stdout = result.stdout
    } catch (error) {
      throw new Error(
        `unable to inspect image digest evidence for ${image}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      )
    }
    const repoDigests = parseRepoDigests(stdout, image)
    const malformed = repoDigests.filter(
      (entry) =>
        typeof entry !== 'string' || !/^[^\s/@]+(?:\/[^\s/@]+)*@sha256:[0-9a-f]{64}$/.test(entry)
    )
    if (malformed.length) {
      throw new Error(`docker recorded malformed repository digest evidence for image: ${image}`)
    }
    const repositoryDigest = selectRepositoryDigest(image, repoDigests)
    const repositoryDigests = [...new Set(validRepositoryDigests(repoDigests))]
    entries.push({
      image,
      repositoryDigest,
      repositoryDigests,
      digest: digestFromRepositoryDigest(repositoryDigest),
    })
  }
  return entries
}

/** Inspect the local image's platform identity after a pull: the
 *  OS/architecture pair Docker selected and Docker's image ID. The image ID
 *  is store-dependent — the config digest on the classic overlay2 store, the
 *  pulled manifest or manifest-list digest on the containerd image store — so
 *  it is recorded as-is and matched against the signed platform record by
 *  `verifyReleaseImageDigestEntries`. Every entry is validated here so a
 *  malformed or missing inspection fails before the rollout mutates services. */
export async function inspectImagePlatformEvidence(images, execTextImpl, execOptions = {}) {
  const uniqueImages = [...new Set(images)]
  const entries = []
  for (const image of uniqueImages) {
    assertReferencePart(image, 'image reference')
    let stdout
    try {
      const result = await execTextImpl(
        'docker',
        ['image', 'inspect', image, '--format', '{{.Os}}/{{.Architecture}} {{.Id}}'],
        execOptions
      )
      stdout = result.stdout
    } catch (error) {
      throw new Error(
        `unable to inspect image platform evidence for ${image}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      )
    }
    const line = String(stdout ?? '').trim()
    const match = /^(linux\/(?:amd64|arm64)) (sha256:[0-9a-f]{64})$/.exec(line)
    if (!match) {
      throw new Error(
        `docker recorded malformed platform evidence for image ${image}: ${line || '(empty)'}`
      )
    }
    entries.push({
      image,
      platform: match[1],
      imageId: match[2],
    })
  }
  return entries
}

export function formatImageDigestRecord(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('image digest record must contain at least one entry')
  }
  const lines = []
  for (const entry of entries) {
    assertReferencePart(entry?.image, 'image reference')
    const repositoryDigests = entry.repositoryDigests ?? [entry.repositoryDigest]
    if (!Array.isArray(repositoryDigests) || repositoryDigests.length === 0) {
      throw new Error(`image digest entry has no repository digests: ${entry.image}`)
    }
    for (const repositoryDigest of [...new Set(repositoryDigests)]) {
      assertReferencePart(repositoryDigest, 'repository digest')
      lines.push(`${entry.image} ${repositoryDigest}`)
    }
  }
  return `${lines.join('\n')}\n`
}

async function fsyncDirectory(path) {
  let handle
  try {
    handle = await open(path, 'r')
    await handle.sync()
  } catch {
    // Some virtualized Docker filesystems do not support directory fsync.
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** Atomically write a non-secret digest record. Existing modes/ownership are
 *  preserved when replacing the canonical record; new files default to 0644,
 *  matching the installer-established config-root contract. */
export async function writeImageDigestRecordAtomic(filePath, entries) {
  const text = formatImageDigestRecord(entries)
  const prior = await lstat(filePath).catch((error) => {
    if (error?.code === 'ENOENT') return null
    throw error
  })
  if (prior) {
    if (prior.isSymbolicLink()) {
      throw new Error(`refusing to replace symlink image digest record: ${filePath}`)
    }
    if (!prior.isFile()) {
      throw new Error(`image digest record path is not a regular file: ${filePath}`)
    }
  }

  const mode = prior ? prior.mode & 0o777 || 0o644 : 0o644
  const tmp = `${filePath}.updater-${process.pid}-${randomUUID()}.tmp`
  let handle
  try {
    handle = await open(tmp, 'wx', 0o600)
    await handle.writeFile(text, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    if (prior) {
      try {
        await chown(tmp, prior.uid, prior.gid)
      } catch {
        if (typeof process.getuid === 'function' && process.getuid() !== 0) {
          try {
            await chown(tmp, -1, prior.gid)
          } catch {
            // Docker Desktop filesystems do not always expose chown semantics.
          }
        }
      }
    }
    await chmod(tmp, mode)
    await rename(tmp, filePath)
    await fsyncDirectory(dirname(filePath))
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  } finally {
    await handle?.close().catch(() => {})
  }
}
