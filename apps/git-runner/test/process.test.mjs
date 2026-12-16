import test from 'node:test'
import assert from 'node:assert/strict'
import { SpawnProcessRunner } from 'openflare-runner-core'

test('process runner captures stdout and stderr without a shell', async () => {
  const runner = new SpawnProcessRunner()
  const result = await runner.run(process.execPath, [
    '-e',
    'process.stdout.write("out"); process.stderr.write("err")',
  ])
  assert.equal(result.code, 0)
  assert.equal(result.stdout, 'out')
  assert.equal(result.stderr, 'err')
  assert.equal(result.timedOut, false)
  assert.equal(result.outputTruncated, false)
})

test('process output cap is shared across streams and terminates a noisy process', async () => {
  const runner = new SpawnProcessRunner()
  const result = await runner.run(
    process.execPath,
    [
      '-e',
      'process.stdout.write("a".repeat(80)); process.stderr.write("b".repeat(80)); setTimeout(() => {}, 5000)',
    ],
    { maxOutputBytes: 100, timeoutMs: 5000 }
  )
  assert.equal(result.outputTruncated, true)
  assert.equal(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) <= 100, true)
  assert.notEqual(result.code, 0)
})

test('process timeout terminates a hanging child', async () => {
  const runner = new SpawnProcessRunner()
  const result = await runner.run(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
    timeoutMs: 20,
  })
  assert.equal(result.timedOut, true)
  assert.notEqual(result.code, 0)
})

test('abort signal terminates a hanging child distinctly from timeout', async () => {
  const runner = new SpawnProcessRunner()
  const controller = new AbortController()
  const pending = runner.run(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
    timeoutMs: 5000,
    signal: controller.signal,
  })
  setTimeout(() => controller.abort(), 20)
  const result = await pending
  assert.equal(result.aborted, true)
  assert.equal(result.timedOut, false)
  assert.notEqual(result.code, 0)
})
