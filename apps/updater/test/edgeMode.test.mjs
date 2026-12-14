import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { edgeModeState, performEdgeModeSwitch, timedFetch } from '../lib/edgeMode.mjs'
import { CLOUDFLARE_EDGE_IPV4_CIDRS, CLOUDFLARE_EDGE_IPV6_CIDRS } from '../lib/cloudflareDns.mjs'
import http from 'node:http'

test('edgeModeState parses mode, trusted IPs and base domain', () => {
  const state = edgeModeState(
    'OPENFLARE_CLOUDFLARE_EDGE_MODE=proxied\nOPENFLARE_TRAEFIK_TRUSTED_IPS=1.2.3.0/24\nOPENFLARE_WORKER_BASE_DOMAIN=example.com\n'
  )
  assert.equal(state.mode, 'proxied')
  assert.equal(state.trustedIps, '1.2.3.0/24')
  assert.equal(state.baseDomain, 'example.com')
})

test('edgeModeState falls back to WORKERS_DOMAIN for the base domain', () => {
  const state = edgeModeState('WORKERS_DOMAIN=workers.example.com\n')
  assert.equal(state.baseDomain, 'workers.example.com')
  assert.equal(state.mode, null)
})

function fixtures() {
  const calls = []
  const store = {
    async appendLog(job, line) {
      job.log.push(line)
    },
    async transition(job, status, step, extra = {}) {
      job.status = status
      job.step = step
      Object.assign(job, extra)
      calls.push(`transition:${step}`)
    },
  }
  const job = { id: 'test-job', log: [], status: 'QUEUED', step: 'queued' }

  const record = {
    id: 'rec123',
    type: 'A',
    name: '*.example.com',
    content: '203.0.113.10',
    ttl: 1,
    proxied: false,
  }
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET'
    calls.push(`cf:${method}:${url}`)
    const json = (body, status = 200) => ({
      ok: status < 400,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    })
    if (url.startsWith('https://cloudflare.com/ips-v4')) {
      return {
        ok: true,
        status: 200,
        text: async () => `${CLOUDFLARE_EDGE_IPV4_CIDRS.join('\n')}\n`,
      }
    }
    if (url.startsWith('https://cloudflare.com/ips-v6')) {
      return {
        ok: true,
        status: 200,
        text: async () => `${CLOUDFLARE_EDGE_IPV6_CIDRS.join('\n')}\n`,
      }
    }
    if (url.includes('/zones?')) {
      return json({ success: true, result: [{ id: 'zone1', name: 'example.com' }] })
    }
    if (url.includes('/dns_records?') && method === 'GET') {
      return json({ success: true, result: [record] })
    }
    if (url.includes('/dns_records/rec123') && method === 'PATCH') {
      const body = JSON.parse(init.body)
      record.proxied = body.proxied
      return json({ success: true, result: { ...record } })
    }
    throw new Error(`unexpected fetch: ${method} ${url}`)
  }

  const execTextImpl = async (cmd, args) => {
    calls.push(`exec:${cmd} ${args.join(' ')}`)
    // The daemon path translation inspects the updater container's mounts;
    // answer with a bind mount whose host path matches the container path so
    // tests never care about the aliasing.
    if (cmd === 'docker' && args[0] === 'inspect') {
      return {
        stdout: JSON.stringify([{ Type: 'bind', Source: '/openflare', Destination: '/openflare' }]),
        stderr: '',
      }
    }
    return { stdout: '', stderr: '' }
  }

  return { calls, store, job, fetchImpl, execTextImpl, record }
}

async function makeDeployment() {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-edge-mode-'))
  const envFile = join(dir, '.env')
  const configRoot = join(dir, 'config')
  await mkdir(join(configRoot, 'secrets'), { recursive: true })
  await writeFile(join(configRoot, 'secrets', 'cloudflare_dns_api_token'), 'cf-token-test\n', {
    mode: 0o600,
  })
  return { dir, envFile, configRoot }
}

async function runSwitch(targetMode, initialMode, { recordProxied = false, extraEnv = '' } = {}) {
  const { envFile, configRoot } = await makeDeployment()
  await writeFile(
    envFile,
    `OPENFLARE_CLOUDFLARE_EDGE_MODE=${initialMode}\nOPENFLARE_TRAEFIK_TRUSTED_IPS=\nOPENFLARE_WORKER_BASE_DOMAIN=example.com\nOPENFLARE_IMAGE_TAG=v0.8.0-rc.3\n${extraEnv}`
  )
  const fx = fixtures()
  fx.record.proxied = recordProxied
  await performEdgeModeSwitch(fx.job, fx.store, {
    repoDir: '/openflare',
    composeFile: 'docker-compose.all-in-one.yml',
    envFile,
    configRoot,
    targetMode,
    fetchImpl: fx.fetchImpl,
    execTextImpl: fx.execTextImpl,
  })
  const envAfter = await readFile(envFile, 'utf8')
  return { ...fx, envAfter, job: fx.job }
}

