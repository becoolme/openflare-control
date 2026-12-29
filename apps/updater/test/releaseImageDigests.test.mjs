import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  containerPlatform,
  extractReleaseAssetSha256,
  extractReleaseRecordTag,
  fetchReleaseImageDigests,
  imageReferenceBasename,
  parseReleaseImageDigestRecord,
  parseReleasePlatformDigests,
  releaseImageDigestsUrl,
  validateComposeImageSupplyChain,
  validateReleaseImageDigestTrainCompleteness,
  validateReleasePlatformEvidence,
  verifyReleaseImageDigestEntries,
  RELEASE_TRAIN_IMAGE_NAMES,
} from '../lib/releaseImageDigests.mjs'
import { HttpResponseTooLargeError } from '../lib/httpResponse.mjs'
import { redirectThenSuccessFetch } from './redirectFetchHelpers.mjs'

const hex = (seed) => createHash('sha256').update(seed).digest('hex')

/** A reusable chunk keeps the oversized-body cases cheap to construct while
 *  still streaming far more bytes than the cap. */
function countedStream({ chunkBytes, chunks }) {
  const chunk = new Uint8Array(chunkBytes).fill(120)
  let pulls = 0
  const stream = new ReadableStream({
    pull(controller) {
      pulls += 1
      if (pulls > chunks) {
        controller.close()
        return
      }
      controller.enqueue(chunk)
    },
  })
  return { response: new Response(stream), pulls: () => pulls }
}

const fixtureTemplate = 'https://example.invalid/{tag}/image-digests.txt'

function record({ omit = [], extra = '', mutate = {} } = {}) {
  const lines = RELEASE_TRAIN_IMAGE_NAMES.filter((name) => !omit.includes(name)).map((name) => {
    const digest = mutate[name] ?? hex(`localhost:5555/${name}:v1.2.3`)
    return `ghcr.io/becoolme/${name}@sha256:${digest}`
  })
  return `# fixture\n${lines.join('\n')}${extra}\n`
}

function multiPlatformRecord({ omit = [], platforms = ['linux/amd64', 'linux/arm64'] } = {}) {
  const lines = [`# platforms: ${platforms.join(',')}`]
  for (const name of RELEASE_TRAIN_IMAGE_NAMES) {
    if (omit.includes(name)) continue
    lines.push(`ghcr.io/becoolme/${name}@sha256:${hex(`index/${name}`)}`)
    for (const platform of platforms) {
      lines.push(
        `# platform-digest: ${platform} ${name} manifest=sha256:${hex(`${platform}/${name}/manifest`)} config=sha256:${hex(`${platform}/${name}/config`)}`
      )
    }
  }
  return `${lines.join('\n')}\n`
}

test('per-platform evidence parses alongside the existing index digest format', () => {
  const text = multiPlatformRecord()
  assert.equal(parseReleaseImageDigestRecord(text).size, RELEASE_TRAIN_IMAGE_NAMES.length)
  const parsed = parseReleasePlatformDigests(text)
  assert.deepEqual(parsed.platforms, ['linux/amd64', 'linux/arm64'])
  assert.equal(
    parsed.entries.get('openflare-plane').get('linux/arm64').config,
    `sha256:${hex('linux/arm64/openflare-plane/config')}`
  )

  const legacy = parseReleasePlatformDigests(record())
  assert.deepEqual(legacy.platforms, [])
  assert.equal(legacy.entries.size, 0)
  assert.throws(
    () =>
      parseReleasePlatformDigests(
        `# platform-digest: linux/amd64 openflare-plane manifest=sha256:${hex('m')} config=sha256:${hex('c')}\n`
      ),
    /no platform list/
  )
  assert.throws(
    () => parseReleasePlatformDigests(`# platforms: linux/s390x\n`),
    /unsupported platform/
  )
})

