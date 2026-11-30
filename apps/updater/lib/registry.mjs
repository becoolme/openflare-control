import { compareStableVersions, latestStableVersion, sortStableVersions } from './semver.mjs'

// The release train is updated as one unit. `openflare-updater` is part of
// the published set so a new install can start the in-panel updater. The
// running updater reconciles the core train first, then refreshes itself only
// after the job is safely marked complete.
export const RELEASE_IMAGE_NAMES = Object.freeze([
  'openflare-plane',
  'openflare-console',
  'openflare-host',
  'openflare-provider',
  'openflare-sql',
  'openflare-cell-controller',
  'openflare-updater',
  'openflare-git-runner',
  'openflare-git-builder',
])

export class UpdateCheckError extends Error {
  constructor(code, message, cause = undefined) {
    super(message)
    this.code = code
    this.cause = cause
  }
}

export function ghcrRepository(registry, imageName) {
  const normalized = String(registry ?? '').replace(/\/+$/, '')
  if (!normalized.startsWith('ghcr.io/')) {
    throw new UpdateCheckError(
      'REGISTRY_UNSUPPORTED',
      `in-panel update checks currently support ghcr.io registries, got ${normalized || '<empty>'}`
    )
  }
  const namespace = normalized.slice('ghcr.io/'.length).replace(/^\/+|\/+$/g, '')
  if (!/^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/.test(namespace)) {
    throw new UpdateCheckError('REGISTRY_UNSUPPORTED', `invalid ghcr namespace: ${namespace}`)
  }
  return `${namespace}/${imageName}`
}

async function readJson(response, what) {
  if (!response.ok) {
    throw new UpdateCheckError('REGISTRY_HTTP', `${what}: HTTP ${response.status}`)
  }
  try {
    return await response.json()
  } catch (error) {
    throw new UpdateCheckError('REGISTRY_RESPONSE', `${what}: invalid JSON`, error)
  }
}

export async function listGhcrTags(repository, { fetchImpl = fetch } = {}) {
  const scope = `repository:${repository}:pull`
  const tokenUrl = `https://ghcr.io/token?${new URLSearchParams({ scope }).toString()}`
  const tokenRes = await fetchImpl(tokenUrl, { headers: { accept: 'application/json' } })
  const tokenBody = await readJson(tokenRes, `ghcr token for ${repository}`)
  if (typeof tokenBody.token !== 'string' || tokenBody.token.length === 0) {
    throw new UpdateCheckError('REGISTRY_RESPONSE', `ghcr token for ${repository}: missing token`)
  }
  const tagsRes = await fetchImpl(`https://ghcr.io/v2/${repository}/tags/list`, {
    headers: { accept: 'application/json', authorization: `Bearer ${tokenBody.token}` },
  })
  const tagsBody = await readJson(tagsRes, `ghcr tags for ${repository}`)
  if (!Array.isArray(tagsBody.tags)) {
    throw new UpdateCheckError('REGISTRY_RESPONSE', `ghcr tags for ${repository}: missing tags`)
  }
  return tagsBody.tags.filter((tag) => typeof tag === 'string')
}

function intersect(values) {
  if (values.length === 0) return []
  const [first, ...rest] = values.map((list) => new Set(list))
  return [...first].filter((value) => rest.every((set) => set.has(value)))
}

/** Query the published image set and compute the newest tag present on every
 *  image. A tag present on only some images is never offered: installing it
 *  would split the plane/cell release train. */
export async function queryReleaseUpdate({
  registry,
  currentVersion,
  imageNames = RELEASE_IMAGE_NAMES,
  fetchImpl = fetch,
}) {
  const entries = await Promise.all(
    imageNames.map(async (image) => {
      const repository = ghcrRepository(registry, image)
      const tags = await listGhcrTags(repository, { fetchImpl })
      return [image, sortStableVersions(tags, 'desc')]
    })
  )
  const tagsByImage = Object.fromEntries(entries)
  const common = intersect(entries.map(([, tags]) => tags))
  const latestVersion = latestStableVersion(common)
  const everyTag = entries.flatMap(([, tags]) => tags)
  const newestPartial = latestStableVersion(everyTag)
  const incompleteVersion = newestPartial && latestVersion !== newestPartial ? newestPartial : null
  let updateAvailable = false
  if (latestVersion && currentVersion) {
    try {
      updateAvailable = compareStableVersions(latestVersion, currentVersion) > 0
    } catch {
      updateAvailable = false
    }
  }
  return {
    currentVersion: currentVersion ?? null,
    latestVersion,
    updateAvailable,
    incompleteVersion,
    images: Object.fromEntries(
      entries.map(([image, tags]) => [image, { stableTags: tags.slice(0, 20) }])
    ),
    tagsByImage,
  }
}
