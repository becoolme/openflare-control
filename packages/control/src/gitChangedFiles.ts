/**
 * Changed-file routing for monorepo push deployments.
 *
 * The rule is deliberately conservative: when the changed-file set is unknown,
 * incomplete, or touches a repository-root build input, every service is
 * deployed. Only an explicit, complete file list may skip a service, and a
 * service is skipped only when the file list has no path inside its root
 * directory and matches none of its watch globs.
 *
 * This module is pure so the plane and any future control plane can share the
 * exact same decision with byte-for-byte tests. It has no I/O.
 */

/** One deployable service bound to a repository. */
export interface ChangedFilesService {
  /** Stable service identifier (the repository binding id). */
  id: string
  /** Repository-relative POSIX directory; `.` means the repository root. */
  rootDirectory?: string
  /**
   * Extra repository-relative glob patterns whose match deploys this service.
   * They exist for shared packages outside the service root.
   */
  watchPaths?: readonly string[]
}

/**
 * `all` deploys every service, `subset` deploys the listed services, and
 * `skip` deploys none because no service owns a changed path.
 */
export type ChangedFilesDecision = 'all' | 'subset' | 'skip'

export type ChangedFilesReason =
  'force-tag' | 'root-build-input' | 'unknown-changed-files' | 'changed-files'

/** Per-service outcome with the rule that produced it, for deploy history. */
export interface ChangedFilesServiceRoute {
  id: string
  /** True when the service is deployed for this push. */
  deploy: boolean
  /** Stable rule label such as `root:apps/web` or `no-relevant-changes`. */
  rule: string
  /** First changed path that matched, when a file matched. */
  matchedFile: string | null
}

export interface ChangedFilesRoute {
  decision: ChangedFilesDecision
  reason: ChangedFilesReason
  /** The repository-root build input that forced `all`, when one matched. */
  matchedRootInput: string | null
  /** Services to deploy, in input order. */
  deploy: ChangedFilesServiceRoute[]
  /** Services skipped, in input order. */
  skip: ChangedFilesServiceRoute[]
}

export interface RouteChangedFilesOptions {
  /** Deploy every service (the `[redeploy-all]` head-commit tag). */
  forceAll?: boolean
  /**
   * Additional repository-root-relative globs treated as global build inputs.
   * Appended to the built-in list; they never remove the built-in defaults.
   */
  rootBuildInputs?: readonly string[]
  /** Tag that forces a full deploy; lower-cased comparison. Default `[redeploy-all]`. */
  redeployTag?: string
}

export const REDEPLOY_ALL_TAG = '[redeploy-all]'

/** Repository-root files that make every service's build inputs change. */
const ROOT_BUILD_INPUT_FILES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'deno.lock',
  'lerna.json',
  'rush.json',
  'turbo.json',
  'nx.json',
  'Cargo.lock',
  'Cargo.toml',
  'go.sum',
  'go.mod',
  'go.work',
  'composer.lock',
  'poetry.lock',
  'Pipfile.lock',
  'uv.lock',
  'Gemfile.lock',
  'gradle.lockfile',
  'Dockerfile',
  '.dockerignore',
  'docker-compose.yml',
  'docker-compose.yaml',
  'compose.yml',
  'compose.yaml',
  '.gitlab-ci.yml',
  '.woodpecker.yml',
])

/** Repository-root globs that make every service's build inputs change. */
const ROOT_BUILD_INPUT_GLOBS = [
  'Dockerfile*',
  'docker-compose*.yml',
  'docker-compose*.yaml',
  'compose*.yml',
  'compose*.yaml',
  'Makefile',
  '.github/**',
  '.gitlab/**',
  '.gitea/**',
  '.woodpecker/**',
  '.buildkite/**',
]

const hasControlCharacters = (value: string): boolean => {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 127) return true
  }
  return false
}

/**
 * Whether one watch path is a bounded repository-relative glob. Watch paths
 * are intentionally repo-relative: a service may watch a shared package
 * outside its own root, but never outside the repository.
 */
export function isValidChangedFilesWatchPath(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return false
  if (
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('\\') ||
    hasControlCharacters(value)
  ) {
    return false
  }
  return value.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..')
}

