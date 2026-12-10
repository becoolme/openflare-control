// Static production-image wiring checks for the opt-in build-runner. The
// image must contain the shared runner core, the pinned docker/buildctl client
// pair and no unrelated credential surface. Only the per-build rootless
// BuildKit daemon containers receive a hardened spec; this supervisor image
// itself never runs untrusted build code.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const runner = readFileSync(join(root, '../apps/build-runner/Dockerfile'), 'utf8')

test('build-runner image has node, the shared core and the pinned builder clients', () => {
  for (const marker of [
    'FROM ${NODE_IMAGE}',
    'COPY packages/runner-core/package.json packages/runner-core/',
    'RUN pnpm --filter openflare-build-runner deploy --prod /deploy',
    'COPY --from=runner-deps /deploy/node_modules ./node_modules',
    'BUILD_RUNNER_WORKSPACE_ROOT=/workspace',
    'COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker',
    'COPY --from=buildkit /usr/bin/buildctl /usr/local/bin/buildctl',
    'moby/buildkit:v0.35.1-rootless@sha256:7d02292556e66feea6d2d89b7ec143503b57e4f59a4efc6b7ece8547e4d3e5be',
    // Same host-root-equivalent reasoning as the git-runner supervisor.
    'USER root',
    'CMD ["node", "server.mjs"]',
  ]) {
    assert.ok(runner.includes(marker), `build-runner Dockerfile missing ${marker}`)
  }
  for (const forbidden of [
    '/var/run/docker.sock',
    'PLANE_ADMIN_TOKEN',
    'GIT_RUNNER_TOKEN',
    'GITHUB_APP_PRIVATE_KEY',
    'docker-compose',
  ]) {
    assert.equal(
      runner.includes(forbidden),
      false,
      `build-runner Dockerfile contains forbidden ${forbidden}`
    )
  }
})

test('build-runner runtime import graph resolves every workspace module', () => {
  const layout = mkdtempSync(join(tmpdir(), 'build-runner-image-layout-'))
  try {
    mkdirSync(join(layout, 'node_modules/openflare-runner-core'), { recursive: true })
    cpSync(join(root, '../apps/build-runner/package.json'), join(layout, 'package.json'))
    cpSync(join(root, '../apps/build-runner/server.mjs'), join(layout, 'server.mjs'))
    cpSync(join(root, '../apps/build-runner/lib'), join(layout, 'lib'), { recursive: true })
    cpSync(
      join(root, '../packages/runner-core/package.json'),
      join(layout, 'node_modules/openflare-runner-core/package.json')
    )
    cpSync(
      join(root, '../packages/runner-core/src'),
      join(layout, 'node_modules/openflare-runner-core/src'),
      { recursive: true }
    )

    const realLayout = realpathSync(layout)
    const missing = []
    const visited = new Set()
    const scan = (file) => {
      if (visited.has(file)) return
      visited.add(file)
      const text = readFileSync(file, 'utf8')
      const imports = text.matchAll(
        /(?:^|\n)\s*(?:import|export)\s+(?:[\w${},*\s]+\s+from\s+)?['"]([^'"]+)['"]/g
      )
      for (const match of imports) {
        const specifier = match[1]
        if (specifier.startsWith('node:')) continue
        let resolved
        try {
          resolved = createRequire(file).resolve(specifier)
        } catch (error) {
          missing.push(
            `${relative(realLayout, file)} -> ${specifier}: ${error.code || error.message}`
          )
          continue
        }
        if (resolved.startsWith(realLayout) && /\.mjs$/.test(resolved)) scan(resolved)
      }
    }
    scan(join(layout, 'server.mjs'))

    assert.deepEqual(missing, [])
    for (const expected of [
      'node_modules/openflare-runner-core/src/index.mjs',
      'node_modules/openflare-runner-core/src/redaction.mjs',
      'node_modules/openflare-runner-core/src/stageLogs.mjs',
      'node_modules/openflare-runner-core/src/supervision.mjs',
      'node_modules/openflare-runner-core/src/workspace.mjs',
    ]) {
      assert.ok(
        [...visited].some((file) => relative(realLayout, file) === expected),
        `runtime import graph did not reach ${expected}`
      )
    }
  } finally {
    rmSync(layout, { recursive: true, force: true })
  }
})
