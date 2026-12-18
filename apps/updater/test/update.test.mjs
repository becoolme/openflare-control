import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { access, mkdtemp, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JobStore } from '../lib/jobs.mjs'
import { execText as realExecText } from '../lib/proc.mjs'
import {
  performRollback,
  performUpdate,
  readPendingContainerCleanups,
  recordPendingContainerCleanup,
  removeProjectServiceContainers,
  retryPendingContainerCleanups,
  rolloutStagePlan,
} from '../lib/update.mjs'
import { RELEASE_TRAIN_IMAGE_NAMES } from '../lib/releaseImageDigests.mjs'
import {
  FAILURE_COMPOSE_STDERR_MAX_LINES,
  FAILURE_DIAGNOSTICS_MAX_LINES,
} from '../lib/failureDiagnostics.mjs'

const baseServices = [
  'postgres',
  'redis',
  'init-bundle',
  'plane',
  'cell-init',
  'of-host',
  'cell-controller',
  'of-provider',
  'of-sql',
  'console',
]
const targetServices = [...baseServices, 'updater']
const existingServices = [
  'postgres',
  'redis',
  'plane',
  'of-host',
  'cell-controller',
  'of-provider',
  'of-sql',
  'console',
  'updater',
]

function healthyRows({ failed = [], extraRows = [] } = {}) {
  const longRunning = [
    'postgres',
    'redis',
    'plane',
    'console',
    'of-host',
    'cell-controller',
    'of-provider',
    'of-sql',
  ].map((service) => ({
    ID: `id-${service}`,
    Name: `openflare-all-in-one-${service}-1`,
    Project: 'openflare-all-in-one',
    Service: service,
    State: failed.includes(service) ? 'exited' : 'running',
    Health: failed.includes(service) ? '' : 'healthy',
    ExitCode: failed.includes(service) ? 1 : 0,
  }))
  return JSON.stringify([
    ...longRunning,
    // One-shot init services converge through a clean exit, never through a
    // running state: cell-init is a completion dependency in the compose
    // model; init-bundle is the no-restart task shape (like silo-init) that
    // nothing depends on.
    ...['cell-init', 'init-bundle'].map((service) => ({
      ID: `id-${service}`,
      Name: `openflare-all-in-one-${service}-1`,
      Project: 'openflare-all-in-one',
      Service: service,
      State: 'exited',
      Health: '',
      ExitCode: 0,
    })),
    ...extraRows,
  ])
}

function containerRow(service, { state = 'running', exitCode = 0 } = {}) {
  return {
    ID: `id-${service}`,
    Name: `openflare-all-in-one-${service}-1`,
    Project: 'openflare-all-in-one',
    Service: service,
    State: state,
    Health: '',
    ExitCode: exitCode,
  }
}

function requirementsText({
  extraEnv = [],
  generatedSecrets = [],
  requiredFiles = [],
  reconcileRequired = true,
} = {}) {
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      requiredEnv: [
        { key: 'OPENFLARE_IMAGE_TAG' },
        { key: 'OPENFLARE_CONFIG_ROOT' },
        { key: 'OPENFLARE_ENV_FILE' },
        { key: 'POSTGRES_PASSWORD', secret: true },
        { key: 'REDIS_PASSWORD', secret: true },
        { key: 'PLANE_ADMIN_TOKEN', secret: true },
        { key: 'PLANE_SIGNING_SECRET', secret: true },
        { key: 'PLANE_SECRETS_KEY', secret: true },
        { key: 'CONSOLE_AUTH_PASSWORD', secret: true },
        { key: 'OPENFLARE_UPDATER_TOKEN', secret: true, profiles: ['update'] },
        ...extraEnv,
      ],
      generatedSecrets,
      requiredFiles,
      reconcile: {
        script: 'scripts/all-in-one-reconcile.mjs',
        required: reconcileRequired,
      },
    },
    null,
    2
  )}\n`
}

function deploymentEnv(configRoot, envFile, { pinTag = 'v0.7.4', ofctlPath = null } = {}) {
  return [
    '# authoritative external deployment configuration',
    `OPENFLARE_IMAGE_TAG=${pinTag}`,
    `OPENFLARE_CONFIG_ROOT=${configRoot}`,
    `OPENFLARE_ENV_FILE=${envFile}`,
    ...(ofctlPath ? [`OPENFLARE_OFCTL_PATH=${ofctlPath}`] : []),
    'POSTGRES_PASSWORD=postgres-secret',
    'REDIS_PASSWORD=redis-secret',
    'OF_CACHE_PURGE_TOKEN=purge-token-secret',
    'OF_R2_ACCESS_KEY=r2-access-key',
    'OF_R2_SECRET_KEY=r2-secret-key',
    'OF_R2_BINDING_ACCESS_KEY=r2-binding-access',
    'OF_R2_BINDING_SECRET_KEY=r2-binding-secret',
    'PLANE_ADMIN_TOKEN=plane-admin-secret',
    'PLANE_SIGNING_SECRET=plane-signing-secret',
    'PLANE_SECRETS_KEY=plane-secrets-key',
    'CONSOLE_AUTH_PASSWORD=console-password',
    'OPENFLARE_UPDATER_TOKEN=updater-token',
    'COMPOSE_PROFILES=update,customfuture',
    'UNRELATED_OPERATOR_KEY=preserve-me',
    '',
  ].join('\n')
}

async function makeDeployment({
  requirements = requirementsText(),
  reconcileScript = true,
  pinTag = 'v0.7.4',
  ofctlPath = null,
} = {}) {
  const repo = await mkdtemp(join(tmpdir(), 'openflare-update-repo-'))
  const configRoot = await mkdtemp(join(tmpdir(), 'openflare-update-config-'))
  const envFile = join(configRoot, '.env')
  await mkdir(join(repo, '.git'), { recursive: true })
  await mkdir(join(repo, 'apps', 'updater'), { recursive: true })
  await writeFile(join(repo, 'apps', 'updater', 'release-requirements.json'), requirements)
  if (reconcileScript) {
    await mkdir(join(repo, 'scripts'), { recursive: true })
    await writeFile(
      join(repo, 'scripts', 'all-in-one-reconcile.mjs'),
      '// fixture; performUpdate mocks its execution\n'
    )
  }
  await writeFile(envFile, deploymentEnv(configRoot, envFile, { pinTag, ofctlPath }), {
    mode: 0o600,
  })
  const initialDigestLines = [
    ...new Set(existingServices.map((service) => fixtureImage(service, 'v0.7.4'))),
  ].map((image) => {
    const digest = createHash('sha256').update(image).digest('hex')
    return `${image} ${imageRepositoryForTest(image)}@sha256:${digest}`
  })
  await writeFile(join(configRoot, 'image-digests.txt'), `${initialDigestLines.join('\n')}\n`, {
    mode: 0o644,
  })
  await writeFile(
    join(repo, 'docker-compose.all-in-one.yml'),
    'services:\n  plane:\n    image: example/openflare-plane:${OPENFLARE_IMAGE_TAG:-v0.7.4}\n'
  )
  return { repo, configRoot, envFile, requirements }
}

// The updater reads the mounted Docker socket's group when the env file does
// not record OF_DOCKER_SOCKET_GID. Tests never touch the host socket; a
// deliberately non-999 gid proves the compose fallback is not what is used.
const FIXTURE_DOCKER_SOCKET_GID = 4242

function fixtureDockerSocketStat({ gid = FIXTURE_DOCKER_SOCKET_GID, socket = true } = {}) {
  return async () => ({ gid, isSocket: () => socket })
}

function imageRepositoryForTest(reference) {
  let name = reference.split('@')[0]
  const slash = name.lastIndexOf('/')
  const colon = name.lastIndexOf(':')
  if (colon > slash) name = name.slice(0, colon)
  return name
}

function fixtureImage(service, tag) {
  if (service === 'postgres')
    return 'postgres:16@sha256:ce81150802644ddfac1db4da9e63be6f2a3818aa6ee98a7a28838aeea65dc37a'
  if (service === 'redis')
    return 'redis:7-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe'
  if (service === 'traefik')
    return 'traefik:v3.7.20@sha256:8301d6f60957a422f98918aacf2b01482abde3e74ead3719aabdb7c64045fe28'
  if (service === 'init-bundle')
    return 'alpine/socat:1.8.0.3@sha256:beb4a68d9e4fe6b0f21ea774a0fde6c31f580dde6368939ed70100c5385b015e'
  const roles = {
    plane: 'plane',
    console: 'console',
    updater: 'updater',
    'cell-init': 'plane',
    'init-bundle': 'socat',
    'of-host': 'host',
    'cell-controller': 'cell-controller',
    'of-provider': 'provider',
    'of-sql': 'sql',
    'git-runner': 'git-runner',
    'git-builder': 'git-builder',
    'of-container-agent': 'container-agent',
    'of-container-runner': 'container-agent',
    'of-container-gateway': 'container-agent',
    'of-tcp-ingress': 'container-agent',
    'future-daemon': 'container-agent',
  }
  return `localhost:5555/openflare-${roles[service] ?? 'plane'}:${tag}`
}

function stampedFixtureImage(image) {
  if (!image.includes('/openflare-') || image.includes('@sha256:')) return image
  return `${image}@sha256:${createHash('sha256').update(image).digest('hex')}`
}

function fixtureComposeModel(services, tag, { stamped = false } = {}) {
  const completionDependent = new Set(['of-host', 'of-provider', 'of-sql'])
  // Honest restart-policy shape mirroring the real compose file: long-running
  // services restart unless-stopped; one-shot init tasks never restart.
  const noRestart = new Set(['cell-init', 'init-bundle'])
  return {
    services: Object.fromEntries(
      services.map((service) => [
        service,
        {
          image: stamped
            ? stampedFixtureImage(fixtureImage(service, tag))
            : fixtureImage(service, tag),
          restart: noRestart.has(service) ? 'no' : 'unless-stopped',
          ...(service === 'git-runner'
            ? {
                environment: {
                  GIT_BUILDER_IMAGE: stamped
                    ? stampedFixtureImage(fixtureImage('git-builder', tag))
                    : fixtureImage('git-builder', tag),
                },
              }
            : {}),
          ...(completionDependent.has(service)
            ? {
                depends_on: {
                  'cell-init': { condition: 'service_completed_successfully', required: true },
                },
              }
            : {}),
        },
      ])
    ),
  }
}

function fixtureTagFromEnvFile(envFile) {
  try {
    return readFileSync(envFile, 'utf8').match(/^OPENFLARE_IMAGE_TAG=(.+)$/m)?.[1] ?? 'v0.7.4'
  } catch {
    return 'v0.7.4'
  }
}

function composeActionArgs(args) {
  let index = 1
  while (index < args.length && ['--project-directory', '--env-file', '-f'].includes(args[index])) {
    index += 2
  }
  return args.slice(index)
}

// The commit the fake git rev-parse resolves every release tag to. The
// fixture digest evidence binds exactly this commit so the commit-binding
// verification passes in the happy path and can be broken deliberately.
// Git commit SHAs are SHA-1: exactly 40 lowercase hex, matching the
// installer-side and updater-side commit-binding validation.
const FIXTURE_TAG_COMMIT = createHash('sha256')
  .update('fixture-tag-commit')
  .digest('hex')
  .slice(0, 40)

function fixtureOfctlSha256(tag) {
  return createHash('sha256').update(`fixture-ofctl:${tag}`).digest('hex')
}

function releaseDigestFixtureText(
  tag,
  { digestOverrides = {}, commit = FIXTURE_TAG_COMMIT, contentMarker = '' } = {}
) {
  const lines = RELEASE_TRAIN_IMAGE_NAMES.map((name) => {
    const reference = `localhost:5555/${name}:${tag}`
    const digest = digestOverrides[name] ?? createHash('sha256').update(reference).digest('hex')
    return `ghcr.io/becoolme/${name}@sha256:${digest}`
  })
  const commitLine = commit === null ? '' : `# commit: ${commit}\n`
  return `# fixture release digest evidence${contentMarker}\n# tag: ${tag}\n${commitLine}# ofctl-sha256: ${fixtureOfctlSha256(tag)}\n${lines.join('\n')}\n`
}

// Shape-valid sigstore bundle fixture. Discovery and the update flow validate
// bundle shape; the cryptographic verification itself is faked at the cosign
// execution boundary by the fixture cosign below, which is the honest seam:
// the tests exercise the updater's wiring, not sigstore cryptography (that is
// covered end-to-end by scripts/test/sigstore-verification.test.mjs with the
// real cosign binary and a real keyless bundle).
const FIXTURE_BUNDLE_JSON = JSON.stringify({
  mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
  verificationMaterial: {},
  dsseEnvelope: {},
})

function releaseBundleFixtureFetch({ bundleStatus = 200, bundleText = FIXTURE_BUNDLE_JSON } = {}) {
  return {
    ok: bundleStatus === 200,
    status: bundleStatus,
    text: async () => (bundleStatus === 200 ? bundleText : ''),
  }
}

/** Write the fixture cosign executable into `dir` and return the sigstore
 *  config object performUpdate consumes. The fixture is a shell script that
 *  validates the exact verify-blob argv shape and fails with cosign's real
 *  error strings when the artifact carries a negative-test content marker,
 *  so integration tests drive the genuine classification logic. Its sha256
 *  is computed honestly and pinned through the same code path as the real
 *  verifier, including the pin-verification of the "embedded" binary. */
async function writeFixtureCosign(dir) {
  const script = `#!/bin/sh
# fixture cosign: positional verify-blob argv contract
if [ "$1" = "version" ]; then
  echo "fixture cosign v0.0.0"
  exit 0
fi
[ "$1" = "verify-blob" ] || { echo "fixture cosign: unexpected subcommand $1" >&2; exit 9; }
[ "$2" = "--bundle" ] || { echo "fixture cosign: unexpected flag $2" >&2; exit 9; }
bundle="$3"
[ "$4" = "--certificate-identity" ] || { echo "fixture cosign: missing identity flag" >&2; exit 9; }
identity="$5"
[ "$6" = "--certificate-oidc-issuer" ] || { echo "fixture cosign: missing issuer flag" >&2; exit 9; }
issuer="$7"
shift 7
if [ "$1" = "--trusted-root" ]; then shift 2; fi
artifact="$1"
[ -n "$artifact" ] || { echo "fixture cosign: missing artifact" >&2; exit 9; }
[ -s "$bundle" ] || { echo "fixture cosign: missing bundle" >&2; exit 9; }
[ -f "$artifact" ] || { echo "fixture cosign: missing artifact file" >&2; exit 9; }
case "$identity" in
  https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main) ;;
  *) echo "fixture cosign: unexpected identity $identity" >&2; exit 9 ;;
esac
[ "$issuer" = "https://token.actions.githubusercontent.com" ] || { echo "fixture cosign: unexpected issuer" >&2; exit 9; }
if grep -q WRONGIDENTITY "$artifact"; then
  echo "error: no matching CertificateIdentity found" >&2
  exit 1
fi
if grep -q TAMPERED "$artifact"; then
  echo "error: invalid signature when validating ASN.1 encoded signature" >&2
  exit 1
fi
echo "Verified OK"
exit 0
`
  const binPath = join(dir, 'fixture-cosign')
  await writeFile(binPath, script, { mode: 0o755 })
  const sha256 = createHash('sha256').update(script).digest('hex')
  return {
    allowUnsignedReleaseAssets: false,
    trustedRoot: null,
    cosignBin: binPath,
    cosignUrl: null,
    cosignSha256: sha256,
    binPath,
  }
}

let sharedCosignPromise = null
/** One lazily-created fixture cosign shared by the direct performUpdate call
 *  sites; runUpdate creates its own per-run copy through mockOptions. */
function sharedFixtureCosign() {
  sharedCosignPromise ??= (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openflare-fixture-cosign-'))
    return writeFixtureCosign(dir)
  })()
  return sharedCosignPromise
}

function releaseDigestFixtureFetch(tag, options = {}) {
  return async (url) => {
    if (String(url).endsWith('.sigstore.json'))
      return releaseBundleFixtureFetch(options.bundle ?? {})
    return {
      ok: true,
      status: 200,
      text: async () => releaseDigestFixtureText(tag, options),
    }
  }
}

async function releaseDigestFixtureFetchForUrl(url) {
  if (String(url).endsWith('.sigstore.json')) return releaseBundleFixtureFetch()
  return {
    ok: true,
    status: 200,
    text: async () =>
      releaseDigestFixtureText(
        String(url).match(/\/download\/([^/]+)\/image-digests\.txt/)?.[1] ?? 'v0.8.0'
      ),
  }
}

