// Supply-chain regression coverage for third-party compose image pins. The
// updater deliberately does not pull unrelated infrastructure images, so the
// shipped compose model itself is the enforcement boundary: every default
// third-party reference must carry an immutable sha256 digest.
//
//   node --test scripts/test/image-pinning.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const composeExtensionTags = [
  { tag: '!reset', collection: 'seq', resolve: (value) => value },
  { tag: '!override', collection: 'map', resolve: (value) => value },
]

const releaseBaseImagePins = {
  rust_image:
    'rust:1.99.0-bookworm@sha256:114c7a4425406451c2866b6aafe69fe29b1b298832db1277d411ac73c82d04d6',
  debian_image:
    'debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e',
  docker_image:
    'docker:27.5.1-cli@sha256:851f91d241214e7c6db86513b270d58776379aacc5eb9c4a87e5b47115e3065c',
  buildkit_image:
    'moby/buildkit:v0.35.1-rootless@sha256:7d02292556e66feea6d2d89b7ec143503b57e4f59a4efc6b7ece8547e4d3e5be',
}

// Build-only images are not compose services but are still part of the
// supply-chain boundary: the build-runner publishes both clients and the
// rootless daemon from these exact references.
const buildRunnerPins = {
  DOCKER_IMAGE: releaseBaseImagePins.docker_image,
  BUILDKIT_IMAGE: releaseBaseImagePins.buildkit_image,
}

// The BuildKit frontend is not a base image, but it interprets every release
// Dockerfile with builder privileges. Keep the exact external frontend in
// one inventory entry and require every shipped control-plane Dockerfile to
// use it as its first parser directive.
const dockerfileFrontendPin = {
  reference: 'docker/dockerfile:1.29.0',
  digest: 'sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183',
}
const dockerfileFrontendReference = `${dockerfileFrontendPin.reference}@${dockerfileFrontendPin.digest}`
const shippedDockerfiles = [
  'apps/plane/Dockerfile',
  'apps/console/Dockerfile',
  'apps/updater/Dockerfile',
  'apps/git-runner/Dockerfile.builder',
  'apps/git-runner/Dockerfile',
  'apps/cell-router/Dockerfile',
  'apps/backup-runner/Dockerfile',
  'apps/build-runner/Dockerfile',
]

const pins = {
  'postgres:16': 'sha256:ce81150802644ddfac1db4da9e63be6f2a3818aa6ee98a7a28838aeea65dc37a',
  'alpine/socat:1.8.0.3': 'sha256:beb4a68d9e4fe6b0f21ea774a0fde6c31f580dde6368939ed70100c5385b015e',
  'coredns/coredns:1.12.2':
    'sha256:af8c8d35a5d184b386c4a6d1a012c8b218d40d1376474c7d071bb6c07201f47d',
  'redis:7-alpine': 'sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe',
  'pgsty/silo:RELEASE.2026-11-12T00-00-00Z':
    'sha256:c20d112390b9a9ce8c11b8af95ad35bcaa62f4759663c09c936cd8d2b511f329',
  'traefik:v3.7.20': 'sha256:8301d6f60957a422f98918aacf2b01482abde3e74ead3719aabdb7c64045fe28',
  // First-party build registry upstream (builds profile): the auth shim is
  // the only path to it, and the compose reference must keep this exact pin.
  'distribution/distribution:3.0.0':
    'sha256:4ba3adf47f5c866e9a29288c758c5328ef03396cb8f5f6454463655fa8bc83e2',
  'ghcr.io/letsencrypt/pebble:2.10.3':
    'sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef',
  'ghcr.io/letsencrypt/pebble-challtestsrv:2.10.3':
    'sha256:0152c8cb506e2ecba2900ed47d23932e27e3e6575a7d2c8ef93c7719ee3dea4c',
  'postgres:16-alpine': 'sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d',
  'registry:2': 'sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373',
  'nginx:alpine': 'sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae',
  'node:26-alpine': 'sha256:df75aada7d777a1df91caffb68473c444bd6c9704280d878e6d66b4f638a58d3',
  // Container egress interceptor: not a compose service image, but a
  // shipped third-party default (installer args.sh) that must stay pinned
  // exactly like the compose inventory.
  'cloudflare/proxy-everything':
    'sha256:2ad982cde47939c10567677746361c7d5cccd029c75a4ab109860e2323bc7608',
}

