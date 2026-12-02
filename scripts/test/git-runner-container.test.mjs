// Static production-image wiring checks for the gitdeploy supply chain and
// trust boundary. The artifact-capable CLI pin is the upstream merge commit of
// becoolme/openflare#218 and is publicly fetchable; these tests pin that exact
// commit so the supply chain can never silently drift to a moving ref.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseOpenflareCliPin } from '../release/resolve-openflare-cli-pin.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const runner = readFileSync(join(root, '../apps/git-runner/Dockerfile'), 'utf8')
const builder = readFileSync(join(root, '../apps/git-runner/Dockerfile.builder'), 'utf8')
const buildOf = readFileSync(join(root, '../apps/git-runner/docker/build-of.sh'), 'utf8')
const lock = readFileSync(join(root, '../scripts/release/openflare-cli-lock.env'), 'utf8')

test('artifact CLI lock records the HTTP pull CLI commit as fetchable', () => {
  const pin = parseOpenflareCliPin(lock)
  assert.equal(pin.OPENFLARE_CLI_REPOSITORY, 'https://github.com/becoolme/openflare.git')
  assert.equal(pin.OPENFLARE_CLI_COMMIT, 'a038839149dbdf2c598e890320716b224710dce5')
  assert.equal(pin.OPENFLARE_CLI_REF, 'codex/queues-http-pull')
  assert.equal(pin.OPENFLARE_CLI_AVAILABILITY, 'upstream-fetchable')
  assert.match(lock, /upstream merge commit of becoolme\/openflare#221/)
  assert.doesNotMatch(lock, /pending-upstream-merge/)
})

test('CLI build stage fetches exactly the pinned commit and proves the artifact contract', () => {
  assert.match(buildOf, /git fetch --depth=1 origin "\$OPENFLARE_CLI_COMMIT"/)
  assert.match(buildOf, /git rev-parse HEAD/)
  assert.match(buildOf, /does not match pin/)
  assert.match(buildOf, /cargo build --release --locked --manifest-path of-bundler\/Cargo\.toml/)
  assert.match(buildOf, /OF_EMBED_BUNDLER=/)
  assert.match(buildOf, /cargo build --release --locked -p vrt-local --bin of/)
  assert.match(buildOf, /of build[\\\s]+--format openflare-artifact/)
  assert.match(buildOf, /of artifact verify --json --/)
  assert.doesNotMatch(buildOf, /latest|download\.github|releases\/download/)
})

test('runner image has node, git, docker CLI and trusted of, but no compose plugin', () => {
  for (const marker of [
    'FROM ${NODE_IMAGE}',
    'apt-get install -y --no-install-recommends ca-certificates git',
    'COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker',
    'COPY --from=of-build /out/of /usr/local/bin/of',
    'GIT_RUNNER_OF_BIN=/usr/local/bin/of',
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