function makeExecMock(
  repo,
  {
    psRows = healthyRows(),
    requirements,
    extraMounts = [],
    stateDir = null,
    target = 'v0.8.0',
    addedInTarget = [],
    removedInTarget = [],
    targetBaseExtras = [],
    extraExisting = [],
    serviceSetExtras = [],
    // The version the running containers were actually created with — the
    // observed ground truth, deliberately independent of the env pin so
    // tests can model the stranded-pin divergence honestly. Either a single
    // tag for every service or a per-service map for mixed-version states.
    runningVersion = 'v0.7.4',
    dockerRuntimes = '{"runsc":{},"runc":{}}',
    initiallyMissingImages = [],
    schemaChanges = [],
    stampedComposeImages = false,
    // Optional observer invoked before every mocked command, e.g. to inspect
    // the env file exactly when compose is about to recreate services.
    observeExec = null,
    // Container-log fixtures keyed by service or raw container handle. The
    // default is empty output, matching a container that wrote nothing.
    dockerLogs = {},
  } = {}
) {
  const calls = []
  const missingImages = new Set(initiallyMissingImages)
  const currentExisting = [...existingServices, ...extraExisting]
  const stateMount = stateDir
    ? [
        {
          Type: 'volume',
          Name: 'openflare-all-in-one_updater-state',
          Source: `/var/lib/docker/volumes/openflare-all-in-one_updater-state/_data`,
          Destination: stateDir,
        },
      ]
    : []
  // The compose file in effect depends on which release tag the checkout is
  // currently detached at: before the upgrade checkout (and again after a
  // rollback checkout) it describes the OLD release, in between the target.
  const checkedOutRef = () => {
    const checkouts = calls.filter((call) => call.cmd === 'git' && call.args.includes('checkout'))
    return checkouts.length ? checkouts.at(-1).args.at(-1) : null
  }
  const servicesForCheckout = () =>
    checkedOutRef() === `refs/tags/${target}`
      ? [...targetServices, ...serviceSetExtras, ...addedInTarget]
      : [...targetServices, ...serviceSetExtras, ...removedInTarget]
  const execTextImpl = async (cmd, args, options = {}) => {
    observeExec?.(cmd, args)
    calls.push({ cmd, args, env: options.env ?? {}, timeoutMs: options.timeoutMs })
    if (cmd.includes('openflare-sigstore-') && cmd.endsWith('/cosign')) {
      // The fixture cosign is a real executable and really runs: pin
      // verification, argv construction and failure classification all
      // exercise the production code path against genuine process behavior.
      return realExecText(cmd, args, options)
    }
    if (cmd === 'node') {
      return { stdout: 'reconcile fixture ok\n', stderr: '' }
    }
    if (cmd === 'docker' && args[0] === 'info' && args.includes('{{json .Runtimes}}')) {
      return { stdout: `${dockerRuntimes}\n`, stderr: '' }
    }
    if (cmd === 'docker' && args[0] === 'image' && args[1] === 'inspect') {
      const image = args[2]
      if (missingImages.has(image)) {
        throw new Error(`Error response from daemon: No such image: ${image}`)
      }
      const digestInput = image.includes('/openflare-') ? image.split('@')[0] : image
      const digest = createHash('sha256').update(digestInput).digest('hex')
      return {
        stdout: `${JSON.stringify([`${imageRepositoryForTest(image)}@sha256:${digest}`])}\n`,
        stderr: '',
      }
    }
    if (cmd === 'docker' && args[0] === 'pull') {
      missingImages.delete(args[1])
      return { stdout: `${args[1]}: pulled\n`, stderr: '' }
    }
    if (cmd === 'docker' && args[0] === 'inspect' && args.includes('{{.Config.Image}}')) {
      // Container image observation: one line per inspected container id, in
      // argument order — the reference the container was created with, which
      // is what compose would recreate and therefore the honest evidence of
      // the running version. Deliberately independent of the checkout/env
      // state: containers do not move when the pin does.
      const ids = args.slice(args.indexOf('{{.Config.Image}}') + 1)
      const out = ids.map((id) => {
        const service = id.replace(/^id-/, '')
        const tag =
          typeof runningVersion === 'string'
            ? runningVersion
            : (runningVersion[service] ?? 'v0.7.4')
        return fixtureImage(service, tag)
      })
      return { stdout: `${out.join('\n')}\n`, stderr: '' }
    }
    if (cmd === 'docker' && args[0] === 'inspect' && args.includes('{{json .Mounts}}')) {
      return {
        stdout: JSON.stringify([
          { Type: 'bind', Source: repo, Destination: repo },
          ...stateMount,
          ...extraMounts,
        ]),
        stderr: '',
      }
    }
    if (cmd === 'docker' && args[0] === 'inspect' && args.includes('{{.Image}}')) {
      return { stdout: 'sha256:beefbeefbeef\n', stderr: '' }
    }
    if (cmd === 'docker' && args[0] === 'run') {
      if (args.at(-1) === '/app/lib/ofctlRefreshHelper.mjs') {
        const env = args.filter((arg, index) => args[index - 1] === '-e')
        const target = env.find((entry) => entry.startsWith('OPENFLARE_OFCTL_TARGET='))
        return {
          stdout: `ofctl: replaced with ${target?.split('=')[1] ?? 'unknown'} (sha256:${'a'.repeat(64)})\n`,
          stderr: '',
        }
      }
      if (args.at(-1) === '/app/lib/rollbackPermissionsHelper.mjs') {
        return {
          stdout: 'rollback-permissions: restored legacy config permissions\n',
          stderr: '',
        }
      }
      return { stdout: 'helper-container-id\n', stderr: '' }
    }
    if (cmd === 'docker' && (args[0] === 'stop' || args[0] === 'rm')) {
      return { stdout: `${args.slice(1).join('\n')}\n`, stderr: '' }
    }
    if (cmd === 'docker' && args[0] === 'logs') {
      const handle = args.at(-1)
      const service = handle.startsWith('id-')
        ? handle.slice('id-'.length)
        : (handle.match(/^openflare-all-in-one-(.+)-1$/)?.[1] ?? handle)
      const fixture =
        typeof dockerLogs === 'function'
          ? await dockerLogs(handle, args)
          : (dockerLogs[service] ?? dockerLogs[handle])
      if (typeof fixture === 'string') return { stdout: fixture, stderr: '' }
      return fixture ?? { stdout: '', stderr: '' }
    }
    if (cmd === 'git') {
      if (args.includes('cat-file')) return { stdout: '', stderr: '' }
      if (args.includes('show')) return { stdout: requirements ?? '', stderr: '' }
      if (args.includes('diff')) {
        return {
          stdout: schemaChanges.length ? `${schemaChanges.join('\n')}\n` : '',
          stderr: '',
        }
      }
      if (args.includes('rev-parse') && args.includes('--is-inside-work-tree')) {
        return { stdout: 'true\n', stderr: '' }
      }
      if (args.includes('rev-parse') && args.includes('HEAD')) {
        return { stdout: `${FIXTURE_TAG_COMMIT}\n`, stderr: '' }
      }
      if (args.includes('rev-parse') && args.some((arg) => arg.includes('^{commit}'))) {
        return { stdout: `${FIXTURE_TAG_COMMIT}\n`, stderr: '' }
      }
      if (args.includes('status')) return { stdout: '', stderr: '' }
      return { stdout: '', stderr: '' }
    }
    if (cmd === 'docker' && args[0] === 'compose') {
      const rest = composeActionArgs(args)
      if (rest[0] === 'ps' && rest.includes('--services')) {
        return { stdout: `${currentExisting.join('\n')}\n`, stderr: '' }
      }
      if (rest[0] === 'config' && rest.includes('--services')) {
        const services =
          options.env?.COMPOSE_PROFILES === ''
            ? [...baseServices, ...targetBaseExtras]
            : servicesForCheckout()
        return { stdout: `${services.join('\n')}\n`, stderr: '' }
      }
      if (rest[0] === 'config' && rest.includes('--format')) {
        const services =
          options.env?.COMPOSE_PROFILES === ''
            ? [...baseServices, ...targetBaseExtras]
            : servicesForCheckout()
        const tag = fixtureTagFromEnvFile(options.env?.OPENFLARE_ENV_FILE)
        return {
          stdout: `${JSON.stringify(fixtureComposeModel(services, tag, { stamped: stampedComposeImages }))}\n`,
          stderr: '',
        }
      }
      if (rest[0] === 'ps' && rest.includes('--format')) {
        return { stdout: `${typeof psRows === 'function' ? psRows(calls) : psRows}\n`, stderr: '' }
      }
      return { stdout: '', stderr: '' }
    }
    throw new Error(`unexpected exec: ${cmd} ${args.join(' ')}`)
  }
  const execToFileImpl = async (cmd, args, file, options = {}) => {
    calls.push({
      cmd,
      args,
      env: options.env ?? {},
      outputFile: file,
      timeoutMs: options.timeoutMs,
    })
    await writeFile(file, 'x'.repeat(256), { mode: 0o600 })
  }
  return { calls, execTextImpl, execToFileImpl }
}

async function runUpdate(deployment, target = 'v0.8.0', mockOptions = {}) {
  const {
    updateChannel = 'stable',
    dockerSocketStatImpl = fixtureDockerSocketStat(),
    ...execMockOptions
  } = mockOptions
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create(target)
  const mock = makeExecMock(deployment.repo, {
    requirements: deployment.requirements,
    target,
    stateDir: state,
    ...execMockOptions,
  })

  const sigstore = mockOptions.sigstore ?? (await writeFixtureCosign(state))
  await performUpdate(job, store, {
    dockerSocketStatImpl,
    repoDir: deployment.repo,
    envFile: deployment.envFile,
    configRoot: deployment.configRoot,
    execTextImpl: mock.execTextImpl,
    execToFileImpl: mock.execToFileImpl,
    fetchImpl: mockOptions.fetchImpl ?? releaseDigestFixtureFetch(target),
    hostname: 'updater-test',
    updateChannel,
    sigstore,
    verifyTimeoutMs: 500,
    pollIntervalMs: 5,
  })
  return { job: await store.get(job.id), mock, state, sigstore }
}

function fixtureDigestEntries(services, tag) {
  return [...new Set(services.map((service) => fixtureImage(service, tag)))].map((image) => {
    const repositoryDigest = `${imageRepositoryForTest(image)}@sha256:${createHash('sha256')
      .update(image)
      .digest('hex')}`
    return {
      image,
      repositoryDigest,
      repositoryDigests: [repositoryDigest],
      digest: repositoryDigest.slice(repositoryDigest.indexOf('@') + 1),
    }
  })
}

function digestRecordText(entries) {
  return `${entries.map((entry) => `${entry.image} ${entry.repositoryDigest}`).join('\n')}\n`
}

/** Seed a completed update job (v0.8.0 from v0.7.4) and drive an
 *  operator-triggered rollback back to v0.7.4. The deployment env pin is
 *  v0.8.0, matching what the recorded update left behind. */
async function runRollback(deployment, { mockOptions = {}, sourceOverrides = {} } = {}) {
  const state = await mkdtemp(join(tmpdir(), 'openflare-rollback-state-'))
  const store = new JobStore(state)
  await store.init()
  const previousDigestEntries = fixtureDigestEntries(existingServices, 'v0.7.4')
  const source = await store.create('v0.8.0')
  source.status = 'SUCCEEDED'
  source.step = 'done'
  source.finishedAt = new Date().toISOString()
  source.result = {
    previousVersion: 'v0.7.4',
    backupFile: join(state, 'backups', 'source-postgres.sql'),
    backupEncrypted: true,
    updatedServices: targetServices.filter((service) => service !== 'updater'),
    pulledServices: [],
    verifiedServices: [],
  }
  source.imageDigests = {
    previous: {
      version: 'v0.7.4',
      services: existingServices,
      images: previousDigestEntries.map((entry) => entry.image),
      entries: previousDigestEntries,
      file: join(state, 'image-digests', 'source-previous-image-digests.txt'),
      recordedAt: new Date().toISOString(),
    },
  }
  Object.assign(source, sourceOverrides)
  await store.save(source)

  // The successful update moved the canonical record forward. A verified
  // rollback must put the previous release's evidence back.
  await writeFile(
    join(deployment.configRoot, 'image-digests.txt'),
    digestRecordText(fixtureDigestEntries(existingServices, 'v0.8.0'))
  )

  const job = await store.create('v0.7.4')
  job.kind = 'rollback'
  job.fromVersion = 'v0.8.0'
  job.sourceUpdateJobId = source.id
  await store.save(job)

  const mock = makeExecMock(deployment.repo, {
    requirements: deployment.requirements,
    target: 'v0.8.0',
    stateDir: state,
    ...mockOptions,
  })
  await performRollback(job, store, {
    repoDir: deployment.repo,
    envFile: deployment.envFile,
    configRoot: deployment.configRoot,
    execTextImpl: mock.execTextImpl,
    execToFileImpl: mock.execToFileImpl,
    hostname: 'updater-test',
    verifyTimeoutMs: 500,
    pollIntervalMs: 5,
    sourceJob: await store.get(source.id),
  })
  return { job: await store.get(job.id), mock, state, source }
}

test('missing release digest evidence fails preflight before backup, checkout, or env mutation', async () => {
  const deployment = await makeDeployment()
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    fetchImpl: async () => ({ ok: false, status: 404, text: async () => 'not found' }),
  })

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /unable to download release image digest evidence/)
  assert.match(finished.error, /HTTP 404/)
  assert.match(finished.error, /no rollback needed/)
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'git' && call.args.includes('checkout')).length,
    0,
    'release-evidence failure happens before checkout'
  )
  assert.equal(
    mock.calls.filter((call) => call.outputFile?.includes('postgres.sql')).length,
    0,
    'release-evidence failure happens before backup'
  )
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
})

test('a post-pull release digest mismatch stops before rollout and rolls back checkout/env state', async () => {
  const deployment = await makeDeployment()
  const { job: finished } = await runUpdate(deployment, 'v0.8.0', {
    fetchImpl: releaseDigestFixtureFetch('v0.8.0', {
      digestOverrides: { 'openflare-plane': 'f'.repeat(64) },
    }),
  })

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'pull')
  assert.match(finished.error, /pulled digest mismatch/)
  assert.match(finished.error, /release evidence requires sha256:f+/)
  assert.equal(finished.rollback?.verified, true)
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
  const canonicalRecord = await readFile(join(deployment.configRoot, 'image-digests.txt'), 'utf8')
  assert.doesNotMatch(canonicalRecord, /openflare-plane:v0\.8\.0/)
  assert.equal(
    finished.imageDigests.releaseVerification,
    undefined,
    'verification evidence is not recorded as passed on a mismatch'
  )
})

test('performUpdate records the detected Docker socket group before compose recreates services', async () => {
  const deployment = await makeDeployment()
  const envAtComposeUp = []
  const { job: finished } = await runUpdate(deployment, 'v0.8.0', {
    dockerSocketStatImpl: fixtureDockerSocketStat({ gid: 4242 }),
    observeExec: (cmd, args) => {
      if (cmd === 'docker' && args[0] === 'compose' && composeActionArgs(args).includes('up')) {
        envAtComposeUp.push(readFileSync(deployment.envFile, 'utf8'))
      }
    },
  })

  assert.equal(finished.status, 'SUCCEEDED')
  assert.ok(envAtComposeUp.length > 0, 'the update recreated services through compose up')
  for (const env of envAtComposeUp) {
    assert.match(env, /^OF_DOCKER_SOCKET_GID=4242$/m, 'compose never runs with the 999 fallback')
  }
  const finalEnv = await readFile(deployment.envFile, 'utf8')
  assert.equal(finalEnv.match(/^OF_DOCKER_SOCKET_GID=/gm).length, 1)
  assert.match(finalEnv, /^OPENFLARE_IMAGE_TAG=v0\.8\.0$/m)
  assert.match(finalEnv, /^UNRELATED_OPERATOR_KEY=preserve-me$/m)
  assert.ok(finished.log.some((line) => line.includes('env: recorded OF_DOCKER_SOCKET_GID=4242')))
})

test('performUpdate replaces an empty Docker socket group entry with the detected group', async () => {
  const deployment = await makeDeployment()
  await withEnvLine(deployment, 'OF_DOCKER_SOCKET_GID=')
  const { job: finished } = await runUpdate(deployment, 'v0.8.0', {
    dockerSocketStatImpl: fixtureDockerSocketStat({ gid: 991 }),
  })

  assert.equal(finished.status, 'SUCCEEDED')
  const finalEnv = await readFile(deployment.envFile, 'utf8')
  assert.deepEqual(finalEnv.match(/^OF_DOCKER_SOCKET_GID=.*$/gm), ['OF_DOCKER_SOCKET_GID=991'])
})

test('performUpdate keeps a recorded Docker socket group and does not rewrite it', async () => {
  const deployment = await makeDeployment()
  await withEnvLine(deployment, 'OF_DOCKER_SOCKET_GID=998')
  const { job: finished } = await runUpdate(deployment, 'v0.8.0', {
    dockerSocketStatImpl: fixtureDockerSocketStat({ gid: 4242 }),
  })

  assert.equal(finished.status, 'SUCCEEDED')
  const finalEnv = await readFile(deployment.envFile, 'utf8')
  assert.deepEqual(finalEnv.match(/^OF_DOCKER_SOCKET_GID=.*$/gm), ['OF_DOCKER_SOCKET_GID=998'])
  assert.ok(
    finished.log.some((line) => /OF_DOCKER_SOCKET_GID=998 differs from the group/.test(line)),
    'a recorded value that disagrees with the socket is surfaced'
  )
  assert.ok(!finished.log.some((line) => line.includes('env: recorded OF_DOCKER_SOCKET_GID')))
})

test('performUpdate fails closed before any mutation when the Docker socket group cannot be detected', async () => {
  for (const [name, statImpl, pattern] of [
    [
      'missing socket',
      async () => {
        throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })
      },
      /\/var\/run\/docker\.sock is not accessible/,
    ],
    ['not a socket', fixtureDockerSocketStat({ socket: false }), /is not a socket/],
  ]) {
    const deployment = await makeDeployment()
    const before = await readFile(deployment.envFile, 'utf8')
    const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
      dockerSocketStatImpl: statImpl,
    })

    assert.equal(finished.status, 'FAILED', name)
    assert.equal(finished.step, 'preflight', name)
    assert.match(finished.error, /cannot determine the Docker socket group/, name)
    assert.match(finished.error, pattern, name)
    assert.equal(
      mock.calls.filter((call) => call.cmd === 'git' && call.args.includes('checkout')).length,
      0,
      `${name}: no checkout`
    )
    assert.equal(await readFile(deployment.envFile, 'utf8'), before, `${name}: env untouched`)
  }
})

test('performUpdate refuses a non-numeric recorded Docker socket group', async () => {
  const deployment = await makeDeployment()
  await withEnvLine(deployment, 'OF_DOCKER_SOCKET_GID=docker')
  const { job: finished } = await runUpdate(deployment)

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(
    finished.error,
    /OF_DOCKER_SOCKET_GID=docker in the env file is not a numeric group id/
  )
})

test('a target-only first-party service unknown to the static pull inventory is pre-pulled and digest-verified', async () => {
  const deployment = await makeDeployment()
  const { job: finished } = await runUpdate(deployment, 'v0.8.0', {
    addedInTarget: ['future-daemon'],
    targetBaseExtras: ['future-daemon'],
    psRows: healthyRows({ extraRows: [containerRow('future-daemon')] }),
  })

  assert.equal(finished.status, 'SUCCEEDED')
  assert.ok(
    finished.result.pulledServices.includes('future-daemon'),
    'future first-party service is pulled before rollout even though the old updater has no static service name for it'
  )
  assert.ok(
    finished.imageDigests.target.entries.some((entry) =>
      entry.image.includes('openflare-container-agent:v0.8.0')
    ),
    'future service image is part of target digest evidence'
  )
})

