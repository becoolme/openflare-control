import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseToml } from 'smol-toml'

/**
 * Operator enrollment chain end-to-end at the API level: enroll-node.sh is
 * a thin wrapper over the plane admin API, and its output is the input
 * contract of install-node.sh (via install-node-render.mjs). Nothing else
 * exercises that chain — the plane tests hit the endpoints directly, the
 * render golden tests use fixture credentials, and a real node install
 * needs a second machine. A drift in any of the four joins (script → admin
 * API, script output shape, token → cell pull auth, exports → renderer
 * inputs) silently breaks remote-node provisioning while every individual
 * test stays green.
 *
 * What this proves, in order, against the live all-in-one plane:
 *   1. enroll-node.sh runs clean against the real API and emits the exact
 *      four exports install-node.sh consumes
 *   2. the cell/endpoint/key state the script reports is what the plane
 *      actually stored (cross-checked through the admin API, not the
 *      script's own output)
 *   3. the minted token authenticates the cell pull API — the same probe
 *      install-node.sh performs — and a wrong-token negative fails closed
 *   4. the exports feed install-node-render.mjs unchanged and produce
 *      placeholder-free, TOML-valid configs carrying the cell identity —
 *      the enroll → render contract the operator copies between machines
 *
 * The two halves deliberately out of scope: docker/OS preflight (needs a
 * real host) and the compose project actually pulling (the node stack —
 * separate lane concern).
 */
