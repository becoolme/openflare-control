import { readBoundedResponseJson } from './httpResponse.mjs'
import {
  fetchReleaseImageDigests,
  RELEASE_FETCH_TIMEOUT_MS,
  RELEASE_TRAIN_IMAGE_NAMES,
  validateReleaseImageDigestTrainCompleteness,
  validateReleasePlatformEvidence,
} from './releaseImageDigests.mjs'
import {
  fetchReleaseSignatureBundle,
  RELEASE_SIGNATURE_BUNDLE_FETCH_TIMEOUT_MS,
} from './releaseSignatureVerification.mjs'
import {
  compareReleaseVersions,
  latestReleaseVersion,
  sortReleaseVersions,
  versionTrack,
} from './semver.mjs'

// The release train is updated as one unit. `openflare-updater` is part of
// the published set so a new install can start the in-panel updater. The
// running updater reconciles the core train first, then refreshes itself only
// after the job is safely marked complete. Keep discovery aligned with the
// digest-evidence train inventory: optional/profile images are still release
// train members, and omitting one would make a partially published release
// look complete to the panel.
export const RELEASE_IMAGE_NAMES = RELEASE_TRAIN_IMAGE_NAMES

// Cached checks written before digest evidence became a discovery precondition
// must never become offers after the updater is repaired/refreshed. This value
// is persisted with each new check; status ignores checks that do not carry it.
// v2: the sigstore bundle asset joins the completeness boundary. Any check
// result cached under the v1 gate is treated as stale (server.mjs drops it),
// so previously-discovered unsigned releases go invisible rather than being
// silently accepted. Discovery verifies presence and bundle shape only; the
// hard cryptographic verification happens pre-mutation in performUpdate,
// which is the boundary the operator actually depends on.
export const RELEASE_EVIDENCE_GATE = 'image-digests-train-v2-sigstore'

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
    return await readBoundedResponseJson(response, 2 * 1024 * 1024, what)
  } catch (error) {
    throw new UpdateCheckError('REGISTRY_RESPONSE', `${what}: invalid JSON`, error)
  }
}

// OCI distribution-spec pagination: /tags/list returns at most `n` entries
// per page and signals continuation with a `Link: <...>; rel="next"` header
// (or, on registries that omit the header, a full page implies more results
// reachable through the `last` query parameter). Without following pages, a
// repository with more than one page of tags silently drops the newest stable
// releases off the first page and update discovery never offers them again.
const TAGS_PAGE_SIZE = 100
// Defensive cap far beyond any real release-train history (5000 tags); a
// registry that keeps producing pages past it is treated as broken rather
// than trusted.
const MAX_TAG_PAGES = 50
// One deadline covers the token exchange plus the whole pagination walk for a
// repository. Holding the update-start mutex across unbounded registry I/O
// otherwise turns a stalled or slow-dripping GHCR connection into a long
// mutating-endpoint outage.
export const GHCR_TAGS_TIMEOUT_MS = 15_000
// Overall budget for the evidence-probe phase of one discovery check. Each
// probe has its own per-fetch timeouts (15s digests, 30s bundle), but without
// a phase deadline a degraded asset host multiplies those by every common
// tag — tens of minutes holding the update-start mutex. One minute probes
// the newest candidates several times over on a healthy host (each probe is
// two small downloads) while bounding the wedged case.
export const EVIDENCE_PROBE_BUDGET_MS = 60_000
// Hard cap on candidates probed per check, newest first. The deadline bounds
// slow hosts; this bounds fast-failing ones (immediate 404/timeout errors
// could otherwise walk the entire tag intersection one candidate at a time).
export const MAX_EVIDENCE_PROBE_CANDIDATES = 10

function headerValue(headers, name) {
  if (!headers) return null
  if (typeof headers.get === 'function') return headers.get(name)
  return headers[name] ?? headers[name.toLowerCase()] ?? null
}

/** Extract the rel="next" link target from an RFC 5988 Link header, or null. */
export function paginationNextLink(header) {
  if (!header) return null
  const match = /<([^>]+)>\s*;\s*rel="?next"?/.exec(String(header))
  return match?.[1] ?? null
}