const inventoryPins = {
  ...pins,
  [dockerfileFrontendPin.reference]: dockerfileFrontendPin.digest,
}

function imageBasename(reference) {
  const noDigest = reference.split('@')[0]
  const base = noDigest.slice(noDigest.lastIndexOf('/') + 1)
  const colon = base.indexOf(':')
  return colon === -1 ? base : base.slice(0, colon)
}

function outerInterpolationDefault(reference) {
  if (!reference.startsWith('${')) return null
  let depth = 0
  let separator = -1
  let close = -1
  for (let index = 0; index < reference.length; index += 1) {
    if (reference[index] === '$' && reference[index + 1] === '{') {
      depth += 1
      index += 1
      continue
    }
    if (reference[index] === '}') {
      depth -= 1
      if (depth === 0) {
        close = index
        break
      }
      continue
    }
    if (depth === 1 && reference[index] === ':' && reference[index + 1] === '-') {
      separator = index
    }
  }
  if (close !== reference.length - 1 || separator === -1) return null
  return reference.slice(separator + 2, close)
}

function defaultInterpolated(reference) {
  // Third-party indirection in the shipped files is a simple ${VAR:-default}
  // expression. Resolve nested defaults too: first-party image expressions use
  // nested registry/tag variables, and skipping them must be a positive
  // first-party classification rather than an unexamined interpolation hole.
  let current = reference
  for (let depth = 0; depth < 10; depth += 1) {
    const next = outerInterpolationDefault(current)
    if (next === null) return current
    current = next
  }
  return current
}

function isComposeFile(name) {
  return /^(?:docker-)?compose(?:[.-][^/]+)?\.ya?ml$/.test(name)
}

function collectComposeFiles(directory) {
  const files = []
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    if (['.git', 'node_modules', 'coverage', 'dist'].includes(entry.name)) continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      // A nested repository checkout (CI materializes the Runtime at
      // ./openflare for the contract matrix) ships its own compose files and
      // pins them in its own tests; they are not part of this repository.
      if (existsSync(join(path, '.git'))) continue
      files.push(...collectComposeFiles(path))
    } else if (entry.isFile() && isComposeFile(entry.name)) {
      files.push(path)
    }
  }
  return files
}

test('every compose third-party image default is digest-pinned', () => {
  const files = collectComposeFiles(root)
  assert.ok(
    files.some((file) => relative(root, file) === 'docker-compose.all-in-one.yml'),
    'compose file discovery must include the shipped all-in-one compose file'
  )
  assert.ok(
    files.some((file) => relative(root, file) === 'docker-compose.all-in-one.dev.yml'),
    'compose file discovery must include the dev overlay'
  )

  const seen = []
  for (const file of files) {
    const displayPath = relative(root, file)
    const doc = parseYaml(readFileSync(file, 'utf8'), { customTags: composeExtensionTags })
    for (const [service, definition] of Object.entries(doc?.services ?? {})) {
      const raw = definition?.image
      if (typeof raw !== 'string') continue
      const image = defaultInterpolated(raw)
      const base = imageBasename(image)
      if (base.startsWith('openflare-')) continue
      assert.ok(
        !image.includes('${'),
        `${displayPath}:${service} third-party image has an unproven interpolation: ${image}`
      )
      assert.match(
        image,
        /@sha256:[0-9a-f]{64}$/,
        `${displayPath}:${service} third-party image is mutable: ${image}`
      )
      seen.push(image)
    }
  }
  for (const [reference, digest] of Object.entries(pins)) {
    if (
      [
        'registry:2',
        'nginx:alpine',
        'node:26-alpine',
        'postgres:16-alpine',
        'cloudflare/proxy-everything',
      ].includes(reference)
    )
      continue
    assert.ok(
      seen.some((image) => image === `${reference}@${digest}`),
      `shipped compose inventory lost the exact pin ${reference}@${digest}`
    )
  }
})

