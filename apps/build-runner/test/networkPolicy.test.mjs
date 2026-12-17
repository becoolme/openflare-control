import test from 'node:test'
import assert from 'node:assert/strict'
import { RunnerError } from 'openflare-runner-core'
import {
  BASE_DENY_CIDRS,
  buildEgressRuleset,
  buildNetworkCreateArguments,
  buildNetworkHolderName,
  buildNetworkHolderRunArguments,
  buildNetworkInspectArguments,
  buildNetworkName,
  buildNetworkRemoveArguments,
  buildNetworkRulesExecArguments,
  buildNetworkVerifyExecArguments,
  DEFAULT_DNS_SERVERS,
  isCloudMetadataAddress,
  isGloballyRoutableAddress,
  normalizeCidrs,
  parseCidr,
  parseDenyCidrs,
  parseDnsServers,
  parseNetworkGatewayAddresses,
  parseRegistryEndpoint,
  validateNetworkImage,
  verifyEgressRuleset,
  parseLocalRegistryInspect,
} from '../lib/networkPolicy.mjs'
import { BUILD_ID } from './helpers.mjs'

/** @param {unknown} error @param {string} code */
function isRunnerError(error, code) {
  return error instanceof RunnerError && error.code === code
}

test('the default policy covers every documented non-public range', () => {
  const ruleset = buildEgressRuleset()
  for (const cidr of normalizeCidrs([...BASE_DENY_CIDRS.v4, ...BASE_DENY_CIDRS.v6])) {
    assert.ok(ruleset.includes(cidr), `ruleset missing canonical ${cidr}`)
  }
  for (const address of ['169.254.169.254', '169.254.170.2', '100.100.100.200', 'fd00:ec2::254']) {
    assert.ok(ruleset.includes(address), `ruleset missing explicit metadata ${address}`)
  }
  for (const resolver of DEFAULT_DNS_SERVERS) {
    assert.ok(ruleset.includes(`ip daddr ${resolver}`) || ruleset.includes(`ip6 daddr ${resolver}`))
  }
  assert.match(ruleset, /policy drop/)
  assert.ok(ruleset.indexOf('policy drop') < ruleset.indexOf('    accept'))
})

test('an explicit public TCP allowlist replaces the broad public accept', () => {
  const strict = buildEgressRuleset({ publicTcpPorts: [443, 80, 443] })
  assert.ok(strict.includes('    tcp dport 80 accept'))
  assert.ok(strict.includes('    tcp dport 443 accept'))
  assert.equal(strict.includes('\n    accept\n'), false)
  assert.ok(
    strict.indexOf('    ip daddr @deny_v4 drop') < strict.indexOf('    tcp dport 80 accept')
  )
  assert.equal(buildEgressRuleset().includes('\n    accept\n'), true)
  for (const port of [0, 65_536, 1.5, Number.NaN]) {
    assert.throws(
      () => buildEgressRuleset({ publicTcpPorts: [port] }),
      (error) => isRunnerError(error, 'BUILD_NETWORK_POLICY_FAILED'),
      String(port)
    )
  }
})

test('operator deny ranges and the bridge gateway join the deny sets', () => {
  const ruleset = buildEgressRuleset({
    denyCidrs: ['203.0.113.0/24', '2001:db8:42::/48'],
    gatewayAddresses: ['198.51.100.1', '2001:db8:43::1'],
  })
  const v4Section = ruleset.slice(ruleset.indexOf('set deny_v4'), ruleset.indexOf('set deny_v6'))
  const v6Section = ruleset.slice(ruleset.indexOf('set deny_v6'), ruleset.indexOf('chain output'))
  assert.ok(v4Section.includes('203.0.113.0/24'))
  assert.ok(v4Section.includes('198.51.100.1/32'))
  assert.ok(v6Section.includes('2001:db8:42::/48'))
  assert.ok(v6Section.includes('2001:db8:43::1/128'))
})

