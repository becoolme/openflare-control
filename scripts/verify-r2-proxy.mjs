// Run against a dedicated all-in-one cell. Read credentials from a private
// fixture file; never print request bodies, browser snapshots or signing keys.
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
const { chromium } = createRequire(new URL('../apps/console/package.json', import.meta.url))(
  'playwright'
)
const fixture = process.argv[2]
assert.ok(
  fixture && ((await stat(fixture)).mode & 0o077) === 0,
  'Expected a private (0600) JSON fixture'
)
const f = JSON.parse(await readFile(fixture, 'utf8'))
const cell = '/api/v1/cells/' + f.cell
const run = randomUUID().slice(0, 8)
const team = 'proxy-' + run,
  worker = 'mount-' + run
async function api(method, path, body) {
  const r = await fetch(f.plane + path, {
    method,
    headers: { Authorization: 'Bearer ' + f.admin, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const j = await r.json()
  if (!r.ok)
    throw Error(
      method + ' ' + path + ' ' + r.status + ' ' + String(j.error?.message ?? j.error?.code ?? '')
    )
  return j.data
}
async function wait(fn, label, ms = 180000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await delay(500)
  }
  throw Error('Timeout: ' + label)
}
async function applied(rev) {
  await wait(
    async () =>
      (await api('GET', cell + '/publications/' + rev)).publication.ackStatus === 'APPLIED',
    'cell ACK'
  )
}
async function op(bucket, kind, payload) {
  const { opId } = await api('POST', cell + '/r2/buckets/' + bucket + '/ops', { kind, payload })
  const { op } = await api('GET', cell + '/ops/' + opId + '?waitMs=30000')
  assert.equal(op.status, 'DONE', op.error)
  return op.result
}
async function ingress(path, options = {}) {
  const reply = await new Promise((resolve, reject) => {
    const req = http.request(
      f.ingress + path,
      { method: options.method, headers: { host: host, connection: 'close' } },
      (res) => {
        const chunks = []
        res.on('data', (b) => chunks.push(b))
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode, bytes: Buffer.concat(chunks) }))
      }
    )
    req.on('error', reject)
    req.end(options.body)
  })
  return new Response(reply.bytes, { status: reply.status })
}
function direct(target, prefix, key, method = 'GET') {
  // curl config on stdin keeps both key halves out of process arguments.
  const credentials = target.credentials
  const values = {
    url: target.directEndpoint + '/' + target.bucket + '/' + prefix + key,
    user: credentials.accessKeyId + ':' + credentials.secretAccessKey,
    request: method,
    'aws-sigv4': 'aws:amz:' + (target.region ?? 'auto') + ':s3',
  }
  const cfg = Object.entries(values)
    .map(([k, v]) => k + ' = ' + JSON.stringify(v))
    .join('\n')
  const r = spawnSync('curl', ['-fsS', '--max-time', '20', '--config', '-'], { input: cfg })
  assert.equal(
    r.status,
    0,
    'independent signed ' + method + ' ' + target.type + ' ' + String(r.stderr)
  )
  return r.stdout
}
await api('POST', '/api/v1/teams', { teamId: team, name: team })
await api('POST', cell + '/workers', { teamId: team, name: worker })
const deploy = cell + '/teams/' + team + '/workers/' + worker + '/deploy-source'
const module = (text) => [{ name: 'main.js', type: 'esModule', text }]
const { hostnames } = await api('GET', cell + '/teams/' + team + '/workers/' + worker)
const host = hostnames.find((h) => h.kind === 'MANAGED').hostname
const seed = await api('POST', deploy, {
  modules: module('export default {fetch(){return new Response("ready")}}'),
})
await applied(seed.revision)
console.log('Test Worker active')
const browser = await chromium.launch()
const ctx = await browser.newContext()
const signIn = await ctx.request.post(f.console + '/api/v1/auth/sign-in', {
  headers: { 'x-openflare-console-request': '1' },
  data: { login: 'admin', password: f.consolePassword },
})
if (signIn.status() !== 201) throw new Error('console sign-in failed: ' + signIn.status())
try {
  await ctx.addCookies(
    ['team', 'cell'].map((k) => ({
      name: 'openflare-' + k,
      value: k === 'team' ? team : f.cell,
      url: f.console,
    }))
  )
  const page = await ctx.newPage()
  page.setDefaultTimeout(15000)
  await page.goto(f.console + '/r2')
  const mounts = []
  for (const [i, t] of f.targets.entries()) {
    const name = 'mount-' + i + '-' + run
    await page.getByRole('button', { name: 'Create bucket', exact: true }).click()
    const dlg = page.getByRole('dialog')
    await dlg.getByPlaceholder('my-bucket').fill(name)
    await dlg.getByRole('combobox').first().selectOption(t.type)
    await dlg.getByLabel('Remote bucket').fill(t.bucket)
    if (t.type === 's3') await dlg.getByLabel('AWS region').fill(t.region)
    else await dlg.getByLabel('Account ID').fill(t.accountId)
    await dlg.getByLabel('Access Key ID').fill(t.credentials.accessKeyId)
    await dlg.getByLabel('Secret Access Key').fill(t.credentials.secretAccessKey)
    await dlg.getByLabel('Test write and cleanup').check()
    await dlg.getByRole('button', { name: 'Test connection' }).click()
    await wait(
      async () => {
        const message = await dlg.getByRole('status').textContent()
        if (message && !['Testing…', 'Read/write verified'].includes(message))
          throw Error('Preflight ' + t.type + ': ' + message)
        return message === 'Read/write verified'
      },
      'read/write preflight',
      60000
    )
    await dlg.getByRole('button', { name: 'Create', exact: true }).click()
    await dlg.waitFor({ state: 'hidden', timeout: 12000 })
    /** @type {{ backend: { type: string, prefix: string }, backend_state?: string } | null} */
    let mount = null
    await wait(async () => {
      const { buckets } = await api('GET', cell + '/r2/buckets?teamId=' + team)
      mount = buckets.find((b) => b.bucket_name === name) ?? null
      assert.ok(mount?.backend_state !== 'failed', 'Connection probe failed for ' + t.type)
      return mount?.backend_state === 'ready'
    }, 'mount ready ' + t.type)
    if (!mount) throw new Error('R2 mount not created for ' + t.type)
    assert.equal(mount.backend.type, t.type)
    assert.ok(!JSON.stringify(mount).includes(t.credentials.secretAccessKey))
    mounts.push({ t, name, prefix: mount.backend.prefix })
    console.log('Console created and cell probed ' + t.type)
  }
  const source = `export default {
    async fetch(request, env) {
      const url = new URL(request.url)
      if (url.pathname === '/ready') return new Response('proxy-worker')
      const [, binding, key] = url.pathname.split('/')
      const bucket = env[binding]
      const action = url.searchParams.get('action')
      if (action === 'start') return new Response((await bucket.createMultipartUpload(key)).uploadId)
      if (action === 'complete' || action === 'abort') {
        const upload = bucket.resumeMultipartUpload(key, url.searchParams.get('uploadId'))
        if (action === 'abort') await upload.abort()
        else {
          const part = await upload.uploadPart(1, await request.arrayBuffer())
          await upload.complete([part])
        }
        return new Response('ok')
      }
      if (action === 'range') {
        const obj = await bucket.get(key, { range: { offset: 1, length: 2 } })
        return new Response(obj.body)
      }
      if (request.method === 'PUT') {
        await bucket.put(key, await request.arrayBuffer(), { customMetadata: { origin: 'worker' } })
        return new Response('ok')
      }
      const obj = await bucket.get(key)
      return new Response(obj?.body, { status: obj ? 200 : 404 })
    }
  }`
  const bindingConfig = {
    modules: module(source),
    bindings: mounts.map((m, i) => ({
      name: 'STORE' + i,
      type: 'R2',
      resourceId: m.name,
      permissionRead: true,
      permissionWrite: true,
    })),
  }
  const pub = await api('POST', deploy, bindingConfig)
  await applied(pub.revision)
  await wait(
    async () => (await (await ingress('/ready')).text()) === 'proxy-worker',
    'new Worker serving'
  )
  for (const [i, { name, t, prefix }] of mounts.entries()) {
    const bytes = Buffer.from([0, 255, 128, i, 13, 10])
    const put = await ingress('/STORE' + i + '/same-key', { method: 'PUT', body: bytes })
    assert.equal(put.status, 200, 'Worker put ' + t.type)
    assert.equal(await put.text(), 'ok')
    const result = await op(name, 'R2_GET', { key: 'same-key' })
    assert.equal(result.found, true, t.type + ' data op must see Worker bytes')
    assert.equal(result.object.customMetadata.origin, 'worker')
    assert.deepEqual(Buffer.from(result.bodyBase64, 'base64'), bytes)
    assert.deepEqual(direct(t, prefix, 'same-key'), bytes)
    const back = Buffer.from('plane-' + run + '-' + i)
    await op(name, 'R2_PUT', { key: 'from-plane', bodyBase64: back.toString('base64') })
    assert.deepEqual(
      Buffer.from(await (await ingress('/STORE' + i + '/from-plane')).arrayBuffer()),
      back
    )
    assert.deepEqual(direct(t, prefix, 'from-plane'), back)
    const stats = await api('GET', cell + '/r2/buckets/' + name + '/stats?refresh=1&waitMs=15000')
    assert.equal(stats.objects, 2, stats.error)
    assert.equal(stats.sizeBytes, bytes.length + back.length)
  }
  for (const [i, { name, t, prefix }] of mounts.entries()) {
    assert.deepEqual(
      Buffer.from(await (await ingress('/STORE' + i + '/same-key?action=range')).arrayBuffer()),
      Buffer.from([255, 128])
    )
    const multi = '/STORE' + i + '/multipart'
    const begin = await ingress(multi + '?action=start', { method: 'POST' })
    assert.equal(begin.status, 200, 'start multipart')
    const upload = encodeURIComponent(await begin.text())
    const path = cell + '/r2/buckets/' + name
    await assert.rejects(api('DELETE', path), /409/)
    for (const valid of [false, true]) {
      const credentials = valid
        ? t.credentials
        : { ...t.credentials, secretAccessKey: 'invalid-test-credential' }
      await api('POST', path + '/probe', { credentials })
      await wait(async () => {
        const { buckets } = await api('GET', cell + '/r2/buckets?teamId=' + team)
        const mount = buckets.find((b) => b.bucket_name === name)
        assert.equal(mount.backend_state, 'ready')
        if (mount.last_probe === 'pending') return false
        assert.equal(mount.last_probe, valid ? 'connected' : 'failed')
        return true
      }, 'credential probe')
      assert.ok((await op(name, 'R2_GET', { key: 'same-key' })).found)
    }
    const body = Buffer.from('multipart-' + run + '-' + i)
    const completed = await ingress(multi + '?action=complete&uploadId=' + upload, {
      method: 'POST',
      body,
    })
    assert.equal(completed.status, 200, 'multipart completion after rotation ' + t.type)
    assert.deepEqual(direct(t, prefix, 'multipart'), body)
    await op(name, 'R2_DELETE', { keys: ['multipart'] })
    const started = await ingress(multi + '?action=start', { method: 'POST' })
    assert.equal(started.status, 200)
    const aborted = await ingress(
      multi + '?action=abort&uploadId=' + encodeURIComponent(await started.text()),
      { method: 'POST' }
    )
    assert.equal(aborted.status, 200, 'multipart abort ' + t.type)
  }
  // Both mounts still hold their own bytes after writing the same logical key.
  for (const [i, { name, t, prefix }] of mounts.entries()) {
    assert.equal(direct(t, prefix, 'same-key')[3], i)
    await op(name, 'R2_DELETE', { keys: ['same-key'] })
    assert.equal((await ingress('/STORE' + i + '/same-key')).status, 404)
  }
  const unbound = await api('POST', deploy, {
    modules: module('export default {fetch(){return new Response("unbound")}}'),
    bindings: [],
  })
  await applied(unbound.revision)
  await wait(async () => (await (await ingress('/ready')).text()) === 'unbound', 'Worker unbound')
  async function detach(path, expectEmpty) {
    const { opId } = await api('DELETE', path)
    assert.ok(opId)
    await wait(async () => {
      const { op } = await api('GET', cell + '/ops/' + opId + '?waitMs=10000')
      if (op.status === 'PENDING') return false
      assert.equal(op.status, 'DONE', op.error)
      assert.equal(op.result.emptyUploads, expectEmpty)
      return true
    }, 'detach')
  }
  const detachResults = await Promise.allSettled(
    mounts.map(async ({ name, t, prefix }, i) => {
      const path = cell + '/r2/buckets/' + name
      // Create an unfinished upload directly at the remote. Detach must discover
      // it even though neither the Worker nor the controller initiated the upload.
      const xml = direct(t, prefix, 'held?uploads=', 'POST').toString()
      const uploadId = xml.match(/<UploadId>([^<]+)<\/UploadId>/)?.[1]
      assert.ok(uploadId, 'remote multipart initiation')
      try {
        await detach(path, false)
        const { buckets } = await api('GET', cell + '/r2/buckets?teamId=' + team)
        assert.equal(buckets.find((b) => b.bucket_name === name)?.last_probe, 'unfinished-uploads')
      } finally {
        direct(t, prefix, 'held?uploadId=' + encodeURIComponent(uploadId), 'DELETE')
      }
      await detach(path, true)
      const { buckets } = await api('GET', cell + '/r2/buckets?teamId=' + team)
      assert.ok(!buckets.some((b) => b.bucket_name === name))
      assert.equal(direct(t, prefix, 'from-plane').toString(), 'plane-' + run + '-' + i)
      direct(t, prefix, 'from-plane', 'DELETE')
    })
  )
  for (const outcome of detachResults) if (outcome.status === 'rejected') throw outcome.reason
  console.log(
    'PASS read/write preflight, failed and successful rotation, bound-Worker guard and remote data preservation after detach'
  )
  console.log(
    'PASS console → plane → cell → Worker → remote; independent signed reads, isolation and deletes'
  )
} finally {
  await browser.close()
}