const releaseBaseImageEnv = {
  rust_image: 'IN_RUST',
  debian_image: 'IN_DEBIAN',
  docker_image: 'IN_DOCKER',
  buildkit_image: 'IN_BUILDKIT',
}

function loadReleaseImagesWorkflow() {
  return parseYaml(readFileSync(join(root, '.github', 'workflows', 'release-images.yml'), 'utf8'))
}

function runReleaseCoordinateResolution(envOverrides = {}) {
  const workflow = loadReleaseImagesWorkflow()
  const step = workflow.jobs.prepare.steps.find((candidate) => candidate.id === 'coords')
  assert.ok(step, 'prepare must resolve release coordinates in a step with id coords')
  const dir = mkdtempSync(join(tmpdir(), 'release-coordinates-'))
  try {
    const scriptPath = join(dir, 'resolve-coordinates.sh')
    writeFileSync(scriptPath, step.run)
    const outputPath = join(dir, 'github-output')
    const result = spawnSync('bash', [scriptPath], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_OUTPUT: outputPath,
        IN_REGISTRY: 'ghcr.io/becoolme',
        IN_TAG: 'v1.2.3',
        IN_RUST: releaseBaseImagePins.rust_image,
        IN_DEBIAN: releaseBaseImagePins.debian_image,
        IN_DOCKER: releaseBaseImagePins.docker_image,
        IN_BUILDKIT: releaseBaseImagePins.buildkit_image,
        IN_PLATFORMS: 'linux/amd64,linux/arm64',
        IN_LEGACY_PLATFORM: '',
        ...envOverrides,
      },
    })
    let githubOutput = ''
    try {
      githubOutput = readFileSync(outputPath, 'utf8')
    } catch {
      githubOutput = ''
    }
    return { ...result, githubOutput }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('release base-image defaults and prepare-job validation stay aligned', () => {
  const workflow = loadReleaseImagesWorkflow()
  const inputs = workflow.on.workflow_dispatch.inputs
  for (const [input, pin] of Object.entries(releaseBaseImagePins)) {
    assert.equal(inputs[input]?.default, pin, `${input} dispatch default drifted`)
    assert.match(pin, /^[^@\s]+@sha256:[0-9a-f]{64}$/, `${input} default must be digest-pinned`)
  }

  for (const file of ['apps/git-runner/Dockerfile', 'apps/git-runner/Dockerfile.builder']) {
    const dockerfile = readFileSync(join(root, file), 'utf8')
    const declared = dockerfile.match(/^ARG RUST_IMAGE=(\S+)$/m)?.[1]
    assert.equal(declared, releaseBaseImagePins.rust_image, `${file} RUST_IMAGE pin drifted`)
  }

  const coords = workflow.jobs.prepare.steps.find((step) => step.id === 'coords')?.run ?? ''
  assert.ok(coords, 'prepare coordinate-resolution script missing')
  for (const [input, pin] of Object.entries(releaseBaseImagePins)) {
    assert.ok(coords.includes(pin), `prepare must carry the canonical ${input} pin`)
    assert.ok(
      coords.includes(`validate_canonical_base_image ${input} `),
      `prepare must validate dispatcher-supplied ${input}`
    )
  }
  const validationIndex = coords.indexOf('if [ "$registry" = "$canonical_registry" ]; then')
  const outputIndex = coords.indexOf('>> "$GITHUB_OUTPUT"')
  assert.notEqual(validationIndex, -1, 'canonical base-image validation missing')
  assert.notEqual(outputIndex, -1, 'coordinate output write missing')
  assert.ok(
    validationIndex < outputIndex,
    'canonical base-image validation must run before prepare emits build coordinates'
  )
})

