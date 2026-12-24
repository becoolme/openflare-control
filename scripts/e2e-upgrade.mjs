#!/usr/bin/env node
// Previous-release upgrade e2e.
//
// Replays the path an operator actually takes: install a populated release,
// then upgrade it to the candidate release through the in-panel updater. The
// baseline and candidate are real published release tags (image tags plus
// release digest evidence); nothing is synthesized.
//
// The test deliberately seeds data only through the public management API and
// captures a small stable snapshot before the upgrade. After the upgrade the
// same snapshot is captured again and any difference is printed as a diff, so
// a dropped row, lost secret, lost object, changed Worker response or reset
// audit log fails the suite instead of passing silently.
//
// Usage:
//   node scripts/e2e-upgrade.mjs --baseline <previous-tag> --candidate <candidate-tag>
//   node scripts/e2e-upgrade.mjs --baseline <oldest-tag> --via <intermediate-tag> --candidate <candidate-tag>
//   node scripts/e2e-upgrade.mjs --baseline <previous-tag> --candidate <candidate-tag> --keep
//
// The harness needs Docker (linux/amd64 release images), git, network access
// to the release repository and ghcr.io, and roughly 15 minutes per upgrade hop.

import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  fetchReleaseImageDigests,
  fixtureFromCheckout,
  materializeEnvTemplate,
  readReleaseFixture,
} from './upgrade/fixture.mjs'
import { packageInstaller } from './release/package-installer.mjs'
import { assertSurvived, sortByIdentity } from './upgrade/survival.mjs'
import { assertZeroRestarts, probePlaneBootSecrets } from './lib/plane-boot-secrets.mjs'
import { verifyBackupDrill } from './verify-backup-drill.mjs'
import {
  assertPostgresPasswordSecretMaterialized,
  postgresPasswordSecretPath,
} from './upgrade/postgres-password-secret.mjs'
import { normalizeUpgradeChain, parseUpgradeChainValue } from './upgrade/chain.mjs'
import { runHistoricalUpdaterUpdate, runUpdaterUpdate } from './upgrade/updater-drive.mjs'
import { checkFreshInstallParity } from './upgrade/fresh-parity.mjs'

const RELEASE_REPO =
  process.env.OPENFLARE_RELEASE_REPO ?? 'https://github.com/becoolme/openflare-control.git'
const CELL = 'local'
const PLANE_PORT = Number(process.env.UPGRADE_E2E_PLANE_PORT ?? 8787)
const INGRESS_PORT = Number(process.env.UPGRADE_E2E_INGRESS_PORT ?? 8080)
const COMPOSE_WAIT_SECONDS = Number(process.env.UPGRADE_E2E_WAIT_SECONDS ?? 600)

function parseArgs(argv) {
  const options = {
    baseline: null,
    candidate: null,
    keep: false,
    gitDeploy: false,
    rollback: false,
    stateDiff: false,
    root: null,
    repo: RELEASE_REPO,
    via: [],
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--keep') options.keep = true
    else if (arg === '--git-deploy') options.gitDeploy = true
    else if (arg === '--rollback') options.rollback = true
    else if (arg === '--state-diff') options.stateDiff = true
    else if (arg === '--baseline') options.baseline = argv[++index]
    else if (arg === '--candidate') options.candidate = argv[++index]
    else if (arg === '--root') options.root = argv[++index]
    else if (arg === '--repo') options.repo = argv[++index]
    else if (arg === '--via') {
      if (index + 1 >= argv.length)
        throw new Error('--via requires a comma-separated release tag list')
      options.via.push(...parseUpgradeChainValue(argv[++index]))
    } else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

function usage() {
  process.stdout.write(`usage: node scripts/e2e-upgrade.mjs --baseline vX.Y.Z --candidate vX.Y.Z
  --keep        leave the deployment and temp root for inspection
  --git-deploy  install the baseline with git deploy enabled (fixture
                GitHub App), make its key root-owned before the upgrade,
                and assert the candidate plane boots with zero restarts
                and no rollback (issue #812)
  --rollback    after the upgrade checks, request the operator rollback to
                the baseline through the updater API, verify it converges
                back to the baseline release and that seeded data survived
  --state-diff  after the upgrade checks, render a fresh install of the
                candidate beside the upgraded one and fail on any
                non-database drift: env keys, config-root files, modes and
                groups, rendered config, volume ownership and the
                effective compose model (issue #2283)
  --via TAGS    comma-separated intermediate releases to upgrade through in
                ascending order before the candidate (repeatable); not
                combinable with --git-deploy or --rollback
  --root DIR    use a specific temp root (default: a fresh directory below $TMPDIR)
  --repo URL    release repository (default: ${RELEASE_REPO})
`)
}

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  })
}

function tryRun(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  })
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    status: result.status,
  }
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

async function waitFor(fn, label, timeoutMs = 180_000, intervalMs = 1_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await sleep(intervalMs)
  }
  throw new Error(`${label} timed out${last ? `: ${last.message}` : ''}`)
}

class Deployment {
  constructor({ root, composeFile, envFile, configRoot, project, checkoutDir }) {
    this.root = root
    this.composeFile = composeFile
    this.envFile = envFile
    this.configRoot = configRoot
    this.project = project
    this.checkoutDir = checkoutDir
    this.baseArgs = [
      'compose',
      '--project-directory',
      checkoutDir,
      '--env-file',
      envFile,
      '-f',
      composeFile,
    ]
  }

  compose(args, options = {}) {
    return run('docker', [...this.baseArgs, ...args], options)
  }

  composeTry(args, options = {}) {
    return tryRun('docker', [...this.baseArgs, ...args], options)
  }

  ps() {
    const output = this.compose(['ps', '-a', '--format', 'json']).trim()
    if (!output) return []
    return output.startsWith('[')
      ? JSON.parse(output)
      : output
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
  }

  async waitHealthy(timeoutMs = 300_000, { afterDeploy = false } = {}) {
    return waitFor(
      () => {
        const states = this.ps()
        if (states.length === 0) throw new Error('no compose containers found')
        const oneShots = new Set(['cell-init', 'silo-init', 'storage-init'])
        const pending = []
        for (const state of states) {
          if (oneShots.has(state.Service)) {
            if (state.State !== 'exited' || Number(state.ExitCode) !== 0) {
              pending.push(`${state.Service}=${state.State}/${state.ExitCode}`)
            }
            continue
          }
          if (state.State !== 'running') {
            pending.push(`${state.Service}=${state.State}`)
            continue
          }
          // of-provider binds its proxy listener only after the first signed
          // desired snapshot exists; before the seed deploy liveness is the
          // honest startup contract.
          if (!afterDeploy && state.Service === 'of-provider') continue
          if (state.Health && state.Health !== 'healthy') {
            pending.push(`${state.Service}=${state.Health}`)
          }
        }
        if (pending.length > 0) throw new Error(pending.join(', '))
        return states
      },
      'compose services healthy',
      timeoutMs,
      2_000
    )
  }

  serviceContainer(service) {
    const id = this.compose(['ps', '-q', service]).trim()
    if (!id) throw new Error(`service ${service} has no container`)
    return id
  }

