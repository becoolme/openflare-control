import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JobStore } from '../lib/jobs.mjs'
import { execText as realExecText } from '../lib/proc.mjs'
import { performRollback, performUpdate } from '../lib/update.mjs'
import { RELEASE_TRAIN_IMAGE_NAMES } from '../lib/releaseImageDigests.mjs'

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

export function healthyRows({ failed = [], extraRows = [] } = {}) {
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

export function containerRow(service, { state = 'running', exitCode = 0 } = {}) {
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

export function requirementsText({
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

export function deploymentEnv(configRoot, envFile, { pinTag = 'v0.7.4', ofctlPath = null } = {}) {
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

export async function makeDeployment({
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

export function fixtureDockerSocketStat({ gid = FIXTURE_DOCKER_SOCKET_GID, socket = true } = {}) {
  return async () => ({ gid, isSocket: () => socket })
}

function imageRepositoryForTest(reference) {
  let name = reference.split('@')[0]
  const slash = name.lastIndexOf('/')
  const colon = name.lastIndexOf(':')
  if (colon > slash) name = name.slice(0, colon)
  return name
}

export function fixtureImage(service, tag) {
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
    'worker-tcp-ingress': 'container-agent',
    'future-daemon': 'container-agent',
  }
  return `localhost:5555/openflare-${roles[service] ?? 'plane'}:${tag}`
}

export function stampedFixtureImage(image) {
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

export function composeActionArgs(args) {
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

export function fixtureOfctlSha256(tag) {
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
export function sharedFixtureCosign() {
  sharedCosignPromise ??= (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openflare-fixture-cosign-'))
    return writeFixtureCosign(dir)
  })()
  return sharedCosignPromise
}

export function releaseDigestFixtureFetch(tag, options = {}) {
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

export async function releaseDigestFixtureFetchForUrl(url) {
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

export function makeExecMock(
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
    schemaCompareError = null,
    stampedComposeImages = false,
    // Optional observer invoked before every mocked command, e.g. to inspect
    // the env file exactly when compose is about to recreate services.
    observeExec = null,
    // Container-log fixtures keyed by service or raw container handle. The
    // default is empty output, matching a container that wrote nothing.
    dockerLogs = {},
    // Target-plane console password probe fixture. A function receives the
    // stdin password (never any argv) and returns the probe JSON object;
    // static probe results can be supplied directly.
    consolePasswordProbe = { status: 'ok' },
    // Container stability evidence for the plane health gate. A function can
    // change StartedAt/RestartCount across polls to model a crash loop.
    planeStabilityEvidence = '2025-01-01T00:00:00.000000000Z|0',
    // Local Docker image inventory for the release-image pruning path. Each
    // entry may be either an image reference string or an object with
    // repository/tag/id/size; ids and sizes get deterministic fixture values.
    localImages = [],
    // Image IDs referenced by existing containers (`docker ps -aq` +
    // `docker inspect`), so pruning must skip them without force-removal.
    containerImageIds = [],
  } = {}
) {
  const calls = []
  const images = new Map()
  const addLocalImage = (item) => {
    let repository
    let tag
    let id
    let size
    if (typeof item === 'string') {
      const colon = item.lastIndexOf(':')
      repository = colon === -1 ? item : item.slice(0, colon)
      tag = colon === -1 ? 'latest' : item.slice(colon + 1)
    } else {
      repository = item?.repository
      tag = item?.tag
      id = item?.id
      size = item?.size
    }
    if (!repository || !tag) throw new Error(`invalid local image fixture: ${JSON.stringify(item)}`)
    const reference = `${repository}:${tag}`
    images.set(reference, {
      repository,
      tag,
      id: id ?? `sha256:${createHash('sha256').update(reference).digest('hex')}`,
      size: Number.isSafeInteger(size) && size >= 0 ? size : 1024,
    })
  }
  for (const item of localImages) addLocalImage(item)
  const containers = containerImageIds.map((image, index) => ({
    id: `fixture-container-${index + 1}`,
    image,
  }))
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
    calls.push({
      cmd,
      args,
      env: options.env ?? {},
      timeoutMs: options.timeoutMs,
      input: options.input,
    })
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
    if (cmd === 'docker' && args[0] === 'ps' && args.includes('-aq')) {
      return {
        stdout: containers.length ? `${containers.map((entry) => entry.id).join('\n')}\n` : '',
        stderr: '',
      }
    }
    if (cmd === 'docker' && args[0] === 'image' && args[1] === 'ls') {
      const format = args[args.indexOf('--format') + 1]
      if (format === '{{.Repository}}|{{.Tag}}|{{.ID}}') {
        const lines = [...images.values()].map(
          (entry) => `${entry.repository}|${entry.tag}|${entry.id}`
        )
        return { stdout: lines.length ? `${lines.join('\n')}\n` : '', stderr: '' }
      }
      if (args.includes('-q') || format === '{{.ID}}') {
        const ids = [...new Set([...images.values()].map((entry) => entry.id))]
        return { stdout: ids.length ? `${ids.join('\n')}\n` : '', stderr: '' }
      }
      throw new Error(`unexpected docker image ls format: ${format}`)
    }
    if (cmd === 'docker' && args[0] === 'image' && args[1] === 'rm') {
      if (args.includes('-f') || args.includes('--force')) {
        throw new Error('fixture refuses forced image removal')
      }
      const reference = args[2]
      const entry = images.get(reference)
      if (!entry) throw new Error(`Error response from daemon: No such image: ${reference}`)
      if (containers.some((container) => container.image === entry.id)) {
        throw new Error(
          `Error response from daemon: conflict: unable to delete ${entry.id} (must be forced) - image is being used by stopped container`
        )
      }
      images.delete(reference)
      return { stdout: `Untagged: ${reference}\nDeleted: ${entry.id}\n`, stderr: '' }
    }
    if (cmd === 'docker' && args[0] === 'image' && args[1] === 'inspect') {
      const image = args[2]
      const format = args[args.indexOf('--format') + 1] ?? ''
      if (format === '{{.Id}}|{{.Size}}') {
        const entry = [...images.values()].find((candidate) => candidate.id === image)
        if (!entry) throw new Error(`Error response from daemon: No such image: ${image}`)
        return { stdout: `${entry.id}|${entry.size}\n`, stderr: '' }
      }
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
    if (cmd === 'docker' && args[0] === 'inspect' && args.includes('image={{.Image}}')) {
      const ids = args.slice(args.indexOf('image={{.Image}}') + 1)
      const lines = ids.map((id) => {
        const container = containers.find((entry) => entry.id === id)
        if (!container) throw new Error(`Error: No such object: ${id}`)
        return `image=${container.image}`
      })
      return { stdout: `${lines.join('\n')}\n`, stderr: '' }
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
    if (
      cmd === 'docker' &&
      args[0] === 'inspect' &&
      args.includes('{{.State.StartedAt}}|{{.RestartCount}}')
    ) {
      const handle = args.at(-1)
      const evidence =
        typeof planeStabilityEvidence === 'function'
          ? await planeStabilityEvidence(handle, calls)
          : planeStabilityEvidence
      return { stdout: `${evidence}\n`, stderr: '' }
    }
    if (cmd === 'docker' && args[0] === 'run') {
      if (args.includes('--input-type=module')) {
        const probe =
          typeof consolePasswordProbe === 'function'
            ? await consolePasswordProbe(options.input, args)
            : consolePasswordProbe
        if (probe instanceof Error) throw probe
        return { stdout: `${JSON.stringify(probe)}\n`, stderr: '' }
      }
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
        if (schemaCompareError) throw new Error(schemaCompareError)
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

export async function runUpdate(deployment, target = 'v0.8.0', mockOptions = {}) {
  const {
    updateChannel = 'stable',
    dockerSocketStatImpl = fixtureDockerSocketStat(),
    keepImages = false,
    ...execMockOptions
  } = mockOptions
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create(target, { keepImages })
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
    planeStabilityWindowMs: 10,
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
export async function runRollback(deployment, { mockOptions = {}, sourceOverrides = {} } = {}) {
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
    planeStabilityWindowMs: 10,
    sourceJob: await store.get(source.id),
  })
  return { job: await store.get(job.id), mock, state, source }
}
