// @vitest-environment node
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createInterface } from 'node:readline'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { api, bootHarness, PASSWORD, TOKEN } from './harness.js'
// @ts-expect-error -- workspace source factory
import { createPlaneStore } from '../../plane/src/store.js'

const exec = promisify(execFile)
const maybe =
  process.env.DATABASE_URL && process.env.QUEUE_HTTP_BRIDGE && process.env.OF_BIN ? it : it.skip
maybe(
  'HTTP pull through console, management API, production executor, SQLite and Rust CLI',
  async () => {
    const harness = await bootHarness()
    const bridge = spawn(process.env.QUEUE_HTTP_BRIDGE!, [], { stdio: ['pipe', 'pipe', 'inherit'] })
    const lines = createInterface({ input: bridge.stdout! })[Symbol.asyncIterator]()
    let stopped = false
    const cell = 'pull-e2e'
    const team = 'pull-team'
    const call = (method: string, path: string, body?: unknown) =>
      api(harness.consolePort, method, path, body)
    let loop: Promise<void> | undefined
    const browser = await chromium.launch()
    try {
      expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
      expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'Pull' })).status).toBe(201)
      await createPlaneStore(harness.pool).recordCellCapabilities(cell, {
        cron: true,
        assets: true,
        queueHttpPull: true,
        queueHttpDlq: true,
      })
      const made = await call('POST', `/api/v1/cells/${cell}/queues`, {
        teamId: team,
        name: 'pull-test',
      })
      const id = (made.body as { data: { queue: { queue_id: string } } }).data.queue.queue_id
      const base = `/api/v1/cells/${cell}/queues/${id}`
      const issued = await call('POST', `/api/v1/cells/${cell}/token`, {})
      const cellToken = (issued.body as { data: { token: string } }).data.token
      const target = harness.planeServer.address() as { port: number }
      const cellChannel = `http://127.0.0.1:${target.port}/api/internal/clusters/${cell}/vrt/cell-ops`
      // Exercise real cell pull/ACK HTTP endpoints. The bridge runs the
      // production executor and vrt-sql router with isolated SQLite storage.
      loop = (async () => {
        while (!stopped) {
          const response = await fetch(cellChannel, {
            headers: { authorization: `Bearer ${cellToken}` },
          })
          if (!response.ok) throw new Error(await response.text())
          const doc = (await response.json()) as { data: { ops: Record<string, unknown>[] } }
          for (const op of doc.data.ops) {
            bridge.stdin!.write(JSON.stringify({ ...op, workerId: op.workerId ?? '' }) + '\n')
            const line = await lines.next()
            if (line.done) throw new Error('runtime bridge exited')
            const ack = JSON.parse(line.value)
            const response = await fetch(cellChannel + '/ack', {
              method: 'POST',
              headers: { authorization: `Bearer ${cellToken}`, 'content-type': 'application/json' },
              body: JSON.stringify({ acks: [ack] }),
            })
            if (!response.ok)
              throw new Error(`cell acknowledgement rejected: ${await response.text()}`)
          }
          await new Promise((r) => setTimeout(r, 20))
        }
      })()
      void loop.catch(() => undefined) // Awaited in finally, including transport failures.
      const dir = await mkdtemp(join(tmpdir(), 'of-http-pull-'))
      await writeFile(
        join(dir, 'config.json'),
        JSON.stringify({
          schemaVersion: 1,
          currentProfile: 'test',
          profiles: {
            test: {
              url: `http://127.0.0.1:${target.port}`,
              token: TOKEN,
              cellId: cell,
              teamId: team,
            },
          },
        }),
        { mode: 0o600 }
      )
      const cli = async (...args: string[]) =>
        JSON.parse(
          (
            await exec(process.env.OF_BIN!, ['queues', ...args], {
              env: { ...process.env, OF_CONFIG_HOME: dir },
            })
          ).stdout
        )
      expect((await cli('consumer', 'http', 'add', id)).enabled).toBe(true)
      const operation = async (endpoint: string, body: unknown) => {
        const res = await call('POST', base + '/' + endpoint, body)
        expect(res.status).toBe(202)
        const op = (res.body as { data: { opId: string } }).data.opId
        for (let i = 0; i < 200; i++) {
          const {
            rows: [row],
          } = await harness.pool.query('select * from plane_cell_ops where id=$1', [op])
          if (row.status === 'DONE') return row.result
          if (row.status === 'FAILED') throw new Error(row.error)
          await new Promise((r) => setTimeout(r, 25))
        }
        throw new Error('operation timeout')
      }
      await operation('messages', {
        messages: [
          { body: 'hello', contentType: 'text' },
          { body: '{"x":1}', contentType: 'json' },
        ],
      })
      const ctx = await browser.newContext({
        httpCredentials: { username: 'admin', password: PASSWORD },
      })
      const page = await ctx.newPage()
      await page.goto(`http://127.0.0.1:${harness.consolePort}/queues/pull-test?id=${id}`)
      await page.getByRole('button', { name: 'Pull messages', exact: true }).click()
      await page.getByText('hello', { exact: true }).waitFor()
      expect(await page.getByRole('button', { name: 'Acknowledge', exact: true }).count()).toBe(2)
      await page.getByRole('button', { name: 'Acknowledge', exact: true }).first().click()
      await expect
        .poll(() => page.getByRole('button', { name: 'Retry', exact: true }).count())
        .toBe(1)
      await page.getByRole('button', { name: 'Retry', exact: true }).click()
      await page.waitForFunction(() => !document.querySelector('pre'))
      const batch = await cli('pull', id, '--batch-size', '1', '--visibility-timeout-ms', '150')
      expect(batch.messages).toHaveLength(1)
      expect(batch.messages[0].attempts).toBe(2)
      const nextBody = batch.messages[0].body
      expect(['hello', 'eyJ4IjoxfQ==']).toContain(nextBody)
      await new Promise((r) => setTimeout(r, 180))
      const next = await cli('pull', id)
      expect(next.messages[0].attempts).toBe(3)
      const ackFile = join(dir, 'ack.json')
      await writeFile(ackFile, JSON.stringify({ acks: [{ lease_id: batch.messages[0].lease_id }] }))
      expect((await cli('ack', id, '--file', ackFile)).ackCount).toBe(0)
      await writeFile(ackFile, JSON.stringify({ acks: [{ lease_id: next.messages[0].lease_id }] }))
      expect((await cli('ack', id, '--file', ackFile)).ackCount).toBe(1)
      expect((await cli('pull', id)).messages).toEqual([])
      await page.getByRole('button', { name: 'Disable', exact: true }).click()
      await page.getByRole('button', { name: 'Enable', exact: true }).waitFor()
      await page.getByRole('button', { name: 'Enable', exact: true }).click()
      await page.getByRole('button', { name: 'Disable', exact: true }).waitFor()
      await page.getByLabel('Maximum retries').fill('0')
      await page.getByLabel('Dead-letter queue').fill('failed-jobs')
      await page.getByRole('button', { name: 'Save consumer', exact: true }).click()
      await expect
        .poll(async () => {
          const {
            rows: [queue],
          } = await harness.pool.query(
            'select http_dead_letter_queue_id from plane_queues where queue_id=$1',
            [id]
          )
          return queue.http_dead_letter_queue_id as string | null
        })
        .not.toBeNull()
      const {
        rows: [configured],
      } = await harness.pool.query(
        'select http_dead_letter_queue_id from plane_queues where queue_id=$1',
        [id]
      )
      const dlqId = configured.http_dead_letter_queue_id as string
      expect((await call('DELETE', `/api/v1/cells/${cell}/queues/${dlqId}`)).status).toBe(409)
      expect((await cli('consumer', 'http', 'add', dlqId)).enabled).toBe(true)
      await operation('messages', { messages: [{ body: 'dead-letter-body', contentType: 'text' }] })
      const doomed = await cli('pull', id, '--visibility-timeout-ms', '1')
      expect(doomed.messages[0].body).toBe('dead-letter-body')
      // The data-plane sweeper must forward on visibility expiry even
      // when the external consumer never polls the source again.
      let forwarded = { messages: [] as { body: string; attempts: number }[] }
      for (let attempt = 0; attempt < 20 && !forwarded.messages.length; attempt++) {
        await new Promise((r) => setTimeout(r, 150))
        forwarded = await cli('pull', dlqId)
      }
      expect(forwarded.messages).toHaveLength(1)
      expect(forwarded.messages[0].body).toBe('dead-letter-body')
      expect(forwarded.messages[0].attempts).toBe(1)
      // Configure the same route through the profile-aware CLI as well.
      expect(
        (
          await cli(
            'consumer',
            'http',
            'add',
            id,
            '--dead-letter-queue',
            'failed-jobs',
            '--max-retries',
            '0'
          )
        ).deadLetterQueueId
      ).toBe(dlqId)
      expect((await cli('pull', id)).messages).toEqual([])
      expect((await cli('pull', dlqId)).messages).toEqual([])
      expect((await cli('consumer', 'http', 'remove', id)).enabled).toBe(false)
      expect((await call('POST', base + '/messages/pull', {})).status).toBe(409)
    } finally {
      stopped = true
      await loop
      bridge.stdin!.end()
      await browser.close()
      await harness.close()
    }
  },
  90000
)
