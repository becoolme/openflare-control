import test from 'node:test'
import assert from 'node:assert/strict'
import {
  consolePasswordPreflightFailure,
  parseConsolePasswordProbeOutput,
  preflightConsolePasswordAgainstTarget,
  targetPlaneValidationReference,
} from '../lib/consolePasswordPreflight.mjs'

const digest = 'a'.repeat(64)
const composeModel = {
  services: {
    plane: { image: 'registry.example.test/mirror/openflare-plane:v0.18.0' },
  },
}
const evidence = { entries: new Map([['openflare-plane', `sha256:${digest}`]]) }

test('the validation image uses the deployed mirror repository and the signed target digest', () => {
  assert.equal(
    targetPlaneValidationReference(composeModel, evidence),
    `registry.example.test/mirror/openflare-plane@sha256:${digest}`
  )
  assert.equal(
    targetPlaneValidationReference(
      {
        services: { plane: { image: 'registry.example.test/openflare-plane:v0.18.0@sha256:old' } },
      },
      evidence
    ),
    `registry.example.test/openflare-plane@sha256:${digest}`
  )
  assert.throws(
    () => targetPlaneValidationReference(composeModel, { entries: new Map() }),
    /does not include openflare-plane/
  )
})

test('probe output accepts only the bounded status contract', () => {
  assert.deepEqual(parseConsolePasswordProbeOutput('{"status":"ok"}\n'), { status: 'ok' })
  assert.deepEqual(
    parseConsolePasswordProbeOutput('{"status":"problem","problem":"is too weak: x"}\n'),
    {
      status: 'problem',
      problem: 'is too weak: x',
    }
  )
  assert.deepEqual(parseConsolePasswordProbeOutput('{"status":"unavailable"}\n'), {
    status: 'unavailable',
  })
  for (const output of [
    '',
    'not json\n',
    '{"status":"problem"}\n',
    '{"status":"ok"}\n{"status":"problem","problem":"x"}\n',
  ]) {
    assert.throws(() => parseConsolePasswordProbeOutput(output), /malformed output/)
  }
})

test('the probe pulls the signed target plane digest and passes the password only on stdin', async () => {
  const calls = []
  const result = await preflightConsolePasswordAgainstTarget({
    envText: [
      'PLANE_ADMIN_TOKEN=plane-admin-secret',
      'CONSOLE_AUTH_PASSWORD=correct horse battery staple',
      '',
    ].join('\n'),
    composeModel,
    releaseDigestEvidence: evidence,
    composeEnv: { PATH: '/usr/bin' },
    pullTimeoutMs: 1234,
    timeoutMs: 567,
    execTextImpl: async (cmd, args, options) => {
      calls.push({ cmd, args, options })
      if (args[0] === 'run') return { stdout: '{"status":"ok"}\n', stderr: '' }
      return { stdout: '', stderr: '' }
    },
  })

  assert.deepEqual(result, { status: 'ok' })
  assert.deepEqual(calls[0].args, [
    'pull',
    `registry.example.test/mirror/openflare-plane@sha256:${digest}`,
  ])
  assert.equal(calls[0].options.timeoutMs, 1234)
  const run = calls[1]
  assert.equal(run.args[0], 'run')
  for (const token of [
    '--rm',
    '--network',
    'none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--entrypoint',
    'node',
  ]) {
    assert.ok(run.args.includes(token), `probe container misses isolation token ${token}`)
  }
  assert.equal(run.options.input, 'correct horse battery staple')
  assert.equal(run.options.timeoutMs, 567)
  assert.ok(
    !run.args.some((arg) => arg.includes('correct horse battery staple')),
    'the password must not appear in process arguments'
  )
})

test('boot-incompatible values are rejected without pulling when they equal the plane admin token', async () => {
  let dockerCalls = 0
  const result = await preflightConsolePasswordAgainstTarget({
    envText: 'PLANE_ADMIN_TOKEN=same-secret\nCONSOLE_AUTH_PASSWORD=same-secret\n',
    composeModel,
    releaseDigestEvidence: evidence,
    composeEnv: {},
    execTextImpl: async () => {
      dockerCalls += 1
      return { stdout: '', stderr: '' }
    },
  })
  assert.equal(result.status, 'problem')
  assert.match(result.problem, /distinct from PLANE_ADMIN_TOKEN/)
  assert.equal(dockerCalls, 0)
})

