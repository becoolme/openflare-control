import assert from 'node:assert/strict'
import { Resolver } from 'node:dns/promises'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const trimDot = (hostname) => hostname.replace(/\.$/, '').toLowerCase()
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Custom-domain edge materialization end-to-end.
 *
 * This is deliberately NOT a database-seeded shortcut. The verifier:
 *
 *   1. registers the hostname through the management API and receives the
 *      ownership TXT challenge;
 *   2. writes that TXT record plus the customer CNAME into the lane's
 *      authoritative CoreDNS fixture;
 *   3. calls the real verify endpoint, waits for the signed publication it
 *      returns to be applied by the cell, then follows tls-materializer ->
 *      Traefik -> real Pebble HTTP-01 issuance;
 *   4. resolves the customer hostname through CoreDNS and drives a real HTTPS
 *      request to the DNS-selected address while preserving the customer
 *      hostname as both SNI and Host;
 *   5. lets the plane's active TLS probe persist ACTIVE, then flips the CNAME
 *      to a wrong target and requires the same lifecycle to surface FAILED
 *      instead of continuing to report/serve success;
 *   6. restores the correct CNAME, proves recovery, detaches the hostname and
 *      watches the exact-host route disappear.
 *
 * Hermetic-boundary honesty: public registrar propagation and a public CA's
 * external vantage point are not simulated. Pebble performs real ACME
 * validation inside the compose network; CoreDNS is the authoritative customer
 * DNS fixture; the plane and client-side assertions use the same split-horizon
 * view. Everything after DNS answer selection — signed desired-state delivery,
 * exact-host edge routing, TLS issuance, SNI/Host routing and certificate
 * validation — is the real production path.
 */
