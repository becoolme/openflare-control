#!/usr/bin/env node
/** I: execute the public kv-d1 template through an already-running real
 * all-in-one/workerd data plane. This is deliberately an execution harness,
 * not a static wiring assertion: it creates a unique team/worker and requires
 * /notes plus /visits responses through ingress. */
import { mkdirSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { verifyTemplateRouting } from './verify-template-routing.mjs'

const plane = process.env.E2E_PLANE_URL ?? 'http://127.0.0.1:8787'
const ingressUrl = process.env.E2E_INGRESS_URL ?? 'http://127.0.0.1:8080'
const token = process.env.PLANE_ADMIN_TOKEN
if (!token) throw new Error('PLANE_ADMIN_TOKEN is required')
const suffix = Math.random().toString(36).slice(2, 8)
const team = `tplsmk${suffix}`
const name = `tpl-${suffix}`
const cell = process.env.OF_CELL_ID ?? 'local'

async function api(method, path, body) {
  const headers = { authorization: `Bearer ${token}` }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${plane}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return {
    status: res.status,
    body: (res.headers.get('content-type') ?? '').includes('json')
      ? JSON.parse(text || 'null')
      : text,
  }
}
async function waitFor(fn, label, timeoutMs = 60_000, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`${label} timed out${last ? `: ${last.message ?? last}` : ''}`)
}
function ingress(host, path) {
  const url = new URL(ingressUrl)
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: url.hostname,
        port: url.port,
        path,
        method: 'GET',
        headers: { host, connection: 'close' },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') })
        )
      }
    )
    req.on('error', reject)
    req.end()
  })
}

const started = Date.now()
const teamCreate = await api('POST', '/api/v1/teams', { teamId: team, name: 'template smoke' })
if (![201, 409].includes(teamCreate.status)) {
  throw new Error(`team create failed: ${teamCreate.status} ${JSON.stringify(teamCreate.body)}`)
}
await verifyTemplateRouting({ api, waitFor, ingress, cell, team, name })
const report = {
  schemaVersion: 1,
  mechanism: 'I-template-real-workerd-smoke',
  generatedAt: new Date().toISOString(),
  plane,
  ingress: ingressUrl,
  cell,
  team,
  worker: name,
  durationMs: Date.now() - started,
  assertions: [
    'template creation and idempotent template-deployment accepted',
    'publication reached APPLIED on the real cell',
    'managed hostname served /notes through ingress',
    'KV /visits incremented through real worker execution and control-plane KV op readback',
    'default hostname disable/enable reconfigured ingress routing',
  ],
  ok: true,
}
mkdirSync('contract/reports', { recursive: true })
writeFileSync(
  'contract/reports/template-workerd-smoke.json',
  `${JSON.stringify(report, null, 2)}\n`
)
console.log(`template workerd smoke passed: cell=${cell} team=${team} worker=${name}`)
