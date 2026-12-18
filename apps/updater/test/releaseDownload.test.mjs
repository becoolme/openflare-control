import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchReleaseDownloadWithValidatedRedirects } from '../lib/releaseDownload.mjs'

function redirectOnce(location) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), redirect: init.redirect })
    if (calls.length === 1) {
      return new Response(null, { status: 302, headers: { location } })
    }
    return new Response('release bytes')
  }
  return { fetchImpl, calls }
}

test('canonical GitHub release downloads may redirect only to the GitHub asset CDN', async () => {
  const redirect = redirectOnce('https://release-assets.githubusercontent.com/release-asset')
  const response = await fetchReleaseDownloadWithValidatedRedirects(
    redirect.fetchImpl,
    'https://github.com/becoolme/openflare-control/releases/download/v1.2.3/image-digests.txt',
    {},
    { label: 'release download' }
  )
  assert.equal(response.status, 200)
  assert.deepEqual(redirect.calls, [
    {
      url: 'https://github.com/becoolme/openflare-control/releases/download/v1.2.3/image-digests.txt',
      redirect: 'manual',
    },
    { url: 'https://release-assets.githubusercontent.com/release-asset', redirect: 'manual' },
  ])
})

test('canonical GitHub release downloads reject an off-host https redirect before requesting it', async () => {
  const redirect = redirectOnce('https://internal-https.example.test/redirect-target')
  await assert.rejects(
    fetchReleaseDownloadWithValidatedRedirects(
      redirect.fetchImpl,
      'https://github.com/becoolme/openflare-control/releases/download/v1.2.3/image-digests.txt',
      {},
      { label: 'release download' }
    ),
    /host allowlist/
  )
  assert.deepEqual(redirect.calls, [
    {
      url: 'https://github.com/becoolme/openflare-control/releases/download/v1.2.3/image-digests.txt',
      redirect: 'manual',
    },
  ])
})

test('operator mirror downloads may redirect within the exact configured host', async () => {
  const redirect = redirectOnce('https://mirror.example.test/releases/image-digests.txt')
  const response = await fetchReleaseDownloadWithValidatedRedirects(
    redirect.fetchImpl,
    'https://mirror.example.test/download/image-digests.txt',
    {},
    { label: 'release download' }
  )
  assert.equal(response.status, 200)
  assert.deepEqual(redirect.calls, [
    { url: 'https://mirror.example.test/download/image-digests.txt', redirect: 'manual' },
    { url: 'https://mirror.example.test/releases/image-digests.txt', redirect: 'manual' },
  ])
})

test('operator mirror downloads reject a cross-host https redirect before requesting it', async () => {
  const redirect = redirectOnce('https://object-store.example.test/image-digests.txt')
  await assert.rejects(
    fetchReleaseDownloadWithValidatedRedirects(
      redirect.fetchImpl,
      'https://mirror.example.test/download/image-digests.txt',
      {},
      { label: 'release download' }
    ),
    /host allowlist/
  )
  assert.deepEqual(redirect.calls, [
    { url: 'https://mirror.example.test/download/image-digests.txt', redirect: 'manual' },
  ])
})