test('overlapping ranges are normalized because nftables interval sets reject them', () => {
  assert.deepEqual(normalizeCidrs(['10.0.0.0/8', '10.1.0.0/16', '192.168.0.0/16', '10.0.0.0/8']), [
    '10.0.0.0/8',
    '192.168.0.0/16',
  ])
  assert.deepEqual(
    normalizeCidrs(['10.1.2.3/24', 'FD00:ABCD::1/64']),
    ['10.1.2.0/24', 'fd00:abcd::/64'],
    'host bits and IPv6 spelling are canonicalized before nft sees an interval set'
  )
  const ruleset = buildEgressRuleset({
    denyCidrs: ['10.1.0.0/16', '169.254.169.254/32', 'fd00:ec2::254/128'],
    gatewayAddresses: ['172.30.0.1'],
  })
  // The wider base ranges win; duplicated narrower entries must not appear.
  assert.equal(ruleset.match(/10\.1\.0\.0\/16/g), null)
  assert.equal(ruleset.match(/169\.254\.169\.254\/32/g), null)
})

test('resolver configuration is public-only and fail-closed', () => {
  assert.deepEqual(parseDnsServers('1.1.1.1, 8.8.8.8,1.1.1.1'), ['1.1.1.1', '8.8.8.8'])
  for (const address of [
    '127.0.0.1',
    '10.0.0.1',
    '169.254.169.254',
    '100.100.100.200',
    'fd00::1',
  ]) {
    assert.throws(
      () => parseDnsServers(address),
      (error) => isRunnerError(error, 'BUILD_NETWORK_POLICY_FAILED'),
      address
    )
  }
  assert.throws(
    () => parseDnsServers(''),
    (error) => isRunnerError(error, 'BUILD_NETWORK_POLICY_FAILED')
  )
  assert.throws(
    () => parseDnsServers('not-an-ip'),
    (error) => isRunnerError(error, 'BUILD_NETWORK_POLICY_FAILED')
  )
  assert.equal(isGloballyRoutableAddress('1.1.1.1'), true)
  assert.equal(isGloballyRoutableAddress('2606:4700:4700::1111'), true)
  assert.equal(isGloballyRoutableAddress('192.168.1.1'), false)
  assert.equal(isGloballyRoutableAddress('fd00:ec2::254'), false)
  assert.equal(isGloballyRoutableAddress('::ffff:169.254.169.254'), false)
  assert.equal(isGloballyRoutableAddress('64:ff9b::a9fe:a9fe'), false)
  assert.equal(isCloudMetadataAddress('fd00:ec2::254'), true)
  assert.equal(isCloudMetadataAddress('169.254.170.2'), true)
})

test('the registry endpoint parses host and optional port with a 443 default', () => {
  assert.deepEqual(parseRegistryEndpoint('registry.example.com'), {
    hostname: 'registry.example.com',
    port: 443,
  })
  assert.deepEqual(parseRegistryEndpoint('registry.example.test:5000'), {
    hostname: 'registry.example.test',
    port: 5000,
  })
  assert.deepEqual(parseRegistryEndpoint('203.0.113.10:5000'), {
    hostname: '203.0.113.10',
    port: 5000,
  })
  for (const value of ['', 'registry.example.com:0', 'registry.example.com:99999', 'bad host']) {
    assert.throws(
      () => parseRegistryEndpoint(value),
      (error) => isRunnerError(error, 'BUILD_NETWORK_POLICY_FAILED'),
      value
    )
  }
})

