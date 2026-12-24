import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  evaluateReleaseRequirements,
  formatRequirementProblems,
  parseReleaseRequirements,
  planGeneratedSecrets,
  provisionGeneratedSecrets,
} from '../lib/releaseRequirements.mjs'

// Build environment-key names rather than embedding them as exact OF_* string
// literals: the repository error-code scanner reserves that literal shape for
// control-plane error identifiers.
const ofEnvKey = (suffix) => `OF_${suffix}`

test('the checked-in release requirements manifest is valid schema v1', async () => {
  const text = await readFile(new URL('../release-requirements.json', import.meta.url), 'utf8')
  const manifest = parseReleaseRequirements(text)
  assert.equal(manifest.schemaVersion, 1)
  assert.ok(manifest.requiredEnv.some((entry) => entry.key === 'OPENFLARE_ENV_FILE'))
  assert.equal(manifest.reconcile.script, 'scripts/all-in-one-reconcile.mjs')
  assert.equal(manifest.reconcile.required, true)

  // The reconcile hook requires these keys unconditionally (itself mandating
  // the tls profile), so no manifest entry for them may be profile-gated —
  // gating would let a broken COMPOSE_PROFILES skip the preflight entirely.
  const unconditionalKeys = manifest.requiredEnv
    .filter((entry) => entry.profiles.length === 0 && !entry.when && !entry.secret)
    .map((entry) => entry.key)
  for (const key of [
    'OPENFLARE_TRAEFIK_STATIC_CONFIG',
    'OPENFLARE_TRAEFIK_DYNAMIC_DIR',
    'OPENFLARE_CLOUDFLARE_EDGE_MODE',
  ]) {
    assert.ok(
      unconditionalKeys.includes(key),
      `${key} must be an unconditional requiredEnv primary key`
    )
  }
  assert.deepEqual(
    manifest.requiredEnv.find((entry) => entry.key === 'OPENFLARE_WORKER_BASE_DOMAIN')?.aliases,
    ['WORKERS_DOMAIN']
  )
  assert.deepEqual(
    manifest.requiredEnv.find((entry) => entry.key === 'OPENFLARE_TRAEFIK_TRUSTED_IPS')?.when,
    { key: 'OPENFLARE_CLOUDFLARE_EDGE_MODE', in: ['proxied', 'mixed'] }
  )

  // The optional GitHub webhook host is required only for the optional
  // gitdeploy profile — never unconditionally, because a disabled or legacy
  // installation legitimately carries no webhook inputs at all.
  const webhookEntry = manifest.requiredEnv.find(
    (entry) => entry.key === 'OPENFLARE_GITHUB_WEBHOOK_HOST'
  )
  assert.ok(webhookEntry, 'manifest has an entry for OPENFLARE_GITHUB_WEBHOOK_HOST')
  assert.deepEqual(webhookEntry.profiles, ['gitdeploy'])
  assert.equal(webhookEntry.secret, false)
  assert.equal(webhookEntry.when, null)

  // Generated secrets are the upgrade path for installer-created shared
  // credentials. Values protecting existing database or at-rest encrypted
  // state are deliberately absent: inventing them on upgrade would either
  // diverge from the live service credential or make existing data unreadable.
  assert.deepEqual(
    manifest.generatedSecrets.map((entry) => entry.key),
    [
      'PLANE_ADMIN_TOKEN',
      'CONSOLE_AUTH_PASSWORD',
      'REDIS_PASSWORD',
      'OPENFLARE_UPDATER_TOKEN',
      'PLANE_BACKUP_TOKEN',
      ofEnvKey('CACHE_PURGE_TOKEN'),
      ofEnvKey('TRAFFIC_ANALYTICS_TOKEN'),
      ofEnvKey('R2_ACCESS_KEY'),
      ofEnvKey('R2_SECRET_KEY'),
      ofEnvKey('R2_BINDING_ACCESS_KEY'),
      ofEnvKey('R2_BINDING_SECRET_KEY'),
    ]
  )
  for (const key of ['POSTGRES_PASSWORD', 'PLANE_SIGNING_SECRET', 'PLANE_SECRETS_KEY']) {
    assert.equal(
      manifest.generatedSecrets.some((entry) => entry.key === key),
      false,
      `${key} protects existing data and must never be auto-generated on upgrade`
    )
  }

  // Traffic analytics is generated when absent, but it is not a hard required
  // value: an explicitly empty assignment is the operator's supported opt-out.
  assert.equal(
    manifest.generatedSecrets.some((entry) => entry.key === ofEnvKey('TRAFFIC_ANALYTICS_TOKEN')),
    true
  )
  assert.equal(
    manifest.requiredEnv.some((entry) => entry.key === ofEnvKey('TRAFFIC_ANALYTICS_TOKEN')),
    false,
    'the analytics opt-out must not become a preflight failure'
  )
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

test('schema v1 alias and when extensions are additive and strictly validated', () => {
  // Entries written before the extensions existed parse with neutral defaults.
  const legacy = parseReleaseRequirements(
    JSON.stringify({ schemaVersion: 1, requiredEnv: [{ key: 'LEGACY_KEY' }] })
  )
  assert.deepEqual(legacy.requiredEnv[0].aliases, [])
  assert.equal(legacy.requiredEnv[0].when, null)

  const invalidManifests = [
    [[{ key: 'A', when: { key: 'B', in: ['x'] } }], /must itself be a requiredEnv primary key/],
    [
      [{ key: 'A' }, { key: 'B', when: { key: 'B', in: ['x'] } }],
      /must not be the required key itself/,
    ],
    [
      [{ key: 'A' }, { key: 'B', when: { key: 'A', in: [] } }],
      /when\.in must be a non-empty array/,
    ],
    [
      [{ key: 'A' }, { key: 'B', when: { key: 'A', in: ['x'], unknown: true } }],
      /when has unknown field/,
    ],
    [[{ key: 'A', aliases: ['not-upper'] }], /aliases must contain upper-case/],
    [[{ key: 'A', aliases: ['A'] }], /must not repeat the primary key/],
    [[{ key: 'A', aliases: ['B'] }, { key: 'B' }], /must not use B, the primary key/],
    [
      [
        { key: 'A', aliases: ['C'] },
        { key: 'B', aliases: ['C'] },
      ],
      /reuses C/,
    ],
    [[{ key: 'A', aliases: 'B' }], /aliases must be an array/],
  ]
  for (const [entries, pattern] of invalidManifests) {
    assert.throws(
      () => parseReleaseRequirements(JSON.stringify({ schemaVersion: 1, requiredEnv: entries })),
      pattern,
      `expected ${pattern} for ${JSON.stringify(entries)}`
    )
  }
})

test('aliased requirements accept one consistent value across primary or legacy alias', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openflare-requirements-'))
  const envFile = join(root, '.env')
  const manifest = parseReleaseRequirements(
    JSON.stringify({
      schemaVersion: 1,
      requiredEnv: [{ key: 'OPENFLARE_WORKER_BASE_DOMAIN', aliases: ['WORKERS_DOMAIN'] }],
    })
  )
  const evaluate = (envText) =>
    evaluateReleaseRequirements(manifest, { envText, envFile, configRoot: root })

  // A legacy installation carrying only the alias must not be blocked.
  assert.deepEqual(await evaluate('WORKERS_DOMAIN=example.com\n'), [])
  // The installer writes both keys with identical values; that stays clean.
  assert.deepEqual(
    await evaluate('OPENFLARE_WORKER_BASE_DOMAIN=example.com\nWORKERS_DOMAIN=example.com\n'),
    []
  )
  // Neither key anywhere is the missing case the preflight must fail closed on.
  const missing = await evaluate('')
  assert.equal(missing.length, 1)
  assert.equal(missing[0].key, 'OPENFLARE_WORKER_BASE_DOMAIN')
  assert.match(missing[0].message, /or alias WORKERS_DOMAIN/)

  // Disagreement mirrors the reconcile hook: distinct values, or an explicitly
  // emptied key next to a set one, are operator errors — never printed back.
  for (const envText of [
    'OPENFLARE_WORKER_BASE_DOMAIN=a.example.com\nWORKERS_DOMAIN=b.example.com\n',
    'OPENFLARE_WORKER_BASE_DOMAIN=\nWORKERS_DOMAIN=b.example.com\n',
    'OPENFLARE_WORKER_BASE_DOMAIN=a.example.com\nWORKERS_DOMAIN=\n',
  ]) {
    const conflict = await evaluate(envText)
    assert.equal(conflict.length, 1, `expected one conflict for ${JSON.stringify(envText)}`)
    assert.match(conflict[0].message, /disagree/)
    assert.equal(conflict[0].message.includes('a.example.com'), false)
    assert.equal(conflict[0].message.includes('b.example.com'), false)
  }

  // Duplicate active lines of either key are ambiguous and fail closed.
  const duplicated = await evaluate('WORKERS_DOMAIN=a.example.com\nWORKERS_DOMAIN=a.example.com\n')
  assert.equal(duplicated.length, 1)
  assert.match(duplicated[0].message, /duplicate active WORKERS_DOMAIN entries/)
})

test('conditional requirements apply only when the condition value matches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openflare-requirements-'))
  const envFile = join(root, '.env')
  const manifest = parseReleaseRequirements(
    JSON.stringify({
      schemaVersion: 1,
      requiredEnv: [
        { key: 'OPENFLARE_CLOUDFLARE_EDGE_MODE' },
        {
          key: 'OPENFLARE_TRAEFIK_TRUSTED_IPS',
          when: { key: 'OPENFLARE_CLOUDFLARE_EDGE_MODE', in: ['proxied', 'mixed'] },
        },
      ],
    })
  )
  const evaluate = (envText) =>
    evaluateReleaseRequirements(manifest, { envText, envFile, configRoot: root })

  for (const mode of ['proxied', 'mixed']) {
    const problems = await evaluate(`OPENFLARE_CLOUDFLARE_EDGE_MODE=${mode}\n`)
    assert.equal(problems.length, 1)
    assert.equal(problems[0].key, 'OPENFLARE_TRAEFIK_TRUSTED_IPS')
    assert.match(
      problems[0].message,
      /required when OPENFLARE_CLOUDFLARE_EDGE_MODE is proxied or mixed/
    )
    assert.deepEqual(
      await evaluate(
        `OPENFLARE_CLOUDFLARE_EDGE_MODE=${mode}\nOPENFLARE_TRAEFIK_TRUSTED_IPS=104.16.0.0/13\n`
      ),
      []
    )
  }

  // dns-only installations legitimately carry an empty trusted-IP list.
  assert.deepEqual(await evaluate('OPENFLARE_CLOUDFLARE_EDGE_MODE=dns-only\n'), [])
  assert.deepEqual(
    await evaluate('OPENFLARE_CLOUDFLARE_EDGE_MODE=dns-only\nOPENFLARE_TRAEFIK_TRUSTED_IPS=\n'),
    []
  )

  // An absent/invalid condition value never silently enables the requirement —
  // but the missing condition key is itself a hard failure, so the absent
  // conditional key cannot slip through with it.
  const absentCondition = await evaluate('')
  assert.deepEqual(
    absentCondition.map((entry) => entry.key),
    ['OPENFLARE_CLOUDFLARE_EDGE_MODE']
  )
})

