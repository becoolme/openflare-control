// Derived plane boot-secret probe (issue #812): the probe list must come
// from the compose `secrets:` mounts and their `<NAME>_FILE` variables, a
// root-owned/unreadable required secret must fail, the guarded GitHub App
// key must report instead of failing, and the in-container probe script must
// never print secret contents.
//
//   node --test scripts/test/plane-boot-secrets.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { generateKeyPairSync } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import {
  assertZeroRestarts,
  bootSecretRefs,
  buildInContainerProbeScript,
  evaluateBootSecretProbe,
  isValidPrivateKeyPem,
  parseBootSecretProbeOutput,
  parsePlaneRestartCount,
  secretMounts,
} from '../lib/plane-boot-secrets.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

const model = {
  services: {
    plane: {
      environment: {
        DATABASE_URL_FILE: '/run/secrets/database_url',
        PLANE_ADMIN_TOKEN_FILE: '/run/secrets/plane_admin_token',
        GITHUB_APP_ID: '123456',
        GITHUB_APP_PRIVATE_KEY_FILE: '/run/secrets/github_app_private_key',
        GITHUB_WEBHOOK_SECRET_FILE: '',
        PLANE_GIT_RUNNER_TOKEN_FILE: '/run/secrets/git_runner_token',
        PLANE_BUILD_RUNNER_TOKEN_FILE: '',
      },
      secrets: [
        'database_url',
        { source: 'plane_admin_token', target: 'plane_admin_token' },
        'github_app_private_key',
        'github_webhook_secret',
        'git_runner_token',
        'build_runner_token',
      ],
    },
  },
}

const reading = (overrides = {}) => ({
  readable: true,
  nonEmpty: true,
  pemOk: null,
  ...overrides,
})

test('secret mounts are derived from the compose secrets list', () => {
  const mounts = secretMounts(model)
  assert.deepEqual(
    mounts.map((m) => m.source),
    [
      'build_runner_token',
      'database_url',
      'git_runner_token',
      'github_app_private_key',
      'github_webhook_secret',
      'plane_admin_token',
    ]
  )
  assert.equal(
    mounts.find((m) => m.source === 'plane_admin_token').containerPath,
    '/run/secrets/plane_admin_token'
  )
})

test('boot refs pair mounts with their _FILE variables and enabled state', () => {
  const refs = bootSecretRefs(model)
  const bySource = Object.fromEntries(refs.map((r) => [r.source, r]))
  assert.equal(bySource.database_url.envName, 'DATABASE_URL_FILE')
  assert.equal(bySource.database_url.enabled, true)
  assert.equal(bySource.github_app_private_key.envName, 'GITHUB_APP_PRIVATE_KEY_FILE')
  assert.equal(bySource.github_app_private_key.enabled, true)
  assert.equal(bySource.github_app_private_key.guarded, true)
  assert.equal(bySource.github_app_private_key.pemRequired, true)
  assert.equal(
    bySource.github_webhook_secret.enabled,
    false,
    'empty _FILE means disabled placeholder'
  )
  assert.equal(bySource.build_runner_token.envName, 'PLANE_BUILD_RUNNER_TOKEN_FILE')
  assert.equal(bySource.build_runner_token.enabled, false)
  assert.equal(bySource.git_runner_token.envName, 'PLANE_GIT_RUNNER_TOKEN_FILE')
  assert.equal(bySource.git_runner_token.enabled, true)
})

test('refs derived from the real all-in-one compose cover every plane mount', () => {
  const raw = parseYaml(readFileSync(join(root, 'docker-compose.all-in-one.yml'), 'utf8'))
  const refs = bootSecretRefs(raw)
  const mounts = secretMounts(raw)
  assert.deepEqual(
    refs.map((r) => r.source),
    mounts.map((m) => m.source),
    'every plane secret mount must become a probe ref'
  )
  for (const ref of refs) {
    assert.ok(ref.envName, `${ref.source} must pair with a _FILE variable in compose`)
  }
  const bySource = Object.fromEntries(refs.map((r) => [r.source, r]))
  assert.equal(bySource.github_webhook_secret.envName, 'GITHUB_WEBHOOK_SECRET_FILE')
  assert.equal(bySource.github_app_private_key.envName, 'GITHUB_APP_PRIVATE_KEY_FILE')
  assert.equal(bySource.git_runner_token.envName, 'PLANE_GIT_RUNNER_TOKEN_FILE')
  assert.equal(
    bySource.build_registry_credential_secret.envName,
    'PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE'
  )
})

