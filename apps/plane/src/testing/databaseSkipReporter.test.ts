import { describe, expect, it } from 'vitest'
import type { TestModule } from 'vitest/node'
import {
  collectSkippedDatabaseFiles,
  DatabaseSkipSummaryReporter,
  formatDatabaseSkipWarning,
  isRequireDatabaseUrl,
  type SkippedModuleLike,
} from './databaseSkipReporter.js'

function module(
  relativeModuleId: string,
  state: string = 'skipped',
  moduleId: string = `/repo/apps/plane/${relativeModuleId}`
): SkippedModuleLike {
  return { relativeModuleId, moduleId, state: () => state }
}

describe('DATABASE_URL skip summary', () => {
  it('does nothing when DATABASE_URL is set, without reading any source', () => {
    let reads = 0
    const result = collectSkippedDatabaseFiles([module('src/api.e2e.test.ts')], {
      env: { DATABASE_URL: 'postgresql://of:of@127.0.0.1:5432/openflare_plane_test' },
      readSource: () => {
        reads += 1
        return 'process.env.DATABASE_URL'
      },
    })
    expect(result).toEqual({ e2e: [], other: [] })
    expect(reads).toBe(0)
  })

  it('collects only skipped files that reference DATABASE_URL', () => {
    const sources: Record<string, string> = {
      '/repo/apps/plane/src/authz.e2e.test.ts': 'const url = process.env.DATABASE_URL',
      '/repo/apps/plane/src/api.e2e.test.ts': 'const url = process.env.DATABASE_URL',
      '/repo/apps/plane/src/other.e2e.test.ts': 'it.skip("manual", () => {})',
      '/repo/apps/plane/src/passed.e2e.test.ts': 'const url = process.env.DATABASE_URL',
      '/repo/apps/plane/src/partial.e2e.test.ts': 'const url = process.env.DATABASE_URL',
      '/repo/apps/plane/src/store.conformance.test.ts': 'const url = process.env.DATABASE_URL',
    }
    const result = collectSkippedDatabaseFiles(
      [
        module('src\\other.e2e.test.ts'),
        module('src/api.e2e.test.ts'),
        module('src/authz.e2e.test.ts'),
        module('src/passed.e2e.test.ts', 'passed'),
        module('src/store.conformance.test.ts'),
        {
          ...module('src/partial.e2e.test.ts', 'passed'),
          children: {
            allTests: () => [
              { result: () => ({ state: 'passed' }) },
              { result: () => ({ state: 'skipped' }) },
            ],
          },
        },
        module('src/missing.e2e.test.ts'),
      ],
      {
        env: {},
        readSource: (path) => {
          const source = sources[path]
          if (source === undefined) throw new Error('missing fixture')
          return source
        },
      }
    )
    expect(result).toEqual({
      e2e: ['src/api.e2e.test.ts', 'src/authz.e2e.test.ts', 'src/partial.e2e.test.ts'],
      other: ['src/store.conformance.test.ts'],
    })
  })

  it('formats a prominent warning that names the authorization matrix', () => {
    const message = formatDatabaseSkipWarning(
      { e2e: ['src/api.e2e.test.ts', 'src/authz.e2e.test.ts'], other: [] },
      { required: false }
    )
    expect(message).toContain(
      'WARNING: 2 e2e files skipped (DATABASE_URL unset) — the authorization negative matrix did NOT run'
    )
    expect(message).toContain('pnpm --filter openflare-plane test:db')
    expect(message).toContain('REQUIRE_DATABASE_URL=1')
    expect(message).not.toContain('ERROR:')
  })

  it('omits the authorization sentence when the authz matrix was not skipped', () => {
    const message = formatDatabaseSkipWarning(
      { e2e: ['src/api.e2e.test.ts'], other: [] },
      { required: false }
    )
    expect(message).toContain('WARNING: 1 e2e files skipped (DATABASE_URL unset)')
    expect(message).not.toContain('authorization negative matrix')
  })

  it('warns for non-e2e database-backed files and returns null when nothing was skipped', () => {
    const message = formatDatabaseSkipWarning(
      { e2e: [], other: ['src/store.conformance.test.ts'] },
      { required: false }
    )
    expect(message).toContain('WARNING: 1 database-backed files skipped (DATABASE_URL unset)')
    expect(formatDatabaseSkipWarning({ e2e: [], other: [] }, { required: false })).toBeNull()
  })

  it('marks the run as failed when REQUIRE_DATABASE_URL is set', () => {
    expect(isRequireDatabaseUrl({ REQUIRE_DATABASE_URL: '1' })).toBe(true)
    expect(isRequireDatabaseUrl({ REQUIRE_DATABASE_URL: 'true' })).toBe(true)
    expect(isRequireDatabaseUrl({ REQUIRE_DATABASE_URL: '0' })).toBe(false)
    expect(isRequireDatabaseUrl({})).toBe(false)

    const message = formatDatabaseSkipWarning(
      { e2e: ['src/authz.e2e.test.ts'], other: [] },
      { required: true }
    )
    expect(message).toContain('ERROR: REQUIRE_DATABASE_URL=1 is set')
    expect(message).not.toContain('Set REQUIRE_DATABASE_URL=1')
  })

  it('reporter writes the warning and sets exit code only when required', () => {
    const source = () => 'const url = process.env.DATABASE_URL'
    const modules = [module('src/authz.e2e.test.ts')] as unknown as TestModule[]

    let written = ''
    const exitCodes: number[] = []
    new DatabaseSkipSummaryReporter({
      env: {},
      readSource: source,
      write: (text) => {
        written = text
      },
      setExitCode: (code) => exitCodes.push(code),
    }).onTestRunEnd(modules)
    expect(written).toContain('authorization negative matrix did NOT run')
    expect(exitCodes).toEqual([])

    written = ''
    new DatabaseSkipSummaryReporter({
      env: { REQUIRE_DATABASE_URL: '1' },
      readSource: source,
      write: (text) => {
        written = text
      },
      setExitCode: (code) => exitCodes.push(code),
    }).onTestRunEnd(modules)
    expect(written).toContain('ERROR: REQUIRE_DATABASE_URL=1 is set')
    expect(exitCodes).toEqual([1])

    written = ''
    new DatabaseSkipSummaryReporter({
      env: { DATABASE_URL: 'postgresql://of:of@127.0.0.1:5432/openflare_plane_test' },
      readSource: () => {
        throw new Error('must not read source when DATABASE_URL is set')
      },
      write: (text) => {
        written = text
      },
      setExitCode: (code) => exitCodes.push(code),
    }).onTestRunEnd(modules)
    expect(written).toBe('')
    expect(exitCodes).toEqual([1])
  })
})
