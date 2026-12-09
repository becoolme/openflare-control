/**
 * Static guard against global prune commands.
 *
 * Cache eviction deletes one owner state at a time. A builder-wide or engine-
 * wide prune would delete another tenant's cache or host images, so the build
 * runner must never construct one. The scanner is line based and skips comment
 * lines; it is deliberately conservative about executable lines.
 */

export const GLOBAL_PRUNE_PATTERNS: readonly RegExp[] = [
  /\bdocker\s+(?:builder|system|image|container|volume|network|buildx)\s+prune\b/,
  /\bdocker\s+prune\b/,
  /\bbuildctl\s+prune\b/,
  /\bnerdctl\s+(?:system|builder|image|container|volume|network|buildx)\s+prune\b/,
]

export interface GlobalPruneMatch {
  readonly line: number
  readonly command: string
}

const COMMENT_PREFIXES = ['//', '#', '*', '/*', '--', '<!--', 'REM ']

function isComment(line: string): boolean {
  return COMMENT_PREFIXES.some((prefix) => line.startsWith(prefix))
}

/** Return every executable-looking global prune command in one source string. */
export function findGlobalPruneCommands(source: string): GlobalPruneMatch[] {
  const matches: GlobalPruneMatch[] = []
  source.split(/\r?\n/).forEach((line, index) => {
    const trimmed = line.trim()
    if (trimmed.length === 0 || isComment(trimmed)) return
    if (GLOBAL_PRUNE_PATTERNS.some((pattern) => pattern.test(line)))
      matches.push({ line: index + 1, command: trimmed })
  })
  return matches
}
