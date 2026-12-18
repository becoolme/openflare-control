#!/usr/bin/env node
// Post-publish smoke verification for the direct-compose quickstart contract.
//
// The release workflow publishes images before release assets. This script
// verifies the public result in the same order a quickstart user depends on
// it: download the signed digest evidence and compose bundle, verify the
// sigstore bundle with cosign, check the commit and archive-hash bindings,
// only then extract the archive, prove that its stamped compose files exactly
// match a fresh stamping of the tagged checkout, and finally prove that the
// compose file's release tag resolves to the signed digest on every
// first-party image in GHCR.
//
//   node scripts/release/smoke-published-release.mjs \
//     --tag vX.Y.Z --commit <40 hex> --checkout . --cosign /tmp/cosign

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ghcrRepository } from '../../apps/updater/lib/registry.mjs'
import { resolveManifestDigest } from '../templates/check-manifests.mjs'
import {
  RELEASE_ASSET_DOWNLOAD_TIMEOUT_MS,
  RELEASE_ASSET_MAX_BYTES,
  downloadAsset,
} from './lib/installer-release.mjs'
import {
  RELEASE_TRAIN_IMAGE_NAMES,
  parseReleaseImageDigests,
  stampComposeTree,
} from './stamp-compose-digests.mjs'

const CERTIFICATE_IDENTITY =
  'https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main'
const CERTIFICATE_OIDC_ISSUER = 'https://token.actions.githubusercontent.com'
const RELEASE_TAG_PATTERN =
  /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-rc\.(?:0|[1-9]\d*))?$/
// Cosign verification reaches sigstore over the network. Bound that external
// process so a stalled verifier cannot wedge the release job for hours.
const VERIFICATION_PROCESS_TIMEOUT_MS = 120_000

function fail(message) {
  throw new Error(`release smoke: ${message}`)
}

function assertInputs({ tag, expectedCommit, checkout }) {
  if (!RELEASE_TAG_PATTERN.test(tag ?? '')) fail(`malformed release tag: ${tag ?? '<missing>'}`)
  if (!/^[0-9a-f]{40}$/.test(expectedCommit ?? '')) {
    fail(`malformed release commit: ${expectedCommit ?? '<missing>'}`)
  }
  if (typeof checkout !== 'string' || checkout.length === 0) fail('--checkout is required')
}

function runChecked(execFileImpl, file, args, what) {
  try {
    return execFileImpl(file, args, {
      encoding: 'utf8',
      timeout: VERIFICATION_PROCESS_TIMEOUT_MS,
    })
  } catch (error) {
    const stderr = error?.stderr ? `\n${error.stderr}` : ''
    fail(`${what} failed: ${error instanceof Error ? error.message : String(error)}${stderr}`)
  }
}

function collectRelativeFiles(directory, root = directory) {
  const files = []
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectRelativeFiles(path, root))
    } else if (entry.isFile()) {
      files.push(relative(root, path))
    } else {
      fail(`compose archive contains a non-regular file: ${relative(root, path)}`)
    }
  }
  return files
}

function exactlyOneBinding(text, name) {
  const lines = text.split(/\r?\n/).filter((line) => line.startsWith(`# ${name}: `))
  if (lines.length !== 1) {
    fail(`image-digests.txt carries ${lines.length} # ${name} bindings — exactly one is required`)
  }
  return lines[0].slice(`# ${name}: `.length)
}

async function downloadQuickstartAssets({ owner, repo, tag, fetchImpl }) {
  const download = (asset) =>
    downloadAsset({
      owner,
      repo,
      tag,
      asset,
      fetchImpl,
      timeoutMs: RELEASE_ASSET_DOWNLOAD_TIMEOUT_MS,
      maxBytes: RELEASE_ASSET_MAX_BYTES,
    })
  const [digests, sigstore, compose] = await Promise.all([
    download('image-digests.txt'),
    download('image-digests.txt.sigstore.json'),
    download('openflare-compose.tar.gz'),
  ])
  const missing = Object.entries({
    'image-digests.txt': digests,
    'image-digests.txt.sigstore.json': sigstore,
    'openflare-compose.tar.gz': compose,
  })
    .filter(([, result]) => result.missing)
    .map(([asset]) => asset)
  if (missing.length) {
    fail(`published release ${tag} is missing quickstart asset(s): ${missing.join(', ')}`)
  }
  if (compose.bytes.length === 0) fail('openflare-compose.tar.gz is empty')
  return { digests, sigstore, compose }
}

