import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CLOUDFLARE_EDGE_IPV4_CIDRS,
  CLOUDFLARE_EDGE_IPV6_CIDRS,
  fetchCloudflareEdgeCidrs,
  isPlainCidr,
} from '../lib/cloudflareDns.mjs'

// Independent copy of the published Cloudflare ranges: the pin in
// cloudflareDns.mjs must match this list, so a typo in either copy fails.
const EXPECTED_V4 = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
]
const EXPECTED_V6 = [
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
]
const fullV4 = () => `${EXPECTED_V4.join('\n')}\n`
const fullV6 = () => `${EXPECTED_V6.join('\n')}\n`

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

test('pinned edge ranges match the published Cloudflare ranges', () => {
  assert.deepEqual([...CLOUDFLARE_EDGE_IPV4_CIDRS], EXPECTED_V4)
  assert.deepEqual([...CLOUDFLARE_EDGE_IPV6_CIDRS], EXPECTED_V6)
})

test('fetchCloudflareEdgeCidrs returns the published ranges', async () => {
  const ranges = await fetchCloudflareEdgeCidrs(respond(`${fullV4()}\n`, fullV6()))
  assert.deepEqual(ranges, [...EXPECTED_V4, ...EXPECTED_V6])
})

test('fetchCloudflareEdgeCidrs reads a streamed range list within the cap', async () => {
  const ranges = await fetchCloudflareEdgeCidrs(streamed(fullV4(), fullV6()))
  assert.deepEqual(ranges, [...EXPECTED_V4, ...EXPECTED_V6])
})

test('fetchCloudflareEdgeCidrs normalizes uppercase IPv6 pinned ranges', async () => {
  const ranges = await fetchCloudflareEdgeCidrs(
    respond(fullV4(), `${EXPECTED_V6.map((cidr) => cidr.toUpperCase()).join('\n')}\n`)
  )
  assert.deepEqual(ranges, [...EXPECTED_V4, ...EXPECTED_V6])
})

test('fetchCloudflareEdgeCidrs refuses an attacker CIDR outside the pinned set', async () => {
  const attackerV4 = `${fullV4()}203.0.113.7/32\n`
  await assert.rejects(fetchCloudflareEdgeCidrs(respond(attackerV4, fullV6())), (error) => {
    assert.equal(error.code, 'E_CLOUDFLARE_UNAVAILABLE')
    assert.match(error.message, /outside the pinned expected Cloudflare range set/)
    assert.match(error.message, /203\.0\.113\.7\/32/)
    return true
  })
  const attackerV6 = `${fullV6()}2001:db8::1/128\n`
  await assert.rejects(fetchCloudflareEdgeCidrs(respond(fullV4(), attackerV6)), (error) => {
    assert.match(error.message, /outside the pinned expected Cloudflare range set/)
    return true
  })
})

test('fetchCloudflareEdgeCidrs refuses over-broad ranges below the prefix floors', async () => {
  const broadV4 = ['1.0.0.0/7', ...EXPECTED_V4.slice(1)].join('\n') + '\n'
  await assert.rejects(fetchCloudflareEdgeCidrs(respond(broadV4, fullV6())), (error) => {
    assert.match(error.message, /over-broad CIDR below the \/8 floor for IPv4/)
    return true
  })
  const broadV6 = ['2400:cb00::/15', ...EXPECTED_V6.slice(1)].join('\n') + '\n'
  await assert.rejects(fetchCloudflareEdgeCidrs(respond(fullV4(), broadV6)), (error) => {
    assert.match(error.message, /over-broad CIDR below the \/16 floor for IPv6/)
    return true
  })
})

test('fetchCloudflareEdgeCidrs refuses a truncated pinned set', async () => {
  await assert.rejects(
    fetchCloudflareEdgeCidrs(respond('104.16.0.0/13\n', '2400:cb00::/32\n')),
    (error) => {
      assert.match(error.message, /incomplete: got 1 IPv4 and 1 IPv6 pinned ranges/)
      return true
    }
  )
})

test('fetchCloudflareEdgeCidrs refuses a duplicate pinned range', async () => {
  const duplicatedV4 = `${fullV4()}${EXPECTED_V4[0]}\n`
  await assert.rejects(fetchCloudflareEdgeCidrs(respond(duplicatedV4, fullV6())), (error) => {
    assert.match(error.message, /duplicate CIDR line/)
    return true
  })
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
