// install-node.sh regression contracts. The probe pipeline rests on exact
// curl semantics that a previous version got wrong in two compounding ways
// (curl -f + -w + `|| echo` concatenation made every outcome — wrong token,
// unreachable plane — fall into the success branch). Pin both the script
// shape and the curl behavior it relies on so the combination cannot creep
// back.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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

// Regression coverage for the remote-node wildcard-ingress finding: the
// installer used to default OF_BIND to 0.0.0.0, publishing plaintext
// tenant ingress on every interface and bypassing the Traefik edge. The
// bind gate runs before root/docker preflight, the plane probe, and any
// filesystem write, so these runs refuse (or pass the gate and die at a
// later, unrelated check against the unreachable dummy plane) without
// touching the host — no deployed endpoint, no root, no containers.
const installerEnv = {
  ...process.env,
  OF_CELL_ID: 'cell-bind-test',
  OF_CELL_TOKEN: 'a'.repeat(64),
  OF_SIGNING_KEY_ID: 'bind-test-key',
  OF_SIGNING_PUBLIC_KEY: 'bind-test-public-key',
}
const BASE_ARGS = ['--plane-url', 'https://127.0.0.1:9', '--trusted-cidr', '203.0.113.10/32']
const runInstaller = (args) =>
  spawnSync('bash', [join(root, 'scripts/install-node.sh'), ...args], {
    encoding: 'utf8',
    timeout: 20000,
    env: installerEnv,
  })

test('no wildcard ingress bind by default in the installer or the node compose', () => {
  const compose = readFileSync(join(root, 'deploy/docker/node/docker-compose.yml'), 'utf8')
  assert.doesNotMatch(script, /OF_BIND='0\.0\.0\.0'/, 'installer default must not be the wildcard')
  assert.doesNotMatch(compose, /OF_BIND:-0\.0\.0\.0/, 'compose fallback must not be the wildcard')
  assert.match(
    compose,
    /\$\{OF_BIND:\?set OF_BIND/,
    'compose must require OF_BIND (render fails closed) instead of falling back'
  )
  assert.match(script, /--allow-wildcard-bind\) ALLOW_WILDCARD_BIND=1/)
  assert.match(script, /refusing wildcard ingress bind/)
  assert.ok(
    script.includes('${TRUSTED_CIDR%%/*}'),
    'detection must key off the route to the trusted CIDR (the interface facing the management node)'
  )
  assert.match(script, /route get/)
})

test('a wildcard --bind is refused before preflight, probe, or any host change', () => {
  for (const bind of ['0.0.0.0', '::', '[::]']) {
    const r = runInstaller([...BASE_ARGS, '--bind', bind])
    assert.equal(r.status, 1, `--bind ${bind}: ${r.stderr}`)
    assert.match(
      r.stderr,
      /refusing wildcard ingress bind/,
      `--bind ${bind} must hit the bind gate`
    )
    assert.match(r.stderr, /--allow-wildcard-bind/, 'refusal must name the explicit opt-in')
    assert.doesNotMatch(
      r.stderr,
      /must run as root|probing/,
      'gate must run before preflight/probe'
    )
  }
})

test('a malformed --bind (CIDR, port, or unbracketed IPv6) is refused at the bind gate', () => {
  for (const bind of ['192.0.2.10/32', '192.0.2.10:8080', '2001:db8::1']) {
    const r = runInstaller([...BASE_ARGS, '--bind', bind])
    assert.equal(r.status, 1, `--bind ${bind}: ${r.stderr}`)
    assert.match(r.stderr, /invalid bind address/, `--bind ${bind}`)
    assert.doesNotMatch(
      r.stderr,
      /must run as root|probing/,
      'gate must run before preflight/probe'
    )
  }
})

test('a specific --bind, or a wildcard with the explicit opt-in, passes the bind gate', () => {
  for (const args of [
    ['--bind', '192.0.2.10'],
    ['--bind', '[2001:db8::1]'],
    ['--bind', '0.0.0.0', '--allow-wildcard-bind'],
  ]) {
    const r = runInstaller([...BASE_ARGS, ...args])
    // The dummy plane is unreachable, so the run still dies — but at a
    // later check (root/docker/node/probe), never at the bind gate.
    assert.equal(r.status, 1, `${args.join(' ')}: ${r.stderr}`)
    assert.doesNotMatch(
      r.stderr,
      /refusing wildcard ingress bind|--bind is required|invalid bind address/
    )
  }
})