  exec(service, args, options = {}) {
    return this.compose(['exec', '-T', service, ...args], options)
  }

  updaterApi(method, path, body) {
    const script = `const token = require('node:fs').readFileSync('/run/secrets/openflare_updater_token','utf8').trim();
const init = { method: ${JSON.stringify(method)}, headers: { authorization: 'Bearer ' + token } };
${body === undefined ? '' : `init.body = ${JSON.stringify(JSON.stringify(body))}; init.headers['content-type'] = 'application/json';`}
fetch('http://127.0.0.1:8790${path}', init).then(async (response) => {
  process.stdout.write(JSON.stringify({ status: response.status, text: await response.text() }));
}).catch((error) => { console.error(error); process.exit(1); })`
    const output = this.exec('updater', ['node', '-e', script], { timeout: 60_000 })
    const parsed = JSON.parse(output)
    let json = null
    try {
      json = JSON.parse(parsed.text)
    } catch {
      // Keep text for diagnostics.
    }
    return { status: parsed.status, text: parsed.text, json }
  }

  logsTail(lines = 80) {
    const result = this.composeTry(['logs', '--no-color', '--tail', String(lines)])
    return `${result.stdout}\n${result.stderr}`.trim()
  }
}

function setEnvValue(text, key, value) {
  const line = `${key}=${value}`
  const pattern = new RegExp(`^${key}=.*$`, 'm')
  return pattern.test(text) ? text.replace(pattern, line) : `${text.replace(/\n*$/, '\n')}${line}\n`
}

