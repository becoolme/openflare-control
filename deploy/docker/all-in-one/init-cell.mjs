// All-in-one cell bootstrap — runs once inside the plane image (as root)
// before the cell stack starts. It provisions the cell + its pull token,
// renders the four service configs with the signing key/cell id, and
// seeds the shared secrets and directories on the cell-run volume.
// Idempotent: existing files are never overwritten (no silent rotation).

import { readFile, mkdir, chown, chmod } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { renderClientIpTemplate, trustedCidrsWithEdgeRouter } from './client-ip-config.mjs'
import { renderScaleZeroTemplate } from './scale-zero-config.mjs'
import { fileUsable, writeFileAtomic, writeOnce } from './atomic-write.mjs'
import {
  CONTAINER_AGENT_DIRS,
  cellIngressEndpoint,
  containersSettings,
  renderContainersCellController,
  renderContainersOfHost,
  renderStandaloneCellController,
  standaloneSettings,
  renderStandaloneOfHost,
} from './containers-config.mjs'

const PLANE_URL = process.env.PLANE_URL ?? 'http://plane:8787'
// M9: compose secrets arrive as `<NAME>_FILE`; fall back to the env name.
const secret = (name) => {
  const file = process.env[`${name}_FILE`]
  if (file) {
    const value = readFileSync(file, 'utf8').trim()
    if (!value) throw new Error(`${name}_FILE is empty`)
    return value
  }
  return process.env[name]
}
const ADMIN = secret('PLANE_ADMIN_TOKEN')
const CELL = process.env.OF_CELL_ID ?? 'local'
const R2_BUCKET = process.env.OF_R2_BUCKET ?? 'of-r2'
// Traefik plus the pinned cell-router: tenant requests reach of-host through
// both, and of-host only believes forwarded client identity from trusted peers.
// The compose file always passes OF_CELL_ROUTER_IP (the same value it pins on
// cell-router), so there is no second default to keep in sync here.
const CIDR = trustedCidrsWithEdgeRouter(
  process.env.OF_TRUSTED_CIDR ?? '172.31.42.250/32',
  process.env.OF_CELL_ROUTER_IP ?? ''
)
const EDGE_MODE = process.env.OPENFLARE_CLOUDFLARE_EDGE_MODE ?? 'dns-only'
const CLOUDFLARE_EDGE_CIDRS = process.env.OPENFLARE_TRAEFIK_TRUSTED_IPS ?? ''
const SCALE_TO_ZERO = process.env.OPENFLARE_SCALE_TO_ZERO ?? ''
const SCALE_TO_ZERO_IDLE_MS = process.env.OPENFLARE_SCALE_TO_ZERO_IDLE_MS ?? ''
const OF_UID = 10001
const OF_GID = 10001
const RUN = '/run/of'
const CONF_IN = '/init/config'
const CONF_OUT = '/etc/of'
const VECTORIZE_STORE = '/vectorize-data/store'
if (!ADMIN) throw new Error('PLANE_ADMIN_TOKEN is required')
// Opt-in Containers (docker-compose.all-in-one.containers.yml). Validated
// before any plane call so a bad interceptor reference fails cell-init
// without side effects. Disabled = byte-identical configs to the default.
const CONTAINERS = containersSettings()
// Opt-in Standalone containers (docker-compose.all-in-one.standalone-
// containers.yml); requires CONTAINERS. Disabled = no [standalone] table.
const STANDALONE = standaloneSettings(process.env, CONTAINERS)

