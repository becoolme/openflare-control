import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyOfctlRefresh,
  OfctlRefreshError,
  ofctlAssetUrl,
  parseOfctlSha256Asset,
} from '../lib/ofctlRefresh.mjs'
import { redirectThenSuccessFetch } from './redirectFetchHelpers.mjs'

const TEMPLATE = 'https://example.invalid/{tag}/image-digests.txt'

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

const BUNDLE = JSON.stringify({
  mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
  verificationMaterial: {},
  dsseEnvelope: {},
})

async function writeCosign(dir, { fail = null } = {}) {
  const script = fail
    ? `#!/bin/sh\necho "${fail}" >&2\nexit 1\n`
    : '#!/bin/sh\necho "Verified OK"\nexit 0\n'
  const path = join(dir, fail ? 'cosign-fail' : 'cosign-ok')
  await writeFile(path, script, { mode: 0o755 })
  return { path, sha256: sha256(script) }
}

function digestRecord(tag, ofctlSha256) {
  return [
    '# openflare release-train image digests',
    `# tag: ${tag}`,
    `ghcr.io/becoolme/openflare-plane@sha256:${'a'.repeat(64)}`,
    `# ofctl-sha256: ${ofctlSha256}`,
    '',
  ].join('\n')
}

function releaseFetch({
  asset,
  sha256Asset = null,
  bundle = BUNDLE,
  digestOfctlSha256 = null,
  digestTag = null,
  digestText = null,
  digestBundle = BUNDLE,
} = {}) {
  const urls = []
  const requests = []
  const fetchImpl = async (url, init = {}) => {
    urls.push(String(url))
    requests.push({ url: String(url), redirect: init.redirect })
    const text = String(url)
    if (text.endsWith('/ofctl.sha256')) {
      return new Response(sha256Asset ?? `${sha256(asset)}  ofctl\n`)
    }
    if (text.endsWith('/ofctl.sigstore.json')) return new Response(bundle)
    if (text.endsWith('/ofctl')) return new Response(asset)
    if (text.endsWith('/image-digests.txt.sigstore.json')) return new Response(digestBundle)
    if (text.endsWith('/image-digests.txt')) {
      const tag = /\/v[^/]+\/image-digests\.txt$/.exec(text)?.[0]?.split('/')[1]
      return new Response(
        digestText ?? digestRecord(digestTag ?? tag, digestOfctlSha256 ?? sha256(asset))
      )
    }
    return new Response('not found', { status: 404 })
  }
  return { fetchImpl, urls, requests }
}

async function withMount(run) {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-ofctl-'))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('verified ofctl asset atomically replaces the installed CLI', async () => {
  const asset = Buffer.from('#!/bin/sh\necho v1.2.3\n')
  await withMount(async (dir) => {
    const mountDir = join(dir, 'bin')
    await mkdir(mountDir, { recursive: true, mode: 0o755 })
    const destination = join(mountDir, 'ofctl')
    await writeFile(destination, 'old cli\n', { mode: 0o755 })
    const cosign = await writeCosign(dir)
    const { fetchImpl, urls, requests } = releaseFetch({ asset })
    const verifiedArtifacts = []
    const execTextImpl = async (cmd, args) => {
      assert.match(cmd, /\/cosign$/)
      assert.equal(args[0], 'verify-blob')
      assert.ok(
        args.includes(
          'https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main'
        )
      )
      verifiedArtifacts.push(args.at(-1).slice(args.at(-1).lastIndexOf('/') + 1))
      return { stdout: 'Verified OK\n', stderr: '' }
    }

    const result = await applyOfctlRefresh({
      tag: 'v1.2.3',
      mountDir,
      fetchImpl,
      execTextImpl,
      template: TEMPLATE,
      sigstore: { cosignBin: cosign.path, cosignSha256: cosign.sha256 },
    })

    assert.equal(result.state, 'replaced')
    assert.equal(result.tag, 'v1.2.3')
    assert.equal(result.sha256, sha256(asset))
    assert.equal(await readFile(destination, 'utf8'), asset.toString())
    assert.equal((await stat(destination)).mode & 0o777, 0o755)
    assert.deepEqual(verifiedArtifacts.sort(), ['image-digests.txt', 'ofctl'])
    assert.ok(urls.some((url) => url.endsWith('/v1.2.3/ofctl')))
    assert.ok(urls.some((url) => url.endsWith('/v1.2.3/ofctl.sha256')))
    assert.ok(urls.some((url) => url.endsWith('/v1.2.3/ofctl.sigstore.json')))
    assert.ok(urls.some((url) => url.endsWith('/v1.2.3/image-digests.txt')))
    assert.ok(urls.some((url) => url.endsWith('/v1.2.3/image-digests.txt.sigstore.json')))
    assert.ok(requests.length > 0)
    assert.ok(
      requests.every((request) => request.redirect === 'manual'),
      'every release download validates redirects explicitly'
    )
  })
})