test('a readable required secret passes and a disabled placeholder may stay empty', () => {
  const refs = bootSecretRefs(model)
  const result = evaluateBootSecretProbe({
    refs,
    results: refs.map((r) => ({
      containerPath: r.containerPath,
      ...reading({
        pemOk: r.pemRequired ? true : null,
        ...(r.enabled ? {} : { nonEmpty: false }),
      }),
    })),
  })
  assert.equal(result.ok, true, result.failures.join('\n'))
  assert.equal(result.entries.find((e) => e.source === 'github_webhook_secret').status, 'disabled')
  assert.equal(result.entries.find((e) => e.source === 'database_url').status, 'ok')
})

test('disabled placeholder must stay empty when the feature is off', () => {
  const refs = bootSecretRefs(model)
  const results = refs.map((r) => ({
    containerPath: r.containerPath,
    ...reading(r.source === 'github_webhook_secret' ? {} : { pemOk: r.pemRequired ? true : null }),
  }))
  const evaluation = evaluateBootSecretProbe({ refs, results })
  assert.equal(evaluation.ok, false)
  assert.match(evaluation.failures.join('\n'), /github_webhook_secret: disabled placeholder/)
})

test('unreadable or empty required boot secrets fail the probe', () => {
  const refs = bootSecretRefs(model)
  for (const bad of [{ readable: false }, { readable: true, nonEmpty: false }]) {
    const results = refs.map((r) => ({
      containerPath: r.containerPath,
      ...reading({
        pemOk: r.pemRequired ? true : null,
        ...(r.source === 'plane_admin_token' ? bad : {}),
        ...(r.enabled ? {} : { nonEmpty: false }),
      }),
    }))
    const evaluation = evaluateBootSecretProbe({ refs, results })
    assert.equal(evaluation.ok, false)
    assert.match(evaluation.failures.join('\n'), /plane_admin_token:/)
  }
})

test('the guarded GitHub App key reports unreadable instead of failing', () => {
  const refs = bootSecretRefs(model)
  const results = refs.map((r) => ({
    containerPath: r.containerPath,
    ...reading({
      pemOk: r.pemRequired ? true : null,
      ...(r.enabled ? {} : { nonEmpty: false }),
      ...(r.source === 'github_app_private_key'
        ? { readable: false, nonEmpty: false, pemOk: null }
        : {}),
    }),
  }))
  const evaluation = evaluateBootSecretProbe({ refs, results })
  assert.equal(evaluation.ok, true, evaluation.failures.join('\n'))
  assert.equal(
    evaluation.entries.find((e) => e.source === 'github_app_private_key').status,
    'guarded-unreadable'
  )
})

test('a readable but unparseable private key fails even for the guarded mount', () => {
  const refs = bootSecretRefs(model)
  const results = refs.map((r) => ({
    containerPath: r.containerPath,
    ...reading({
      pemOk: r.pemRequired ? (r.source === 'github_app_private_key' ? false : true) : null,
      ...(r.enabled ? {} : { nonEmpty: false }),
    }),
  }))
  const evaluation = evaluateBootSecretProbe({ refs, results })
  assert.equal(evaluation.ok, false)
  assert.match(evaluation.failures.join('\n'), /github_app_private_key: private key/)
})

