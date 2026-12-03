// Stable release tags are deliberately strict: vMAJOR.MINOR.PATCH, no
// prerelease/build suffix and no leading zeroes. Docker tags are immutable
// release coordinates here, not floating channels.

const STABLE_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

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

export function isStableVersion(tag) {
  return parseStableVersion(tag) !== null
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

export function sortStableVersions(tags, direction = 'asc') {
  const sorted = [...new Set(tags.filter(isStableVersion))].sort(compareStableVersions)
  return direction === 'desc' ? sorted.reverse() : sorted
}

export function latestStableVersion(tags) {
  return sortStableVersions(tags, 'desc')[0] ?? null
}
