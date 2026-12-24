import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createPrivateNetworkPinnedLookup,
  normalizeHostname,
  privateNetworkOrPublicIp,
  resolvePrivateNetworkAddress,
  resolvesUnderPrivateNetworkPolicy,
} from '../lib/egressGuard.mjs'

/** @param {string[]} addresses */
function dnsAnswers(addresses) {
  return async () =>
    addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
}

test('private-network egress policy admits public and private unicast but not local or metadata ranges', () => {
  for (const address of [
    '8.8.8.8',
    '10.0.0.8',
    '100.64.0.1',
    '172.16.0.8',
    '192.168.0.8',
    'fd12::5',
  ]) {
    assert.equal(privateNetworkOrPublicIp(address), true, address)
  }
  for (const address of [
    '0.0.0.0',
    '127.0.0.1',
    '169.254.0.1',
    '169.254.169.254',
    '100.100.100.200',
    '192.0.2.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '::1',
    'fe80::1',
    'ff02::1',
    '2001:db8::1',
    'fd00:ec2::254',
  ]) {
    assert.equal(privateNetworkOrPublicIp(address), false, address)
  }
})

test('trailing root dots normalize before loopback rejection', async () => {
  for (const hostname of ['localhost.', 'localhost..']) {
    assert.equal(normalizeHostname(hostname), 'localhost')
    assert.equal(
      await resolvesUnderPrivateNetworkPolicy(hostname, dnsAnswers(['93.184.216.34'])),
      false,
      hostname
    )
  }
})

test('private-network resolution requires every DNS answer to pass the policy', async () => {
  assert.equal(
    await resolvesUnderPrivateNetworkPolicy('git.corp.internal', dnsAnswers(['10.0.0.8'])),
    true
  )
  assert.equal(
    await resolvesUnderPrivateNetworkPolicy(
      'git.example.test',
      dnsAnswers(['93.184.216.34', '127.0.0.1'])
    ),
    false
  )
  assert.equal(
    await resolvesUnderPrivateNetworkPolicy('git.example.test', dnsAnswers(['169.254.169.254'])),
    false
  )
  assert.equal(await resolvesUnderPrivateNetworkPolicy('10.0.0.8', dnsAnswers([])), true)
  assert.equal(await resolvesUnderPrivateNetworkPolicy('127.0.0.1', dnsAnswers([])), false)
  assert.equal(
    await resolvesUnderPrivateNetworkPolicy('localhost', dnsAnswers(['93.184.216.34'])),
    false
  )
  assert.equal(
    await resolvesUnderPrivateNetworkPolicy(
      'metadata.google.internal',
      dnsAnswers(['93.184.216.34'])
    ),
    false
  )
})

test('one vetted address is selected for connect-time pinning', async () => {
  assert.deepEqual(
    await resolvePrivateNetworkAddress(
      'git.example.test',
      dnsAnswers(['2001:db8::5', '10.0.0.8', '93.184.216.34'])
    ),
    null,
    'any blocked answer rejects the whole name'
  )
  assert.deepEqual(
    await resolvePrivateNetworkAddress(
      'git.example.test',
      dnsAnswers(['2606:4700:4700::1111', '10.0.0.8', 'fd12::5'])
    ),
    { address: '10.0.0.8', family: 4 },
    'IPv4 is preferred when the policy admits every answer'
  )
  assert.deepEqual(
    await resolvePrivateNetworkAddress('git.example.test', dnsAnswers(['fd12::5'])),
    { address: 'fd12::5', family: 6 }
  )
  assert.deepEqual(await resolvePrivateNetworkAddress('10.0.0.8', dnsAnswers([])), {
    address: '10.0.0.8',
    family: 4,
  })
  assert.equal(await resolvePrivateNetworkAddress('127.0.0.1', dnsAnswers([])), null)
  assert.equal(await resolvePrivateNetworkAddress('git.example.test', dnsAnswers([])), null)
  assert.equal(
    await resolvePrivateNetworkAddress('git.example.test', async () => {
      throw new Error('dns failure')
    }),
    null
  )
  assert.equal(await resolvePrivateNetworkAddress('localhost', dnsAnswers(['93.184.216.34'])), null)
})

