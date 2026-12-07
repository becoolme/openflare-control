// install-node rendering helper — substitutes the all-in-one config
// templates for a REMOTE cell. Unlike init-cell.mjs (which runs in-cluster
// against a loopback plane forwarder), this renders the plane's HTTPS URL
// into control_plane_url/bundle/asset baseUrls, because remote nodes speak
// TLS to the management plane directly. The client-IP trust section goes
// through the same renderClientIpTemplate as the all-in-one so the two
// paths can never drift apart in validation strictness.
//
// Inputs arrive as environment variables (validated by install-node.sh
// before this runs — fail-fast here is defense in depth, not the contract):
//   OF_CELL_ID OF_SIGNING_KEY_ID OF_SIGNING_PUBLIC_KEY
//   NODE_PLANE_URL            — https URL of the plane's internal API.
//                               A loopback http URL (127.0.0.1/[::1]/localhost)
//                               is also accepted: it never leaves the host,
//                               which is how the all-in-one's own plane-loopback
//                               forwarder legitimately reaches the plane — and
//                               how compose-harness nodes do. Anything else
//                               plaintext is refused.
//   NODE_TRUSTED_CIDRS        — comma-separated proxy trust list
//   OPENFLARE_CLOUDFLARE_EDGE_MODE / OPENFLARE_TRAEFIK_TRUSTED_IPS
//   OPENFLARE_SCALE_TO_ZERO / OPENFLARE_SCALE_TO_ZERO_IDLE_MS
//                             — optional, same contract/defaults as init-cell
//   OF_R2_BUCKET             — optional, default of-r2
//   NODE_TEMPLATE_DIR NODE_OUT_DIR

import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { renderClientIpTemplate } from '../deploy/docker/all-in-one/client-ip-config.mjs'
import { renderScaleZeroTemplate } from '../deploy/docker/all-in-one/scale-zero-config.mjs'

const env = (name, fallback) => {
  const value = process.env[name]
  if (value === undefined || value === '') {
    if (fallback !== undefined) return fallback
    throw new Error(`${name} is required`)
  }
  return value
}

const CELL = env('OF_CELL_ID')
const KEY_ID = env('OF_SIGNING_KEY_ID')
const PUBKEY = env('OF_SIGNING_PUBLIC_KEY')
const PLANE_URL = env('NODE_PLANE_URL').replace(/\/+$/, '')
const TRUSTED_CIDRS = env('NODE_TRUSTED_CIDRS')
const EDGE_MODE = process.env.OPENFLARE_CLOUDFLARE_EDGE_MODE ?? 'dns-only'
const CF_CIDRS = process.env.OPENFLARE_TRAEFIK_TRUSTED_IPS ?? ''
const R2_BUCKET = process.env.OF_R2_BUCKET ?? 'of-r2'
const TEMPLATE_DIR = env('NODE_TEMPLATE_DIR')
const OUT_DIR = env('NODE_OUT_DIR')

// Remote nodes must never render insecure plane transport: the cell
// binaries fail closed on non-loopback http anyway, but catching it at
// render time turns a boot-looping node into an immediate operator error.
// The loopback exception accepts the same hosts of-host does
// (127.0.0.1, [::1], localhost): a loopback plane URL never
// leaves the machine's netns, so plaintext there is not insecure transport
// — it is the all-in-one plane-loopback pattern, which a remote node can
// legitimately reproduce with a local tunnel/forwarder. `allow_insecure_http`
// in the controller config follows the same verdict: true exactly for the
// loopback case, false for TLS.
// The host is compared exactly after URL parsing: a prefix match would let
// `http://localhost.evil.com` or `http://127.0.0.1.nip.io` through as
// "loopback" and ship a plaintext control plane to a remote host.
const LOOPBACK_HTTP_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost'])
function isLoopbackHttpUrl(raw) {
  let u
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  return (
    u.protocol === 'http:' &&
    u.username === '' &&
    u.password === '' &&
    LOOPBACK_HTTP_HOSTS.has(u.hostname)
  )
}
const isLoopbackHttp = isLoopbackHttpUrl(PLANE_URL)
if (!PLANE_URL.startsWith('https://') && !isLoopbackHttp) {
  throw new Error(
    `NODE_PLANE_URL must use https (got ${PLANE_URL}) — remote cells refuse plaintext non-loopback control planes`
  )
}
const ALLOW_INSECURE_HTTP = PLANE_URL.startsWith('http://') ? 'true' : 'false'

await mkdir(OUT_DIR, { recursive: true })

for (const name of ['of-host', 'of-provider', 'of-sql', 'cell-controller']) {
  let t = await readFile(`${TEMPLATE_DIR}/${name}.toml`, 'utf8')
  if (name === 'of-host') {
    t = renderClientIpTemplate(t, {
      edgeMode: EDGE_MODE,
      trustedProxyCidr: TRUSTED_CIDRS,
      cloudflareCidrs: CF_CIDRS,
    })
    // Same scale-to-zero contract as init-cell: unset means the compiled-in
    // defaults (on, 10 minutes), never empty/invalid TOML. Before this
    // substitution existed the renderer failed outright on the unresolved
    // placeholders — the node install path was broken on main.
    t = renderScaleZeroTemplate(t, {
      enabled: process.env.OPENFLARE_SCALE_TO_ZERO,
      idleMs: process.env.OPENFLARE_SCALE_TO_ZERO_IDLE_MS,
    })
  }
  t = t
    .replaceAll('__CONTROL_PLANE_URL__', PLANE_URL)
    .replaceAll('__ALLOW_INSECURE_HTTP__', ALLOW_INSECURE_HTTP)
    .replaceAll('__CELL_ID__', CELL)
    .replaceAll('__KEY_ID__', KEY_ID)
    .replaceAll('__PUBKEY__', PUBKEY)
    .replaceAll('__R2_BUCKET__', R2_BUCKET)
  const leftovers = t.match(/__[A-Z0-9_]+__/g)
  if (leftovers) {
    throw new Error(
      `${name}.toml: unresolved placeholders after rendering: ${[...new Set(leftovers)].join(', ')}`
    )
  }
  await writeFile(`${OUT_DIR}/${name}.toml`, t, { mode: 0o644 })
}
console.log(`install-node: rendered 4 configs for cell ${CELL} -> ${OUT_DIR}`)