export async function verifyEnrollNode({ api, plane, adminToken, localCell, name }) {
  const cell = 'enr-' + name
  const endpoint = 'of-host:9999' // routable shape; never dialed in this module

  // 1. Run the real script against the real plane.
  const stdout = execFileSync('bash', ['scripts/enroll-node.sh', cell, endpoint], {
    encoding: 'utf8',
    env: { ...process.env, PLANE_URL: plane, PLANE_ADMIN_TOKEN: adminToken },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  // 2. Parse the export block exactly the way an operator's shell would.
  const exports_ = {}
  for (const line of stdout.split('\n')) {
    const m = line.match(
      /^export (OF_CELL_ID|OF_CELL_TOKEN|OF_SIGNING_KEY_ID|OF_SIGNING_PUBLIC_KEY)='(.*)'$/
    )
    if (m) exports_[m[1]] = m[2]
  }
  assert.equal(exports_.OF_CELL_ID, cell, 'export block must carry the enrolled cell id')
  assert.match(
    exports_.OF_CELL_TOKEN ?? '',
    /^[0-9a-f]{64}$/,
    'OF_CELL_TOKEN must be exactly 64 hex chars — install-node.sh validates this shape'
  )
  assert.ok(exports_.OF_SIGNING_KEY_ID, 'OF_SIGNING_KEY_ID missing from export block')
  assert.ok(exports_.OF_SIGNING_PUBLIC_KEY, 'OF_SIGNING_PUBLIC_KEY missing from export block')

  // 3. Cross-check the plane's actual state — never trust the script's own
  //    output as the only witness.
  const detail = await api('GET', `/api/v1/cells/${cell}`)
  assert.equal(detail.status, 200, `cell ${cell} missing after enrollment`)
  assert.deepEqual(
    detail.body.data.endpoints,
    [endpoint],
    'registered endpoints must round-trip through the admin API'
  )
  const info = await api('GET', '/api/v1/enrollment-info')
  assert.equal(info.body.data.signingKeyId, exports_.OF_SIGNING_KEY_ID)
  assert.equal(info.body.data.signingPublicKey, exports_.OF_SIGNING_PUBLIC_KEY)

  // 4. The minted credential against the cell pull API — install-node.sh's
  //    preflight probe, verified here without the node. The desired-state
  //    GET of a cell with no published snapshot answers 404 (documented as
  //    healthy in the installer's probe case analysis); 401/403 is the
  //    failure shape.
  const pull = await fetch(`${plane}/api/internal/clusters/${cell}/of/desired`, {
    headers: { authorization: `Bearer ${exports_.OF_CELL_TOKEN}` },
  })
  assert.ok(
    pull.status === 404 || (pull.status >= 200 && pull.status < 300),
    `cell token rejected by the pull API: HTTP ${pull.status}`
  )
  const wrong = await fetch(`${plane}/api/internal/clusters/${cell}/of/desired`, {
    headers: { authorization: `Bearer ${'0'.repeat(64)}` },
  })
  assert.equal(wrong.status, 401, 'a wrong token must fail closed')
  // And the scoping invariant: the token must not authenticate a DIFFERENT
  // cell — one leaked node credential must not read other cells' secrets.
  // Probe the lane's own local cell, which HAS a valid token of its own:
  // a 401 here is the per-cell check itself, not an unknown-cell artifact.
  const cross = await fetch(`${plane}/api/internal/clusters/${localCell}/of/desired`, {
    headers: { authorization: `Bearer ${exports_.OF_CELL_TOKEN}` },
  })
  assert.equal(cross.status, 401, 'cell tokens are per-cell scoped')

  // 5. Feed the exports into the renderer exactly as install-node.sh does.
  const outDir = mkdtempSync(join(tmpdir(), 'openflare-enroll-render-'))
  execFileSync('node', ['scripts/install-node-render.mjs'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      OF_CELL_ID: exports_.OF_CELL_ID,
      OF_SIGNING_KEY_ID: exports_.OF_SIGNING_KEY_ID,
      OF_SIGNING_PUBLIC_KEY: exports_.OF_SIGNING_PUBLIC_KEY,
      NODE_PLANE_URL: 'https://plane.example.com',
      NODE_TRUSTED_CIDRS: '203.0.113.10/32,172.31.42.250/32',
      NODE_TEMPLATE_DIR: join(process.cwd(), 'deploy/docker/all-in-one/config'),
      NODE_OUT_DIR: outDir,
      OPENFLARE_CLOUDFLARE_EDGE_MODE: 'dns-only',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  assert.deepEqual(
    readdirSync(outDir).sort(),
    ['cell-controller.toml', 'of-host.toml', 'of-provider.toml', 'of-sql.toml'].sort(),
    'the renderer must produce exactly the four cell configs'
  )
  for (const file of readdirSync(outDir)) {
    const rendered = readFileSync(join(outDir, file), 'utf8')
    assert.equal(rendered.match(/__[A-Z0-9_]+__/), null, `${file}: unresolved placeholders`)
    // Placeholder-free is not enough: a raw env substitution can leave
    // `key = ` behind. Parse the way the cell binaries will.
    assert.doesNotThrow(() => parseToml(rendered), `${file}: rendered config is not valid TOML`)
  }
  const { scaleToZero } = /** @type {any} */ (
    parseToml(readFileSync(join(outDir, 'of-host.toml'), 'utf8'))
  )
  assert.equal(typeof scaleToZero?.enabled, 'boolean', 'of-host scaleToZero.enabled must be a bool')
  assert.ok(Number.isInteger(scaleToZero.idleMs), 'of-host scaleToZero.idleMs must be an integer')
  // Cell identity lands only in the templates that carry it: of-sql.toml is
  // identity-free by design (a stateless query engine keyed by auth secrets,
  // not cell id) — asserting it there is a false premise, as the first lane
  // run proved.
  for (const file of ['of-host.toml', 'of-provider.toml', 'cell-controller.toml']) {
    assert.ok(
      readFileSync(join(outDir, file), 'utf8').includes(cell),
      `${file} does not carry the enrolled cell id`
    )
  }
  const hostToml = readFileSync(join(outDir, 'of-host.toml'), 'utf8')
  assert.ok(
    hostToml.includes(exports_.OF_SIGNING_KEY_ID) &&
      hostToml.includes(exports_.OF_SIGNING_PUBLIC_KEY),
    'of-host.toml must carry the enrollment signing material'
  )

  console.log('enroll-node: script output + per-cell token scoping + render chain OK')
}