test('prepare accepts canonical default base images for the canonical registry', () => {
  const result = runReleaseCoordinateResolution()
  assert.equal(result.status, 0, `canonical defaults must pass:\n${result.stdout}${result.stderr}`)
  for (const [input, pin] of Object.entries(releaseBaseImagePins)) {
    assert.match(
      result.githubOutput,
      new RegExp(`^${input}=${pin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'),
      `prepare must output the canonical ${input} pin`
    )
  }

  const blankInputs = runReleaseCoordinateResolution({
    IN_RUST: '',
    IN_DEBIAN: '',
    IN_DOCKER: '',
    IN_BUILDKIT: '',
  })
  assert.equal(
    blankInputs.status,
    0,
    `empty optional inputs must keep their defaults:\n${blankInputs.stdout}${blankInputs.stderr}`
  )
  assert.match(
    blankInputs.githubOutput,
    new RegExp(
      `^rust_image=${releaseBaseImagePins.rust_image.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
      'm'
    )
  )
})

test('prepare rejects non-canonical digests and mutable tags for the canonical registry', () => {
  for (const [input, pin] of Object.entries(releaseBaseImagePins)) {
    const envName = releaseBaseImageEnv[input]
    const differentDigest = pin.replace(/sha256:[0-9a-f]{64}$/, `sha256:${'0'.repeat(64)}`)
    const digestResult = runReleaseCoordinateResolution({ [envName]: differentDigest })
    assert.notEqual(
      digestResult.status,
      0,
      `${input} with a different digest must fail:\n${digestResult.stdout}${digestResult.stderr}`
    )
    assert.match(
      `${digestResult.stdout}${digestResult.stderr}`,
      new RegExp(`canonical releases require ${input}`),
      `${input} digest refusal must name the input`
    )
    assert.equal(
      digestResult.githubOutput,
      '',
      `${input} digest refusal must happen before coordinates are emitted`
    )

    const mutableResult = runReleaseCoordinateResolution({ [envName]: pin.split('@')[0] })
    assert.notEqual(
      mutableResult.status,
      0,
      `${input} with a mutable tag must fail:\n${mutableResult.stdout}${mutableResult.stderr}`
    )
    assert.equal(
      mutableResult.githubOutput,
      '',
      `${input} mutable-tag refusal must happen before coordinates are emitted`
    )
  }
})

test('prepare keeps base-image overrides available for custom registries', () => {
  const mutable = {
    IN_RUST: 'rust:1.99.0-bookworm',
    IN_DEBIAN: 'debian:bookworm-slim',
    IN_DOCKER: 'docker:27.5.1-cli',
    IN_BUILDKIT: 'moby/buildkit:v0.35.1-rootless',
  }
  const result = runReleaseCoordinateResolution({
    IN_REGISTRY: 'ghcr.io/example/openflare-fork',
    ...mutable,
  })
  assert.equal(
    result.status,
    0,
    `custom-registry overrides must keep working:\n${result.stdout}${result.stderr}`
  )
  assert.match(result.githubOutput, /^registry=ghcr\.io\/example\/openflare-fork$/m)
  assert.match(result.githubOutput, /^docker_image=docker:27\.5\.1-cli$/m)
})

test('build-runner client and daemon images are digest-pinned and release-pinned', () => {
  const dockerfile = readFileSync(join(root, 'apps', 'build-runner', 'Dockerfile'), 'utf8')
  for (const [name, reference] of Object.entries(buildRunnerPins)) {
    const declared = dockerfile.match(new RegExp(`^ARG ${name}=(\\S+)$`, 'm'))?.[1]
    assert.equal(declared, reference, `build-runner Dockerfile ${name} pin drifted`)
    assert.match(declared, /@sha256:[0-9a-f]{64}$/, `${name} must carry a full sha256 digest`)
  }

  const workflow = parseYaml(
    readFileSync(join(root, '.github', 'workflows', 'release-images.yml'), 'utf8')
  )
  const inputs = workflow.on.workflow_dispatch.inputs
  assert.equal(inputs.docker_image.default, buildRunnerPins.DOCKER_IMAGE)
  assert.equal(inputs.buildkit_image.default, buildRunnerPins.BUILDKIT_IMAGE)

  const prepare = workflow.jobs.prepare.steps.map((step) => step.run ?? '').join('\n')
  assert.ok(
    prepare.includes(buildRunnerPins.DOCKER_IMAGE),
    'prepare must default the build-runner docker client pin'
  )
  assert.ok(
    prepare.includes(buildRunnerPins.BUILDKIT_IMAGE),
    'prepare must default the build-runner BuildKit daemon pin'
  )

  const images = workflow.jobs.images
  assert.ok(
    (images.strategy?.matrix?.include ?? []).some((leg) => leg.leg === 'build-runner'),
    'release matrix lost the build-runner leg'
  )
  assert.equal(images.env.OF_DOCKER_IMAGE, '${{ needs.prepare.outputs.docker_image }}')
  assert.equal(images.env.OF_BUILDKIT_IMAGE, '${{ needs.prepare.outputs.buildkit_image }}')
  const build = images.steps.map((step) => step.run ?? '').join('\n')
  assert.ok(
    build.includes('--build-arg "DOCKER_IMAGE=${OF_DOCKER_IMAGE}"'),
    'build-runner leg must build from the prepared docker client pin'
  )
  assert.ok(
    build.includes('--build-arg "BUILDKIT_IMAGE=${OF_BUILDKIT_IMAGE}"'),
    'build-runner leg must build from the prepared BuildKit daemon pin'
  )

  const digests = workflow.jobs.digests.steps.map((step) => step.run ?? '').join('\n')
  assert.ok(
    digests.includes('digest-parts/build-runner.txt'),
    'build-runner digest is not recorded'
  )
  assert.match(digests, /expected 13 recorded image digests/)
})

test('drill and e2e helper images are digest-pinned too', () => {
  const drill = readFileSync(join(root, 'scripts', 'updater-drill.sh'), 'utf8')
  const planeYaml = readFileSync(join(root, 'deploy', 'k8s', 'e2e', 'plane.yaml'), 'utf8')
  for (const [reference, digest] of Object.entries(pins)) {
    if (reference.startsWith('ghcr.io/letsencrypt/')) {
      assert.ok(
        readFileSync(join(root, 'docker-compose.all-in-one.tls-e2e.yml'), 'utf8').includes(
          `${reference}@${digest}`
        ),
        `TLS e2e pin changed without inventory update: ${reference}`
      )
    }
  }
  assert.ok(drill.includes(`postgres:16-alpine@${pins['postgres:16-alpine']}`))
  assert.ok(drill.includes(`registry:2@${pins['registry:2']}`))
  assert.ok(drill.includes(`nginx:alpine@${pins['nginx:alpine']}`))
  assert.ok(drill.includes(`node:26-alpine@${pins['node:26-alpine']}`))
  assert.ok(planeYaml.includes(`postgres:16@${pins['postgres:16']}`))
})

test('the container egress interceptor default is digest-pinned everywhere it ships', () => {
  const reference = `cloudflare/proxy-everything@${pins['cloudflare/proxy-everything']}`
  const installerArgs = readFileSync(join(root, 'scripts', 'install', 'lib', 'args.sh'), 'utf8')
  assert.ok(
    installerArgs.includes(reference),
    `installer interceptor default drifted from the pin inventory: ${reference}`
  )
  const ci = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8')
  assert.ok(
    ci.includes(reference),
    `CI interceptor pull drifted from the pin inventory: ${reference}`
  )
  const overlay = readFileSync(join(root, 'docker-compose.all-in-one.containers.yml'), 'utf8')
  assert.ok(
    overlay.includes(reference),
    `Containers overlay header no longer records the exact interceptor coordinate: ${reference}`
  )
  const containersGuide = readFileSync(
    join(root, 'docs-site', 'src', 'content', 'docs', 'guides', 'containers.md'),
    'utf8'
  )
  assert.ok(
    containersGuide.includes(reference),
    `Containers guide no longer records the exact interceptor coordinate: ${reference}`
  )
})

test('every pinned digest is listed in the image-pinning inventory document', () => {
  const doc = readFileSync(join(root, 'docs', 'image-pinning.md'), 'utf8')
  for (const [reference, digest] of Object.entries(inventoryPins)) {
    assert.ok(
      doc.includes(`${reference}@${digest}`) || doc.includes(digest),
      `docs/image-pinning.md inventory is missing the pin ${reference}@${digest}`
    )
  }
})

function collectDockerfiles(directory) {
  const files = []
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    if (['.git', 'node_modules', 'coverage', 'dist'].includes(entry.name)) continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...collectDockerfiles(path))
    else if (entry.isFile() && entry.name.startsWith('Dockerfile')) files.push(path)
  }
  return files
}