test('a correctly signed ofctl whose sha256 differs from the verified digest evidence is rejected', async () => {
  const asset = Buffer.from('#!/bin/sh\necho v9.9.9\n')
  await withMount(async (dir) => {
    const mountDir = join(dir, 'bin')
    await mkdir(mountDir, { recursive: true, mode: 0o755 })
    const destination = join(mountDir, 'ofctl')
    const original = Buffer.from('#!/bin/sh\necho v0.7.4\n')
    await writeFile(destination, original, { mode: 0o755 })
    const cosign = await writeCosign(dir)
    const { fetchImpl } = releaseFetch({ asset, digestOfctlSha256: 'f'.repeat(64) })
    let cosignCalls = 0

    await assert.rejects(
      applyOfctlRefresh({
        tag: 'v1.2.3',
        mountDir,
        fetchImpl,
        execTextImpl: async () => {
          cosignCalls += 1
          return { stdout: 'Verified OK\n', stderr: '' }
        },
        template: TEMPLATE,
        sigstore: { cosignBin: cosign.path, cosignSha256: cosign.sha256 },
      }),
      (error) => {
        assert.ok(error instanceof OfctlRefreshError)
        assert.equal(error.code, 'OFCTL_EVIDENCE_MISMATCH')
        return true
      }
    )

    assert.equal(cosignCalls, 1, 'the digest evidence signature is verified before rejecting')
    assert.deepEqual(await readFile(destination), original, 'existing bytes are untouched')
    assert.equal((await stat(destination)).mode & 0o777, 0o755)
  })
})

test('signed digest evidence for another tag is rejected even when the ofctl checksum matches', async () => {
  const asset = Buffer.from('#!/bin/sh\necho v9.9.9\n')
  await withMount(async (dir) => {
    const mountDir = join(dir, 'bin')
    await mkdir(mountDir, { recursive: true, mode: 0o755 })
    const destination = join(mountDir, 'ofctl')
    const original = Buffer.from('#!/bin/sh\necho v0.7.4\n')
    await writeFile(destination, original, { mode: 0o755 })
    const cosign = await writeCosign(dir)
    const { fetchImpl } = releaseFetch({ asset, digestTag: 'v1.2.2' })

    await assert.rejects(
      applyOfctlRefresh({
        tag: 'v1.2.3',
        mountDir,
        fetchImpl,
        execTextImpl: async () => ({ stdout: 'Verified OK\n', stderr: '' }),
        template: TEMPLATE,
        sigstore: { cosignBin: cosign.path, cosignSha256: cosign.sha256 },
      }),
      (error) => error.code === 'OFCTL_EVIDENCE_TAG_MISMATCH'
    )
    assert.deepEqual(await readFile(destination), original)
  })
})

