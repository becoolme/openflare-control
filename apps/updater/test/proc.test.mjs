import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execText, execToAgeFile, execToFile, ExecTimeoutError } from '../lib/proc.mjs'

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

test('execToFile rejects instead of crashing when the output stream fails, and terminates the child', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-proc-test-'))
  // A path inside a nonexistent directory makes createWriteStream emit
  // ENOENT — the same failure class as a full volume (ENOSPC) mid-dump.
  // pipe() never forwards it, so without an error listener this is an
  // uncaught exception that kills the updater process.
  const file = join(dir, 'missing-subdir', 'out.sql')
  const marker = join(dir, 'child-survived')
  const script = [
    `setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'alive'),300)`,
    "process.stdout.write('x'.repeat(100000))",
    'setInterval(()=>{},1000)',
  ].join('\n')
  const started = Date.now()
  const error = await execToFile(process.execPath, ['-e', script], file, {
    timeoutMs: 30_000,
    killGraceMs: 100,
  }).catch((caught) => caught)
  assert.ok(error instanceof Error, 'the stream failure rejects the promise')
  assert.equal(error.code, 'ENOENT', `the rejection is the stream error, got: ${error.message}`)
  assert.ok(
    Date.now() - started < 10_000,
    'the rejection is prompt, not gated on the child deadline'
  )
  // The child must have been terminated with the rejected stream: had it
  // survived, its 300ms timer would have written the marker by now.
  await sleep(500)
  const names = await readdir(dir)
  assert.equal(names.includes('child-survived'), false, 'the child process was terminated')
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

// A stand-in for age: honours `--output <file>` and copies stdin to it behind
// a fake header, or fails on demand. Real age is not a CI dependency; its
// argv contract (--encrypt, --recipient, --output) is what is pinned here.
async function fakeAge(dir, { fail = false } = {}) {
  const bin = join(dir, fail ? 'age-fail' : 'age')
  const script = fail
    ? `process.stdin.resume();process.stdin.on('end',()=>{process.stderr.write('age: bad recipient');process.exit(1)})`
    : `const fs=require('fs');const a=process.argv.slice(2);const o=a[a.indexOf('--output')+1];` +
      `fs.writeFileSync(o+'.argv',JSON.stringify(a));const out=fs.createWriteStream(o);` +
      `out.write('age-encryption.org/v1\\n');process.stdin.pipe(out)`
  await writeFile(bin, `#!${process.execPath}\n${script}\n`, { mode: 0o755 })
  return bin
}

test('execToAgeFile streams stdout into age and atomically publishes a 0600 file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-age-'))
  const ageBin = await fakeAge(dir)
  const file = join(dir, 'job-postgres.sql.age')
  const result = await execToAgeFile(
    process.execPath,
    ['-e', 'process.stdout.write("x".repeat(5000))'],
    file,
    { recipients: ['age1aaa', 'age1bbb'], ageBin, timeoutMs: 5_000 }
  )
  assert.equal(result.bytes, 5000, 'plaintext bytes are counted in the pipe')
  const content = await readFile(file, 'utf8')
  assert.ok(content.startsWith('age-encryption.org/v1\n'))
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  const argv = JSON.parse(await readFile(`${file}.partial.argv`, 'utf8'))
  assert.deepEqual(argv.slice(0, 5), [
    '--encrypt',
    '--recipient',
    'age1aaa',
    '--recipient',
    'age1bbb',
  ])
  const names = await readdir(dir)
  assert.equal(names.includes('job-postgres.sql.age.partial'), false)
})

test('execToAgeFile rejects and leaves no file when the producer fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-age-'))
  const ageBin = await fakeAge(dir)
  const file = join(dir, 'job-postgres.sql.age')
  await assert.rejects(
    execToAgeFile(
      process.execPath,
      [
        '-e',
        'process.stdout.write("partial");process.stderr.write("pg_dump: boom");process.exit(3)',
      ],
      file,
      { recipients: ['age1aaa'], ageBin, timeoutMs: 5_000 }
    ),
    /exit 3.*pg_dump: boom/
  )
  const names = await readdir(dir)
  assert.equal(names.includes('job-postgres.sql.age'), false)
  assert.equal(names.includes('job-postgres.sql.age.partial'), false)
})

test('execToAgeFile rejects when age fails or is missing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-age-'))
  const file = join(dir, 'job-postgres.sql.age')
  await assert.rejects(
    execToAgeFile(process.execPath, ['-e', 'process.stdout.write("x".repeat(500))'], file, {
      recipients: ['age1aaa'],
      ageBin: await fakeAge(dir, { fail: true }),
      timeoutMs: 5_000,
    }),
    /age-fail failed \(exit 1\): age: bad recipient/
  )
  await assert.rejects(
    execToAgeFile(process.execPath, ['-e', 'process.stdout.write("x")'], file, {
      recipients: ['age1aaa'],
      ageBin: join(dir, 'does-not-exist'),
      timeoutMs: 5_000,
    }),
    /does-not-exist/
  )
  await assert.rejects(
    execToAgeFile('true', [], file, { recipients: [] }),
    /at least one age recipient/
  )
  assert.equal(
    (await readdir(dir)).some((name) => name.startsWith('job-postgres')),
    false
  )
})

test('execToAgeFile enforces the deadline on the whole pipeline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-age-'))
  const ageBin = await fakeAge(dir)
  const file = join(dir, 'job-postgres.sql.age')
  await assert.rejects(
    execToAgeFile(process.execPath, ['-e', 'setInterval(()=>{},1000)'], file, {
      recipients: ['age1aaa'],
      ageBin,
      timeoutMs: 200,
      killGraceMs: 100,
    }),
    (error) => error instanceof ExecTimeoutError
  )
  assert.equal((await readdir(dir)).includes('job-postgres.sql.age'), false)
})