test('platform verification accepts the index digest and validates the platform config', () => {
  const text = multiPlatformRecord()
  const releaseEntries = parseReleaseImageDigestRecord(text)
  const { platforms, entries: platformDigests } = parseReleasePlatformDigests(text)
  const image = 'localhost:5555/openflare-plane:v1.2.3'
  const expected = releaseEntries.get('openflare-plane')
  const platform = platformDigests.get('openflare-plane').get('linux/arm64')
  const entry = {
    image,
    repositoryDigest: `localhost:5555/openflare-plane@${expected}`,
    repositoryDigests: [`localhost:5555/openflare-plane@${expected}`],
  }
  const verified = verifyReleaseImageDigestEntries({
    entries: [entry],
    releaseEntries,
    releasePlatforms: platforms,
    platformDigests,
    runningPlatform: 'linux/arm64',
    platformEvidence: [{ image, platform: 'linux/arm64', imageId: platform.config }],
  })
  assert.deepEqual(verified, [
    {
      image,
      digest: expected,
      platform: 'linux/arm64',
      platformManifest: platform.manifest,
      platformConfig: platform.config,
    },
  ])

  // A platform manifest digest is also valid where Docker records it instead
  // of the index digest.
  assert.equal(
    verifyReleaseImageDigestEntries({
      entries: [
        {
          image,
          repositoryDigests: [`localhost:5555/openflare-plane@${platform.manifest}`],
        },
      ],
      releaseEntries,
      releasePlatforms: platforms,
      platformDigests,
      runningPlatform: 'linux/arm64',
      platformEvidence: [{ image, platform: 'linux/arm64', imageId: platform.config }],
    }).length,
    1
  )

  // Containerd image store: Docker's image ID is the pulled manifest list
  // (pull by tag) or the platform image manifest (pull by digest) instead of
  // the config digest. Both are signed digests for this platform and verify.
  for (const imageId of [expected, platform.manifest]) {
    assert.equal(
      verifyReleaseImageDigestEntries({
        entries: [entry],
        releaseEntries,
        releasePlatforms: platforms,
        platformDigests,
        runningPlatform: 'linux/arm64',
        platformEvidence: [{ image, platform: 'linux/arm64', imageId }],
      }).length,
      1,
      `containerd-style image ID ${imageId} was rejected`
    )
  }
  // The other platform's signed manifest or config is still a mismatch.
  const otherPlatform = platformDigests.get('openflare-plane').get('linux/amd64')
  for (const imageId of [otherPlatform.manifest, otherPlatform.config]) {
    assert.throws(
      () =>
        verifyReleaseImageDigestEntries({
          entries: [entry],
          releaseEntries,
          releasePlatforms: platforms,
          platformDigests,
          runningPlatform: 'linux/arm64',
          platformEvidence: [{ image, platform: 'linux/arm64', imageId }],
        }),
      /platform image ID mismatch/
    )
  }

  for (const [label, options, pattern] of [
    [
      'unsupported host',
      { runningPlatform: 'linux/s390x' },
      /does not support the running platform/,
    ],
    ['missing platform record', { platformDigests: new Map() }, /missing linux\/arm64/],
    ['missing local platform evidence', { platformEvidence: [] }, /no local platform evidence/],
    [
      'wrong architecture',
      {
        platformEvidence: [{ image, platform: 'linux/amd64', imageId: platform.config }],
      },
      /pulled platform mismatch/,
    ],
    [
      'malformed image ID',
      { platformEvidence: [{ image, platform: 'linux/arm64', imageId: 'sha256:abc' }] },
      /malformed image ID evidence/,
    ],
    [
      'config mismatch',
      {
        platformEvidence: [{ image, platform: 'linux/arm64', imageId: `sha256:${hex('wrong')}` }],
      },
      /platform image ID mismatch/,
    ],
  ]) {
    assert.throws(
      () =>
        verifyReleaseImageDigestEntries({
          entries: [entry],
          releaseEntries,
          releasePlatforms: platforms,
          platformDigests,
          runningPlatform: 'linux/arm64',
          platformEvidence: [{ image, platform: 'linux/arm64', imageId: platform.config }],
          ...options,
        }),
      pattern,
      label
    )
  }
})

test('discovery rejects multi-platform evidence that omits the running platform', () => {
  const text = multiPlatformRecord()
  const parsed = parseReleasePlatformDigests(text)
  assert.doesNotThrow(() =>
    validateReleasePlatformEvidence(
      { platforms: parsed.platforms, entries: parsed.entries },
      RELEASE_TRAIN_IMAGE_NAMES,
      'linux/amd64'
    )
  )
  assert.throws(
    () =>
      validateReleasePlatformEvidence(
        { platforms: parsed.platforms, entries: parsed.entries },
        RELEASE_TRAIN_IMAGE_NAMES,
        'linux/s390x'
      ),
    /does not support the running platform/
  )
  const amdOnly = parseReleasePlatformDigests(multiPlatformRecord({ platforms: ['linux/amd64'] }))
  assert.throws(
    () =>
      validateReleasePlatformEvidence(
        { platforms: amdOnly.platforms, entries: amdOnly.entries },
        RELEASE_TRAIN_IMAGE_NAMES,
        'linux/arm64'
      ),
    /does not support the running platform/
  )
})