test('performUpdate uses the external env file, validates requirements, reconciles, then self-refreshes', async () => {
  const deployment = await makeDeployment()
  const { repo, configRoot, envFile } = deployment
  const fixtureCosign = await sharedFixtureCosign()
  const trustedRoot = join(configRoot, 'sigstore-trusted-root.json')
  await writeFile(trustedRoot, '{"fixture":true}\n', { mode: 0o600 })
  const sigstore = { ...fixtureCosign, trustedRoot }
  const { job: finished, mock, state } = await runUpdate(deployment, 'v0.8.0', { sigstore })
  const { calls } = mock

  assert.equal(finished.status, 'SUCCEEDED')
  assert.equal(finished.step, 'done')
  const finalEnv = await readFile(envFile, 'utf8')
  assert.match(finalEnv, /^OPENFLARE_IMAGE_TAG=v0\.8\.0$/m)
  assert.match(finalEnv, /^PLANE_ADMIN_TOKEN=plane-admin-secret$/m)
  assert.match(finalEnv, /^UNRELATED_OPERATOR_KEY=preserve-me$/m)
  assert.equal((await stat(envFile)).mode & 0o777, 0o600)
  await assert.rejects(access(join(repo, '.env')), /ENOENT/)

  assert.deepEqual(finished.result.pulledServices, [
    'plane',
    'console',
    'cell-init',
    'of-host',
    'cell-controller',
    'of-provider',
    'of-sql',
    'updater',
  ])
  assert.ok(finished.result.verifiedServices.includes('cell-init'))
  assert.equal(finished.imageDigests.previous.version, 'v0.7.4')
  assert.equal(finished.imageDigests.target.version, 'v0.8.0')
  assert.equal(finished.imageDigests.converged.version, 'v0.8.0')
  assert.equal(finished.imageDigests.canonical.version, 'v0.8.0')
  assert.equal(finished.imageDigests.canonicalRecordPath, join(configRoot, 'image-digests.txt'))
  for (const phase of ['previous', 'target', 'converged']) {
    assert.ok(
      finished.imageDigests[phase].entries.length > 0,
      `${phase} digest evidence is present`
    )
    for (const entry of finished.imageDigests[phase].entries) {
      assert.match(entry.digest, /^sha256:[a-f0-9]{64}$/)
      assert.ok(entry.repositoryDigest.endsWith(`@${entry.digest}`))
    }
  }
  assert.ok(
    finished.imageDigests.target.services.includes('updater'),
    'target pull evidence covers the complete OpenFlare release train'
  )
  assert.ok(!finished.imageDigests.target.services.includes('postgres'))

  const targetPlaneImage = fixtureImage('plane', 'v0.8.0')
  const targetPlaneDigest = createHash('sha256').update(targetPlaneImage).digest('hex')
  const targetPlaneLine = `${targetPlaneImage} localhost:5555/openflare-plane@sha256:${targetPlaneDigest}`
  const canonicalRecord = await readFile(join(configRoot, 'image-digests.txt'), 'utf8')
  assert.ok(canonicalRecord.includes(targetPlaneLine))
  assert.ok(canonicalRecord.includes(fixtureImage('updater', 'v0.8.0')))
  assert.match(
    canonicalRecord,
    /^postgres:16@sha256:ce81150802644ddfac1db4da9e63be6f2a3818aa6ee98a7a28838aeea65dc37a postgres@sha256:[a-f0-9]{64}$/m
  )
  assert.doesNotMatch(canonicalRecord, /openflare-plane:v0\.7\.4/)
  assert.equal((await stat(join(configRoot, 'image-digests.txt'))).mode & 0o777, 0o644)

  const evidenceFiles = await readdir(join(state, 'image-digests'))
  assert.deepEqual(
    evidenceFiles.sort(),
    [
      `${finished.id}-previous-image-digests.txt`,
      `${finished.id}-target-image-digests.txt`,
      `${finished.id}-converged-image-digests.txt`,
    ].sort()
  )
  assert.ok(
    (await readFile(finished.imageDigests.target.file, 'utf8')).includes(targetPlaneLine),
    'job-scoped target evidence is durable before canonical record promotion'
  )
  const serializedJob = JSON.stringify(finished)
  for (const secret of [
    'postgres-secret',
    'redis-secret',
    'plane-admin-secret',
    'plane-signing-secret',
    'plane-secrets-key',
    'console-password',
    'updater-token',
  ]) {
    assert.equal(serializedJob.includes(secret), false, `job state must not contain ${secret}`)
  }

  const rawComposeCalls = calls.filter(
    (call) => call.cmd === 'docker' && call.args[0] === 'compose'
  )
  assert.ok(rawComposeCalls.length > 0)
  for (const call of rawComposeCalls) {
    const envFlag = call.args.indexOf('--env-file')
    assert.notEqual(envFlag, -1)
    assert.equal(
      call.args[envFlag + 1],
      envFile,
      'every compose invocation uses the exact env file'
    )
    assert.equal(call.env.OPENFLARE_ENV_FILE, envFile)
    assert.equal(call.env.OPENFLARE_CONFIG_ROOT, configRoot)
    assert.equal(
      call.env.OPENFLARE_IMAGE_TAG,
      undefined,
      'process env must never override the pinned file value'
    )
    assert.equal(
      call.env.POSTGRES_PASSWORD,
      undefined,
      'secret interpolation remains in the env file, not updater process env'
    )
  }

  const composeCalls = rawComposeCalls.map((call) => composeActionArgs(call.args))
  const serviceConfigCalls = rawComposeCalls.filter((call) => {
    const args = composeActionArgs(call.args)
    return args[0] === 'config' && args.includes('--services')
  })
  // The first service-set capture is the OLD release baseline, read with the
  // active profiles before the checkout mutates the working tree; the plan
  // step then reads the base (profile-less) and target sets.
  assert.equal(serviceConfigCalls.length, 3)
  assert.equal(serviceConfigCalls[0].env.COMPOSE_PROFILES, 'update,customfuture')
  assert.equal(serviceConfigCalls[1].env.COMPOSE_PROFILES, '')
  assert.equal(serviceConfigCalls[2].env.COMPOSE_PROFILES, 'update,customfuture')
  const modelConfigCalls = rawComposeCalls.filter((call) => {
    const args = composeActionArgs(call.args)
    return args[0] === 'config' && args.includes('--format')
  })
  assert.ok(
    modelConfigCalls.length >= 2,
    'upgrade and evidence planning use resolved compose models'
  )
  const ups = composeCalls.filter((args) => args[0] === 'up')
  // Staged rollout: control plane alone first, runtime chain second, console
  // last — never one big-bang recreate, and never the updater.
  const controlUp = ups.find((args) => args.includes('plane') && !args.includes('of-host'))
  const runtimeUp = ups.find((args) => args.includes('of-host'))
  const consoleUp = ups.find((args) => args.includes('console') && !args.includes('of-host'))
  assert.ok(controlUp, 'expected a control-plane-only up stage')
  assert.ok(runtimeUp, 'expected a runtime up stage')
  assert.ok(consoleUp, 'expected a console up stage')
  assert.deepEqual(
    controlUp.filter((a) => !a.startsWith('-')),
    ['up', 'postgres', 'plane'],
    'the control stage names postgres explicitly so the plane boot prerequisite is started and gated with --no-deps'
  )
  assert.ok(runtimeUp.includes('cell-controller'))
  assert.ok(!runtimeUp.includes('console'), 'console is not part of the runtime stage')
  for (const up of ups) {
    assert.ok(!up.includes('updater'), 'no stage may recreate the updater')
    assert.ok(
      up.includes('--no-deps'),
      'every staged up must use --no-deps: compose dependency expansion pulled the plane health gate and console into the runtime stage in issue #805'
    )
  }
  assert.ok(
    composeCalls.indexOf(controlUp) < composeCalls.indexOf(runtimeUp) &&
      composeCalls.indexOf(runtimeUp) < composeCalls.indexOf(consoleUp),
    'stage order must be control -> runtime -> console'
  )

  const corePull = composeCalls.find((args) => args[0] === 'pull' && args.includes('plane'))
  assert.ok(corePull)
  assert.ok(
    corePull.includes('updater'),
    'the updater image is pulled without recreating the running updater, completing digest evidence before rollout'
  )
  assert.ok(corePull.includes('console'))
  assert.ok(!corePull.includes('postgres'), 'third-party dependencies are not pulled blindly')

  const selfPull = composeCalls.filter((args) => args[0] === 'pull' && args.includes('updater'))
  assert.equal(selfPull.length, 1, 'the pre-pulled updater image needs no second self-pull')
  assert.equal(
    composeCalls.filter(
      (args) => args[0] === 'up' && args.includes('updater') && !args.includes('plane')
    ).length,
    0,
    'the updater must never drive its own recreate — the client dies at stop'
  )

  const showIndex = calls.findIndex((call) => call.cmd === 'git' && call.args.includes('show'))
  const checkoutIndex = calls.findIndex(
    (call) => call.cmd === 'git' && call.args.includes('checkout')
  )
  const backupIndex = calls.findIndex((call) => call.args.includes?.('pg_dump'))
  assert.ok(showIndex !== -1, 'target manifest is read through git show')
  assert.ok(showIndex < checkoutIndex, 'requirements are checked before checkout')
  assert.ok(showIndex < backupIndex, 'requirements are checked before the mutating backup stage')
  assert.ok(
    calls.indexOf(serviceConfigCalls[0]) < checkoutIndex,
    'the old release service set is captured before checkout makes it unrecoverable'
  )

  // Every subprocess the update spawns carries a documented deadline — an
  // unbounded child used to block this and every future update forever.
  for (const call of calls) {
    assert.ok(
      typeof call.timeoutMs === 'number' && call.timeoutMs > 0,
      `subprocess must be deadline-bounded: ${call.cmd} ${call.args.join(' ')}`
    )
  }
  assert.equal(
    calls[backupIndex].timeoutMs,
    3_600_000,
    'pg_dump uses the one-hour default deadline'
  )
  const pullCall = rawComposeCalls.find((call) => composeActionArgs(call.args)[0] === 'pull')
  assert.equal(pullCall.timeoutMs, 600_000, 'compose pull is bounded at ~600s')
  for (const call of rawComposeCalls.filter((c) => composeActionArgs(c.args)[0] === 'up')) {
    assert.equal(call.timeoutMs, 300_000, 'compose up is bounded at ~300s')
  }
  for (const call of calls.filter((c) => c.cmd === 'git')) {
    assert.equal(call.timeoutMs, 120_000, 'git operations are bounded at ~120s')
  }
  for (const call of calls.filter((c) => c.cmd === 'node')) {
    assert.equal(call.timeoutMs, 180_000, 'reconcile execution is bounded at ~180s')
  }
  for (const call of rawComposeCalls.filter((c) =>
    ['config', 'ps'].includes(composeActionArgs(c.args)[0])
  )) {
    assert.equal(call.timeoutMs, 30_000, 'compose config/ps queries are bounded at ~30s')
  }
  for (const call of calls.filter(
    (c) => c.cmd === 'docker' && (c.args[0] === 'inspect' || c.args[0] === 'image')
  )) {
    assert.equal(call.timeoutMs, 30_000, 'docker inspect queries are bounded at ~30s')
  }

  const reconcileCalls = calls.filter((call) => call.cmd === 'node')
  assert.equal(reconcileCalls.length, 1)
  const reconcileArgs = reconcileCalls[0].args
  assert.equal(reconcileArgs[reconcileArgs.indexOf('--env-file') + 1], envFile)
  assert.equal(reconcileArgs[reconcileArgs.indexOf('--config-root') + 1], configRoot)
  assert.equal(reconcileArgs[reconcileArgs.indexOf('--target-version') + 1], 'v0.8.0')
  assert.equal(reconcileCalls[0].env.OPENFLARE_IMAGE_TAG, undefined)
  assert.equal(reconcileCalls[0].env.OPENFLARE_TARGET_VERSION, 'v0.8.0')

  // Self-refresh is delegated to a detached one-shot helper container that
  // lives outside the compose project, so killing the updater mid-recreate
  // cannot strand it between stop and create. The helper runs the updater
  // image's own selfRefreshHelper entrypoint so the compose recreate is
  // driven — and its outcome evidenced — from outside the dying container.
  const helper = calls.find(
    (call) =>
      call.cmd === 'docker' &&
      call.args[0] === 'run' &&
      call.args.includes('/app/lib/selfRefreshHelper.mjs')
  )
  assert.ok(helper, 'expected a detached docker run helper')
  const hargs = helper.args
  assert.ok(hargs.includes('-d'))
  assert.ok(hargs.includes('--rm'))
  assert.equal(hargs[hargs.indexOf('--entrypoint') + 1], 'node')
  assert.equal(
    hargs[hargs.indexOf('--user') + 1],
    '0:0',
    'fixed-purpose helper requests root explicitly'
  )
  assert.ok(hargs.includes('sha256:beefbeefbeef'), 'helper uses the updater image already local')
  assert.equal(
    hargs.at(-1),
    '/app/lib/selfRefreshHelper.mjs',
    'the helper runs the self-refresh entrypoint shipped in the updater image'
  )
  const volumes = hargs.flatMap((arg, index) => (arg === '-v' ? [hargs[index + 1]] : []))
  assert.ok(volumes.includes('/var/run/docker.sock:/var/run/docker.sock'))
  assert.ok(volumes.includes(`${repo}:${repo}`), 'helper sees the repo at the daemon path')
  assert.ok(
    volumes.includes(`${configRoot}:${configRoot}:ro`),
    'helper sees the atomic env parent/config root at the same path'
  )
  assert.ok(
    volumes.includes(`openflare-all-in-one_updater-state:${state}`),
    'helper can write its completion marker into the shared updater-state volume'
  )
  assert.ok(hargs.includes(`OPENFLARE_ENV_FILE=${envFile}`))
  assert.ok(hargs.includes(`OPENFLARE_CONFIG_ROOT=${configRoot}`))
  const helperEnv = (name) =>
    hargs.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1) ?? null
  const recreateArgs = JSON.parse(helperEnv('OPENFLARE_SELF_REFRESH_COMPOSE_ARGS'))
  assert.equal(recreateArgs[0], 'compose')
  assert.deepEqual(recreateArgs.slice(-3), ['up', '-d', 'updater'])
  assert.equal(
    recreateArgs[recreateArgs.indexOf('--env-file') + 1],
    envFile,
    'the helper recreate uses the exact authoritative env file'
  )
  // The verification contract: pending state is durably recorded, pointing at
  // the marker the helper will write into the state volume.
  assert.equal(finished.updaterRefresh.state, 'pending')
  assert.equal(finished.updaterRefresh.image, 'sha256:beefbeefbeef')
  assert.equal(finished.updaterRefresh.markerFile, join(state, `${finished.id}-self-refresh.json`))
  assert.ok(finished.updaterRefresh.startedAt)
  assert.equal(helperEnv('OPENFLARE_SELF_REFRESH_JOB_ID'), finished.id)
  assert.equal(helperEnv('OPENFLARE_SELF_REFRESH_MARKER'), finished.updaterRefresh.markerFile)
  assert.ok(
    composeCalls.indexOf(consoleUp) < calls.indexOf(helper),
    'updater self-refresh happens after the core release train converges'
  )

  // The host CLI is refreshed by its own one-shot helper from the target
  // updater image. The running updater may have been created by an older
  // compose file without a CLI mount, so the helper supplies the dedicated
  // mount itself.
  const ofctlHelper = calls.find(
    (call) =>
      call.cmd === 'docker' &&
      call.args[0] === 'run' &&
      call.args.includes('/app/lib/ofctlRefreshHelper.mjs')
  )
  assert.ok(ofctlHelper, 'expected a one-shot ofctl refresh helper')
  assert.equal(ofctlHelper.timeoutMs, 300_000, 'ofctl download+verification is bounded')
  assert.ok(ofctlHelper.args.includes('--rm'))
  assert.equal(ofctlHelper.args[ofctlHelper.args.indexOf('--entrypoint') + 1], 'node')
  assert.equal(ofctlHelper.args[ofctlHelper.args.indexOf('--user') + 1], '0:0')
  const ofctlVolumes = ofctlHelper.args.flatMap((arg, index) =>
    arg === '-v' ? [ofctlHelper.args[index + 1]] : []
  )
  assert.ok(
    ofctlVolumes.includes('/usr/local/bin:/run/openflare-ofctl'),
    'the default install directory is mounted for exactly this replacement'
  )
  assert.ok(
    !ofctlVolumes.includes(`${configRoot}:${configRoot}:ro`),
    'the ofctl helper never receives the whole config root'
  )
  for (const file of [sigstore.cosignBin, trustedRoot]) {
    assert.ok(
      ofctlVolumes.includes(`${file}:${file}:ro`),
      `the ofctl helper mounts only the configured sigstore file ${file}`
    )
  }
  assert.equal(
    ofctlVolumes.length,
    3,
    'the CLI directory plus the two configured sigstore files are the only mounts'
  )
  const ofctlEnv = (name) =>
    ofctlHelper.args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1) ?? null
  assert.equal(ofctlEnv('OPENFLARE_OFCTL_TARGET'), 'v0.8.0')
  assert.equal(ofctlEnv('OPENFLARE_OFCTL_MOUNT'), '/run/openflare-ofctl')
  assert.equal(ofctlEnv('OPENFLARE_OFCTL_DESTINATION'), 'ofctl')
  assert.equal(
    ofctlEnv('OPENFLARE_OFCTL_EXPECTED_SHA256'),
    fixtureOfctlSha256('v0.8.0'),
    'the verified digest-evidence ofctl binding is forwarded to the root CLI helper'
  )
  assert.equal(
    ofctlEnv('OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS'),
    null,
    'the unsigned-evidence hatch never reaches the root-executed CLI replacement'
  )
  assert.equal(ofctlHelper.args.at(-2), fixtureImage('updater', 'v0.8.0'))
  assert.ok(
    finished.log.some((line) => line.includes('ofctl: replaced with v0.8.0')),
    'the verified replacement is visible in the job log'
  )
  assert.ok(
    calls.indexOf(ofctlHelper) < calls.indexOf(helper),
    'the CLI is refreshed from the converged target image before the updater self-refresh'
  )

  // The unprivileged updater runs against a potentially host-owned checkout;
  // every invocation must carry the per-repo safe.directory override.
  const gitCalls = calls.filter((call) => call.cmd === 'git')
  assert.ok(gitCalls.length > 0)
  for (const call of gitCalls) {
    assert.deepEqual(call.args.slice(0, 2), ['-c', `safe.directory=${repo}`])
  }
})

test('the ofctl helper mounts nothing from the config root when the verifier is downloaded', async () => {
  const deployment = await makeDeployment()
  const fixtureCosign = await sharedFixtureCosign()
  const cosignBytes = await readFile(fixtureCosign.binPath)
  const cosignUrl = 'https://mirror.example.test/cosign'
  const releaseFetch = releaseDigestFixtureFetch('v0.8.0')
  const fetchImpl = async (url) => {
    if (String(url) === cosignUrl) return new Response(cosignBytes)
    return releaseFetch(url)
  }
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    fetchImpl,
    sigstore: {
      allowUnsignedReleaseAssets: false,
      trustedRoot: null,
      cosignBin: null,
      cosignUrl,
      cosignSha256: fixtureCosign.cosignSha256,
    },
  })

  assert.equal(finished.status, 'SUCCEEDED')
  const ofctlHelper = mock.calls.find(
    (call) =>
      call.cmd === 'docker' &&
      call.args[0] === 'run' &&
      call.args.includes('/app/lib/ofctlRefreshHelper.mjs')
  )
  assert.ok(ofctlHelper, 'expected a one-shot ofctl refresh helper')
  const ofctlVolumes = ofctlHelper.args.flatMap((arg, index) =>
    arg === '-v' ? [ofctlHelper.args[index + 1]] : []
  )
  assert.deepEqual(ofctlVolumes, ['/usr/local/bin:/run/openflare-ofctl'])
  assert.ok(
    !ofctlVolumes.some((mount) => mount.includes(deployment.configRoot)),
    'no config-root file or directory is mounted without a pre-staged sigstore path'
  )
})

