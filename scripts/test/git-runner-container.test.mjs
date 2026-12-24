// Static production-image wiring checks for the gitdeploy supply chain and
// trust boundary. The artifact-capable CLI pin is an explicit publicly fetchable
// upstream main commit; these tests pin that exact commit so the supply chain
// can never silently drift to a moving ref.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseOpenflareCliPin } from '../release/resolve-openflare-cli-pin.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const runner = readFileSync(join(root, '../apps/git-runner/Dockerfile'), 'utf8')
const builder = readFileSync(join(root, '../apps/git-runner/Dockerfile.builder'), 'utf8')
const buildOf = readFileSync(join(root, '../apps/git-runner/docker/build-of.sh'), 'utf8')
const lock = readFileSync(join(root, '../scripts/release/openflare-cli-lock.env'), 'utf8')

test('artifact CLI lock records the exact upstream main commit as fetchable', () => {
  const pin = parseOpenflareCliPin(lock)
  assert.equal(pin.OPENFLARE_CLI_REPOSITORY, 'https://github.com/becoolme/openflare.git')
  assert.equal(pin.OPENFLARE_CLI_COMMIT, '10e3f084fb3238edcee302148698ef856fa1d3a9')
  assert.equal(pin.OPENFLARE_CLI_REF, 'main')
  assert.equal(pin.OPENFLARE_CLI_AVAILABILITY, 'upstream-fetchable')
  assert.doesNotMatch(lock, /pending-upstream-merge/)
})

test('CLI build stage fetches exactly the pinned commit and proves the artifact contract', () => {
  assert.match(buildOf, /git fetch --depth=1 origin "\$OPENFLARE_CLI_COMMIT"/)
  assert.match(buildOf, /git rev-parse HEAD/)
  assert.match(buildOf, /does not match pin/)
  assert.match(buildOf, /cargo build --release --locked --manifest-path of-bundler\/Cargo\.toml/)
  assert.match(buildOf, /OF_EMBED_BUNDLER=/)
  assert.match(buildOf, /cargo build --release --locked -p of-local --bin of/)
  assert.match(buildOf, /of build[\\\s]+--format openflare-artifact/)
  assert.match(buildOf, /of artifact verify --json --/)
  assert.doesNotMatch(buildOf, /latest|download\.github|releases\/download/)
})

test('runner image has node, git, docker CLI and trusted of, but no compose plugin', () => {
  for (const marker of [
    'FROM ${NODE_IMAGE}',
    'apt-get install -y --no-install-recommends ca-certificates git nftables',
    'test -x /usr/sbin/nft',
    'test -x /bin/sleep',
    'COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker',
    'COPY --from=of-build /out/of /usr/local/bin/of',
    'GIT_RUNNER_OF_BIN=/usr/local/bin/of',
    'RUN pnpm --filter openflare-git-runner deploy --prod /deploy',
    'COPY --from=runner-deps /deploy/node_modules ./node_modules',
    'CMD ["node", "server.mjs"]',
  ]) {
    assert.ok(runner.includes(marker), `runner Dockerfile missing ${marker}`)
  }
  assert.equal(runner.includes('docker-compose'), false, 'runner does not need the compose plugin')
})

test('builder image is a shell/node/corepack environment with no Docker or credential wiring', () => {
  for (const marker of ['corepack enable', 'COPY --from=of-build /out/of /usr/local/bin/of']) {
    assert.ok(builder.includes(marker), `builder Dockerfile missing ${marker}`)
  }
  for (const forbidden of [
    '/var/run/docker.sock',
    'GIT_RUNNER_TOKEN',
    'PLANE_ADMIN_TOKEN',
    'GITHUB_APP_PRIVATE_KEY',
    'docker-compose',
  ]) {
    assert.equal(
      builder.includes(forbidden),
      false,
      `builder Dockerfile contains forbidden ${forbidden}`
    )
  }
  assert.equal(builder.includes('/usr/local/bin/docker /usr/local/bin/docker'), false)
})

test('runner image runtime import graph resolves every workspace module', () => {
  const layout = mkdtempSync(join(tmpdir(), 'git-runner-image-layout-'))
  try {
    mkdirSync(join(layout, 'node_modules/openflare-runner-core'), { recursive: true })
    cpSync(join(root, '../apps/git-runner/package.json'), join(layout, 'package.json'))
    cpSync(join(root, '../apps/git-runner/server.mjs'), join(layout, 'server.mjs'))
    cpSync(join(root, '../apps/git-runner/lib'), join(layout, 'lib'), { recursive: true })
    cpSync(
      join(root, '../packages/runner-core/package.json'),
      join(layout, 'node_modules/openflare-runner-core/package.json')
    )
    cpSync(
      join(root, '../packages/runner-core/src'),
      join(layout, 'node_modules/openflare-runner-core/src'),
      {
        recursive: true,
      }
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
      'node_modules/openflare-runner-core/src/process.mjs',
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