test('the in-container probe script reads files without printing contents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'plane-boot-secrets-'))
  try {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' })
    const keyFile = join(dir, 'key.pem')
    const tokenFile = join(dir, 'token')
    const emptyFile = join(dir, 'empty')
    writeFileSync(keyFile, pem)
    writeFileSync(tokenFile, 'fixture-token-value')
    writeFileSync(emptyFile, '')
    const refs = [
      {
        source: 'github_app_private_key',
        envName: 'GITHUB_APP_PRIVATE_KEY_FILE',
        containerPath: keyFile,
        readPath: keyFile,
        pemRequired: true,
      },
      {
        source: 'plane_admin_token',
        envName: 'PLANE_ADMIN_TOKEN_FILE',
        containerPath: tokenFile,
        readPath: tokenFile,
        pemRequired: false,
      },
      {
        source: 'missing_secret',
        envName: 'MISSING_SECRET_FILE',
        containerPath: join(dir, 'absent'),
        readPath: join(dir, 'absent'),
        pemRequired: false,
      },
      {
        source: 'empty_secret',
        envName: 'EMPTY_SECRET_FILE',
        containerPath: emptyFile,
        readPath: emptyFile,
        pemRequired: false,
      },
    ]
    const stdout = execFileSync('node', ['-e', buildInContainerProbeScript(refs)], {
      encoding: 'utf8',
    })
    assert.ok(!stdout.includes('fixture-token-value'), 'probe must not print secret contents')
    assert.ok(!stdout.includes('PRIVATE KEY'), 'probe must not print key material')
    const results = parseBootSecretProbeOutput(stdout)
    const bySource = Object.fromEntries(results.map((r) => [r.source, r]))
    assert.equal(bySource.github_app_private_key.readable, true)
    assert.equal(bySource.github_app_private_key.pemOk, true)
    assert.equal(bySource.plane_admin_token.nonEmpty, true)
    assert.equal(bySource.missing_secret.readable, false)
    assert.equal(bySource.empty_secret.nonEmpty, false)
    assert.equal(isValidPrivateKeyPem(pem), true)
    assert.equal(isValidPrivateKeyPem('not a pem'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('restart count parsing rejects crash-looped planes', () => {
  assert.equal(parsePlaneRestartCount({ RestartCount: 0 }), 0)
  assert.equal(parsePlaneRestartCount([{ RestartCount: 3 }]), 3)
  assert.equal(assertZeroRestarts({ RestartCount: 0 }), 0)
  assert.throws(() => assertZeroRestarts({ RestartCount: 2 }), /restart count is 2/)
  assert.throws(() => parsePlaneRestartCount({}), /RestartCount/)
  assert.throws(() => parsePlaneRestartCount('not json'), /JSON|Unexpected/)
})

test('prebuilt all-in-one lane boots the plane with git deploy enabled', () => {
  const workflow = parseYaml(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'))
  const job = workflow.jobs['e2e-all-in-one-prebuilt']
  assert.ok(job, 'prebuilt lane missing')
  assert.equal(job.env.OPENFLARE_ENABLE_GIT_DEPLOY, '1')
  const commands = (job.steps ?? []).map((s) => s.run ?? '').join('\n')
  assert.match(commands, /prepare-gitdeploy-e2e\.sh/)
  assert.match(commands, /sudo bash scripts\/prepare-gitdeploy-e2e\.sh/)
  assert.match(commands, /E2E_GITHUB_APP_IMPORT_EXPECTED=1/)
  assert.match(commands, /OPENFLARE_GITHUB_APP_PRIVATE_KEY_SOURCE=/)
  assert.match(commands, /OPENFLARE_GITHUB_APP_ID=123456/)
})

test('all-in-one e2e derives its boot probe and restart assertion', () => {
  const script = readFileSync(join(root, 'scripts/e2e-all-in-one.mjs'), 'utf8')
  assert.match(script, /probePlaneBootSecrets/)
  assert.match(script, /assertZeroRestarts/)
  assert.match(script, /legacy GitHub App import failed; will retry on next boot/)
  assert.doesNotMatch(script, /disabled placeholder must be empty'\)\}/)
})