test('switch to proxied flips DNS before converging infrastructure', async () => {
  const { calls, job, envAfter } = await runSwitch('proxied', 'dns-only')
  assert.equal(job.status, 'SUCCEEDED')
  const patchIndex = calls.findIndex((c) => c.startsWith('cf:PATCH'))
  const envIndex = calls.findIndex((c) => c === 'transition:env')
  assert.ok(patchIndex !== -1 && envIndex !== -1)
  assert.ok(patchIndex < envIndex, 'DNS flip must happen before the env rewrite')
  assert.match(envAfter, /OPENFLARE_CLOUDFLARE_EDGE_MODE=proxied/)
  const expectedTrustedIps = [...CLOUDFLARE_EDGE_IPV4_CIDRS, ...CLOUDFLARE_EDGE_IPV6_CIDRS].join(
    ','
  )
  assert.ok(
    envAfter.includes(`OPENFLARE_TRAEFIK_TRUSTED_IPS=${expectedTrustedIps}`),
    'env file carries the full pinned Cloudflare edge range list'
  )
})

test('switch to dns-only converges infrastructure before flipping DNS', async () => {
  const { calls, job, envAfter } = await runSwitch('dns-only', 'proxied', { recordProxied: true })
  assert.equal(job.status, 'SUCCEEDED')
  const patchIndex = calls.findIndex((c) => c.startsWith('cf:PATCH'))
  const envIndex = calls.findIndex((c) => c === 'transition:env')
  assert.ok(patchIndex !== -1 && envIndex !== -1)
  assert.ok(envIndex < patchIndex, 'env rewrite must happen before the DNS flip')
  assert.match(envAfter, /OPENFLARE_CLOUDFLARE_EDGE_MODE=dns-only/)
  assert.match(envAfter, /OPENFLARE_TRAEFIK_TRUSTED_IPS=\n/)
})

test('switch restarts traefik, cell-init and the of-host chain', async () => {
  const { calls, job } = await runSwitch('proxied', 'dns-only')
  assert.equal(job.status, 'SUCCEEDED')
  const composeCalls = calls.filter((c) => c.startsWith('exec:docker'))
  assert.ok(
    composeCalls.some((c) => c.includes('up -d --force-recreate --no-deps traefik')),
    'traefik must be force-recreated without dependency expansion'
  )
  assert.ok(composeCalls.some((c) => c.includes('up -d --force-recreate --no-deps cell-init')))
  assert.ok(
    composeCalls.some(
      (c) =>
        c.includes('--force-recreate') &&
        c.includes('of-host') &&
        c.includes('cell-controller') &&
        c.includes('plane-loopback') &&
        c.includes('of-provider')
    ),
    'the of-host netns chain must be recreated together'
  )
  assert.ok(
    composeCalls.every((c) => !c.includes(' up ') || c.includes('--no-deps')),
    'no compose up may omit --no-deps — dependency expansion cascades on divergent deployments'
  )
})

test('with Containers enabled the chain keeps the overlay and leaves plane-loopback retired', async () => {
  const { calls, job } = await runSwitch('proxied', 'dns-only', {
    extraEnv: 'OPENFLARE_ENABLE_CONTAINERS=1\nCOMPOSE_PROFILES=tls,containers\n',
  })
  assert.equal(job.status, 'SUCCEEDED')
  const ups = calls.filter((c) => c.startsWith('exec:docker') && c.includes(' up '))
  assert.ok(ups.length > 0)
  for (const c of ups) {
    assert.ok(c.includes('-f /openflare/docker-compose.all-in-one.containers.yml'), c)
    assert.ok(!c.includes('plane-loopback'), `plane-loopback must stay retired: ${c}`)
  }
  assert.ok(
    ups.some(
      (c) => c.includes('of-host') && c.includes('cell-controller') && c.includes('of-provider')
    )
  )
})

test('no-op when already in the target mode', async () => {
  const { calls, job } = await runSwitch('dns-only', 'dns-only')
  assert.equal(job.status, 'SUCCEEDED')
  assert.equal(job.result?.changed, false)
  assert.equal(calls.filter((c) => c.startsWith('cf:')).length, 0)
})