export async function listGhcrTags(
  repository,
  { fetchImpl = fetch, maxPages = MAX_TAG_PAGES, timeoutMs = GHCR_TAGS_TIMEOUT_MS } = {}
) {
  const controller = new AbortController()
  const signal = controller.signal
  const deadline = Date.now() + timeoutMs
  const timeoutError = (what) =>
    new UpdateCheckError(
      'REGISTRY_TIMEOUT',
      `${what}: timed out after ${timeoutMs}ms`,
      signal.reason
    )
  const requestJson = async (url, init, what) => {
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) throw timeoutError(what)
    const timer = setTimeout(() => controller.abort(), remainingMs)
    const operation = (async () => {
      const response = await fetchImpl(url, { ...init, signal })
      return { body: await readJson(response, what), response }
    })()
    let onAbort = () => {}
    const timeout = new Promise((_, reject) => {
      onAbort = () => reject(timeoutError(what))
    })
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    try {
      return await Promise.race([operation, timeout])
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
  }

  const scope = `repository:${repository}:pull`
  const tokenUrl = `https://ghcr.io/token?${new URLSearchParams({ scope }).toString()}`
  const { body: tokenBody } = await requestJson(
    tokenUrl,
    { headers: { accept: 'application/json' } },
    `ghcr token for ${repository}`
  )
  if (typeof tokenBody.token !== 'string' || tokenBody.token.length === 0) {
    throw new UpdateCheckError('REGISTRY_RESPONSE', `ghcr token for ${repository}: missing token`)
  }
  const authHeaders = {
    accept: 'application/json',
    authorization: `Bearer ${tokenBody.token}`,
  }
  const tags = []
  const seen = new Set()
  const visitedPages = new Set()
  let pageUrl = `https://ghcr.io/v2/${repository}/tags/list?n=${TAGS_PAGE_SIZE}`
  for (let page = 1; page <= maxPages; page += 1) {
    // A registry redirecting pagination back to an already-fetched page is a
    // loop; following it would either spin forever or silently truncate.
    if (visitedPages.has(pageUrl)) {
      throw new UpdateCheckError(
        'REGISTRY_RESPONSE',
        `ghcr tags for ${repository}: pagination loop — page URL repeated: ${pageUrl}`
      )
    }
    visitedPages.add(pageUrl)
    const { body: tagsBody, response: tagsRes } = await requestJson(
      pageUrl,
      { headers: authHeaders },
      `ghcr tags for ${repository}`
    )
    if (!Array.isArray(tagsBody.tags)) {
      throw new UpdateCheckError('REGISTRY_RESPONSE', `ghcr tags for ${repository}: missing tags`)
    }
    let newOnThisPage = 0
    for (const tag of tagsBody.tags) {
      if (typeof tag !== 'string') continue
      if (!seen.has(tag)) {
        seen.add(tag)
        tags.push(tag)
        newOnThisPage += 1
      }
    }
    // An empty page is the clean end-of-pagination signal when continuing
    // with a `last` cursor: the cursor was the final tag.
    if (tagsBody.tags.length === 0) return tags
    // A non-empty continuation page that contributes nothing new means the
    // registry is ignoring or repeating pagination cursors; completeness can
    // no longer be trusted, so discovery fails closed instead of offering a
    // partial truth.
    if (page > 1 && newOnThisPage === 0) {
      throw new UpdateCheckError(
        'REGISTRY_RESPONSE',
        `ghcr tags for ${repository}: pagination loop — page ${page} returned only duplicate tags`
      )
    }

    const linkTarget = paginationNextLink(headerValue(tagsRes.headers, 'link'))
    if (linkTarget) {
      let next
      try {
        next = new URL(linkTarget, pageUrl)
      } catch {
        throw new UpdateCheckError(
          'REGISTRY_RESPONSE',
          `ghcr tags for ${repository}: unparseable pagination link: ${linkTarget}`
        )
      }
      // The bearer token is attached to every page request, so a continuation
      // pointing anywhere but the same registry host would leak it. Refuse.
      if (next.protocol !== 'https:' || next.host !== 'ghcr.io') {
        throw new UpdateCheckError(
          'REGISTRY_RESPONSE',
          `ghcr tags for ${repository}: refusing off-host pagination link: ${linkTarget}`
        )
      }
      pageUrl = next.toString()
      continue
    }
    // No Link header: a short page is definitively the end. A full page is
    // ambiguous — some registries omit the header — so continue explicitly
    // with the `last` cursor; the duplicate-page guard above fails closed if
    // the registry does not honor it.
    if (tagsBody.tags.length < TAGS_PAGE_SIZE) return tags
    const lastTag = tagsBody.tags[tagsBody.tags.length - 1]
    if (typeof lastTag !== 'string' || lastTag.length === 0) return tags
    pageUrl = `https://ghcr.io/v2/${repository}/tags/list?n=${TAGS_PAGE_SIZE}&last=${encodeURIComponent(lastTag)}`
  }
  throw new UpdateCheckError(
    'REGISTRY_RESPONSE',
    `ghcr tags for ${repository}: pagination did not terminate within ${maxPages} pages`
  )
}

