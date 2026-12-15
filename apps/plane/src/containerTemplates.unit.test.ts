import { describe, expect, it } from 'vitest'
import {
  CONTAINER_TEMPLATES,
  assertTemplateImage,
  containerTemplate,
  createFromTemplateInput,
  expandTemplate,
  generateTemplatePassword,
  migrateTemplateSpec,
  mysqlFamilyCredentialMigration,
  resolveTemplateVersion,
  tagInMajor,
  templateCatalogEntry,
  templateConnection,
  templatePasswordEnv,
  templateRetirement,
  templateSupportsEngine,
  visibleContainerTemplates,
  type ContainerTemplate,
} from './containerTemplates.js'
import { assertContainerSpec, createContainerInput, specFromCreate } from './containerSpec.js'

const DIGEST = '@sha256:' + 'a'.repeat(64)
const expand = (raw: unknown, password = 'p'.repeat(32)) =>
  expandTemplate(createFromTemplateInput.parse(raw), password)

describe('container templates', () => {
  it('expands every version into a valid standard spec', () => {
    for (const t of CONTAINER_TEMPLATES)
      for (const v of t.versions) {
        const out = expand({ name: 'db', template: { id: t.id, major: v.major } })
        const body = createContainerInput.parse(out.body)
        expect(body.image).toBe(v.image)
        const spec = specFromCreate(body, `docker.io/library/${t.repository}${DIGEST}`)
        expect(() =>
          assertContainerSpec(
            spec,
            (body.secrets ?? []).map((secret) => secret.name)
          )
        ).not.toThrow()
        expect(spec.ports).toEqual([{ ...t.port, protocol: 'tcp' }])
        expect(spec.replicas).toBe(1)
        expect(out.password).toEqual({ name: t.passwordSecret, value: 'p'.repeat(32) })
      }
  })

  it('pins PostgreSQL defaults: v18, /var/lib/postgresql, 10 GB, database app', () => {
    const t = CONTAINER_TEMPLATES.find((x) => x.id === 'postgres')!
    expect(t.versions.find((v) => v.default)?.major).toBe('18')
    const { body } = expand({ name: 'db', template: { id: 'postgres', major: '18' } })
    expect(body.volumes).toEqual([{ name: 'data', mountPath: '/var/lib/postgresql', sizeGb: 10 }])
    expect(body.env).toEqual([
      { name: 'POSTGRES_USER', value: 'postgres' },
      { name: 'POSTGRES_DB', value: 'app' },
    ])
    expect(body.command?.[2]).toContain('CREATE ROLE app LOGIN NOSUPERUSER')
    expect(body.command?.[2]).toContain('ALTER ROLE app LOGIN NOSUPERUSER')
    expect(body.command?.[2]).toContain('ALTER ROLE postgres PASSWORD NULL')
    expect(body.command?.[2]).toContain('unix_socket_directories')
    expect(body.command?.[2]).not.toContain('refusing to start')
    expect(body.healthCheck).toMatchObject({ kind: 'tcp', portName: 'pg', startPeriodSecs: 30 })
    expect(body.instance).toBe('basic')
  })

  it('pins Redis defaults: AOF, password from env, 5 GB; cache mode drops the volume', () => {
    const { body } = expand({ name: 'cache', template: { id: 'redis', major: '8' } })
    expect(body.volumes).toEqual([{ name: 'data', mountPath: '/data', sizeGb: 5 }])
    expect(body.command?.[2]).toContain('--appendonly yes')
    expect(body.command?.[2]).toContain('"$REDIS_PASSWORD"')
    expect(body.command?.[2]?.startsWith('exec ')).toBe(true)
    const cache = expand({
      name: 'cache',
      template: { id: 'redis', major: '8' },
      templateInput: { persistence: false },
    }).body
    expect(cache.volumes).toEqual([])
    expect(cache.command?.[2]).toContain('--appendonly no')
  })

  it('pins MySQL defaults: 8.4 LTS, scoped app user, local-only root, /var/lib/mysql', () => {
    const t = CONTAINER_TEMPLATES.find((x) => x.id === 'mysql')!
    expect(t.versions.find((v) => v.default)?.major).toBe('8.4')
    const { body } = expand({
      name: 'db',
      template: { id: 'mysql', major: '8.4' },
      templateInput: { database: 'shop' },
    })
    expect(body.image).toBe('mysql:8.4')
    expect(body.env).toEqual([
      { name: 'MYSQL_DATABASE', value: 'shop' },
      { name: 'MYSQL_USER', value: 'app' },
      { name: 'MYSQL_RANDOM_ROOT_PASSWORD', value: 'yes' },
      { name: 'MYSQL_ROOT_HOST', value: 'localhost' },
    ])
    expect(body.secrets).toEqual([{ name: 'MYSQL_PASSWORD', value: 'p'.repeat(32) }])
    expect(body.volumes).toEqual([{ name: 'data', mountPath: '/var/lib/mysql', sizeGb: 10 }])
    expect(body.ports).toEqual([{ name: 'mysql', containerPort: 3306, protocol: 'tcp' }])
    expect(body.healthCheck).toMatchObject({ kind: 'tcp', startPeriodSecs: 30 })
    // The start command remediates a pre-existing volume on first start:
    // networking skipped, non-localhost root accounts dropped, local root
    // rotated, and anything it cannot authenticate to refused.
    expect(body.command?.slice(0, 2)).toEqual(['sh', '-c'])
    expect(body.command?.[2]).toContain('.openflare-app-user')
    expect(body.command?.[2]).toContain('docker-entrypoint.sh mysqld --skip-networking')
    expect(body.command?.[2]).toContain("DROP USER IF EXISTS 'root'@'")
    expect(body.command?.[2]).toContain("ALTER USER 'root'@'localhost' IDENTIFIED BY")
    expect(body.command?.[2]).toContain('refusing to start')
    expect(body.command?.[2]).toContain('exec docker-entrypoint.sh mysqld')
  })

  it('pins MariaDB defaults: scoped app user, local-only root, 11.8 LTS default', () => {
    const { body } = expand({ name: 'db', template: { id: 'mariadb', major: '11.8' } })
    expect(body.image).toBe('mariadb:11.8')
    expect(body.env).toEqual([
      { name: 'MARIADB_DATABASE', value: 'app' },
      { name: 'MARIADB_USER', value: 'app' },
      { name: 'MARIADB_RANDOM_ROOT_PASSWORD', value: 'yes' },
      { name: 'MARIADB_ROOT_HOST', value: 'localhost' },
    ])
    expect(body.secrets).toEqual([{ name: 'MARIADB_PASSWORD', value: 'p'.repeat(32) }])
    expect(body.volumes).toEqual([{ name: 'data', mountPath: '/var/lib/mysql', sizeGb: 10 }])
    expect(body.command?.slice(0, 2)).toEqual(['sh', '-c'])
    expect(body.command?.[2]).toContain('.openflare-app-user')
    expect(body.command?.[2]).toContain('docker-entrypoint.sh mariadbd --skip-networking')
    expect(body.command?.[2]).toContain("DROP USER IF EXISTS 'root'@'")
    expect(body.command?.[2]).toContain("ALTER USER 'root'@'localhost' IDENTIFIED BY")
    expect(body.command?.[2]).toContain('refusing to start')
    expect(body.command?.[2]).toContain('exec docker-entrypoint.sh mariadbd')
  })

  it('pins MongoDB defaults: v8, root user, /data/db', () => {
    const { body } = expand({
      name: 'db',
      template: { id: 'mongodb', major: '8' },
      templateInput: { database: 'shop' },
    })
    expect(body.image).toBe('mongo:8')
    expect(body.env).toEqual([
      { name: 'MONGO_INITDB_ROOT_USERNAME', value: 'root' },
      { name: 'MONGO_INITDB_DATABASE', value: 'shop' },
    ])
    expect(body.secrets).toEqual([{ name: 'MONGO_INITDB_ROOT_PASSWORD', value: 'p'.repeat(32) }])
    expect(body.volumes).toEqual([{ name: 'data', mountPath: '/data/db', sizeGb: 10 }])
    expect(body.healthCheck).toMatchObject({ kind: 'tcp', portName: 'mongo', startPeriodSecs: 10 })
  })

  it('accepts dotted major lines and rejects cross-line tags', () => {
    expect(
      expand({ name: 'db', template: { id: 'mysql', major: '8.4', tag: '8.4.3' } }).body.image
    ).toBe('mysql:8.4.3')
    expect(() =>
      expand({ name: 'db', template: { id: 'mysql', major: '8.4', tag: '9.1' } })
    ).toThrow(/not in the MySQL 8.4 line/)
    expect(() =>
      expand({ name: 'db', template: { id: 'mariadb', major: '11.8', tag: '11.4.2' } })
    ).toThrow(/not in the MariaDB 11.8 line/)
    expect(() =>
      expand({
        name: 'db',
        template: { id: 'mysql', major: '8.4' },
        templateInput: { persistence: false },
      })
    ).toThrow(/always keeps its data volume/)
    expect(tagInMajor('8.4.3', '8.4')).toBe(true)
    expect(tagInMajor('9.0', '8.4')).toBe(false)
  })

  it('renders MySQL/MariaDB/MongoDB connection strings', () => {
    const mysql = expand({
      name: 'db',
      template: { id: 'mysql', major: '8.4' },
      templateInput: { database: 'shop' },
    }).body
    const spec = {
      env: mysql.env!,
      ports: mysql.ports.map((p) => ({ ...p, protocol: 'tcp' as const })),
    }
    expect(templateConnection('mysql', 'db', spec, null)).toEqual({
      internal: 'mysql://app:***@db.internal:3306/shop',
      public: null,
      cli: "mysql -h db.internal -P 3306 -u app -p'***' shop",
    })
    const mariadb = expand({
      name: 'db',
      template: { id: 'mariadb', major: '11.8' },
      templateInput: { database: 'shop' },
    }).body
    const mariadbSpec = {
      env: mariadb.env!,
      ports: mysql.ports.map((p) => ({ ...p, protocol: 'tcp' as const })),
    }
    expect(
      templateConnection('mariadb', 'db', mariadbSpec, { address: '203.0.113.10', hostPort: 20002 })
    ).toEqual({
      internal: 'mysql://app:***@db.internal:3306/shop',
      public: null,
      cli: "mariadb -h db.internal -P 3306 -u app -p'***' shop",
    })
    const mongo = expand({ name: 'mongo', template: { id: 'mongodb', major: '8' } }).body
    expect(
      templateConnection(
        'mongodb',
        'mongo',
        { env: mongo.env!, ports: mongo.ports.map((p) => ({ ...p, protocol: 'tcp' as const })) },
        null,
        'pw'
      )
    ).toEqual({
      internal: 'mongodb://root:pw@mongo.internal:27017/app?authSource=admin&directConnection=true',
      public: null,
      cli: 'mongosh "mongodb://root:pw@mongo.internal:27017/app?authSource=admin&directConnection=true"',
    })
  })

  it('does not publish MySQL credentials for an exposed public port', () => {
    const { body } = expand({
      name: 'db',
      template: { id: 'mysql', major: '8.4' },
      templateInput: { database: 'shop' },
    })
    const connection = templateConnection(
      'mysql',
      'db',
      { env: body.env!, ports: body.ports.map((p) => ({ ...p, protocol: 'tcp' as const })) },
      { address: '203.0.113.10', hostPort: 20002 },
      'secret-password'
    )
    expect(connection).toEqual({
      internal: 'mysql://app:secret-password@db.internal:3306/shop',
      public: null,
      cli: "mysql -h db.internal -P 3306 -u app -p'secret-password' shop",
    })
    expect(JSON.stringify(connection)).not.toContain('203.0.113.10')
  })

  it('accepts exact tags inside the major only', () => {
    expect(
      expand({ name: 'db', template: { id: 'postgres', major: '18', tag: '18.7-bookworm' } }).body
        .image
    ).toBe('postgres:18.7-bookworm')
    expect(() =>
      expand({ name: 'db', template: { id: 'postgres', major: '18', tag: '19.0' } })
    ).toThrow(/not in the PostgreSQL 18 line/)
    expect(() => expand({ name: 'db', template: { id: 'postgres', major: '17' } })).toThrow(
      /no version line/
    )
    expect(() => expand({ name: 'db', template: { id: 'redis', major: 'latest' } })).toThrow()
    expect(tagInMajor('18', '18')).toBe(true)
    expect(tagInMajor('180', '18')).toBe(false)
  })

  it('rejects options of the other engine', () => {
    expect(() =>
      expand({ name: 'c', template: { id: 'redis', major: '8' }, templateInput: { database: 'x' } })
    ).toThrow(/does not apply to Redis/)
    expect(() =>
      expand({
        name: 'db',
        template: { id: 'postgres', major: '18' },
        templateInput: { persistence: false },
      })
    ).toThrow(/always keeps/)
  })

  it('rejects MySQL-family system schemas as application databases', () => {
    for (const [id, major, name] of [
      ['mysql', '8.4', 'MySQL'],
      ['mariadb', '11.8', 'MariaDB'],
    ] as const)
      for (const database of ['information_schema', 'mysql', 'performance_schema', 'sys'])
        expect(() =>
          expand({
            name: 'db',
            template: { id, major },
            templateInput: { database },
          })
        ).toThrow(new RegExp(`'${database}' is a ${name} system database`))
  })

  it('guards repository and major on image changes', () => {
    expect(() => assertTemplateImage('postgres', '18', 'postgres:18.8')).not.toThrow()
    expect(() =>
      assertTemplateImage('postgres', '18', 'docker.io/library/postgres:18')
    ).not.toThrow()
    for (const image of [
      'postgres:19',
      'postgres',
      `postgres${DIGEST}`,
      'mysql:18',
      'evil/postgres:18',
      'postgres:180',
    ])
      expect(() => assertTemplateImage('postgres', '18', image), image).toThrow(
        expect.objectContaining({ errorCode: 'OF_TEMPLATE_MAJOR_UPGRADE', status: 409 })
      )
  })

  it('renders masked and public connection strings', () => {
    const { body } = expand({
      name: 'db',
      template: { id: 'postgres', major: '18' },
      templateInput: { database: 'shop' },
    })
    const spec = {
      env: body.env!,
      ...(body.command ? { command: body.command } : {}),
      ports: body.ports.map((p) => ({ ...p, protocol: 'tcp' as const })),
    }
    expect(templateConnection('postgres', 'db', spec, null)).toEqual({
      internal: 'postgres://app:***@db.internal:5432/shop',
      public: null,
      cli: 'psql "postgres://app:***@db.internal:5432/shop"',
    })
    const endpoint = { address: '2001:db8::1', hostPort: 20003 }
    const secretNames = (body.secrets ?? []).map((secret) => secret.name)
    const verifiedPublic =
      'postgres://app:***@[2001:db8::1]:20003/shop?sslmode=verify-full&sslrootcert=openflare-postgres-ca.pem'
    expect(
      templateConnection('postgres', 'db', spec, endpoint, undefined, false, secretNames)
    ).toEqual({
      internal: 'postgres://app:***@db.internal:5432/shop',
      public: verifiedPublic,
      cli: `psql "${verifiedPublic}"`,
    })
    expect(templateConnection('mysql', 'db', spec, endpoint, 'pw', true)).toMatchObject({
      public: 'mysql://app:pw@[2001:db8::1]:20003/app',
      cli: 'mysql -h 2001:db8::1 -P 20003 -u app -p app',
    })
    // A self-signed container from before the platform CA keeps encryption,
    // but it only renders the explicitly opt-in unverified form.
    const selfSignedSpec = {
      ...spec,
      command: [
        'sh',
        '-c',
        'touch .openflare-application-role; openssl req -x509 -batch -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj /CN=openflare-postgres -keyout key -out crt; exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=crt -c ssl_key_file=key',
      ],
    }
    expect(
      templateConnection('postgres', 'db', selfSignedSpec, endpoint, undefined, false, [])
    ).toEqual(templateConnection('postgres', 'db', selfSignedSpec, null, undefined, false, []))
    expect(
      templateConnection('postgres', 'db', selfSignedSpec, endpoint, undefined, true, [])?.public
    ).toBe('postgres://app:***@[2001:db8::1]:20003/shop?sslmode=require')
    const redis = expand({ name: 'cache', template: { id: 'redis', major: '8' } }).body
    expect(
      templateConnection(
        'redis',
        'cache',
        { env: [], ports: redis.ports.map((p) => ({ ...p, protocol: 'tcp' as const })) },
        { address: '203.0.113.10', hostPort: 20001 },
        'pw'
      )
    ).toEqual({
      internal: 'redis://:pw@cache.internal:6379',
      public: null,
      cli: "redis-cli -h cache.internal -p 6379 -a 'pw'",
    })
  })

  it('renders the application user for legacy PostgreSQL containers', () => {
    const { body } = expand({
      name: 'db',
      template: { id: 'postgres', major: '18' },
      templateInput: { database: 'shop' },
    })
    const legacySpec = {
      env: body.env!,
      ports: body.ports.map((p) => ({ ...p, protocol: 'tcp' as const })),
    }
    expect(templateConnection('postgres', 'db', legacySpec, null)).toEqual({
      internal: 'postgres://app:***@db.internal:5432/shop',
      public: null,
      cli: 'psql "postgres://app:***@db.internal:5432/shop"',
    })
    const endpoint = { address: '203.0.113.10', hostPort: 20003 }
    expect(templateConnection('postgres', 'db', legacySpec, endpoint, 'pw', true)).toEqual({
      internal: 'postgres://app:pw@db.internal:5432/shop',
      public: null,
      cli: 'psql "postgres://app:pw@db.internal:5432/shop"',
    })
  })

  it('migrates legacy PostgreSQL specs to the current template command', () => {
    const { body } = expand({
      name: 'db',
      template: { id: 'postgres', major: '18' },
      templateInput: { database: 'shop' },
    })
    const current = specFromCreate(body, `docker.io/library/postgres${DIGEST}`)

    // Created before the template carried a command at all.
    const legacy = { ...current, command: undefined }
    const migrated = migrateTemplateSpec('postgres', legacy)
    expect(migrated.migrated).toBe(true)
    expect(migrated.spec.command).toEqual(current.command)
    expect(migrated.spec.env).toEqual(
      expect.arrayContaining([
        { name: 'POSTGRES_USER', value: 'postgres' },
        { name: 'POSTGRES_DB', value: 'shop' },
      ])
    )
    expect(templateConnection('postgres', 'db', migrated.spec, null)?.internal).toBe(
      'postgres://app:***@db.internal:5432/shop'
    )
    // Idempotent: the current command is left as-is.
    expect(migrateTemplateSpec('postgres', migrated.spec)).toEqual({
      spec: migrated.spec,
      migrated: false,
    })
    expect(migrateTemplateSpec('postgres', current)).toEqual({ spec: current, migrated: false })

    // An older template command (application role, but no TLS/migration)
    // is replaced by the current one.
    const older = {
      ...current,
      command: current.command!.map((part) => part.replace(/ \\\n\s*-c ssl=on[\s\S]*$/, '\n')),
    }
    const upgraded = migrateTemplateSpec('postgres', older)
    expect(upgraded.migrated).toBe(true)
    expect(upgraded.spec.command).toEqual(current.command)

    // A command the owner replaced wholesale is not rewritten, and its
    // connection string keeps naming the user that command actually
    // serves. Other templates are never migrated by this path.
    const custom = { ...current, command: ['postgres', '-c', 'shared_buffers=128MB'] }
    expect(migrateTemplateSpec('postgres', custom)).toEqual({ spec: custom, migrated: false })
    expect(templateConnection('postgres', 'db', custom, null)?.internal).toBe(
      'postgres://postgres:***@db.internal:5432/shop'
    )
    expect(migrateTemplateSpec('mariadb', legacy).migrated).toBe(false)
    expect(migrateTemplateSpec(null, legacy).migrated).toBe(false)
  })

  it('withholds the PostgreSQL public form from containers started without TLS', () => {
    const { body } = expand({
      name: 'db',
      template: { id: 'postgres', major: '18' },
      templateInput: { database: 'shop' },
    })
    expect(body.command?.[2]).toMatch(/-c ssl=on/)
    // Same hardened role setup, but created before the template generated a
    // server certificate: `sslmode=require` could never connect to it.
    const plaintextSpec = {
      env: body.env!,
      command: body.command!.map((part) => part.replace(/ \\\n\s*-c ssl=on[\s\S]*$/, '\n')),
      ports: body.ports.map((p) => ({ ...p, protocol: 'tcp' as const })),
    }
    expect(plaintextSpec.command[2]).toMatch(/exec docker-entrypoint\.sh postgres\n$/)
    expect(plaintextSpec.command[2]).toMatch(/openflare-application-role/)
    const endpoint = { address: '203.0.113.10', hostPort: 20003 }
    expect(templateConnection('postgres', 'db', plaintextSpec, endpoint, 'pw', true)).toEqual({
      internal: 'postgres://app:pw@db.internal:5432/shop',
      public: null,
      cli: 'psql "postgres://app:pw@db.internal:5432/shop"',
    })
  })

  it('keeps legacy MariaDB containers on the root credential in connection strings', () => {
    const legacySpec = {
      env: [
        { name: 'MARIADB_DATABASE', value: 'shop' },
        { name: 'MARIADB_ROOT_HOST', value: '%' },
      ],
      ports: [{ name: 'mysql', containerPort: 3306, protocol: 'tcp' as const }],
    }
    expect(
      templateConnection('mariadb', 'db', legacySpec, null, '***', false, ['MARIADB_ROOT_PASSWORD'])
    ).toEqual({
      internal: 'mysql://root:***@db.internal:3306/shop',
      public: null,
      cli: "mariadb -h db.internal -P 3306 -u root -p'***' shop",
    })
    expect(templatePasswordEnv('mariadb', legacySpec, ['MARIADB_ROOT_PASSWORD'])).toBe(
      'MARIADB_ROOT_PASSWORD'
    )
    // Without secret names, only the legacy any-host root marker counts.
    expect(templatePasswordEnv('mariadb', legacySpec, [])).toBe('MARIADB_ROOT_PASSWORD')

    const current = expand({ name: 'db', template: { id: 'mariadb', major: '11.8' } }).body
    const currentSpec = {
      env: current.env!,
      ports: current.ports.map((p) => ({ ...p, protocol: 'tcp' as const })),
    }
    expect(templatePasswordEnv('mariadb', currentSpec, ['MARIADB_PASSWORD'])).toBe(
      'MARIADB_PASSWORD'
    )
    expect(
      templateConnection('mariadb', 'db', currentSpec, null, '***', false, ['MARIADB_PASSWORD'])
        ?.internal
    ).toBe('mysql://app:***@db.internal:3306/app')
  })

  it('keeps legacy MySQL containers on the root credential in connection strings', () => {
    const legacySpec = {
      env: [
        { name: 'MYSQL_DATABASE', value: 'shop' },
        { name: 'MYSQL_ROOT_HOST', value: '%' },
      ],
      ports: [{ name: 'mysql', containerPort: 3306, protocol: 'tcp' as const }],
    }
    expect(
      templateConnection('mysql', 'db', legacySpec, null, '***', false, ['MYSQL_ROOT_PASSWORD'])
    ).toEqual({
      internal: 'mysql://root:***@db.internal:3306/shop',
      public: null,
      cli: "mysql -h db.internal -P 3306 -u root -p'***' shop",
    })
    expect(templatePasswordEnv('mysql', legacySpec, ['MYSQL_ROOT_PASSWORD'])).toBe(
      'MYSQL_ROOT_PASSWORD'
    )
    expect(templatePasswordEnv('mysql', legacySpec, [])).toBe('MYSQL_ROOT_PASSWORD')
    // Secret names stay authoritative once the credential has been renamed
    // by the redeploy migration, even if an older deployment is rolled back.
    expect(templatePasswordEnv('mysql', legacySpec, ['MYSQL_PASSWORD'])).toBe('MYSQL_PASSWORD')
    expect(
      templateConnection('mysql', 'db', legacySpec, null, '***', false, ['MYSQL_PASSWORD'])
        ?.internal
    ).toBe('mysql://app:***@db.internal:3306/shop')

    const current = expand({ name: 'db', template: { id: 'mysql', major: '8.4' } }).body
    const currentSpec = {
      env: current.env!,
      ports: current.ports.map((p) => ({ ...p, protocol: 'tcp' as const })),
    }
    expect(templatePasswordEnv('mysql', currentSpec, ['MYSQL_PASSWORD'])).toBe('MYSQL_PASSWORD')
    expect(
      templateConnection('mysql', 'db', currentSpec, null, '***', false, ['MYSQL_PASSWORD'])
        ?.internal
    ).toBe('mysql://app:***@db.internal:3306/app')
  })

  it('rewrites only legacy-root MySQL-family specs for credential migration', () => {
    const families = [
      [
        'mysql',
        '8.4',
        'MYSQL_ROOT_PASSWORD',
        'MYSQL_PASSWORD',
        'MYSQL_USER',
        'MYSQL_RANDOM_ROOT_PASSWORD',
        'MYSQL_ROOT_HOST',
        'MYSQL_DATABASE',
      ],
      [
        'mariadb',
        '11.8',
        'MARIADB_ROOT_PASSWORD',
        'MARIADB_PASSWORD',
        'MARIADB_USER',
        'MARIADB_RANDOM_ROOT_PASSWORD',
        'MARIADB_ROOT_HOST',
        'MARIADB_DATABASE',
      ],
    ] as const
    for (const [
      id,
      major,
      legacySecret,
      applicationSecret,
      userEnv,
      randomEnv,
      rootHostEnv,
      databaseEnv,
    ] of families) {
      const legacySpec = {
        env: [
          { name: databaseEnv, value: 'shop' },
          { name: rootHostEnv, value: '%' },
          { name: 'UNRELATED', value: 'keep' },
        ],
        ports: [{ name: 'mysql', containerPort: 3306, protocol: 'tcp' as const }],
      }
      const migration = mysqlFamilyCredentialMigration(id, legacySpec, [legacySecret])
      expect(migration?.templateId).toBe(id)
      expect(migration?.legacySecret).toBe(legacySecret)
      expect(migration?.applicationSecret).toBe(applicationSecret)
      expect(migration?.env).toEqual([
        { name: databaseEnv, value: 'shop' },
        { name: 'UNRELATED', value: 'keep' },
        { name: userEnv, value: 'app' },
        { name: randomEnv, value: 'yes' },
        { name: rootHostEnv, value: 'localhost' },
      ])
      expect(migration?.command[2]).toContain('.openflare-app-user')
      expect(migration?.command).toEqual(
        expand({ name: 'db', template: { id, major } }).body.command
      )

      // Current specs carry the application secret and need no rewrite.
      const current = expand({ name: 'db', template: { id, major } }).body
      expect(
        mysqlFamilyCredentialMigration(
          id,
          { env: current.env ?? [], command: current.command ?? undefined },
          [applicationSecret]
        )
      ).toBeNull()
      // Both secrets present means operator-managed credentials; leave alone
      // so the remediating start can still authenticate with the root one.
      expect(
        mysqlFamilyCredentialMigration(id, legacySpec, [legacySecret, applicationSecret])
      ).toBeNull()
      // Without the legacy secret there is nothing to rename.
      expect(mysqlFamilyCredentialMigration(id, legacySpec, [])).toBeNull()
    }
    expect(mysqlFamilyCredentialMigration('postgres', { env: [], command: [] }, [])).toBeNull()
    expect(mysqlFamilyCredentialMigration('redis', { env: [] }, ['x'])).toBeNull()
  })

  it('never publishes credentials on the cleartext public TCP path', () => {
    // redis/mongodb/mariadb have no verified TLS identity on a mapped public
    // port, so an exposed endpoint must yield no public URL or CLI hint at
    // all (#969, #995, #1009); the public address must not even appear.
    const endpoint = { address: '203.0.113.10', hostPort: 20001 }
    const cases: Array<[string, string, Record<string, string>]> = [
      ['redis', '8', {}],
      ['mongodb', '8', { database: 'shop' }],
      ['mariadb', '11.8', { database: 'shop' }],
    ]
    for (const [id, major, templateInput] of cases) {
      const { body } = expand({ name: 'db', template: { id, major }, templateInput })
      const spec = {
        env: body.env!,
        ports: body.ports.map((p) => ({ ...p, protocol: 'tcp' as const })),
      }
      const connection = templateConnection(id, 'db', spec, endpoint, 'pw')
      expect(connection?.public, id).toBeNull()
      expect(connection?.cli, id).not.toContain('203.0.113.10')
      expect(JSON.stringify(connection), id).not.toContain('203.0.113.10')
    }
  })

  it('hides templates whose minEngine is newer than the running plane', () => {
    expect(visibleContainerTemplates('0.11.0')).toEqual([])
    expect(visibleContainerTemplates('0.12.0').map((t) => t.id)).toEqual([
      'postgres',
      'redis',
      'mysql',
      'mariadb',
      'mongodb',
    ])
    const future = {
      ...containerTemplate('postgres')!,
      minEngine: '99.0.0',
    } satisfies ContainerTemplate
    expect(templateSupportsEngine(future, '0.12.1')).toBe(false)
    expect(templateSupportsEngine(future, '99.0.0')).toBe(true)
    expect(() =>
      expandTemplate(
        createFromTemplateInput.parse({ name: 'db', template: { id: 'postgres', major: '18' } }),
        'p'.repeat(32),
        '0.11.0'
      )
    ).toThrow(/requires OpenFlare 0.12.0 or newer/)
  })

  it('follows retirement replacements for new installs and exposes the notice', () => {
    const template = {
      ...containerTemplate('postgres')!,
      versions: [
        {
          major: '18',
          image: 'postgres:18',
          retired: { replacement: '19', notice: 'PostgreSQL 18 is retired.' },
        },
        { major: '19', image: 'postgres:19', default: true },
      ],
    } satisfies ContainerTemplate
    expect(resolveTemplateVersion(template, '18')).toEqual({
      major: '19',
      image: 'postgres:19',
      default: true,
    })
    expect(templateRetirement(template, '18')).toEqual({
      replacement: '19',
      notice: 'PostgreSQL 18 is retired.',
    })
    expect(templateRetirement(containerTemplate('postgres')!, '18')).toBeNull()
  })

  it('publishes declared inputs and outputs in the catalog', () => {
    const postgres = templateCatalogEntry(containerTemplate('postgres')!)
    expect(postgres.minEngine).toBe('0.12.0')
    expect(postgres.inputs.database).toMatchObject({ kind: 'database', env: 'POSTGRES_DB' })
    expect(postgres.inputs.password).toMatchObject({
      kind: 'password',
      env: 'POSTGRES_PASSWORD',
    })
    expect(postgres.outputs.host).toMatchObject({ kind: 'host' })
    expect(postgres.outputs.user).toMatchObject({ kind: 'value', value: 'app' })
    expect(postgres.outputs.url).toMatchObject({ kind: 'url' })
    expect(postgres.outputs.environment).toEqual({ DATABASE_URL: 'url' })
    const redis = templateCatalogEntry(containerTemplate('redis')!)
    expect(redis.defaults).toEqual({ volumeGb: 5, instance: 'basic', persistence: true })
    expect(redis.inputs.database).toBeUndefined()
    expect(redis.outputs.user).toBeUndefined()
  })

  it('generates 32-char alphanumeric passwords', () => {
    const a = generateTemplatePassword()
    expect(a).toMatch(/^[A-Za-z0-9]{32}$/)
    expect(generateTemplatePassword()).not.toBe(a)
  })
})