// Ownership hand-off for file-backed secrets the plane (uid 1000) reads.
// Linux CI runners offer passwordless sudo; elsewhere (macOS Docker masks
// ownership entirely) the chown is best-effort and the in-container probe
// remains the authority on readability.
function tryChown(file, owner) {
  try {
    execFileSync('sudo', ['-n', 'chown', owner, file], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

export function materializeDeploymentEnv({
  fixture,
  checkoutDir,
  configRoot,
  envFile,
  ofctlPath,
  gitDeploy = false,
  updateChannel = 'stable',
  subnetOctet = 100 + (process.pid % 100),
}) {
  if (!['stable', 'rc'].includes(updateChannel)) {
    throw new Error(`updateChannel must be stable or rc, got ${updateChannel}`)
  }
  const baseDomain = 'upgrade.test'
  const workerBaseDomain = 'workers.upgrade.test'
  const secrets = new Map()
  const secretFor = (key) => {
    if (!secrets.has(key)) secrets.set(key, randomBytes(24).toString('hex'))
    return secrets.get(key)
  }
  let text = materializeEnvTemplate(fixture.envTemplate.text, {
    version: fixture.version,
    installDir: checkoutDir,
    configRoot,
    envFile,
    traefikStaticConfig: join(configRoot, 'config', 'traefik.yml'),
    traefikDynamicDir: join(configRoot, 'config', 'traefik-dynamic'),
    baseDomain,
    workerBaseDomain,
    consoleHost: `console.${baseDomain}`,
    apiHost: `api.${baseDomain}`,
    acmeEmail: `upgrade-e2e@${baseDomain}`,
    secretFor,
  })
  // Keep the test network out of the compose default subnet so a real
  // deployment on the same host can never collide with the lane.
  const traefikIp = `172.31.${subnetOctet}.250`
  text = setEnvValue(text, 'OF_NET_SUBNET', `172.31.${subnetOctet}.0/24`)
  text = setEnvValue(text, 'OF_TRAEFIK_IP', traefikIp)
  text = setEnvValue(text, 'OF_TRUSTED_CIDR', `${traefikIp}/32`)
  // cell-router is pinned inside the same subnet; candidates that pin it
  // need the address moved with the lane's subnet.
  text = setEnvValue(text, 'OF_CELL_ROUTER_IP', `172.31.${subnetOctet}.248`)
  // The drill does not hold a backup identity and does not exercise backup
  // artifacts, so the candidate backup-runner explicitly opts in to plaintext
  // instead of relying on the removed insecure default.
  text = setEnvValue(text, 'OPENFLARE_BACKUP_ALLOW_PLAINTEXT', '1')
  if (updateChannel !== 'stable')
    text = setEnvValue(text, 'OPENFLARE_UPDATE_CHANNEL', updateChannel)
  text = setEnvValue(text, 'OF_PORT', String(INGRESS_PORT))
  text = setEnvValue(text, 'WORKERS_DNS_PORT', String(25353))
  // The updater and git-runner run unprivileged and use the socket group;
  // keep the workspace inside the harness temp root so cleanup stays local.
  const socketGid = statSync('/var/run/docker.sock').gid
  text = setEnvValue(text, 'OF_DOCKER_SOCKET_GID', String(socketGid))
  const workspaceDir = join(dirname(configRoot), 'git-runner-workspace')
  mkdirSync(workspaceDir, { recursive: true, mode: 0o700 })
  chmodSync(workspaceDir, 0o700)
  text = setEnvValue(text, 'OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE', workspaceDir)
  text = setEnvValue(text, 'GIT_RUNNER_WORKSPACE_ROOT', workspaceDir)
  // The updater replaces this exact host file through a dedicated mount after
  // a verified upgrade. Seeding it beside the deployment keeps the harness
  // independent of /usr/local/bin on the runner.
  text = setEnvValue(text, 'OPENFLARE_OFCTL_PATH', ofctlPath)
  if (gitDeploy) {
    // Git deploy enabled (#812): the same rendered env keys the installer
    // writes for an explicit gitdeploy install, with a fixture (fake) App.
    // The key itself is generated below and handed to the plane uid exactly
    // like the installer's write_github_secret_files does.
    const gitSecrets = join(configRoot, 'secrets')
    text = setEnvValue(text, 'OPENFLARE_ENABLE_GIT_DEPLOY', '1')
    text = setEnvValue(text, 'OPENFLARE_GITHUB_APP_ID', '123456')
    text = setEnvValue(text, 'OPENFLARE_GITHUB_WEBHOOK_HOST', `hooks.${baseDomain}`)
    text = setEnvValue(text, 'COMPOSE_PROFILES', 'update,tls,gitdeploy')
    text = setEnvValue(
      text,
      'OPENFLARE_GITHUB_APP_PRIVATE_KEY_SOURCE',
      join(gitSecrets, 'github_app_private_key')
    )
    text = setEnvValue(
      text,
      'OPENFLARE_GITHUB_WEBHOOK_SECRET_SOURCE',
      join(gitSecrets, 'github_webhook_secret')
    )
    text = setEnvValue(
      text,
      'OPENFLARE_GIT_RUNNER_TOKEN_SOURCE',
      join(gitSecrets, 'git_runner_token')
    )
    text = setEnvValue(text, 'GITHUB_APP_PRIVATE_KEY_FILE', '/run/secrets/github_app_private_key')
    text = setEnvValue(text, 'GITHUB_WEBHOOK_SECRET_FILE', '/run/secrets/github_webhook_secret')
    text = setEnvValue(text, 'PLANE_GIT_RUNNER_TOKEN_FILE', '/run/secrets/git_runner_token')
    text = setEnvValue(text, 'GIT_RUNNER_TOKEN_FILE', '/run/secrets/git_runner_token')
  }
  mkdirSync(configRoot, { recursive: true, mode: 0o700 })
  // mkdir does not tighten an existing directory; the reconciler refuses a
  // reused config root that is not exactly 0700.
  chmodSync(configRoot, 0o700)
  mkdirSync(join(configRoot, 'secrets'), { recursive: true, mode: 0o700 })
  chmodSync(join(configRoot, 'secrets'), 0o700)
  mkdirSync(join(configRoot, 'config', 'traefik-dynamic'), { recursive: true, mode: 0o755 })
  chmodSync(join(configRoot, 'config'), 0o755)
  chmodSync(join(configRoot, 'config', 'traefik-dynamic'), 0o755)
  mkdirSync(join(configRoot, 'acme-ca'), { recursive: true, mode: 0o700 })
  chmodSync(join(configRoot, 'acme-ca'), 0o700)
  writeFileSync(envFile, `${text}`, { mode: 0o600 })
  // The updater's env contract is strict: 0600 exactly, no group/other bits.
  execFileSync('chmod', ['0600', envFile])
  writeFileSync(
    join(configRoot, 'config', 'traefik.yml'),
    '# upgrade-e2e placeholder; reconcile rewrites this\n',
    {
      mode: 0o644,
    }
  )
  for (const name of ['cloudflare_zone_api_token', 'cloudflare_dns_api_token']) {
    writeFileSync(join(configRoot, 'secrets', name), 'upgrade-e2e-placeholder\n', { mode: 0o600 })
  }
  writeFileSync(
    join(configRoot, 'secrets', 'database_url'),
    `postgresql://of:${secretFor('POSTGRES_PASSWORD')}@postgres:5432/of_plane`,
    { mode: 0o600 }
  )
  if (gitDeploy) {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    /** @type {Array<[string, string]>} */
    const gitFiles = [
      [
        'github_app_private_key',
        /** @type {string} */ (privateKey.export({ type: 'pkcs8', format: 'pem' })),
      ],
      ['github_webhook_secret', `${randomBytes(32).toString('hex')}\n`],
      ['git_runner_token', `${randomBytes(32).toString('hex')}\n`],
    ]
    for (const [name, contents] of gitFiles) {
      const path = join(configRoot, 'secrets', name)
      writeFileSync(path, contents, { mode: 0o600 })
      // The plane reads all three at boot as uid 1000 (the runner is root
      // and reads any ownership); mirror the installer hand-off.
      tryChown(path, '1000:1000')
    }
  }
  const body = text.split('\n')
  const secretValues = new Map()
  for (const line of body) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line)
    if (match) secretValues.set(match[1], match[2])
  }
  return {
    secretValues,
    planeAdminToken: secretValues.get('PLANE_ADMIN_TOKEN'),
  }
}

function checkoutRelease(tag, directory, repo) {
  if (existsSync(directory)) rmSync(directory, { recursive: true, force: true })
  run('git', ['clone', '--quiet', '--branch', tag, repo, directory], {
    timeout: 180_000,
  })
  return run('git', ['-C', directory, 'rev-parse', 'HEAD']).trim()
}

/** Seed the host CLI the upgrade is expected to replace. A baseline that
 *  already ships the operator CLI is packaged from its own tagged sources so
 *  the assertion starts from a real binary. Releases cut before the CLI
 *  existed get a minimal `--version` stub carrying the baseline tag: the
 *  subject of this test is the verified replacement, and the stale embedded
 *  tag is still the observable difference. */
function seedInstalledOfctl({ checkoutDir, tag, binDir }) {
  mkdirSync(binDir, { recursive: true, mode: 0o755 })
  // A baseline updater predating the explicit helper --user flag invokes the
  // target image's non-root ofctl helper without a user override. Keep the
  // fixture directory writable by the container uid so the upgrade lane
  // exercises the CLI replacement rather than permissions of the temp dir.
  chmodSync(binDir, 0o777)
  const destination = join(binDir, 'ofctl')
  if (!existsSync(join(checkoutDir, 'scripts', 'ofctl'))) {
    writeFileSync(
      destination,
      `#!/bin/sh\nif [ "\${1:-}" = "--version" ]; then printf '%s\\n' '${tag}'; fi\n`,
      { mode: 0o755 }
    )
    chmodSync(destination, 0o755)
    return {
      path: destination,
      source: `baseline ${tag} predates the release CLI; seeded a version stub`,
    }
  }
  const packaged = packageInstaller({
    tag,
    installerRoot: join(checkoutDir, 'scripts'),
    repoRoot: checkoutDir,
    outDir: null,
  })
  writeFileSync(destination, packaged.ofctlBundle, { mode: 0o755 })
  chmodSync(destination, 0o755)
  return { path: destination, source: `packaged ${tag} release CLI` }
}

async function loadFixture(tag, checkoutDir) {
  const digests = await fetchReleaseImageDigests(tag)
  const fixture = fixtureFromCheckout({ version: tag, checkoutDir, imageDigestsText: digests })
  return readReleaseFixture(JSON.stringify(fixture))
}

async function seed({ env }) {
  const plane = `http://127.0.0.1:${PLANE_PORT}`
  const admin = env.planeAdminToken
  if (!admin) throw new Error('PLANE_ADMIN_TOKEN missing from materialized env')
  const suffix = randomBytes(3).toString('hex')
  const team = `upgrade-${suffix}`
  const worker = `api-${suffix}`
  const member = `member-${suffix}`
  const kvTitle = `cache-${suffix}`
  const bucket = `bucket-${suffix}`
  const database = `db-${suffix}`
  const secretValue = `secret-${suffix}-${randomBytes(8).toString('hex')}`
  const varValue = `var-${suffix}`
  const kvValue = `kv-${suffix}`
  const r2Value = `r2-${suffix}`
  const d1Value = `d1-${suffix}`

  const api = async (method, path, body, token = admin) => {
    const headers = { authorization: `Bearer ${token}` }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const response = await fetch(`${plane}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      // raw text response
    }
    return { status: response.status, body: json, text }
  }
  const data = async (method, path, body, token = admin) => {
    const response = await api(method, path, body, token)
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`${method} ${path} failed: ${response.status} ${response.text}`)
    }
    return response.body?.data
  }
  const waitOp = (opId, label) =>
    waitFor(
      async () => {
        const payload = await data('GET', `/api/v1/cells/${CELL}/ops/${opId}?waitMs=30000`)
        const op = payload.op
        if (op.status === 'PENDING') return null
        if (op.status !== 'DONE') throw new Error(`${label} ${op.status}: ${op.error ?? ''}`)
        return op
      },
      label,
      180_000,
      1_000
    )
  const kvOp = async (namespaceId, kind, payload) => {
    const created = await data('POST', `/api/v1/cells/${CELL}/kv/namespaces/${namespaceId}/ops`, {
      kind,
      payload,
    })
    return (await waitOp(created.opId, `kv ${kind}`)).result
  }
  const r2Op = async (bucketName, kind, payload) => {
    const created = await data('POST', `/api/v1/cells/${CELL}/r2/buckets/${bucketName}/ops`, {
      kind,
      payload,
    })
    return (await waitOp(created.opId, `r2 ${kind}`)).result
  }
  const d1Query = async (databaseId, sql) => {
    const created = await data('POST', `/api/v1/cells/${CELL}/d1/databases/${databaseId}/query`, {
      sql,
    })
    return (await waitOp(created.opId, 'd1 query')).result
  }

  await data('POST', '/api/v1/teams', { teamId: team, name: `Upgrade ${suffix}` })
  const memberResult = await data('POST', '/api/v1/members', {
    login: member,
    teamId: team,
    role: 'deployer',
  })
  const apiKeyResult = await data('POST', '/api/v1/api-keys', {
    label: `upgrade-${suffix}`,
    scopes: ['*'],
  })
  await data('POST', `/api/v1/cells/${CELL}/workers`, { teamId: team, name: worker })
  const workerDetail = await data('GET', `/api/v1/cells/${CELL}/teams/${team}/workers/${worker}`)
  const hostname = workerDetail.hostnames.find((entry) => entry.kind === 'MANAGED')?.hostname
  if (!hostname) throw new Error('worker creation did not assign a managed hostname')
  const customHostname = `custom-${suffix}.${hostname.split('.').slice(-2).join('.')}`
  await data('POST', `/api/v1/cells/${CELL}/teams/${team}/workers/${worker}/hostnames`, {
    hostname: customHostname,
  })

  await data(
    'PUT',
    `/api/v1/cells/${CELL}/teams/${team}/workers/${worker}/secrets/UPGRADE_SECRET`,
    { value: secretValue }
  )

  const kv = await data('POST', `/api/v1/cells/${CELL}/kv/namespaces`, {
    teamId: team,
    title: kvTitle,
  })
  // The seed runs against the baseline release, whose plane may predate the
  // camelCase KV response fields and still return `namespace_id`.
  const namespaceId = kv.namespace.namespaceId ?? kv.namespace.namespace_id
  await kvOp(namespaceId, 'KV_PUT', { key: 'upgrade-key', value: kvValue })

  await data('POST', `/api/v1/cells/${CELL}/r2/buckets`, {
    teamId: team,
    bucketName: bucket,
  })
  await r2Op(bucket, 'R2_PUT', { key: 'upgrade-key', body: r2Value })

  const d1 = await data('POST', `/api/v1/cells/${CELL}/d1/databases`, {
    teamId: team,
    name: database,
  })
  const databaseId = d1.database.database_id
  await d1Query(databaseId, 'CREATE TABLE IF NOT EXISTS upgrade_probe (value TEXT NOT NULL)')
  await d1Query(databaseId, `INSERT INTO upgrade_probe (value) VALUES ('${d1Value}')`)

  const deployed = await data(
    'POST',
    `/api/v1/cells/${CELL}/teams/${team}/workers/${worker}/deploy-source`,
    {
      compatibilityDate: '2025-04-01',
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: `export default {
  async fetch(request, env) {
    const cache = await env.CACHE.get('upgrade-key')
    const object = await env.BUCKET.get('upgrade-key')
    const row = await env.DB.prepare('SELECT value FROM upgrade_probe ORDER BY value LIMIT 1').first()
    return Response.json({
      var: env.UPGRADE_VAR,
      secret: env.UPGRADE_SECRET,
      kv: cache,
      r2: object ? await object.text() : null,
      d1: row ? row.value : null,
    })
  },
}
`,
        },
      ],
      vars: { UPGRADE_STORE: varValue },
      bindings: [
        {
          name: 'UPGRADE_VAR',
          type: 'VAR',
          resourceId: 'UPGRADE_STORE',
          permissionRead: true,
          permissionWrite: false,
        },
        {
          name: 'CACHE',
          type: 'KV',
          resourceId: namespaceId,
          permissionRead: true,
          permissionWrite: true,
        },
        {
          name: 'BUCKET',
          type: 'R2',
          resourceId: bucket,
          permissionRead: true,
          permissionWrite: true,
        },
        {
          name: 'DB',
          type: 'D1',
          resourceId: databaseId,
          permissionRead: true,
          permissionWrite: true,
        },
      ],
      activate: true,
      publish: true,
    }
  )
  await waitFor(
    async () => {
      const publication = await data(
        'GET',
        `/api/v1/cells/${CELL}/publications/${deployed.revision}`
      )
      if (publication.publication.ackStatus === 'REJECTED') {
        throw new Error(`publication rejected: ${JSON.stringify(publication.publication)}`)
      }
      return publication.publication.ackStatus === 'APPLIED'
    },
    'worker publication applied',
    300_000
  )

  return {
    suffix,
    team,
    worker,
    member,
    memberCredential: memberResult.credential,
    apiKeyId: apiKeyResult.key.id,
    apiKeyToken: apiKeyResult.key.token,
    hostname,
    customHostname,
    namespaceId,
    bucket,
    databaseId,
    secretValue,
    varValue,
    kvValue,
    r2Value,
    d1Value,
    plane,
    api,
    data,
    kvOp,
    r2Op,
    d1Query,
  }
}

function ingress(hostname, path = '/') {
  return new Promise((resolveRequest, rejectRequest) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: INGRESS_PORT,
        path,
        headers: { host: hostname, connection: 'close' },
      },
      (res) => {
        let body = ''
        res.on('data', (chunk) => (body += chunk))
        res.on('end', () => resolveRequest({ status: res.statusCode, body }))
      }
    )
    req.setTimeout(30_000, () => req.destroy(new Error('ingress request timed out')))
    req.on('error', rejectRequest)
    req.end()
  })
}

function databaseSnapshot(deployment, seedData) {
  const tables = {
    plane_teams: `select count(*)::int, md5(coalesce(string_agg(team_id || ':' || name || ':' || plan, ',' order by team_id), '')) from plane_teams`,
    plane_members: `select count(*)::int, md5(coalesce(string_agg(login || ':' || credential_hash, ',' order by login), '')) from plane_members`,
    plane_team_members: `select count(*)::int, md5(coalesce(string_agg(team_id || ':' || login || ':' || role, ',' order by team_id, login), '')) from plane_team_members`,
    plane_api_keys: `select count(*)::int, md5(coalesce(string_agg(id || ':' || label || ':' || token_hash || ':' || scopes::text, ',' order by id), '')) from plane_api_keys`,
    plane_workers: `select count(*)::int, md5(coalesce(string_agg(id || ':' || team_id || ':' || name || ':' || coalesce(active_version_id, '') || ':' || compatibility_date, ',' order by id), '')) from plane_workers`,
    plane_vars: `select count(*)::int, md5(coalesce(string_agg(worker_id || ':' || key || ':' || value, ',' order by worker_id, key), '')) from plane_vars`,
    plane_secrets: `select count(*)::int, md5(coalesce(string_agg(worker_id || ':' || key || ':' || value, ',' order by worker_id, key), '')) from plane_secrets`,
    plane_kv_namespaces: `select count(*)::int, md5(coalesce(string_agg(namespace_id || ':' || physical_id || ':' || title, ',' order by namespace_id), '')) from plane_kv_namespaces`,
    plane_r2_buckets: `select count(*)::int, md5(coalesce(string_agg(bucket_name || ':' || bucket_id, ',' order by bucket_name), '')) from plane_r2_buckets`,
    plane_d1_databases: `select count(*)::int, md5(coalesce(string_agg(database_id || ':' || name, ',' order by database_id), '')) from plane_d1_databases`,
    plane_hostnames: `select count(*)::int, md5(coalesce(string_agg(id || ':' || hostname || ':' || worker_id || ':' || kind, ',' order by id), '')) from plane_hostnames`,
  }
  const snapshot = {}
  for (const [table, sql] of Object.entries(tables)) {
    const output = deployment
      .exec('postgres', ['psql', '-U', 'of', '-d', 'of_plane', '-At', '-F', '|', '-c', sql])
      .trim()
    const [rows, checksum] = output.split('|')
    snapshot[table] = { rows: Number(rows), checksum }
  }
  const audit = deployment
    .exec('postgres', [
      'psql',
      '-U',
      'of',
      '-d',
      'of_plane',
      '-At',
      '-c',
      'select count(*)::int from plane_audit_events',
    ])
    .trim()
  snapshot.audit = { count: Number(audit) }
  // Keep the intended seed identity in the snapshot so a complete table wipe
  // and recreation with a different team still fails.
  snapshot.seed = {
    team: seedData.team,
    worker: seedData.worker,
    member: seedData.member,
    apiKeyId: seedData.apiKeyId,
    namespaceId: seedData.namespaceId,
    bucket: seedData.bucket,
    databaseId: seedData.databaseId,
    hostname: seedData.hostname,
    customHostname: seedData.customHostname,
  }
  return snapshot
}

async function apiSnapshot(seedData) {
  const { data } = seedData
  const team = await data('GET', `/api/v1/teams/${seedData.team}`)
  const worker = await data(
    'GET',
    `/api/v1/cells/${CELL}/teams/${seedData.team}/workers/${seedData.worker}`
  )
  const members = await data('GET', '/api/v1/members')
  const member = members.members.find((entry) => entry.login === seedData.member)
  const apiKeys = await data('GET', '/api/v1/api-keys')
  const apiKey = apiKeys.keys.find((entry) => entry.id === seedData.apiKeyId)
  const scoped = await seedData.api('GET', '/api/v1/teams', undefined, seedData.apiKeyToken)
  const kv = await seedData.kvOp(seedData.namespaceId, 'KV_GET', { key: 'upgrade-key' })
  const r2 = await seedData.r2Op(seedData.bucket, 'R2_GET', { key: 'upgrade-key' })
  const d1 = await seedData.d1Query(
    seedData.databaseId,
    'select value from upgrade_probe order by value limit 1'
  )
  const response = await waitFor(
    async () => {
      const result = await ingress(seedData.hostname)
      return result.status === 200 ? result : null
    },
    'worker ingress after seed',
    300_000
  )
  return {
    version: null,
    team: { teamId: team.team.teamId, name: team.team.name },
    worker: sortByIdentity(
      worker.hostnames.map((entry) => ({
        hostname: entry.hostname,
        kind: entry.kind,
        status: entry.status,
      })),
      'hostname'
    ),
    member: { login: member.login, grants: member.grants },
    apiKey: {
      id: apiKey.id,
      label: apiKey.label,
      scopes: [...apiKey.scopes].sort(),
      revokedAt: apiKey.revokedAt ?? null,
      scopedReadStatus: scoped.status,
      scopedReadTeamCount: scoped.body?.data?.teams?.length ?? null,
    },
    resources: {
      kv: { namespaceId: seedData.namespaceId, value: kv.value, found: kv.found },
      r2: {
        bucket: seedData.bucket,
        body: r2.body,
        found: r2.found,
      },
      d1: {
        databaseId: seedData.databaseId,
        rows: d1.results?.[0]?.results ?? [],
      },
    },
    workerResponse: { status: response.status, body: response.body },
  }
}

function observedReleaseImages(deployment, fixture) {
  const services = [
    ['plane', 'openflare-plane'],
    ['console', 'openflare-console'],
    ['of-host', 'openflare-host'],
    ['of-provider', 'openflare-provider'],
    ['of-sql', 'openflare-sql'],
    ['cell-controller', 'openflare-cell-controller'],
    ['cell-router', 'openflare-cell-router'],
    ['backup-runner', 'openflare-backup-runner'],
  ]
  const observed = {}
  for (const [service, imageName] of services) {
    const id = deployment.serviceContainer(service)
    const configImage = run('docker', ['inspect', '--format', '{{.Config.Image}}', id]).trim()
    const imageId = run('docker', ['inspect', '--format', '{{.Image}}', id]).trim()
    const digests = JSON.parse(
      run('docker', ['image', 'inspect', imageId, '--format', '{{json .RepoDigests}}']).trim()
    )
    const expected = fixture.imageDigests.images[imageName]
    const repository = `ghcr.io/becoolme/${imageName}@${expected}`
    observed[service] = {
      image: configImage,
      expectedRepositoryDigest: repository,
      digestPresent: Array.isArray(digests) && digests.includes(repository),
    }
  }
  return observed
}

/** Read the restored config-tree modes from inside the updater container: the
 *  rollback helper hands the tree to the unprivileged updater uid, so the
 *  host harness process may not be able to traverse it. */
function assertLegacyConfigModes({ deployment, configRoot, envFile }) {
  const code = `const fs = require('node:fs');
const path = require('node:path');
const configRoot = ${JSON.stringify(configRoot)};
const envFile = ${JSON.stringify(envFile)};
const mode = (target) => (fs.statSync(target).mode & 0o777).toString(8).padStart(4, '0');
const result = { envFile: mode(envFile) };
for (const [key, target] of [
  ['configRoot', configRoot],
  ['secrets', path.join(configRoot, 'secrets')],
  ['config', path.join(configRoot, 'config')],
  ['dynamic', path.join(configRoot, 'config', 'traefik-dynamic')],
  ['acmeCa', path.join(configRoot, 'acme-ca')],
]) {
  if (fs.existsSync(target)) result[key] = mode(target);
}
const secretsDir = path.join(configRoot, 'secrets');
if (fs.existsSync(secretsDir)) {
  result.secretFiles = {};
  for (const name of fs.readdirSync(secretsDir)) {
    const entry = path.join(secretsDir, name);
    if (fs.lstatSync(entry).isFile()) result.secretFiles[name] = mode(entry);
  }
}
process.stdout.write(JSON.stringify(result));`
  const modes = JSON.parse(deployment.exec('updater', ['node', '-e', code], { timeout: 60_000 }))
  const expected = {
    configRoot: '0700',
    secrets: '0700',
    config: '0755',
    envFile: '0600',
  }
  if (modes.dynamic !== undefined) expected.dynamic = '0755'
  if (modes.acmeCa !== undefined) expected.acmeCa = '0700'
  for (const [key, value] of Object.entries(expected)) {
    if (modes[key] !== value) {
      throw new Error(
        `legacy rollback config mode ${key} is ${modes[key] ?? '(missing)'}, expected ${value}`
      )
    }
  }
  for (const [name, value] of Object.entries(modes.secretFiles ?? {})) {
    if (value !== '0600') {
      throw new Error(`legacy rollback secret file ${name} mode is ${value}, expected 0600`)
    }
  }
  return modes
}

function removeTempRoot(root) {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch (error) {
    // The root permissions helper hands the config tree to the updater uid;
    // CI runners clean up with passwordless sudo when the host uid differs.
    const result = spawnSync('sudo', ['-n', 'rm', '-rf', root], { stdio: 'ignore' })
    if (result.error || result.status !== 0) throw error
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    usage()
    return
  }
  if (!options.baseline || !options.candidate) {
    usage()
    throw new Error('--baseline and --candidate are required')
  }
  if (options.candidate === options.baseline) {
    throw new Error('baseline and candidate must differ')
  }
  const chain = normalizeUpgradeChain({
    baseline: options.baseline,
    candidate: options.candidate,
    via: options.via,
  })
  if (chain.targets.length > 1 && options.gitDeploy) {
    throw new Error('--via is not combinable with --git-deploy')
  }
  if (chain.targets.length > 1 && options.rollback) {
    throw new Error('--via is not combinable with --rollback')
  }
  const upgradeRoute = chain.hops.join(' -> ')
  const root = resolve(
    options.root ??
      (() => {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        return join(tmpdir(), `openflare-upgrade-e2e-${stamp}`)
      })()
  )
  const checkoutDir = join(root, 'checkout')
  const candidateDir = join(root, 'candidate')
  const configRoot = join(root, 'config')
  const envFile = join(configRoot, '.env')
  const ofctlBinDir = join(root, 'bin')
  const project = `openflare-upgrade-${randomBytes(3).toString('hex')}`
  mkdirSync(root, { recursive: true, mode: 0o700 })

  const deployment = new Deployment({
    root,
    project,
    checkoutDir,
    configRoot,
    envFile,
    composeFile: join(checkoutDir, 'docker-compose.all-in-one.yml'),
  })

  let seedData = null
  let succeeded = false
  let rollbackOutcome = null
  try {
    process.stdout.write(`upgrade e2e: upgrade chain ${upgradeRoute}\n`)
    process.stdout.write(`upgrade e2e: root ${root}\n`)
    checkoutRelease(options.baseline, checkoutDir, options.repo)
    const baselineFixture = await loadFixture(options.baseline, checkoutDir)
    const targetFixtures = new Map()
    for (const target of chain.targets) {
      const fixtureDir =
        target === options.candidate ? candidateDir : join(root, `fixture-${target}`)
      checkoutRelease(target, fixtureDir, options.repo)
      targetFixtures.set(target, await loadFixture(target, fixtureDir))
    }
    const candidateFixture = targetFixtures.get(options.candidate)
    const installedOfctl = seedInstalledOfctl({
      checkoutDir,
      tag: options.baseline,
      binDir: ofctlBinDir,
    })
    process.stdout.write(`upgrade e2e: seeded ${installedOfctl.source}\n`)
    const env = materializeDeploymentEnv({
      fixture: baselineFixture,
      checkoutDir,
      configRoot,
      envFile,
      ofctlPath: installedOfctl.path,
      gitDeploy: options.gitDeploy,
      updateChannel: chain.track,
    })
    process.stdout.write(`upgrade e2e: baseline checkout ${baselineFixture.commit}\n`)

    // The one-click deployment is TLS-edge shaped; render its generated
    // config exactly as the installer would before starting the baseline.
    process.stdout.write('upgrade e2e: rendering baseline generated config\n')
    run(
      'node',
      [
        join(checkoutDir, 'scripts', 'all-in-one-reconcile.mjs'),
        '--env-file',
        envFile,
        '--config-root',
        configRoot,
        '--target-version',
        baselineFixture.version,
      ],
      {
        timeout: 180_000,
        env: {
          ...process.env,
          OPENFLARE_ENV_FILE: envFile,
          OPENFLARE_CONFIG_ROOT: configRoot,
          OPENFLARE_TARGET_VERSION: baselineFixture.version,
        },
      }
    )

    process.stdout.write('upgrade e2e: starting baseline stack\n')
    deployment.compose(
      [
        '--profile',
        'update',
        '--profile',
        'tls',
        ...(options.gitDeploy ? ['--profile', 'gitdeploy'] : []),
        'up',
        '-d',
      ],
      {
        timeout: (COMPOSE_WAIT_SECONDS + 120) * 1000,
      }
    )
    await deployment.waitHealthy(COMPOSE_WAIT_SECONDS * 1000)
    await waitFor(
      async () => (await fetch(`http://127.0.0.1:${PLANE_PORT}/healthz`)).ok,
      'plane health',
      120_000
    )

    process.stdout.write('upgrade e2e: seeding baseline through the public API\n')
    seedData = await seed({ env })
    const before = await apiSnapshot(seedData)
    before.database = databaseSnapshot(deployment, seedData)
    process.stdout.write(
      `upgrade e2e: seeded team=${seedData.team} worker=${seedData.worker} host=${seedData.hostname}\n`
    )

    if (options.gitDeploy) {
      // The regression shape (#805/#810): an install that predates the
      // plane reading the App key keeps it root-owned 0600, unreadable by
      // uid 1000. Reproduce that ownership now — after the baseline booted
      // and seeded — so the candidate plane meets it at its first boot in
      // the upgraded stack. The boot import must log and skip, never
      // crash-loop into a rollback.
      const appKey = join(configRoot, 'secrets', 'github_app_private_key')
      const chowned = tryChown(appKey, '0:0')
      process.stdout.write(
        `upgrade e2e: baseline GitHub App key made root-owned 0600 before upgrade (chown applied: ${chowned})\n`
      )
    }

    rmSync(postgresPasswordSecretPath(configRoot), { force: true })
    if (existsSync(postgresPasswordSecretPath(configRoot))) {
      throw new Error(
        'unable to remove secrets/postgres_password before the upgrade; the run would not exercise the legacy-install migration'
      )
    }
    process.stdout.write(
      'upgrade e2e: postgres_password secret file is absent before upgrade; the upgrade chain must materialize it\n'
    )

    const upgradeJobs = []
    const updateOptions = { composeWaitSeconds: COMPOSE_WAIT_SECONDS, planePort: PLANE_PORT }
    let job = null
    for (const targetVersion of chain.targets) {
      job =
        targetVersion === options.candidate
          ? await runUpdaterUpdate(deployment, targetVersion, updateOptions)
          : await runHistoricalUpdaterUpdate(deployment, targetVersion, updateOptions)
      upgradeJobs.push({ targetVersion, id: job.id, status: job.status, step: job.step })
      if (targetVersion !== options.candidate && job.status !== 'SUCCEEDED') {
        throw new Error(
          `intermediate upgrade to ${targetVersion} ended ${job.status}; the long-hop chain cannot continue\n\n${deployment.logsTail(120)}`
        )
      }
    }
    const finalUpdateSucceeded = job.status === 'SUCCEEDED'

    // The installed CLI must now be the verified target release asset, not the
    // baseline bytes the harness seeded. This is the observable result of the
    // updater's dedicated-mount replacement step.
    const ofctlVersion = run(installedOfctl.path, ['--version'], { timeout: 30_000 }).trim()
    if (ofctlVersion !== candidateFixture.version) {
      throw new Error(
        `installed ofctl reports ${ofctlVersion || '(empty)'}, expected ${candidateFixture.version} after the upgrade; updater job log tail: ${JSON.stringify(
          (job.log ?? []).slice(-8)
        )}`
      )
    }
    process.stdout.write(`upgrade e2e: installed ofctl replaced with ${ofctlVersion}\n`)

    const after = await apiSnapshot(seedData)
    after.database = databaseSnapshot(deployment, seedData)
    after.version = candidateFixture.version
    after.rollback = {
      backupFiles: deployment
        .exec('updater', ['sh', '-c', 'ls -1 /state/backups 2>/dev/null || true'])
        .trim()
        .split('\n')
        .filter(Boolean)
        .sort(),
    }
    try {
      assertSurvived(
        { ...before, version: baselineFixture.version, rollback: { backupFiles: [] } },
        after,
        { growth: ['database.audit.count'], ignored: ['rollback'] }
      )
    } catch (error) {
      process.stderr.write(`${error.message}\n\n${deployment.logsTail(120)}\n`)
      throw error
    }

    if (!finalUpdateSucceeded) {
      throw new Error(
        `updater job ended ${job.status}; rollback survival snapshot passed, see the job log above`
      )
    }
    if (after.rollback.backupFiles.length === 0) {
      throw new Error('updater succeeded without a rollback backup point under /state/backups')
    }
    assertPostgresPasswordSecretMaterialized({
      configRoot,
      expectedPassword: env.secretValues.get('POSTGRES_PASSWORD'),
    })
    process.stdout.write(
      'upgrade e2e: postgres_password secret exists with mode 0600 (or 0640 state group) and matches POSTGRES_PASSWORD\n'
    )
    if (options.gitDeploy) {
      // No rollback is the point of the drill: the candidate plane must
      // have booted on the root-owned App key without crash-looping. The
      // SUCCEEDED status above already proves the updater never rolled
      // back; assert the candidate container's own restart count and the
      // derived boot-secret probe on top of it.
      if (job.status !== 'SUCCEEDED' || job.rollback) {
        throw new Error(
          `git-deploy upgrade rolled back (job ${job.id} ${job.status}${job.rollback ? ' with rollback evidence' : ''}); the candidate plane must tolerate the unreadable legacy App key`
        )
      }
      const planeId = deployment.serviceContainer('plane')
      assertZeroRestarts(
        JSON.parse(run('docker', ['inspect', planeId])),
        'candidate plane after git-deploy upgrade'
      )
      const candidateModel = JSON.parse(
        run('docker', [
          'compose',
          '--project-directory',
          candidateDir,
          '--env-file',
          envFile,
          '-f',
          join(candidateDir, 'docker-compose.all-in-one.yml'),
          'config',
          '--format',
          'json',
        ])
      )
      const bootSecrets = await probePlaneBootSecrets({
        model: candidateModel,
        service: 'plane',
        execInService: async (script) => deployment.exec('plane', ['node', '-e', script]),
      })
      for (const entry of bootSecrets.evaluation.entries) {
        process.stdout.write(`upgrade e2e: plane boot secret ${entry.source}: ${entry.status}\n`)
      }
      if (!bootSecrets.evaluation.ok) {
        throw new Error(
          `candidate plane boot-secret probe failed:\n${bootSecrets.evaluation.failures.join('\n')}\n\n${deployment.logsTail(120)}`
        )
      }
      const planeLogs = deployment.composeTry(['logs', '--no-color', 'plane'])
      const logText = `${planeLogs.stdout}\n${planeLogs.stderr}`
      if (
        !/legacy GitHub App (credentials are unreadable by the plane; import skipped|import failed; will retry on next boot)/.test(
          logText
        )
      ) {
        throw new Error(
          `candidate plane log has no legacy GitHub App skip line:\n${logText.slice(-4000)}`
        )
      }
      process.stdout.write(
        'upgrade e2e: git-deploy plane booted on the root-owned App key with 0 restarts and no rollback\n'
      )
    }
    const images = observedReleaseImages(deployment, candidateFixture)
    for (const [service, evidence] of Object.entries(images)) {
      if (!evidence.digestPresent) {
        throw new Error(
          `${service} did not converge to the candidate digest ${evidence.expectedRepositoryDigest} (${evidence.image})`
        )
      }
      if (!evidence.image.endsWith(`:${options.candidate}`)) {
        throw new Error(
          `${service} still runs ${evidence.image}, expected tag ${options.candidate}`
        )
      }
    }
    if (options.stateDiff) {
      const upgradedProject = run('docker', [
        'inspect',
        '--format',
        '{{index .Config.Labels "com.docker.compose.project"}}',
        deployment.serviceContainer('plane'),
      ]).trim()
      const freshSubnetOctet = 100 + ((process.pid + 50) % 100)
      checkFreshInstallParity({
        run,
        log: (message) => process.stdout.write(`upgrade e2e: ${message}\n`),
        root,
        candidateDir,
        candidateVersion: candidateFixture.version,
        materializeEnv: ({ configRoot: freshConfigRoot, envFile: freshEnvFile }) =>
          materializeDeploymentEnv({
            fixture: candidateFixture,
            checkoutDir: candidateDir,
            configRoot: freshConfigRoot,
            envFile: freshEnvFile,
            ofctlPath: installedOfctl.path,
            gitDeploy: options.gitDeploy,
            updateChannel: chain.track,
            subnetOctet: freshSubnetOctet,
          }),
        profiles: ['update', 'tls', ...(options.gitDeploy ? ['gitdeploy'] : [])],
        upgraded: {
          project: upgradedProject,
          composeArgs: deployment.baseArgs,
          configRoot,
        },
      })
      process.stdout.write(
        `upgrade e2e: upgraded install matches a fresh ${candidateFixture.version} install outside the database\n`
      )
    }
    // The candidate backup-runner must still run both its scheduled cadence
    // and a manual backup after the upgrade, including through the
    // file-backed Postgres password secret.
    const runnerStartedAt = Date.parse(
      run('docker', [
        'inspect',
        '--format',
        '{{.State.StartedAt}}',
        deployment.serviceContainer('backup-runner'),
      ]).trim()
    )
    const scheduledBackup = await waitFor(
      async () => {
        const { backups } = await seedData.data('GET', '/api/v1/backups')
        const job = backups.find(
          (backup) =>
            backup.kind === 'scheduled' &&
            backup.requestedAt &&
            Date.parse(backup.requestedAt) >= runnerStartedAt
        )
        if (!job) return null
        if (job.status === 'failed') {
          throw new Error(`candidate scheduled backup failed: ${job.error ?? 'no error reported'}`)
        }
        return job.status === 'done' ? job : null
      },
      'candidate scheduled backup done',
      240_000,
      2_000
    )
    if (!(scheduledBackup.artifactBytes > 0)) {
      throw new Error('candidate scheduled backup produced no artifact')
    }
    process.stdout.write(
      `upgrade e2e: candidate scheduled backup ${scheduledBackup.id} succeeded\n`
    )
    await verifyBackupDrill({
      api: seedData.api,
      waitFor,
      composeArgs: deployment.baseArgs.slice(1),
      plane: `http://127.0.0.1:${PLANE_PORT}`,
      adminToken: env.planeAdminToken,
    })
    process.stdout.write('upgrade e2e: candidate backup drill succeeded\n')
    if (options.rollback) {
      process.stdout.write(`upgrade e2e: requesting updater rollback to ${options.baseline}\n`)
      const rollbackStarted = deployment.updaterApi('POST', '/v1/rollback', {
        targetVersion: options.baseline,
        confirmTarget: options.baseline,
      })
      if (
        rollbackStarted.status === 409 &&
        rollbackStarted.json?.error?.code === 'ROLLBACK_REQUIRES_BACKUP'
      ) {
        const reason = rollbackStarted.json.error.message ?? 'the plane schema changed'
        process.stdout.write(`upgrade e2e: rollback not applicable: ${reason}\n`)
        rollbackOutcome = { skipped: 'ROLLBACK_REQUIRES_BACKUP', reason }
      } else if (rollbackStarted.status !== 202) {
        throw new Error(
          `rollback request failed: ${rollbackStarted.status} ${rollbackStarted.text}`
        )
      } else {
        const rollbackJobId = rollbackStarted.json?.data?.job?.id
        if (!rollbackJobId) {
          throw new Error(`rollback response has no job id: ${rollbackStarted.text}`)
        }
        process.stdout.write(`upgrade e2e: rollback job ${rollbackJobId}\n`)
        const rollbackJob = await waitFor(
          async () => {
            const result = deployment.updaterApi('GET', `/v1/jobs/${rollbackJobId}`)
            if (result.status !== 200) {
              throw new Error(`rollback job poll ${result.status}: ${result.text}`)
            }
            const current = result.json?.data?.job
            if (!current) throw new Error('rollback job poll returned no job')
            if (current.status === 'QUEUED' || current.status === 'RUNNING') return null
            return current
          },
          'rollback job terminal',
          20 * 60_000,
          5_000
        )
        process.stdout.write(
          `upgrade e2e: rollback job ${rollbackJob.id} ${rollbackJob.status} step=${rollbackJob.step}${
            rollbackJob.error ? ` error=${rollbackJob.error}` : ''
          }\n`
        )
        if (rollbackJob.status !== 'SUCCEEDED' || rollbackJob.rollback?.verified !== true) {
          throw new Error(
            `rollback job ended ${rollbackJob.status}${
              rollbackJob.error ? `: ${rollbackJob.error}` : ''
            }\n\n${deployment.logsTail(120)}`
          )
        }
        try {
          await deployment.waitHealthy(COMPOSE_WAIT_SECONDS * 1000, { afterDeploy: true })
        } catch (error) {
          throw new Error(
            `rollback health did not converge: ${error.message}\n\n${deployment.logsTail(120)}`,
            { cause: error }
          )
        }
        await waitFor(
          async () => (await fetch(`http://127.0.0.1:${PLANE_PORT}/healthz`)).ok,
          'plane health after rollback',
          180_000
        )

        const rolledBack = await apiSnapshot(seedData)
        rolledBack.database = databaseSnapshot(deployment, seedData)
        rolledBack.version = baselineFixture.version
        rolledBack.rollback = { backupFiles: after.rollback.backupFiles }
        try {
          assertSurvived(
            { ...before, version: baselineFixture.version, rollback: { backupFiles: [] } },
            rolledBack,
            { growth: ['database.audit.count'], ignored: ['rollback'] }
          )
        } catch (error) {
          process.stderr.write(`${error.message}\n\n${deployment.logsTail(120)}\n`)
          throw error
        }

        const rollbackImages = observedReleaseImages(deployment, baselineFixture)
        for (const [service, evidence] of Object.entries(rollbackImages)) {
          if (!evidence.digestPresent) {
            throw new Error(
              `${service} did not converge to the baseline digest ${evidence.expectedRepositoryDigest} (${evidence.image})`
            )
          }
          if (!evidence.image.endsWith(`:${options.baseline}`)) {
            throw new Error(
              `${service} still runs ${evidence.image}, expected tag ${options.baseline}`
            )
          }
        }

        // A baseline predating #2000 has no storage-init: after rollback its
        // reconcile hook depended on the helper restoring the legacy owner-only
        // modes, so assert they are still in place. Newer baselines rerun
        // storage-init on compose up and normalize the group modes again.
        const baselineHasStorageInit = existsSync(
          join(checkoutDir, 'deploy', 'docker', 'all-in-one', 'storage-init.mjs')
        )
        const restoredLegacyPermissions = (rollbackJob.log ?? []).some((line) =>
          line.includes('rollback-permissions: restored legacy config permissions')
        )
        if (restoredLegacyPermissions === baselineHasStorageInit) {
          throw new Error(
            baselineHasStorageInit
              ? 'rollback ran the legacy config permission helper for a baseline that ships storage-init'
              : 'rollback job log has no legacy config permission restoration evidence'
          )
        }
        if (!baselineHasStorageInit) {
          assertLegacyConfigModes({ deployment, configRoot, envFile })
          process.stdout.write(
            'upgrade e2e: rollback restored legacy config ownership and modes for the pre-#2000 reconcile\n'
          )
        }
        rollbackOutcome = { job: rollbackJob, images: rollbackImages }
        process.stdout.write(
          `upgrade e2e: rollback to ${options.baseline} verified healthy without data loss\n`
        )
      }
    }
    process.stdout.write(
      `upgrade e2e: survived ${upgradeRoute} without data loss; rollback backup present\n`
    )
    process.stdout.write(
      `${JSON.stringify(
        { chain: upgradeJobs, job, images, rollback: after.rollback, rollbackJob: rollbackOutcome },
        null,
        2
      )}\n`
    )
    succeeded = true
  } finally {
    if (options.keep) {
      process.stderr.write(`upgrade e2e: keeping ${root}\n`)
    } else {
      deployment.composeTry(['down', '-v', '--remove-orphans'], { timeout: 120_000 })
      removeTempRoot(root)
    }
    if (!succeeded && options.keep) {
      process.stderr.write('upgrade e2e: run failed; deployment retained for inspection\n')
    }
  }
}

const invokedAsScript =
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
if (invokedAsScript) {
  main().catch((error) => {
    process.stderr.write(`upgrade e2e FAILED: ${error instanceof Error ? error.message : error}\n`)
    process.exit(1)
  })
}