test('fails closed when the wildcard record does not exist', async () => {
  const { envFile, configRoot } = await makeDeployment()
  await writeFile(
    envFile,
    'OPENFLARE_CLOUDFLARE_EDGE_MODE=dns-only\nOPENFLARE_WORKER_BASE_DOMAIN=example.com\n'
  )
  const fx = fixtures()
  fx.fetchImpl = async (url) => {
    if (url.includes('/zones?')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, result: [{ id: 'zone1', name: 'example.com' }] }),
      }
    }
    if (url.includes('/dns_records?')) {
      return { ok: true, status: 200, json: async () => ({ success: true, result: [] }) }
    }
    throw new Error(`unexpected fetch: ${url}`)
  }
  await performEdgeModeSwitch(fx.job, fx.store, {
    repoDir: '/openflare',
    composeFile: 'docker-compose.all-in-one.yml',
    envFile,
    configRoot,
    targetMode: 'proxied',
    fetchImpl: fx.fetchImpl,
    execTextImpl: fx.execTextImpl,
  })
  assert.equal(fx.job.status, 'FAILED')
  assert.match(fx.job.error ?? '', /no A record/)
})

test('rejects an invalid target mode', async () => {
  const { envFile, configRoot } = await makeDeployment()
  await writeFile(envFile, 'OPENFLARE_WORKER_BASE_DOMAIN=example.com\n')
  const fx = fixtures()
  await performEdgeModeSwitch(fx.job, fx.store, {
    repoDir: '/openflare',
    composeFile: 'docker-compose.all-in-one.yml',
    envFile,
    configRoot,
    targetMode: 'mixed',
    fetchImpl: fx.fetchImpl,
    execTextImpl: fx.execTextImpl,
  })
  assert.equal(fx.job.status, 'FAILED')
  assert.match(fx.job.error ?? '', /proxied or dns-only/)
})

// B5 fault injection: an edge render failure must end the job in a visible
// FAILED state at the step that failed, with the cause, never left RUNNING.
async function runSwitchWithFailingExec(failWhen, { extraEnv = '' } = {}) {
  const { envFile, configRoot } = await makeDeployment()
  await writeFile(
    envFile,
    `OPENFLARE_CLOUDFLARE_EDGE_MODE=dns-only\nOPENFLARE_TRAEFIK_TRUSTED_IPS=\nOPENFLARE_WORKER_BASE_DOMAIN=example.com\n${extraEnv}`
  )
  const fx = fixtures()
  const baseExec = fx.execTextImpl
  fx.execTextImpl = async (cmd, args, opts) => {
    const failure = failWhen(cmd, args)
    if (failure) {
      fx.calls.push(`exec-failed:${cmd} ${args.join(' ')}`)
      throw new Error(failure)
    }
    return baseExec(cmd, args, opts)
  }
  await performEdgeModeSwitch(fx.job, fx.store, {
    repoDir: '/openflare',
    composeFile: 'docker-compose.all-in-one.yml',
    envFile,
    configRoot,
    targetMode: 'proxied',
    fetchImpl: fx.fetchImpl,
    execTextImpl: fx.execTextImpl,
  })
  return fx
}

test('edge render failure in reconcile fails the job at the reconcile step with the cause', async () => {
  const fx = await runSwitchWithFailingExec((cmd, args) =>
    cmd === 'node' && args.some((a) => a.endsWith('all-in-one-reconcile.mjs'))
      ? 'reconcile exited 1: traefik dynamic config render failed'
      : null
  )
  assert.equal(fx.job.status, 'FAILED')
  assert.equal(fx.job.step, 'reconcile')
  assert.match(fx.job.error ?? '', /render failed/)
  assert.ok(fx.job.log.some((l) => /error: .*render failed/.test(l)))
  assert.ok(
    !fx.calls.some((c) => c.includes('--force-recreate')),
    'no container is recreated against a half-rendered configuration'
  )
})

test('cell-init client-IP render failure fails the job at the restart step', async () => {
  const fx = await runSwitchWithFailingExec((cmd, args) =>
    cmd === 'docker' && args.includes('cell-init') ? 'cell-init exited 1: render failed' : null
  )
  assert.equal(fx.job.status, 'FAILED')
  assert.equal(fx.job.step, 'restart')
  assert.match(fx.job.error ?? '', /cell-init exited 1/)
  assert.ok(
    !fx.calls.some((c) => c.startsWith('exec:docker') && c.includes('of-host')),
    'the of-host chain is not recreated after a failed render'
  )
})

test('edge-mode failure redacts env-file secret values from the log and stored error', async () => {
  const secret = 'edge-mode-secret-value-0123456789'
  const fx = await runSwitchWithFailingExec(
    (cmd, args) =>
      cmd === 'node' && args.some((a) => a.endsWith('all-in-one-reconcile.mjs'))
        ? `reconcile exited 1: interpolation failed for OPENFLARE_API_TOKEN=${secret}`
        : null,
    { extraEnv: `OPENFLARE_API_TOKEN=${secret}\n` }
  )
  assert.equal(fx.job.status, 'FAILED')
  assert.equal(
    fx.job.error.includes(secret),
    false,
    'the stored error never contains the env-file secret'
  )
  assert.match(fx.job.error ?? '', /\[redacted\]/)
  assert.ok(fx.job.log.some((line) => /error: .*\[redacted\]/.test(line)))
  assert.ok(
    fx.job.log.every((line) => !line.includes(secret)),
    'no log line contains the env-file secret'
  )
})