test('containerPlatform maps the updater userspace architecture', () => {
  assert.equal(containerPlatform({ arch: 'x64' }), 'linux/amd64')
  assert.equal(containerPlatform({ arch: 'arm64' }), 'linux/arm64')
  assert.throws(() => containerPlatform({ arch: 'ia32' }), /unsupported/)
})
test('release digest evidence parses strict lines without hardcoding the future train shape', () => {
  const entries = parseReleaseImageDigestRecord(record())
  assert.equal(entries.size, RELEASE_TRAIN_IMAGE_NAMES.length)
  assert.match(entries.get('openflare-plane'), /^sha256:[a-f0-9]{64}$/)

  assert.throws(() => parseReleaseImageDigestRecord(''), /empty/)
  // Forward compatibility of the low-level parser: a newer release may grow
  // or otherwise change the train shape. Discovery applies the stricter
  // baseline-completeness gate separately; target-driven verification below
  // remains the post-pull admission boundary.
  assert.equal(
    parseReleaseImageDigestRecord(record({ omit: ['openflare-git-builder'] })).size,
    RELEASE_TRAIN_IMAGE_NAMES.length - 1
  )
  assert.equal(
    parseReleaseImageDigestRecord(
      record({ extra: `\nghcr.io/becoolme/openflare-future@sha256:${hex('future')}` })
    ).get('openflare-future'),
    `sha256:${hex('future')}`
  )
  assert.throws(
    () => parseReleaseImageDigestRecord(record({ extra: '\nnot a digest line' })),
    /malformed release image digest evidence line/
  )
  assert.throws(
    () =>
      parseReleaseImageDigestRecord(
        record({ extra: `\nghcr.io/becoolme/openflare-plane@sha256:${hex('duplicate')}` })
      ),
    /repeats openflare-plane/
  )
})

test('release tag and asset sha256 bindings are extracted strictly', () => {
  const text = record({
    extra: `\n# tag: v1.2.3\n# ofctl-sha256: ${hex('ofctl')}\n# install-sha256: ${hex('install')}`,
  })
  assert.equal(extractReleaseRecordTag(text), 'v1.2.3')
  assert.equal(extractReleaseAssetSha256(text, 'ofctl'), hex('ofctl'))
  assert.equal(extractReleaseAssetSha256(text, 'install'), hex('install'))
  assert.equal(parseReleaseImageDigestRecord(text).size, RELEASE_TRAIN_IMAGE_NAMES.length)

  for (const malformed of [
    record(),
    record({ extra: `\n# tag: v1.2.3\n# tag: v1.2.4` }),
    record({ extra: `\n# tag: latest` }),
  ]) {
    assert.throws(() => extractReleaseRecordTag(malformed))
  }

  assert.throws(() => extractReleaseAssetSha256(record(), 'ofctl'), /0 ofctl sha256 bindings/)
  assert.throws(
    () =>
      extractReleaseAssetSha256(
        record({ extra: `\n# ofctl-sha256: ${hex('one')}\n# ofctl-sha256: ${hex('two')}` }),
        'ofctl'
      ),
    /2 ofctl sha256 bindings/
  )
  assert.throws(
    () =>
      extractReleaseAssetSha256(record({ extra: `\n# ofctl-sha256: ${'A'.repeat(64)}` }), 'ofctl'),
    /binding is malformed/
  )
  assert.throws(() => extractReleaseAssetSha256(record(), '../ofctl'), /invalid release asset/)
})

test('discovery completeness requires the current train while allowing train growth', () => {
  const complete = parseReleaseImageDigestRecord(record())
  assert.equal(validateReleaseImageDigestTrainCompleteness(complete), complete)

  const grown = parseReleaseImageDigestRecord(
    record({ extra: `\nghcr.io/becoolme/openflare-future@sha256:${hex('future')}` })
  )
  assert.equal(validateReleaseImageDigestTrainCompleteness(grown), grown)

  for (const missingImage of [
    'openflare-container-agent',
    'openflare-cell-router',
    'openflare-backup-runner',
  ]) {
    assert.throws(
      () =>
        validateReleaseImageDigestTrainCompleteness(
          parseReleaseImageDigestRecord(record({ omit: [missingImage] }))
        ),
      new RegExp(`incomplete; missing .*${missingImage}`)
    )
  }
})