function intersect(values) {
  if (values.length === 0) return []
  const [first, ...rest] = values.map((list) => new Set(list))
  return [...first].filter((value) => rest.every((set) => set.has(value)))
}

/** Digest evidence is the release-completeness boundary. A candidate whose
 *  asset cannot be downloaded, parsed, or validated against the train inventory
 *  is treated as incomplete rather than as a check error: a half-published newer
 *  release must not hide the newest older release whose evidence is complete.
 *  This is deliberately fail-closed for transient download failures too — no
 *  evidence means no offer. */
async function probeReleaseEvidence(
  tag,
  {
    fetchImpl = fetch,
    releaseImageDigestsUrlTemplate = undefined,
    allowUnsignedReleaseAssets = false,
    deadline = null,
  } = {}
) {
  // Each fetch gets the smaller of its own cap and the time left in the
  // phase budget, so one stalled download cannot outlive the deadline.
  const remainingMs = (cap) => {
    if (deadline === null) return cap
    return Math.min(cap, deadline - Date.now())
  }
  try {
    const digestTimeoutMs = remainingMs(RELEASE_FETCH_TIMEOUT_MS)
    if (digestTimeoutMs <= 0) {
      return { complete: false, error: new Error('evidence probe budget exhausted') }
    }
    const evidence = await fetchReleaseImageDigests(tag, {
      fetchImpl,
      template: releaseImageDigestsUrlTemplate,
      timeoutMs: digestTimeoutMs,
    })
    validateReleaseImageDigestTrainCompleteness(evidence.entries)
    validateReleasePlatformEvidence({
      platforms: evidence.platforms,
      entries: evidence.platformDigests,
    })
    if (!allowUnsignedReleaseAssets) {
      // The signature bundle joins the completeness boundary: a release whose
      // evidence is unsigned (or whose bundle is malformed) is not a
      // complete release and goes invisible. Cryptographic verification is
      // deliberately not part of the frequent discovery path - it runs once,
      // pre-mutation, inside performUpdate.
      const bundleTimeoutMs = remainingMs(RELEASE_SIGNATURE_BUNDLE_FETCH_TIMEOUT_MS)
      if (bundleTimeoutMs <= 0) {
        return { complete: false, error: new Error('evidence probe budget exhausted') }
      }
      await fetchReleaseSignatureBundle(tag, {
        fetchImpl,
        template: releaseImageDigestsUrlTemplate,
        timeoutMs: bundleTimeoutMs,
      })
    }
    return { complete: true, error: null }
  } catch (error) {
    return { complete: false, error }
  }
}

/** Query the published image set and compute the newest tag that is both
 *  present on every release image and backed by complete exact-tag digest
 *  evidence. A tag present on only some images is never offered: installing it
 *  would split the plane/cell release train. The mutable-tag intersection is
 *  only a necessary precondition, though — image tags are visible while the
 *  release workflow is still assembling/publishing its later evidence asset,
 *  so a candidate becomes `latestVersion` only after `image-digests.txt`
 *  exists, parses, and contains the complete train inventory known to this
 *  updater. Newer candidates are checked first; invalid evidence skips only
 *  that candidate, preserving the existing fallback to an older complete train.
 *
 *  Channel filtering happens before the intersection. The rc channel can read
 *  both stable and rc coordinates, but discovery still never nominates a
 *  cross-track transition: a stable current version is offered the newest
 *  complete stable train, while an rc current version is offered the newest
 *  complete rc train. Stable is the fallback when there is no readable
 *  current track, so merely enabling rc never auto-suggests a prerelease to a
 *  stable-pin deployment. */
