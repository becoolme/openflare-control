// Post-publish quickstart smoke verification: signed evidence must be
// authenticated before extraction, the archive must be the exact stamped
// compose tree for the tagged checkout, and the compose release tag must be
// anonymously resolve to its signed digest on every first-party GHCR image.
//
//   node --test scripts/test/release-quickstart-smoke.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { parse as parseYaml } from 'yaml'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { smokePublishedRelease } from '../release/smoke-published-release.mjs'
import { RELEASE_TRAIN_IMAGE_NAMES, stampComposeTree } from '../release/stamp-compose-digests.mjs'

const TAG = 'v9.9.9'
const COMMIT = 'b'.repeat(40)
const digest = (name) => `sha256:${createHash('sha256').update(name).digest('hex')}`
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

function fixtureFetch(assets) {
  return async (url) => {
    for (const [name, content] of Object.entries(assets)) {
      if (url.endsWith(`/${name}`)) return new Response(content, { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }
}

function makeFixture(t, { mutateStampedTree = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'openflare-release-smoke-fixture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  mkdirSync(checkout)
  const composeText = `services:\n${RELEASE_TRAIN_IMAGE_NAMES.map(
    (name, index) =>
      `  service${index}:\n    image: \${OPENFLARE_REGISTRY:-ghcr.io/becoolme}/${name}:\${OPENFLARE_IMAGE_TAG:-${TAG}}\n`
  ).join('')}`
  writeFileSync(join(checkout, 'docker-compose.all-in-one.yml'), composeText)

  const evidenceWithoutComposeHash = [
    '# fixture release evidence',
    `# tag: ${TAG}`,
    `# commit: ${COMMIT}`,
    ...RELEASE_TRAIN_IMAGE_NAMES.map((name) => `ghcr.io/becoolme/${name}@${digest(name)}`),
    '',
  ].join('\n')
  const evidencePath = join(root, 'image-digests.txt')
  writeFileSync(evidencePath, evidenceWithoutComposeHash)

  const stamped = join(root, 'stamped')
  mkdirSync(stamped)
  const stamping = stampComposeTree({
    checkout,
    digestsFile: evidencePath,
    outDir: stamped,
  })
  assert.equal(stamping.referenceCount, RELEASE_TRAIN_IMAGE_NAMES.length)
  if (mutateStampedTree) mutateStampedTree(stamped)

  const archivePath = join(root, 'openflare-compose.tar.gz')
  execFileSync('tar', ['-czf', archivePath, '-C', stamped, '.'])
  const archive = readFileSync(archivePath)
  const evidence = `${evidenceWithoutComposeHash}# compose-sha256: ${sha256(archive)}\n`
  return {
    root,
    checkout,
    archive,
    assets: {
      'image-digests.txt': evidence,
      'image-digests.txt.sigstore.json': '{"mediaType":"fixture"}',
      'openflare-compose.tar.gz': archive,
    },
  }
}

async function runSmoke(fixture, overrides = {}) {
  const calls = []
  const execFileImpl = (file, args, options) => {
    calls.push([file, args, options])
    if (file === 'cosign') {
      if (overrides.cosignError) throw overrides.cosignError
      return ''
    }
    return execFileSync(file, args, options)
  }
  const queriedRepositories = []
  const promise = smokePublishedRelease({
    tag: TAG,
    expectedCommit: COMMIT,
    checkout: fixture.checkout,
    fetchImpl: fixtureFetch(fixture.assets),
    execFileImpl,
    resolveDigestImpl: async (reference) => {
      const withoutHost = reference.slice(reference.indexOf('/') + 1)
      const repository = withoutHost.slice(0, withoutHost.lastIndexOf(':'))
      const image = reference.slice(reference.lastIndexOf('/') + 1, reference.lastIndexOf(':'))
      queriedRepositories.push(repository)
      return digest(image)
    },
    ...overrides,
  })
  return { promise, calls, queriedRepositories }
}

test('published quickstart smoke passes a complete signed compose release', async (t) => {
  const fixture = makeFixture(t)
  const { promise, calls, queriedRepositories } = await runSmoke(fixture)
  const result = await promise
  assert.equal(result.tag, TAG)
  assert.equal(result.imageCount, RELEASE_TRAIN_IMAGE_NAMES.length)
  assert.equal(result.composeFileCount, 1)
  assert.equal(result.referenceCount, RELEASE_TRAIN_IMAGE_NAMES.length)
  assert.deepEqual(
    queriedRepositories.sort(),
    RELEASE_TRAIN_IMAGE_NAMES.map((name) => `becoolme/${name}`).sort(),
    'the smoke must query every first-party release image, including build-only images'
  )

  const cosignIndex = calls.findIndex(([file]) => file === 'cosign')
  const tarIndex = calls.findIndex(([file]) => file === 'tar')
  assert.notEqual(cosignIndex, -1, 'cosign verification did not run')
  assert.notEqual(tarIndex, -1, 'compose archive was not extracted')
  assert.ok(cosignIndex < tarIndex, 'the archive must not be extracted before authentication')
  const [, cosignArgs] = calls[cosignIndex]
  assert.ok(cosignArgs.includes('verify-blob'))
  assert.ok(
    cosignArgs.includes(
      'https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main'
    )
  )
  assert.ok(cosignArgs.includes('https://token.actions.githubusercontent.com'))
  assert.equal(typeof calls[cosignIndex][2].timeout, 'number', 'cosign has no process timeout')
  assert.equal(typeof calls[tarIndex][2].timeout, 'number', 'tar has no process timeout')
})

test('missing quickstart assets fail before extraction', async (t) => {
  for (const asset of [
    'image-digests.txt',
    'image-digests.txt.sigstore.json',
    'openflare-compose.tar.gz',
  ]) {
    const fixture = makeFixture(t)
    delete fixture.assets[asset]
    const { promise, calls } = await runSmoke(fixture)
    await assert.rejects(
      promise,
      new RegExp(`missing quickstart asset\\(s\\): .*${asset.replaceAll('.', '\\.')}`)
    )
    assert.equal(
      calls.some(([file]) => file === 'tar'),
      false,
      `tar extraction ran despite missing ${asset}`
    )
  }
})

test('the compose archive hash pinned in signed evidence is enforced', async (t) => {
  const fixture = makeFixture(t)
  fixture.assets['openflare-compose.tar.gz'] = Buffer.concat([
    fixture.archive,
    Buffer.from('tampered'),
  ])
  const { promise } = await runSmoke(fixture)
  await assert.rejects(promise, /openflare-compose\.tar\.gz sha256 mismatch/)
})

test('extra files in the compose archive fail even when its hash matches', async (t) => {
  const fixture = makeFixture(t, {
    mutateStampedTree(stamped) {
      writeFileSync(join(stamped, 'unexpected.txt'), 'unexpected\n')
    },
  })
  const { promise } = await runSmoke(fixture)
  await assert.rejects(promise, /compose archive file inventory does not match/)
})

test('modified compose content fails even when its hash matches', async (t) => {
  const fixture = makeFixture(t, {
    mutateStampedTree(stamped) {
      const file = join(stamped, 'docker-compose.all-in-one.yml')
      writeFileSync(file, `${readFileSync(file, 'utf8')}\n# tampered after stamping\n`)
    },
  })
  const { promise } = await runSmoke(fixture)
  await assert.rejects(promise, /compose archive content differs/)
})

test('the signed commit binding must be the authorized release commit', async (t) => {
  const fixture = makeFixture(t)
  fixture.assets['image-digests.txt'] = fixture.assets['image-digests.txt'].replace(
    `# commit: ${COMMIT}`,
    `# commit: ${'c'.repeat(40)}`
  )
  const { promise } = await runSmoke(fixture)
  await assert.rejects(promise, /commit binding/)
})

test('the compose release tag must exist anonymously on every release image', async (t) => {
  const fixture = makeFixture(t)
  const missing = Object.assign(new Error('HTTP 404'), { status: 404 })
  const { promise } = await runSmoke(fixture, {
    resolveDigestImpl: async () => {
      throw missing
    },
  })
  await assert.rejects(promise, /GHCR is missing v9\.9\.9/)
})

test('every compose release tag must resolve to its signed digest', async (t) => {
  const fixture = makeFixture(t)
  const { promise } = await runSmoke(fixture, {
    resolveDigestImpl: async () => digest('wrong-image'),
  })
  await assert.rejects(promise, /does not resolve to the signed release digest/)
})

test('an archive is never extracted when cosign verification fails', async (t) => {
  const fixture = makeFixture(t)
  const { promise, calls } = await runSmoke(fixture, {
    cosignError: new Error('signature mismatch'),
  })
  await assert.rejects(promise, /cosign verification/)
  assert.equal(
    calls.some(([file]) => file === 'tar'),
    false,
    'tar extraction ran despite failed authentication'
  )
})

test('release publication verifies the complete quickstart contract after upload', () => {
  const workflow = new URL('../../.github/workflows/release-images.yml', import.meta.url)
  const { jobs } = parseYaml(readFileSync(workflow, 'utf8'))
  const assets = jobs['release-assets']
  const smokeJob = jobs['release-smoke']
  const assetAssertion = assets.steps.find(
    (step) => step.name === 'Assert the asset contract is published'
  )
  assert.ok(assetAssertion, 'post-upload asset contract assertion missing')
  // The smoke needs workspace dependencies, so it runs in its own read-only
  // job after release-assets (which never installs node_modules) succeeds.
  assert.ok(smokeJob, 'post-publish quickstart smoke job missing')
  assert.ok(
    [smokeJob.needs].flat().includes('release-assets'),
    'the quickstart smoke must run after the asset contract is published'
  )
  assert.equal(smokeJob.if, "needs.release-assets.outputs.digests == 'true'")
  assert.equal(assets.outputs?.digests, '${{ steps.gate.outputs.digests }}')
  assert.deepEqual(smokeJob.permissions, { contents: 'read' })
  const quickstartSmoke = smokeJob.steps.find(
    (step) => step.name === 'Smoke the published quickstart contract'
  )
  assert.ok(quickstartSmoke, 'post-publish quickstart smoke step missing')
  assert.match(
    quickstartSmoke.run,
    /scripts\/release\/smoke-published-release\.mjs/,
    'quickstart smoke must execute the published-release verifier'
  )
  for (const requiredArg of [
    '--tag "$TAG"',
    '--commit "$RELEASE_SHA"',
    '--checkout .',
    '--cosign /tmp/cosign',
  ]) {
    assert.ok(
      quickstartSmoke.run.includes(requiredArg),
      `quickstart smoke is missing ${requiredArg}`
    )
  }
  assert.ok(
    smokeJob.steps.some((step) => /install-cosign\.sh \/tmp\/cosign/.test(step.run ?? '')),
    'the smoke job must install the pinned cosign it verifies with'
  )

  const cutRelease = readFileSync(new URL('../cut-release.mjs', import.meta.url), 'utf8')
  assert.match(
    cutRelease,
    /for \(const image of COMPOSE_RELEASE_TRAIN_IMAGE_NAMES\)/,
    'cut-release verification must loop over the complete compose release train, not only the updater runtime inventory'
  )
})