test('the ofctl helper refuses sigstore mount paths that are not regular files', async () => {
  for (const shape of ['directory', 'missing']) {
    const deployment = await makeDeployment()
    const fixtureCosign = await sharedFixtureCosign()
    const trustedRoot = join(
      deployment.configRoot,
      shape === 'directory' ? 'sigstore-trusted-root-dir' : 'missing-trusted-root.json'
    )
    if (shape === 'directory') await mkdir(trustedRoot)
    const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
      sigstore: { ...fixtureCosign, trustedRoot },
    })

    assert.equal(finished.status, 'SUCCEEDED')
    const ofctlHelper = mock.calls.find(
      (call) =>
        call.cmd === 'docker' &&
        call.args[0] === 'run' &&
        call.args.includes('/app/lib/ofctlRefreshHelper.mjs')
    )
    assert.equal(
      ofctlHelper,
      undefined,
      `${shape} trusted-root path must not be bind-mounted into the helper`
    )
    assert.ok(
      finished.log.some(
        (line) =>
          line.includes('ofctl: replacement failed') &&
          line.includes('OPENFLARE_SIGSTORE_TRUSTED_ROOT')
      ),
      `expected the ${shape} trusted-root refusal in the best-effort ofctl log`
    )
  }
})

test('an ofctl replacement failure is logged without failing the successful upgrade', async () => {
  const deployment = await makeDeployment({ ofctlPath: '/opt/openflare/bin/ofctl' })
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create('v0.8.0')
  const mock = makeExecMock(deployment.repo, {
    requirements: deployment.requirements,
    stateDir: state,
  })
  const execTextImpl = async (cmd, args, options = {}) => {
    if (cmd === 'docker' && args[0] === 'run' && args.includes('/app/lib/ofctlRefreshHelper.mjs')) {
      assert.ok(
        args.includes('/opt/openflare/bin:/run/openflare-ofctl'),
        'the env-recorded CLI directory is the only writable host mount'
      )
      const error = new Error(
        'docker run ofctl helper failed (exit 1): ofctl: replacement failed: OFCTL_CHECKSUM_MISMATCH: refusing to replace the installed CLI'
      )
      error.code = 1
      error.stderr = 'ofctl: replacement failed: OFCTL_CHECKSUM_MISMATCH'
      throw error
    }
    return mock.execTextImpl(cmd, args, options)
  }

  await performUpdate(job, store, {
    dockerSocketStatImpl: fixtureDockerSocketStat(),
    sigstore: await sharedFixtureCosign(),
    repoDir: deployment.repo,
    envFile: deployment.envFile,
    configRoot: deployment.configRoot,
    execTextImpl,
    execToFileImpl: mock.execToFileImpl,
    fetchImpl: releaseDigestFixtureFetchForUrl,
    hostname: 'updater-test',
    verifyTimeoutMs: 500,
    pollIntervalMs: 5,
  })

  const finished = await store.get(job.id)
  assert.equal(finished.status, 'SUCCEEDED', 'the platform update result is not rewritten')
  assert.ok(
    finished.log.some(
      (line) =>
        line.includes('ofctl: replacement failed') &&
        line.includes('OFCTL_CHECKSUM_MISMATCH') &&
        line.includes("stale-release notice in 'ofctl upgrade'")
    ),
    'the failed CLI replacement is explicit in the job log and names the fallback'
  )
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.8\.0$/m)
})

test('a stamped direct-compose target model rolls out with release digests', async () => {
  const deployment = await makeDeployment()
  const targetPlane = fixtureImage('plane', 'v0.8.0')
  const targetBuilder = fixtureImage('git-builder', 'v0.8.0')
  const stampedBuilder = stampedFixtureImage(targetBuilder)
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    extraExisting: ['git-runner'],
    serviceSetExtras: ['git-runner'],
    psRows: healthyRows({ extraRows: [containerRow('git-runner')] }),
    stampedComposeImages: true,
  })

  assert.equal(finished.status, 'SUCCEEDED')
  const stampedPlane = stampedFixtureImage(targetPlane)
  assert.ok(finished.imageDigests.target.images.includes(stampedPlane))
  assert.ok(finished.imageDigests.target.images.includes(stampedBuilder))
  const directPulls = mock.calls.filter((call) => call.cmd === 'docker' && call.args[0] === 'pull')
  assert.ok(
    directPulls.some((call) => call.args[1] === stampedBuilder),
    'the pull-only builder keeps its exact tag+digest reference'
  )
})

test('preflight pulls a missing pull-only git-builder image before digest evidence capture', async () => {
  const deployment = await makeDeployment()
  const previousBuilder = fixtureImage('git-builder', 'v0.7.4')
  const targetBuilder = fixtureImage('git-builder', 'v0.8.0')
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    extraExisting: ['git-runner'],
    serviceSetExtras: ['git-runner'],
    psRows: healthyRows({ extraRows: [containerRow('git-runner')] }),
    initiallyMissingImages: [previousBuilder],
  })

  assert.equal(finished.status, 'SUCCEEDED')
  assert.ok(finished.imageDigests.previous.images.includes(previousBuilder))
  assert.ok(finished.imageDigests.previous.entries.some((entry) => entry.image === previousBuilder))
  assert.ok(finished.imageDigests.target.images.includes(targetBuilder))

  const directPulls = mock.calls.filter((call) => call.cmd === 'docker' && call.args[0] === 'pull')
  assert.deepEqual(
    directPulls.map((call) => call.args[1]),
    [previousBuilder, targetBuilder],
    'preflight repairs the missing current builder evidence image; the pull step then pulls the target builder'
  )
  const previousPull = directPulls[0]
  assert.equal(previousPull.timeoutMs, 600_000, 'evidence-image pull is registry-pull bounded')
  const backupIndex = mock.calls.findIndex((call) => call.args.includes?.('pg_dump'))
  assert.ok(
    mock.calls.indexOf(previousPull) < backupIndex,
    'current evidence must exist before the first mutating stage'
  )
  const previousInspections = mock.calls.filter(
    (call) =>
      call.cmd === 'docker' &&
      call.args[0] === 'image' &&
      call.args[1] === 'inspect' &&
      call.args[2] === previousBuilder
  )
  assert.equal(
    previousInspections.length,
    2,
    'the failed preflight inspection is followed by the authoritative evidence inspection'
  )
})

test('preflight does not repull pull-only evidence images whose digests are already local', async () => {
  const deployment = await makeDeployment()
  const previousBuilder = fixtureImage('git-builder', 'v0.7.4')
  const targetBuilder = fixtureImage('git-builder', 'v0.8.0')
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    extraExisting: ['git-runner'],
    serviceSetExtras: ['git-runner'],
    psRows: healthyRows({ extraRows: [containerRow('git-runner')] }),
  })

  assert.equal(finished.status, 'SUCCEEDED')
  const directPulls = mock.calls.filter((call) => call.cmd === 'docker' && call.args[0] === 'pull')
  assert.deepEqual(
    directPulls.map((call) => call.args[1]),
    [targetBuilder],
    'only the target pull step pulls a builder when current evidence is already inspectable'
  )
  assert.ok(!directPulls.some((call) => call.args[1] === previousBuilder))
})

test('a runtime health failure rolls back env, checkout, reconcile state and verifies services', async () => {
  const deployment = await makeDeployment()
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    psRows: (execCalls) =>
      healthyRows({
        failed: execCalls.some(
          (call) =>
            call.cmd === 'git' &&
            call.args.includes('checkout') &&
            call.args.at(-1) === 'refs/tags/v0.7.4'
        )
          ? []
          : ['of-host'],
      }),
  })
  const { calls } = mock

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'runtime')
  assert.match(finished.error, /of-host/)
  assert.match(finished.error, /rollback to v0\.7\.4 verified healthy/)
  assert.equal(finished.rollback.verified, true)
  assert.equal(finished.rollback.targetVersion, 'v0.7.4')
  assert.ok(finished.rollback.verifiedServices.includes('cell-init'))
  assert.equal(finished.rollback.digestRecordRestored, true)
  assert.equal(finished.imageDigests.rollback.canonicalRecordRestored, true)

  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
  const checkouts = calls
    .filter((call) => call.cmd === 'git' && call.args.includes('checkout'))
    .map((call) => call.args.at(-1))
  assert.deepEqual(checkouts, ['refs/tags/v0.8.0', 'refs/tags/v0.7.4'])

  const reconcileVersions = calls
    .filter((call) => call.cmd === 'node')
    .map((call) => call.args[call.args.indexOf('--target-version') + 1])
  assert.deepEqual(
    reconcileVersions,
    ['v0.8.0', 'v0.7.4'],
    'rollback re-runs the checked-out release reconcile hook before compose up'
  )

  const rollbackCheckoutIndex = calls.findIndex(
    (call) =>
      call.cmd === 'git' &&
      call.args.includes('checkout') &&
      call.args.at(-1) === 'refs/tags/v0.7.4'
  )
  const rollbackPermissionHelperIndex = calls.findIndex(
    (call) =>
      call.cmd === 'docker' &&
      call.args[0] === 'run' &&
      call.args.at(-1) === '/app/lib/rollbackPermissionsHelper.mjs'
  )
  const rollbackReconcileIndex = calls.findIndex(
    (call) =>
      call.cmd === 'node' && call.args[call.args.indexOf('--target-version') + 1] === 'v0.7.4'
  )
  assert.ok(
    rollbackPermissionHelperIndex > rollbackCheckoutIndex,
    'automatic rollback runs the root permission helper after checkout'
  )
  assert.ok(
    rollbackPermissionHelperIndex < rollbackReconcileIndex,
    'automatic rollback restores legacy permissions before the old reconcile hook'
  )
  const rollbackComposeCalls = calls
    .slice(rollbackCheckoutIndex)
    .filter((call) => call.cmd === 'docker' && call.args[0] === 'compose')
    .map((call) => composeActionArgs(call.args))
  const rollbackUps = rollbackComposeCalls.filter((args) => args[0] === 'up')
  assert.equal(rollbackUps.length, 3, 'rollback uses the same control/runtime/console stages')
  assert.deepEqual(
    rollbackUps[0].filter((arg) => !arg.startsWith('-')),
    ['up', 'postgres', 'plane']
  )
  for (const up of rollbackUps) {
    assert.ok(up.includes('--no-deps'), 'rollback stages use --no-deps exactly like upgrade stages')
  }
  assert.ok(rollbackUps[1].includes('cell-init'))
  assert.ok(rollbackUps[1].includes('of-host'))
  assert.deepEqual(
    rollbackUps[2].filter((arg) => !arg.startsWith('-')),
    ['up', 'console']
  )
  for (const up of rollbackUps) assert.ok(!up.includes('updater'))
  assert.ok(
    rollbackComposeCalls.filter((args) => args[0] === 'ps' && args.includes('--format')).length >=
      3,
    'each rollback stage is health/convergence checked'
  )

  const canonicalRecord = await readFile(join(deployment.configRoot, 'image-digests.txt'), 'utf8')
  assert.match(canonicalRecord, /openflare-plane:v0\.7\.4/)
  assert.doesNotMatch(canonicalRecord, /openflare-plane:v0\.8\.0/)
  assert.match(
    await readFile(finished.imageDigests.target.file, 'utf8'),
    /openflare-plane:v0\.8\.0/,
    'target digest evidence remains durable even though it was not promoted'
  )
})

test('a crash-looping edge service fails the rollout and triggers rollback — no SUCCEEDED escape', async () => {
  const deployment = await makeDeployment()
  // The tls profile is active (traefik container exists) but Traefik has no
  // healthcheck: before the state-based convergence gate, a crash-looping
  // edge went entirely unnoticed because no hardcoded allowlist entry covered
  // it. 'restarting' must never fast-fail (boot transients are legitimate) —
  // the failure verdict comes from the convergence deadline instead.
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    extraExisting: ['traefik'],
    serviceSetExtras: ['traefik'],
    psRows: (execCalls) => {
      const rollbackStarted = execCalls.some(
        (call) =>
          call.cmd === 'git' &&
          call.args.includes('checkout') &&
          call.args.at(-1) === 'refs/tags/v0.7.4'
      )
      return healthyRows({
        extraRows: [containerRow('traefik', { state: rollbackStarted ? 'running' : 'restarting' })],
      })
    },
  })
  const { calls } = mock

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'runtime')
  assert.match(finished.error, /timed out waiting for service convergence/)
  assert.match(finished.error, /traefik/, 'the crash-looping edge service is named in the failure')
  assert.match(finished.error, /rollback to v0\.7\.4 verified healthy/)
  assert.equal(finished.rollback.verified, true)
  assert.ok(
    finished.rollback.verifiedServices.includes('traefik'),
    'the rollback convergence gate covers the edge service too'
  )
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)

  const composeUps = calls
    .filter((call) => call.cmd === 'docker' && call.args[0] === 'compose')
    .map((call) => composeActionArgs(call.args))
    .filter((args) => args[0] === 'up')
  const runtimeUp = composeUps.find((args) => args.includes('of-host'))
  assert.ok(
    runtimeUp.includes('traefik'),
    'the edge service is recreated — and gated — inside the runtime stage'
  )
  // The gate must not fire instantly: a legitimately restarting service gets
  // the polling window, so several ps observations precede the failure.
  const psBeforeFailure = calls.filter(
    (call) =>
      call.cmd === 'docker' &&
      call.args[0] === 'compose' &&
      composeActionArgs(call.args)[0] === 'ps' &&
      call.args.includes('--format')
  )
  assert.ok(psBeforeFailure.length >= 3, 'convergence keeps polling through the restart window')
})

test('a transiently restarting plane is waited out before the runtime stage instead of aborting it (issue #805)', async () => {
  const deployment = await makeDeployment()
  // The plane passes its control-stage gate, then reports `restarting`
  // for the next ps polls — the production shape in issue #805, where the
  // plane container restarted while the runtime chain was being recreated
  // and compose's dependency check aborted the whole runtime `up` with
  // "dependency failed to start: container ... is unhealthy". The staged
  // rollout must poll through the transient (restarting is pending, never
  // a failure verdict) and only then start the runtime services.
  let psAfterControlUp = 0
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    psRows: (execCalls) => {
      const ups = execCalls
        .filter((call) => call.cmd === 'docker' && call.args[0] === 'compose')
        .map((call) => composeActionArgs(call.args))
        .filter((args) => args[0] === 'up')
      const controlUpDone = ups.some((args) => args.includes('plane') && !args.includes('of-host'))
      const runtimeUpDone = ups.some((args) => args.includes('of-host'))
      const rows = JSON.parse(healthyRows())
      if (controlUpDone && !runtimeUpDone) {
        psAfterControlUp += 1
        if (psAfterControlUp === 2 || psAfterControlUp === 3) {
          const plane = rows.find((row) => row.Service === 'plane')
          plane.State = 'restarting'
          plane.Health = 'unhealthy'
        }
      }
      return JSON.stringify(rows)
    },
  })

  assert.equal(finished.status, 'SUCCEEDED', finished.error)
  // Poll 1 is the control gate; polls 2-3 observe the restarting plane and
  // poll 4 observes it healthy again — all before the runtime `up` was
  // issued, because the counter stops advancing once the runtime up exists.
  assert.ok(
    psAfterControlUp >= 4,
    `expected the polling gate to wait out the restarting plane before the runtime stage, saw ${psAfterControlUp} post-control polls`
  )
  assert.equal(
    mock.calls.some(
      (call) =>
        call.cmd === 'git' &&
        call.args.includes('checkout') &&
        call.args.at(-1) === 'refs/tags/v0.7.4'
    ),
    false,
    'a transient plane restart must not trigger a rollback'
  )
  const ups = mock.calls
    .filter((call) => call.cmd === 'docker' && call.args[0] === 'compose')
    .map((call) => composeActionArgs(call.args))
    .filter((args) => args[0] === 'up')
  for (const up of ups) {
    assert.ok(
      up.includes('--no-deps'),
      'no staged up may let compose re-gate out-of-stage dependencies'
    )
  }
})

test('a crash-looping infrastructure service without a healthcheck fails the rollout', async () => {
  const deployment = await makeDeployment()
  // postgres/redis carry healthchecks in the real compose file, but the gate
  // must not depend on that: a long-running service that exits non-zero is
  // terminal failure evidence even without any healthcheck row data.
  const { job: finished } = await runUpdate(deployment, 'v0.8.0', {
    psRows: healthyRows({ failed: ['postgres'] }),
  })

  assert.equal(finished.status, 'FAILED')
  // Postgres is named in the control stage (the plane boot prerequisite), so
  // a dead postgres now fails there instead of at the runtime gate.
  assert.equal(finished.step, 'control')
  assert.match(finished.error, /services failed convergence: postgres/)
  assert.match(finished.error, /ROLLBACK FAILED/, 'postgres stays down through the rollback too')
})

test('a rollback convergence failure is explicit in job state and error', async () => {
  const deployment = await makeDeployment()
  const { job: finished } = await runUpdate(deployment, 'v0.8.0', {
    psRows: healthyRows({ failed: ['of-host'] }),
  })

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'runtime')
  assert.match(finished.error, /ROLLBACK FAILED/)
  assert.match(finished.error, /rollback verification did not complete/)
  assert.match(finished.error, /rollback runtime: services failed convergence: of-host/)
  assert.equal(finished.rollback.verified, false)
  assert.equal(finished.rollback.targetVersion, 'v0.7.4')
  assert.match(finished.rollback.error, /rollback runtime: services failed convergence: of-host/)
  assert.equal(
    finished.imageDigests.rollback,
    undefined,
    'digest evidence is not marked restored when rollback verification fails'
  )
  const canonicalRecord = await readFile(join(deployment.configRoot, 'image-digests.txt'), 'utf8')
  assert.doesNotMatch(canonicalRecord, /openflare-plane:v0\.8\.0/)
})

