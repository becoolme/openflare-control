import test from 'node:test'
import assert from 'node:assert/strict'
import {
  annotateFailureStage,
  boundDiagnosticLines,
  capturedStderrFromError,
  collectFailureDiagnostics,
  FAILURE_DIAGNOSTIC_LINE_MAX_BYTES,
  FAILURE_DIAGNOSTICS_MAX_BYTES,
  FAILURE_DIAGNOSTICS_MAX_LINES,
  FAILURE_DOCKER_LOG_TAIL_LINES,
  tailDiagnosticText,
} from '../lib/failureDiagnostics.mjs'

test('captured stderr is found through the updater cause chain', () => {
  const processError = new Error('process failed')
  processError.stderr = 'compose failure detail\n'
  const outer = new Error('step failed')
  outer.cause = processError

  assert.equal(capturedStderrFromError(outer), 'compose failure detail\n')
  assert.equal(capturedStderrFromError(new Error('plain failure')), '')
})

test('tailDiagnosticText keeps the end of a noisy stream', () => {
  const text = Array.from({ length: 80 }, (_, index) => `line-${index}`).join('\n')
  const tail = tailDiagnosticText(text, { maxLines: 10, maxBytes: 4096 })

  assert.match(tail, /line-70/)
  assert.match(tail, /line-79$/)
  assert.doesNotMatch(tail, /line-69/)
})

test('diagnostic bounding caps bytes and lines and leaves an explicit notice', () => {
  const lines = boundDiagnosticLines(
    Array.from(
      { length: FAILURE_DIAGNOSTICS_MAX_LINES + 20 },
      (_, index) => `${index}:${'x'.repeat(2048)}`
    )
  )

  assert.ok(lines.length <= FAILURE_DIAGNOSTICS_MAX_LINES)
  assert.equal(
    lines.at(-1),
    'diagnostics: truncated: output exceeded the diagnostic byte or line budget'
  )
  assert.ok(
    lines.reduce((total, line) => total + Buffer.byteLength(line, 'utf8'), 0) <=
      FAILURE_DIAGNOSTICS_MAX_BYTES
  )
  assert.ok(
    lines
      .slice(0, -1)
      .every((line) => Buffer.byteLength(line, 'utf8') <= FAILURE_DIAGNOSTIC_LINE_MAX_BYTES)
  )
})

test('line truncation never exceeds its byte budget when it splits a UTF-8 character', () => {
  const lines = boundDiagnosticLines([`${'a'.repeat(1005)}${'😀'.repeat(20)}`])

  assert.ok(Buffer.byteLength(lines[0], 'utf8') <= FAILURE_DIAGNOSTIC_LINE_MAX_BYTES)
})

test('collectFailureDiagnostics redacts output and collects only exited or restarting stage containers', async () => {
  const processError = new Error('compose up failed')
  processError.stderr = 'compose: cell-init exited with code 1\ncompose echo token-secret\n'
  const failure = new Error('runtime failed')
  failure.cause = processError
  annotateFailureStage(failure, {
    name: 'runtime',
    services: ['running-svc', 'exited-svc', 'restart-svc', 'missing-svc'],
  })
  const rows = [
    { ID: 'id-running', Service: 'running-svc', State: 'running', ExitCode: 0 },
    { ID: 'id-exited', Service: 'exited-svc', State: 'exited', ExitCode: 1 },
    { ID: 'id-restarting', Service: 'restart-svc', State: 'restarting', ExitCode: 0 },
    { ID: 'id-other', Service: 'other-svc', State: 'exited', ExitCode: 1 },
  ]
  const logCalls = []
  const lines = await collectFailureDiagnostics({
    error: failure,
    timeoutMs: 30_000,
    composeEnv: { PATH: '/fixture' },
    compose: async (args, options) => {
      assert.deepEqual(args, ['ps', '--all', '--format', 'json'])
      assert.equal(options.timeoutMs, 30_000)
      return { stdout: JSON.stringify(rows), stderr: '' }
    },
    execTextImpl: async (cmd, args, options) => {
      logCalls.push({ cmd, args, options })
      if (args.at(-1) === 'id-exited') {
        return { stdout: 'boot failed\ncontainer echo token-secret\n', stderr: 'stderr detail\n' }
      }
      return { stdout: 'restart detail\n', stderr: '' }
    },
    redact: (text) => text.replaceAll('token-secret', '[redacted]'),
  })
  const text = lines.join('\n')

  assert.match(text, /diagnostics: stderr: compose: cell-init exited with code 1/)
  assert.match(text, /diagnostics: exited-svc: state exited, exit code 1/)
  assert.match(text, /diagnostics: restart-svc: state restarting/)
  assert.match(text, /diagnostics: exited-svc stdout: boot failed/)
  assert.match(text, /diagnostics: exited-svc stderr: stderr detail/)
  assert.match(text, /diagnostics: restart-svc stdout: restart detail/)
  assert.equal(text.includes('token-secret'), false)
  assert.match(text, /\[redacted\]/)
  assert.equal(text.includes('running-svc stdout'), false)
  assert.equal(text.includes('other-svc'), false)
  assert.deepEqual(
    logCalls.map((call) => call.args),
    [
      ['logs', '--tail', String(FAILURE_DOCKER_LOG_TAIL_LINES), 'id-exited'],
      ['logs', '--tail', String(FAILURE_DOCKER_LOG_TAIL_LINES), 'id-restarting'],
    ]
  )
  assert.ok(logCalls.every((call) => call.cmd === 'docker'))
  assert.ok(logCalls.every((call) => call.options.timeoutMs === 30_000))
  assert.ok(logCalls.every((call) => call.options.env.PATH === '/fixture'))
})
