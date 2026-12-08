import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchCloudflareEdgeCidrs, isPlainCidr } from '../lib/cloudflareDns.mjs'

const respond = (v4, v6) => async (url) => ({
  ok: true,
  status: 200,
  text: async () => (url.includes('ips-v4') ? v4 : v6),
})

const streamed = (v4, v6) => async (url) => new Response(url.includes('ips-v4') ? v4 : v6)

function oversizedStream({ chunkBytes, chunks }) {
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

test('isPlainCidr accepts bare CIDRs only', () => {
  for (const ok of ['104.16.0.0/13', '1.1.1.0/24', '2400:cb00::/32', '2a06:98c0::/29']) {
    assert.equal(isPlainCidr(ok), true, ok)
  }
  for (const bad of [
    '1.1.1.0/24;$(id>/tmp/p)',
    '1.1.1.0/24 2.2.2.0/24',
    '1.1.1.0',
    '300.1.1.0/24',
    '1.1.1.0/33',
    '`id`',
    '::/129',
    'abc/24',
  ]) {
    assert.equal(isPlainCidr(bad), false, bad)
  }
})

test('fetchCloudflareEdgeCidrs returns the published ranges', async () => {
  const ranges = await fetchCloudflareEdgeCidrs(respond('104.16.0.0/13\n\n', '2400:cb00::/32\n'))
  assert.deepEqual(ranges, ['104.16.0.0/13', '2400:cb00::/32'])
})

test('fetchCloudflareEdgeCidrs reads a streamed range list within the cap', async () => {
  const ranges = await fetchCloudflareEdgeCidrs(streamed('104.16.0.0/13\n', '2400:cb00::/32\n'))
  assert.deepEqual(ranges, ['104.16.0.0/13', '2400:cb00::/32'])
})

test('fetchCloudflareEdgeCidrs rejects an oversized streamed range list without buffering it', async () => {
  const body = oversizedStream({ chunkBytes: 64 * 1024, chunks: 1000 })
  await assert.rejects(
    fetchCloudflareEdgeCidrs(async () => body.response),
    (error) => {
      assert.equal(error.code, 'E_CLOUDFLARE_UNAVAILABLE')
      assert.match(error.message, /exceeded the 1048576 byte response limit/)
      return true
    }
  )
  // 1 MiB cap / 64 KiB chunks; the stream may pre-pull one chunk but the
  // remaining chunks are never read.
  assert.ok(body.pulls() <= 19, `pulled ${body.pulls()} chunks`)
})

test('fetchCloudflareEdgeCidrs rejects a response line that is not a plain CIDR', async () => {
  await assert.rejects(
    fetchCloudflareEdgeCidrs(
      respond('104.16.0.0/13\n1.1.1.0/24;$(id>/tmp/p)\n', '2400:cb00::/32\n')
    ),
    (error) => {
      assert.match(String(error.code ?? error.message), /E_CLOUDFLARE_UNAVAILABLE|malformed/)
      assert.doesNotMatch(error.message, /\$\(id/)
      return true
    }
  )
})
