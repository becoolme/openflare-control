import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import YAML from 'yaml'
import {
  GENERATED_CATALOG_PATH,
  GENERATED_TS_PATH,
  loadTemplates,
  renderArtifacts,
} from '../templates/lib.mjs'
import {
  checkManifests,
  parseImageReference,
  resolveManifestDigest,
  templateImages,
  updatedLock,
} from '../templates/check-manifests.mjs'
import {
  dockerRunArgs,
  runSmoke,
  smokePlan,
  verifyArchitecture,
} from '../templates/smoke-install.mjs'

const byId = (templates, id) => templates.find((template) => template.id === id)

test('loads and orders the five migrated templates', () => {
  const templates = loadTemplates()
  assert.deepEqual(
    templates.map((template) => template.id),
    ['postgres', 'redis', 'mysql', 'mariadb', 'mongodb']
  )
  for (const template of templates) {
    assert.equal(template.versions.filter((version) => version.default).length, 1)
    assert.equal(template.inputs.password.env, template.password.env)
    assert.ok(template.outputs.environment)
  }
  assert.deepEqual(
    byId(templates, 'postgres').versions.map((version) => version.major),
    ['18', '19']
  )
  const postgresPublicUrl = byId(templates, 'postgres').outputs.url.public
  assert.match(postgresPublicUrl, /[?&]sslmode=verify-full(?:&|$)/)
  assert.match(postgresPublicUrl, /[?&]sslrootcert=openflare-postgres-ca\.pem(?:&|$)/)
  const postgresLegacyUrl = byId(templates, 'postgres').outputs.url.unverifiedPublic
  assert.match(postgresLegacyUrl, /[?&]sslmode=require(?:&|$)/)
  assert.doesNotMatch(postgresPublicUrl, /sslmode=(disable|allow|prefer)(?:&|$)/)
})

test('generated artifacts are in sync with the template files', () => {
  const artifacts = renderArtifacts(loadTemplates())
  assert.equal(readFileSync(GENERATED_TS_PATH, 'utf8'), artifacts[GENERATED_TS_PATH])
  assert.equal(readFileSync(GENERATED_CATALOG_PATH, 'utf8'), artifacts[GENERATED_CATALOG_PATH])
})