test('the registry exception allows exactly the resolved host port before the deny sets', () => {
  const ruleset = buildEgressRuleset({
    allowTcp: [
      { address: '172.31.42.9', port: 5000 },
      { address: '2001:db8::9', port: 443 },
    ],
  })
  const v4Allow = '    tcp dport 5000 ip daddr 172.31.42.9 accept'
  const v6Allow = '    tcp dport 443 ip6 daddr 2001:db8::9 accept'
  assert.ok(ruleset.includes(v4Allow), ruleset)
  assert.ok(ruleset.includes(v6Allow), ruleset)
  // The exception must win over the private-range drop that follows it.
  assert.ok(ruleset.indexOf(v4Allow) < ruleset.indexOf('    ip daddr @deny_v4 drop'))
  assert.ok(ruleset.indexOf(v6Allow) < ruleset.indexOf('    ip6 daddr @deny_v6 drop'))
  // Nothing else opens: metadata and plane-range destinations stay dropped.
  assert.ok(
    ruleset.includes('    ip daddr { 169.254.169.254, 169.254.170.2, 100.100.100.200 } drop')
  )
})

test('the registry exception refuses metadata, loopback and invalid endpoints', () => {
  for (const entry of [
    { address: '169.254.169.254', port: 443 },
    { address: '100.100.100.200', port: 80 },
    { address: 'fd00:ec2::254', port: 443 },
    { address: '127.0.0.1', port: 5000 },
    { address: '::1', port: 443 },
    { address: 'not-an-ip', port: 443 },
    { address: '203.0.113.10', port: 0 },
    { address: '203.0.113.10', port: 70_000 },
  ]) {
    assert.throws(
      () => buildEgressRuleset({ allowTcp: [entry] }),
      (error) => isRunnerError(error, 'BUILD_NETWORK_POLICY_FAILED'),
      JSON.stringify(entry)
    )
  }
})

test('operator deny ranges must be valid CIDRs', () => {
  assert.deepEqual(parseDenyCidrs('10.42.0.0/16,fd00:1234::/64'), [
    '10.42.0.0/16',
    'fd00:1234::/64',
  ])
  for (const value of ['10.0.0.0', '10.0.0.0/33', 'not-a-cidr', 'fd00::/129']) {
    assert.throws(
      () => parseDenyCidrs(value),
      (error) => isRunnerError(error, 'BUILD_NETWORK_POLICY_FAILED'),
      value
    )
  }
})

test('the bridge inspect parser reads IPv4 and IPv6 gateways', () => {
  assert.deepEqual(
    parseNetworkGatewayAddresses(
      JSON.stringify([
        { Subnet: '172.30.0.0/24', Gateway: '172.30.0.1' },
        { Subnet: 'fd00:30::/64', Gateway: 'fd00:30::1' },
      ])
    ),
    ['172.30.0.1', 'fd00:30::1']
  )
  // Docker 28 omits an auto-assigned Gateway; the bridge owns subnet + 1.
  assert.deepEqual(
    parseNetworkGatewayAddresses(
      JSON.stringify([
        { Subnet: '198.51.100.0/24' },
        { Subnet: '172.18.5.0/23' },
        { Subnet: 'fd00:30::/64' },
      ])
    ),
    ['198.51.100.1', '172.18.4.1', 'fd00:30:0:0:0:0:0:1']
  )
  for (const output of [
    'not json',
    JSON.stringify([{ Subnet: 'garbage' }]),
    JSON.stringify([{ Subnet: '10.0.0.1/32' }]),
    JSON.stringify([{ Subnet: '198.51.100.0/24', Gateway: 'garbage' }]),
    JSON.stringify([null]),
  ]) {
    assert.throws(
      () => parseNetworkGatewayAddresses(output),
      (error) => isRunnerError(error, 'BUILD_NETWORK_POLICY_FAILED'),
      output
    )
  }
})

test('network names derive only from the hex build id', () => {
  assert.match(buildNetworkName(BUILD_ID), /^ofbn-[0-9a-f]{24}$/)
  assert.match(buildNetworkHolderName(BUILD_ID), /^ofnh-[0-9a-f]{24}$/)
  assert.throws(
    () => buildNetworkName('bld_not-hex'),
    (error) => isRunnerError(error, 'BUILD_NETWORK_POLICY_FAILED')
  )
})

