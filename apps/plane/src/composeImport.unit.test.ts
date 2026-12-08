import { describe, expect, it } from 'vitest'
import { createSecretsCipher } from './secretsCipher.js'
import { composeRevision, composeRevisionMatches } from './composeRevision.js'
import {
  COMPOSE_ALLOWED_BIND_ROOT,
  composeProjectSlug,
  composeServiceCreateInput,
  foldCompose,
  orderServices,
  publicComposeService,
} from './composeImport.js'

const servicesOf = (yaml: string) => foldCompose(yaml).services
const errorsOf = (yaml: string) =>
  foldCompose(yaml).issues.filter((issue) => issue.severity === 'error')
const warningsOf = (yaml: string) =>
  foldCompose(yaml).issues.filter((issue) => issue.severity === 'warning')

describe('compose import folding', () => {
  it('folds short-form compose syntax', () => {
    const folded = foldCompose(`
name: shop
services:
  api:
    image: ghcr.io/example/api:1.2
    command: node server.js --port 3000
    environment:
      - NODE_ENV=production
      - DATABASE_PASSWORD=secret-value
    ports:
      - "127.0.0.1:8080:3000"
    volumes:
      - data:/var/lib/api
      - ./relative-outside:/outside
    depends_on:
      - db
    healthcheck:
      test: curl -f http://localhost:3000/health || exit 1
      interval: 30s
      timeout: 3s
      retries: 4
      start_period: 10s
    restart: unless-stopped
  db:
    image: postgres:18
    environment:
      POSTGRES_PASSWORD: secret-db
    ports:
      - "5432"
    volumes:
      - db:/var/lib/postgresql
`)
    expect(folded.name).toBe('shop')
    expect(folded.services.map((s) => s.name).sort()).toEqual(['api', 'db'])
    const api = folded.services.find((s) => s.name === 'api')!
    expect(api.command).toBeUndefined()
    expect(api.args).toEqual(['node', 'server.js', '--port', '3000'])
    expect(api.env).toEqual([
      { name: 'NODE_ENV', value: 'production' },
      { name: 'DATABASE_PASSWORD', value: 'secret-value' },
    ])
    expect(api.secretNames).toEqual(['DATABASE_PASSWORD'])
    expect(api.ports).toEqual([
      {
        name: 'tcp-3000',
        target: 3000,
        protocol: 'tcp',
        published: 8080,
        hostIp: '127.0.0.1',
        mode: 'ingress',
      },
    ])
    expect(api.volumes).toEqual([
      {
        name: 'data',
        type: 'volume',
        source: 'named',
        target: '/var/lib/api',
        readOnly: false,
        sizeGb: 1,
      },
    ])
    expect(api.dependsOn).toEqual([{ service: 'db', condition: 'service_started' }])
    expect(api.healthcheck).toEqual({
      test: ['CMD-SHELL', 'curl -f http://localhost:3000/health || exit 1'],
      intervalSecs: 30,
      timeoutSecs: 3,
      retries: 4,
      startPeriodSecs: 10,
    })
    expect(api.restartPolicy).toBe('always')
    expect(
      errorsOf(`
name: shop
services:
  api:
    image: ghcr.io/example/api:1.2
    ports: ["8080:3000"]
    volumes: ["./relative-outside:/outside"]
`)
    ).toHaveLength(1)
  })

  it('folds long-form compose syntax', () => {
    const folded = foldCompose(`
services:
  web:
    image: nginx:1.27
    entrypoint: ["/bin/sh", "-c"]
    command: ["echo", "hello"]
    environment:
      APP_ENV: staging
    ports:
      - target: 8080
        published: 18080
        host_ip: 203.0.113.10
        protocol: tcp
        mode: ingress
    volumes:
      - type: volume
        source: web-data
        target: /var/www
        read_only: true
      - type: bind
        source: ${COMPOSE_ALLOWED_BIND_ROOT}/uploads
        target: /uploads
    depends_on:
      db:
        condition: service_healthy
    healthcheck:
      test: ["CMD", "curl", "-f", "http://localhost:8080/"]
      interval: 1m
      timeout: 500ms
      retries: 2
      start_period: 5s
    deploy:
      replicas: 1
    read_only: true
  db:
    image: postgres:18
    ports: ["5432"]
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres"]
`)
    const web = folded.services.find((s) => s.name === 'web')!
    expect(web.command).toEqual(['/bin/sh', '-c'])
    expect(web.args).toEqual(['echo', 'hello'])
    expect(web.ports[0]).toMatchObject({ target: 8080, published: 18080, hostIp: '203.0.113.10' })
    expect(web.volumes).toEqual([
      {
        name: 'web-data',
        type: 'volume',
        source: 'named',
        target: '/var/www',
        readOnly: true,
        sizeGb: 1,
      },
      {
        name: 'uploads',
        type: 'volume',
        source: 'bind',
        target: '/uploads',
        readOnly: false,
        sizeGb: 1,
      },
    ])
    expect(web.dependsOn).toEqual([{ service: 'db', condition: 'service_healthy' }])
    expect(web.healthcheck).toMatchObject({
      intervalSecs: 60,
      timeoutSecs: 1,
      retries: 2,
      startPeriodSecs: 5,
    })
    expect(web.readonlyRootfs).toBe(true)
    expect(folded.services.find((s) => s.name === 'db')!.healthcheck?.test).toEqual([
      'CMD-SHELL',
      'pg_isready -U postgres',
    ])
  })

  it('maps expose to internal tcp ports and ignores duplicate published targets', () => {
    const [service] = servicesOf(`
services:
  api:
    image: example/api:1
    expose: ["3000", "3000/tcp"]
    ports: ["3000"]
`)
    expect(service!.ports).toEqual([
      expect.objectContaining({ name: 'tcp-3000', target: 3000, published: null }),
    ])
  })

  it('normalizes names, durations and restart policies', () => {
    const [service] = servicesOf(`
services:
  My_Service.v1:
    image: example/api:1
    ports: ["8080"]
    restart: on-failure:5
    healthcheck:
      test: "true"
      interval: 1m30s
      timeout: 250ms
`)
    expect(service!.name).toBe('my-service-v1')
    expect(service!.restartPolicy).toBe('onFailure')
    expect(service!.healthcheck?.intervalSecs).toBe(90)
    expect(service!.healthcheck?.timeoutSecs).toBe(1)
    expect(
      warningsOf(`
services:
  My_Service.v1:
    image: example/api:1
    ports: ["8080"]
    restart: on-failure:5
`).map((i) => i.code)
    ).toEqual(
      expect.arrayContaining(['compose_service_name_normalized', 'compose_restart_retries_ignored'])
    )
  })

  it('skips services that belong to a compose profile', () => {
    const folded = foldCompose(`
services:
  api:
    image: example/api:1
    ports: ["8080"]
  debug:
    image: example/debug:1
    profiles: ["debug"]
    ports: ["9000"]
`)
    expect(folded.services.map((s) => s.name)).toEqual(['api'])
    expect(folded.skipNames).toEqual(['debug'])
    expect(folded.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'compose_profile_skipped', severity: 'warning' }),
      ])
    )
  })
})