test('a pre-verified expected binding that disagrees with the downloaded ofctl is rejected', async () => {
  const asset = Buffer.from('#!/bin/sh\necho v9.9.9\n')
  await withMount(async (dir) => {
    const mountDir = join(dir, 'bin')
    await mkdir(mountDir, { recursive: true, mode: 0o755 })
    const destination = join(mountDir, 'ofctl')
    const original = Buffer.from('#!/bin/sh\necho v0.7.4\n')
    await writeFile(destination, original, { mode: 0o755 })
    const cosign = await writeCosign(dir)
    const { fetchImpl } = releaseFetch({ asset })
    let cosignCalls = 0

    await assert.rejects(
      applyOfctlRefresh({
        tag: 'v1.2.3',
        mountDir,
        fetchImpl,
        expectedOfctlSha256: 'e'.repeat(64),
        execTextImpl: async () => {
          cosignCalls += 1
          return { stdout: 'Verified OK\n', stderr: '' }
        },
        template: TEMPLATE,
        sigstore: { cosignBin: cosign.path, cosignSha256: cosign.sha256 },
      }),
      (error) => {
        assert.ok(error instanceof OfctlRefreshError)
        assert.equal(error.code, 'OFCTL_EVIDENCE_MISMATCH')
        return true
      }
    )

    assert.equal(cosignCalls, 0, 'the binding is checked before the ofctl verifier runs')
    assert.deepEqual(await readFile(destination), original, 'existing bytes are untouched')
  })
})

test('a pre-verified expected binding is reused without refetching the digest evidence', async () => {
  const asset = Buffer.from('#!/bin/sh\necho v1.2.3\n')
  await withMount(async (dir) => {
    const mountDir = join(dir, 'bin')
    await mkdir(mountDir, { recursive: true, mode: 0o755 })
    const destination = join(mountDir, 'ofctl')
    await writeFile(destination, 'old cli\n', { mode: 0o755 })
    const cosign = await writeCosign(dir)
    const { fetchImpl, urls } = releaseFetch({ asset })
    let cosignCalls = 0

    const result = await applyOfctlRefresh({
      tag: 'v1.2.3',
      mountDir,
      fetchImpl,
      expectedOfctlSha256: sha256(asset),
      execTextImpl: async () => {
        cosignCalls += 1
        return { stdout: 'Verified OK\n', stderr: '' }
      },
      template: TEMPLATE,
      sigstore: { cosignBin: cosign.path, cosignSha256: cosign.sha256 },
    })

    assert.equal(result.state, 'replaced')
    assert.equal(cosignCalls, 1)
    assert.ok(!urls.some((url) => url.endsWith('/image-digests.txt')))
  })
})

test('a checksum mismatch is refused before the verifier runs and leaves the CLI untouched', async () => {
  const asset = Buffer.from('#!/bin/sh\necho v9.9.9\n')
  await withMount(async (dir) => {
    const mountDir = join(dir, 'bin')
    await mkdir(mountDir, { recursive: true, mode: 0o755 })
    const destination = join(mountDir, 'ofctl')
    const original = '#!/bin/sh\necho v0.7.4\n'
    await writeFile(destination, original, { mode: 0o755 })
    const cosign = await writeCosign(dir)
    const { fetchImpl } = releaseFetch({ asset, sha256Asset: `${'f'.repeat(64)}  ofctl\n` })
    let cosignCalls = 0

    await assert.rejects(
      applyOfctlRefresh({
        tag: 'v9.9.9',
        mountDir,
        fetchImpl,
        execTextImpl: async () => {
          cosignCalls += 1
          return { stdout: '', stderr: '' }
        },
        template: TEMPLATE,
        sigstore: { cosignBin: cosign.path, cosignSha256: cosign.sha256 },
      }),
      (error) => {
        assert.ok(error instanceof OfctlRefreshError)
        assert.equal(error.code, 'OFCTL_CHECKSUM_MISMATCH')
        return true
      }
    )

    assert.equal(cosignCalls, 0, 'unauthenticated content never reaches cosign')
    assert.equal(await readFile(destination, 'utf8'), original, 'existing bytes are untouched')
    assert.equal((await stat(destination)).mode & 0o777, 0o755)
  })
})