test('the holder image must be a concrete image reference', () => {
  assert.equal(validateNetworkImage('openflare-build-runner:test'), 'openflare-build-runner:test')
  assert.equal(validateNetworkImage(`sha256:${'a'.repeat(64)}`), `sha256:${'a'.repeat(64)}`)
  for (const image of ['', '-bad', 'bad image', 'a/b\nc']) {
    assert.throws(
      () => validateNetworkImage(image),
      (error) => isRunnerError(error, 'BUILD_NETWORK_POLICY_FAILED'),
      image
    )
  }
})

test('holder and network argv carry no shell, host mount or build credential', () => {
  const networkName = buildNetworkName(BUILD_ID)
  const holderName = buildNetworkHolderName(BUILD_ID)
  const network = buildNetworkCreateArguments({
    networkName,
    buildId: BUILD_ID,
    runnerId: 'runner-a',
  })
  assert.deepEqual(network, [
    'network',
    'create',
    '--driver',
    'bridge',
    '--label',
    'openflare.component=image-build-network',
    '--label',
    `openflare.build=${BUILD_ID}`,
    '--label',
    'openflare.runner=runner-a',
    '--opt',
    'com.docker.network.bridge.enable_icc=false',
    networkName,
  ])
  const holder = buildNetworkHolderRunArguments({
    holderName,
    image: 'openflare-build-runner:test',
    networkName,
    buildId: BUILD_ID,
    runnerId: 'runner-a',
  })
  const serialized = holder.join('\n')
  for (const forbidden of [
    '--privileged',
    '--mount',
    '--volume',
    'docker.sock',
    '--network=host',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `holder argv contains ${forbidden}`)
  }
  assert.ok(holder.includes('--cap-drop=ALL'))
  assert.ok(holder.includes('--cap-add=NET_ADMIN'))
  assert.ok(holder.includes('--user=0:0'))
  assert.ok(holder.includes('--read-only'))
  assert.deepEqual(buildNetworkInspectArguments(networkName), [
    'network',
    'inspect',
    '--format',
    '{{json .IPAM.Config}}',
    networkName,
  ])
  assert.deepEqual(buildNetworkRulesExecArguments(holderName), [
    'exec',
    '-i',
    holderName,
    'nft',
    '-f',
    '-',
  ])
  assert.deepEqual(buildNetworkVerifyExecArguments(holderName), [
    'exec',
    holderName,
    'nft',
    'list',
    'table',
    'inet',
    'openflare_build',
  ])
  assert.deepEqual(buildNetworkRemoveArguments(networkName), ['network', 'rm', networkName])
})