describe('compose import safety restrictions', () => {
  const expectError = (yaml: string, code: string) => {
    const issues = errorsOf(yaml)
    expect(issues.map((i) => i.code)).toContain(code)
    return issues
  }

  it('rejects host namespaces and privileged containers', () => {
    expectError(
      `services: { api: { image: "example/api:1", ports: ["8080"], privileged: true } }`,
      'compose_privileged_rejected'
    )
    expectError(
      `services: { api: { image: "example/api:1", ports: ["8080"], network_mode: host } }`,
      'compose_network_host_rejected'
    )
    expectError(
      `services: { api: { image: "example/api:1", ports: ["8080"], pid: host } }`,
      'compose_pid_host_rejected'
    )
    expectError(
      `services: { api: { image: "example/api:1", ports: ["8080"], ipc: host } }`,
      'compose_ipc_host_rejected'
    )
    expectError(
      `services: { api: { image: "example/api:1", ports: ["8080"], userns_mode: host } }`,
      'compose_userns_host_rejected'
    )
  })

  it('accepts none and sibling namespace sharing only', () => {
    const yaml = `
services:
  api:
    image: example/api:1
    ports: ["8080"]
    network_mode: "service:db"
    pid: "service:db"
  db:
    image: postgres:18
    ports: ["5432"]
    network_mode: none
    pid: none
`
    expect(errorsOf(yaml)).toHaveLength(0)
  })

  it('rejects capabilities beyond the default set and devices', () => {
    expectError(
      `services: { api: { image: "example/api:1", ports: ["8080"], cap_add: ["SYS_ADMIN"] } }`,
      'compose_cap_add_rejected'
    )
    expectError(
      `services: { api: { image: "example/api:1", ports: ["8080"], cap_drop: ["NET_RAW"] } }`,
      'compose_cap_drop_unsupported'
    )
    expectError(
      `services: { api: { image: "example/api:1", ports: ["8080"], devices: ["/dev/fuse"] } }`,
      'compose_devices_rejected'
    )
    expect(
      errorsOf(`services: { api: { image: "example/api:1", ports: ["8080"], cap_add: ["CHOWN"] } }`)
    ).toHaveLength(0)
  })

  it('rejects host bind mounts outside the allowed root', () => {
    const issues = expectError(
      `services: { api: { image: "example/api:1", ports: ["8080"], volumes: ["/etc/passwd:/secret"] } }`,
      'compose_bind_outside_allowed_root'
    )
    expect(JSON.stringify(issues)).not.toContain('/etc/passwd')
  })

  it('rejects unsupported build, env_file and secrets with redacted values', () => {
    const yaml = `
services:
  api:
    build:
      context: ./private-source
      args:
        NPM_TOKEN: super-secret-token
    image: example/api:1
    env_file: ./private.env
    secrets: ["db_password"]
    ports: ["8080"]
`
    const issues = expectError(yaml, 'compose_build_unsupported')
    expect(issues.map((i) => i.code)).toEqual(
      expect.arrayContaining([
        'compose_build_unsupported',
        'compose_env_file_unsupported',
        'compose_secrets_unsupported',
      ])
    )
    const serialized = JSON.stringify(issues)
    expect(serialized).not.toContain('private-source')
    expect(serialized).not.toContain('super-secret-token')
    expect(serialized).not.toContain('private.env')
    expect(serialized).not.toContain('db_password')
  })

  it('rejects deploy features that the strict spec cannot express', () => {
    expectError(
      `services: { api: { image: "example/api:1", ports: ["8080"], deploy: { resources: { limits: { cpus: "1" } } } } }`,
      'compose_deploy_unsupported'
    )
    expectError(
      `services: { api: { image: "example/api:1", ports: ["8080"], volumes_from: ["other"] } }`,
      'compose_key_unsupported'
    )
  })

  it('reports services without ports instead of inventing one', () => {
    expectError(`services: { api: { image: "example/api:1" } }`, 'compose_service_no_ports')
  })

  it('detects unknown keys and dependency cycles', () => {
    expectError(
      `services: { api: { image: "example/api:1", ports: ["8080"], mystery: true } }`,
      'compose_key_unknown'
    )
    expectError(
      `
services:
  a: { image: "example/a:1", ports: ["8080"], depends_on: ["b"] }
  b: { image: "example/b:1", ports: ["8080"], depends_on: ["a"] }
`,
      'compose_depends_on_cycle'
    )
  })
})

