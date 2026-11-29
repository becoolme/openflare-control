import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  evaluateReleaseRequirements,
  formatRequirementProblems,
  parseReleaseRequirements,
} from '../lib/releaseRequirements.mjs'

test('the checked-in release requirements manifest is valid schema v1', async () => {
  const text = await readFile(new URL('../release-requirements.json', import.meta.url), 'utf8')
  const manifest = parseReleaseRequirements(text)
  assert.equal(manifest.schemaVersion, 1)
  assert.ok(manifest.requiredEnv.some((entry) => entry.key === 'OPENFLARE_ENV_FILE'))
  assert.equal(manifest.reconcile.script, 'scripts/all-in-one-reconcile.mjs')
  assert.equal(manifest.reconcile.required, true)
})

test('manifest parsing is strict and deterministic', () => {
  assert.throws(
    () => parseReleaseRequirements('{"schemaVersion":1,"future":true}'),
    /unknown field/
  )
  assert.throws(
    () =>
      parseReleaseRequirements(
        JSON.stringify({
          schemaVersion: 1,
          requiredEnv: [{ key: 'A' }, { key: 'A' }],
        })
      ),
    /duplicate requiredEnv key/
  )
  assert.throws(
    () =>
      parseReleaseRequirements(
        JSON.stringify({
          schemaVersion: 1,
          requiredFiles: [{ path: '../outside' }],
        })
      ),
    /dot-dot/
  )
})

test('required env evaluation is profile-aware and aggregates actionable problems', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openflare-requirements-'))
  const envFile = join(root, '.env')
  const manifest = parseReleaseRequirements(
    JSON.stringify({
      schemaVersion: 1,
      requiredEnv: [
        { key: 'ALWAYS_KEY' },
        { key: 'TLS_KEY', profiles: ['tls'] },
        { key: 'UPDATE_SECRET', secret: true, profiles: ['update'] },
      ],
    })
  )

  const problems = await evaluateReleaseRequirements(manifest, {
    envText: 'ALWAYS_KEY=\n',
    envFile,
    configRoot: root,
    activeProfiles: ['tls'],
  })
  assert.deepEqual(
    problems.map((entry) => entry.key),
    ['ALWAYS_KEY', 'TLS_KEY']
  )
  const formatted = formatRequirementProblems(problems)
  assert.match(formatted, /ALWAYS_KEY/)
  assert.match(formatted, /TLS_KEY/)
  assert.match(formatted, /profile tls/)
  assert.match(formatted, /refusing to modify the checkout/)
})

test('required files resolve relative paths and deterministic env placeholders', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openflare-requirements-'))
  await mkdir(join(root, 'config'), { recursive: true })
  await mkdir(join(root, 'secrets'), { recursive: true })
  await writeFile(join(root, 'config', 'traefik.yml'), 'entryPoints: {}\n')
  await writeFile(join(root, 'secrets', 'token'), 'secret\n')
  const envFile = join(root, '.env')
  const envText = [
    `OPENFLARE_CONFIG_ROOT=${root}`,
    `OPENFLARE_TRAEFIK_STATIC_CONFIG=${join(root, 'config', 'traefik.yml')}`,
    '',
  ].join('\n')
  const manifest = parseReleaseRequirements(
    JSON.stringify({
      schemaVersion: 1,
      requiredFiles: [
        { path: '${OPENFLARE_TRAEFIK_STATIC_CONFIG}', profiles: ['tls'] },
        { path: 'secrets/token', secret: true, profiles: ['tls'] },
      ],
    })
  )

  assert.deepEqual(
    await evaluateReleaseRequirements(manifest, {
      envText,
      envFile,
      configRoot: root,
      activeProfiles: ['tls'],
    }),
    []
  )

  await rm(join(root, 'secrets', 'token'))
  const missing = await evaluateReleaseRequirements(manifest, {
    envText: '',
    envFile,
    configRoot: root,
    activeProfiles: ['tls'],
  })
  assert.equal(missing.length, 2)
  assert.match(missing[0].message, /OPENFLARE_TRAEFIK_STATIC_CONFIG/)
  assert.match(
    missing[1].message,
    new RegExp(join(root, 'secrets', 'token').replace(/[/.]/g, '\\$&'))
  )
})
