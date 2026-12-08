import { describe, expect, it } from 'vitest'
import {
  findRootBuildInput,
  compileGlob,
  hasRedeployAllTag,
  isValidChangedFilesWatchPath,
  normalizeChangedFilePath,
  routeChangedFiles,
  type ChangedFilesService,
} from '../src/gitChangedFiles.js'

const services: ChangedFilesService[] = [
  { id: 'web', rootDirectory: 'apps/web' },
  { id: 'api', rootDirectory: 'apps/api' },
  { id: 'shared', rootDirectory: 'packages/shared', watchPaths: ['docs/**', 'config/*.json'] },
]

describe('routeChangedFiles', () => {
  const cases: Array<{
    name: string
    files: string[] | null
    options?: Parameters<typeof routeChangedFiles>[2]
    decision: 'all' | 'subset' | 'skip'
    deploy?: string[]
    skip?: string[]
    reason?: string
  }> = [
    {
      name: 'a nested service change deploys only that service',
      files: ['apps/web/src/index.ts'],
      decision: 'subset',
      deploy: ['web'],
      skip: ['api', 'shared'],
    },
    {
      name: 'a shared root change deploys the service that owns it',
      files: ['packages/shared/src/util.ts', 'README.md'],
      decision: 'subset',
      deploy: ['shared'],
      skip: ['web', 'api'],
    },
    {
      name: 'a watch glob outside the service root deploys the service',
      files: ['docs/guide.md'],
      decision: 'subset',
      deploy: ['shared'],
      skip: ['web', 'api'],
    },
    {
      name: 'a deleted file still matches its service root',
      files: ['apps/api/old/handler.ts'],
      decision: 'subset',
      deploy: ['api'],
      skip: ['web', 'shared'],
    },
    {
      name: 'a rename across services deploys both old and new paths',
      files: ['apps/web/lib/a.ts', 'apps/api/lib/a.ts'],
      decision: 'subset',
      deploy: ['web', 'api'],
      skip: ['shared'],
    },
    {
      name: 'a root lockfile forces every service',
      files: ['pnpm-lock.yaml', 'apps/web/src/index.ts'],
      decision: 'all',
      deploy: ['web', 'api', 'shared'],
      skip: [],
      reason: 'root-build-input',
    },
    {
      name: 'a root workspace config forces every service',
      files: ['turbo.json'],
      decision: 'all',
      deploy: ['web', 'api', 'shared'],
      reason: 'root-build-input',
    },
    {
      name: 'root CI config forces every service',
      files: ['.github/workflows/ci.yml'],
      decision: 'all',
      deploy: ['web', 'api', 'shared'],
      reason: 'root-build-input',
    },
    {
      name: 'a nested lockfile only deploys its own service',
      files: ['apps/api/pnpm-lock.yaml'],
      decision: 'subset',
      deploy: ['api'],
      skip: ['web', 'shared'],
    },
    {
      name: 'an unknown changed-file set deploys everything',
      files: null,
      decision: 'all',
      deploy: ['web', 'api', 'shared'],
      reason: 'unknown-changed-files',
    },
    {
      name: 'a force-push override deploys everything',
      files: ['apps/web/src/index.ts'],
      options: { forceAll: true },
      decision: 'all',
      deploy: ['web', 'api', 'shared'],
      reason: 'force-tag',
    },
    {
      name: 'the redeploy-all commit tag forces every service',
      files: ['apps/web/src/index.ts'],
      options: { forceAll: hasRedeployAllTag('fix: rebuild\n\n[redeploy-all]') },
      decision: 'all',
      deploy: ['web', 'api', 'shared'],
      reason: 'force-tag',
    },
    {
      name: 'no relevant path skips every service',
      files: ['README.md', 'LICENSE'],
      decision: 'skip',
      deploy: [],
      skip: ['web', 'api', 'shared'],
    },
    {
      name: 'an empty known set skips every service',
      files: [],
      decision: 'skip',
      deploy: [],
      skip: ['web', 'api', 'shared'],
    },
    {
      name: 'an extra root build input glob forces everything',
      files: ['tooling/versions.json'],
      options: { rootBuildInputs: ['tooling/**'] },
      decision: 'all',
      deploy: ['web', 'api', 'shared'],
      reason: 'root-build-input',
    },
  ]

  for (const testCase of cases) {
    it(testCase.name, () => {
      const route = routeChangedFiles(services, testCase.files, testCase.options)
      expect(route.decision).toBe(testCase.decision)
      expect(route.deploy.map((entry) => entry.id)).toEqual(testCase.deploy ?? [])
      expect(route.skip.map((entry) => entry.id)).toEqual(testCase.skip ?? [])
      if (testCase.reason) expect(route.reason).toBe(testCase.reason)
    })
  }

  it('records the matched rule on every service decision', () => {
    const route = routeChangedFiles(services, ['packages/shared/src/util.ts', 'apps/web/a.ts'])
    expect(route.deploy).toEqual([
      {
        id: 'web',
        deploy: true,
        rule: 'root:apps/web',
        matchedFile: 'apps/web/a.ts',
      },
      {
        id: 'shared',
        deploy: true,
        rule: 'root:packages/shared',
        matchedFile: 'packages/shared/src/util.ts',
      },
    ])
    expect(route.skip).toEqual([
      { id: 'api', deploy: false, rule: 'no-relevant-changes', matchedFile: null },
    ])
  })

  it('labels watch matches and root build inputs for deploy history', () => {
    const watch = routeChangedFiles(services, ['docs/guide.md'])
    expect(watch.deploy[0]).toMatchObject({ id: 'shared', rule: 'watch:docs/**' })

    const global = routeChangedFiles(services, ['pnpm-lock.yaml'])
    expect(global.reason).toBe('root-build-input')
    expect(global.matchedRootInput).toBe('pnpm-lock.yaml')
    expect(global.deploy.every((entry) => entry.rule === 'global:pnpm-lock.yaml')).toBe(true)
  })

  it('always deploys a repository-root service for any known path', () => {
    const route = routeChangedFiles(
      [
        { id: 'root', rootDirectory: '.' },
        { id: 'web', rootDirectory: 'apps/web' },
      ],
      ['README.md']
    )
    expect(route.decision).toBe('subset')
    expect(route.deploy.map((entry) => entry.id)).toEqual(['root'])
    expect(route.skip.map((entry) => entry.id)).toEqual(['web'])
  })

  it('normalizes a leading ./ without losing the path', () => {
    const route = routeChangedFiles([{ id: 'web', rootDirectory: 'apps/web' }], ['./apps/web/a.ts'])
    expect(route.decision).toBe('all')
    expect(route.deploy[0]).toMatchObject({ id: 'web', matchedFile: 'apps/web/a.ts' })
  })

  it('deploys every service when any changed path is malformed', () => {
    const route = routeChangedFiles(
      [{ id: 'web', rootDirectory: 'apps/web' }],
      ['apps/web/a.ts', '../etc/passwd', '/abs/path', 'apps\\web\\b.ts']
    )
    expect(route.decision).toBe('all')
    expect(route.reason).toBe('unknown-changed-files')
    expect(route.matchedRootInput).toBeNull()
  })

  it('uses a custom redeploy tag', () => {
    const route = routeChangedFiles(services, ['README.md'], {
      forceAll: hasRedeployAllTag('chore: force [FULL-DEPLOY]', '[FULL-DEPLOY]'),
      redeployTag: '[full-deploy]',
    })
    expect(route.reason).toBe('force-tag')
    expect(route.deploy[0]?.rule).toBe('tag:[full-deploy]')
  })
})