function verifyDigestEvidence({ text, tag, expectedCommit, composeBytes }) {
  let parsed
  try {
    parsed = parseReleaseImageDigests(text)
  } catch (error) {
    fail(`image-digests.txt is invalid: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (parsed.tag !== tag) {
    fail(`image-digests.txt is for ${parsed.tag}, not requested release ${tag}`)
  }

  const commit = exactlyOneBinding(text, 'commit')
  if (commit !== expectedCommit) {
    fail(
      `image-digests.txt commit binding is ${commit}, not the authorized commit ${expectedCommit}`
    )
  }

  const composeSha256 = exactlyOneBinding(text, 'compose-sha256')
  if (!/^[0-9a-f]{64}$/.test(composeSha256)) {
    fail(`image-digests.txt compose bundle hash is malformed: ${composeSha256}`)
  }
  const actual = createHash('sha256').update(composeBytes).digest('hex')
  if (actual !== composeSha256) {
    fail(
      `openflare-compose.tar.gz sha256 mismatch — image-digests.txt pins ${composeSha256.slice(0, 12)}… but the asset hashes to ${actual.slice(0, 12)}…`
    )
  }
  return parsed
}

function compareComposeTrees({ actualRoot, expectedRoot }) {
  const actualFiles = collectRelativeFiles(actualRoot)
  const expectedFiles = collectRelativeFiles(expectedRoot)
  const onlyActual = actualFiles.filter((file) => !expectedFiles.includes(file))
  const onlyExpected = expectedFiles.filter((file) => !actualFiles.includes(file))
  if (onlyActual.length || onlyExpected.length) {
    fail(
      [
        'compose archive file inventory does not match a fresh stamping of the release checkout',
        onlyActual.length ? `only in archive: ${onlyActual.join(', ')}` : null,
        onlyExpected.length ? `missing from archive: ${onlyExpected.join(', ')}` : null,
      ]
        .filter(Boolean)
        .join('; ')
    )
  }
  const different = expectedFiles.filter(
    (file) => !readFileSync(join(actualRoot, file)).equals(readFileSync(join(expectedRoot, file)))
  )
  if (different.length) {
    fail(`compose archive content differs from a fresh stamping in: ${different.join(', ')}`)
  }
  return expectedFiles.length
}

async function verifyGhcrReleaseTags({ tag, registry, fetchImpl, resolveDigestImpl, digests }) {
  const missing = []
  const mismatched = []
  const errors = []
  for (const image of RELEASE_TRAIN_IMAGE_NAMES) {
    const repository = ghcrRepository(registry, image)
    const reference = `ghcr.io/${repository}:${tag}`
    try {
      const resolved = await resolveDigestImpl(reference, { fetchImpl })
      if (resolved !== digests.get(image)) {
        mismatched.push(
          `${image} resolves to ${resolved ?? '<none>'}, not signed digest ${digests.get(image)}`
        )
      }
    } catch (error) {
      if (error?.status === 404) missing.push(image)
      else errors.push(`${image}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (errors.length) {
    fail(`unable to verify the compose image tag anonymously in GHCR — ${errors.join('; ')}`)
  }
  if (missing.length) {
    fail(`GHCR is missing ${tag} on release image(s) used by compose: ${missing.join(', ')}`)
  }
  if (mismatched.length) {
    fail(`GHCR ${tag} does not resolve to the signed release digest(s): ${mismatched.join('; ')}`)
  }
}

export async function smokePublishedRelease({
  tag,
  expectedCommit,
  checkout,
  owner = 'becoolme',
  repo = 'openflare-control',
  registry = 'ghcr.io/becoolme',
  cosign = 'cosign',
  fetchImpl = fetch,
  execFileImpl = execFileSync,
  resolveDigestImpl = resolveManifestDigest,
  tempRoot = tmpdir(),
}) {
  assertInputs({ tag, expectedCommit, checkout })
  const workdir = mkdtempSync(join(tempRoot, 'openflare-release-smoke-'))
  try {
    const assets = await downloadQuickstartAssets({ owner, repo, tag, fetchImpl })
    const digestsPath = join(workdir, 'image-digests.txt')
    const sigstorePath = join(workdir, 'image-digests.txt.sigstore.json')
    const composePath = join(workdir, 'openflare-compose.tar.gz')
    writeFileSync(digestsPath, assets.digests.bytes)
    writeFileSync(sigstorePath, assets.sigstore.bytes)
    writeFileSync(composePath, assets.compose.bytes)

    // Authentication comes first. The archive is not extracted until cosign
    // accepts the exact digest-record bytes under the pinned release-workflow
    // identity and the signed record pins the archive hash.
    runChecked(
      execFileImpl,
      cosign,
      [
        'verify-blob',
        '--bundle',
        sigstorePath,
        '--certificate-identity',
        CERTIFICATE_IDENTITY,
        '--certificate-oidc-issuer',
        CERTIFICATE_OIDC_ISSUER,
        digestsPath,
      ],
      'cosign verification of image-digests.txt'
    )
    const evidence = verifyDigestEvidence({
      text: assets.digests.text,
      tag,
      expectedCommit,
      composeBytes: assets.compose.bytes,
    })

    const actualRoot = join(workdir, 'compose')
    const expectedRoot = join(workdir, 'expected-compose')
    mkdirSync(actualRoot)
    mkdirSync(expectedRoot)
    runChecked(
      execFileImpl,
      'tar',
      ['-xzf', composePath, '-C', actualRoot],
      'extracting openflare-compose.tar.gz'
    )
    const stamping = stampComposeTree({
      checkout,
      digestsFile: digestsPath,
      outDir: expectedRoot,
    })
    const composeFileCount = compareComposeTrees({ actualRoot, expectedRoot })

    await verifyGhcrReleaseTags({
      tag,
      registry,
      fetchImpl,
      resolveDigestImpl,
      digests: evidence.entries,
    })
    return {
      tag,
      commit: expectedCommit,
      imageCount: evidence.entries.size,
      composeFileCount,
      referenceCount: stamping.referenceCount,
    }
  } finally {
    rmSync(workdir, { recursive: true, force: true })
  }
}

function parseArgs(argv) {
  const args = { tag: '', expectedCommit: '', checkout: '.' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (
      arg === '--tag' ||
      arg === '--commit' ||
      arg === '--checkout' ||
      arg === '--cosign' ||
      arg === '--owner' ||
      arg === '--repo' ||
      arg === '--registry'
    ) {
      if (index + 1 >= argv.length) throw new Error(`${arg} requires a value`)
      const value = argv[index + 1]
      if (arg === '--tag') args.tag = value
      if (arg === '--commit') args.expectedCommit = value
      if (arg === '--checkout') args.checkout = value
      if (arg === '--cosign') args.cosign = value
      if (arg === '--owner') args.owner = value
      if (arg === '--repo') args.repo = value
      if (arg === '--registry') args.registry = value
      index += 1
      continue
    }
    throw new Error(`unknown argument: ${arg}`)
  }
  if (!args.tag) throw new Error('--tag is required')
  if (!args.expectedCommit) throw new Error('--commit is required')
  return args
}

const invokedAsScript =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedAsScript) {
  try {
    const result = await smokePublishedRelease(parseArgs(process.argv.slice(2)))
    console.log(
      `release smoke: ok — ${result.tag} quickstart assets authenticated, ${result.composeFileCount} compose file(s) match the tagged checkout (${result.referenceCount} stamped image references), and ${result.imageCount} image tags resolve anonymously to their signed digests in GHCR`
    )
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
