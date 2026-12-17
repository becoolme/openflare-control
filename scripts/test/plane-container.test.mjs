// Static production-image wiring checks for the plane image build. The image
// installs dependencies with lifecycle scripts disabled so third-party
// preinstall/postinstall hooks cannot run during the build, then explicitly
// runs only the reviewed workspace prepare scripts whose outputs the plane
// build and typecheck depend on.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const dockerfile = readFileSync(join(root, 'apps', 'plane', 'Dockerfile'), 'utf8')

test('plane image installs with third-party lifecycle scripts disabled', () => {
  const installs = [...dockerfile.matchAll(/^RUN pnpm install .*$/gm)].map((match) => match[0])
  assert.equal(installs.length, 1, 'expected exactly one pnpm install step')
  assert.match(installs[0], /\s--frozen-lockfile\b/, 'install must remain lockfile-frozen')
  assert.match(
    installs[0],
    /\s--prod=false\b/,
    'install must include devDependencies for the build'
  )
  assert.match(
    installs[0],
    /\s--ignore-scripts\b/,
    'install must skip dependency lifecycle scripts'
  )
})

test('plane image explicitly prepares only the workspace packages it needs', () => {
  const installIndex = dockerfile.indexOf('RUN pnpm install ')
  const prepareIndex = dockerfile.indexOf(
    'RUN pnpm --filter openflare-runner-core --filter openflare-control run prepare'
  )
  const buildIndex = dockerfile.indexOf(
    'RUN pnpm --filter openflare-control --filter openflare-app-build build && pnpm --filter openflare-plane build'
  )
  assert.ok(installIndex !== -1, 'install step missing')
  assert.ok(prepareIndex !== -1, 'explicit workspace prepare step missing')
  assert.ok(buildIndex !== -1, 'plane build step missing')
  assert.ok(installIndex < prepareIndex, 'workspace prepare must run after install')
  assert.ok(prepareIndex < buildIndex, 'workspace prepare must run before the plane build')
  assert.equal(
    dockerfile.includes('pnpm --filter openflare-plane run prepare'),
    false,
    'the plane itself has no prepare script to run'
  )
  assert.match(
    dockerfile,
    /^RUN pnpm --filter openflare-plane deploy --prod --ignore-scripts \/deploy$/m,
    'the production deploy must also skip dependency lifecycle scripts'
  )
})