describe('root build inputs', () => {
  it('matches only repository-root build files', () => {
    expect(findRootBuildInput(['package.json'])).toBe('package.json')
    expect(findRootBuildInput(['apps/web/package.json'])).toBeNull()
    expect(findRootBuildInput(['apps/web/pnpm-lock.yaml'])).toBeNull()
    expect(findRootBuildInput(['.github/workflows/test.yml'])).toBe('.github/workflows/test.yml')
    expect(findRootBuildInput(['Dockerfile.build'])).toBe('Dockerfile.build')
    expect(findRootBuildInput(['apps/web/Dockerfile'])).toBeNull()
  })

  it('applies extra globs at the repository root', () => {
    expect(findRootBuildInput(['tooling/versions.json'], ['**/versions.json'])).toBe(
      'tooling/versions.json'
    )
  })
})

describe('glob matching', () => {
  const cases: Array<[string, string, boolean]> = [
    ['apps/*', 'apps/web', true],
    ['apps/*', 'apps/web/src/a.ts', false],
    ['apps/**', 'apps/web/src/a.ts', true],
    ['**/*.md', 'README.md', true],
    ['**/*.md', 'docs/a/b.md', true],
    ['**/*.md', 'docs/a/b.txt', false],
    ['config/*.json', 'config/app.json', true],
    ['config/*.json', 'config/nested/app.json', false],
    ['src/?.ts', 'src/a.ts', true],
    ['src/?.ts', 'src/ab.ts', false],
    ['src/[ab].ts', 'src/a.ts', true],
    ['src/[!ab].ts', 'src/c.ts', true],
    ['src/[!ab].ts', 'src/a.ts', false],
    ['src/[a-c].ts', 'src/b.ts', true],
    ['src/[a-c].ts', 'src/d.ts', false],
    ['src/[z-a].ts', 'src/a.ts', false],
    ['**/package.json', 'package.json', true],
    ['**/package.json', 'a/b/package.json', true],
    ['apps/**/src/*.ts', 'apps/src/a.ts', true],
    ['apps/**/src/*.ts', 'apps/x/y/src/a.ts', true],
    ['apps/**/src/*.ts', 'apps//src/a.ts', false],
    ['a.b', 'axb', false],
    ['[ab', '[ab', true],
  ]

  for (const [glob, file, expected] of cases) {
    it(`${glob} ${expected ? 'matches' : 'does not match'} ${file}`, () => {
      expect(compileGlob(glob).test(file)).toBe(expected)
    })
  }

  it('stays linear on patterns that backtrack in a regular expression', () => {
    const glob = Array.from({ length: 40 }, () => '**a').join('') + 'b'
    const file = 'a'.repeat(4096)
    const started = Date.now()
    expect(compileGlob(glob).test(file)).toBe(false)
    expect(Date.now() - started).toBeLessThan(2000)
  })
})

