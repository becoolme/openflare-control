// Real git-build network matrix: repository-controlled commands run in the
// production holder-shared namespace on real Docker bridges. Fake public,
// metadata and plane-internal services prove which destinations cross the
// nftables boundary.
//
// Gated because it needs a Linux Docker daemon able to create bridges and
// NET_ADMIN helper containers. The release matrix sets
// OF_GIT_BUILD_NETWORK_INTEGRATION=1.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseNetworkGatewayAddresses, Redactor, SpawnProcessRunner } from 'openflare-runner-core'
import { DockerBuildExecutor } from '../lib/dockerBuild.mjs'
import { testJob } from './helpers.mjs'

const here = decodeURIComponent(new URL('.', import.meta.url).pathname)
const helperImage =
  process.env.OF_GIT_BUILD_NETWORK_HELPER_IMAGE ?? 'openflare-git-network-helper:test'
const enabled = process.env.OF_GIT_BUILD_NETWORK_INTEGRATION === '1'
const skip = enabled ? false : 'OF_GIT_BUILD_NETWORK_INTEGRATION is not set'
const hostProcesses = new SpawnProcessRunner()

/**
 * @param {string[]} args
 * @param {{input?: string, timeoutMs?: number}} [options]
 * @returns {Promise<string>}
 */
async function docker(args, options = {}) {
  const result = await hostProcesses.run('docker', args, {
    timeoutMs: options.timeoutMs ?? 60_000,
    maxOutputBytes: 1024 * 1024,
    stdin: options.input,
  })
  if (result.timedOut) throw new Error(`docker ${args[0]} timed out`)
  if (result.code !== 0) {
    throw new Error(`docker ${args[0]} failed (${result.code}): ${result.stderr || result.stdout}`)
  }
  return result.stdout
}

/**
 * Wait until a fixture container reports that its HTTP listeners and DNS
 * socket are bound.
 *
 * `docker run -d` returns as soon as the container starts, so the fixture
 * process may still be binding port 53 when the probe asks the system
 * resolver for `public.test`. That race shows up as a spurious
 * `publicHostname80: false` — the DNS answer never arrives because nothing
 * was listening yet — which is why readiness is awaited explicitly here
 * instead of retried later.
 *
 * @param {string} name
 */
