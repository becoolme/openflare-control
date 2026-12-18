import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ProcessTimeoutError, runProcess } from '../lib/proc.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForProcessDeath(pid, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let alive = true
    try {
      process.kill(pid, 0)
    } catch {
      alive = false
    }
    if (!alive) return
    if (Date.now() > deadline) throw new Error(`process ${pid} is still alive`)
    await sleep(25)
  }
}

test('stderr is capped while it is captured instead of after buffering', async () => {
  const error = await runProcess(
    process.execPath,
    ['-e', 'process.stderr.write("x".repeat(10000)); process.exit(3)'],
    { stderrLimit: 128 }
  ).catch((caught) => caught)
  assert.equal(error.exitCode, 3)
  assert.equal(error.stderr.length, 128)
  assert.match(error.message, /exit 3/)
})

test('a child that never exits is terminated, force-killed as needed and reaped', async () => {
  let output = ''
  const started = Date.now()
  const error = await runProcess(
    process.execPath,
    [
      '-e',
      'process.stdout.write(`pid ${process.pid}\n`); process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)',
    ],
    {
      timeoutMs: 100,
      killGraceMs: 75,
      reapGraceMs: 500,
      onStdout: (chunk) => {
        output += chunk.toString('utf8')
      },
    }
  ).catch((caught) => caught)

  assert.ok(error instanceof ProcessTimeoutError)
  assert.equal(error.code, 'BACKUP_PROCESS_TIMEOUT')
  assert.equal(error.childReaped, true)
  assert.match(error.message, /timed out after 100 ms/)
  assert.ok(Date.now() - started < 3_000, 'termination and reaping stay bounded')
  const pid = Number(/pid (\d+)/.exec(output)?.[1])
  assert.ok(pid > 0, `expected the test double to print its pid, got ${JSON.stringify(output)}`)
  await waitForProcessDeath(pid)
})

test(
  'timeout kills the whole process group, including helpers spawned by the direct child',
  { skip: process.platform === 'win32' },
  async () => {
    let output = ''
    const script = [
      "const { spawn } = require('node:child_process')",
      "const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'])",
      'process.stdout.write(`parent ${process.pid} child ${child.pid}\\n`)',
      'setInterval(() => {}, 1000)',
    ].join('\n')
    const error = await runProcess(process.execPath, ['-e', script], {
      timeoutMs: 100,
      killGraceMs: 75,
      reapGraceMs: 500,
      onStdout: (chunk) => {
        output += chunk.toString('utf8')
      },
    }).catch((caught) => caught)

    assert.ok(error instanceof ProcessTimeoutError)
    const match = /parent (\d+) child (\d+)/.exec(output)
    assert.ok(match, `expected parent and helper pids, got ${JSON.stringify(output)}`)
    await waitForProcessDeath(Number(match[1]))
    await waitForProcessDeath(Number(match[2]))
  }
)

test('external cancellation preserves the typed cancellation reason', async () => {
  const controller = new AbortController()
  const reason = new Error('backup job cancelled: plane lease lost')
  reason.code = 'BACKUP_LEASE_LOST'
  setTimeout(() => controller.abort(reason), 30)

  const error = await runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    signal: controller.signal,
    killGraceMs: 50,
    reapGraceMs: 300,
  }).catch((caught) => caught)

  assert.equal(error, reason)
  assert.equal(error.childReaped, true)
})