test('a failed stage appends redacted container logs before rollback', async () => {
  const deployment = await makeDeployment()
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    psRows: (execCalls) =>
      healthyRows({
        failed: execCalls.some(
          (call) =>
            call.cmd === 'git' &&
            call.args.includes('checkout') &&
            call.args.at(-1) === 'refs/tags/v0.7.4'
        )
          ? []
          : ['of-host'],
      }),
    dockerLogs: {
      'init-bundle': 'init bundle completed\n',
      'cell-init': 'cell init completed\n',
      'of-host': {
        stdout:
          'of-host booting\nof-host fatal: renderer unavailable\nPLANE_ADMIN_TOKEN=plane-admin-secret\n',
        stderr: '',
      },
    },
  })

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'runtime')
  const logText = finished.log.join('\n')
  assert.match(
    logText,
    /diagnostics: inspecting exited\/restarting containers from failed runtime stage/
  )
  assert.match(logText, /diagnostics: of-host: state exited, exit code 1/)
  assert.match(logText, /diagnostics: of-host stdout: of-host fatal: renderer unavailable/)
  assert.match(logText, /diagnostics: of-host stdout: PLANE_ADMIN_TOKEN=\[redacted\]/)
  assert.equal(logText.includes('plane-admin-secret'), false)
  assert.equal(JSON.stringify(finished).includes('plane-admin-secret'), false)

  assert.deepEqual(
    mock.calls
      .filter((call) => call.cmd === 'docker' && call.args[0] === 'logs')
      .map((call) => call.args.at(-1)),
    ['id-init-bundle', 'id-cell-init', 'id-of-host'],
    'logs are collected for every exited container in the failed stage, in stage order'
  )
  for (const call of mock.calls.filter(
    (call) => call.cmd === 'docker' && call.args[0] === 'logs'
  )) {
    assert.ok(call.args.includes('--tail'), 'container log collection is tailed')
    assert.equal(call.timeoutMs, 30_000, 'container log collection is bounded')
  }

  const diagnosticIndex = finished.log.findIndex((line) =>
    line.includes('of-host fatal: renderer unavailable')
  )
  const rollbackIndex = finished.log.findIndex((line) => line.includes('rollback: restoring'))
  assert.notEqual(diagnosticIndex, -1)
  assert.notEqual(rollbackIndex, -1)
  assert.ok(rollbackIndex > diagnosticIndex, 'rollback starts after the failure diagnostics')
  assert.ok(
    finished.log.filter((line) => line.includes('diagnostics:')).length <=
      FAILURE_DIAGNOSTICS_MAX_LINES
  )
})

test('failed compose stderr is redacted, tail-bounded and survives the job-log cap before rollback', async () => {
  const deployment = await makeDeployment()
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create('v0.8.0')
  // Start at the edge of the durable journal cap. Preflight keeps the journal
  // full, so every rollback line appended after diagnostics exercises the
  // trimming path rather than merely fitting beneath the cap.
  job.log = Array.from({ length: 495 }, (_, index) => `seed-${index}`)
  await store.save(job)
  const mock = makeExecMock(deployment.repo, { requirements: deployment.requirements })
  const execTextImpl = async (cmd, args, options = {}) => {
    if (cmd === 'docker' && args[0] === 'compose') {
      const rest = composeActionArgs(args)
      if (rest[0] === 'up' && rest.includes('of-host')) {
        const error = new Error('docker compose up failed')
        error.code = 1
        error.stderr = `${Array.from({ length: 600 }, (_, index) => `compose-line-${index}`).join('\n')}\ncell-init exited with code 1\nPLANE_ADMIN_TOKEN=plane-admin-secret\n`
        throw error
      }
    }
    return mock.execTextImpl(cmd, args, options)
  }

  await performUpdate(job, store, {
    dockerSocketStatImpl: fixtureDockerSocketStat(),
    sigstore: await sharedFixtureCosign(),
    repoDir: deployment.repo,
    envFile: deployment.envFile,
    configRoot: deployment.configRoot,
    execTextImpl,
    execToFileImpl: mock.execToFileImpl,
    fetchImpl: releaseDigestFixtureFetchForUrl,
    hostname: 'updater-test',
    verifyTimeoutMs: 500,
    pollIntervalMs: 5,
  })

  const finished = await store.get(job.id)
  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'runtime')
  assert.equal(finished.log.length, 500, 'the job journal remains at its durable cap')
  const logText = finished.log.join('\n')
  assert.match(logText, /diagnostics: captured stderr from the failed command/)
  assert.match(logText, /diagnostics: stderr: cell-init exited with code 1/)
  assert.match(logText, /diagnostics: stderr: compose-line-599/)
  assert.doesNotMatch(logText, /diagnostics: stderr: compose-line-0(?:\D|$)/)
  assert.match(logText, /PLANE_ADMIN_TOKEN=\[redacted\]/)
  assert.equal(logText.includes('plane-admin-secret'), false)
  assert.equal(JSON.stringify(finished).includes('plane-admin-secret'), false)

  const stderrLines = finished.log.filter((line) => line.includes('diagnostics: stderr:'))
  assert.ok(stderrLines.length <= FAILURE_COMPOSE_STDERR_MAX_LINES)
  const diagnosticIndexes = finished.log.flatMap((line, index) =>
    line.includes('diagnostics:') ? [index] : []
  )
  const rollbackIndex = finished.log.findIndex((line) => line.includes('rollback: restoring'))
  assert.notEqual(rollbackIndex, -1)
  assert.ok(diagnosticIndexes.length > 0)
  assert.ok(
    rollbackIndex > Math.max(...diagnosticIndexes),
    'the rollback section remains after the complete diagnostics section at the journal cap'
  )
})

test('compose model render failures do not leak interpolated secrets into job state', async () => {
  const deployment = await makeDeployment()
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create('v0.8.0')
  const mock = makeExecMock(deployment.repo, { requirements: deployment.requirements })
  const execTextImpl = async (cmd, args, options = {}) => {
    // Only the config RENDER can leak interpolated secrets into stderr; ps
    // output carries no interpolated model, so the double must not fail it.
    if (
      cmd === 'docker' &&
      args[0] === 'compose' &&
      args.includes('config') &&
      args.includes('--format')
    ) {
      const error = new Error(
        'docker compose failed: POSTGRES_PASSWORD=postgres-secret PLANE_ADMIN_TOKEN=plane-admin-secret'
      )
      error.code = 1
      throw error
    }
    return mock.execTextImpl(cmd, args, options)
  }

  await performUpdate(job, store, {
    dockerSocketStatImpl: fixtureDockerSocketStat(),
    sigstore: await sharedFixtureCosign(),
    repoDir: deployment.repo,
    envFile: deployment.envFile,
    configRoot: deployment.configRoot,
    execTextImpl,
    execToFileImpl: mock.execToFileImpl,
    fetchImpl: releaseDigestFixtureFetchForUrl,
    hostname: 'updater-test',
    verifyTimeoutMs: 500,
    pollIntervalMs: 5,
  })

  const finished = await store.get(job.id)
  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /unable to resolve the compose model/)
  const serialized = JSON.stringify(finished)
  assert.equal(serialized.includes('postgres-secret'), false)
  assert.equal(serialized.includes('plane-admin-secret'), false)
})

test('a failure before checkout performs no rollback writes', async () => {
  const deployment = await makeDeployment()
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create('v0.8.0')
  const mock = makeExecMock(deployment.repo, { requirements: deployment.requirements })
  const execTextImpl = mock.execTextImpl
  const execToFileImpl = async () => {
    throw new Error('pg_dump failed')
  }

  await performUpdate(job, store, {
    dockerSocketStatImpl: fixtureDockerSocketStat(),
    sigstore: await sharedFixtureCosign(),
    repoDir: deployment.repo,
    envFile: deployment.envFile,
    configRoot: deployment.configRoot,
    execTextImpl,
    execToFileImpl,
    fetchImpl: releaseDigestFixtureFetchForUrl,
    hostname: 'updater-test',
    verifyTimeoutMs: 500,
    pollIntervalMs: 5,
  })

  const finished = await store.get(job.id)
  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'backup')
  assert.match(finished.error, /no rollback needed/)
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'git' && call.args.includes('checkout')).length,
    0,
    'nothing was checked out, so rollback must not touch the deployment'
  )
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
})

const AGE_RECIPIENT_A = 'age1' + 'q'.repeat(58)
const AGE_RECIPIENT_B = 'age1' + 'p'.repeat(58)

async function withEnvLine(deployment, line) {
  const text = await readFile(deployment.envFile, 'utf8')
  await writeFile(deployment.envFile, `${text}${line}\n`, { mode: 0o600 })
}

async function runUpdateWithAge(deployment, { execToAgeFileImpl } = {}) {
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create('v0.8.0')
  const mock = makeExecMock(deployment.repo, {
    requirements: deployment.requirements,
    target: 'v0.8.0',
    stateDir: state,
  })
  const ageCalls = []
  await performUpdate(job, store, {
    dockerSocketStatImpl: fixtureDockerSocketStat(),
    sigstore: await sharedFixtureCosign(),
    repoDir: deployment.repo,
    envFile: deployment.envFile,
    configRoot: deployment.configRoot,
    execTextImpl: mock.execTextImpl,
    execToFileImpl: mock.execToFileImpl,
    execToAgeFileImpl:
      execToAgeFileImpl ??
      (async (cmd, args, file, options = {}) => {
        ageCalls.push({ cmd, args, file, ...options })
        mock.calls.push({ cmd, args, env: options.env ?? {}, timeoutMs: options.timeoutMs })
        await writeFile(file, 'age-encryption.org/v1\n' + 'c'.repeat(400), { mode: 0o600 })
        return { bytes: 4096, stderr: '' }
      }),
    fetchImpl: releaseDigestFixtureFetch('v0.8.0'),
    hostname: 'updater-test',
    verifyTimeoutMs: 500,
    pollIntervalMs: 5,
  })
  return { job: await store.get(job.id), mock, ageCalls, store }
}

test('pre-upgrade pg_dump streams through age when backup recipients are configured', async () => {
  const deployment = await makeDeployment()
  await withEnvLine(
    deployment,
    `OPENFLARE_BACKUP_AGE_RECIPIENTS='${AGE_RECIPIENT_A}, ${AGE_RECIPIENT_B}'`
  )
  const { job: finished, mock, ageCalls, store } = await runUpdateWithAge(deployment)

  assert.equal(finished.status, 'SUCCEEDED', finished.error)
  assert.equal(ageCalls.length, 1, 'the dump went through the age pipeline')
  assert.deepEqual(ageCalls[0].recipients, [AGE_RECIPIENT_A, AGE_RECIPIENT_B])
  assert.ok(ageCalls[0].args.includes('pg_dump'))
  assert.equal(
    ageCalls[0].timeoutMs,
    3_600_000,
    'the encrypted dump uses the one-hour default deadline'
  )
  assert.match(ageCalls[0].file, /-postgres\.sql\.age$/)
  assert.equal(
    mock.calls.filter((call) => call.outputFile !== undefined).length,
    0,
    'no plaintext execToFile dump is written when recipients are configured'
  )
  assert.equal(finished.result.backupEncrypted, true)
  assert.equal(finished.result.backupFile, ageCalls[0].file)
  const backups = await readdir(store.backupsDir)
  assert.deepEqual(
    backups.filter((name) => name.endsWith('.sql')),
    [],
    'no plaintext dump exists on the updater volume'
  )
  assert.ok(finished.log.some((line) => /dumping Postgres through age \(2 recipient/.test(line)))
})

test('the pre-upgrade pg_dump timeout is configurable through the authoritative env file', async () => {
  const deployment = await makeDeployment()
  await withEnvLine(deployment, 'OPENFLARE_UPDATE_PG_DUMP_TIMEOUT_MS=765000')
  await withEnvLine(deployment, `OPENFLARE_BACKUP_AGE_RECIPIENTS=${AGE_RECIPIENT_A}`)
  const { job: finished, ageCalls } = await runUpdateWithAge(deployment)

  assert.equal(finished.status, 'SUCCEEDED', finished.error)
  assert.equal(ageCalls.length, 1)
  assert.equal(ageCalls[0].timeoutMs, 765_000)
  assert.ok(finished.log.some((line) => /pg_dump timeout 765000 ms/.test(line)))
  assert.ok(finished.log.some((line) => /backup: wrote .* in \d+ ms/.test(line)))
})

test('an invalid pg_dump timeout fails preflight before any mutation', async () => {
  for (const value of ['0', 'abc', '999', '86400001']) {
    const deployment = await makeDeployment()
    await withEnvLine(deployment, `OPENFLARE_UPDATE_PG_DUMP_TIMEOUT_MS=${value}`)
    const { job: finished, mock, ageCalls } = await runUpdateWithAge(deployment)

    assert.equal(finished.status, 'FAILED')
    assert.equal(finished.step, 'preflight')
    assert.match(finished.error, /OPENFLARE_UPDATE_PG_DUMP_TIMEOUT_MS/)
    assert.equal(ageCalls.length, 0)
    assert.equal(mock.calls.filter((call) => call.args.includes?.('pg_dump')).length, 0)
  }
})

test('pre-upgrade dump without recipients stays plaintext 0600 and is flagged', async () => {
  const deployment = await makeDeployment()
  const { job: finished, ageCalls } = await runUpdateWithAge(deployment)
  assert.equal(finished.status, 'SUCCEEDED', finished.error)
  assert.equal(ageCalls.length, 0)
  assert.equal(finished.result.backupEncrypted, false)
  assert.match(finished.result.backupFile, /-postgres\.sql$/)
  assert.equal((await stat(finished.result.backupFile)).mode & 0o777, 0o600)
  assert.ok(finished.log.some((line) => /OPENFLARE_BACKUP_AGE_RECIPIENTS is not set/.test(line)))
})

test('an age pipeline failure fails the backup step before checkout', async () => {
  const deployment = await makeDeployment()
  await withEnvLine(deployment, `OPENFLARE_BACKUP_AGE_RECIPIENTS=${AGE_RECIPIENT_A}`)
  const { job: finished, mock } = await runUpdateWithAge(deployment, {
    execToAgeFileImpl: async () => {
      throw new Error('age: executable file not found')
    },
  })
  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'backup')
  assert.match(finished.error, /no rollback needed/)
  assert.equal(
    mock.calls.filter((call) => call.outputFile !== undefined).length,
    0,
    'an age failure never falls back to a plaintext dump'
  )
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'git' && call.args.includes('checkout')).length,
    0
  )
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
})

test('a suspiciously small encrypted dump is rejected by plaintext byte count', async () => {
  const deployment = await makeDeployment()
  await withEnvLine(deployment, `OPENFLARE_BACKUP_AGE_RECIPIENTS=${AGE_RECIPIENT_A}`)
  const { job: finished } = await runUpdateWithAge(deployment, {
    execToAgeFileImpl: async (_cmd, _args, file) => {
      // age output is always >128 bytes (header + stanzas) even for an empty
      // input, so the guard must look at the plaintext stream size.
      await writeFile(file, 'age-encryption.org/v1\n' + 'c'.repeat(400), { mode: 0o600 })
      return { bytes: 0, stderr: '' }
    },
  })
  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'backup')
  assert.match(finished.error, /unexpectedly small/)
})

test('invalid or secret age recipients fail preflight without echoing the identity', async () => {
  for (const [value, pattern] of [
    ['not-a-recipient', /not an age recipient/],
    [
      'AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ',
      /holds an age identity/,
    ],
  ]) {
    const deployment = await makeDeployment()
    await withEnvLine(deployment, `OPENFLARE_BACKUP_AGE_RECIPIENTS=${value}`)
    const { job: finished, mock, ageCalls } = await runUpdateWithAge(deployment)
    assert.equal(finished.status, 'FAILED')
    assert.equal(finished.step, 'preflight')
    assert.match(finished.error, pattern)
    assert.equal(JSON.stringify(finished).includes('AGE-SECRET-KEY-1QQQ'), false)
    assert.equal(ageCalls.length, 0)
    assert.equal(mock.calls.filter((call) => call.args.includes?.('pg_dump')).length, 0)
  }
})

test('missing target-required env and config fail closed before backup or checkout', async () => {
  const requirements = requirementsText({
    extraEnv: [{ key: 'NEW_REQUIRED_ENV' }],
    requiredFiles: [{ path: 'generated/new-config.yml', profiles: ['customfuture'] }],
  })
  const deployment = await makeDeployment({ requirements })
  const { job: finished, mock } = await runUpdate(deployment)

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /required-configuration preflight failed/)
  assert.match(finished.error, /NEW_REQUIRED_ENV/)
  assert.match(finished.error, /generated\/new-config\.yml/)
  assert.match(finished.error, /customfuture/)
  assert.match(finished.error, /no rollback needed/)
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'git' && call.args.includes('checkout')).length,
    0
  )
  assert.equal(
    mock.calls.filter((call) => call.args.includes?.('pg_dump')).length,
    0,
    'the backup/mutation path must not start when requirements are missing'
  )
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
})

// The checked-in manifest is the contract target releases actually ship. These
// tests exercise it end-to-end through performUpdate against an env file that
// mirrors the installer-written contract, proving required reconcile inputs
// fail closed before any mutation.
function contractEnv(configRoot, envFile) {
  const staticConfig = join(configRoot, 'config', 'traefik.yml')
  const dynamicDir = join(configRoot, 'config', 'traefik-dynamic')
  return [
    '# authoritative external deployment configuration',
    'OPENFLARE_IMAGE_TAG=v0.7.4',
    `OPENFLARE_CONFIG_ROOT=${configRoot}`,
    `OPENFLARE_ENV_FILE=${envFile}`,
    `OPENFLARE_TRAEFIK_STATIC_CONFIG=${staticConfig}`,
    `OPENFLARE_TRAEFIK_DYNAMIC_DIR=${dynamicDir}`,
    'OPENFLARE_BASE_DOMAIN=example.com',
    'OPENFLARE_WORKER_BASE_DOMAIN=workers.example.com',
    'WORKERS_DOMAIN=workers.example.com',
    'OPENFLARE_CONSOLE_HOST=console.example.com',
    'CONSOLE_HOST=console.example.com',
    'OPENFLARE_ACME_EMAIL=admin@example.com',
    'OF_TLS_EMAIL=admin@example.com',
    'OPENFLARE_ACME_CA_SERVER=https://acme-v02.api.letsencrypt.org/directory',
    'TRAEFIK_LOG_LEVEL=WARN',
    'PLANE_RESERVED_WORKER_LABELS=console,api,www',
    'COMPOSE_PROFILES=tls,update',
    'OPENFLARE_CLOUDFLARE_EDGE_MODE=dns-only',
    'OPENFLARE_TRAEFIK_TRUSTED_IPS=',
    'POSTGRES_PASSWORD=postgres-secret',
    'REDIS_PASSWORD=redis-secret',
    'OF_CACHE_PURGE_TOKEN=purge-token-secret',
    'OF_R2_ACCESS_KEY=r2-access-key',
    'OF_R2_SECRET_KEY=r2-secret-key',
    'OF_R2_BINDING_ACCESS_KEY=r2-binding-access',
    'OF_R2_BINDING_SECRET_KEY=r2-binding-secret',
    'PLANE_ADMIN_TOKEN=plane-admin-secret',
    'PLANE_SIGNING_SECRET=plane-signing-secret',
    'PLANE_SECRETS_KEY=plane-secrets-key',
    'CONSOLE_AUTH_PASSWORD=console-password',
    'OPENFLARE_UPDATER_TOKEN=updater-token',
    '',
  ].join('\n')
}