test('release digest URLs default to the canonical exact-tag asset and reject unsafe templates', () => {
  assert.equal(
    releaseImageDigestsUrl('v1.2.3', undefined),
    'https://github.com/becoolme/openflare-control/releases/download/v1.2.3/image-digests.txt'
  )
  assert.equal(
    releaseImageDigestsUrl('v1.2.3-rc.4', undefined),
    'https://github.com/becoolme/openflare-control/releases/download/v1.2.3-rc.4/image-digests.txt'
  )
  assert.throws(() => releaseImageDigestsUrl('latest', undefined), /non-release tag/)
  assert.throws(
    () => releaseImageDigestsUrl('v1.2.3', 'http://evil.example/{tag}'),
    /must be HTTPS/
  )
  assert.equal(
    releaseImageDigestsUrl('v1.2.3', 'http://127.0.0.1:9999/{tag}/image-digests.txt'),
    'http://127.0.0.1:9999/v1.2.3/image-digests.txt'
  )
})

test('an empty or blank digest URL template falls back to the canonical release asset', () => {
  const canonical =
    'https://github.com/becoolme/openflare-control/releases/download/v1.2.3/image-digests.txt'
  assert.equal(releaseImageDigestsUrl('v1.2.3', ''), canonical)
  assert.equal(releaseImageDigestsUrl('v1.2.3', '  '), canonical)
  // The shipped node compose passes the variable through as `${VAR:-}`, so an
  // operator who never set it gets an empty string in the updater container.
  const saved = process.env.OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE
  process.env.OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE = ''
  try {
    assert.equal(releaseImageDigestsUrl('v1.2.3'), canonical)
    assert.equal(releaseImageDigestsUrl('v1.2.3', undefined), canonical)
  } finally {
    if (saved === undefined) delete process.env.OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE
    else process.env.OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE = saved
  }
  assert.throws(
    () => releaseImageDigestsUrl('v1.2.3', 'https://mirror.example/x'),
    /exactly one \{tag\}/
  )
})

test('post-pull verification fails closed on missing, mismatched, and malformed digest evidence', () => {
  const image = 'localhost:5555/openflare-plane:v1.2.3'
  const expected = hex(image)
  const releaseEntries = parseReleaseImageDigestRecord(
    record({ mutate: { 'openflare-plane': expected } })
  )
  const verified = verifyReleaseImageDigestEntries({
    entries: [
      {
        image,
        repositoryDigest: `localhost:5555/openflare-plane@sha256:${expected}`,
        repositoryDigests: [`localhost:5555/openflare-plane@sha256:${expected}`],
      },
      { image: 'postgres:16', repositoryDigests: [`postgres@sha256:${hex('postgres')}`] },
    ],
    releaseEntries,
  })
  assert.deepEqual(verified, [{ image, digest: `sha256:${expected}` }])

  const wrong = hex('wrong')
  assert.throws(
    () =>
      verifyReleaseImageDigestEntries({
        entries: [
          {
            image,
            repositoryDigests: [`localhost:5555/openflare-plane@sha256:${wrong}`],
          },
        ],
        releaseEntries,
      }),
    /pulled digest mismatch/
  )
  assert.throws(
    () =>
      verifyReleaseImageDigestEntries({
        entries: [{ image, repositoryDigests: [] }],
        releaseEntries,
      }),
    /no repository digest evidence/
  )
  assert.throws(
    () =>
      verifyReleaseImageDigestEntries({
        entries: [{ image, repositoryDigests: [`localhost:5555/openflare-plane@sha256:nothex`] }],
        releaseEntries,
      }),
    /malformed repository digest evidence/
  )
})

test('a same-name conflicting RepoDigest remains ambiguity even when another alias has the right digest', () => {
  const image = 'localhost:5555/openflare-plane:v1.2.3'
  const expected = hex(image)
  const releaseEntries = parseReleaseImageDigestRecord(
    record({ mutate: { 'openflare-plane': expected } })
  )
  assert.throws(
    () =>
      verifyReleaseImageDigestEntries({
        entries: [
          {
            image,
            repositoryDigests: [
              `ghcr.io/becoolme/openflare-plane@sha256:${expected}`,
              `localhost:5555/openflare-plane@sha256:${hex('conflict')}`,
            ],
          },
        ],
        releaseEntries,
      }),
    /pulled digest mismatch/
  )
})