test('a failing job store in the failure path does not throw out of the switch', async () => {
  // The state volume is exactly what fails in the incident this pins: the
  // catch block's own log/transition persistence throws again. The switch
  // is launched fire-and-forget, so that second throw must be swallowed
  // (with a stderr fallback), never an unhandled rejection.
  const { envFile, configRoot } = await makeDeployment()
  await writeFile(
    envFile,
    'OPENFLARE_CLOUDFLARE_EDGE_MODE=dns-only\nOPENFLARE_WORKER_BASE_DOMAIN=example.com\n'
  )
  const fx = fixtures()
  fx.store.appendLog = async () => {
    throw new Error('ENOSPC: no space left on device')
  }
  fx.store.transition = async (job, status, step, extra = {}) => {
    job.status = status
    job.step = step
    Object.assign(job, extra)
    if (status === 'FAILED') throw new Error('ENOSPC: no space left on device')
  }
  await performEdgeModeSwitch(fx.job, fx.store, {
    repoDir: '/openflare',
    composeFile: 'docker-compose.all-in-one.yml',
    envFile,
    configRoot,
    targetMode: 'mixed',
    fetchImpl: fx.fetchImpl,
    execTextImpl: fx.execTextImpl,
  })
  assert.equal(fx.job.status, 'FAILED')
  assert.match(fx.job.error ?? '', /proxied or dns-only/)
})

test('a failing initial transition is handled by the same guarded failure path', async () => {
  const { envFile, configRoot } = await makeDeployment()
  await writeFile(envFile, 'OPENFLARE_WORKER_BASE_DOMAIN=example.com\n')
  const fx = fixtures()
  fx.store.transition = async () => {
    throw new Error('EIO: input/output error')
  }
  fx.store.appendLog = async () => {
    throw new Error('EIO: input/output error')
  }
  await performEdgeModeSwitch(fx.job, fx.store, {
    repoDir: '/openflare',
    composeFile: 'docker-compose.all-in-one.yml',
    envFile,
    configRoot,
    targetMode: 'proxied',
    fetchImpl: fx.fetchImpl,
    execTextImpl: fx.execTextImpl,
  })
})

test('a failing completion log line does not fail a succeeded switch', async () => {
  const { envFile, configRoot } = await makeDeployment()
  await writeFile(
    envFile,
    'OPENFLARE_CLOUDFLARE_EDGE_MODE=dns-only\nOPENFLARE_WORKER_BASE_DOMAIN=example.com\n'
  )
  const fx = fixtures()
  const baseAppendLog = fx.store.appendLog
  fx.store.appendLog = async (job, line) => {
    if (line.startsWith('done:')) throw new Error('ENOSPC: no space left on device')
    return baseAppendLog(job, line)
  }
  await performEdgeModeSwitch(fx.job, fx.store, {
    repoDir: '/openflare',
    composeFile: 'docker-compose.all-in-one.yml',
    envFile,
    configRoot,
    targetMode: 'proxied',
    fetchImpl: fx.fetchImpl,
    execTextImpl: fx.execTextImpl,
  })
  assert.equal(fx.job.status, 'SUCCEEDED')
  assert.match(await readFile(envFile, 'utf8'), /OPENFLARE_CLOUDFLARE_EDGE_MODE=proxied/)
})

test('timedFetch aborts an in-flight body read at the overall deadline', async () => {
  // The peer controls body timing independently of the header phase: headers
  // arrive promptly, then the body stalls forever. The fetch deadline must
  // cover the body read, or a stalled peer holds the edge-mode job
  // non-terminal and every later mutating updater request 409s behind it.
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.write('{"stall":') // headers and a partial body arrive promptly…
    // …then nothing ever again: no end, no further chunks.
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const started = Date.now()
    const response = await timedFetch(`http://127.0.0.1:${server.address().port}/x`, {}, 150)
    // the header phase resolved well inside the deadline — the failure mode
    // being pinned is exactly what happens next
    assert.equal(response.status, 200)
    await assert.rejects(response.text(), /abort|terminated|TimeoutError/i)
    assert.ok(
      Date.now() - started < 2_000,
      'the body read must die at the deadline, not hang behind a stalled peer'
    )
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('timedFetch positive control: a complete response reads fine inside the deadline', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const response = await timedFetch(`http://127.0.0.1:${server.address().port}/x`, {}, 150)
    assert.equal(await response.text(), '{"ok":true}')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