const api = async (method, path, body) => {
  const res = await fetch(`${PLANE_URL}${path}`, {
    method,
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

// Plane boot runs the schema first; poll until it answers.
for (let i = 0; ; i++) {
  try {
    if ((await fetch(`${PLANE_URL}/healthz`)).ok) break
  } catch {
    // plane still booting — retry below
  }
  if (i > 120) throw new Error('plane healthz timed out')
  await new Promise((r) => setTimeout(r, 1000))
}

let r = await api('POST', '/api/v1/cells', { cellId: CELL })
if (r.status !== 201 && r.status !== 200) {
  throw new Error(`create cell ${CELL}: HTTP ${r.status}`)
}

// The signing public key derives from PLANE_SIGNING_SECRET via the same
// module the plane uses — no separate trust source to keep in sync.
const { resolvePlaneSigningKey } = await import('/app/dist/signing.js')
const key = resolvePlaneSigningKey(secret('PLANE_SIGNING_SECRET'))

// Secrets are materialized write-once through atomic-write.mjs:
// tmp + 0600 + fsync + rename + directory fsync, so a crash can never leave
// a truncated file at the final path. Files a pre-atomic bootstrap did
// leave truncated are treated as absent and rewritten (repair, not
// rotation — a truncated credential was never valid).

// Render the four configs: cell id + signing key + trusted proxy CIDR. The
// ingress client-IP mode is derived from the installer-persisted edge mode
// before the generic substitutions; corrupt combinations fail cell-init
// before an unbootable or silently wrong of-host config is written.
for (const name of ['of-host', 'of-provider', 'of-sql', 'cell-controller']) {
  let t = await readFile(`${CONF_IN}/${name}.toml`, 'utf8')
  if (name === 'of-host') {
    t = renderClientIpTemplate(t, {
      edgeMode: EDGE_MODE,
      trustedProxyCidr: CIDR,
      cloudflareCidrs: CLOUDFLARE_EDGE_CIDRS,
    })
    t = renderScaleZeroTemplate(t, {
      enabled: SCALE_TO_ZERO,
      idleMs: SCALE_TO_ZERO_IDLE_MS,
    })
    t = renderContainersOfHost(t, CONTAINERS)
    t = renderStandaloneOfHost(t, STANDALONE)
  }
  if (name === 'cell-controller') {
    t = renderContainersCellController(t, CONTAINERS)
    t = renderStandaloneCellController(t, STANDALONE)
  }
  t = t
    .replaceAll('__CONTROL_PLANE_URL__', 'http://127.0.0.1:8787')
    .replaceAll('__ALLOW_INSECURE_HTTP__', 'true')
    .replaceAll('__CELL_ID__', CELL)
    .replaceAll('__KEY_ID__', key.keyId)
    .replaceAll('__PUBKEY__', key.publicKey)
    .replaceAll('__TRUSTED_CIDR__', CIDR)
    .replaceAll('__R2_BUCKET__', R2_BUCKET)
  // Atomic like the secrets below: an interrupted re-run (upgrade path,
  // services already up) must never expose a half-rendered config.
  // Root-owned 0644 matches the previous plain write — the of-* services
  // read these as uid 10001.
  await writeFileAtomic(`${CONF_OUT}/${name}.toml`, t, { mode: 0o644 })
}

// Shared dirs + 0600 secrets + empty render-inputs seeds (honest
// "nothing yet" — the controller's first pull overwrites them).
for (const d of ['secrets', 'pod-delivery', 'render-inputs', 'listeners']) {
  await mkdir(`${RUN}/${d}`, { recursive: true, mode: 0o700 })
  await chown(`${RUN}/${d}`, OF_UID, OF_GID)
}
// The controller opens the host object store through a read-only mount.
// Create its root before either reader or lazy host placement initialization
// can race on a fresh volume. Keep the volume's private host ownership.
for (const d of ['/host-data', '/host-data/objstore']) {
  await mkdir(d, { recursive: true, mode: 0o700 })
  await chown(d, OF_UID, OF_GID)
  await chmod(d, 0o700)
}
// Vectorize's provider-owned sqlite-vec store. The volume root itself stays
// root-managed; only this child is handed to uid 10001, at the 0700 data-root
// convention the provider and the purge executor share.
await mkdir(VECTORIZE_STORE, { recursive: true, mode: 0o700 })
await chown(VECTORIZE_STORE, OF_UID, OF_GID)
await chmod(VECTORIZE_STORE, 0o700)
// Container-agent handoff dirs, shared by of-host and the supervisor (both
// uid 10001) on the cell-container-agent volume. The supervisor requires
// them to exist and be private; it never creates them itself.
if (CONTAINERS.enabled) {
  for (const d of Object.values(CONTAINER_AGENT_DIRS)) {
    await mkdir(d, { recursive: true, mode: 0o700 })
    await chown(d, OF_UID, OF_GID)
  }
}
// Standalone runner dirs (uid 10001 for cell-controller, runner and of-host
// alike). Delivery dir: assignment.json/status.json, private. Runtime dir:
// the runner's per-tenant socket tree, traversable by of-host's group.
if (STANDALONE.enabled) {
  await mkdir(STANDALONE.deliveryDir, { recursive: true, mode: 0o700 })
  await chown(STANDALONE.deliveryDir, OF_UID, OF_GID)
  await mkdir(STANDALONE.runtimeDir, { recursive: true, mode: 0o750 })
  await chown(STANDALONE.runtimeDir, OF_UID, OF_GID)
  // Gateway map (runner writes, gateway reads) and per-network ingress
  // sockets (of-host binds, gateway connects): same uid/gid, group-only.
  // Public TCP map (runner writes, of-tcp-ingress reads) and the ingress's
  // listener status (ingress writes, runner reads): created even while public
  // TCP is off, so turning it on needs no new volume or permission fix-up.
  for (const d of [
    STANDALONE.gatewayMapDir,
    STANDALONE.networkIngressDir,
    STANDALONE.publicTcpDir,
    STANDALONE.publicTcpStatusDir,
  ]) {
    await mkdir(d, { recursive: true, mode: 0o750 })
    await chown(d, OF_UID, OF_GID)
  }
}
// Worker TCP routes: of-host binds per-port sockets and writes
// public-tcp.json here; worker-tcp-ingress reads the map and writes its
// listener status. Created even while the feature is off (empty dirs, no
// listener), so turning it on needs no new volume or permission fix-up.
for (const d of ['/run/openflare/worker-tcp', '/run/openflare/worker-tcp-status']) {
  await mkdir(d, { recursive: true, mode: 0o750 })
  await chown(d, OF_UID, OF_GID)
}
// Plane cell tokens are randomBytes(32) hex (64 chars) plus this file's
// trailing newline — 65 bytes on disk. Anything shorter is a truncated
// write left by a pre-atomic bootstrap, never a valid credential, so the
// floor treats it as absent and the re-issue below self-heals. Re-issuing
// rotates the credential server-side, which is exactly right here: a cell
// without its plaintext token has no working credential to preserve.
const CELL_TOKEN_MIN_BYTES = 65
const cellTokenPath = `${RUN}/secrets/cell-token`
if (!(await fileUsable(cellTokenPath, CELL_TOKEN_MIN_BYTES))) {
  r = await api('POST', `/api/v1/cells/${CELL}/token`)
  if (r.status !== 201 || !r.body?.data?.token) {
    throw new Error(`issue cell token: HTTP ${r.status}`)
  }
  await writeFileAtomic(cellTokenPath, `${r.body.data.token}\n`, {
    mode: 0o600,
    uid: OF_UID,
    gid: OF_GID,
  })
}
for (const s of ['of-sql-auth-secret', 'of-sql-bookmark-secret', 'cursor-secret']) {
  // 64 hex chars + newline = 65 bytes; the writeOnce default floor is the
  // content's exact length, so truncated files are rewritten and complete
  // ones are never rotated.
  await writeOnce(`${RUN}/secrets/${s}`, `${randomBytes(32).toString('hex')}\n`, {
    mode: 0o600,
    uid: OF_UID,
    gid: OF_GID,
  })
}
for (const f of ['render-inputs.json', 'pg-credentials.json']) {
  // minBytes 1, not the seed length: after the controller's first pull
  // these files are controller-owned and their shape/size is the
  // controller's contract — only a zero-byte file is unambiguously a
  // crash artifact that no valid controller content could ever produce.
  await writeOnce(`${RUN}/render-inputs/${f}`, '{"vars":{},"secrets":{}}', {
    mode: 0o600,
    uid: OF_UID,
    gid: OF_GID,
    minBytes: 1,
  })
}

// ---- multi-server edge wiring -------------------------------------------
// The tenant wildcard no longer terminates on of-host directly: Traefik
// forwards to the cell-router, which resolves worker hostname -> cell ->
// endpoint through the plane's route index. That makes single-node and
// multi-node the same topology, so this bootstrap must (a) publish the
// local cell's ingress endpoint into the registry and (b) mint the edge
// token the router authenticates with. Both are idempotent: the endpoint
// PUT is an upsert of static truth, and the token file is write-once with
// the same truncated-write repair semantics as the cell token above.
// OF_CELL_ENDPOINT overrides the registered ingress address — used by the
// multi-node test lane, where a second cell stack shares the project and
// its of-host is a distinct service name. Production composition never
// sets it: the default is the local of-host (or the containers host
// gateway when that overlay is on).
r = await api('PUT', `/api/v1/cells/${CELL}/endpoint`, {
  endpoints: [process.env.OF_CELL_ENDPOINT ?? cellIngressEndpoint(CONTAINERS)],
})
if (r.status !== 200) {
  throw new Error(`register cell endpoint: HTTP ${r.status}`)
}
const EDGE_DIR = process.env.EDGE_SECRET_DIR ?? '/run/edge'
// Fixed group shared with cell-router (compose group_add). The directory is
// traversable only by root and this group; the token stays non-world-readable.
const EDGE_TOKEN_GID = 10004
await mkdir(EDGE_DIR, { recursive: true, mode: 0o750 })
await chown(EDGE_DIR, 0, EDGE_TOKEN_GID)
await chmod(EDGE_DIR, 0o750)
const edgeTokenPath = `${EDGE_DIR}/edge-token`
if (!(await fileUsable(edgeTokenPath, CELL_TOKEN_MIN_BYTES))) {
  r = await api('POST', '/api/v1/edge/tokens')
  if (r.status !== 201 || !r.body?.data?.token) {
    throw new Error(`issue edge token: HTTP ${r.status}`)
  }
  await writeFileAtomic(edgeTokenPath, `${r.body.data.token}\n`, {
    mode: 0o640,
    uid: 0,
    gid: EDGE_TOKEN_GID,
  })
} else {
  // Upgrade path: repair ownership/mode of an existing token without
  // rotating it so the unprivileged router can read the same secret.
  await chown(edgeTokenPath, 0, EDGE_TOKEN_GID)
  await chmod(edgeTokenPath, 0o640)
}
console.log(`all-in-one init: cell ${CELL} ready (key ${key.keyId})`)