/** Normalize a webhook path into a repository-relative POSIX path, or null. */
export function normalizeChangedFilePath(value: string): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return null
  let path = value
  while (path.startsWith('./')) path = path.slice(2)
  if (path.startsWith('/') || path.includes('\\') || hasControlCharacters(path)) return null
  const parts = path.split('/')
  if (parts.some((part) => part.length === 0 || part === '.' || part === '..')) return null
  return path
}

/** Escape one character for a regular expression literal. */
type GlobToken =
  | { kind: 'literal'; char: string }
  | { kind: 'one' }
  | { kind: 'segment' }
  | { kind: 'any' }
  | { kind: 'dirs' }
  | { kind: 'class'; test: (char: string) => boolean }

/** A compiled glob. `test` is anchored at both ends. */
export interface GlobMatcher {
  test(file: string): boolean
}

function classPredicate(body: string): (char: string) => boolean {
  let negate = false
  if (body.startsWith('!') || body.startsWith('^')) {
    negate = true
    body = body.slice(1)
  }
  const ranges: [number, number][] = []
  for (let index = 0; index < body.length; index += 1) {
    const low = body.charCodeAt(index)
    if (body[index + 1] === '-' && index + 2 < body.length) {
      ranges.push([low, body.charCodeAt(index + 2)])
      index += 2
    } else {
      ranges.push([low, low])
    }
  }
  return (char) => {
    const code = char.charCodeAt(0)
    const hit = ranges.some(([low, high]) => code >= low && code <= high)
    return negate ? !hit : hit
  }
}

function tokenizeGlob(glob: string): GlobToken[] {
  const tokens: GlobToken[] = []
  let index = 0
  while (index < glob.length) {
    const char = glob[index] as string
    if (char === '*') {
      if (glob[index + 1] === '*') {
        if (glob[index + 2] === '/') {
          tokens.push({ kind: 'dirs' })
          index += 3
        } else {
          tokens.push({ kind: 'any' })
          index += 2
        }
      } else {
        tokens.push({ kind: 'segment' })
        index += 1
      }
      continue
    }
    if (char === '?') {
      tokens.push({ kind: 'one' })
      index += 1
      continue
    }
    if (char === '[') {
      const end = glob.indexOf(']', index + 1)
      if (end !== -1) {
        tokens.push({ kind: 'class', test: classPredicate(glob.slice(index + 1, end)) })
        index = end + 1
        continue
      }
    }
    tokens.push({ kind: 'literal', char })
    index += 1
  }
  return tokens
}

/**
 * Compile a bounded glob into an anchored matcher.
 *
 * - `**` matches across directory separators.
 * - `**\/` matches zero or more complete directories.
 * - `*` and `?` never cross a separator.
 * - `[...]` is a simple character class with ranges; `[!...]` negates it.
 *
 * Watch paths are tenant input evaluated in the shared plane, so matching
 * simulates the glob's automaton over a state set instead of compiling a
 * backtracking regular expression: cost is linear in the path length times
 * the glob length, whatever the pattern.
 */
export function compileGlob(glob: string): GlobMatcher {
  const tokens = tokenizeGlob(glob)
  const count = tokens.length
  // State `2 * i` sits before token i; state `2 * i + 1` is inside a `**\/`
  // directory name at token i (at least one non-separator character seen).
  const close = (states: Set<number>): Set<number> => {
    const stack = [...states]
    while (stack.length > 0) {
      const state = stack.pop() as number
      if (state % 2 === 1) continue
      const index = state / 2
      const token = tokens[index]
      if (!token || (token.kind !== 'segment' && token.kind !== 'any' && token.kind !== 'dirs'))
        continue
      const next = 2 * (index + 1)
      if (!states.has(next)) {
        states.add(next)
        stack.push(next)
      }
    }
    return states
  }
  return {
    test(file: string): boolean {
      let current = close(new Set([0]))
      for (const char of file) {
        const next = new Set<number>()
        for (const state of current) {
          const index = Math.floor(state / 2)
          const token = tokens[index]
          if (!token) continue
          if (state % 2 === 1) {
            next.add(char === '/' ? 2 * index : state)
            continue
          }
          switch (token.kind) {
            case 'literal':
              if (char === token.char) next.add(2 * (index + 1))
              break
            case 'one':
              if (char !== '/') next.add(2 * (index + 1))
              break
            case 'class':
              if (token.test(char)) next.add(2 * (index + 1))
              break
            case 'segment':
              if (char !== '/') next.add(state)
              break
            case 'any':
              next.add(state)
              break
            case 'dirs':
              if (char !== '/') next.add(state + 1)
              break
          }
        }
        if (next.size === 0) return false
        current = close(next)
      }
      return current.has(2 * count)
    },
  }
}

