/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Batched worker-log export API and delivery-loop e2e. Requires DATABASE_URL
 * (CI provides Postgres); skipped otherwise.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { applySchema } from './applySchema.js'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { testLogStore, type LogWriteRecord } from './logstore/index.js'
import { runLogExportSweep } from './logExport/exporter.js'
import type { LogExportTransportConfig } from './logExport/config.js'
import {
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  verifyWebhookSignature,
} from './notifications/webhook.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'log-export-admin-token-0123456789abcdef'
const json = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

const logRecord = (
  workerId: string,
  tsMs: number,
  seq: number,
  message: string
): LogWriteRecord => ({
  workerId,
  teamId: workerId.slice(0, workerId.indexOf(':')),
  bootId: 'boot-1',
  seq,
  tsMs,
  level: 'info',
  kind: 'log',
  message,
  outcome: null,
  status: null,
  code: null,
  truncated: false,
  invocationId: null,
  meta: null,
  fields: null,
})

maybe('batched worker-log exports e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let strictApp: ReturnType<typeof createApp>
  let server: Server
  let hookBase = ''
  let hookStatus = 204
  const received: Array<{ headers: IncomingMessage['headers']; body: string }> = []
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`.replace(/[^a-z0-9-]/g, '-')
  const cell = `le-${suffix}`
  const team = `le-a-${suffix}`
  const otherTeam = `le-b-${suffix}`
  const secrets = createSecretsCipher('log-export-secrets-key-test-000000001')
  const logstore = testLogStore()
  const network = {
    allowHttp: true,
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    addressGuard: () => true,
  }
  const transport: LogExportTransportConfig = { network }

  async function call(
    target: typeof app,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = json
  ) {
    const res = await target.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }
  const api = (method: string, path: string, body?: unknown) => call(app, method, path, body)

  async function sweep(customTransport: LogExportTransportConfig = transport) {
    return runLogExportSweep({ pool, logstore, secrets, transport: customTransport })
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await applySchema(pool)
    const common = {
      metrics: testMetricsStore(),
      logstore,
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: ADMIN,
      secrets,
      signing: resolvePlaneSigningKey('log-export-signing-secret-0000000001'),
    }
    app = createApp({ ...common, logExports: transport })
    strictApp = createApp(common)
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict do nothing',
      [cell]
    )
    for (const id of [team, otherTeam]) {
      expect((await api('POST', '/api/v1/teams', { teamId: id, name: id })).status).toBe(201)
    }
    for (const id of [team, otherTeam]) {
      expect(
        (await api('POST', `/api/v1/cells/${cell}/workers`, { teamId: id, name: 'api' })).status
      ).toBe(201)
    }
    server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
        res.writeHead(hookStatus).end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    hookBase = `http://hooks.test:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    if (pool) {
      await pool
        .query('delete from plane_workers where id like $1', [`%${suffix}%`])
        .catch(() => {})
      await pool
        .query('delete from plane_api_keys where label like $1', [`log-export-${suffix}-%`])
        .catch(() => {})
      await pool
        .query('delete from plane_teams where team_id like $1', [`%${suffix}`])
        .catch(() => {})
      await pool.query('delete from plane_cells where cell_id=$1', [cell]).catch(() => {})
      await pool.end()
    }
    logstore.close()
  })

  it('creates, masks, reads, updates and deletes a webhook export without exposing secrets', async () => {
    const create = await api('POST', `/api/v1/teams/${team}/log-exports`, {
      name: 'archive',
      workerName: 'api',
      destination: { type: 'webhook', url: `${hookBase}/hooks/logs` },
      batchIntervalMs: 5_000,
      batchSize: 2,
      startAtMs: Date.now() - 60_000,
    })
    expect(create.status).toBe(201)
    const created = create.body.data.export
    const signingSecret = create.body.data.webhookSigningSecret as string
    expect(signingSecret).toMatch(/^whsec_/)
    expect(created.format).toBe('ndjson')
    expect(created.destination).toMatchObject({ type: 'webhook', secretConfigured: true })
    expect(JSON.stringify(created.destination)).not.toContain(signingSecret)

    const listed = await api('GET', `/api/v1/teams/${team}/log-exports`)
    expect(listed.status).toBe(200)
    const listedRow = listed.body.data.exports.find((row: any) => row.exportId === created.exportId)
    expect(listedRow).toBeTruthy()
    expect(listedRow.webhookSigningSecret).toBeUndefined()
    expect(JSON.stringify(listedRow)).not.toContain(signingSecret)

    const foreign = await api('GET', `/api/v1/teams/${otherTeam}/log-exports/${created.exportId}`)
    expect(foreign.status).toBe(404)

    const patch = await api('PATCH', `/api/v1/teams/${team}/log-exports/${created.exportId}`, {
      enabled: false,
    })
    expect(patch.status).toBe(200)
    expect(patch.body.data.export.enabled).toBe(false)
    // An unrelated patch must not reapply the create-time cadence defaults
    // over the operator's configured values.
    expect(patch.body.data.export.batchIntervalMs).toBe(5_000)
    expect(patch.body.data.export.batchSize).toBe(2)
    expect(patch.body.data.webhookSigningSecret).toBeUndefined()

    const removed = await api('DELETE', `/api/v1/teams/${team}/log-exports/${created.exportId}`)
    expect(removed.status).toBe(200)
    expect((await api('GET', `/api/v1/teams/${team}/log-exports/${created.exportId}`)).status).toBe(
      404
    )
  })

  it('rejects non-public webhook endpoints when the development HTTP override is absent', async () => {
    const strict = await call(strictApp, 'POST', `/api/v1/teams/${team}/log-exports`, {
      name: 'loopback',
      workerName: 'api',
      destination: { type: 'webhook', url: 'https://127.0.0.1:9000/hook' },
    })
    expect(strict.status).toBe(400)
  })

  it('enforces operator API key read and write scopes', async () => {
    const create = await api('POST', `/api/v1/teams/${team}/log-exports`, {
      name: 'scoped-key-export',
      workerName: 'api',
      destination: { type: 'webhook', url: `${hookBase}/hooks/logs` },
    })
    expect(create.status).toBe(201)
    const exportId = create.body.data.export.exportId as string
    const exportPath = `/api/v1/teams/${team}/log-exports/${exportId}`
    const mint = async (scopes: string[]) => {
      const key = await api('POST', '/api/v1/api-keys', {
        label: `log-export-${suffix}-${scopes[0]}`,
        scopes,
      })
      expect(key.status).toBe(201)
      return {
        authorization: `Bearer ${key.body.data.key.token}`,
        'content-type': 'application/json',
      }
    }
    const reader = await mint(['log-exports:read'])
    const writer = await mint(['log-exports:write'])
    const narrow = await mint(['observability:read'])

    expect((await call(app, 'GET', exportPath, undefined, reader)).status).toBe(200)
    expect((await call(app, 'PATCH', exportPath, { enabled: false }, reader)).status).toBe(403)
    expect((await call(app, 'GET', exportPath, undefined, narrow)).status).toBe(403)
    expect((await call(app, 'PATCH', exportPath, { enabled: true }, writer)).status).toBe(200)
    expect((await call(app, 'DELETE', exportPath, undefined, writer)).status).toBe(200)
  })

  it('can replace an unreadable sealed destination without depending on the old plaintext', async () => {
    const create = await api('POST', `/api/v1/teams/${team}/log-exports`, {
      name: 'destination-repair',
      workerName: 'api',
      destination: { type: 'webhook', url: `${hookBase}/hooks/logs` },
    })
    expect(create.status).toBe(201)
    const exportId = create.body.data.export.exportId as string
    await pool.query('update plane_log_exports set destination_sealed=$2 where export_id=$1', [
      exportId,
      'corrupt-sealed-value',
    ])
    const patch = await api('PATCH', `/api/v1/teams/${team}/log-exports/${exportId}`, {
      destination: {
        type: 's3',
        endpoint: 'https://s3.example.com',
        bucket: 'logs',
        accessKeyId: 'repair-access',
        secretAccessKey: 'repair-secret',
        region: 'auto',
      },
    })
    expect(patch.status, JSON.stringify(patch.body)).toBe(200)
    expect(patch.body.data.export.destination).toMatchObject({ type: 's3', bucket: 'logs' })
    expect((await api('DELETE', `/api/v1/teams/${team}/log-exports/${exportId}`)).status).toBe(200)
  })

  it('can replace an unreadable sealed webhook destination and generates a new secret', async () => {
    const create = await api('POST', `/api/v1/teams/${team}/log-exports`, {
      name: 'webhook-destination-repair',
      workerName: 'api',
      destination: { type: 'webhook', url: `${hookBase}/hooks/original` },
    })
    expect(create.status).toBe(201)
    const exportId = create.body.data.export.exportId as string
    await pool.query('update plane_log_exports set destination_sealed=$2 where export_id=$1', [
      exportId,
      'corrupt-sealed-value',
    ])
    const patch = await api('PATCH', `/api/v1/teams/${team}/log-exports/${exportId}`, {
      destination: { type: 'webhook', url: `${hookBase}/hooks/repaired` },
    })
    expect(patch.status, JSON.stringify(patch.body)).toBe(200)
    expect(patch.body.data.export.destination).toMatchObject({
      type: 'webhook',
      url: `${hookBase}/hooks/repaired`,
    })
    expect(patch.body.data.webhookSigningSecret).toMatch(/^whsec_/)
    expect((await api('DELETE', `/api/v1/teams/${team}/log-exports/${exportId}`)).status).toBe(200)
  })

  it('delivers signed NDJSON batches, retries without loss after receiver failure, and stops after delete', async () => {
    received.length = 0
    hookStatus = 204
    const create = await api('POST', `/api/v1/teams/${team}/log-exports`, {
      name: 'webhook-delivery',
      workerName: 'api',
      destination: { type: 'webhook', url: `${hookBase}/hooks/logs` },
      batchIntervalMs: 60_000,
      batchSize: 2,
      startAtMs: Date.now() - 60_000,
    })
    expect(create.status).toBe(201)
    const exportId = create.body.data.export.exportId as string
    const secret = create.body.data.webhookSigningSecret as string
    const patched = await api('PATCH', `/api/v1/teams/${team}/log-exports/${exportId}`, {
      destination: { type: 'webhook', url: `${hookBase}/hooks/logs-patched` },
    })
    expect(patched.status).toBe(200)
    expect(patched.body.data.webhookSigningSecret).toBeUndefined()
    const workerId = `${team}:api`
    const ts = Date.now()
    logstore.writeBatchInline(cell, 'boot-1', [
      logRecord(workerId, ts, 1, 'line-1'),
      logRecord(workerId, ts, 2, 'line-2'),
      logRecord(workerId, ts, 3, 'line-3'),
    ])

    expect((await sweep()).claimed).toBe(1)
    expect(received).toHaveLength(1)
    const firstLines = received[0]!.body
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(firstLines.map((row: any) => row.message)).toEqual(['line-1', 'line-2'])
    expect(received[0]!.headers['content-type']).toContain('application/x-ndjson')
    expect(
      verifyWebhookSignature(
        secret,
        String(received[0]!.headers[SIGNATURE_HEADER]),
        String(received[0]!.headers[TIMESTAMP_HEADER]),
        received[0]!.body
      )
    ).toBe(true)

    // The count-limited first batch leaves backlog, so the next attempt is
    // immediate rather than delayed by batchIntervalMs.
    expect((await sweep()).claimed).toBe(1)
    expect(received).toHaveLength(2)
    const secondLines = received[1]!.body
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(secondLines.map((row: any) => row.message)).toEqual(['line-3'])

    // A receiver failure does not move the watermark. The accepted-but-failed
    // row is delivered again after recovery, which is the documented
    // at-least-once duplicate case rather than silent loss.
    hookStatus = 500
    logstore.writeBatchInline(cell, 'boot-1', [logRecord(workerId, ts, 4, 'line-4')])
    await pool.query('update plane_log_exports set next_attempt_at=now() where export_id=$1', [
      exportId,
    ])
    expect((await sweep()).claimed).toBe(1)
    expect(received).toHaveLength(3)
    let state = await pool.query(
      'select consecutive_failures, last_error from plane_log_exports where export_id=$1',
      [exportId]
    )
    expect(Number(state.rows[0]?.consecutive_failures)).toBe(1)
    expect(String(state.rows[0]?.last_error)).toContain('500')
    await pool.query('update plane_log_exports set next_attempt_at=now() where export_id=$1', [
      exportId,
    ])
    hookStatus = 204
    expect((await sweep()).claimed).toBe(1)
    expect(received).toHaveLength(4)
    const retried = received[3]!.body
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(retried.map((row: any) => row.message)).toEqual(['line-4'])
    state = await pool.query(
      'select consecutive_failures, last_error from plane_log_exports where export_id=$1',
      [exportId]
    )
    expect(Number(state.rows[0]?.consecutive_failures)).toBe(0)
    expect(state.rows[0]?.last_error).toBeNull()

    const beforeDelete = received.length
    expect((await api('DELETE', `/api/v1/teams/${team}/log-exports/${exportId}`)).status).toBe(200)
    logstore.writeBatchInline(cell, 'boot-1', [logRecord(workerId, ts, 5, 'line-5')])
    expect((await sweep()).claimed).toBe(0)
    expect(received).toHaveLength(beforeDelete)
  })

  it('scopes a team-wide export to rows owned by that team only', async () => {
    received.length = 0
    hookStatus = 204
    const create = await api('POST', `/api/v1/teams/${team}/log-exports`, {
      name: 'team-wide-isolation',
      destination: { type: 'webhook', url: `${hookBase}/hooks/logs` },
      batchIntervalMs: 60_000,
      batchSize: 10,
    })
    expect(create.status).toBe(201)
    const exportId = create.body.data.export.exportId as string
    // Move past the creation millisecond so rows written by earlier tests are
    // strictly before startAtMs even on a fast machine.
    await new Promise((resolve) => setTimeout(resolve, 5))
    const ts = Date.now()
    logstore.writeBatchInline(cell, 'boot-1', [
      logRecord(`${team}:api`, ts, 20, 'own-team-line'),
      logRecord(`${otherTeam}:api`, ts, 20, 'foreign-team-line'),
    ])

    expect((await sweep()).claimed).toBe(1)
    expect(received).toHaveLength(1)
    const lines = received[0]!.body
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(lines.map((row: any) => row.message)).toEqual(['own-team-line'])
    expect(lines[0].teamId).toBe(team)
    expect((await api('DELETE', `/api/v1/teams/${team}/log-exports/${exportId}`)).status).toBe(200)
  })

  it('writes S3 batches under the destination prefix and retries the same object key', async () => {
    const puts: Array<{ key: string; body: string; contentType: string }> = []
    let failFirst = true
    const s3Transport: LogExportTransportConfig = {
      putObject: async (_dest, key, body, contentType) => {
        puts.push({
          key,
          body: typeof body === 'string' ? body : new TextDecoder().decode(body),
          contentType,
        })
        if (failFirst) {
          failFirst = false
          throw new Error('simulated uncertain write')
        }
        return { etag: '"test"' }
      },
    }
    const s3Start = Date.now()
    const create = await api('POST', `/api/v1/teams/${team}/log-exports`, {
      name: 's3-archive',
      workerName: 'api',
      destination: {
        type: 's3',
        endpoint: 'https://s3.example.com',
        bucket: 'logs',
        accessKeyId: 'access',
        secretAccessKey: 'secret',
        region: 'auto',
        prefix: 'archive/team',
      },
      batchIntervalMs: 60_000,
      batchSize: 10,
      startAtMs: s3Start,
    })
    expect(create.status).toBe(201)
    const exportId = create.body.data.export.exportId as string
    logstore.writeBatchInline(cell, 'boot-1', [logRecord(`${team}:api`, Date.now(), 10, 's3-line')])

    expect((await sweep(s3Transport)).claimed).toBe(1)
    await pool.query('update plane_log_exports set next_attempt_at=now() where export_id=$1', [
      exportId,
    ])
    expect((await sweep(s3Transport)).claimed).toBe(1)
    expect(puts).toHaveLength(2)
    expect(puts[0]!.key).toBe(puts[1]!.key)
    expect(puts[1]!.key).toMatch(/^archive\/team\/.*\.ndjson$/)
    expect(puts[1]!.contentType).toBe('application/x-ndjson')
    expect(
      puts[1]!.body
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).message)
    ).toEqual(['s3-line'])
    await api('DELETE', `/api/v1/teams/${team}/log-exports/${exportId}`)
  })

  it('redacts reflected destination credential material from stored delivery errors', async () => {
    const accessKeyId = `akexp_SENTINEL_${Math.random().toString(16).slice(2, 10)}`
    // `"`, `/`, `+` and `=` make the raw, URL-encoded and base64 forms distinct.
    const secretAccessKey = `skexp_SENTINEL_${Math.random().toString(16).slice(2, 10)}"/+=`
    const leaky = `endpoint echoed ${accessKeyId} ${secretAccessKey} ${encodeURIComponent(secretAccessKey)} ${Buffer.from(secretAccessKey).toString('base64')}`
    const s3Transport: LogExportTransportConfig = {
      putObject: async () => {
        throw new Error(leaky)
      },
    }
    const create = await api('POST', `/api/v1/teams/${team}/log-exports`, {
      name: 's3-leak-check',
      workerName: 'api',
      destination: {
        type: 's3',
        endpoint: 'https://s3.example.com',
        bucket: 'logs',
        accessKeyId,
        secretAccessKey,
        region: 'auto',
      },
      batchSize: 10,
      startAtMs: Date.now() - 60_000,
    })
    expect(create.status).toBe(201)
    const exportId = create.body.data.export.exportId as string
    logstore.writeBatchInline(cell, 'boot-1', [
      logRecord(`${team}:api`, Date.now(), 90, 'leak-check-line'),
    ])

    expect((await sweep(s3Transport)).claimed).toBe(1)
    const forms = [
      accessKeyId,
      secretAccessKey,
      encodeURIComponent(secretAccessKey),
      Buffer.from(secretAccessKey).toString('base64'),
    ]
    const state = await pool.query('select last_error from plane_log_exports where export_id=$1', [
      exportId,
    ])
    const storedError = String(state.rows[0]?.last_error ?? '')
    expect(storedError).toContain('[redacted]')
    for (const form of forms) expect(storedError).not.toContain(form)
    const read = await api('GET', `/api/v1/teams/${team}/log-exports/${exportId}`)
    expect(read.status).toBe(200)
    // The access key id is public destination metadata (as in the backup
    // destination API); the secret key must never appear in any form.
    const responseText = JSON.stringify(read.body)
    for (const form of forms.slice(1)) expect(responseText).not.toContain(form)
    expect(read.body.data.export.lastError).not.toContain(accessKeyId)
    await api('DELETE', `/api/v1/teams/${team}/log-exports/${exportId}`)
  })

  it('cascades worker-scoped export configuration when the worker is deleted', async () => {
    const create = await api('POST', `/api/v1/teams/${team}/log-exports`, {
      name: 'worker-scoped',
      workerName: 'api',
      destination: { type: 'webhook', url: `${hookBase}/hooks/logs` },
    })
    expect(create.status).toBe(201)
    const exportId = create.body.data.export.exportId as string
    expect((await api('DELETE', `/api/v1/cells/${cell}/teams/${team}/workers/api`)).status).toBe(
      200
    )
    const rows = await pool.query(
      'select count(*)::int as n from plane_log_exports where export_id=$1',
      [exportId]
    )
    expect(rows.rows[0]!.n).toBe(0)
    expect((await sweep()).claimed).toBe(0)
    // Restore the deleted worker row for tests that run later in this file.
    expect(
      (await api('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: 'api' })).status
    ).toBe(201)
  })
})
