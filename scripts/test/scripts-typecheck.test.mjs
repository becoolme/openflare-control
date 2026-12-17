// Script type-checking policy (#2028): release-gate scripts under scripts/
// must be covered by a checkJs/strict tsconfig wired into the quality lane,
// with an ESLint override that matches the TypeScript-checked JS boundary.
//
//   node --test scripts/test/scripts-typecheck.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'

const readJson = (relativePath) =>
  JSON.parse(readFileSync(new URL(`../../${relativePath}`, import.meta.url), 'utf8'))
const eventIgnored = (config, file) =>
  (config.ignores ?? []).some(
    (pattern) => pattern === 'scripts/test/**' && file.startsWith('scripts/test/')
  )
const load = () => ({
  packageJson: readJson('package.json'),
  tsconfig: readJson('scripts/tsconfig.json'),
  ci: parse(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')),
})

function checkPolicy({ packageJson, tsconfig, ci }) {
  const scripts = packageJson.scripts ?? {}
  assert.match(
    scripts['check:scripts-types'] ?? '',
    /tsc -p scripts\/tsconfig\.json/,
    'package.json must expose check:scripts-types using scripts/tsconfig.json'
  )
  assert.match(
    scripts.typecheck ?? '',
    /tsc -p scripts\/tsconfig\.json/,
    'root typecheck must include the scripts TypeScript project'
  )
  assert.ok(
    packageJson.devDependencies?.['@types/node'],
    '@types/node must be a root devDependency'
  )

  const options = tsconfig.compilerOptions ?? {}
  assert.equal(options.checkJs, true, 'scripts/tsconfig.json must type-check JavaScript')
  assert.equal(options.allowJs, true, 'scripts/tsconfig.json must include JavaScript files')
  assert.equal(options.noEmit, true, 'scripts type checking must not emit files')
  assert.equal(options.strict, true, 'scripts type checking must start from strict mode')
  const include = [tsconfig.include ?? []].flat()
  assert.ok(include.includes('**/*.mjs'), 'scripts tsconfig must include .mjs scripts')
  assert.ok(include.includes('**/*.ts'), 'scripts tsconfig must include .ts scripts')

  const quality = ci.jobs?.quality
  assert.ok(quality, 'quality job missing from ci.yml')
  const commands = (quality.steps ?? []).map((step) => step.run ?? '').join('\n')
  assert.match(
    commands,
    /(?:^|\n)pnpm run typecheck(?:\s|$)/,
    'quality must run the root typecheck that includes scripts'
  )
}

test('quality type-checks release-gate scripts with checkJs/strict settings', async () => {
  checkPolicy(load())
  const configs = (await import('../../eslint.config.js')).default
  const scriptsBlock = configs.find(
    (config) => Array.isArray(config.files) && config.files.includes('scripts/**/*.mjs')
  )
  assert.ok(scriptsBlock, 'eslint config must have an override for checked scripts')
  assert.ok(
    eventIgnored(scriptsBlock, 'scripts/test/example.test.mjs'),
    'eslint override must not disable JS checks for typecheck-excluded tests'
  )
  assert.ok(scriptsBlock.languageOptions?.parser, 'checked scripts must use the TypeScript parser')
  assert.equal(
    scriptsBlock.rules?.['no-undef'],
    'off',
    'js-only no-undef must not conflict with tsc'
  )
  assert.equal(
    scriptsBlock.rules?.['no-unused-vars'],
    'off',
    'base no-unused-vars must not duplicate the TypeScript-aware rule'
  )
})

for (const [name, mutate, message] of [
  [
    'scripts typecheck removed from root typecheck',
    (files) => {
      files.packageJson.scripts.typecheck = 'pnpm -r run typecheck'
    },
    /root typecheck must include/,
  ],
  [
    'check:scripts-types script removed',
    (files) => {
      delete files.packageJson.scripts['check:scripts-types']
    },
    /must expose check:scripts-types/,
  ],
  [
    'checkJs disabled',
    (files) => {
      files.tsconfig.compilerOptions.checkJs = false
    },
    /must type-check JavaScript/,
  ],
  [
    'scripts include removed',
    (files) => {
      files.tsconfig.include = ['src/**/*']
    },
    /must include \.mjs scripts/,
  ],
  [
    'quality typecheck removed',
    (files) => {
      files.ci.jobs.quality.steps = files.ci.jobs.quality.steps.filter(
        (step) => step.run !== 'pnpm run typecheck'
      )
    },
    /quality must run the root typecheck/,
  ],
]) {
  test(`policy rejects: ${name}`, () => {
    const files = load()
    mutate(files)
    assert.throws(() => checkPolicy(files), message)
  })
}
