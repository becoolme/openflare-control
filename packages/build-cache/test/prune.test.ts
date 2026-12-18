import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { findGlobalPruneCommands } from '../src/index.js'

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const SCAN_EXTENSIONS = new Set(['.ts', '.mts', '.js', '.mjs', '.cjs'])
const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  'dist',
  'coverage',
  'test',
  'tests',
  'fixtures',
  '.git',
  '.nuxt',
  '.output',
])
const PRUNE_DEFINITION = join('packages', 'build-cache', 'src', 'prune.ts')

function sourceFiles(directory: string): string[] {
  const files: string[] = []
  for (const name of readdirSync(directory)) {
    if (SKIPPED_DIRECTORIES.has(name)) continue
    const path = join(directory, name)
    const stat = statSync(path)
    if (stat.isDirectory()) {
      files.push(...sourceFiles(path))
      continue
    }
    const extension = path.slice(path.lastIndexOf('.'))
    if (SCAN_EXTENSIONS.has(extension)) files.push(path)
  }
  return files
}

describe('global prune source scan', () => {
  it('finds build-engine prune commands and ignores comments', () => {
    const source = [
      'docker builder prune -af',
      '// docker system prune -af',
      '# docker image prune',
      'docker buildx prune --all',
      '  buildctl prune  ',
      'nerdctl system prune',
    ].join('\n')
    expect(findGlobalPruneCommands(source)).toEqual([
      { line: 1, command: 'docker builder prune -af' },
      { line: 4, command: 'docker buildx prune --all' },
      { line: 5, command: 'buildctl prune' },
      { line: 6, command: 'nerdctl system prune' },
    ])
  })

  it('does not flag scoped cleanup or unrelated prune commands', () => {
    const source = [
      'docker rm --force "$container"',
      'docker network rm "$network"',
      'docker compose down -v',
      'pnpm prune --prod',
      'docker builder du',
      'rm -rf "$stateDirectory"',
    ].join('\n')
    expect(findGlobalPruneCommands(source)).toEqual([])
  })

  it('proves build-runner source and image build scripts contain no global prune', () => {
    const files = [
      ...sourceFiles(join(REPO_ROOT, 'apps')),
      ...sourceFiles(join(REPO_ROOT, 'packages')),
      join(REPO_ROOT, 'scripts', 'of-build-images.sh'),
    ].filter((file) => relative(REPO_ROOT, file) !== PRUNE_DEFINITION)

    expect(files.length).toBeGreaterThan(20)
    const violations = files.flatMap((file) =>
      findGlobalPruneCommands(readFileSync(file, 'utf8')).map((match) => ({
        file: relative(REPO_ROOT, file),
        ...match,
      }))
    )
    expect(violations).toEqual([])
  })
})
