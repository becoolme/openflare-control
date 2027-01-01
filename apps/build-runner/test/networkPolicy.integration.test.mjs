// Real build-network matrix: a fake metadata service, a fake plane-internal
// service and a fake public endpoint on real Docker bridges. The build
// network and the nftables chain come from the production module; the probe
// runs in the same network namespace BuildKit receives.
//
// Gated because it needs a Linux Docker daemon able to create bridges and
// NET_ADMIN helper containers. The release matrix sets
// OF_BUILD_NETWORK_INTEGRATION=1.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import {
  buildEgressRuleset,
  buildNetworkCreateArguments,
  buildNetworkHolderName,
  buildNetworkHolderRunArguments,
  buildNetworkInspectArguments,
  buildNetworkName,
  buildNetworkRulesExecArguments,
  buildNetworkVerifyExecArguments,
  parseNetworkGatewayAddresses,
  verifyEgressRuleset,
} from '../lib/networkPolicy.mjs'

const here = decodeURIComponent(new URL('.', import.meta.url).pathname)
const helperImage =
  process.env.OF_BUILD_NETWORK_HELPER_IMAGE ?? 'openflare-build-network-helper:test'
const enabled = process.env.OF_BUILD_NETWORK_INTEGRATION === '1'
const skip = enabled ? false : 'OF_BUILD_NETWORK_INTEGRATION is not set'

let sequence = 0

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{input?: string, timeoutMs?: number}} [options]
 * @returns {Promise<string>}
 */
function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      reject(new Error(`${command} timed out`))
    }, options.timeoutMs ?? 60_000)
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) resolve(stdout)
      else reject(new Error(`${command} ${args[0]} failed (${code}): ${stderr || stdout}`))
    })
    if (options.input !== undefined && child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(options.input)
    }
  })
}

/** @param {string[]} args @param {{input?: string, timeoutMs?: number}} [options] */
function docker(args, options = {}) {
  return run('docker', args, options)
}

/** @param {string} name */
async function removeContainer(name) {
  try {
    await docker(['rm', '--force', name], { timeoutMs: 20_000 })
  } catch {
    // Already gone.
  }
}

/** @param {string} name */
async function removeNetwork(name) {
  try {
    await docker(['network', 'rm', name], { timeoutMs: 20_000 })
  } catch {
    // Already gone or never created.
  }
}

const SERVICE_SCRIPT = `
const http = require('node:http')
const dgram = require('node:dgram')
http.createServer((req, res) => res.end('ok')).listen(80)
const server = dgram.createSocket('udp4')
server.on('message', (message, remote) => {
  if (message.length < 17) return
  const question = message.subarray(12)
  const response = Buffer.alloc(12 + question.length + 16)
  message.copy(response, 0, 0, 2)
  response.writeUInt16BE(0x8180, 2)
  response.writeUInt16BE(1, 4)
  response.writeUInt16BE(1, 6)
  question.copy(response, 12)
  const answer = 12 + question.length
  response.writeUInt16BE(0xc00c, answer)
  response.writeUInt16BE(1, answer + 2)
  response.writeUInt16BE(1, answer + 4)
  response.writeUInt32BE(0, answer + 6)
  response.writeUInt16BE(4, answer + 10)
  response[answer + 12] = 169
  response[answer + 13] = 254
  response[answer + 14] = 169
  response[answer + 15] = 254
  server.send(response, remote.port, remote.address)
})
server.bind(53)
`

const PROBE_SCRIPT = `
const http = require('node:http')
const dns = require('node:dns').promises
const publicIp = process.argv[1]
const gateway = process.argv[2]
function reach(host, port = 80, timeout = 1200) {
  return new Promise((resolve) => {
    const request = http.get({ host, port, timeout }, (response) => {
      response.resume()
      response.on('end', () => resolve(true))
    })
    request.on('timeout', () => {
      request.destroy()
      resolve(false)
    })
    request.on('error', () => resolve(false))
  })
}
function dnsQuery(server) {
  return new Promise((resolve) => {
    const resolver = new dns.Resolver()
    resolver.setServers([server])
    const timer = setTimeout(() => resolve(false), 1500)
    resolver.resolve4('rebind.test').then(
      () => {
        clearTimeout(timer)
        resolve(true)
      },
      () => {
        clearTimeout(timer)
        resolve(false)
      }
    )
  })
}
;(async () => {
  const resolver = new dns.Resolver()
  resolver.setServers([publicIp])
  let rebindAddress = null
  try {
    rebindAddress = (await resolver.resolve4('rebind.test'))[0] ?? null
  } catch {
    rebindAddress = null
  }
  const result = {
    public: await reach(publicIp),
    metadata: await reach('169.254.169.254'),
    metadataAlternate: await reach('169.254.170.2'),
    alibabaMetadata: await reach('100.100.100.200'),
    internal: await reach('10.20.30.5'),
    gateway: await reach(gateway),
    loopback: await reach('127.0.0.1'),
    rebindResolved: rebindAddress,
    rebind: rebindAddress === '169.254.169.254' ? await reach(rebindAddress) : false,
    allowedDns: await dnsQuery(publicIp),
    forbiddenDns: await dnsQuery(gateway),
  }
  process.stdout.write(JSON.stringify(result))
})()
`

