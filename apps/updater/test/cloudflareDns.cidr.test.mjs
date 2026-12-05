import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchCloudflareEdgeCidrs, isPlainCidr } from '../lib/cloudflareDns.mjs'

const respond = (v4, v6) => async (url) => ({
  ok: true,
  status: 200,
  text: async () => (url.includes('ips-v4') ? v4 : v6),
})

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
