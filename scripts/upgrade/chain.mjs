import { compareReleaseVersions, parseReleaseVersion } from '../../apps/updater/lib/semver.mjs'

export function parseReleaseChainTag(tag) {
  const parsed = parseReleaseVersion(tag)
  if (!parsed) {
    throw new Error(
      `upgrade chain tags must be vX.Y.Z or vX.Y.Z-rc.N releases, got ${tag || '(empty)'}`
    )
  }
  return parsed
}

export function compareReleaseChainTags(left, right) {
  parseReleaseChainTag(left)
  parseReleaseChainTag(right)
  return compareReleaseVersions(left, right)
}

export function parseUpgradeChainValue(value) {
  if (typeof value !== 'string')
    throw new Error('--via requires a comma-separated release tag list')
  return value
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean)
}

export function normalizeUpgradeChain({ baseline, candidate, via = [] }) {
  if (!baseline) throw new Error('upgrade chain requires a baseline release')
  if (!candidate) throw new Error('upgrade chain requires a candidate release')
  const hops = [baseline, ...via, candidate]
  const seen = new Set()
  // The in-panel updater never crosses stable/rc tracks; the historical
  // replay must not widen that contract merely because it bypasses the
  // time-dependent newest-train admission check.
  let track = null
  for (const tag of hops) {
    const parsed = parseReleaseChainTag(tag)
    const tagTrack = parsed.track
    if (track === null) track = tagTrack
    else if (tagTrack !== track) {
      throw new Error(
        `upgrade chain must stay within one release train, got ${track} and ${tagTrack}`
      )
    }
    if (seen.has(tag)) throw new Error(`upgrade chain repeats release ${tag}`)
    seen.add(tag)
  }
  for (let index = 1; index < hops.length; index += 1) {
    if (compareReleaseChainTags(hops[index - 1], hops[index]) >= 0) {
      throw new Error(
        `upgrade chain must be strictly ascending; ${hops[index - 1]} is not before ${hops[index]}`
      )
    }
  }
  return {
    baseline,
    candidate,
    via: [...via],
    track,
    hops,
    targets: hops.slice(1),
  }
}
