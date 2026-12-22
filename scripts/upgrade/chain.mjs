const CHAIN_TAG = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-rc\.(0|[1-9][0-9]*))?$/

function numericPart(text, tag) {
  if (text.length > 9)
    throw new Error(`release tag ${tag} has a version component that is too large`)
  return Number(text)
}

export function parseReleaseChainTag(tag) {
  const match = typeof tag === 'string' ? CHAIN_TAG.exec(tag) : null
  if (!match) {
    throw new Error(
      `upgrade chain tags must be vX.Y.Z or vX.Y.Z-rc.N releases, got ${tag || '(empty)'}`
    )
  }
  return {
    tag,
    major: numericPart(match[1], tag),
    minor: numericPart(match[2], tag),
    patch: numericPart(match[3], tag),
    rc: match[4] === undefined ? null : numericPart(match[4], tag),
  }
}

export function compareReleaseChainTags(left, right) {
  const a = parseReleaseChainTag(left)
  const b = parseReleaseChainTag(right)
  for (const part of ['major', 'minor', 'patch']) {
    if (a[part] !== b[part]) return a[part] < b[part] ? -1 : 1
  }
  if (a.rc === b.rc) return 0
  if (a.rc === null) return 1
  if (b.rc === null) return -1
  return a.rc === b.rc ? 0 : a.rc < b.rc ? -1 : 1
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
  let track = null
  for (const tag of hops) {
    const parsed = parseReleaseChainTag(tag)
    const tagTrack = parsed.rc === null ? 'stable' : 'rc'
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
    hops,
    targets: hops.slice(1),
  }
}