function matchesGlob(glob: string, file: string): boolean {
  return compileGlob(glob).test(file)
}

function rootInputMatchers(extra: readonly string[]): ((file: string) => boolean)[] {
  const globs = [...ROOT_BUILD_INPUT_GLOBS, ...extra]
  const matchers = globs.map((glob) => {
    const expression = compileGlob(glob)
    return (file: string) => expression.test(file)
  })
  return [(file) => !file.includes('/') && ROOT_BUILD_INPUT_FILES.has(file), ...matchers]
}

function normalizeRootDirectory(value: string | undefined): string {
  if (!value || value === '.') return ''
  return value.replace(/\/+$/, '')
}

/** First repository-root build input matched by the changed set, or null. */
export function findRootBuildInput(
  changedFiles: readonly string[],
  extra: readonly string[] = []
): string | null {
  const matchers = rootInputMatchers(extra)
  for (const file of changedFiles) {
    if (matchers.some((matches) => matches(file))) return file
  }
  return null
}

/** True when the head commit message carries the redeploy-all tag. */
export function hasRedeployAllTag(
  message: string | null | undefined,
  tag = REDEPLOY_ALL_TAG
): boolean {
  if (typeof message !== 'string' || message.length === 0) return false
  return message.toLowerCase().includes(tag.toLowerCase())
}

/**
 * Route a push's changed files to services.
 *
 * @param services services bound to the repository, in stable order
 * @param changedFiles repository-relative paths, or null when the provider
 *   could not produce a complete set (unknown, truncated, force-push, compare
 *   failure). Null always deploys every service.
 */
export function routeChangedFiles(
  services: readonly ChangedFilesService[],
  changedFiles: readonly string[] | null,
  options: RouteChangedFilesOptions = {}
): ChangedFilesRoute {
  const paths = changedFiles
    ? (() => {
        const normalized: string[] = []
        for (const file of changedFiles) {
          const path = normalizeChangedFilePath(file)
          // One malformed path means the provider's set cannot be trusted for
          // skipping: there is no safe service attribution, so deploy all.
          if (path === null) return null
          normalized.push(path)
        }
        return [...new Set(normalized)]
      })()
    : null

  const all = (reason: ChangedFilesReason, matchedRootInput: string | null): ChangedFilesRoute => ({
    decision: 'all',
    reason,
    matchedRootInput,
    deploy: services.map((service) => ({
      id: service.id,
      deploy: true,
      rule:
        reason === 'force-tag'
          ? `tag:${options.redeployTag ?? REDEPLOY_ALL_TAG}`
          : reason === 'root-build-input'
            ? `global:${matchedRootInput ?? 'root-build-input'}`
            : 'unknown-changed-files',
      matchedFile: matchedRootInput,
    })),
    skip: [],
  })

  if (options.forceAll) return all('force-tag', null)
  if (paths === null) return all('unknown-changed-files', null)
  const rootInput = findRootBuildInput(paths, options.rootBuildInputs ?? [])
  if (rootInput !== null) return all('root-build-input', rootInput)

  const deploy: ChangedFilesServiceRoute[] = []
  const skip: ChangedFilesServiceRoute[] = []
  for (const service of services) {
    const root = normalizeRootDirectory(service.rootDirectory)
    let matchedFile: string | null = null
    let rule = 'no-relevant-changes'
    for (const file of paths) {
      if (root === '' || file === root || file.startsWith(`${root}/`)) {
        matchedFile = file
        rule = `root:${root === '' ? '.' : root}`
        break
      }
    }
    if (matchedFile === null) {
      for (const watchPath of service.watchPaths ?? []) {
        const match = paths.find((file) => matchesGlob(watchPath, file))
        if (match !== undefined) {
          matchedFile = match
          rule = `watch:${watchPath}`
          break
        }
      }
    }
    const route = { id: service.id, deploy: matchedFile !== null, rule, matchedFile }
    if (route.deploy) deploy.push(route)
    else skip.push(route)
  }

  return {
    decision: deploy.length === 0 ? 'skip' : skip.length === 0 ? 'all' : 'subset',
    reason: 'changed-files',
    matchedRootInput: null,
    deploy,
    skip,
  }
}