test('shipped Dockerfile inventory matches the release image matrix', () => {
  const workflow = parseYaml(
    readFileSync(join(root, '.github', 'workflows', 'release-images.yml'), 'utf8')
  )
  const matrixDockerfiles = new Set()
  for (const leg of workflow.jobs?.images?.strategy?.matrix?.include ?? []) {
    if (leg.leg === 'cells') continue
    matrixDockerfiles.add(
      leg.leg === 'git-builder'
        ? 'apps/git-runner/Dockerfile.builder'
        : `apps/${leg.leg}/Dockerfile`
    )
  }
  assert.deepEqual(
    [...matrixDockerfiles].sort(),
    [...shippedDockerfiles].sort(),
    'every non-cell release image leg must have exactly one Dockerfile in the frontend pin inventory'
  )
})

test('every shipped Dockerfile uses the digest-pinned syntax frontend', () => {
  for (const file of shippedDockerfiles) {
    const lines = readFileSync(join(root, file), 'utf8').split('\n')
    assert.equal(
      lines[0],
      `# syntax=${dockerfileFrontendReference}`,
      `${file} must start with the exact digest-pinned BuildKit frontend directive`
    )
    assert.equal(
      lines.filter((line) => line.startsWith('# syntax=')).length,
      1,
      `${file} must declare exactly one syntax frontend directive`
    )
  }
})

