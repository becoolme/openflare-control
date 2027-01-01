import { readFileSync } from 'node:fs'
import type { Reporter, TestModule } from 'vitest/node'

export interface SkippedModuleLike {
  moduleId: string
  relativeModuleId: string
  state(): string
  children?: {
    allTests(): Iterable<{ result(): { state?: string } }>
  }
}

export interface SkippedDatabaseFiles {
  e2e: string[]
  other: string[]
}

export interface CollectSkippedOptions {
  env?: NodeJS.ProcessEnv
  readSource?: (path: string) => string
}

export interface FormatSkippedOptions {
  required: boolean
}

export interface DatabaseSkipReporterDeps {
  env?: NodeJS.ProcessEnv
  readSource?: (path: string) => string
  write?: (text: string) => void
  setExitCode?: (code: number) => void
}

function normalizePath(file: string): string {
  return file.replaceAll('\\', '/')
}

function hasSkippedTest(module: SkippedModuleLike): boolean {
  if (module.state() === 'skipped') return true
  for (const test of module.children?.allTests() ?? []) {
    if (test.result().state === 'skipped') return true
  }
  return false
}

/**
 * Collect test modules that were skipped because DATABASE_URL is unset.
 * Files that were skipped for another reason are ignored by requiring the
 * source to reference DATABASE_URL, and source reads are skipped entirely
 * when DATABASE_URL is set so a normal CI run pays nothing for this check.
 */
export function collectSkippedDatabaseFiles(
  modules: ReadonlyArray<SkippedModuleLike>,
  options: CollectSkippedOptions = {}
): SkippedDatabaseFiles {
  const env = options.env ?? process.env
  if (env.DATABASE_URL) return { e2e: [], other: [] }
  const readSource = options.readSource ?? ((path: string) => readFileSync(path, 'utf8'))
  const e2e = new Set<string>()
  const other = new Set<string>()
  for (const module of modules) {
    if (!hasSkippedTest(module)) continue
    let source: string
    try {
      source = readSource(module.moduleId)
    } catch {
      // ignore: a module whose source cannot be read (virtual or removed mid-run) cannot be attributed to DATABASE_URL.
      continue
    }
    if (!source.includes('DATABASE_URL')) continue
    const relative = normalizePath(module.relativeModuleId)
    if (relative.endsWith('.e2e.test.ts')) e2e.add(relative)
    else other.add(relative)
  }
  return { e2e: [...e2e].sort(), other: [...other].sort() }
}

export function isRequireDatabaseUrl(env: NodeJS.ProcessEnv): boolean {
  const value = env.REQUIRE_DATABASE_URL?.trim().toLowerCase()
  return value === '1' || value === 'true'
}

export function formatDatabaseSkipWarning(
  skipped: SkippedDatabaseFiles,
  options: FormatSkippedOptions
): string | null {
  const e2eCount = skipped.e2e.length
  const otherCount = skipped.other.length
  if (e2eCount === 0 && otherCount === 0) return null

  const lines: string[] = []
  if (e2eCount > 0) {
    const authz = skipped.e2e.some(
      (file) => file.endsWith('/authz.e2e.test.ts') || file === 'authz.e2e.test.ts'
    )
    let headline = `WARNING: ${e2eCount} e2e files skipped (DATABASE_URL unset)`
    if (authz) headline += ' — the authorization negative matrix did NOT run'
    lines.push(headline)
  } else {
    lines.push(`WARNING: ${otherCount} database-backed files skipped (DATABASE_URL unset)`)
  }
  if (e2eCount > 0 && otherCount > 0) {
    lines.push(`  Also skipped: ${otherCount} non-e2e database-backed test files.`)
  }
  lines.push(
    '  Run `pnpm --filter openflare-plane test:db` to start a disposable Postgres and run the suite against it.'
  )
  if (options.required) {
    lines.push(
      'ERROR: REQUIRE_DATABASE_URL=1 is set; failing the run because DATABASE_URL is unset.'
    )
  } else {
    lines.push('  Set REQUIRE_DATABASE_URL=1 to turn this skip into a failure.')
  }
  return lines.join('\n') + '\n'
}

export class DatabaseSkipSummaryReporter implements Reporter {
  private readonly deps: DatabaseSkipReporterDeps

  constructor(deps: DatabaseSkipReporterDeps = {}) {
    this.deps = deps
  }

  onTestRunEnd(testModules: ReadonlyArray<TestModule>): void {
    const env = this.deps.env ?? process.env
    if (env.DATABASE_URL) return
    const skipped = collectSkippedDatabaseFiles(testModules, {
      env,
      readSource: this.deps.readSource,
    })
    const required = isRequireDatabaseUrl(env)
    const message = formatDatabaseSkipWarning(skipped, { required })
    if (!message) return
    const write = this.deps.write ?? ((text: string) => process.stderr.write(text))
    write(message)
    if (required) {
      const setExitCode =
        this.deps.setExitCode ??
        ((code: number) => {
          process.exitCode = code
        })
      setExitCode(1)
    }
  }
}