test('every installer-generated secret is covered on upgrade', async () => {
  // The installer mints INSTALLER_BUILTIN_SECRET_KEY_LIST on fresh installs,
  // but an in-panel upgrade only sees this manifest. A key introduced after an
  // installation existed must either be generated add-only here or fail the
  // upgrade preflight loudly; otherwise an empty Compose default silently
  // disables the feature it guards (as happened to traffic analytics).
  const manifest = parseReleaseRequirements(
    await readFile(new URL('../release-requirements.json', import.meta.url), 'utf8')
  )
  const installerConfig = await readFile(
    new URL('../../../scripts/install/lib/config.sh', import.meta.url),
    'utf8'
  )
  const listBody = installerConfig.match(/^INSTALLER_BUILTIN_SECRET_KEY_LIST=\(([^)]*)\)/m)?.[1]
  assert.ok(listBody, 'installer declares INSTALLER_BUILTIN_SECRET_KEY_LIST')
  const installerKeys = listBody.split(/\s+/).filter(Boolean)
  assert.ok(installerKeys.some((key) => key.endsWith('_TRAFFIC_ANALYTICS_TOKEN')))

  const covered = new Set([
    ...manifest.requiredEnv.filter((entry) => entry.secret).map((entry) => entry.key),
    ...manifest.generatedSecrets.map((entry) => entry.key),
  ])
  const uncovered = installerKeys.filter((key) => !covered.has(key))
  assert.deepEqual(
    uncovered,
    [],
    'installer-generated secrets missing from requiredEnv (secret) or generatedSecrets'
  )
  // Every generated secret mirrors an installer-minted 32-byte hex value used
  // by default-profile services. Keys are matched by suffix, not as exact OF_*
  // literals, so the error-code scanner does not mistake env names for codes.
  for (const suffix of ['_TRAFFIC_ANALYTICS_TOKEN', '_BACKUP_TOKEN']) {
    const entry = manifest.generatedSecrets.find((candidate) => candidate.key.endsWith(suffix))
    assert.ok(entry, `*${suffix} is generated on upgrade`)
    assert.ok(installerKeys.includes(entry.key), `${entry.key} is installer-generated`)
    assert.equal(entry.length, 64, `${entry.key} matches the installer's 32-byte hex value`)
    assert.deepEqual(entry.profiles, [], `${entry.key} is used by default-profile services`)
  }
})

