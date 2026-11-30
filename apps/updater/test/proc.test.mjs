import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execText, execToFile, ExecTimeoutError } from '../lib/proc.mjs'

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

test('a fast command resolves normally with a deadline configured', async () => {
  const result = await execText(process.execPath, ['-e', 'process.stdout.write("fast-ok")'], {
    timeoutMs: 5_000,
  })
  assert.equal(result.stdout, 'fast-ok')
})

test('a fast command without a deadline behaves exactly as before', async () => {
  const result = await execText(process.execPath, ['-e', 'process.stdout.write("plain-ok")'])
  assert.equal(result.stdout, 'plain-ok')
})

test('a child that never exits is killed and rejects as a typed timeout', async () => {
  const started = Date.now()
  await assert.rejects(
    execText(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      timeoutMs: 200,
      killGraceMs: 100,
    }),
    (error) => {
      assert.ok(error instanceof ExecTimeoutError, 'the rejection is the typed timeout error')
      assert.equal(error.code, 'EXEC_TIMEOUT')
      assert.equal(error.timeoutMs, 200)
      assert.match(error.message, /timed out after 200ms/)
      return true
    }
  )
  assert.ok(
    Date.now() - started < 5_000,
    'the promise rejects at the deadline instead of waiting for the child'
  )
})

test(
  'the whole process group is killed on timeout, not just the direct child',
  { skip: process.platform === 'win32' },
  async () => {
    const script = [
      "const { spawn } = require('node:child_process')",
      "const grandchild = spawn(process.execPath, ['-e', 'setInterval(()=>{},1e3)'], { stdio: 'ignore' })",
      "process.stdout.write('child ' + process.pid + ' grandchild ' + grandchild.pid + '\\n')",
      'setInterval(()=>{},1e3)',
    ].join('\n')
    const error = await execText(process.execPath, ['-e', script], {
      timeoutMs: 300,
      killGraceMs: 100,
    }).catch((caught) => caught)
    assert.ok(error instanceof ExecTimeoutError)
    const match = /child (\d+) grandchild (\d+)/.exec(error.stdout ?? '')
    assert.ok(match, `expected child/grandchild pids in captured stdout, got: ${error.stdout}`)
    const childPid = Number(match[1])
    const grandchildPid = Number(match[2])
    // The grandchild never receives a direct signal path through the parent —
    // it can only die because the deadline signalled the whole process group.
    await waitForProcessDeath(childPid)
    await waitForProcessDeath(grandchildPid)
  }
)

test(
  'a child that ignores SIGTERM is still killed after the escalation grace',
  { skip: process.platform === 'win32' },
  async () => {
    const script = [
      'process.on("SIGTERM", () => {})',
      "process.stdout.write('self ' + process.pid + '\\n')",
      'setInterval(()=>{},1e3)',
    ].join('\n')
    const error = await execText(process.execPath, ['-e', script], {
      timeoutMs: 200,
      killGraceMs: 150,
    }).catch((caught) => caught)
    assert.ok(error instanceof ExecTimeoutError)
    const match = /self (\d+)/.exec(error.stdout ?? '')
    assert.ok(match, `expected child pid in captured stdout, got: ${error.stdout}`)
    await waitForProcessDeath(Number(match[1]))
  }
)

test('a non-zero exit before the deadline keeps the original failure, not a timeout', async () => {
  await assert.rejects(
    execText(process.execPath, ['-e', 'process.stderr.write("boom"); process.exit(3)'], {
      timeoutMs: 5_000,
    }),
    (error) => {
      assert.ok(!(error instanceof ExecTimeoutError))
      assert.equal(error.code, 3)
      assert.match(error.message, /boom/)
      return true
    }
  )
})

test('a spawn failure rejects with the spawn error even with a deadline configured', async () => {
  await assert.rejects(
    execText('openflare-definitely-not-a-real-binary', ['x'], { timeoutMs: 5_000 }),
    (error) => {
      assert.equal(error.code, 'ENOENT')
      assert.ok(!(error instanceof ExecTimeoutError))
      return true
    }
  )
})

test('execToFile writes fast command output normally with a deadline configured', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-proc-test-'))
  const file = join(dir, 'out.txt')
  await execToFile(process.execPath, ['-e', 'process.stdout.write("file-ok")'], file, {
    timeoutMs: 5_000,
  })
  assert.equal(await readFile(file, 'utf8'), 'file-ok')
})

test('execToFile rejects as a typed timeout when the child never exits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-proc-test-'))
  const file = join(dir, 'partial.sql')
  const started = Date.now()
  await assert.rejects(
    execToFile(process.execPath, ['-e', 'setInterval(()=>{},1000)'], file, {
      timeoutMs: 200,
      killGraceMs: 100,
    }),
    (error) => {
      assert.ok(error instanceof ExecTimeoutError)
      assert.equal(error.code, 'EXEC_TIMEOUT')
      return true
    }
  )
  assert.ok(Date.now() - started < 5_000)
})