export async function verifyCustomDomain({
  api,
  compose,
  waitFor,
  cell,
  team,
  worker,
  workerHost,
  workerResponseBody,
  dynamicDir,
  configRoot,
  certDomains,
  suffix,
}) {
  const zone = process.env.OPENFLARE_CUSTOM_DOMAIN_ZONE ?? 'customer.test'
  const dnsIp = process.env.CUSTOM_DOMAIN_DNS_IP ?? '172.31.42.249'
  const dnsPort = Number(process.env.CUSTOM_DOMAIN_DNS_PORT ?? 15355)
  const edgeIp = process.env.OF_TRAEFIK_IP ?? '172.31.42.250'
  assert.ok(Number.isSafeInteger(dnsPort) && dnsPort > 0 && dnsPort <= 65_535)

  const customHost = `customer-${suffix}.${zone}`
  const wrongTarget = `wrong-target-${suffix}.${zone}`
  const txtOwner = `_openflare.${customHost}`
  const zoneDir = join(configRoot, 'custom-domain-dns')
  const zonePath = join(zoneDir, `db.${zone}`)
  const routePath = join(dynamicDir, `custom-tls-${customHost}.yml`)
  const expectedBody = workerResponseBody ?? 'tls-edge:worker-ok'

  // The verifier is the only writer of this zone in the lane. Keep the record
  // state explicit and rewrite the complete master file atomically; CoreDNS'
  // file plugin polls it once per second and reloads because the serial
  // advances on every write.
  let serial = 1
  const records = new Map()
  function writeZone() {
    serial = (serial + 1) % 2_000_000_000
    const lines = [
      `$ORIGIN ${zone}.`,
      '$TTL 0',
      `@ IN SOA ns1.${zone}. hostmaster.${zone}. ${serial} 1 1 1 0`,
      `@ IN NS ns1.${zone}.`,
      `ns1 IN A ${dnsIp}`,
    ]
    for (const key of [...records.keys()].sort()) lines.push(records.get(key))
    const path = `${zonePath}.${process.pid}.tmp`
    writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o644 })
    renameSync(path, zonePath)
  }
  function setRecord(owner, type, value) {
    const ttlType = `0 IN ${type}`
    records.set(`${owner}. ${ttlType}`, `${owner}. ${ttlType} ${value}`)
    writeZone()
  }
  function setTxt(owner, value) {
    // Verification tokens are base64url today. Quote defensively anyway: a
    // future token alphabet must never become zone-file syntax.
    setRecord(owner, 'TXT', `"${String(value).replace(/["\\]/g, '\\$&')}"`)
  }
  function setCname(owner, target) {
    setRecord(owner, 'CNAME', `${trimDot(target)}.`)
  }
  function ensureWrongTarget() {
    // Port 443 is closed on the DNS fixture itself. That makes the wrong-CNAME
    // outcome deterministic (connect refused) rather than a slow blackhole.
    setRecord(wrongTarget, 'A', dnsIp)
  }

  const challtestsrvApi = process.env.CHALLTESTSRV_API ?? 'http://127.0.0.1:8055'
  async function challtestsrv(path, payload) {
    const response = await fetch(`${challtestsrvApi}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    assert.equal(
      response.status,
      200,
      `challtestsrv ${path}: ${response.status} ${await response.text()}`
    )
  }

  const resolver = new Resolver({ timeout: 1000, tries: 1 })
  resolver.setServers([`127.0.0.1:${dnsPort}`])
  async function resolveCname(hostname) {
    try {
      const answers = await resolver.resolveCname(hostname)
      return answers.length > 0 ? trimDot(answers[0]) : null
    } catch (error) {
      if (['ENOTFOUND', 'ENODATA', 'ESERVFAIL', 'ETIMEOUT'].includes(error.code)) return null
      throw error
    }
  }
  async function resolveAddresses(hostname) {
    try {
      return await resolver.resolve4(hostname)
    } catch (error) {
      if (['ENOTFOUND', 'ENODATA', 'ESERVFAIL', 'ETIMEOUT'].includes(error.code)) return []
      throw error
    }
  }
  async function resolveChain(hostname) {
    return {
      cname: await resolveCname(hostname),
      addresses: await resolveAddresses(hostname),
    }
  }
  async function waitForDnsChain(target, address, label) {
    return waitFor(
      async () => {
        const chain = await resolveChain(customHost)
        return chain.cname === trimDot(target) && chain.addresses.includes(address) && chain
      },
      label,
      15_000,
      250
    )
  }

  // Prove the plane's real container resolver path (Docker embedded DNS ->
  // the fixture upstream) before asking the verify endpoint to use it. This
  // makes the management API call deterministic without patching around DNS.
  const dnsEvidenceScript = String.raw`
const { resolve4, resolveCname, resolveTxt } = require('node:dns/promises')
const [hostname, txtName] = process.argv.slice(1)
async function settle(fn) {
  try {
    return await fn()
  } catch {
    return null
  }
}
async function main() {
  console.log(
    JSON.stringify({
      cname: (await settle(() => resolveCname(hostname)))?.[0] ?? null,
      addresses: (await settle(() => resolve4(hostname))) ?? [],
      txt: (await settle(() => resolveTxt(txtName))) ?? [],
    })
  )
}
main().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
`
  async function planeDnsEvidence(hostname, txtName) {
    const output = compose([
      'exec',
      '-T',
      'plane',
      'node',
      '-e',
      dnsEvidenceScript,
      hostname,
      txtName,
    ])
    const line = output.trim().split('\n').filter(Boolean).at(-1)
    return JSON.parse(line)
  }

  async function waitForPublicationApplied(revision, label) {
    return waitFor(
      async () => {
        const publication = await api('GET', `/api/v1/cells/${cell}/publications/${revision}`)
        const body = publication.body?.data?.publication
        if (body?.ackStatus === 'REJECTED') throw new Error(`REJECTED: ${JSON.stringify(body)}`)
        return body?.ackStatus === 'APPLIED' && body
      },
      label,
      180_000
    )
  }

  // Drive HTTPS from a client inside the compose network whose real system
  // resolver is the CoreDNS fixture (the plane container). Docker/container
  // networking is inherently split-horizon: the host cannot route to the
  // edge container address, while a container cannot use the host's published
  // loopback address as its own edge IP. Executing the client in-network keeps
  // resolution, TCP connect, SNI, certificate validation and HTTP Host routing
  // in one unbroken chain instead of stapling curl --resolve onto a DNS test.
  // The host-side assertions above still independently pin the exact CNAME/A
  // answers the fixture issued.
  const httpsProbeScript = String.raw`
const { get } = require('node:https')
const { readFileSync } = require('node:fs')
const [hostname] = process.argv.slice(1)
const request = get(
  {
    hostname,
    port: 443,
    path: '/',
    ca: readFileSync('/plane-tls-ca/ca.pem', 'utf8'),
    rejectUnauthorized: true,
    timeout: 10000,
    agent: false,
  },
  (response) => {
    let body = ''
    const peer = response.socket.getPeerCertificate()
    const remoteAddress = response.socket.remoteAddress
    response.setEncoding('utf8')
    response.on('data', (chunk) => {
      body += chunk
    })
    response.on('end', () => {
      console.log(
        JSON.stringify({
          status: response.statusCode,
          body,
          remoteAddress,
          subjectaltname: peer && peer.subjectaltname,
        })
      )
    })
  }
)
request.once('timeout', () => request.destroy(new Error('HTTPS attempt timed out')))
request.once('error', (error) => {
  console.error(error.message)
  process.exit(1)
})
`
  async function httpsThroughFixtureDns(hostname) {
    const output = compose(['exec', '-T', 'plane', 'node', '-e', httpsProbeScript, hostname])
    const line = output.trim().split('\n').filter(Boolean).at(-1)
    return JSON.parse(line)
  }

  async function workerDetailHostname() {
    const detail = await api('GET', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}`)
    assert.equal(detail.status, 200, JSON.stringify(detail.body))
    return detail.body.data.hostnames.find((entry) => entry.hostname === customHost)
  }

  console.log(`custom-domain e2e: registering ${customHost}`)
  let response = await api(
    'POST',
    `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/hostnames`,
    {
      hostname: customHost,
    }
  )
  assert.equal(response.status, 201, `custom hostname attach: ${JSON.stringify(response.body)}`)
  assert.equal(response.body.data.status, 'PENDING', 'new custom hostname must start PENDING')
  const verification = response.body.data.verification
  assert.ok(verification, 'custom hostname attach must return a TXT challenge')
  assert.equal(verification.name, txtOwner)
  assert.ok(verification.value, 'TXT challenge value missing')

  // Untested is the absence of a verdict, never a claim: before ownership
  // verification (and therefore before any probeable edge exists) the wire
  // shape carries no TLS fields at all.
  {
    const pre = await workerDetailHostname()
    assert.ok(pre, 'custom hostname must appear in the worker detail')
    assert.equal(pre.tlsStatus, undefined, 'untested hostname must not serialize a TLS status')
    assert.equal(pre.tlsCheckedAt, undefined, 'untested hostname must not serialize a check time')
  }

  // Fail-closed precondition: ownership-pending names are not certificate or
  // tenant-edge material. The inventory is what tls-materializer consumes, so
  // absence here is the control-plane half of "never silently serves".
  {
    const inventory = await api('GET', `/api/v1/cells/${cell}/hostnames/external`)
    assert.equal(inventory.status, 200, JSON.stringify(inventory.body))
    assert.equal(
      inventory.body.data.hostnames.includes(customHost),
      false,
      'PENDING custom hostname must not enter tls-materializer inventory'
    )
    assert.equal(
      existsSync(routePath),
      false,
      'PENDING custom hostname must not have an edge route'
    )
  }

  // Correct ownership TXT plus the customer CNAME requested by the console:
  // customer host -> the worker's managed platform hostname -> edge address.
  setTxt(txtOwner, verification.value)
  setCname(customHost, workerHost)
  ensureWrongTarget()
  // Pebble's VA is pinned to pebble-challtestsrv (so DNS-01 for the platform
  // wildcard keeps working). Mirror the same customer chain there; otherwise
  // the HTTP-01 half of the harness would quietly bypass the CNAME being
  // tested even though the plane/client half uses CoreDNS.
  await challtestsrv('/set-cname', { host: customHost, target: workerHost })
  await challtestsrv('/add-a', { host: workerHost, addresses: [edgeIp] })
  await challtestsrv('/add-a', { host: wrongTarget, addresses: [dnsIp] })
  const correctChain = await waitForDnsChain(
    workerHost,
    edgeIp,
    `correct DNS chain ${customHost} -> ${workerHost} -> ${edgeIp}`
  )
  assert.deepEqual(correctChain.addresses, [edgeIp])
  console.log('custom-domain e2e: CoreDNS serves the ownership TXT and correct CNAME chain')

  const planeEvidence = await waitFor(
    async () => {
      try {
        const evidence = await planeDnsEvidence(customHost, txtOwner)
        const txtValues = (evidence.txt ?? []).map((parts) => parts.join(''))
        return (
          evidence.cname === trimDot(workerHost) &&
          evidence.addresses.includes(edgeIp) &&
          txtValues.includes(verification.value) &&
          evidence
        )
      } catch {
        return false
      }
    },
    `plane resolver observes TXT and CNAME chain for ${customHost}`,
    15_000,
    250
  )
  assert.deepEqual(planeEvidence.addresses, [edgeIp])
  console.log('custom-domain e2e: plane container resolver observes the fixture DNS chain')

  response = await api(
    'POST',
    `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/hostnames/${customHost}/verify`
  )
  assert.equal(response.status, 200, `ownership verification: ${JSON.stringify(response.body)}`)
  assert.equal(response.body.data.status, 'VERIFIED')
  const verificationRevision = response.body.data.revision
  assert.ok(
    Number.isSafeInteger(verificationRevision) && verificationRevision > 0,
    'ownership verification must publish the cell desired state'
  )
  await waitForPublicationApplied(
    verificationRevision,
    `custom-domain verification publication ${verificationRevision} APPLIED`
  )
  console.log('custom-domain e2e: ownership verified; signed desired-state publication applied')

  {
    const host = await workerDetailHostname()
    assert.equal(host?.status, 'VERIFIED', 'hostname row must be VERIFIED after the real TXT proof')
    assert.notEqual(host?.routeEnabled, false, 'verified hostname must remain route-enabled')
  }

  await waitFor(
    () => {
      if (!existsSync(routePath)) return false
      const content = readFileSync(routePath, 'utf8')
      return (
        content.startsWith('# openflare-managed: custom-tls') &&
        content.includes(`rule: 'Host(\`${customHost}\`)'`) &&
        content.includes('service: tenant-ingress') &&
        content.includes('certResolver: le-http') &&
        content
      )
    },
    'tls-materializer custom route convergence',
    60_000,
    250
  )
  console.log('custom-domain e2e: tls-materializer wrote the exact-host route')

  // Pebble's HTTP-01 validator still uses pebble-challtestsrv inside the
  // hermetic network (the only practical impossibility of using public DNS in
  // CI). Traefik's issuance, route selection and certificate storage are real.
  await waitFor(
    () => certDomains('le-http').includes(customHost),
    `HTTP-01 certificate for ${customHost}`,
    180_000,
    1000
  )
  console.log('custom-domain e2e: Pebble issued the exact-host certificate through HTTP-01')

  const positive = await waitFor(
    async () => {
      try {
        const result = await httpsThroughFixtureDns(customHost)
        return result.status === 200 && result.body === expectedBody && result
      } catch {
        return false
      }
    },
    `HTTPS through fixture DNS for ${customHost}`,
    90_000,
    1000
  )
  assert.equal(
    positive.remoteAddress,
    edgeIp,
    'HTTPS must connect to the DNS-selected edge address'
  )
  const san = positive.subjectaltname ?? ''
  assert.match(
    san,
    new RegExp(`(?:^|, )DNS:${escapeRegExp(customHost)}(?:,|$)`),
    'presented certificate must cover the exact custom hostname'
  )
  console.log('custom-domain e2e: real DNS chain terminates at a valid HTTPS worker response')

  const active = await waitFor(
    async () => {
      const host = await workerDetailHostname()
      if (host?.tlsStatus !== 'ACTIVE') {
        throw new Error(
          `tlsStatus=${host?.tlsStatus ?? 'absent'} error=${host?.tlsError ?? 'none'} kind=${host?.tlsErrorKind ?? 'none'}`
        )
      }
      return host
    },
    `TLS verification ACTIVE for ${customHost}`,
    120_000,
    2000
  )
  assert.ok(active.tlsCheckedAt, 'ACTIVE verdict must carry tlsCheckedAt')
  assert.ok(active.certExpiresAt, 'ACTIVE verdict must carry certExpiresAt')
  assert.ok(
    new Date(active.certExpiresAt).getTime() > Date.now() + 7 * 86_400_000,
    `certExpiresAt ${active.certExpiresAt} must be a real leaf expiry`
  )
  assert.equal(active.tlsError, null, 'ACTIVE verdict must not carry an error')

  {
    const check = await api(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/hostnames/${customHost}/tls-check`
    )
    assert.equal(check.status, 200, `tls-check: ${JSON.stringify(check.body)}`)
    assert.equal(check.body.data.tlsStatus, 'ACTIVE', 'on-demand tls-check must report ACTIVE')
    assert.ok(check.body.data.certExpiresAt, 'on-demand tls-check must carry certExpiresAt')
  }
  console.log('custom-domain e2e: plane TLS verification persisted ACTIVE with real expiry')

  // Negative control: the same hostname had a valid certificate moments ago,
  // so a wrong CNAME is no longer propagation-shaped ambiguity — the lifecycle
  // must transition to FAILED immediately rather than keep reporting ACTIVE.
  setCname(customHost, wrongTarget)
  await challtestsrv('/set-cname', { host: customHost, target: wrongTarget })
  const wrongChain = await waitForDnsChain(
    wrongTarget,
    dnsIp,
    `wrong CNAME chain ${customHost} -> ${wrongTarget} -> ${dnsIp}`
  )
  assert.deepEqual(wrongChain.addresses, [dnsIp])
  const wrongOutcome = await httpsThroughFixtureDns(customHost).then(
    (result) => ({ ok: true, result, errorMessage: '' }),
    (error) => ({
      ok: false,
      result: null,
      error,
      errorMessage: [error?.message, error?.stderr].filter(Boolean).join('\n'),
    })
  )
  assert.equal(
    wrongOutcome.ok,
    false,
    `wrong CNAME must not silently serve the worker (got ${wrongOutcome.result?.status} ${wrongOutcome.result?.body})`
  )
  assert.match(
    wrongOutcome.errorMessage ?? '',
    /ECONNREFUSED|timed out|connect/i,
    `wrong-CNAME client failure should be a network failure, got: ${wrongOutcome.errorMessage}`
  )

  const failed = await waitFor(
    async () => {
      const host = await workerDetailHostname()
      if (host?.tlsStatus !== 'FAILED') {
        throw new Error(
          `tlsStatus=${host?.tlsStatus ?? 'absent'} error=${host?.tlsError ?? 'none'} kind=${host?.tlsErrorKind ?? 'none'}`
        )
      }
      return host
    },
    `TLS verification FAILED for wrong CNAME ${customHost}`,
    90_000,
    2000
  )
  assert.equal(
    failed.tlsErrorKind,
    'connect',
    'wrong-CNAME verdict must be the typed connect failure'
  )
  assert.match(failed.tlsError ?? '', /connection failed/)
  assert.ok(failed.tlsCheckedAt, 'FAILED verdict must carry tlsCheckedAt')
  console.log('custom-domain e2e: wrong CNAME surfaced typed TLS verification failure')

  // Recovery is part of the operator lifecycle: restoring the correct CNAME
  // must return both the real client path and the persisted verdict to ACTIVE.
  setCname(customHost, workerHost)
  await challtestsrv('/set-cname', { host: customHost, target: workerHost })
  await waitForDnsChain(workerHost, edgeIp, `restored DNS chain ${customHost}`)
  await waitFor(
    async () => {
      try {
        const result = await httpsThroughFixtureDns(customHost)
        return result.status === 200 && result.body === expectedBody && result
      } catch {
        return false
      }
    },
    `HTTPS recovery for ${customHost}`,
    60_000,
    1000
  )
  await waitFor(
    async () => {
      const host = await workerDetailHostname()
      return host?.tlsStatus === 'ACTIVE' && host
    },
    `TLS verification ACTIVE recovery for ${customHost}`,
    90_000,
    2000
  )
  console.log('custom-domain e2e: corrected CNAME recovered HTTPS and ACTIVE verification')

  response = await api(
    'DELETE',
    `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/hostnames/${customHost}`
  )
  assert.equal(response.status, 200, `custom hostname delete: ${JSON.stringify(response.body)}`)
  assert.ok(
    Number.isSafeInteger(response.body.data.revision) && response.body.data.revision > 0,
    'custom hostname delete must publish the cell desired state'
  )
  await waitForPublicationApplied(
    response.body.data.revision,
    `custom-domain delete publication ${response.body.data.revision} APPLIED`
  )
  await waitFor(() => !existsSync(routePath), 'tls-materializer custom route cleanup', 60_000, 250)
  console.log('custom-domain e2e: tls-materializer cleanup converged')
}