test('generatedSecrets schema is strict and profile-aware', () => {
  const manifest = parseReleaseRequirements(
    JSON.stringify({
      schemaVersion: 1,
      generatedSecrets: [
        { key: 'OF_FEATURE_TOKEN', length: 64 },
        { key: 'OF_PROFILE_TOKEN', length: 32, profiles: ['update'] },
      ],
    })
  )
  assert.deepEqual(manifest.generatedSecrets, [
    { key: 'OF_FEATURE_TOKEN', length: 64, profiles: [] },
    { key: 'OF_PROFILE_TOKEN', length: 32, profiles: ['update'] },
  ])

  const invalid = [
    [[{ key: 'OF_FEATURE_TOKEN', length: 64, future: true }], /unknown field/],
    [[{ key: 'of_feature_token', length: 64 }], /upper-case environment key/],
    [
      [
        { key: 'OF_FEATURE_TOKEN', length: 64 },
        { key: 'OF_FEATURE_TOKEN', length: 64 },
      ],
      /duplicate generatedSecrets key/,
    ],
    [[{ key: 'OF_FEATURE_TOKEN', length: 31 }], /even integer between 32 and 512/],
    [[{ key: 'OF_FEATURE_TOKEN', length: 33 }], /even integer between 32 and 512/],
    [[{ key: 'OF_FEATURE_TOKEN', length: 513 }], /even integer between 32 and 512/],
    [[{ key: 'OF_FEATURE_TOKEN', length: 64.5 }], /even integer between 32 and 512/],
    [[{ key: 'OF_FEATURE_TOKEN', length: '64' }], /even integer between 32 and 512/],
    [[{ key: 'OF_FEATURE_TOKEN', length: 64, profiles: 'update' }], /profiles must be an array/],
  ]
  for (const [entries, pattern] of invalid) {
    assert.throws(
      () =>
        parseReleaseRequirements(JSON.stringify({ schemaVersion: 1, generatedSecrets: entries })),
      pattern,
      `expected ${pattern} for ${JSON.stringify(entries)}`
    )
  }

  assert.throws(
    () =>
      parseReleaseRequirements(
        JSON.stringify({
          schemaVersion: 1,
          requiredEnv: [{ key: 'OF_PRIMARY_TOKEN', aliases: ['OF_LEGACY_TOKEN'] }],
          generatedSecrets: [{ key: 'OF_LEGACY_TOKEN', length: 64 }],
        })
      ),
    /must not be a requiredEnv alias/
  )
})