describe('compose import projection', () => {
  it('uses a stable keyed revision and detects changed bytes', () => {
    const cipher = createSecretsCipher('compose-revision-test-key-0001')
    const first = composeRevision(cipher, 'services: {}\n')
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(composeRevision(cipher, 'services: {}\n')).toBe(first)
    const target = { project: 'shop', environment: 'production' }
    const bound = composeRevision(cipher, 'services: {}\n', target)
    expect(bound).not.toBe(first)
    expect(
      composeRevision(cipher, 'services: {}\n', { ...target, environment: 'staging' })
    ).not.toBe(bound)
    const changed = composeRevision(cipher, 'services: {}\n# comment\n')
    expect(changed).not.toBe(first)
    expect(composeRevisionMatches(first, first)).toBe(true)
    expect(composeRevisionMatches(first, changed)).toBe(false)
    expect(composeRevisionMatches(first.slice(0, 63), first)).toBe(false)
  })

  it('removes secret values from the public service and create body keeps them', () => {
    const [service] = servicesOf(`
services:
  db:
    image: postgres:18
    ports: ["5432"]
    environment:
      POSTGRES_PASSWORD: super-secret
      POSTGRES_DB: app
`)
    const publicService = publicComposeService(service!)
    expect(publicService.env).toEqual([{ name: 'POSTGRES_DB', value: 'app' }])
    expect(publicService.secrets).toEqual([{ name: 'POSTGRES_PASSWORD' }])
    expect(JSON.stringify(publicService)).not.toContain('super-secret')

    const body = composeServiceCreateInput(service!, { project: 'shop', environment: 'production' })
    expect(body.env).toEqual([{ name: 'POSTGRES_DB', value: 'app' }])
    expect(body.secrets).toEqual([{ name: 'POSTGRES_PASSWORD', value: 'super-secret' }])
    expect(body.instance).toBe('basic')
    expect(body.ports).toEqual([{ name: 'tcp-5432', containerPort: 5432, protocol: 'tcp' }])
  })

  it('orders services by dependencies while keeping authored order otherwise', () => {
    const services = servicesOf(`
services:
  web:
    image: example/web:1
    ports: ["8080"]
    depends_on: ["api"]
  api:
    image: example/api:1
    ports: ["3000"]
    depends_on: ["db"]
  db:
    image: postgres:18
    ports: ["5432"]
  cache:
    image: redis:8
    ports: ["6379"]
`)
    expect(orderServices(services).map((s) => s.name)).toEqual(['db', 'api', 'web', 'cache'])
  })

  it('normalizes project names', () => {
    expect(composeProjectSlug('My Shop')).toBe('my-shop')
    expect(composeProjectSlug('***')).toBeNull()
  })
})