test('a signature rejection leaves the installed CLI byte-for-byte untouched', async () => {
  const asset = Buffer.from('#!/bin/sh\necho v9.9.9\n')
  await withMount(async (dir) => {
    const mountDir = join(dir, 'bin')
    await mkdir(mountDir, { recursive: true, mode: 0o755 })
    const destination = join(mountDir, 'ofctl')
    const original = Buffer.from('#!/bin/sh\necho v0.7.4\n')
    await writeFile(destination, original, { mode: 0o755 })
    const cosign = await writeCosign(dir, { fail: 'error: invalid signature' })
    const { fetchImpl } = releaseFetch({ asset })
    let verifiedEvidence = false

    await assert.rejects(
      applyOfctlRefresh({
        tag: 'v9.9.9',
        mountDir,
        fetchImpl,
        execTextImpl: async (_cmd, args) => {
          const artifact = args.at(-1)
          if (artifact.endsWith('/image-digests.txt')) {
            verifiedEvidence = true
            return { stdout: 'Verified OK\n', stderr: '' }
          }
          assert.ok(artifact.endsWith('/ofctl'))
          const error = new Error('cosign failed')
          error.stderr = 'error: invalid signature when validating ASN.1 encoded signature'
          throw error
        },
        template: TEMPLATE,
        sigstore: { cosignBin: cosign.path, cosignSha256: cosign.sha256 },
      }),
      (error) => error.code === 'SIGNATURE_CONTENT_MISMATCH'
    )

    assert.equal(verifiedEvidence, true, 'digest evidence is verified before the ofctl bundle')

    assert.deepEqual(await readFile(destination), original, 'existing bytes are untouched')
  })
})

test('a release without an ofctl asset is reported as unavailable, not replaced', async () => {
  await withMount(async (dir) => {
    const mountDir = join(dir, 'bin')
    await mkdir(mountDir, { recursive: true, mode: 0o755 })
    const destination = join(mountDir, 'ofctl')
    const original = 'old cli\n'
    await writeFile(destination, original, { mode: 0o755 })
    const fetchImpl = async () => new Response('not found', { status: 404 })

    const result = await applyOfctlRefresh({
      tag: 'v1.3.0-rc.1',
      mountDir,
      fetchImpl,
      execTextImpl: async () => {
        throw new Error('cosign must not run without an asset')
      },
      template: TEMPLATE,
    })

    assert.equal(result.state, 'unavailable')
    assert.equal(await readFile(destination, 'utf8'), original)
  })
})

test('the published checksum format is parsed strictly', () => {
  const digest = 'a'.repeat(64)
  assert.equal(parseOfctlSha256Asset(`${digest}  ofctl\n`), digest)
  assert.equal(parseOfctlSha256Asset(`${digest} *ofctl`), digest)
  assert.equal(parseOfctlSha256Asset(`${digest.toUpperCase()}  ofctl`), digest)
  for (const malformed of [
    '',
    `${digest}  other`,
    `${digest}  ofctl\n${digest}  ofctl`,
    `${digest}ofctl`,
    `${'g'.repeat(64)}  ofctl`,
  ]) {
    assert.throws(
      () => parseOfctlSha256Asset(malformed),
      (error) => {
        assert.equal(error.code, 'OFCTL_CHECKSUM_MALFORMED')
        return true
      }
    )
  }
})

test('ofctl asset URLs stay in the release asset family', () => {
  assert.equal(
    ofctlAssetUrl('v1.2.3', 'ofctl', { template: TEMPLATE }),
    'https://example.invalid/v1.2.3/ofctl'
  )
  assert.throws(() => ofctlAssetUrl('not-a-release', 'ofctl', { template: TEMPLATE }))
  assert.throws(() => ofctlAssetUrl('v1.2.3', '../ofctl', { template: TEMPLATE }))
})

