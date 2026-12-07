// install-node.sh regression contracts. The probe pipeline rests on exact
// curl semantics that a previous version got wrong in two compounding ways
// (curl -f + -w + `|| echo` concatenation made every outcome — wrong token,
// unreachable plane — fall into the success branch). Pin both the script
// shape and the curl behavior it relies on so the combination cannot creep
// back.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import http from 'node:http'

const root = new URL('../..', import.meta.url).pathname
const script = readFileSync(join(root, 'scripts/install-node.sh'), 'utf8')

test('the plane probe never combines -f with -w output capture', () => {
  const probeLine = script.split('\n').find((l) => l.includes('%{http_code}'))
  assert.ok(probeLine, 'probe line missing')
  assert.ok(!probeLine.includes('-f'), 'curl -f corrupts -w output capture on HTTP errors')
  assert.match(
    script,
    /\|\| true\)/,
    'probe must swallow exit status with || true, not append echo output'
  )
  assert.ok(
    !/\|\| echo '000'\)/.test(script),
    '`|| echo 000` concatenates onto the already-printed code'
  )
})

test('curl semantics the probe relies on: no -f means exact codes, 000 on transport failure', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(req.url === '/ok' ? 200 : 401)
    res.end('x')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  server.unref() // never keep the test process alive for the probe double
  const port = server.address().port
  // spawn, never spawnSync: a synchronous spawn blocks the event loop, and
  // the probe double above lives in THIS process — curl would wait out its
  // timeout against a server that can never answer.
  const probe = (url) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        'bash',
        [
          '-c',
          `p="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "${url}" 2>/dev/null || true)"; printf '%s' "\${p:-000}"`,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] }
      )
      let out = ''
      child.stdout.on('data', (c) => (out += c))
      child.on('close', () => resolve(out))
      child.on('error', reject)
    })
  assert.equal(await probe(`http://127.0.0.1:${port}/ok`), '200')
  assert.equal(
    await probe(`http://127.0.0.1:${port}/nope`),
    '401',
    'HTTP errors must surface as their exact code'
  )
  assert.equal(await probe('http://127.0.0.1:1/x'), '000', 'transport failure must be exactly 000')
  server.closeAllConnections?.()
  server.close()
})

test('the probe case analysis distinguishes unreachable, rejected, healthy, and broken planes', () => {
  assert.match(script, /000\) die "plane is unreachable/)
  assert.match(script, /401\|403\) die "plane rejected the cell token/)
  assert.match(script, /2\*\|404\) info "plane answered/)
  // anything else (5xx, garbage) must fail the install, not wave it through
  assert.match(script, /\*\) die "plane answered HTTP \$\{PROBE\}/)
})

test('OPENFLARE_NODE_ROOT and the ingress bind/port persist into .env for operator re-ups', () => {
  // Without this, a custom --config-root renders configs into the custom
  // tree while containers mount the DEFAULT /var/lib/openflare-node paths —
  // the node then boots an empty unprovisioned tree with no error.
  assert.match(script, /persist_env OPENFLARE_NODE_ROOT "\$CONFIG_ROOT"/)
  assert.match(script, /persist_env OF_BIND "\$OF_BIND"/)
  assert.match(script, /persist_env OF_PORT "\$OF_PORT"/)
  const compose = readFileSync(join(root, 'deploy/docker/node/docker-compose.yml'), 'utf8')
  assert.match(compose, /\$\{OPENFLARE_NODE_ROOT:-\/var\/lib\/openflare-node\}/)
})

test('enroll-node.sh warns that re-running rotates the cell credential', () => {
  const enroll = readFileSync(join(root, 'scripts/enroll-node.sh'), 'utf8')
  assert.match(enroll, /WARNING.*ROTATES/i)
})

test('node topology wires the same vectorize store into provider, purge executor, and installer layout', () => {
  assert.match(script, /vectorize-data\/store/)
  assert.ok(script.includes('"${CONFIG_ROOT}/vectorize-data"'), 'recursive uid handoff missing')
  const compose = readFileSync(join(root, 'deploy/docker/node/docker-compose.yml'), 'utf8')
  assert.equal(
    compose.match(/vectorize-data:\/vectorize-data/g)?.length,
    2,
    'cell-controller and of-provider must share the vectorize store mount'
  )
  const provider = readFileSync(
    join(root, 'deploy/docker/all-in-one/config/of-provider.toml'),
    'utf8'
  )
  const controller = readFileSync(
    join(root, 'deploy/docker/all-in-one/config/cell-controller.toml'),
    'utf8'
  )
  assert.match(provider, /\[vectorize\]\ndir = "\/vectorize-data\/store"/)
  assert.match(controller, /\[storage_purge\.vectorize\]\ndir = "\/vectorize-data\/store"/)
})

test('both node scripts are bash-clean', () => {
  for (const s of ['scripts/install-node.sh', 'scripts/enroll-node.sh']) {
    const result = spawnSync('bash', ['-n', join(root, s)], { encoding: 'utf8' })
    assert.equal(result.status, 0, `${s}: ${result.stderr}`)
  }
})