test('rejects a retirement cycle', () => {
  const root = mkdtempSync(join(tmpdir(), 'of-template-test-'))
  try {
    const template = structuredClone(byId(loadTemplates(), 'postgres'))
    template.id = 'broken'
    template.order = 99
    template.versions = [
      {
        major: '18',
        image: 'postgres:18',
        retired: { replacement: '19', notice: 'old' },
      },
      {
        major: '19',
        image: 'postgres:19',
        retired: { replacement: '18', notice: 'old' },
      },
      { major: '20', image: 'postgres:20', default: true },
    ]
    mkdirSync(join(root, 'broken'))
    writeFileSync(join(root, 'broken', 'template.yaml'), YAML.stringify(template))
    assert.throws(() => loadTemplates({ templatesDir: root }), /retirement cycle/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('requires a non-downgrading sslmode in public PostgreSQL connection forms', () => {
  const base = () => {
    const template = structuredClone(byId(loadTemplates(), 'postgres'))
    template.id = 'posslmode'
    template.order = 99
    template.outputs.url.unverifiedPublic =
      'postgres://${user}:${password}@${publicHost}:${publicPort}/${database}?sslmode=require'
    template.outputs.cli.unverifiedPublic = 'psql "${publicUrl}"'
    return template
  }
  const writeCase = (template) => {
    const root = mkdtempSync(join(tmpdir(), 'of-template-test-'))
    mkdirSync(join(root, template.id))
    writeFileSync(join(root, template.id, 'template.yaml'), YAML.stringify(template))
    return root
  }

  const validCases = [
    ['a public CLI inheriting the validated publicUrl', () => {}],
    [
      'a direct public CLI with verify-full',
      (template) => {
        template.outputs.cli.unverifiedPublic =
          'psql "postgres://${user}:${password}@${publicHost}:${publicPort}/${database}?sslmode=verify-full"'
      },
    ],
  ]
  for (const [name, mutate] of validCases) {
    const template = base()
    mutate(template)
    const validRoot = writeCase(template)
    try {
      assert.doesNotThrow(() => loadTemplates({ templatesDir: validRoot }), undefined, name)
    } finally {
      rmSync(validRoot, { recursive: true, force: true })
    }
  }

  const cases = [
    [
      'an explicit downgradable URL mode',
      (template) => {
        template.outputs.url.unverifiedPublic = template.outputs.url.unverifiedPublic.replace(
          'sslmode=require',
          'sslmode=prefer'
        )
      },
    ],
    [
      'a downgradable sslmode in the ordinary public URL form',
      (template) => {
        template.outputs.url.public =
          'postgres://${user}:${password}@${publicHost}:${publicPort}/${database}?sslmode=prefer'
      },
    ],
    [
      'a URL without sslmode',
      (template) => {
        template.outputs.url.unverifiedPublic = template.outputs.url.unverifiedPublic.replace(
          '?sslmode=require',
          ''
        )
      },
    ],
    [
      'a downgradable sslmode in the public CLI',
      (template) => {
        template.outputs.cli.unverifiedPublic =
          'psql "postgres://${user}:${password}@${publicHost}:${publicPort}/${database}?sslmode=allow"'
      },
    ],
    [
      'a public CLI that relies on the libpq default',
      (template) => {
        template.outputs.cli.unverifiedPublic =
          'psql -h ${publicHost} -p ${publicPort} -U ${user} ${database}'
      },
    ],
  ]
  for (const [name, mutate] of cases) {
    const template = base()
    mutate(template)
    const root = writeCase(template)
    try {
      assert.throws(() => loadTemplates({ templatesDir: root }), /sslmode/, name)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
})

test('requires server TLS when a PostgreSQL template offers a public form', () => {
  const postgres = byId(loadTemplates(), 'postgres')
  assert.match(postgres.command.persistent.join(' '), /-c ssl=on/)
  assert.match(
    postgres.command.persistent.join(' '),
    /cp \/run\/secrets\/OPENFLARE_POSTGRES_SERVER_CERT "\$tls_dir\/server\.crt\.new"/
  )
  assert.match(
    postgres.command.persistent.join(' '),
    /cp \/run\/secrets\/OPENFLARE_POSTGRES_SERVER_KEY "\$tls_dir\/server\.key\.new"/
  )
  assert.match(
    postgres.command.persistent.join(' '),
    /chmod 600 "\$tls_dir\/server\.crt\.new" "\$tls_dir\/server\.key\.new"/
  )
  const cases = [
    [
      'a start command without ssl',
      (template) => {
        template.command.persistent = template.command.persistent.map((part) =>
          part.replace(/ \\\n\s*-c ssl=on[\s\S]*$/, '\n')
        )
      },
      /command\.persistent must start PostgreSQL with -c ssl=on/,
    ],
    [
      'an ephemeral variant without ssl',
      (template) => {
        template.command.ephemeral = ['docker-entrypoint.sh', 'postgres']
      },
      /command\.ephemeral must start PostgreSQL with -c ssl=on/,
    ],
    [
      'no command at all',
      (template) => {
        delete template.command
      },
      /require a command that enables -c ssl=on/,
    ],
  ]
  for (const [name, mutate, expected] of cases) {
    const template = structuredClone(postgres)
    template.id = 'potls'
    template.order = 99
    mutate(template)
    const root = mkdtempSync(join(tmpdir(), 'of-template-test-'))
    try {
      mkdirSync(join(root, template.id))
      writeFileSync(join(root, template.id, 'template.yaml'), YAML.stringify(template))
      assert.throws(() => loadTemplates({ templatesDir: root }), expected, name)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
})

test('parses Docker Hub and registry image references', () => {
  assert.deepEqual(parseImageReference('postgres:18'), {
    registry: 'registry-1.docker.io',
    repository: 'library/postgres',
    tag: '18',
    digest: null,
  })
  assert.deepEqual(parseImageReference('ghcr.io/becoolme/example:v1'), {
    registry: 'ghcr.io',
    repository: 'becoolme/example',
    tag: 'v1',
    digest: null,
  })
  assert.equal(
    parseImageReference(`postgres@sha256:${'a'.repeat(64)}`).digest,
    `sha256:${'a'.repeat(64)}`
  )
  assert.equal(templateImages(loadTemplates()).length, 9)
})

function response({ status = 200, digest, json, body = '{}' }) {
  const payload = json === undefined ? body : JSON.stringify(json)
  return new Response(payload, {
    status,
    headers: digest ? { 'docker-content-digest': digest } : {},
  })
}

function streamOf(...sizes) {
  return new ReadableStream({
    start(controller) {
      for (const size of sizes) controller.enqueue(new Uint8Array(size).fill(120))
      controller.close()
    },
  })
}

test('manifest check detects unchanged, changed, new and missing images', async () => {
  const templates = loadTemplates().filter((template) => template.id === 'postgres')
  const images = templateImages(templates)
  const lock = { version: 1, images: { [images[0]]: 'sha256:old', [images[1]]: 'sha256:gone' } }
  const digestByName = {
    [images[0]]: 'sha256:new',
    [images[1]]: 'sha256:new',
  }
  const fetchImpl = async (url) => {
    const tag = url.split('/').pop()
    const digest = tag === '18' ? digestByName[images[0]] : digestByName[images[1]]
    return response({ digest })
  }
  const report = await checkManifests({ templates, lock, fetchImpl })
  assert.equal(report.ok, false)
  assert.deepEqual(report.entries.map((entry) => entry.status).sort(), ['changed', 'changed'])

  const second = await checkManifests({
    templates,
    lock: { version: 1, images: {} },
    fetchImpl: async () => response({ digest: 'sha256:fresh' }),
  })
  assert.deepEqual(
    second.entries.map((entry) => entry.status),
    ['new', 'new']
  )

  const missing = await checkManifests({
    templates,
    lock: { version: 1, images: {} },
    fetchImpl: async () => response({ status: 404 }),
  })
  assert.deepEqual(
    missing.entries.map((entry) => entry.status),
    ['missing', 'missing']
  )
  assert.equal(updatedLock(lock, report.entries).images[images[0]], 'sha256:new')
})

test('manifest check uses a bearer token after a 401', async () => {
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, authorization: options.headers?.Authorization, signal: options.signal })
    if (url.includes('/token?')) return response({ json: { token: 't' } })
    if (calls.length === 1) return response({ status: 401 })
    return response({ digest: 'sha256:ok' })
  }
  const report = await checkManifests({
    templates: loadTemplates().filter((template) => template.id === 'redis'),
    lock: { version: 1, images: {} },
    fetchImpl,
  })
  assert.equal(report.entries[0].status, 'new')
  assert.equal(calls[1].authorization, undefined)
  assert.equal(calls[2].authorization, 'Bearer t')
  assert.ok(calls.every(({ signal }) => signal instanceof AbortSignal))
})

test('a stalled registry manifest response times out', async () => {
  const calls = []
  const startedAt = Date.now()
  const fetchImpl = (url, options = {}) => {
    calls.push({ url, signal: options.signal })
    return new Promise(() => {})
  }

  await assert.rejects(
    resolveManifestDigest('redis:7', { fetchImpl, timeoutMs: 20 }),
    /registry manifest fetch timed out after 20ms/
  )
  assert.ok(Date.now() - startedAt < 1_000)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].signal instanceof AbortSignal)
})

test('a stalled registry token response times out', async () => {
  const calls = []
  const fetchImpl = (url, options = {}) => {
    calls.push({ url, signal: options.signal })
    if (url.includes('/manifests/')) return Promise.resolve(response({ status: 401 }))
    return new Promise(() => {})
  }

  await assert.rejects(
    resolveManifestDigest('redis:7', { fetchImpl, timeoutMs: 20 }),
    /registry token fetch timed out after 20ms/
  )
  assert.equal(calls.length, 2)
  assert.ok(calls.every(({ signal }) => signal instanceof AbortSignal))
})

test('the registry timeout covers a stalled manifest body', async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([123]))
    },
  })
  const startedAt = Date.now()

  await assert.rejects(
    resolveManifestDigest('redis:7', {
      fetchImpl: async () => new Response(stream),
      timeoutMs: 20,
    }),
    /registry manifest fetch timed out after 20ms/
  )
  assert.ok(Date.now() - startedAt < 1_000)
})

