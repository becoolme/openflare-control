// Stable release tags are deliberately strict: vMAJOR.MINOR.PATCH, no
// prerelease/build suffix and no leading zeroes. Docker tags are immutable
// release coordinates here, not floating channels. The opt-in rc channel
// accepts exactly one additional prerelease shape, vMAJOR.MINOR.PATCH-rc.N,
// so updater dogfooding can use real release trains without opening the door
// to arbitrary mutable tags.

const STABLE_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const RELEASE_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/

export function parseStableVersion(tag) {
  const match = typeof tag === 'string' ? STABLE_RE.exec(tag) : null
  if (!match) return null
  return {
    tag,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  }
}

/** Parse the updater's complete immutable-tag vocabulary: strict stable tags
 *  plus strict rc prereleases. Other prerelease identifiers and build metadata
 *  remain invalid release coordinates. */
export function parseReleaseVersion(tag) {
  const match = typeof tag === 'string' ? RELEASE_RE.exec(tag) : null
  if (!match) return null
  const rc = match[4] === undefined ? null : Number(match[4])
  return {
    tag,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    rc,
    track: rc === null ? 'stable' : 'rc',
  }
}

export function isStableVersion(tag) {
  return parseStableVersion(tag) !== null
}

export function isReleaseVersion(tag) {
  return parseReleaseVersion(tag) !== null
}

export function versionTrack(tag) {
  return parseReleaseVersion(tag)?.track ?? null
}

export function isVersionInChannel(tag, channel = 'stable') {
  const parsed = parseReleaseVersion(tag)
  if (!parsed) return false
  if (channel === 'stable') return parsed.track === 'stable'
  if (channel === 'rc') return true
  throw new Error(`unknown update channel: ${channel}`)
}

export function compareStableVersions(a, b) {
  const pa = parseStableVersion(a)
  const pb = parseStableVersion(b)
  if (!pa || !pb) throw new Error(`not a stable release tag pair: ${a} ${b}`)
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] < pb[key] ? -1 : 1
  }
  return 0
}

/** Compare stable and rc release coordinates numerically. As in semver, an
 *  rc prerelease of a core version orders before that same stable version;
 *  unlike generic semver parsing, only numeric rc.N identifiers are valid. */
export function compareReleaseVersions(a, b) {
  const pa = parseReleaseVersion(a)
  const pb = parseReleaseVersion(b)
  if (!pa || !pb) throw new Error(`not a release tag pair: ${a} ${b}`)
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] < pb[key] ? -1 : 1
  }
  if (pa.rc === null && pb.rc === null) return 0
  if (pa.rc === null) return 1
  if (pb.rc === null) return -1
  if (pa.rc !== pb.rc) return pa.rc < pb.rc ? -1 : 1
  return 0
}

export function sortStableVersions(tags, direction = 'asc') {
  const sorted = [...new Set(tags.filter(isStableVersion))].sort(compareStableVersions)
  return direction === 'desc' ? sorted.reverse() : sorted
}

export function latestStableVersion(tags) {
  return sortStableVersions(tags, 'desc')[0] ?? null
}

export function sortReleaseVersions(tags, direction = 'asc', channel = 'stable') {
  const sorted = [...new Set(tags.filter((tag) => isVersionInChannel(tag, channel)))].sort(
    compareReleaseVersions
  )
  return direction === 'desc' ? sorted.reverse() : sorted
}

export function latestReleaseVersion(tags, channel = 'stable') {
  return sortReleaseVersions(tags, 'desc', channel)[0] ?? null
}