test('omitting --bind detects a specific interface or refuses — it never defaults to wildcard', () => {
  const configRoot = mkdtempSync(join(tmpdir(), 'openflare-node-bind-test-'))
  let r
  try {
    r = runInstaller([...BASE_ARGS, '--config-root', configRoot])
  } finally {
    rmSync(configRoot, { recursive: true, force: true })
  }
  assert.equal(r.status, 1, r.stderr)
  assert.doesNotMatch(
    r.stderr,
    /refusing wildcard|publishes on 0\.0\.0\.0|publishes on \[::\]/,
    'the no-bind path must never resolve to a wildcard bind'
  )
  assert.ok(
    /--bind is required: could not detect|tenant ingress publishes on|must run as root|docker|node >= 20|plane/.test(
      r.stderr
    ),
    `expected detection-refusal or a later gate, got: ${r.stderr}`
  )
})

test('a persisted OF_BIND in .env is gated too: legacy wildcard refuses, specific bind needs no detection', () => {
  const configRoot = mkdtempSync(join(tmpdir(), 'openflare-node-persisted-bind-'))
  try {
    // A node installed before this fix carries OF_BIND=0.0.0.0 in .env.
    // Re-running with a safe --bind must not wave it through: the
    // persisted value wins (write-once contract) and hits the same gate.
    writeFileSync(join(configRoot, '.env'), 'OF_BIND=0.0.0.0\n')
    const legacy = runInstaller([...BASE_ARGS, '--config-root', configRoot, '--bind', '192.0.2.10'])
    assert.equal(legacy.status, 1, legacy.stderr)
    assert.match(legacy.stderr, /refusing wildcard ingress bind/)
    assert.doesNotMatch(legacy.stderr, /must run as root|probing/)

    // A persisted specific bind is honored as-is, with no detection
    // needed (this host may have no `ip` tool to detect with).
    writeFileSync(join(configRoot, '.env'), 'OF_BIND=192.0.2.10\n')
    const persisted = runInstaller([...BASE_ARGS, '--config-root', configRoot])
    assert.equal(persisted.status, 1, persisted.stderr)
    assert.doesNotMatch(
      persisted.stderr,
      /refusing wildcard|--bind is required: could not detect|invalid bind address/
    )
  } finally {
    rmSync(configRoot, { recursive: true, force: true })
  }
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

test('write_once_file creates secrets with restrictive permissions at creation time', () => {
  // Regression harness for the permissive-window race: the tmp file name is
  // predictable (.tmp.<pid>), so the secret must never exist in a file that
  // the inherited umask leaves world-readable, not even for the microsecond
  // before a post-write chmod. Proving that means disabling chmod entirely —
  // if the implementation still relied on the post-write fix-up, the file
  // would remain 0644 under an ambient umask 022 and the test catches it.
  const fnMatch = script.match(/write_once_file\(\) \{[^]*?\n\}/)
  assert.ok(fnMatch, 'write_once_file definition not found in install-node.sh')
  const probe = spawnSync(
    'bash',
    [
      '-c',
      [
        'umask 022',
        'chmod() { :; }', // neutralize the post-write fix-up
        'chown() { :; }',
        fnMatch[0],
        'write_once_file "$1" "cell-token-secret"',
        // GNU stat (Linux CI) first, BSD stat (macOS) as the fallback.
        'stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"',
        'cat "$1"',
      ].join('\n'),
      'probe',
      join(root, 'scripts/test/.tmp-write-once-probe'),
    ],
    { encoding: 'utf8' }
  )
  try {
    assert.equal(probe.status, 0, probe.stderr)
    const [mode, content] = probe.stdout.trim().split('\n')
    assert.equal(mode, '600', 'secret file must be 0600 at creation, before any post-write chmod')
    assert.equal(content, 'cell-token-secret')
  } finally {
    spawnSync('rm', ['-f', join(root, 'scripts/test/.tmp-write-once-probe')])
  }
})

test('the secrets directory is locked down before any secret file is written', () => {
  const layout = script.indexOf('mkdir -p "${CONFIG_ROOT}/run/secrets"')
  const lockdown = script.indexOf('chmod 700 "${CONFIG_ROOT}/run/secrets"')
  const firstWrite = script.indexOf('write_once_file "${CONFIG_ROOT}/run/secrets/cell-token"')
  assert.ok(layout !== -1 && lockdown !== -1 && firstWrite !== -1, 'layout lines missing')
  assert.ok(
    layout < lockdown && lockdown < firstWrite,
    'chmod 700 on run/secrets must sit between the mkdir and the first secret write'
  )
})

test('shared run dirs get the same 0700 mode as the all-in-one init-cell', () => {
  // cell-controller validates [[pods]].dir (run/pod-delivery) as 0700 at
  // config time and exits otherwise; a bare mkdir -p leaves 0755 and the
  // remote node's controller crash-loops right after install.
  const initCell = readFileSync(join(root, 'deploy/docker/all-in-one/init-cell.mjs'), 'utf8')
  const shared = initCell.match(
    /for \(const d of \[([^\]]*)\]\) \{\n\s*await mkdir\(`\$\{RUN\}\/\$\{d\}`, \{ recursive: true, mode: 0o700 \}\)/
  )
  assert.ok(shared, 'init-cell shared run dir loop not found')
  const dirs = [...shared[1].matchAll(/'([^']+)'/g)].map((m) => m[1])
  assert.ok(dirs.includes('pod-delivery'), `unexpected init-cell run dirs: ${dirs}`)
  const chmods = script
    .replace(/\\\n\s*/g, ' ')
    .split('\n')
    .filter((l) => l.startsWith('chmod 700 '))
    .join(' ')
  for (const d of dirs) {
    assert.ok(
      chmods.includes(`"\${CONFIG_ROOT}/run/${d}"`),
      `install-node.sh must chmod 700 run/${d}`
    )
  }
})

test('the object store root exists at 0700 before the first boot, as in init-cell', () => {
  const initCell = readFileSync(join(root, 'deploy/docker/all-in-one/init-cell.mjs'), 'utf8')
  assert.match(initCell, /for \(const d of \['\/host-data', '\/host-data\/objstore'\]\)/)
  assert.match(script, /^mkdir -p "\$\{CONFIG_ROOT\}\/data\/objstore"$/m)
  assert.match(script, /^chmod 700 "\$\{CONFIG_ROOT\}\/data" "\$\{CONFIG_ROOT\}\/data\/objstore"$/m)
})

test('both node scripts are bash-clean', () => {
  for (const s of ['scripts/install-node.sh', 'scripts/enroll-node.sh']) {
    const result = spawnSync('bash', ['-n', join(root, s)], { encoding: 'utf8' })
    assert.equal(result.status, 0, `${s}: ${result.stderr}`)
  }
})

test('--with-updater opts into the update profile and persists it', () => {
  assert.match(script, /--with-updater\) WITH_UPDATER=1/)
  assert.match(script, /persist_env COMPOSE_PROFILES update/)
  assert.match(script, /COMPOSE_PROFILE_ARGS=\(--profile update\)/)
  assert.match(script, /updater-state/)
  assert.match(
    script,
    /docker compose -p "\$NODE_COMPOSE_PROJECT" "\$\{COMPOSE_PROFILE_ARGS\[@\]\}"/
  )
})

test('the compose project name is pinned in .env and every installer compose call uses it', () => {
  assert.match(script, /persist_env COMPOSE_PROJECT_NAME "\$NODE_COMPOSE_PROJECT"/)
  assert.match(script, /\^\[a-z0-9\]\[a-z0-9_-\]\*\$/)
  const composeCalls = script
    .split('\n')
    .filter(
      (line) =>
        /^\s*(?:[A-Z_]+="[^"]*"\s+)*docker compose /.test(line) || /\$\(docker compose /.test(line)
    )
    .filter((line) => !line.includes('docker compose version'))
  assert.ok(composeCalls.length >= 4, 'expected the pull/up/ps/logs compose calls')
  for (const line of composeCalls) {
    assert.match(line, /docker compose -p "\$NODE_COMPOSE_PROJECT" /, line)
  }
  // The fallback derivation reproduces compose's own directory-name
  // normalization, so re-running on a node installed before the pin keeps
  // the existing project instead of creating a second stack.
  const derive = /NODE_COMPOSE_PROJECT="\$\(basename "\$CONFIG_ROOT" (\|[^)]*)\)"/.exec(script)
  assert.ok(derive, 'basename derivation not found')
  for (const [configRoot, expected] of [
    ['/var/lib/openflare-node', 'openflare-node'],
    ['/srv/OpenFlare.Node_2/', 'openflarenode_2'],
    ['/data/-edge', 'edge'],
  ]) {
    const result = spawnSync('bash', ['-c', `basename "$1" ${derive[1]}`, 'derive', configRoot], {
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, expected)
  }
})

// --plane-ca: a private plane CA only ever adds a trust anchor. The gate
// runs before root/docker preflight and the probe, like the bind gate, so
// these runs never touch the host.
const hasOpenssl = spawnSync('openssl', ['version'], { encoding: 'utf8' }).status === 0

test('--plane-ca is wired as an added trust anchor, never a verification bypass', () => {
  assert.match(script, /--plane-ca\) PLANE_CA="\$\{2:-\}"; shift 2 ;;/)
  assert.match(script, /probe_plane --cacert "\$PLANE_CA"/)
  assert.match(script, /persist_env OF_TLS_EXTRA_CA_FILE \/etc\/of\/plane-ca\.pem/)
  assert.match(script, /PLANE_CA_DEST="\$\{CONFIG_ROOT\}\/config\/plane-ca\.pem"/)
  // No path in the installer may switch TLS verification off.
  assert.doesNotMatch(script, /curl[^\n]*(?:\s-k\b|--insecure)/)
  const compose = readFileSync(join(root, 'deploy/docker/node/docker-compose.yml'), 'utf8')
  assert.doesNotMatch(compose, /NODE_TLS_REJECT_UNAUTHORIZED/)
})

test('--plane-ca refuses a missing file, a private key, or a non-certificate before any host change', () => {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-node-plane-ca-'))
  try {
    const key = join(dir, 'key.pem')
    writeFileSync(
      key,
      '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n'
    )
    const junk = join(dir, 'junk.pem')
    writeFileSync(junk, 'not a certificate\n')
    for (const [file, message] of [
      [join(dir, 'missing.pem'), /not a readable file/],
      [key, /contains a private key/],
      [junk, /no PEM CERTIFICATE block/],
    ]) {
      const r = runInstaller([...BASE_ARGS, '--bind', '192.0.2.10', '--plane-ca', file])
      assert.equal(r.status, 1, r.stderr)
      assert.match(r.stderr, message)
      assert.doesNotMatch(
        r.stderr,
        /must run as root|probing/,
        'gate must run before preflight/probe'
      )
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test(
  '--plane-ca accepts a CA certificate and moves on to the later checks',
  { skip: !hasOpenssl && 'openssl unavailable' },
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'openflare-node-plane-ca-'))
    try {
      const ca = join(dir, 'plane-ca.pem')
      const made = spawnSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'ec',
          '-pkeyopt',
          'ec_paramgen_curve:prime256v1',
          '-nodes',
          '-keyout',
          join(dir, 'ca.key'),
          '-out',
          ca,
          '-days',
          '1',
          '-subj',
          '/CN=openflare test plane CA',
          '-addext',
          'basicConstraints=critical,CA:TRUE',
        ],
        { encoding: 'utf8' }
      )
      assert.equal(made.status, 0, made.stderr)
      const r = runInstaller([...BASE_ARGS, '--bind', '192.0.2.10', '--plane-ca', ca])
      // The dummy plane is unreachable, so the run still dies — at a later
      // check, never at the CA gate.
      assert.equal(r.status, 1, r.stderr)
      assert.doesNotMatch(r.stderr, /--plane-ca/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
)