export async function queryReleaseUpdate({
  registry,
  currentVersion,
  channel = 'stable',
  imageNames = RELEASE_IMAGE_NAMES,
  fetchImpl = fetch,
  releaseImageDigestsUrlTemplate = undefined,
  allowUnsignedReleaseAssets = false,
  evidenceProbeBudgetMs = EVIDENCE_PROBE_BUDGET_MS,
  maxEvidenceProbeCandidates = MAX_EVIDENCE_PROBE_CANDIDATES,
}) {
  const entries = await Promise.all(
    imageNames.map(async (image) => {
      const repository = ghcrRepository(registry, image)
      const tags = await listGhcrTags(repository, { fetchImpl })
      return [image, sortReleaseVersions(tags, 'desc', channel)]
    })
  )
  const tagsByImage = Object.fromEntries(entries)
  const selectedTrack = channel === 'rc' && versionTrack(currentVersion) === 'rc' ? 'rc' : 'stable'
  const inSelectedTrack = (tags) => tags.filter((tag) => versionTrack(tag) === selectedTrack)
  const common = inSelectedTrack(intersect(entries.map(([, tags]) => tags))).sort((a, b) =>
    compareReleaseVersions(b, a)
  )
  let latestVersion = null
  // Bounded probing: a single wall-clock deadline and a candidate cap cover
  // the whole phase. On exhaustion the newest complete version found so far
  // (normally none — probing stops at the first complete candidate) stands,
  // incompleteVersion below still names the newest partial train, and the
  // last probe error is logged so a transient outage is distinguishable
  // from a genuinely incomplete release.
  const probeDeadline = evidenceProbeBudgetMs > 0 ? Date.now() + evidenceProbeBudgetMs : Date.now()
  let probedCandidates = 0
  let lastProbeError = null
  let lastProbedCandidate = null
  let probeBudgetExhausted = false
  for (const candidate of common) {
    if (probedCandidates >= maxEvidenceProbeCandidates || Date.now() >= probeDeadline) {
      probeBudgetExhausted = true
      break
    }
    probedCandidates += 1
    lastProbedCandidate = candidate
    const probe = await probeReleaseEvidence(candidate, {
      fetchImpl,
      releaseImageDigestsUrlTemplate,
      allowUnsignedReleaseAssets,
      deadline: probeDeadline,
    })
    if (probe.complete) {
      latestVersion = candidate
      break
    }
    lastProbeError = probe.error
  }
  if (probeBudgetExhausted && lastProbeError) {
    console.error(
      `[openflare-updater] release evidence probing stopped after ${probedCandidates} candidate(s) (budget ${evidenceProbeBudgetMs}ms, cap ${maxEvidenceProbeCandidates}); last probe error for ${lastProbedCandidate}: ${
        lastProbeError instanceof Error ? lastProbeError.message : String(lastProbeError)
      }`
    )
  }
  const everyTag = inSelectedTrack(entries.flatMap(([, tags]) => tags))
  const newestPartial = latestReleaseVersion(everyTag, channel)
  const incompleteVersion = newestPartial && latestVersion !== newestPartial ? newestPartial : null
  let updateAvailable = false
  if (
    latestVersion &&
    currentVersion &&
    versionTrack(latestVersion) === versionTrack(currentVersion)
  ) {
    try {
      updateAvailable = compareReleaseVersions(latestVersion, currentVersion) > 0
    } catch {
      updateAvailable = false
    }
  }
  return {
    currentVersion: currentVersion ?? null,
    channel,
    evidenceGate: RELEASE_EVIDENCE_GATE,
    latestVersion,
    updateAvailable,
    incompleteVersion,
    images: Object.fromEntries(
      entries.map(([image, tags]) => [image, { releaseTags: tags.slice(0, 20) }])
    ),
    tagsByImage,
  }
}