test('generated secret provisioning is add-only, exact-length, and never overwrites', () => {
  const manifest = parseReleaseRequirements(
    JSON.stringify({
      schemaVersion: 1,
      requiredEnv: [{ key: 'OF_REQUIRED_TOKEN', secret: true, aliases: ['OF_LEGACY_TOKEN'] }],
      generatedSecrets: [
        { key: 'OF_REQUIRED_TOKEN', length: 32 },
        { key: 'OF_NEW_TOKEN', length: 64 },
        { key: 'OF_EXISTING_TOKEN', length: 32 },
        { key: 'OF_EMPTY_TOKEN', length: 32 },
        { key: 'OF_PROFILE_TOKEN', length: 32, profiles: ['update'] },
      ],
    })
  )
  const before = [
    'OF_LEGACY_TOKEN=legacy-value',
    'OF_EXISTING_TOKEN=operator-value',
    'OF_EMPTY_TOKEN=',
    '',
  ].join('\n')

  assert.deepEqual(
    planGeneratedSecrets(manifest, before).map((entry) => entry.key),
    ['OF_NEW_TOKEN']
  )
  const randomBytesImpl = (size) => Buffer.alloc(size, 0xab)
  const inactiveProfile = provisionGeneratedSecrets(before, manifest, { randomBytesImpl })
  assert.deepEqual(
    inactiveProfile.added.map((entry) => entry.key),
    ['OF_NEW_TOKEN'],
    'profile-gated secrets are not generated for inactive profiles'
  )

  const provisioned = provisionGeneratedSecrets(before, manifest, {
    activeProfiles: ['update'],
    randomBytesImpl,
  })
  assert.deepEqual(provisioned.added, [
    { key: 'OF_NEW_TOKEN', length: 64 },
    { key: 'OF_PROFILE_TOKEN', length: 32 },
  ])
  assert.match(provisioned.text, new RegExp(`^OF_NEW_TOKEN=${'ab'.repeat(32)}$`, 'm'))
  assert.match(provisioned.text, new RegExp(`^OF_PROFILE_TOKEN=${'ab'.repeat(16)}$`, 'm'))
  assert.match(provisioned.text, /^OF_EXISTING_TOKEN=operator-value$/m)
  assert.match(provisioned.text, /^OF_EMPTY_TOKEN=$/m)
  assert.doesNotMatch(
    provisioned.text,
    /^OF_REQUIRED_TOKEN=/m,
    'an active legacy alias satisfies the group; generating a divergent primary would conflict'
  )

  const second = provisionGeneratedSecrets(provisioned.text, manifest, {
    activeProfiles: ['update'],
    randomBytesImpl: (size) => Buffer.alloc(size, 0xcd),
  })
  assert.deepEqual(second.added, [])
  assert.equal(second.text, provisioned.text, 'a repeated upgrade never rotates generated secrets')
})