test('manifest bodies are capped while streaming', async () => {
  await assert.rejects(
    resolveManifestDigest('redis:7', {
      fetchImpl: async () => new Response(streamOf(8, 8, 8)),
      maxManifestBytes: 16,
    }),
    /registry manifest response exceeded the 16 byte response limit/
  )
})

test('token bodies are capped while streaming', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/token?')) return new Response(streamOf(8, 8, 8))
    return response({ status: 401 })
  }

  await assert.rejects(
    resolveManifestDigest('redis:7', { fetchImpl, maxTokenBytes: 16 }),
    /registry token response exceeded the 16 byte response limit/
  )
})

test('smoke plan renders template env and Docker health/check commands', () => {
  const templates = loadTemplates()
  const postgres = byId(templates, 'postgres')
  const plan = smokePlan(postgres, postgres.versions[0], { suffix: 'abc', password: 'pw' })
  assert.equal(plan.name, 'of-template-smoke-postgres-abc')
  assert.equal(plan.env.POSTGRES_PASSWORD, 'pw')
  assert.equal(plan.env.POSTGRES_DB, 'app')
  assert.equal(plan.health, 'pg_isready -U app -d app')
  assert.equal(
    plan.check,
    'test "$(PGPASSWORD="$POSTGRES_PASSWORD" psql -h "$(hostname -i)" -U app -d app -Atc \'SELECT rolsuper FROM pg_roles WHERE rolname=current_user\')" = f && PGPASSWORD="$POSTGRES_PASSWORD" psql -h "$(hostname -i)" -U app -d app -c \'CREATE TABLE openflare_smoke(id integer); DROP TABLE openflare_smoke\' >/dev/null && ! PGPASSWORD="$POSTGRES_PASSWORD" psql -h "$(hostname -i)" -U postgres -d app -c \'SELECT 1\' >/dev/null 2>&1 && test "$(PGPASSWORD="$POSTGRES_PASSWORD" psql "host=$(hostname -i) user=app dbname=app sslmode=require" -Atc \'SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()\')" = t'
  )
  const args = dockerRunArgs(plan)
  assert.ok(args.includes('postgres:18'))
  assert.ok(args.includes('POSTGRES_PASSWORD=pw'))
  assert.ok(args.includes('127.0.0.1::5432'))
  assert.deepEqual(plan.command?.slice(0, 2), ['sh', '-c'])
  assert.match(plan.command?.[2] ?? '', /CREATE ROLE app LOGIN NOSUPERUSER/)
  assert.match(plan.command?.[2] ?? '', /ALTER DATABASE :"app_database" OWNER TO app/)
  assert.match(plan.command?.[2] ?? '', /ALTER ROLE postgres PASSWORD NULL/)
  assert.match(plan.command?.[2] ?? '', /PG_VERSION.*openflare-application-role/s)
  assert.match(plan.command?.[2] ?? '', /touch "\$PGDATA\/\.openflare-application-role"/)
  // Existing data volumes migrate in place instead of refusing to start:
  // a one-off server on a private socket creates (or resets) the role,
  // transfers the application database's objects, then drops the
  // postgres password before the marker is written.
  assert.doesNotMatch(plan.command?.[2] ?? '', /refusing to start/)
  assert.match(plan.command?.[2] ?? '', /ALTER ROLE app LOGIN NOSUPERUSER/)
  assert.match(plan.command?.[2] ?? '', /unix_socket_directories=/)
  assert.match(plan.command?.[2] ?? '', /ALTER %s %I\.%I OWNER TO app/)
  assert.match(plan.command?.[2] ?? '', /ALTER SCHEMA %I OWNER TO app/)
  assert.match(plan.command?.[2] ?? '', /migration server/)
  assert.match(plan.command?.[2] ?? '', /exec docker-entrypoint\.sh postgres/)
  assert.match(plan.check, /sslmode=require.*pg_stat_ssl.*= t$/s)

  const mysql = byId(templates, 'mysql')
  const mysqlPlan = smokePlan(mysql, mysql.versions[0], { suffix: 'sql', password: 'pw' })
  assert.equal(mysqlPlan.env.MYSQL_PASSWORD, 'pw')
  assert.equal(mysqlPlan.env.MYSQL_USER, 'app')
  assert.equal(mysqlPlan.env.MYSQL_RANDOM_ROOT_PASSWORD, 'yes')
  assert.equal(mysqlPlan.env.MYSQL_ROOT_HOST, 'localhost')
  assert.equal('MYSQL_ROOT_PASSWORD' in mysqlPlan.env, false)
  assert.equal(
    mysqlPlan.health,
    'mysqladmin ping -h 127.0.0.1 -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" --silent'
  )
  assert.equal(
    mysqlPlan.check,
    'test "$(mysql -h 127.0.0.1 -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" -N -e "SELECT CURRENT_USER()")" = \'app@%\' && mysql -h 127.0.0.1 -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" app -e "CREATE TABLE openflare_smoke(id integer); DROP TABLE openflare_smoke" >/dev/null && ! mysql -h 127.0.0.1 -uroot -p"$MYSQL_PASSWORD" -e "SELECT 1" >/dev/null 2>&1'
  )
  assert.deepEqual(mysqlPlan.command?.slice(0, 2), ['sh', '-c'])
  assert.match(mysqlPlan.command?.[2] ?? '', /DROP USER IF EXISTS 'root'@'/)
  assert.match(mysqlPlan.command?.[2] ?? '', /ALTER USER 'root'@'localhost' IDENTIFIED BY/)
  assert.match(mysqlPlan.command?.[2] ?? '', /exec docker-entrypoint\.sh mysqld$/m)

  const mariadb = byId(templates, 'mariadb')
  const mariadbPlan = smokePlan(mariadb, mariadb.versions[0], {
    suffix: 'maria',
    password: 'pw',
  })
  assert.equal(mariadbPlan.env.MARIADB_PASSWORD, 'pw')
  assert.equal(mariadbPlan.env.MARIADB_USER, 'app')
  assert.equal(mariadbPlan.env.MARIADB_RANDOM_ROOT_PASSWORD, 'yes')
  assert.equal(mariadbPlan.env.MARIADB_ROOT_HOST, 'localhost')
  assert.equal('MARIADB_ROOT_PASSWORD' in mariadbPlan.env, false)
  assert.equal(
    mariadbPlan.health,
    'mariadb-admin ping -h 127.0.0.1 -u"$MARIADB_USER" -p"$MARIADB_PASSWORD" --silent'
  )
  assert.equal(
    mariadbPlan.check,
    'test "$(mariadb -h 127.0.0.1 -u"$MARIADB_USER" -p"$MARIADB_PASSWORD" -N -e "SELECT CURRENT_USER()")" = \'app@%\' && mariadb -h 127.0.0.1 -u"$MARIADB_USER" -p"$MARIADB_PASSWORD" app -e "CREATE TABLE openflare_smoke(id integer); DROP TABLE openflare_smoke" >/dev/null && ! mariadb -h 127.0.0.1 -uroot -p"$MARIADB_PASSWORD" -e "SELECT 1" >/dev/null 2>&1'
  )
  assert.deepEqual(mariadbPlan.command?.slice(0, 2), ['sh', '-c'])
  assert.match(mariadbPlan.command?.[2] ?? '', /DROP USER IF EXISTS 'root'@'/)
  assert.match(mariadbPlan.command?.[2] ?? '', /ALTER USER 'root'@'localhost' IDENTIFIED BY/)
  assert.match(mariadbPlan.command?.[2] ?? '', /exec docker-entrypoint\.sh mariadbd$/m)

  const redis = byId(templates, 'redis')
  const redisPlan = smokePlan(redis, redis.versions[0], { suffix: 'cache', password: 'pw' })
  assert.deepEqual(redisPlan.command, [
    'sh',
    '-c',
    'exec redis-server --appendonly yes --requirepass "$REDIS_PASSWORD"',
  ])
  assert.ok(dockerRunArgs(redisPlan).some((arg) => arg.includes('--requirepass "$REDIS_PASSWORD"')))
})

test('runSmoke starts, waits for health, checks and always removes the container', async () => {
  const postgres = byId(loadTemplates(), 'postgres')
  const plan = smokePlan(postgres, postgres.versions[0], { suffix: 'test', password: 'pw' })
  const calls = []
  const exec = (_command, args) => {
    calls.push(args)
    if (args[0] === 'inspect') return 'healthy\n'
    if (args[0] === 'exec') return '1\n'
    return ''
  }
  const result = await runSmoke(plan, { exec, waitMs: 0, log: () => {} })
  assert.equal(result.ok, true)
  assert.deepEqual(
    calls.map((args) => args[0]),
    ['run', 'inspect', 'exec', 'rm']
  )
})

test('verifyArchitecture accepts Docker aliases and rejects a mismatch', () => {
  assert.equal(
    verifyArchitecture('amd64', () => 'x86_64\n'),
    'x86_64'
  )
  assert.throws(() => verifyArchitecture('arm64', () => 'x86_64\n'), /expected arm64/)
})