test('the ruleset readback check validates canonical content and accept ordering', () => {
  const readback = `table inet openflare_build {
	set deny_v4 {
		type ipv4_addr
		flags interval
		elements = { 0.0.0.0/8, 10.0.0.0/8,
			     100.64.0.0/10, 127.0.0.0/8,
			     169.254.0.0/16, 172.16.0.0/12,
			     192.168.0.0/16, 198.51.100.1,
			     203.0.113.0/24, 224.0.0.0/4,
			     240.0.0.0/4 }
	}
	set deny_v6 {
		type ipv6_addr
		flags interval
		elements = { ::, ::1, ::ffff:0.0.0.0/96,
			     64:ff9b::/96, fc00::/7,
			     fe80::/10, ff00::/8 }
	}
	chain output {
		type filter hook output priority filter; policy drop;
		ct state established,related accept
		ip daddr 127.0.0.11 accept
		udp dport 53 ip daddr 1.1.1.1 accept
		tcp dport 53 ip daddr 1.1.1.1 accept
		ip daddr { 100.100.100.200, 169.254.169.254, 169.254.170.2 } drop
		ip6 daddr fd00:ec2::254 drop
		udp dport 53 drop
		tcp dport 53 drop
		ip daddr @deny_v4 drop
		ip6 daddr @deny_v6 drop
		accept
	}
}
`
  const expectations = {
    resolvers: ['1.1.1.1'],
    denyCidrs: ['203.0.113.0/24'],
    gatewayAddresses: ['198.51.100.1'],
  }
  assert.equal(verifyEgressRuleset(readback, expectations), true)
  assert.equal(verifyEgressRuleset(readback.replace('198.51.100.1,', ''), expectations), false)
  const deniedRangeOnlyOutsideSet = readback
    .replace('198.51.100.1,', '')
    .replace(
      '\tchain output {',
      '\tchain decoy {\n\t\tip daddr 198.51.100.1 drop\n\t}\n\tchain output {'
    )
  assert.equal(
    verifyEgressRuleset(deniedRangeOnlyOutsideSet, expectations),
    false,
    'a denied address outside the deny set must not satisfy set membership'
  )
  assert.equal(verifyEgressRuleset(readback, { ...expectations, resolvers: ['8.8.8.8'] }), false)
  assert.equal(verifyEgressRuleset(readback, { ...expectations, publicTcpPorts: [80, 443] }), false)
  assert.equal(verifyEgressRuleset(readback.replace('\n\t\taccept\n', '\n'), expectations), false)
  assert.equal(
    verifyEgressRuleset(
      readback.replace(
        '\n\t\tudp dport 53 drop\n\t\ttcp dport 53 drop\n\t\tip daddr @deny_v4 drop\n\t\tip6 daddr @deny_v6 drop\n\t\taccept\n',
        '\n\t\taccept\n\t\tudp dport 53 drop\n\t\ttcp dport 53 drop\n\t\tip daddr @deny_v4 drop\n\t\tip6 daddr @deny_v6 drop\n'
      ),
      expectations
    ),
    false,
    'a broad accept before the deny boundary must not verify'
  )
  const resolverRules =
    '\t\tudp dport 53 ip daddr 1.1.1.1 accept\n\t\ttcp dport 53 ip daddr 1.1.1.1 accept\n'
  const resolverAfterDrop = readback
    .replace(resolverRules, '')
    .replace('\n\t\tudp dport 53 drop\n', `\n\t\tudp dport 53 drop\n${resolverRules}`)
  assert.equal(
    verifyEgressRuleset(resolverAfterDrop, expectations),
    false,
    'resolver exceptions after the first drop must not verify'
  )
  assert.equal(
    verifyEgressRuleset(readback.replace('203.0.113.0/24', '203.0.113.0'), expectations),
    false,
    'a bare non-host CIDR address must not satisfy the range readback'
  )
  const conditionalMetadataDrop = readback.replace(
    'ip daddr { 100.100.100.200, 169.254.169.254, 169.254.170.2 } drop',
    'ip daddr { 100.100.100.200, 169.254.169.254, 169.254.170.2 } tcp dport 80 drop'
  )
  assert.equal(
    verifyEgressRuleset(conditionalMetadataDrop, expectations),
    false,
    'a port-narrowed metadata drop must not satisfy the full metadata deny'
  )
  const restricted = readback.replace(
    '\n\t\taccept\n',
    '\n\t\ttcp dport 80 accept\n\t\ttcp dport 443 accept\n'
  )
  assert.equal(
    verifyEgressRuleset(restricted, { ...expectations, publicTcpPorts: [80, 443] }),
    true
  )
  assert.equal(verifyEgressRuleset(restricted, { ...expectations, publicTcpPorts: [80] }), false)
  const restrictedBroadBypass = restricted.replace(
    '\n\t\tudp dport 53 drop\n',
    '\n\t\taccept\n\t\tudp dport 53 drop\n'
  )
  assert.equal(
    verifyEgressRuleset(restrictedBroadBypass, { ...expectations, publicTcpPorts: [80, 443] }),
    false,
    'a broad accept anywhere in a port-restricted policy must not verify'
  )
  const restrictedExtraAccept = restricted.replace(
    '\n\t\ttcp dport 443 accept\n',
    '\n\t\ttcp dport 443 accept\n\t\ttcp dport 8443 accept\n'
  )
  assert.equal(
    verifyEgressRuleset(restrictedExtraAccept, { ...expectations, publicTcpPorts: [80, 443] }),
    false,
    'an extra TCP accept beyond the pinned public ports must not verify'
  )
  const restrictedDuplicateBeforeDrops = restricted.replace(
    '\n\t\tudp dport 53 drop\n',
    '\n\t\ttcp dport 80 accept\n\t\tudp dport 53 drop\n'
  )
  assert.equal(
    verifyEgressRuleset(restrictedDuplicateBeforeDrops, {
      ...expectations,
      publicTcpPorts: [80, 443],
    }),
    false,
    'a duplicated port accept before the deny boundary must not verify'
  )
  assert.equal(verifyEgressRuleset('', expectations), false)
  assert.equal(
    verifyEgressRuleset(buildEgressRuleset()),
    true,
    'omitting expectations still validates the default ruleset shape and resolvers'
  )
  const privateGatewayExpectations = {
    resolvers: ['1.1.1.1'],
    gatewayAddresses: ['172.18.0.1'],
  }
  assert.equal(
    verifyEgressRuleset(buildEgressRuleset(privateGatewayExpectations), privateGatewayExpectations),
    true,
    'a private Docker gateway is already covered by the base RFC1918 deny range after normalization'
  )
  assert.equal(verifyEgressRuleset('table inet other { }', expectations), false)
  assert.equal(
    verifyEgressRuleset('table inet openflare_build { policy accept; }', expectations),
    false
  )
})