async function writeContractLayout(deployment, envText) {
  const staticConfig = join(deployment.configRoot, 'config', 'traefik.yml')
  const dynamicDir = join(deployment.configRoot, 'config', 'traefik-dynamic')
  await mkdir(dynamicDir, { recursive: true })
  await mkdir(join(deployment.configRoot, 'secrets'), { recursive: true })
  await writeFile(staticConfig, 'entryPoints: {}\n')
  for (const name of [
    'cloudflare_zone_api_token',
    'cloudflare_dns_api_token',
    'database_url',
    'postgres_password',
  ]) {
    await writeFile(join(deployment.configRoot, 'secrets', name), `${name}-fixture\n`)
  }
  await writeFile(deployment.envFile, envText, { mode: 0o600 })
}

async function makeContractDeployment() {
  const requirements = await readFile(
    new URL('../release-requirements.json', import.meta.url),
    'utf8'
  )
  const deployment = await makeDeployment({ requirements })
  await writeContractLayout(deployment, contractEnv(deployment.configRoot, deployment.envFile))
  return deployment
}

test('the checked-in target manifest accepts a complete installer-written env end-to-end', async () => {
  const deployment = await makeContractDeployment()
  const { job: finished } = await runUpdate(deployment)

  assert.equal(finished.status, 'SUCCEEDED')
  assert.equal(finished.step, 'done')
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.8\.0$/m)
})

async function assertContractPreflightFailure(deployment, keyPattern) {
  const { job: finished, mock } = await runUpdate(deployment)
  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /required-configuration preflight failed/)
  assert.match(finished.error, keyPattern)
  assert.match(finished.error, /no rollback needed/)
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'git' && call.args.includes('checkout')).length,
    0,
    'the checkout must not start when required reconcile inputs are absent'
  )
  assert.equal(
    mock.calls.filter((call) => call.args.includes?.('pg_dump')).length,
    0,
    'the backup/mutation path must not start when requirements are missing'
  )
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
}

test('the checked-in manifest fails closed preflight when OPENFLARE_TRAEFIK_STATIC_CONFIG is absent', async () => {
  const deployment = await makeContractDeployment()
  const env = (await readFile(deployment.envFile, 'utf8')).replace(
    /^OPENFLARE_TRAEFIK_STATIC_CONFIG=.*$\n/m,
    ''
  )
  await writeFile(deployment.envFile, env, { mode: 0o600 })
  await assertContractPreflightFailure(deployment, /OPENFLARE_TRAEFIK_STATIC_CONFIG/)
})

test('the checked-in manifest fails closed preflight when OPENFLARE_CLOUDFLARE_EDGE_MODE is absent', async () => {
  const deployment = await makeContractDeployment()
  const env = (await readFile(deployment.envFile, 'utf8')).replace(
    /^OPENFLARE_CLOUDFLARE_EDGE_MODE=.*$\n/m,
    ''
  )
  await writeFile(deployment.envFile, env, { mode: 0o600 })
  await assertContractPreflightFailure(deployment, /OPENFLARE_CLOUDFLARE_EDGE_MODE/)
})

test('the checked-in manifest fails closed preflight for proxied edge mode without trusted IPs', async () => {
  const deployment = await makeContractDeployment()
  const env = (await readFile(deployment.envFile, 'utf8'))
    .replace(/^OPENFLARE_CLOUDFLARE_EDGE_MODE=dns-only$/m, 'OPENFLARE_CLOUDFLARE_EDGE_MODE=proxied')
    .replace(/^OPENFLARE_TRAEFIK_TRUSTED_IPS=$\n/m, '')
  await writeFile(deployment.envFile, env, { mode: 0o600 })
  await assertContractPreflightFailure(deployment, /OPENFLARE_TRAEFIK_TRUSTED_IPS/)
})

test('legacy alias-only env values satisfy the checked-in manifest instead of being blocked', async () => {
  const deployment = await makeContractDeployment()
  const env = (await readFile(deployment.envFile, 'utf8'))
    .replace(/^OPENFLARE_WORKER_BASE_DOMAIN=.*$\n/m, '')
    .replace(/^OPENFLARE_CONSOLE_HOST=.*$\n/m, '')
    .replace(/^OPENFLARE_ACME_EMAIL=.*$\n/m, '')
  await writeFile(deployment.envFile, env, { mode: 0o600 })
  const { job: finished } = await runUpdate(deployment)

  assert.equal(finished.status, 'SUCCEEDED')
  assert.equal(finished.step, 'done')
})

test('a file bind-mounted authoritative env file is rejected before mutation', async () => {
  const deployment = await makeDeployment()
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    extraMounts: [{ Type: 'bind', Source: deployment.envFile, Destination: deployment.envFile }],
  })

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /itself bind-mounted/)
  assert.match(finished.error, /parent config directory/)
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'docker' && call.args[0] === 'compose').length,
    0,
    'compose is never invoked when atomic env replacement would be invisible'
  )
})

test('a checkout-local .env is rejected as the authoritative file', async () => {
  const deployment = await makeDeployment()
  const legacyEnv = join(deployment.repo, '.env')
  await writeFile(legacyEnv, await readFile(deployment.envFile, 'utf8'), { mode: 0o600 })
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create('v0.8.0')
  const mock = makeExecMock(deployment.repo, { requirements: deployment.requirements })

  await performUpdate(job, store, {
    dockerSocketStatImpl: fixtureDockerSocketStat(),
    sigstore: await sharedFixtureCosign(),
    repoDir: deployment.repo,
    envFile: legacyEnv,
    configRoot: deployment.configRoot,
    execTextImpl: mock.execTextImpl,
    execToFileImpl: mock.execToFileImpl,
    fetchImpl: releaseDigestFixtureFetchForUrl,
    hostname: 'updater-test',
  })

  const finished = await store.get(job.id)
  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /inside the release checkout/)
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'docker' && call.args[0] === 'compose').length,
    0,
    'compose is never invoked with a checkout-local env file'
  )
})

test('services removed in the target release are stopped and removed after a successful upgrade', async () => {
  const deployment = await makeDeployment()
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    removedInTarget: ['legacy-daemon'],
    extraExisting: ['legacy-daemon'],
    psRows: healthyRows({ extraRows: [containerRow('legacy-daemon')] }),
  })
  const { calls } = mock

  assert.equal(finished.status, 'SUCCEEDED')
  const stops = calls.filter((call) => call.cmd === 'docker' && call.args[0] === 'stop')
  const rms = calls.filter((call) => call.cmd === 'docker' && call.args[0] === 'rm')
  assert.equal(stops.length, 1, 'exactly one project-scoped stop batch runs')
  assert.deepEqual(
    stops[0].args.slice(1),
    ['id-legacy-daemon'],
    'only the retired service container is stopped — never a surviving service'
  )
  assert.equal(rms.length, 1, 'exactly one project-scoped rm batch runs')
  assert.deepEqual(rms[0].args.slice(1), ['id-legacy-daemon'])
  assert.ok(calls.indexOf(stops[0]) < calls.indexOf(rms[0]), 'stop precedes rm')
  assert.equal(stops[0].timeoutMs, 60_000, 'container removal is deadline-bounded')

  const composeUps = calls.filter(
    (call) =>
      call.cmd === 'docker' &&
      call.args[0] === 'compose' &&
      composeActionArgs(call.args)[0] === 'up'
  )
  const lastUpIndex = calls.indexOf(composeUps.at(-1))
  assert.ok(
    calls.indexOf(stops[0]) > lastUpIndex,
    'retired containers are removed only after the target release has converged'
  )
  const orphanPs = calls.filter(
    (call) =>
      call.cmd === 'docker' && call.args[0] === 'compose' && call.args.includes('--orphans=true')
  )
  assert.ok(orphanPs.length > 0, 'cleanup enumerates orphaned containers explicitly')
  assert.ok(
    finished.log.some(
      (line) => line.includes('post-update cleanup') && line.includes('legacy-daemon')
    ),
    'the cleanup is visible in the job log'
  )
})

test('a target-only service container is stopped and removed during rollback', async () => {
  const deployment = await makeDeployment()
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    addedInTarget: ['new-daemon'],
    psRows: (execCalls) =>
      healthyRows({
        failed: execCalls.some(
          (call) =>
            call.cmd === 'git' &&
            call.args.includes('checkout') &&
            call.args.at(-1) === 'refs/tags/v0.7.4'
        )
          ? []
          : ['of-host'],
        extraRows: [containerRow('new-daemon')],
      }),
  })
  const { calls } = mock

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.rollback.verified, true)
  const stops = calls.filter((call) => call.cmd === 'docker' && call.args[0] === 'stop')
  const rms = calls.filter((call) => call.cmd === 'docker' && call.args[0] === 'rm')
  assert.equal(stops.length, 1, 'exactly one project-scoped stop batch runs')
  assert.deepEqual(
    stops[0].args.slice(1),
    ['id-new-daemon'],
    'only the target-only service container is stopped — never a rollback service'
  )
  assert.equal(rms.length, 1)
  assert.deepEqual(rms[0].args.slice(1), ['id-new-daemon'])
  assert.ok(calls.indexOf(stops[0]) < calls.indexOf(rms[0]), 'stop precedes rm')

  const rollbackCheckoutIndex = calls.findIndex(
    (call) =>
      call.cmd === 'git' &&
      call.args.includes('checkout') &&
      call.args.at(-1) === 'refs/tags/v0.7.4'
  )
  assert.ok(
    calls.indexOf(stops[0]) > rollbackCheckoutIndex,
    'cleanup runs inside the rollback, not the upgrade'
  )
  const firstRollbackUpIndex = calls.findIndex(
    (call, index) =>
      index > rollbackCheckoutIndex &&
      call.cmd === 'docker' &&
      call.args[0] === 'compose' &&
      composeActionArgs(call.args)[0] === 'up'
  )
  assert.ok(firstRollbackUpIndex !== -1)
  assert.ok(
    calls.indexOf(stops[0]) < firstRollbackUpIndex,
    'target-only containers are removed before the old services are restored'
  )
  assert.ok(
    finished.log.some((line) => line.includes('rollback cleanup') && line.includes('new-daemon')),
    'the rollback cleanup is visible in the job log'
  )
})

test('no cleanup commands fire when the release train service set is unchanged', async () => {
  const deployment = await makeDeployment()
  const { job: finished, mock } = await runUpdate(deployment)

  assert.equal(finished.status, 'SUCCEEDED')
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'docker' && call.args[0] === 'stop').length,
    0,
    'no service is retired by an unchanged service set'
  )
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'docker' && call.args[0] === 'rm').length,
    0
  )
})

test('a subprocess deadline expiry is a normal step failure and rollback still runs', async () => {
  const deployment = await makeDeployment()
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create('v0.8.0')
  const mock = makeExecMock(deployment.repo, { requirements: deployment.requirements })
  const execTextImpl = async (cmd, args, options = {}) => {
    const rollbackStarted = mock.calls.some(
      (call) =>
        call.cmd === 'git' &&
        call.args.includes('checkout') &&
        call.args.at(-1) === 'refs/tags/v0.7.4'
    )
    if (
      !rollbackStarted &&
      cmd === 'docker' &&
      args[0] === 'compose' &&
      composeActionArgs(args)[0] === 'up' &&
      args.includes('of-host')
    ) {
      const error = new Error(`docker ${args.join(' ')} timed out after 300000ms`)
      error.code = 'EXEC_TIMEOUT'
      error.timeoutMs = 300_000
      throw error
    }
    return mock.execTextImpl(cmd, args, options)
  }

  await performUpdate(job, store, {
    dockerSocketStatImpl: fixtureDockerSocketStat(),
    sigstore: await sharedFixtureCosign(),
    repoDir: deployment.repo,
    envFile: deployment.envFile,
    configRoot: deployment.configRoot,
    execTextImpl,
    execToFileImpl: mock.execToFileImpl,
    fetchImpl: releaseDigestFixtureFetchForUrl,
    hostname: 'updater-test',
    verifyTimeoutMs: 500,
    pollIntervalMs: 5,
  })

  const finished = await store.get(job.id)
  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'runtime')
  assert.match(finished.error, /timed out after 300000ms/)
  assert.match(finished.error, /rollback to v0\.7\.4 verified healthy/)
  assert.equal(finished.rollback.verified, true)
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
})

test('a rollback cleanup failure does not block restoring the old services', async () => {
  const deployment = await makeDeployment()
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create('v0.8.0')
  const mock = makeExecMock(deployment.repo, {
    requirements: deployment.requirements,
    addedInTarget: ['new-daemon'],
    psRows: (execCalls) =>
      healthyRows({
        failed: execCalls.some(
          (call) =>
            call.cmd === 'git' &&
            call.args.includes('checkout') &&
            call.args.at(-1) === 'refs/tags/v0.7.4'
        )
          ? []
          : ['of-host'],
        extraRows: [containerRow('new-daemon')],
      }),
  })
  const execTextImpl = async (cmd, args, options = {}) => {
    if (cmd === 'docker' && args[0] === 'stop') {
      throw new Error('daemon is temporarily unable to stop the container')
    }
    return mock.execTextImpl(cmd, args, options)
  }

  await performUpdate(job, store, {
    dockerSocketStatImpl: fixtureDockerSocketStat(),
    sigstore: await sharedFixtureCosign(),
    repoDir: deployment.repo,
    envFile: deployment.envFile,
    configRoot: deployment.configRoot,
    execTextImpl,
    execToFileImpl: mock.execToFileImpl,
    fetchImpl: releaseDigestFixtureFetchForUrl,
    hostname: 'updater-test',
    verifyTimeoutMs: 500,
    pollIntervalMs: 5,
  })

  const finished = await store.get(job.id)
  assert.equal(finished.status, 'FAILED')
  assert.equal(
    finished.rollback.verified,
    true,
    'rollback restoration completes even when target-only cleanup fails'
  )
  assert.ok(
    finished.log.some(
      (line) => line.includes('rollback cleanup: WARNING') && line.includes('continuing rollback')
    ),
    'the cleanup failure is surfaced as an explicit warning in the job log'
  )
  const pending = JSON.parse(await readFile(join(state, 'pending-container-cleanup.json'), 'utf8'))
  assert.equal(pending.entries.length, 1, 'the failed removal is recorded for retry')
  assert.deepEqual(pending.entries[0].handles, ['id-new-daemon'])
  assert.deepEqual(pending.entries[0].services, ['new-daemon'])
})

test('retired-container removal retries transient stop failures with backoff', async () => {
  const compose = async () => ({
    stdout: JSON.stringify([
      { ID: 'id-legacy-daemon', Service: 'legacy-daemon', Name: 'legacy-1', Project: 'p' },
    ]),
    stderr: '',
  })
  const sleeps = []
  let stops = 0
  const execTextImpl = async (cmd, args) => {
    if (args[0] === 'stop' && ++stops < 3) throw new Error('daemon is busy')
    return { stdout: '', stderr: '' }
  }
  const affected = await removeProjectServiceContainers({
    compose,
    composeEnv: {},
    services: ['legacy-daemon'],
    execTextImpl,
    log: async () => {},
    label: 'post-update cleanup',
    sleepImpl: async (ms) => {
      sleeps.push(ms)
    },
  })
  assert.deepEqual(affected, ['legacy-daemon'])
  assert.equal(stops, 3, 'stop was retried until the transient failure cleared')
  assert.deepEqual(sleeps, [250, 500], 'retries back off between attempts')
})

test('a removal that exhausts its retries is persisted and retried by the next job', async () => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const compose = async () => ({
    stdout: JSON.stringify([
      { ID: 'id-legacy-daemon', Service: 'legacy-daemon', Name: 'legacy-1', Project: 'p' },
    ]),
    stderr: '',
  })
  const failingExec = async (cmd, args) => {
    if (args[0] === 'stop') throw new Error('daemon is temporarily unable to stop the container')
    return { stdout: '', stderr: '' }
  }
  const failure = await removeProjectServiceContainers({
    compose,
    composeEnv: {},
    services: ['legacy-daemon'],
    execTextImpl: failingExec,
    log: async () => {},
    label: 'post-update cleanup',
    sleepImpl: async () => {},
  }).catch((error) => error)
  assert.ok(failure.pendingCleanup, 'the failure carries a pending-cleanup record')
  assert.deepEqual(failure.pendingCleanup.handles, ['id-legacy-daemon'])

  assert.equal(
    await recordPendingContainerCleanup(store, {
      ...failure.pendingCleanup,
      sourceJobId: 'job-1',
    }),
    true
  )
  assert.equal((await readPendingContainerCleanups(store)).length, 1)

  // The next job retries by recorded handle and clears the record on success.
  const retried = []
  const remaining = await retryPendingContainerCleanups({
    store,
    compose: null,
    composeEnv: {},
    execTextImpl: async (cmd, args) => {
      retried.push(args)
      return { stdout: '', stderr: '' }
    },
    log: async () => {},
  })
  assert.equal(remaining, 0)
  assert.deepEqual(retried, [
    ['stop', 'id-legacy-daemon'],
    ['rm', 'id-legacy-daemon'],
  ])
  assert.deepEqual(await readPendingContainerCleanups(store), [])
})