test('an absent console password skips the probe for setup-token installations', async () => {
  const result = await preflightConsolePasswordAgainstTarget({
    envText: 'PLANE_ADMIN_TOKEN=plane-admin-secret\n',
    composeModel,
    releaseDigestEvidence: evidence,
    composeEnv: {},
    execTextImpl: async () => {
      throw new Error('docker must not run')
    },
  })
  assert.deepEqual(result, { status: 'skipped' })
})

test('operator guidance names the setting and remediation without carrying the secret', () => {
  const message = consolePasswordPreflightFailure({
    target: 'v0.18.1',
    envFile: '/etc/openflare/.env',
    problem: 'is too weak: This password is too common or predictable',
  })
  assert.match(message, /CONSOLE_AUTH_PASSWORD/)
  assert.match(message, /openssl rand -hex 16/)
  assert.match(message, /Secret values are intentionally not printed/)
  assert.doesNotMatch(message, /openflare-console-2025/)
})

test('a probe reason can never carry the password into updater state', async () => {
  const password = 'correct horse battery staple'
  const result = await preflightConsolePasswordAgainstTarget({
    envText: `CONSOLE_AUTH_PASSWORD=${password}\n`,
    composeModel,
    releaseDigestEvidence: evidence,
    composeEnv: {},
    execTextImpl: async (cmd, args) => {
      if (args[0] === 'run') {
        return {
          stdout: JSON.stringify({ status: 'problem', problem: `echoed ${password}` }) + '\n',
          stderr: '',
        }
      }
      return { stdout: '', stderr: '' }
    },
  })
  assert.equal(result.status, 'problem')
  assert.equal(result.problem, 'echoed [redacted]')
  assert.ok(!result.problem.includes(password))
})

test('a failed probe force-removes its ephemeral container without exposing the password', async () => {
  const password = 'correct horse battery staple'
  const calls = []
  await assert.rejects(
    preflightConsolePasswordAgainstTarget({
      envText: `CONSOLE_AUTH_PASSWORD=${password}\n`,
      composeModel,
      releaseDigestEvidence: evidence,
      composeEnv: {},
      execTextImpl: async (cmd, args, options) => {
        calls.push({ cmd, args, options })
        if (args[0] === 'run') throw new Error('probe timed out')
        return { stdout: '', stderr: '' }
      },
    }),
    /probe timed out/
  )
  const run = calls.find((call) => call.args[0] === 'run')
  const cleanup = calls.find((call) => call.args[0] === 'rm')
  assert.ok(cleanup, 'the failed probe container is force-removed')
  assert.deepEqual(cleanup.args.slice(0, 2), ['rm', '-f'])
  assert.equal(cleanup.args[2], run.args[run.args.indexOf('--name') + 1])
  assert.ok(
    calls.every((call) => call.args.every((arg) => !arg.includes(password))),
    'no docker argv contains the password'
  )
})

test('the probed password is trimmed the way the file-secret boot path reads it', async () => {
  const calls = []
  await preflightConsolePasswordAgainstTarget({
    envText: 'CONSOLE_AUTH_PASSWORD="  correct horse battery staple  "\n',
    composeModel,
    releaseDigestEvidence: evidence,
    composeEnv: {},
    execTextImpl: async (cmd, args, options) => {
      calls.push({ cmd, args, options })
      if (args[0] === 'run') return { stdout: '{"status":"ok"}\n', stderr: '' }
      return { stdout: '', stderr: '' }
    },
  })
  const run = calls.find((call) => call.args[0] === 'run')
  assert.equal(
    run.options.input,
    'correct horse battery staple',
    'the probe validates the trimmed value the plane boot check actually applies'
  )
})

test('a whitespace-only password rejects without corrupting the reason text', async () => {
  // dotenv quoting can carry pure whitespace into the value; trimming it the
  // way the file-secret boot path does leaves an empty string. The target
  // plane refuses to boot on that (an empty file secret is a boot error), so
  // preflight must fail closed — and the empty input must not explode the
  // redaction scrub into character noise.
  const result = await preflightConsolePasswordAgainstTarget({
    envText: 'CONSOLE_AUTH_PASSWORD="   "\n',
    composeModel,
    releaseDigestEvidence: evidence,
    composeEnv: {},
    execTextImpl: async (cmd, args) => {
      if (args[0] === 'run') {
        return {
          stdout: '{"status":"problem","problem":"must be at least 16 characters"}\n',
          stderr: '',
        }
      }
      return { stdout: '', stderr: '' }
    },
  })
  assert.equal(result.status, 'problem')
  assert.equal(result.problem, 'must be at least 16 characters')
})