test('an http redirect for the ofctl asset is refused before the target is requested', async () => {
  const asset = Buffer.from('#!/bin/sh\necho v1.2.3\n')
  await withMount(async (dir) => {
    const mountDir = join(dir, 'bin')
    await mkdir(mountDir, { recursive: true, mode: 0o755 })
    const destination = join(mountDir, 'ofctl')
    const original = 'old cli\n'
    await writeFile(destination, original, { mode: 0o755 })
    const cosign = await writeCosign(dir)
    const base = releaseFetch({ asset })
    const redirect = redirectThenSuccessFetch({
      location: 'http://169.254.169.254/latest/meta-data',
      finalBody: asset,
    })
    let redirectedAsset = false
    const fetchImpl = async (url, init) => {
      if (!redirectedAsset && String(url).endsWith('/ofctl')) {
        redirectedAsset = true
        return redirect.fetchImpl(url, init)
      }
      return base.fetchImpl(url, init)
    }

    await assert.rejects(
      applyOfctlRefresh({
        tag: 'v1.2.3',
        mountDir,
        fetchImpl,
        expectedOfctlSha256: sha256(asset),
        execTextImpl: async () => ({ stdout: 'Verified OK\n', stderr: '' }),
        template: TEMPLATE,
        sigstore: { cosignBin: cosign.path, cosignSha256: cosign.sha256 },
      }),
      (error) => {
        assert.equal(error.code, 'OFCTL_ASSET_UNAVAILABLE')
        assert.match(error.message, /non-https/)
        return true
      }
    )

    assert.deepEqual(redirect.calls, [
      { url: 'https://example.invalid/v1.2.3/ofctl', redirect: 'manual' },
    ])
    assert.equal(await readFile(destination, 'utf8'), original)
  })
})

test('an ofctl asset redirect chain is bounded before the sixth target', async () => {
  const asset = Buffer.from('#!/bin/sh\necho v1.2.3\n')
  await withMount(async (dir) => {
    const mountDir = join(dir, 'bin')
    await mkdir(mountDir, { recursive: true, mode: 0o755 })
    const destination = join(mountDir, 'ofctl')
    const original = 'old cli\n'
    await writeFile(destination, original, { mode: 0o755 })
    const cosign = await writeCosign(dir)
    const base = releaseFetch({ asset })
    const calls = []
    const fetchImpl = async (url, init = {}) => {
      const text = String(url)
      const mode = init.redirect ?? 'follow'
      if (text.endsWith('/ofctl')) {
        calls.push({ url: text, redirect: mode })
        if (mode === 'follow') {
          for (let hop = 0; hop < 7; hop++) {
            calls.push({
              url: `https://example.invalid/v1.2.3/ofctl-hop`,
              redirect: mode,
              simulated: true,
            })
          }
          return new Response(asset)
        }
        return new Response(null, { status: 302, headers: { location: 'ofctl-hop' } })
      }
      if (text.endsWith('/ofctl-hop')) {
        calls.push({ url: text, redirect: mode })
        return new Response(null, { status: 302, headers: { location: 'ofctl-hop' } })
      }
      return base.fetchImpl(url, init)
    }

    await assert.rejects(
      applyOfctlRefresh({
        tag: 'v1.2.3',
        mountDir,
        fetchImpl,
        expectedOfctlSha256: sha256(asset),
        execTextImpl: async () => ({ stdout: 'Verified OK\n', stderr: '' }),
        template: TEMPLATE,
        sigstore: { cosignBin: cosign.path, cosignSha256: cosign.sha256 },
      }),
      /redirect limit/
    )

    assert.equal(calls.length, 6)
    assert.ok(calls.every((call) => call.redirect === 'manual'))
    assert.equal(await readFile(destination, 'utf8'), original)
  })
})