test('release builds force the digest-pinned syntax frontend', () => {
  const workflow = readFileSync(join(root, '.github', 'workflows', 'release-images.yml'), 'utf8')
  const workflowSyntaxAssignments = workflow.match(/BUILDKIT_SYNTAX\s*=/g) ?? []
  assert.equal(
    workflowSyntaxAssignments.length,
    1,
    'control-plane release image builds must not carry a second BUILDKIT_SYNTAX override'
  )
  const workflowSyntaxArgs = [...workflow.matchAll(/--build-arg "BUILDKIT_SYNTAX=([^"\n]+)"/g)].map(
    (match) => match[1]
  )
  assert.deepEqual(
    workflowSyntaxArgs,
    [dockerfileFrontendReference],
    'control-plane release image builds must force exactly one digest-pinned Dockerfile frontend'
  )

  const bake = readFileSync(join(root, 'scripts', 'of-build-images.sh'), 'utf8')
  assert.ok(
    bake.includes(`DOCKERFILE_FRONTEND='${dockerfileFrontendReference}'`),
    'cell image bake must use the same digest-pinned Dockerfile frontend'
  )
  const bakeSyntaxAssignments = bake.match(/BUILDKIT_SYNTAX\s*:/g) ?? []
  assert.equal(
    bakeSyntaxAssignments.length,
    1,
    'cell image bake targets must pass the pinned frontend as exactly one BUILDKIT_SYNTAX build arg'
  )
  assert.match(
    bake,
    /BUILDKIT_SYNTAX:\s*dockerfileFrontend/,
    'cell image bake targets must pass the pinned frontend as BUILDKIT_SYNTAX'
  )
})