test('a pending cleanup never touches a service the compose file declares again', async () => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  // A rollback recorded a target-only daemon without handles; a later update
  // back to that target re-declared it, so its containers are live now.
  await recordPendingContainerCleanup(store, {
    services: ['edge-daemon'],
    handles: [],
    label: 'rollback cleanup',
  })
  // Mixed entry: one service is live again, the other is still retired, so
  // the recorded handles (which may include the live container) are not used.
  await recordPendingContainerCleanup(store, {
    services: ['edge-daemon', 'legacy-daemon'],
    handles: ['id-edge-daemon', 'id-legacy-daemon'],
    label: 'post-update cleanup',
  })
  const composeCalls = []
  const compose = async (args) => {
    composeCalls.push(args)
    if (args[0] === 'config') return { stdout: 'plane\nconsole\nedge-daemon\n', stderr: '' }
    return {
      stdout: JSON.stringify([
        { ID: 'id-edge-daemon', Service: 'edge-daemon', Name: 'edge-1', Project: 'p' },
        { ID: 'id-legacy-daemon', Service: 'legacy-daemon', Name: 'legacy-1', Project: 'p' },
      ]),
      stderr: '',
    }
  }
  const removed = []
  const remaining = await retryPendingContainerCleanups({
    store,
    compose,
    composeEnv: {},
    execTextImpl: async (cmd, args) => {
      removed.push(args)
      return { stdout: '', stderr: '' }
    },
    log: async () => {},
  })
  assert.equal(remaining, 0)
  assert.deepEqual(removed, [
    ['stop', 'id-legacy-daemon'],
    ['rm', 'id-legacy-daemon'],
  ])
  assert.equal(
    composeCalls.filter((args) => args[0] === 'config').length,
    1,
    'the declared service list is read once per sweep'
  )
  assert.deepEqual(await readPendingContainerCleanups(store), [])
})

test('a pending cleanup stays recorded when the declared services cannot be read', async () => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  await recordPendingContainerCleanup(store, {
    services: ['legacy-daemon'],
    handles: ['id-legacy-daemon'],
    label: 'post-update cleanup',
  })
  const removed = []
  const remaining = await retryPendingContainerCleanups({
    store,
    compose: async () => {
      throw new Error('compose config failed')
    },
    composeEnv: {},
    execTextImpl: async (cmd, args) => {
      removed.push(args)
      return { stdout: '', stderr: '' }
    },
    log: async () => {},
  })
  assert.equal(remaining, 1)
  assert.deepEqual(removed, [], 'nothing is removed without knowing which services are live')
})

test('a pending cleanup that still fails stays recorded with its attempt count', async () => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  await recordPendingContainerCleanup(store, {
    services: ['legacy-daemon'],
    handles: ['id-legacy-daemon'],
    label: 'post-update cleanup',
    attempts: 3,
    lastError: 'boom',
  })
  const remaining = await retryPendingContainerCleanups({
    store,
    compose: null,
    composeEnv: {},
    execTextImpl: async () => {
      throw new Error('daemon still busy')
    },
    log: async () => {},
  })
  assert.equal(remaining, 1)
  const [entry] = await readPendingContainerCleanups(store)
  assert.equal(entry.attempts, 4)
  assert.match(entry.lastError, /daemon still busy/)
})

test('an already-removed container is success, not a pending cleanup', async () => {
  const compose = async () => ({
    stdout: JSON.stringify([
      { ID: 'id-legacy-daemon', Service: 'legacy-daemon', Name: 'legacy-1', Project: 'p' },
    ]),
    stderr: '',
  })
  const calls = []
  const affected = await removeProjectServiceContainers({
    compose,
    composeEnv: {},
    services: ['legacy-daemon'],
    execTextImpl: async (cmd, args) => {
      calls.push(args[0])
      if (args[0] === 'stop') throw new Error('Error response from daemon: No such container: id-x')
      return { stdout: '', stderr: '' }
    },
    log: async () => {},
    label: 'post-update cleanup',
    sleepImpl: async () => {},
  })
  assert.deepEqual(affected, ['legacy-daemon'])
  assert.deepEqual(calls, ['stop', 'rm'], 'rm still runs for the handles stop could not report on')
})

test('the self-refresh pending state is durable before the helper container starts', async () => {
  const deployment = await makeDeployment()
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create('v0.8.0')
  const mock = makeExecMock(deployment.repo, {
    requirements: deployment.requirements,
    stateDir: state,
  })
  let jobFileAtHelperStart = null
  const execTextImpl = async (cmd, args, options = {}) => {
    if (
      cmd === 'docker' &&
      args[0] === 'run' &&
      args.includes('/app/lib/selfRefreshHelper.mjs') &&
      jobFileAtHelperStart === null
    ) {
      jobFileAtHelperStart = JSON.parse(
        await readFile(join(state, 'jobs', `${job.id}.json`), 'utf8')
      )
    }
    return mock.execTextImpl(cmd, args, options)
  }

  await performUpdate(job, store, {
    dockerSocketStatImpl: fixtureDockerSocketStat(),
    sigstore: await sharedFixtureCosign(),
    repoDir: deployment.repo,
    envFile: deployment.envFile,
    configRoot: deployment.configRoot,
    execTextImpl,
    execToFileImpl: mock.execToFileImpl,
    fetchImpl: releaseDigestFixtureFetchForUrl,
    hostname: 'updater-test',
    verifyTimeoutMs: 500,
    pollIntervalMs: 5,
  })

  assert.ok(jobFileAtHelperStart, 'the helper start was observed')
  assert.equal(
    jobFileAtHelperStart.updaterRefresh?.state,
    'pending',
    'pending evidence is durable BEFORE the helper is launched — a crash between launch and recreate can never look like a verified handoff'
  )
  assert.equal(jobFileAtHelperStart.status, 'SUCCEEDED', 'the core train is already complete')
  assert.ok(jobFileAtHelperStart.updaterRefresh.markerFile.endsWith(`${job.id}-self-refresh.json`))
})

test('a helper that fails to start is recorded as start-failed without failing the job', async () => {
  const deployment = await makeDeployment()
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create('v0.8.0')
  const mock = makeExecMock(deployment.repo, {
    requirements: deployment.requirements,
    stateDir: state,
  })
  const execTextImpl = async (cmd, args, options = {}) => {
    if (cmd === 'docker' && args[0] === 'run') {
      throw new Error('docker daemon cannot allocate the helper container')
    }
    return mock.execTextImpl(cmd, args, options)
  }

  await performUpdate(job, store, {
    dockerSocketStatImpl: fixtureDockerSocketStat(),
    sigstore: await sharedFixtureCosign(),
    repoDir: deployment.repo,
    envFile: deployment.envFile,
    configRoot: deployment.configRoot,
    execTextImpl,
    execToFileImpl: mock.execToFileImpl,
    fetchImpl: releaseDigestFixtureFetchForUrl,
    hostname: 'updater-test',
    verifyTimeoutMs: 500,
    pollIntervalMs: 5,
  })

  const finished = await store.get(job.id)
  assert.equal(finished.status, 'SUCCEEDED', 'the platform update result is not rewritten')
  assert.equal(finished.updaterRefresh.state, 'start-failed')
  assert.match(finished.updaterRefresh.error, /cannot allocate the helper/)
  assert.ok(
    finished.log.some((line) => line.includes('self-refresh did not complete')),
    'the failure is visible in the job log'
  )
})

test('without a mounted state volume no unverifiable pending state is recorded', async () => {
  const deployment = await makeDeployment()
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create('v0.8.0')
  // Deliberately no stateDir: the container's state directory is not a mount,
  // so nothing there could survive the recreate — recording 'pending' would
  // be a lie the boot-time evaluation later misreads as 'missing'.
  const mock = makeExecMock(deployment.repo, { requirements: deployment.requirements })

  await performUpdate(job, store, {
    dockerSocketStatImpl: fixtureDockerSocketStat(),
    sigstore: await sharedFixtureCosign(),
    repoDir: deployment.repo,
    envFile: deployment.envFile,
    configRoot: deployment.configRoot,
    execTextImpl: mock.execTextImpl,
    execToFileImpl: mock.execToFileImpl,
    fetchImpl: releaseDigestFixtureFetchForUrl,
    hostname: 'updater-test',
    verifyTimeoutMs: 500,
    pollIntervalMs: 5,
  })

  const finished = await store.get(job.id)
  assert.equal(finished.status, 'SUCCEEDED')
  assert.equal(finished.updaterRefresh, undefined)
  assert.ok(
    finished.log.some((line) => line.includes('cannot be verified')),
    'the unverifiable configuration is honestly visible in the job log'
  )
  // The best-effort recreate itself is still attempted.
  assert.ok(mock.calls.some((call) => call.cmd === 'docker' && call.args[0] === 'run'))
})

test('recovery resume: same-target retry of a stranded pin converges with the observed rollback point', async () => {
  // The stranded-install shape of the crash-after-pinning failure: the env
  // pin is already v0.8.0 (the interrupted job pinned it) while every
  // release-train container still runs v0.7.4. Retrying v0.8.0 is not a new
  // upgrade — it resumes driving the deployment toward the convergence the
  // interrupted job never reached.
  const deployment = await makeDeployment({ pinTag: 'v0.8.0' })
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    runningVersion: 'v0.7.4',
  })
  const { calls } = mock

  assert.equal(finished.status, 'SUCCEEDED')
  assert.equal(finished.step, 'done')
  assert.ok(
    finished.log.some((line) => line.includes('resumes the interrupted convergence')),
    'the recovery resume is honestly named in the job log'
  )
  assert.ok(
    finished.log.some((line) =>
      line.includes('rollback point is the observed running version v0.7.4')
    ),
    'the rollback point is the observed running version, not the pin'
  )
  // The rollout actually ran: driving convergence means recreating the
  // release train onto the pinned target images.
  const ups = calls
    .filter((call) => call.cmd === 'docker' && call.args[0] === 'compose')
    .map((call) => composeActionArgs(call.args))
    .filter((args) => args[0] === 'up')
  assert.equal(ups.length, 3, 'the staged rollout drives convergence')
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.8\.0$/m)
})

test('rollback uses the observed running version, not the stale pin', async () => {
  // Finding B: env pin v0.8.0 (a version that may never have run) while the
  // containers run v0.7.4. A failed upgrade must roll back to v0.7.4 — the
  // version that actually ran — never to the stale pin.
  const deployment = await makeDeployment({ pinTag: 'v0.8.0' })
  const { job: finished, mock } = await runUpdate(deployment, 'v0.9.0', {
    runningVersion: 'v0.7.4',
    psRows: (execCalls) =>
      healthyRows({
        failed: execCalls.some(
          (call) =>
            call.cmd === 'git' &&
            call.args.includes('checkout') &&
            call.args.at(-1) === 'refs/tags/v0.7.4'
        )
          ? []
          : ['of-host'],
      }),
  })
  const { calls } = mock

  assert.equal(finished.status, 'FAILED')
  assert.ok(
    finished.log.some((line) =>
      line.includes('desired pin v0.8.0 and running containers v0.7.4 disagree')
    ),
    'the pre-existing divergence is surfaced loudly in the job log'
  )
  assert.equal(finished.rollback.verified, true)
  assert.equal(
    finished.rollback.targetVersion,
    'v0.7.4',
    'the rollback point is the observed running version'
  )
  assert.match(finished.error, /rollback to v0\.7\.4 verified healthy/)
  const checkouts = calls
    .filter((call) => call.cmd === 'git' && call.args.includes('checkout'))
    .map((call) => call.args.at(-1))
  assert.deepEqual(
    checkouts,
    ['refs/tags/v0.9.0', 'refs/tags/v0.7.4'],
    'rollback checks out the observed version, never the stale v0.8.0 pin'
  )
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
  const canonicalRecord = await readFile(join(deployment.configRoot, 'image-digests.txt'), 'utf8')
  assert.doesNotMatch(canonicalRecord, /openflare-plane:v0\.9\.0/)
})

test('mixed observed versions across services fail preflight with a typed error and no mutation', async () => {
  const deployment = await makeDeployment()
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    runningVersion: { plane: 'v0.8.0', console: 'v0.7.4' },
  })

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /OBSERVED_VERSION_MIXED/)
  assert.match(finished.error, /plane=v0\.8\.0/)
  assert.match(finished.error, /of-host=v0\.7\.4/)
  assert.match(finished.error, /no honest rollback point/)
  assert.match(finished.error, /no rollback needed/)
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'git' && call.args.includes('checkout')).length,
    0,
    'a half-applied deployment is never updated over by guessing'
  )
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
})

test('mixed observed versions fail preflight even for the same-target recovery retry', async () => {
  // The recovery resume is only coherent with a single observed rollback
  // point. A half-applied ROLLOUT (some services already on the target)
  // has no such point: the operator must converge the deployment manually
  // first instead of the updater guessing which tag to restore.
  const deployment = await makeDeployment({ pinTag: 'v0.8.0' })
  const { job: finished } = await runUpdate(deployment, 'v0.8.0', {
    runningVersion: { plane: 'v0.8.0', 'cell-init': 'v0.8.0' },
  })

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /OBSERVED_VERSION_MIXED/)
  assert.match(finished.error, /converge the deployment onto one version manually/i)
})

test('a non-stable running image tag fails preflight as unreadable instead of being guessed', async () => {
  const deployment = await makeDeployment()
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    runningVersion: { plane: 'dev-build' },
  })

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /OBSERVED_VERSION_UNREADABLE/)
  assert.match(finished.error, /plane/)
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'git' && call.args.includes('checkout')).length,
    0
  )
})

test('a clean upgrade observes agreement between the pin and running containers', async () => {
  const deployment = await makeDeployment()
  const { job: finished } = await runUpdate(deployment)

  assert.equal(finished.status, 'SUCCEEDED')
  assert.ok(
    finished.log.some(
      (line) =>
        line.includes('running version v0.7.4 observed from containers (rollback point)') &&
        line.includes('desired pin and running containers agree')
    ),
    'the observed rollback point is honestly logged on the normal path'
  )
})

test('the Containers overlay activates its profile during initial service discovery', async () => {
  const deployment = await makeDeployment()
  const env = await readFile(deployment.envFile, 'utf8')
  await writeFile(deployment.envFile, `${env}OPENFLARE_ENABLE_CONTAINERS=1\n`, { mode: 0o600 })

  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    extraExisting: ['of-container-agent'],
    serviceSetExtras: ['of-container-agent'],
    psRows: healthyRows({ extraRows: [containerRow('of-container-agent')] }),
  })

  assert.equal(finished.status, 'SUCCEEDED')
  const composeCalls = mock.calls.filter(
    (call) => call.cmd === 'docker' && call.args[0] === 'compose'
  )
  const initialPs = composeCalls.find(
    (call) => composeActionArgs(call.args)[0] === 'ps' && call.args.includes('--services')
  )
  assert.ok(initialPs, 'initial compose service discovery ran')
  assert.equal(initialPs.env.COMPOSE_PROFILES, 'update,customfuture,containers')
  assert.ok(
    initialPs.args.includes('-f') &&
      initialPs.args.some((arg) => arg.endsWith('docker-compose.all-in-one.containers.yml')),
    'the containers overlay is present on the initial query'
  )

  const serviceConfigCalls = composeCalls.filter(
    (call) => composeActionArgs(call.args)[0] === 'config' && call.args.includes('--services')
  )
  assert.equal(serviceConfigCalls[0].env.COMPOSE_PROFILES, 'update,customfuture,containers')
  assert.equal(
    serviceConfigCalls[1].env.COMPOSE_PROFILES,
    'containers',
    'the profile-less base service query still keeps the overlay-mandatory profile; empty would make the compose project invalid'
  )
  assert.equal(serviceConfigCalls[2].env.COMPOSE_PROFILES, 'update,customfuture,containers')
})

test('shared trust mode refuses upgrades when installer quota proof is missing', async () => {
  const deployment = await makeDeployment()
  const env = await readFile(deployment.envFile, 'utf8')
  await writeFile(
    deployment.envFile,
    `${env}OPENFLARE_ENABLE_CONTAINERS=1
OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
OPENFLARE_TRUST_MODE=shared
OF_STANDALONE_RUNTIME=runsc
`,
    { mode: 0o600 }
  )
  const { job: finished, mock } = await runUpdate(deployment)
  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /OF_STANDALONE_ENFORCE_DISK_QUOTA=1/)
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'git' && call.args.includes('checkout')).length,
    0,
    'trust failure happens before checkout'
  )
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'docker' && call.args.includes('up')).length,
    0,
    'trust failure happens before compose mutation'
  )
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
})

test('shared trust mode requires runsc in the env file and live dockerd runtime list', async () => {
  const deployment = await makeDeployment()
  const env = await readFile(deployment.envFile, 'utf8')
  const standaloneEnv = `${env}OPENFLARE_ENABLE_CONTAINERS=1
OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
OPENFLARE_TRUST_MODE=shared
OF_STANDALONE_ENFORCE_DISK_QUOTA=1
`
  await writeFile(
    deployment.envFile,
    `${standaloneEnv}OF_STANDALONE_RUNTIME=runc
`,
    { mode: 0o600 }
  )
  const runcResult = await runUpdate(deployment)
  assert.equal(runcResult.job.status, 'FAILED')
  assert.equal(runcResult.job.step, 'preflight')
  assert.match(runcResult.job.error, /requires OF_STANDALONE_RUNTIME=runsc/)

  await writeFile(
    deployment.envFile,
    `${standaloneEnv}OF_STANDALONE_RUNTIME=runsc
`,
    { mode: 0o600 }
  )
  const missingRuntimeResult = await runUpdate(deployment, 'v0.8.0', {
    dockerRuntimes: '{"runc":{}}',
  })
  assert.equal(missingRuntimeResult.job.status, 'FAILED')
  assert.equal(missingRuntimeResult.job.step, 'preflight')
  assert.match(missingRuntimeResult.job.error, /live Docker runtime list does not include/)

  const successResult = await runUpdate(deployment)
  assert.equal(successResult.job.status, 'SUCCEEDED')
  const finalEnv = await readFile(deployment.envFile, 'utf8')
  assert.match(finalEnv, /^OPENFLARE_TRUST_MODE=shared$/m)
  assert.match(finalEnv, /^OF_STANDALONE_RUNTIME=runsc$/m)
  assert.match(finalEnv, /^OF_STANDALONE_ENFORCE_DISK_QUOTA=1$/m)
  const dockerInfoCalls = successResult.mock.calls.filter(
    (call) =>
      call.cmd === 'docker' && call.args[0] === 'info' && call.args.includes('{{json .Runtimes}}')
  )
  assert.equal(dockerInfoCalls.length, 1, 'shared mode rechecks the live dockerd runtime list')
})

