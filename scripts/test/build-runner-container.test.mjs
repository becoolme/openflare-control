// Static production-image wiring checks for the opt-in build-runner. The
// image must contain the shared runner core, the pinned docker/buildctl client
// pair and no unrelated credential surface. Only the per-build rootless
// BuildKit daemon containers receive a hardened spec; this unprivileged
// supervisor image never bakes in a Docker socket or build secrets.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = join(root, '..')
const runner = readFileSync(join(root, '../apps/build-runner/Dockerfile'), 'utf8')

test('build-runner image has node, the shared core and the pinned builder clients', () => {
  for (const marker of [
    'FROM ${NODE_IMAGE}',
    'ARG DOCKER_IMAGE=docker:27.5.1-cli@sha256:851f91d241214e7c6db86513b270d58776379aacc5eb9c4a87e5b47115e3065c',
    'ARG BUILDKIT_IMAGE=moby/buildkit:v0.35.1-rootless@sha256:7d02292556e66feea6d2d89b7ec143503b57e4f59a4efc6b7ece8547e4d3e5be',
    'FROM ${DOCKER_IMAGE} AS dockercli',
    'FROM ${BUILDKIT_IMAGE} AS buildkit',
    'COPY packages/runner-core/package.json packages/runner-core/',
    'COPY packages/build-cache/package.json packages/build-cache/',
    'COPY packages/app-build/package.json packages/app-build/',
    'RUN pnpm --filter openflare-build-cache build && pnpm --filter openflare-app-build build',
    'RUN pnpm --filter openflare-build-runner deploy --prod /deploy',
    'COPY --from=runner-deps /deploy/node_modules ./node_modules',
    'COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker',
    'COPY --from=buildkit /usr/bin/buildctl /usr/local/bin/buildctl',
    'test -x /usr/local/bin/docker',
    'test -x /usr/local/bin/buildctl',
    'nftables',
    'test -x /usr/sbin/nft',
    'BUILD_RUNNER_WORKSPACE_ROOT=/workspace',
    'COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker',
    'COPY --from=buildkit /usr/bin/buildctl /usr/local/bin/buildctl',
    'moby/buildkit:v0.35.1-rootless@sha256:7d02292556e66feea6d2d89b7ec143503b57e4f59a4efc6b7ece8547e4d3e5be',
    'USER node',
    'CMD ["node", "server.mjs"]',
  ]) {
    assert.ok(runner.includes(marker), `build-runner Dockerfile missing ${marker}`)
  }
  for (const forbidden of [
    '/var/run/docker.sock',
    'USER root',
    'PLANE_ADMIN_TOKEN',
    'BUILD_RUNNER_TOKEN',
    'GIT_RUNNER_TOKEN',
    'GITHUB_APP_PRIVATE_KEY',
    'DOCKER_CONFIG',
    'OPENFLARE_REGISTRY_PASSWORD',
    '--secret',
    'docker-compose',
  ]) {
    assert.equal(
      runner.includes(forbidden),
      false,
      `build-runner Dockerfile contains forbidden ${forbidden}`
    )
  }
})

test('build-runner image pins the client and daemon base images together', () => {
  const docker = runner.match(/^ARG DOCKER_IMAGE=(\S+)$/m)?.[1]
  const buildkit = runner.match(/^ARG BUILDKIT_IMAGE=(\S+)$/m)?.[1]
  assert.ok(docker, 'docker client image pin missing')
  assert.ok(buildkit, 'BuildKit client/daemon image pin missing')
  for (const reference of [docker, buildkit]) {
    assert.match(
      reference,
      /@sha256:[0-9a-f]{64}$/,
      `build-runner image pin is mutable: ${reference}`
    )
  }
  assert.match(
    docker,
    /^docker:[^@]+@sha256:/,
    'docker client must be a tagged, digest-pinned image'
  )
  assert.match(
    buildkit,
    /^moby\/buildkit:v[0-9.]+-rootless@sha256:/,
    'buildctl must come from the pinned rootless BuildKit daemon image'
  )
})

test('build-runner runtime import graph resolves every workspace module', () => {
  const layout = mkdtempSync(join(tmpdir(), 'build-runner-image-layout-'))
  try {
    mkdirSync(join(layout, 'node_modules/openflare-runner-core'), { recursive: true })
    mkdirSync(join(layout, 'node_modules/openflare-app-build'), { recursive: true })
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
    // The build-cache policy package ships compiled output; build it once
    // when a previous typecheck has not left a dist directory behind.
    const buildCacheDist = join(root, '../packages/build-cache/dist')
    if (!existsSync(join(buildCacheDist, 'index.js'))) {
      execFileSync('pnpm', ['--filter', 'openflare-build-cache', 'run', 'build'], {
        cwd: repoRoot,
        stdio: 'ignore',
      })
    }
    mkdirSync(join(layout, 'node_modules/openflare-build-cache'), { recursive: true })
    cpSync(
      join(root, '../packages/build-cache/package.json'),
      join(layout, 'node_modules/openflare-build-cache/package.json')
    )
    cpSync(buildCacheDist, join(layout, 'node_modules/openflare-build-cache/dist'), {
      recursive: true,
    })
    cpSync(
      join(root, '../packages/app-build/package.json'),
      join(layout, 'node_modules/openflare-app-build/package.json')
    )
    cpSync(
      join(root, '../packages/app-build/dist'),
      join(layout, 'node_modules/openflare-app-build/dist'),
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
      'node_modules/openflare-runner-core/src/networkPolicy.mjs',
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