async function waitForFixtures(name) {
  const deadline = Date.now() + 15_000
  let lastLogs = ''
  while (Date.now() < deadline) {
    lastLogs = await docker(['logs', name], { timeoutMs: 10_000 })
    if (lastLogs.includes('FIXTURES_READY')) return
    if (lastLogs.includes('FIXTURES_FAILED')) {
      throw new Error(`fixture ${name} failed to start: ${lastLogs.trim()}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`fixture ${name} did not become ready in time: ${lastLogs.trim()}`)
}

/** @param {string[]} args */
async function removeDocker(args) {
  try {
    await docker(args, { timeoutMs: 20_000 })
  } catch {
    // Already gone or never created.
  }
}

const SERVICE_SCRIPT = `
const http = require('node:http')
const dgram = require('node:dgram')
const bindHost = process.env.SERVICE_BIND_HOST || null
const ports = (process.env.SERVICE_PORTS || '80,443,8080').split(',').map(Number)
const listening = []
for (const port of ports) {
  listening.push(
    new Promise((resolve, reject) => {
      const listener = http.createServer((req, res) => res.end('ok'))
      listener.once('error', reject)
      if (bindHost) listener.listen(port, bindHost, resolve)
      else listener.listen(port, resolve)
    })
  )
}
const server = dgram.createSocket('udp4')
function questionName(question) {
  const labels = []
  let offset = 0
  while (offset < question.length) {
    const length = question[offset]
    if (length === 0) break
    if (length > 63) return ''
    offset += 1
    labels.push(question.subarray(offset, offset + length).toString())
    offset += length
  }
  return labels.join('.').toLowerCase()
}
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
  const answerIp =
    questionName(question) === 'rebind.test' ? [169, 254, 169, 254] : [198, 51, 100, 10]
  response[answer + 12] = answerIp[0]
  response[answer + 13] = answerIp[1]
  response[answer + 14] = answerIp[2]
  response[answer + 15] = answerIp[3]
  server.send(response, remote.port, remote.address)
})
if (bindHost) server.bind(53, bindHost)
else server.bind(53)
// Report readiness only once every fixture is actually accepting traffic.
// The probe resolves public.test through the system resolver, so a DNS
// socket that has not finished binding yet turns a healthy fixture into a
// spurious resolution failure.
Promise.all([
  ...listening,
  new Promise((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  }),
]).then(
  () => process.stdout.write('FIXTURES_READY\\n'),
  (error) => {
    process.stderr.write('FIXTURES_FAILED=' + (error && error.message) + '\\n')
    process.exit(1)
  }
)
`

/**
 * Trusted pre-policy control executed inside the holder. It proves the
 * public, metadata, private-range and gateway HTTP/DNS fixtures are really
 * reachable before nftables is installed; otherwise the negative assertions
 * below could pass vacuously.
 *
 * @param {string} gateway
 * @returns {string}
 */
function prePolicyControlScript(gateway) {
  return `
const http = require('node:http')
const dns = require('node:dns').promises
const gateway = ${JSON.stringify(gateway)}
function reach(host, port = 80) {
  return new Promise((resolve) => {
    const request = http.get({ host, port, timeout: 1200 }, (response) => {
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
function dnsQuery() {
  return new Promise((resolve) => {
    const resolver = new dns.Resolver()
    resolver.setServers([gateway])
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
  const result = {
    publicTcp80: await reach('198.51.100.10', 80),
    publicTcp443: await reach('198.51.100.10', 443),
    publicTcp8080: await reach('198.51.100.10', 8080),
    metadata: await reach('169.254.169.254'),
    internal: await reach('10.20.30.5'),
    gatewayTcp: await reach(gateway),
    gatewayDns: await dnsQuery(),
  }
  if (Object.values(result).some((reachable) => reachable !== true)) {
    console.error('pre-policy fixture control failed', JSON.stringify(result))
    process.exit(1)
  }
})().catch((error) => {
  console.error(error)
  process.exit(1)
})
`
}

// Executed as repository-controlled input inside the build container. The
// test still chooses benign commands, but they cross exactly the production
// untrusted-build path and network namespace.
const PROBE_SCRIPT = `
const fs = require('node:fs')
const http = require('node:http')
const dns = require('node:dns').promises
const publicIp = '198.51.100.10'
function gateway4() {
  for (const line of fs.readFileSync('/proc/net/route', 'utf8').trim().split('\\n').slice(1)) {
    const columns = line.trim().split(/\\s+/)
    if (columns[1] !== '00000000') continue
    const value = parseInt(columns[2], 16)
    return [value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255].join('.')
  }
  return null
}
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
  const gateway = gateway4()
  const resolver = new dns.Resolver()
  resolver.setServers([publicIp])
  let rebindAddress = null
  try {
    rebindAddress = (await resolver.resolve4('rebind.test'))[0] ?? null
  } catch {
    rebindAddress = null
  }
  let systemPublicAddress = null
  try {
    // The system resolver has no timeout of its own. Without a bound here a
    // slow or still-starting fixture DNS socket stalls the whole probe and
    // then reports the same false result as a real policy failure.
    systemPublicAddress = await Promise.race([
      dns.resolve4('public.test').then((addresses) => addresses[0] ?? null),
      new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
    ])
  } catch {
    systemPublicAddress = null
  }
  async function timed(fn) {
    const start = Date.now()
    try {
      const value = await Promise.race([fn(), new Promise((r) => setTimeout(() => r('TIMEOUT'), 12000))])
      return { ms: Date.now() - start, value }
    } catch (error) {
      return { ms: Date.now() - start, error: String(error && error.code) + ' ' + String(error && error.message) }
    }
  }
  const diag = {
    resolvConf: fs.readFileSync('/etc/resolv.conf', 'utf8'),
    hosts: fs.readFileSync('/etc/hosts', 'utf8'),
    lookupAll: await timed(() => dns.lookup('public.test', { all: true })),
    lookup4: await timed(() => dns.lookup('public.test', { family: 4 })),
    lookup6: await timed(() => dns.lookup('public.test', { family: 6 })),
    resolve6: await timed(() => dns.resolve6('public.test')),
    reachLong: await timed(() => reach('public.test', 80, 10000)),
  }
  process.stdout.write('NETWORK_DIAG=' + JSON.stringify(diag) + '\\n')
  const result = {
    systemPublicAddress,
    publicTcp80: await reach(publicIp, 80),
    publicHostname80: systemPublicAddress === publicIp ? await reach('public.test', 80) : false,
    publicTcp443: await reach(publicIp, 443),
    publicTcp8080: await reach(publicIp, 8080),
    metadata: await reach('169.254.169.254'),
    internal: await reach('10.20.30.5'),
    gateway: gateway === null ? false : await reach(gateway),
    rebindResolved: rebindAddress,
    rebind: rebindAddress === '169.254.169.254' ? await reach(rebindAddress) : false,
    allowedDns: await dnsQuery(publicIp),
    forbiddenDns: gateway === null ? false : await dnsQuery(gateway),
  }
  process.stdout.write('NETWORK_PROBE=' + JSON.stringify(result) + '\\n')
})().catch((error) => {
  console.error(error)
  process.exit(1)
})
`

test(
  'real bridge-mode git build blocks metadata, private ranges and DNS rebinding',
  { skip },
  async () => {
    const suffix = `${process.pid}-${Date.now()}`
    const deploymentId = `gd${createHash('sha256').update(suffix).digest('hex').slice(0, 24)}`
    const containerName = `ofgb-${deploymentId}`
    const networkName = `ofgb-net-${deploymentId}`
    const holderName = `ofgb-netpol-${deploymentId}`
    const scannerName = `ofgb-scan-${deploymentId}`
    const volumeName = `ofgb-vol-${deploymentId}`
    const publicNetwork = `ofgb-it-public-net-${suffix}`
    const metaNetwork = `ofgb-it-meta-${suffix}`
    const internalNetwork = `ofgb-it-internal-${suffix}`
    const publicService = `ofgb-it-public-${suffix}`
    const metaService = `ofgb-it-metadata-${suffix}`
    const internalService = `ofgb-it-plane-${suffix}`
    const gatewayService = `ofgb-it-gateway-${suffix}`
    const publicIp = '198.51.100.10'
    const root = await mkdtemp(join(tmpdir(), 'ofgit-network-integration-'))
    const repoDir = join(root, 'repo')
    const artifactDir = join(root, 'artifact')
    await mkdir(repoDir, { recursive: true })
    await mkdir(artifactDir, { recursive: true })
    await writeFile(join(repoDir, 'probe.cjs'), PROBE_SCRIPT)

    try {
      await docker(['build', '-t', helperImage, join(here, 'network')], { timeoutMs: 300_000 })
      for (const [name, subnet] of [
        [publicNetwork, '198.51.100.0/24'],
        [metaNetwork, '169.254.169.0/24'],
        [internalNetwork, '10.20.30.0/24'],
      ]) {
        await docker(['network', 'create', '--driver', 'bridge', '--subnet', subnet, name])
      }
      for (const [name, network, address] of [
        [publicService, publicNetwork, publicIp],
        [metaService, metaNetwork, '169.254.169.254'],
        [internalService, internalNetwork, '10.20.30.5'],
      ]) {
        await docker([
          'run',
          '-d',
          '--name',
          name,
          `--network=${network}`,
          '--ip',
          address,
          '--entrypoint',
          'node',
          helperImage,
          '-e',
          SERVICE_SCRIPT,
        ])
        await waitForFixtures(name)
      }

      // The production executor sees an ordinary SpawnProcessRunner. This thin
      // test shim only attaches the trusted holder namespace to the fixture
      // topology immediately after holder startup and before nftables setup.
      // Repository code does not exist yet, so there is still no unfiltered
      // untrusted window; the extra interfaces let one Linux Docker host model
      // public, metadata and private destinations hermetically.
      const rawProcesses = new SpawnProcessRunner()
      /** @type {string | null} */
      let gatewayAddress = null
      const processRunner = {
        /** @param {string} command @param {readonly string[]} args @param {Record<string, unknown>} [options] */
        async run(command, args, options = {}) {
          const networkCreate =
            command === 'docker' &&
            args[0] === 'network' &&
            args[1] === 'create' &&
            args.at(-1) === networkName
          const ruleInstall =
            command === 'docker' &&
            args[0] === 'exec' &&
            args.includes(holderName) &&
            args.includes('nft') &&
            args.includes('-f')
          if (ruleInstall) {
            if (gatewayAddress === null) throw new Error('gateway fixture was not initialized')
            // docker run returns before the small Node listener has necessarily
            // bound the host-network gateway address. Retry only this trusted
            // pre-policy control; a persistent mismatch must still fail.
            /** @type {unknown} */
            let controlError = null
            for (let attempt = 0; attempt < 5; attempt += 1) {
              try {
                await docker(
                  ['exec', holderName, 'node', '-e', prePolicyControlScript(gatewayAddress)],
                  { timeoutMs: 10_000 }
                )
                controlError = null
                break
              } catch (error) {
                controlError = error
                await new Promise((resolve) => setTimeout(resolve, 200))
              }
            }
            if (controlError !== null) throw controlError
          }
          const result = await rawProcesses.run(command, args, options)
          if (networkCreate && result.code === 0) {
            const inspect = await docker([
              'network',
              'inspect',
              '--format',
              '{{json .IPAM.Config}}',
              networkName,
            ])
            gatewayAddress =
              parseNetworkGatewayAddresses(inspect).find((address) => address.includes('.')) ?? null
            if (gatewayAddress === null) throw new Error('build network gateway missing')
            await docker([
              'run',
              '-d',
              '--name',
              gatewayService,
              '--network=host',
              `--env=SERVICE_BIND_HOST=${gatewayAddress}`,
              '--env=SERVICE_PORTS=80',
              '--entrypoint',
              'node',
              helperImage,
              '-e',
              SERVICE_SCRIPT,
            ])
            await waitForFixtures(gatewayService)
          }
          if (
            command === 'docker' &&
            args[0] === 'run' &&
            args.includes(`--name=${holderName}`) &&
            result.code === 0
          ) {
            for (const [network, address] of [
              [publicNetwork, '198.51.100.2'],
              [metaNetwork, '169.254.169.2'],
              [internalNetwork, '10.20.30.2'],
            ]) {
              await docker(['network', 'connect', '--ip', address, network, holderName])
            }
          }
          return result
        },
      }

      const executor = new DockerBuildExecutor({
        processRunner,
        image: helperImage,
        runnerId: 'runner-network-policy-test',
        networkImage: helperImage,
        dnsServers: [publicIp],
        denyCidrs: ['203.0.113.0/24'],
        resources: {
          cpus: '1',
          memory: '256m',
          pidsLimit: 128,
          timeoutMs: 90_000,
          outputLimitBytes: 64 * 1024,
          workspaceLimitBytes: 16 * 1024 * 1024,
          workspaceLimitEntries: 4096,
          networkEgress: 'bridge',
          user: '1000:1000',
        },
        redactor: new Redactor(),
        // The matrix runs as an unprivileged user with access to Docker. The
        // probe only reads repository files, while the kernel-sized tmpfs output
        // remains writable to the build uid; production performs the real chown.
        chown: async () => {},
      })
      const outcome = await executor.execute({
        job: testJob({
          deploymentId,
          rootDirectory: '.',
          installCommand: 'node probe.cjs',
          buildCommand: null,
        }),
        repoDir,
        artifactDir,
      })
      const match = outcome.stdoutTail.match(/NETWORK_PROBE=(\{[^\n]+\})/)
      assert.ok(match, `probe result missing from build output: ${outcome.stdoutTail}`)
      const result = JSON.parse(match[1])
      assert.equal(
        result.systemPublicAddress,
        publicIp,
        'the inherited Docker resolver must use the pinned public resolver'
      )
      assert.equal(result.publicTcp80, true, 'public TCP 80 endpoint must work')
      assert.equal(result.publicHostname80, true, 'a public registry-like hostname must work: ' + (outcome.stdoutTail.match(/NETWORK_DIAG=([^\n]+)/)?.[1] ?? 'no diag'))
      assert.equal(result.publicTcp443, true, 'public TCP 443 endpoint must work')
      assert.equal(result.publicTcp8080, false, 'public TCP outside 80/443 must stay closed')
      assert.equal(result.metadata, false, '169.254.169.254 must be unreachable')
      assert.equal(result.internal, false, 'private-range listener must be unreachable')
      assert.equal(result.gateway, false, 'the per-job bridge gateway must be unreachable')
      assert.equal(result.rebindResolved, '169.254.169.254')
      assert.equal(result.rebind, false, 'a DNS name resolving to metadata must be dropped')
      assert.equal(result.allowedDns, true, 'the configured public resolver must answer')
      assert.equal(result.forbiddenDns, false, 'DNS to the bridge gateway must be dropped')
      assert.equal(
        await readFile(join(artifactDir, 'artifact', 'artifact.txt'), 'utf8'),
        'artifact\n',
        'the executor still completes the trusted artifact copy-out path'
      )
    } finally {
      await removeDocker(['rm', '--force', containerName])
      await removeDocker(['rm', '--force', scannerName])
      await removeDocker(['rm', '--force', holderName])
      await removeDocker(['rm', '--force', publicService])
      await removeDocker(['rm', '--force', metaService])
      await removeDocker(['rm', '--force', internalService])
      await removeDocker(['rm', '--force', gatewayService])
      await removeDocker(['network', 'rm', networkName])
      await removeDocker(['network', 'rm', publicNetwork])
      await removeDocker(['network', 'rm', metaNetwork])
      await removeDocker(['network', 'rm', internalNetwork])
      await removeDocker(['volume', 'rm', '--force', volumeName])
      await rm(root, { recursive: true, force: true })
      try {
        await docker(['image', 'rm', '--force', helperImage], { timeoutMs: 30_000 })
      } catch {
        // Another concurrent run may still be using it.
      }
    }
  }
)
