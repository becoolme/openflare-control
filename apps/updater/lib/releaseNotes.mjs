import { compareReleaseVersions, parseReleaseVersion } from './semver.mjs'
import { readBoundedResponseText } from './httpResponse.mjs'

const RELEASE_NOTES_REPOSITORY = 'becoolme/openflare-control'
const CHANGELOG_MAX_CHARS = 512 * 1024
const CHANGELOG_FETCH_TIMEOUT_MS = 4000

export function releaseNotesUrl(tag) {
  if (!parseReleaseVersion(tag)) throw new Error(`invalid release tag for release notes: ${tag}`)
  return `https://raw.githubusercontent.com/${RELEASE_NOTES_REPOSITORY}/${tag}/CHANGELOG.md`
}

function parseVersionHeading(line) {
  if (!/^##\s/.test(line)) return null
  const heading = line.replace(/^##\s+/, '').trim()
  const match =
    /(?:^|\D)((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-rc\.(?:0|[1-9]\d*))?)\s*:\s*(.*)$/.exec(
      heading
    )
  if (!match) return null
  const version = `v${match[1]}`
  if (!parseReleaseVersion(version)) return null
  return { version, title: match[2]?.trim() || null }
}

export function extractChangelogEntries(lines) {
  const entries = []
  let current = null
  const finish = () => {
    if (current) entries.push(current)
    current = null
  }
  for (const line of lines) {
    if (line.startsWith('- ')) {
      finish()
      current = line.slice(2).trim()
      continue
    }
    if (current !== null && /^\s+\S/.test(line)) {
      current = `${current} ${line.trim()}`
    }
  }
  finish()
  return entries
}

export function parseChangelogReleases(markdown) {
  const releases = []
  let current = null
  const finish = () => {
    if (!current) return
    releases.push({
      version: current.version,
      title: current.title,
      entries: extractChangelogEntries(current.lines),
    })
    current = null
  }
  for (const line of String(markdown).split(/\r?\n/)) {
    if (/^##\s/.test(line)) {
      finish()
      const parsed = parseVersionHeading(line)
      current = parsed ? { ...parsed, lines: [] } : null
      continue
    }
    if (current) current.lines.push(line)
  }
  finish()
  return releases
}

export function changelogVersionsInRange(markdown, { currentVersion, targetVersion }) {
  const target = parseReleaseVersion(targetVersion)
  if (!parseReleaseVersion(currentVersion) || !target) return []
  return parseChangelogReleases(markdown)
    .filter(
      (release) =>
        parseReleaseVersion(release.version)?.track === target.track &&
        compareReleaseVersions(release.version, currentVersion) > 0 &&
        compareReleaseVersions(release.version, targetVersion) <= 0
    )
    .sort((a, b) => compareReleaseVersions(b.version, a.version))
}

export async function releaseNotesForUpdate({ currentVersion, targetVersion, fetchImpl = fetch }) {
  if (
    typeof currentVersion !== 'string' ||
    typeof targetVersion !== 'string' ||
    !parseReleaseVersion(currentVersion) ||
    !parseReleaseVersion(targetVersion) ||
    compareReleaseVersions(targetVersion, currentVersion) <= 0
  ) {
    return null
  }
  const base = { currentVersion, targetVersion }
  try {
    const response = await fetchImpl(releaseNotesUrl(targetVersion), {
      headers: { accept: 'text/plain' },
      signal: AbortSignal.timeout(CHANGELOG_FETCH_TIMEOUT_MS),
    })
    if (!response.ok) {
      throw new Error(`changelog fetch for ${targetVersion}: HTTP ${response.status}`)
    }
    // Bounded streaming read: the Content-Length precheck inside the helper
    // is only a courtesy — a chunked or understated body is capped mid-stream
    // before it can buffer unboundedly, matching every other downloader in
    // this unit. Bytes cap characters conservatively (UTF-8 only inflates).
    const markdown = await readBoundedResponseText(
      response,
      CHANGELOG_MAX_CHARS,
      `changelog fetch for ${targetVersion}`
    )
    const versions = changelogVersionsInRange(markdown, { currentVersion, targetVersion })
    if (!versions.some((release) => release.version === targetVersion)) {
      throw new Error(`changelog for ${targetVersion} does not document the target version`)
    }
    return { ...base, state: 'ok', versions, error: null }
  } catch (error) {
    return {
      ...base,
      state: 'unavailable',
      versions: [],
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
