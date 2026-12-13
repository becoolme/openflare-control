import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SpawnProcessRunner } from 'openflare-runner-core'

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** @param {number} pid */
async function waitForProcessDeath(pid, timeoutMs = 5_000) {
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

/** @param {number} pid */
function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** @param {number} pid */
function killQuietly(pid) {
  if (!processAlive(pid)) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

/**
 * @param {string} pidFile
 * @param {number} [timeoutMs]
 * @returns {Promise<{ child: number, grandchild: number }>}
 */
async function readPidFile(pidFile, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      return JSON.parse(await readFile(pidFile, 'utf8'))
    } catch {
      if (Date.now() > deadline) throw new Error(`pid file ${pidFile} never appeared`)
      await sleep(25)
    }
  }
}

/** Poll until a file exists with any content. @param {string} path */
async function waitForFile(path, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      await readFile(path, 'utf8')
      return
    } catch {
      if (Date.now() > deadline) throw new Error(`file ${path} never appeared`)
      await sleep(25)
    }
  }
}

const HANGING_GRANDCHILD = 'setInterval(() => {}, 1000)'
// Writes its readiness file (argv[1]) only after the SIGTERM handler is
// installed, so the test cannot abort before the handler exists.
const TERM_IGNORING_GRANDCHILD =
  'process.on("SIGTERM", () => {});' +
  "require('node:fs').writeFileSync(process.argv[1], 'ready');" +
  'setInterval(() => {}, 1000)'

/**
 * A parent process that spawns a hanging grandchild inheriting stdout (and
 * therefore holding the runner's captured pipe open), records both pids,
 * and then hangs itself.
 *
 * @param {string} pidFile
 * @param {string} grandchildScript
 * @param {{ detached?: boolean, readyFile?: string }} [options] detached puts
 * the grandchild in its own process group, outside the parent's group;
 * readyFile is passed to the grandchild as argv[1]
 */
function parentScript(pidFile, grandchildScript, { detached = false, readyFile } = {}) {
  const grandchildArgs = readyFile
    ? `['-e', ${JSON.stringify(grandchildScript)}, ${JSON.stringify(readyFile)}]`
    : `['-e', ${JSON.stringify(grandchildScript)}]`
  return [
    "const { spawn } = require('node:child_process')",
    "const fs = require('node:fs')",
    `const grandchild = spawn(process.execPath, ${grandchildArgs}, { stdio: 'inherit', detached: ${detached} })`,
    `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ child: process.pid, grandchild: grandchild.pid }))`,
    'setInterval(() => {}, 1000)',
  ].join('\n')
}

test(
  'timeout kills the whole process group, including a grandchild holding the output pipe',
  { skip: process.platform === 'win32' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'runner-core-process-'))
    const pidFile = join(dir, 'pids.json')
    /** @type {{ child: number, grandchild: number } | undefined} */
    let pids
    try {
      const runner = new SpawnProcessRunner()
      const started = Date.now()
      const result = await runner.run(
        process.execPath,
        ['-e', parentScript(pidFile, HANGING_GRANDCHILD)],
        { timeoutMs: 800 }
      )
      // The grandchild inherits stdout, so without process-group signalling
      // 'close' would never fire after the direct child dies.
      assert.ok(Date.now() - started < 6_000, 'the run settles shortly after the deadline')
      assert.equal(result.timedOut, true)
      assert.notEqual(result.code, 0)
      pids = await readPidFile(pidFile)
      await waitForProcessDeath(pids.child)
      await waitForProcessDeath(pids.grandchild)
    } finally {
      if (pids) {
        killQuietly(pids.grandchild)
        killQuietly(pids.child)
      }
      await rm(dir, { recursive: true, force: true })
    }
  }
)

test(
  'abort kills the whole process group, including a grandchild holding the output pipe',
  { skip: process.platform === 'win32' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'runner-core-process-'))
    const pidFile = join(dir, 'pids.json')
    /** @type {{ child: number, grandchild: number } | undefined} */
    let pids
    try {
      const runner = new SpawnProcessRunner()
      const controller = new AbortController()
      const pending = runner.run(
        process.execPath,
        ['-e', parentScript(pidFile, HANGING_GRANDCHILD)],
        { timeoutMs: 10_000, signal: controller.signal }
      )
      pids = await readPidFile(pidFile)
      const started = Date.now()
      controller.abort()
      const result = await pending
      assert.ok(Date.now() - started < 6_000, 'the run settles shortly after the abort')
      assert.equal(result.aborted, true)
      assert.equal(result.timedOut, false)
      assert.notEqual(result.code, 0)
      await waitForProcessDeath(pids.child)
      await waitForProcessDeath(pids.grandchild)
    } finally {
      if (pids) {
        killQuietly(pids.grandchild)
        killQuietly(pids.child)
      }
      await rm(dir, { recursive: true, force: true })
    }
  }
)

test(
  'a grandchild that ignores SIGTERM is killed by the SIGKILL process-group escalation',
  { skip: process.platform === 'win32' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'runner-core-process-'))
    const pidFile = join(dir, 'pids.json')
    const readyFile = join(dir, 'grandchild-ready')
    /** @type {{ child: number, grandchild: number } | undefined} */
    let pids
    try {
      const runner = new SpawnProcessRunner()
      const controller = new AbortController()
      const pending = runner.run(
        process.execPath,
        ['-e', parentScript(pidFile, TERM_IGNORING_GRANDCHILD, { readyFile })],
        { timeoutMs: 10_000, signal: controller.signal }
      )
      pids = await readPidFile(pidFile)
      await waitForFile(readyFile)
      const started = Date.now()
      controller.abort()
      const result = await pending
      assert.ok(
        Date.now() - started < 8_000,
        'the run settles after the SIGKILL escalation, not indefinitely'
      )
      assert.equal(result.aborted, true)
      assert.notEqual(result.code, 0)
      await waitForProcessDeath(pids.child)
      await waitForProcessDeath(pids.grandchild)
    } finally {
      if (pids) {
        killQuietly(pids.grandchild)
        killQuietly(pids.child)
      }
      await rm(dir, { recursive: true, force: true })
    }
  }
)

test(
  'a descendant outside the process group holding the pipe cannot pin the run',
  { skip: process.platform === 'win32' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'runner-core-process-'))
    const pidFile = join(dir, 'pids.json')
    const readyFile = join(dir, 'grandchild-ready')
    /** @type {{ child: number, grandchild: number } | undefined} */
    let pids
    try {
      const runner = new SpawnProcessRunner()
      const controller = new AbortController()
      const pending = runner.run(
        process.execPath,
        ['-e', parentScript(pidFile, TERM_IGNORING_GRANDCHILD, { detached: true, readyFile })],
        { timeoutMs: 10_000, signal: controller.signal }
      )
      pids = await readPidFile(pidFile)
      await waitForFile(readyFile)
      const started = Date.now()
      controller.abort()
      const result = await pending
      // Process-group signalling cannot reach the escaped grandchild, but
      // the run must still settle at the SIGKILL escalation instead of
      // waiting forever for a 'close' the pipe holder prevents.
      assert.ok(Date.now() - started < 8_000, 'the run settles despite the pipe holder')
      assert.equal(result.aborted, true)
      assert.equal(result.code, null)
      assert.equal(result.signal, 'SIGKILL')
      await waitForProcessDeath(pids.child)
      assert.equal(processAlive(pids.grandchild), true)
    } finally {
      if (pids) {
        killQuietly(pids.grandchild)
        killQuietly(pids.child)
      }
      await rm(dir, { recursive: true, force: true })
    }
  }
)