test('an update to a release without the Containers overlay is refused in preflight', async () => {
  const deployment = await makeDeployment()
  const env = await readFile(deployment.envFile, 'utf8')
  await writeFile(deployment.envFile, `${env}OPENFLARE_ENABLE_CONTAINERS=1\n`, { mode: 0o600 })
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create('v0.8.0')
  const mock = makeExecMock(deployment.repo, {
    requirements: deployment.requirements,
    target: 'v0.8.0',
    stateDir: state,
  })
  const execTextImpl = async (cmd, args, options) => {
    if (
      cmd === 'git' &&
      args.includes('cat-file') &&
      args.at(-1).endsWith(':docker-compose.all-in-one.containers.yml')
    ) {
      mock.calls.push({ cmd, args, env: options?.env ?? {} })
      throw new Error('fatal: path does not exist')
    }
    return mock.execTextImpl(cmd, args, options)
  }
  await performUpdate(job, store, {
    dockerSocketStatImpl: fixtureDockerSocketStat(),
    sigstore: await sharedFixtureCosign(),
    repoDir: deployment.repo,
    envFile: deployment.envFile,
    configRoot: deployment.configRoot,
    execTextImpl,
    execToFileImpl: mock.execToFileImpl,
    fetchImpl: releaseDigestFixtureFetchForUrl,
    hostname: 'updater-test',
    verifyTimeoutMs: 500,
    pollIntervalMs: 5,
  })
  const finished = await store.get(job.id)
  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /has no docker-compose\.all-in-one\.containers\.yml/)
  assert.ok(
    !mock.calls.some((call) => call.cmd === 'git' && call.args.includes('checkout')),
    'the checkout is never touched'
  )
  assert.ok(
    !mock.calls.some((call) => call.cmd === 'docker' && call.args.includes('up')),
    'no compose mutation'
  )
})

test('an update to a release without the Standalone containers overlay is refused in preflight', async () => {
  const deployment = await makeDeployment()
  const env = await readFile(deployment.envFile, 'utf8')
  await writeFile(
    deployment.envFile,
    `${env}OPENFLARE_ENABLE_CONTAINERS=1\nOPENFLARE_ENABLE_STANDALONE_CONTAINERS=1\n`,
    { mode: 0o600 }
  )
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create('v0.8.0')
  const mock = makeExecMock(deployment.repo, {
    requirements: deployment.requirements,
    target: 'v0.8.0',
    stateDir: state,
  })
  const execTextImpl = async (cmd, args, options) => {
    if (
      cmd === 'git' &&
      args.includes('cat-file') &&
      args.at(-1).endsWith(':docker-compose.all-in-one.standalone-containers.yml')
    ) {
      mock.calls.push({ cmd, args, env: options?.env ?? {} })
      throw new Error('fatal: path does not exist')
    }
    return mock.execTextImpl(cmd, args, options)
  }
  await performUpdate(job, store, {
    dockerSocketStatImpl: fixtureDockerSocketStat(),
    sigstore: await sharedFixtureCosign(),
    repoDir: deployment.repo,
    envFile: deployment.envFile,
    configRoot: deployment.configRoot,
    execTextImpl,
    execToFileImpl: mock.execToFileImpl,
    fetchImpl: releaseDigestFixtureFetchForUrl,
    hostname: 'updater-test',
    verifyTimeoutMs: 500,
    pollIntervalMs: 5,
  })
  const finished = await store.get(job.id)
  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(
    finished.error,
    /has no docker-compose\.all-in-one\.standalone-containers\.yml but Standalone containers is enabled on this install \(OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1\)/
  )
  assert.ok(
    !mock.calls.some((call) => call.cmd === 'git' && call.args.includes('checkout')),
    'the checkout is never touched'
  )
  assert.ok(
    !mock.calls.some((call) => call.cmd === 'docker' && call.args.includes('up')),
    'no compose mutation'
  )
})

test('rc channel updates accept rc current and target versions', async () => {
  const deployment = await makeDeployment({ pinTag: 'v0.8.0-rc.1' })
  const { job: finished } = await runUpdate(deployment, 'v0.8.0-rc.2', {
    runningVersion: 'v0.8.0-rc.1',
    updateChannel: 'rc',
  })
  assert.equal(finished.status, 'SUCCEEDED')
  assert.equal(finished.imageDigests.previous.version, 'v0.8.0-rc.1')
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.8\.0-rc\.2$/m)
})

test('preflight refuses to mix stable and rc release tracks before mutation', async () => {
  const deployment = await makeDeployment({ pinTag: 'v0.7.4' })
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0-rc.1', {
    runningVersion: 'v0.7.4',
    updateChannel: 'rc',
  })
  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /refusing to mix release tracks/)
  assert.equal(
    mock.calls.some((call) => call.args.includes?.('pg_dump')),
    false,
    'no mutating backup starts after the track-mismatch refusal'
  )
})

test('operator-triggered rollback restores the recorded previous release and digest evidence', async () => {
  const deployment = await makeDeployment({ pinTag: 'v0.8.0' })
  const { job: finished, mock } = await runRollback(deployment)

  assert.equal(finished.status, 'SUCCEEDED', finished.error)
  assert.equal(finished.kind, 'rollback')
  assert.equal(finished.step, 'done')
  assert.equal(finished.targetVersion, 'v0.7.4')
  assert.equal(finished.fromVersion, 'v0.8.0')
  assert.equal(finished.result.rolledBackFrom, 'v0.8.0')
  assert.equal(finished.result.backupEncrypted, true)
  assert.equal(finished.rollback.verified, true)
  assert.equal(finished.rollback.targetVersion, 'v0.7.4')
  assert.equal(finished.rollback.digestRecordRestored, true)
  assert.ok(finished.rollback.verifiedServices.includes('plane'))
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
  const canonical = await readFile(join(deployment.configRoot, 'image-digests.txt'), 'utf8')
  assert.match(canonical, /openflare-plane:v0\.7\.4/)
  assert.doesNotMatch(canonical, /openflare-plane:v0\.8\.0/)
  assert.ok(
    mock.calls.some(
      (call) =>
        call.cmd === 'git' &&
        call.args.includes('checkout') &&
        call.args.at(-1) === 'refs/tags/v0.7.4'
    ),
    'the deployment checkout moves to the recorded previous release tag'
  )
  assert.ok(
    mock.calls.some((call) => call.cmd === 'node'),
    'the previous release reconcile hook ran before services were recreated'
  )
})

test('operator-triggered rollback provisions an absent generated secret before recreation', async () => {
  const deployment = await makeDeployment({
    pinTag: 'v0.8.0',
    requirements: requirementsText({
      extraEnv: [{ key: 'OF_ROLLBACK_GENERATED_TOKEN', secret: true }],
      generatedSecrets: [{ key: 'OF_ROLLBACK_GENERATED_TOKEN', length: 64 }],
    }),
  })

  const { job: finished } = await runRollback(deployment)

  assert.equal(finished.status, 'SUCCEEDED', finished.error)
  const envText = await readFile(deployment.envFile, 'utf8')
  const generated = /^OF_ROLLBACK_GENERATED_TOKEN=([0-9a-f]{64})$/m.exec(envText)
  assert.ok(generated, 'rollback restored the release pin and generated the absent shared secret')
  assert.match(envText, /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
  assert.ok(
    finished.log.some(
      (line) =>
        line.includes('rollback: generated missing shared secret') &&
        line.includes('OF_ROLLBACK_GENERATED_TOKEN (64 hex chars)')
    ),
    'the rollback log records only the generated key name and length'
  )
  assert.equal(
    JSON.stringify(finished).includes(generated[1]),
    false,
    'the generated value is not persisted in job state'
  )
})

test('operator-triggered rollback restores legacy config permissions before the previous release reconcile', async () => {
  const deployment = await makeDeployment({ pinTag: 'v0.8.0' })
  const { job: finished, mock } = await runRollback(deployment)

  assert.equal(finished.status, 'SUCCEEDED')
  const { calls } = mock
  const helper = calls.find(
    (call) =>
      call.cmd === 'docker' &&
      call.args[0] === 'run' &&
      call.args.at(-1) === '/app/lib/rollbackPermissionsHelper.mjs'
  )
  assert.ok(helper, 'rollback runs the root permission helper')
  assert.ok(helper.args.includes('--rm'))
  assert.equal(helper.args[helper.args.indexOf('--network') + 1], 'none')
  assert.equal(helper.args[helper.args.indexOf('--user') + 1], '0:0')
  assert.equal(helper.args[helper.args.indexOf('--entrypoint') + 1], 'node')
  assert.equal(helper.args.at(-2), 'sha256:beefbeefbeef')
  assert.equal(helper.timeoutMs, 60_000)
  const helperEnv = (name) =>
    helper.args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1) ?? null
  assert.equal(helperEnv('OPENFLARE_ROLLBACK_CONFIG_ROOT'), deployment.configRoot)
  assert.equal(helperEnv('OPENFLARE_ROLLBACK_ENV_FILE'), deployment.envFile)
  assert.equal(
    helperEnv('OPENFLARE_ROLLBACK_UID'),
    String(typeof process.getuid === 'function' ? process.getuid() : 1000)
  )
  const volumes = helper.args.flatMap((arg, index) =>
    arg === '-v' ? [helper.args[index + 1]] : []
  )
  assert.ok(
    volumes.includes(`${deployment.configRoot}:${deployment.configRoot}`),
    'helper sees the config root at the same path writable'
  )
  assert.equal(volumes.length, 1, 'the env file parent is covered by the config root mount')
  assert.ok(
    finished.log.some((line) =>
      line.includes('rollback: rollback-permissions: restored legacy config permissions')
    ),
    'the helper outcome is recorded in the job log'
  )

  const rollbackCheckoutIndex = calls.findIndex(
    (call) =>
      call.cmd === 'git' &&
      call.args.includes('checkout') &&
      call.args.at(-1) === 'refs/tags/v0.7.4'
  )
  const reconcileIndex = calls.findIndex(
    (call) =>
      call.cmd === 'node' && call.args[call.args.indexOf('--target-version') + 1] === 'v0.7.4'
  )
  assert.ok(calls.indexOf(helper) > rollbackCheckoutIndex, 'helper runs after rollback checkout')
  assert.ok(calls.indexOf(helper) < reconcileIndex, 'helper runs before the old reconcile hook')
})

test('operator-triggered rollback to a release that ships storage-init skips the permission helper', async () => {
  const deployment = await makeDeployment({ pinTag: 'v0.8.0' })
  await mkdir(join(deployment.repo, 'deploy', 'docker', 'all-in-one'), { recursive: true })
  await writeFile(
    join(deployment.repo, 'deploy', 'docker', 'all-in-one', 'storage-init.mjs'),
    '// storage-init\n'
  )
  const { job: finished, mock } = await runRollback(deployment)

  assert.equal(finished.status, 'SUCCEEDED', finished.error)
  assert.equal(
    mock.calls.some(
      (call) =>
        call.cmd === 'docker' && call.args.at(-1) === '/app/lib/rollbackPermissionsHelper.mjs'
    ),
    false,
    'a post-#2000 rollback target keeps the storage-init ownership and modes'
  )
  assert.ok(
    finished.log.some((line) =>
      line.includes(
        'rollback: v0.7.4 ships storage-init; legacy config permission restore not needed'
      )
    ),
    'the skipped helper is recorded in the job log'
  )
})

test('restoreRelease helper mounts a separate env-file directory when it is outside configRoot', async () => {
  const deployment = await makeDeployment({ pinTag: 'v0.8.0' })
  const envDir = await mkdtemp(join(tmpdir(), 'openflare-update-env-'))
  const envFile = join(envDir, '.env')
  await writeFile(envFile, deploymentEnv(deployment.configRoot, envFile, { pinTag: 'v0.8.0' }), {
    mode: 0o600,
  })
  deployment.envFile = envFile
  const { job: finished, mock } = await runRollback(deployment)
  assert.equal(finished.status, 'SUCCEEDED', finished.error)
  const helper = mock.calls.find(
    (call) =>
      call.cmd === 'docker' &&
      call.args[0] === 'run' &&
      call.args.at(-1) === '/app/lib/rollbackPermissionsHelper.mjs'
  )
  assert.ok(helper)
  const volumes = helper.args.flatMap((arg, index) =>
    arg === '-v' ? [helper.args[index + 1]] : []
  )
  assert.ok(volumes.includes(`${deployment.configRoot}:${deployment.configRoot}`))
  assert.ok(volumes.includes(`${envDir}:${envDir}`))
})

test('a failed operator-triggered rollback leaves a consistent FAILED job record', async () => {
  const deployment = await makeDeployment({ pinTag: 'v0.8.0' })
  const { job: finished, source } = await runRollback(deployment, {
    mockOptions: { psRows: healthyRows({ failed: ['of-host'] }) },
  })

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'rollback')
  assert.equal(finished.rollback.verified, false)
  assert.equal(finished.rollback.targetVersion, 'v0.7.4')
  assert.match(finished.rollback.error, /rollback runtime: services failed convergence: of-host/)
  assert.match(finished.error, /ROLLBACK FAILED/)
  assert.match(finished.error, /manual intervention required/)
  assert.ok(
    finished.error.includes(source.result.backupFile),
    'the failed job points at the pre-upgrade backup'
  )
  assert.equal(finished.finishedAt !== undefined, true)
})

test('operator-triggered rollback refuses before mutation when the plane schema moved', async () => {
  const deployment = await makeDeployment({ pinTag: 'v0.8.0' })
  const {
    job: finished,
    mock,
    source,
  } = await runRollback(deployment, {
    mockOptions: { schemaChanges: ['apps/plane/src/schema.sql'] },
  })

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /database migrations/)
  assert.match(finished.error, /never restored automatically/)
  assert.ok(finished.error.includes(source.result.backupFile))
  assert.equal(
    mock.calls.some((call) => call.cmd === 'git' && call.args.includes('checkout')),
    false,
    'the schema refusal happens before the checkout moves'
  )
  assert.equal(
    mock.calls.some((call) => call.cmd === 'docker' && call.args.includes('up')),
    false,
    'no compose mutation happens after the schema refusal'
  )
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.8\.0$/m)
})

test('operator-triggered rollback refuses a source job whose recorded target does not match', async () => {
  const deployment = await makeDeployment({ pinTag: 'v0.8.0' })
  const { job: finished } = await runRollback(deployment, {
    sourceOverrides: { result: { previousVersion: 'v0.6.0' } },
  })

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /does not match the recorded update evidence/)
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.8\.0$/m)
})

test('performUpdate provisions declared generated secrets add-only before rollout', async () => {
  const deployment = await makeDeployment({
    requirements: requirementsText({
      extraEnv: [
        { key: 'OF_NEW_UPGRADE_TOKEN', secret: true },
        { key: 'OF_EXISTING_UPGRADE_TOKEN', secret: true },
      ],
      generatedSecrets: [
        { key: 'OF_NEW_UPGRADE_TOKEN', length: 64 },
        { key: 'OF_EXISTING_UPGRADE_TOKEN', length: 64 },
      ],
    }),
  })
  await writeFile(
    deployment.envFile,
    `${await readFile(deployment.envFile, 'utf8')}OF_EXISTING_UPGRADE_TOKEN=operator-kept-value\n`,
    { mode: 0o600 }
  )

  const { job: finished } = await runUpdate(deployment)

  assert.equal(finished.status, 'SUCCEEDED')
  const finalEnv = await readFile(deployment.envFile, 'utf8')
  const generated = finalEnv.match(/^OF_NEW_UPGRADE_TOKEN=([a-f0-9]{64})$/m)?.[1]
  assert.ok(generated, 'the missing required generated secret was added before validation')
  assert.match(finalEnv, /^OF_EXISTING_UPGRADE_TOKEN=operator-kept-value$/m)
  assert.equal(
    finalEnv.match(/^OF_EXISTING_UPGRADE_TOKEN=/gm).length,
    1,
    'the pre-existing generated-secret value was not duplicated or overwritten'
  )
  assert.match(finalEnv, /^OPENFLARE_IMAGE_TAG=v0\.8\.0$/m)
  assert.equal((await stat(deployment.envFile)).mode & 0o777, 0o600)
  assert.ok(
    finished.log.some(
      (line) =>
        line.includes('env: generated missing shared secret(s)') &&
        line.includes('OF_NEW_UPGRADE_TOKEN (64 hex chars)') &&
        line.includes('existing values were not overwritten')
    ),
    'the durable update log records which keys were added'
  )
  assert.ok(
    !finished.log.some((line) => line.includes('OF_EXISTING_UPGRADE_TOKEN')),
    'keys that already had values are not reported as generated'
  )
  assert.equal(
    JSON.stringify(finished).includes(generated),
    false,
    'generated secret values never enter durable job state'
  )
})

test('an explicitly emptied generated secret is never overwritten and still fails preflight', async () => {
  const deployment = await makeDeployment({
    requirements: requirementsText({
      extraEnv: [{ key: 'OF_NEW_UPGRADE_TOKEN', secret: true }],
      generatedSecrets: [{ key: 'OF_NEW_UPGRADE_TOKEN', length: 64 }],
    }),
  })
  await writeFile(
    deployment.envFile,
    `${await readFile(deployment.envFile, 'utf8')}OF_NEW_UPGRADE_TOKEN=\n`,
    { mode: 0o600 }
  )

  const { job: finished, mock } = await runUpdate(deployment)

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /missing non-empty OF_NEW_UPGRADE_TOKEN/)
  const finalEnv = await readFile(deployment.envFile, 'utf8')
  assert.match(finalEnv, /^OF_NEW_UPGRADE_TOKEN=$/m)
  assert.match(finalEnv, /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'git' && call.args.includes('checkout')).length,
    0,
    'the explicit-empty refusal happens before checkout'
  )
})

test('rollout replaces cell-router in its own edge stage before the runtime chain', () => {
  const model = {
    services: {
      postgres: { restart: 'unless-stopped' },
      plane: { restart: 'unless-stopped' },
      'cell-init': { restart: 'no' },
      'of-host': {
        restart: 'unless-stopped',
        depends_on: { 'cell-init': { condition: 'service_completed_successfully' } },
      },
      'cell-router': {
        restart: 'unless-stopped',
        depends_on: { 'cell-init': { condition: 'service_completed_successfully' } },
      },
      console: { restart: 'unless-stopped' },
    },
  }
  const stages = rolloutStagePlan(
    ['postgres', 'plane', 'cell-init', 'of-host', 'cell-router', 'console'],
    model
  )
  // The router restarts while the old of-host still serves (Traefik's retry
  // covers that gap); the new router then holds requests through the of-host
  // recreate in the runtime stage.
  assert.deepEqual(
    stages.map((stage) => [stage.name, stage.upServices]),
    [
      ['control', ['postgres', 'plane']],
      ['edge', ['cell-router']],
      ['runtime', ['postgres', 'cell-init', 'of-host']],
      ['console', ['console']],
    ]
  )
  const edge = stages.find((stage) => stage.name === 'edge')
  assert.deepEqual(edge.waitServices, ['cell-router'])
  assert.deepEqual(edge.oneShotServices, [])
  // Installs without the router keep the three-stage plan.
  assert.deepEqual(
    rolloutStagePlan(['postgres', 'plane', 'of-host', 'console'], model).map((stage) => stage.name),
    ['control', 'runtime', 'console']
  )
})