test('first-party compose images must be exact target tag or release-digest references', () => {
  const planeDigest = hex('plane')
  const releaseEntries = new Map([['openflare-plane', `sha256:${planeDigest}`]])
  validateComposeImageSupplyChain(
    {
      services: {
        plane: { image: 'localhost:5555/openflare-plane:v1.2.3' },
        postgres: { image: `postgres:16@sha256:${hex('postgres')}` },
      },
    },
    'v1.2.3',
    releaseEntries
  )
  validateComposeImageSupplyChain(
    {
      services: {
        plane: { image: `localhost:5555/openflare-plane:v1.2.3@sha256:${planeDigest}` },
      },
    },
    'v1.2.3',
    releaseEntries
  )
  assert.throws(
    () =>
      validateComposeImageSupplyChain(
        { services: { plane: { image: 'localhost:5555/openflare-plane:v1.2.2' } } },
        'v1.2.3',
        releaseEntries
      ),
    /exact release-tag reference/
  )
  assert.throws(
    () =>
      validateComposeImageSupplyChain(
        {
          services: {
            plane: { image: `localhost:5555/openflare-plane:v1.2.3@sha256:${hex('wrong')}` },
          },
        },
        'v1.2.3',
        releaseEntries
      ),
    /does not carry the release-evidence digest/
  )
  assert.throws(
    () =>
      validateComposeImageSupplyChain(
        { services: { plane: { image: 'localhost:5555/openflare-plane:v1.2.3@sha256:abc' } } },
        'v1.2.3',
        releaseEntries
      ),
    /malformed first-party image digest/
  )
  assert.throws(
    () =>
      validateComposeImageSupplyChain(
        {
          services: {
            plane: {
              image: `localhost:5555/openflare-plane:v1.2.3@sha256:${planeDigest}@sha256:${planeDigest}`,
            },
          },
        },
        'v1.2.3',
        releaseEntries
      ),
    /malformed first-party image digest/
  )
  assert.throws(
    () =>
      validateComposeImageSupplyChain(
        { services: { postgres: { image: 'postgres:16' } } },
        'v1.2.3',
        releaseEntries
      ),
    /third-party image is not digest-pinned/
  )
})

test('imageReferenceBasename handles registry ports, tags, and digests', () => {
  assert.equal(imageReferenceBasename('localhost:5555/openflare-plane:v1.2.3'), 'openflare-plane')
  assert.equal(
    imageReferenceBasename(`ghcr.io/becoolme/openflare-plane@sha256:${hex('x')}`),
    'openflare-plane'
  )
  assert.equal(
    imageReferenceBasename(`localhost:5555/openflare-plane:v1.2.3@sha256:${hex('x')}`),
    'openflare-plane'
  )
})

test('fetchReleaseImageDigests parses a normal-size streamed record', async () => {
  const text = record()
  const evidence = await fetchReleaseImageDigests('v1.2.3', {
    fetchImpl: async () => new Response(text),
    template: fixtureTemplate,
  })
  assert.equal(evidence.text, text)
  assert.equal(evidence.entries.size, RELEASE_TRAIN_IMAGE_NAMES.length)
})

test('fetchReleaseImageDigests rejects an oversized streamed record without buffering it', async () => {
  const body = countedStream({ chunkBytes: 4096, chunks: 1000 })
  await assert.rejects(
    fetchReleaseImageDigests('v1.2.3', {
      fetchImpl: async () => body.response,
      template: fixtureTemplate,
    }),
    HttpResponseTooLargeError
  )
  // 64 KiB cap / 4 KiB chunks; the stream may pre-pull one chunk but the
  // remaining chunks are never read.
  assert.ok(body.pulls() <= 22, `pulled ${body.pulls()} chunks`)
})

test('fetchReleaseImageDigests refuses an http redirect before requesting its target', async () => {
  const redirect = redirectThenSuccessFetch({
    location: 'http://169.254.169.254/latest/meta-data',
    finalBody: record(),
  })

  await assert.rejects(
    fetchReleaseImageDigests('v1.2.3', {
      fetchImpl: redirect.fetchImpl,
      template: fixtureTemplate,
    }),
    /non-https/
  )

  assert.deepEqual(redirect.calls, [
    {
      url: 'https://example.invalid/v1.2.3/image-digests.txt',
      redirect: 'manual',
    },
  ])
})

test('fetchReleaseImageDigests bounds redirect chains before the sixth target', async () => {
  const redirect = redirectThenSuccessFetch({
    location: '/redirect-next',
    finalBody: record(),
    hops: 7,
  })

  await assert.rejects(
    fetchReleaseImageDigests('v1.2.3', {
      fetchImpl: redirect.fetchImpl,
      template: fixtureTemplate,
    }),
    /redirect limit/
  )

  assert.equal(redirect.calls.length, 6)
  assert.ok(redirect.calls.every((call) => call.redirect === 'manual'))
})