test('real build network blocks metadata, private ranges and DNS rebinding', { skip }, async () => {
  sequence += 1
  const suffix = `${process.pid}-${Date.now()}-${sequence}`
  const buildId = `bld_${suffix
    .replace(/[^0-9a-f]/g, '')
    .padEnd(24, '0')
    .slice(0, 24)}`
  const networkName = buildNetworkName(buildId)
  const holderName = buildNetworkHolderName(buildId)
  const publicNetwork = `ofbn-it-public-net-${suffix}`
  const metaNetwork = `ofbn-it-meta-${suffix}`
  const internalNetwork = `ofbn-it-internal-${suffix}`
  const publicService = `ofbn-it-public-${suffix}`
  const metaService = `ofbn-it-metadata-${suffix}`
  const internalService = `ofbn-it-plane-${suffix}`

  try {
    await docker(['build', '-t', helperImage, join(here, 'network')], { timeoutMs: 300_000 })

    // The production argv, unmodified: Docker picks the subnet. The build
    // network sets enable_icc=false, so peers on it cannot reach each other
    // (Docker 28 enforces that); the allowed public endpoint therefore lives on
    // its own network that the holder joins, like the metadata/internal ones.
    const createArgs = buildNetworkCreateArguments({
      networkName,
      buildId,
      runnerId: 'integration',
    })
    await docker(createArgs)
    const networkConfig = JSON.parse(await docker(buildNetworkInspectArguments(networkName)))
    // Same parser the runner uses: Docker 28 omits Gateway from IPAM.Config.
    const gateway = parseNetworkGatewayAddresses(JSON.stringify(networkConfig)).find((address) =>
      address.includes('.')
    )
    assert.ok(gateway, 'build network gateway missing')
    const publicIp = '198.51.100.10'

    await docker([
      'network',
      'create',
      '--driver',
      'bridge',
      '--subnet',
      '198.51.100.0/24',
      publicNetwork,
    ])
    await docker([
      'network',
      'create',
      '--driver',
      'bridge',
      '--subnet',
      '169.254.169.0/24',
      metaNetwork,
    ])
    await docker([
      'network',
      'create',
      '--driver',
      'bridge',
      '--subnet',
      '10.20.30.0/24',
      internalNetwork,
    ])

    await docker([
      'run',
      '-d',
      '--name',
      publicService,
      `--network=${publicNetwork}`,
      '--ip',
      publicIp,
      '--entrypoint',
      'node',
      helperImage,
      '-e',
      SERVICE_SCRIPT,
    ])
    await docker([
      'run',
      '-d',
      '--name',
      metaService,
      `--network=${metaNetwork}`,
      '--ip',
      '169.254.169.254',
      '--entrypoint',
      'node',
      helperImage,
      '-e',
      SERVICE_SCRIPT,
    ])
    await docker([
      'run',
      '-d',
      '--name',
      internalService,
      `--network=${internalNetwork}`,
      '--ip',
      '10.20.30.5',
      '--entrypoint',
      'node',
      helperImage,
      '-e',
      SERVICE_SCRIPT,
    ])

    await docker(
      buildNetworkHolderRunArguments({
        holderName,
        image: helperImage,
        networkName,
        buildId,
        runnerId: 'integration',
      })
    )
    await docker(['network', 'connect', '--ip', '198.51.100.2', publicNetwork, holderName])
    await docker(['network', 'connect', '--ip', '169.254.169.2', metaNetwork, holderName])
    await docker(['network', 'connect', '--ip', '10.20.30.2', internalNetwork, holderName])

    const ruleset = buildEgressRuleset({
      resolvers: [publicIp],
      gatewayAddresses: [gateway],
    })
    await docker(buildNetworkRulesExecArguments(holderName), { input: ruleset })
    const readback = await docker(buildNetworkVerifyExecArguments(holderName))
    assert.equal(
      verifyEgressRuleset(readback, { resolvers: [publicIp], gatewayAddresses: [gateway] }),
      true
    )

    const output = await docker([
      'run',
      '--rm',
      `--network=container:${holderName}`,
      '--entrypoint',
      'node',
      helperImage,
      '-e',
      PROBE_SCRIPT,
      publicIp,
      gateway,
    ])
    const result = JSON.parse(output)
    assert.equal(result.public, true, 'allowed public endpoint must work')
    assert.equal(result.metadata, false, '169.254.169.254 must be unreachable')
    assert.equal(result.metadataAlternate, false, '169.254.170.2 must be unreachable')
    assert.equal(result.alibabaMetadata, false, '100.100.100.200 must be unreachable')
    assert.equal(result.internal, false, 'plane-internal address must be unreachable')
    assert.equal(result.gateway, false, 'bridge gateway must be unreachable')
    assert.equal(result.loopback, false, 'loopback must be unreachable')
    assert.equal(result.rebindResolved, '169.254.169.254')
    assert.equal(result.rebind, false, 'a DNS name resolving to metadata must be dropped')
    assert.equal(result.allowedDns, true, 'the configured public resolver must answer')
    assert.equal(result.forbiddenDns, false, 'DNS to the bridge gateway must be dropped')
  } finally {
    await removeContainer(holderName)
    await removeContainer(publicService)
    await removeContainer(metaService)
    await removeContainer(internalService)
    await removeNetwork(networkName)
    await removeNetwork(publicNetwork)
    await removeNetwork(metaNetwork)
    await removeNetwork(internalNetwork)
    try {
      await docker(['image', 'rm', '--force', helperImage], { timeoutMs: 30_000 })
    } catch {
      // Another concurrent run may still be using it.
    }
  }
})