test('every Dockerfile base image resolves to a digest-pinned reference', () => {
  const files = collectDockerfiles(join(root, 'apps'))
  assert.ok(files.length >= 8, 'Dockerfile discovery must include the shipped app images')
  for (const file of files) {
    const displayPath = relative(root, file)
    const lines = readFileSync(file, 'utf8').split('\n')
    const argDefaults = new Map()
    const stages = new Set()
    for (const line of lines) {
      const arg = /^ARG\s+([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$/.exec(line.trim())
      if (arg) {
        if (arg[2] !== undefined) argDefaults.set(arg[1], arg[2].trim())
        continue
      }
      const from = /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+(?:AS|as)\s+(\S+))?/.exec(line.trim())
      if (!from) continue
      let [, reference, alias] = from
      if (/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.test(reference)) {
        const name = reference.slice(2, -1)
        assert.ok(
          argDefaults.has(name),
          `${displayPath}: FROM \${${name}} has no pinned ARG default in the same file`
        )
        reference = argDefaults.get(name)
      }
      assert.ok(
        !reference.includes('$'),
        `${displayPath}: FROM reference has an unproven interpolation: ${reference}`
      )
      if (alias) stages.add(alias.toLowerCase())
      if (reference === 'scratch' || stages.has(reference.toLowerCase())) continue
      assert.match(
        reference,
        /@sha256:[0-9a-f]{64}$/,
        `${displayPath}: base image is not digest-pinned: ${reference}`
      )
    }
  }
})

test('GitHub workflow service images are digest-pinned', () => {
  const workflowDir = join(root, '.github', 'workflows')
  const files = readdirSync(workflowDir).filter((name) => /\.ya?ml$/.test(name))
  assert.ok(files.length > 0, 'workflow discovery must find the workflow files')
  for (const name of files) {
    const text = readFileSync(join(workflowDir, name), 'utf8')
    for (const line of text.split('\n')) {
      const image = /^\s+image:\s*(\S+)\s*$/.exec(line)
      if (!image) continue
      assert.match(
        image[1],
        /@sha256:[0-9a-f]{64}$/,
        `.github/workflows/${name}: service image is mutable: ${image[1]}`
      )
    }
  }
})

test('generated app Dockerfile base images are digest-pinned and documented', () => {
  const source = readFileSync(join(root, 'packages', 'app-build', 'src', 'baseImages.ts'), 'utf8')
  const entries = new Map(
    [...source.matchAll(/'([^']+)':\s*\n?\s*'(sha256:[0-9a-f]{64})'/g)].map((match) => [
      match[1],
      match[2],
    ])
  )
  assert.ok(entries.size >= 20, 'generated base image digest map must be discovered')
  for (const version of ['16', '18', '20', '22', '24', '26'])
    assert.ok(entries.has(`node:${version}-bookworm-slim`), `missing node ${version} pin`)
  for (const version of ['3.9', '3.10', '3.11', '3.12', '3.13', '3.14'])
    assert.ok(entries.has(`python:${version}-slim`), `missing python ${version} pin`)
  for (const version of ['1.19', '1.20', '1.21', '1.22', '1.23', '1.24', '1.25'])
    assert.ok(entries.has(`golang:${version}-bookworm`), `missing go ${version} pin`)
  assert.ok(entries.has('nginxinc/nginx-unprivileged:1.27-alpine'))
  assert.ok(entries.has('debian:bookworm-slim'))
  const doc = readFileSync(join(root, 'docs', 'image-pinning.md'), 'utf8')
  const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  for (const [image, digest] of entries) {
    assert.match(digest, /^sha256:[0-9a-f]{64}$/)
    assert.match(
      doc,
      new RegExp(
        '`' + escapeRegExp(image) + '`\\s*\\|\\s*`' + escapeRegExp(digest) + '(?=`\\s*\\|)'
      ),
      `generated app base image pin is not documented in its inventory row: ${image}`
    )
  }
})