describe('path and tag validation', () => {
  it('accepts bounded repository-relative watch paths', () => {
    expect(isValidChangedFilesWatchPath('apps/web/**')).toBe(true)
    expect(isValidChangedFilesWatchPath('config/*.json')).toBe(true)
    expect(isValidChangedFilesWatchPath('**/*.md')).toBe(true)
    expect(isValidChangedFilesWatchPath('')).toBe(false)
    expect(isValidChangedFilesWatchPath('/abs/**')).toBe(false)
    expect(isValidChangedFilesWatchPath('../outside/**')).toBe(false)
    expect(isValidChangedFilesWatchPath('apps//web/**')).toBe(false)
    expect(isValidChangedFilesWatchPath('apps\\web\\**')).toBe(false)
  })

  it('normalizes bounded repository-relative changed paths', () => {
    expect(normalizeChangedFilePath('./apps/web/a.ts')).toBe('apps/web/a.ts')
    expect(normalizeChangedFilePath('apps/web/a.ts')).toBe('apps/web/a.ts')
    expect(normalizeChangedFilePath('../a.ts')).toBeNull()
    expect(normalizeChangedFilePath('/a.ts')).toBeNull()
    expect(normalizeChangedFilePath('apps//a.ts')).toBeNull()
    expect(normalizeChangedFilePath('')).toBeNull()
  })

  it('finds the redeploy tag case-insensitively in a bounded message', () => {
    expect(hasRedeployAllTag('[Redeploy-All]')).toBe(true)
    expect(hasRedeployAllTag('fix: [redeploy-all] now')).toBe(true)
    expect(hasRedeployAllTag('nothing to see')).toBe(false)
    expect(hasRedeployAllTag(null)).toBe(false)
    expect(hasRedeployAllTag(undefined)).toBe(false)
  })
})