test('CIDR parsing handles IPv4, IPv6 and embedded IPv4', () => {
  assert.deepEqual(parseCidr('10.0.0.0/8'), {
    version: 4,
    start: 0x0a000000n,
    end: 0x0affffffn,
    prefix: 8,
    text: '10.0.0.0/8',
  })
  assert.equal(parseCidr('fd00:ec2::254/128').version, 6)
  assert.equal(parseCidr('::ffff:169.254.169.254/128').version, 6)
  assert.throws(
    () => parseCidr('10.0.0.0/33'),
    (error) => isRunnerError(error, 'BUILD_NETWORK_POLICY_FAILED')
  )
})

test('the build bridge allows peers only when the local registry is attached', () => {
  const base = { networkName: 'ofbn-x', buildId: BUILD_ID, runnerId: 'runner-a' }
  assert.ok(
    buildNetworkCreateArguments(base).includes('com.docker.network.bridge.enable_icc=false')
  )
  assert.ok(
    buildNetworkCreateArguments({ ...base, allowRegistryPeer: true }).includes(
      'com.docker.network.bridge.enable_icc=true'
    )
  )
})

test('local registry inspect output parses per-network addresses and rejects malformed lines', () => {
  const id = 'd'.repeat(64)
  const [container] = parseLocalRegistryInspect(
    `${id} ${JSON.stringify({
      builds: { IPAddress: '172.22.0.2', GlobalIPv6Address: '' },
      'ofbn-x': { IPAddress: '10.89.0.3', GlobalIPv6Address: 'fd00::3' },
    })}\n`
  )
  assert.equal(container.id, id)
  assert.deepEqual(container.networks.get('builds'), ['172.22.0.2'])
  assert.deepEqual(container.networks.get('ofbn-x'), ['10.89.0.3', 'fd00::3'])
  assert.deepEqual(parseLocalRegistryInspect('\n'), [])
  for (const bad of ['short {}', `${id} {not json`]) {
    assert.throws(
      () => parseLocalRegistryInspect(bad),
      (error) => error instanceof RunnerError && error.code === 'BUILD_NETWORK_POLICY_FAILED'
    )
  }
})