test('private-network resolution times out instead of waiting for a blackholed resolver', async () => {
  const pendingLookup = /** @type {import('../lib/egressGuard.mjs').DnsLookup} */ (
    () => new Promise(() => {})
  )
  const outcome = await Promise.race([
    resolvePrivateNetworkAddress('git.example.test', pendingLookup, { timeoutMs: 5 }),
    new Promise((resolve) => setTimeout(() => resolve('still-waiting'), 250)),
  ])
  assert.equal(outcome, null)
})

test('private-network resolution observes caller cancellation', async () => {
  const pendingLookup = /** @type {import('../lib/egressGuard.mjs').DnsLookup} */ (
    () => new Promise(() => {})
  )
  const controller = new AbortController()
  controller.abort()
  const outcome = await Promise.race([
    resolvePrivateNetworkAddress('git.example.test', pendingLookup, {
      timeoutMs: 60_000,
      signal: controller.signal,
    }),
    new Promise((resolve) => setTimeout(() => resolve('still-waiting'), 250)),
  ])
  assert.equal(outcome, null)
})

/**
 * @param {import('../lib/egressGuard.mjs').PinnedLookup} lookup
 * @param {string} hostname
 */
function callPinnedLookup(lookup, hostname = 'git.example.test') {
  return new Promise((resolve) => {
    lookup(hostname, {}, (error, address, family) => {
      resolve({ error, address, family })
    })
  })
}

test('pinned lookup returns only vetted addresses under the private-network policy', async () => {
  const lookup = createPrivateNetworkPinnedLookup(
    dnsAnswers(['10.0.0.8', '93.184.216.34']),
    'forge status'
  )
  const allowed = await callPinnedLookup(lookup)
  assert.equal(allowed.error, null)
  assert.equal(allowed.address, '10.0.0.8')
  assert.equal(allowed.family, 4)
})

test('pinned lookup refuses loopback and metadata answers at connect time', async () => {
  for (const address of ['127.0.0.1', '169.254.169.254']) {
    const lookup = createPrivateNetworkPinnedLookup(dnsAnswers([address]), 'forge status')
    const result = await callPinnedLookup(lookup)
    assert.match(result.error?.message ?? '', /resolves to a blocked address/)
  }
})

test('pinned lookup preserves resolver errors and bounds resolution by its timeout', async () => {
  const resolverError = new Error('resolver service failed')
  const failing = createPrivateNetworkPinnedLookup(async () => {
    throw resolverError
  }, 'forge status')
  const failed = await callPinnedLookup(failing)
  assert.equal(failed.error, resolverError)

  const pendingLookup = /** @type {import('../lib/egressGuard.mjs').DnsLookup} */ (
    () => new Promise(() => {})
  )
  const timed = createPrivateNetworkPinnedLookup(pendingLookup, 'forge status', { timeoutMs: 5 })
  const outcome = await Promise.race([
    callPinnedLookup(timed),
    new Promise((resolve) => setTimeout(() => resolve('still-waiting'), 250)),
  ])
  assert.notEqual(outcome, 'still-waiting')
  assert.match(
    /** @type {{ error?: Error | null }} */ (outcome).error?.message ?? '',
    /DNS resolution timed out/
  )
})

test('pinned lookup checks IP literals directly without calling DNS', async () => {
  let calls = 0
  const lookup = createPrivateNetworkPinnedLookup(async () => {
    calls += 1
    return []
  }, 'forge status')
  const allowed = await callPinnedLookup(lookup, '10.0.0.8')
  assert.equal(allowed.error, null)
  assert.equal(allowed.address, '10.0.0.8')
  const blocked = await callPinnedLookup(lookup, '127.0.0.1')
  assert.match(blocked.error?.message ?? '', /IP literal is blocked/)
  assert.equal(calls, 0)
})
