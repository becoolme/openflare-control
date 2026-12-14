import { describe, expect, it, vi } from 'vitest'
import { createSecretsCipher } from './secretsCipher.js'
import { composeRevision, composeRevisionMatches } from './composeRevision.js'
import { OF_MAX_CONTAINER_ENV, OF_MAX_CONTAINER_VOLUMES } from 'openflare-control'
import {
  COMPOSE_ALLOWED_BIND_ROOT,
  bindInsideAllowedRoot,
  composeDuration,
  composeProjectSlug,
  composeServiceCreateInput,
  diffComposeService,
  foldCompose,
  orderServices,
  publicComposeService,
  splitCommand,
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

describe('compose generated entry names', () => {
  const repeatedVolumes = (count: number) =>
    `services:\n  api:\n    image: example/api:1\n    ports: ["8080"]\n    volumes:\n${Array.from(
      { length: count },
      () => '      - data:/data'
    ).join('\n')}\n`

  const foldCountingSetReads = (yaml: string) => {
    const hasSpy = vi.spyOn(Set.prototype, 'has')
    try {
      return { folded: foldCompose(yaml), setReads: hasSpy.mock.calls.length }
    } finally {
      hasSpy.mockRestore()
    }
  }

  it('bounds repeated volume-name collisions in the compose fold', () => {
    const count = 256
    const maxSetReadsPerEntry = 8
    const single = foldCountingSetReads(repeatedVolumes(1))
    const repeated = foldCountingSetReads(repeatedVolumes(count))
    expect(
      repeated.folded.issues.filter((issue) => issue.code === 'compose_volume_duplicate_target')
    ).toHaveLength(count - 1)
    expect(repeated.setReads - single.setReads).toBeLessThan((count - 1) * maxSetReadsPerEntry)
  })

  it('keeps first-free volume names when sibling names occupy suffixes', () => {
    const [service] = servicesOf(`
services:
  api:
    image: example/api:1
    ports: ["8080"]
    volumes:
      - data-2:/one
      - data:/two
      - data:/three
`)
    expect(service!.volumes.map((volume) => volume.name)).toEqual(['data-2', 'data', 'data-3'])
  })
})

describe('compose import resource caps', () => {
  const envService = (entries: readonly string[]) =>
    `services:\n  api:\n    image: example/api:1\n    ports: ["8080"]\n    environment:\n${entries
      .map((entry) => `      - ${entry}`)
      .join('\n')}\n`

  it('rejects environment floods as soon as the cap is crossed', () => {
    // Thousands of unique entries: parsing must stop at the cap instead of
    // scanning the growing output list once per entry. The invalid entry and
    // the second service sit behind the cap-crossing point: the invalid one
    // must never be evaluated, while the other service is still folded.
    const entries = Array.from({ length: 5000 }, (_, index) => `VAR_${index}=v${index}`)
    entries.push('an entry without equals sign')
    const yaml = envService(entries) + `  other:\n    image: example/other:1\n    ports: ["9090"]\n`
    const issues = errorsOf(yaml)
    expect(issues.filter((issue) => issue.code === 'compose_env_too_many')).toHaveLength(1)
    expect(issues.some((issue) => issue.code === 'compose_env_passthrough_unsupported')).toBe(false)
    expect(servicesOf(yaml).some((service) => service.name === 'other')).toBe(true)
  })

  it('accepts exactly the environment cap in order', () => {
    const entries = Array.from(
      { length: OF_MAX_CONTAINER_ENV },
      (_, index) => `VAR_${index}=v${index}`
    )
    const folded = servicesOf(envService(entries))
    const api = folded.find((service) => service.name === 'api')!
    expect(api.env).toHaveLength(OF_MAX_CONTAINER_ENV)
    expect(api.env[0]).toEqual({ name: 'VAR_0', value: 'v0' })
    expect(api.env.at(-1)).toEqual({
      name: `VAR_${OF_MAX_CONTAINER_ENV - 1}`,
      value: `v${OF_MAX_CONTAINER_ENV - 1}`,
    })
    expect(errorsOf(envService(entries))).toHaveLength(0)
  })

  it('keeps last-wins ordering for duplicate environment names', () => {
    const yaml = envService(['FIRST=one', 'SECOND=two', 'FIRST=three'])
    const api = servicesOf(yaml).find((service) => service.name === 'api')!
    expect(api.env).toEqual([
      { name: 'SECOND', value: 'two' },
      { name: 'FIRST', value: 'three' },
    ])
    expect(warningsOf(yaml).some((issue) => issue.code === 'compose_env_duplicate')).toBe(true)
  })

  it('duplicated names do not count towards the environment cap', () => {
    // cap + 1 entries but only cap unique names: no overflow, matching the
    // previous final-count semantics exactly.
    const entries = Array.from({ length: OF_MAX_CONTAINER_ENV - 1 }, (_, index) => `V${index}=x`)
    entries.push('REPEATED=one', 'REPEATED=two')
    expect(entries).toHaveLength(OF_MAX_CONTAINER_ENV + 1)
    const issues = errorsOf(envService(entries))
    expect(issues.some((issue) => issue.code === 'compose_env_too_many')).toBe(false)
    const api = servicesOf(envService(entries)).find((service) => service.name === 'api')!
    expect(api.env).toHaveLength(OF_MAX_CONTAINER_ENV)
    expect(api.env.at(-1)).toEqual({ name: 'REPEATED', value: 'two' })
  })

  it('rejects volume floods as soon as the cap is crossed', () => {
    // Far more volume entries than the cap: parsing stops at the cap, so the
    // duplicate-target probe behind the cap-crossing point is never evaluated.
    const entries = Array.from({ length: 200 }, (_, index) => `      - vol${index}:/data${index}`)
    entries.push('      - probe:/data0')
    const yaml = `services:\n  api:\n    image: example/api:1\n    ports: ["8080"]\n    volumes:\n${entries.join(
      '\n'
    )}\n`
    const issues = errorsOf(yaml)
    expect(issues.filter((issue) => issue.code === 'compose_volumes_too_many')).toHaveLength(1)
    expect(issues.some((issue) => issue.code === 'compose_volume_duplicate_target')).toBe(false)
  })

  it('still detects duplicate volume targets within the cap', () => {
    const yaml = `services:\n  api:\n    image: example/api:1\n    ports: ["8080"]\n    volumes:\n      - one:/data\n      - two:/data\n`
    expect(errorsOf(yaml).some((issue) => issue.code === 'compose_volume_duplicate_target')).toBe(
      true
    )
  })

  it('accepts exactly the volume cap', () => {
    const entries = Array.from(
      { length: OF_MAX_CONTAINER_VOLUMES },
      (_, index) => `      - vol${index}:/data${index}`
    )
    const yaml = `services:\n  api:\n    image: example/api:1\n    ports: ["8080"]\n    volumes:\n${entries.join(
      '\n'
    )}\n`
    expect(errorsOf(yaml).some((issue) => issue.code === 'compose_volumes_too_many')).toBe(false)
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

  it('projects optional command, healthcheck, instance and read-only fields when present', () => {
    const [service] = servicesOf(`
services:
  api:
    image: example/api:1
    entrypoint: ["node"]
    command: ["server.js"]
    ports: ["8080"]
    volumes: ["data:/data:ro"]
    healthcheck:
      test: "true"
      interval: 2s
      timeout: 1s
      retries: 2
      start_period: 3s
    read_only: true
`)
    const publicService = publicComposeService(service!)
    expect(publicService.command).toEqual(['node'])
    expect(publicService.args).toEqual(['server.js'])
    expect(publicService.healthcheck).toMatchObject({ intervalSecs: 2, timeoutSecs: 1 })

    const body = composeServiceCreateInput(service!, {
      project: 'shop',
      environment: 'production',
      instance: 'standard-1',
    })
    expect(body).toMatchObject({
      instance: 'standard-1',
      command: ['node'],
      args: ['server.js'],
      readonlyRootfs: true,
      volumes: [{ name: 'data', mountPath: '/data', sizeGb: 1, readOnly: true }],
      healthCheck: {
        kind: 'tcp',
        portName: 'tcp-8080',
        intervalSecs: 2,
        timeoutSecs: 1,
        retries: 2,
        startPeriodSecs: 3,
      },
    })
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

describe('compose import parser edge cases', () => {
  it('splits shell-form commands with quotes, escapes and empty arguments', () => {
    expect(splitCommand('run "two words" \'single quoted\'')).toEqual([
      'run',
      'two words',
      'single quoted',
    ])
    expect(splitCommand('a\\ b "c\\"d" \'e\\f\' ""')).toEqual(['a b', 'c"d', 'e\\f', ''])
    expect(splitCommand('trailing\\')).toEqual(['trailing\\'])
    expect(splitCommand(' \t ')).toEqual([])
  })

  it('parses compose durations only when the whole input is valid', () => {
    expect(composeDuration(1500)).toBe(1.5)
    expect(composeDuration(0)).toBe(0)
    expect(composeDuration('1h30m')).toBe(5400)
    expect(composeDuration('2m500ms')).toBe(120.5)
    for (const value of [-1, Number.NaN, true, '', '   ', '1x', '1s2', 's1', '1s junk']) {
      expect(composeDuration(value), String(value)).toBeNull()
    }
  })

  it('accepts numeric and boolean scalar environment values and rejects structured ones', () => {
    const yaml = `
services:
  api:
    image: example/api:1
    ports: ["8080"]
    environment:
      PORT: 8080
      DEBUG: true
      OBJECT_VALUE:
        nested: nope
`
    const [service] = servicesOf(yaml)
    expect(service!.env).toEqual([
      { name: 'PORT', value: '8080' },
      { name: 'DEBUG', value: 'true' },
    ])
    expect(errorsOf(yaml).map((issue) => issue.code)).toContain('compose_env_entry_invalid')
  })

  it('reports invalid environment forms without reading the host environment', () => {
    const cases: Array<[string, string]> = [
      [
        `services: { api: { image: "example/api:1", ports: ["8080"], environment: 42 } }`,
        'compose_env_invalid',
      ],
      [
        `services: { api: { image: "example/api:1", ports: ["8080"], environment: [{ nested: true }] } }`,
        'compose_env_entry_invalid',
      ],
      [
        `services: { api: { image: "example/api:1", ports: ["8080"], environment: ["HOST_VALUE"] } }`,
        'compose_env_passthrough_unsupported',
      ],
      [
        `services: { api: { image: "example/api:1", ports: ["8080"], environment: ["1BAD=value"] } }`,
        'compose_env_name_invalid',
      ],
      [
        `services: { api: { image: "example/api:1", ports: ["8080"], environment: { VALID: { nested: true } } } }`,
        'compose_env_entry_invalid',
      ],
    ]
    for (const [yaml, code] of cases) {
      expect(
        errorsOf(yaml).map((issue) => issue.code),
        code
      ).toContain(code)
    }

    const tooLarge = `services:\n  api:\n    image: example/api:1\n    ports: ["8080"]\n    environment:\n      - SECRET=${'x'.repeat(33_000)}\n`
    expect(errorsOf(tooLarge).map((issue) => issue.code)).toContain('compose_env_value_too_large')
  })

  it('validates short and long port forms entry by entry', () => {
    const cases: Array<[string, string]> = [
      [`ports: {}`, 'compose_ports_invalid'],
      [`ports: ["8080/udp"]`, 'compose_udp_port_rejected'],
      [`ports: ["8000-8001"]`, 'compose_port_invalid'],
      [`ports: ["1:2:3:4"]`, 'compose_port_invalid'],
      [`ports: ["8080:bad"]`, 'compose_port_invalid'],
      [`ports: ["127.0.0.1:bad:8080"]`, 'compose_port_invalid'],
      [`ports: [true]`, 'compose_port_invalid'],
      [`ports: [{ target: "bad" }]`, 'compose_port_invalid'],
      [`ports: [{ target: 8080, protocol: udp }]`, 'compose_udp_port_rejected'],
      [`ports: [{ target: 8080, protocol: sctp }]`, 'compose_port_protocol_invalid'],
      [`ports: [{ target: 8080, published: "bad" }]`, 'compose_port_invalid'],
      [`ports: [{ target: 8080, mode: wrong }]`, 'compose_port_mode_invalid'],
      [`ports: [{ target: 8080, app_protocol: http }]`, 'compose_port_app_protocol_unsupported'],
      [`ports: [{ target: 8080, extra: true }]`, 'compose_key_unknown'],
    ]
    for (const [ports, code] of cases) {
      const yaml = `services:\n  api:\n    image: example/api:1\n    ${ports}\n`
      expect(
        errorsOf(yaml).map((issue) => issue.code),
        code
      ).toContain(code)
    }

    const warnings = warningsOf(`
services:
  api:
    image: example/api:1
    ports:
      - target: 8080
        name: web
        host_ip: 192.0.2.1
        published: 18080
        mode: host
`)
    expect(warnings.map((issue) => issue.code)).toEqual(
      expect.arrayContaining([
        'compose_port_name_ignored',
        'compose_port_host_ip_ignored',
        'compose_port_mode_host',
        'compose_port_published_ignored',
      ])
    )
  })

  it('validates expose entries and treats them as internal TCP ports', () => {
    const cases: Array<[string, string]> = [
      [`expose: {}`, 'compose_expose_invalid'],
      [`expose: [true]`, 'compose_expose_invalid'],
      [`expose: ["8080/udp"]`, 'compose_udp_port_rejected'],
      [`expose: ["bad"]`, 'compose_expose_invalid'],
      [`expose: ["8000-8001"]`, 'compose_expose_invalid'],
    ]
    for (const [expose, code] of cases) {
      const yaml = `services:\n  api:\n    image: example/api:1\n    ${expose}\n`
      expect(
        errorsOf(yaml).map((issue) => issue.code),
        code
      ).toContain(code)
    }
    const [service] = servicesOf(`
services:
  api:
    image: example/api:1
    expose: [8080, "9090/tcp"]
`)
    expect(service!.ports.map((port) => port.target)).toEqual([8080, 9090])
  })

  it('validates volume forms and keeps unique generated volume names', () => {
    const cases: Array<[string, string]> = [
      [`volumes: {}`, 'compose_volumes_invalid'],
      [`volumes: [42]`, 'compose_volume_invalid'],
      [`volumes: [""]`, 'compose_volume_target_missing'],
      [`volumes: ["data:relative"]`, 'compose_volume_target_invalid'],
      [`volumes: [{ type: tmpfs, target: /tmp }]`, 'compose_volume_type_unsupported'],
      [`volumes: [{ type: bind, target: /tmp }]`, 'compose_bind_source_missing'],
      [`volumes: ["data:/data:nonsense"]`, 'compose_volume_mode_invalid'],
    ]
    for (const [volumes, code] of cases) {
      const yaml = `services:\n  api:\n    image: example/api:1\n    ports: ["8080"]\n    ${volumes}\n`
      expect(
        errorsOf(yaml).map((issue) => issue.code),
        code
      ).toContain(code)
    }

    const folded = foldCompose(`
services:
  api:
    image: example/api:1
    ports: ["8080"]
    volumes:
      - team-data:/one
      - team_data:/two
      - /anonymous
      - cache:/cached:ro
`)
    const [service] = folded.services
    expect(service!.volumes.map((volume) => volume.name)).toEqual([
      'team-data',
      'team-data-2',
      'data',
      'cache',
    ])
    expect(service!.volumes[2]).toMatchObject({ source: 'anonymous', target: '/anonymous' })
    expect(service!.volumes[3]).toMatchObject({ readOnly: true })
    expect(folded.issues.some((issue) => issue.code === 'compose_volume_size_default')).toBe(true)
  })

  it('warns for long-form volume options the platform cannot represent', () => {
    const warnings = warningsOf(`
services:
  api:
    image: example/api:1
    ports: ["8080"]
    volumes:
      - type: bind
        source: ${COMPOSE_ALLOWED_BIND_ROOT}/uploads
        target: /uploads
        read_only: true
        consistency: cached
        volume:
          nocopy: true
        bind:
          propagation: rshared
          selinux: z
`)
    expect(warnings.map((issue) => issue.code)).toEqual(
      expect.arrayContaining([
        'compose_volume_consistency_ignored',
        'compose_volume_nocopy_ignored',
        'compose_bind_propagation_ignored',
        'compose_bind_selinux_ignored',
      ])
    )
  })

  it('validates dependency forms and cross-service namespace references', () => {
    const cases: Array<[string, string]> = [
      [`depends_on: 42`, 'compose_depends_on_invalid'],
      [`depends_on: [{}]`, 'compose_depends_on_invalid'],
      [`depends_on: { db: true }`, 'compose_depends_on_invalid'],
      [`depends_on: { db: { condition: wrong } }`, 'compose_depends_on_condition'],
      [`depends_on: [missing]`, 'compose_depends_on_missing'],
      [`network_mode: "service:missing"`, 'compose_network_mode_missing'],
      [`pid: "service:missing"`, 'compose_pid_missing'],
    ]
    for (const [field, code] of cases) {
      const yaml = `services:\n  api:\n    image: example/api:1\n    ports: ["8080"]\n    ${field}\n`
      expect(
        errorsOf(yaml).map((issue) => issue.code),
        code
      ).toContain(code)
    }

    const warnings = warningsOf(`
services:
  api:
    image: example/api:1
    ports: ["8080"]
    depends_on:
      db:
        condition: service_completed_successfully
        required: false
        restart: true
  db:
    image: example/db:1
    ports: ["5432"]
`)
    expect(warnings.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(['compose_depends_on_restart_ignored', 'compose_depends_on_optional'])
    )
  })

  it('validates healthchecks and normalizes their command forms', () => {
    const cases: Array<[string, string]> = [
      [`healthcheck: true`, 'compose_healthcheck_invalid'],
      [`healthcheck: { test: 42 }`, 'compose_healthcheck_test_invalid'],
      [`healthcheck: { test: [{}] }`, 'compose_healthcheck_test_invalid'],
      [`healthcheck: { test: [] }`, 'compose_healthcheck_test_invalid'],
      [`healthcheck: { test: "true", interval: nope }`, 'compose_healthcheck_duration_invalid'],
      [`healthcheck: { test: "true", retries: 11 }`, 'compose_healthcheck_retries_invalid'],
    ]
    for (const [field, code] of cases) {
      const yaml = `services:\n  api:\n    image: example/api:1\n    ports: ["8080"]\n    ${field}\n`
      expect(
        errorsOf(yaml).map((issue) => issue.code),
        code
      ).toContain(code)
    }

    const folded = foldCompose(`
services:
  api:
    image: example/api:1
    ports: ["8080"]
    healthcheck:
      test: curl -f http://localhost/
      start_interval: 1s
  disabled:
    image: example/disabled:1
    ports: ["8081"]
    healthcheck:
      test: ["CMD", "true"]
      disable: true
  none:
    image: example/none:1
    ports: ["8082"]
    healthcheck:
      test: ["NONE"]
`)
    expect(folded.services.find((service) => service.name === 'api')!.healthcheck?.test).toEqual([
      'CMD-SHELL',
      'curl -f http://localhost/',
    ])
    expect(
      folded.services.find((service) => service.name === 'disabled')!.healthcheck
    ).toBeUndefined()
    expect(folded.services.find((service) => service.name === 'none')!.healthcheck).toBeUndefined()
    expect(folded.issues.map((issue) => issue.code)).toContain(
      'compose_healthcheck_start_interval_ignored'
    )
  })

  it('validates restart and replica policy edge cases', () => {
    for (const restart of ['no', 'none']) {
      const warnings = warningsOf(
        `services: { api: { image: "example/api:1", ports: ["8080"], restart: "${restart}" } }`
      )
      expect(warnings.map((issue) => issue.code)).toContain('compose_restart_no_approximated')
    }
    const invalid = errorsOf(
      `services: { api: { image: "example/api:1", ports: ["8080"], restart: sometimes } }`
    )
    expect(invalid.map((issue) => issue.code)).toContain('compose_restart_invalid')

    const deployWarnings = warningsOf(`
services:
  api:
    image: example/api:1
    ports: ["8080"]
    deploy:
      restart_policy:
        condition: on-failure
        max_attempts: 3
`)
    expect(deployWarnings.map((issue) => issue.code)).toContain('compose_restart_retries_ignored')

    const deployCases: Array<[string, string]> = [
      ['deploy: nope', 'compose_deploy_invalid'],
      ['deploy: { unknown_key: true }', 'compose_key_unknown'],
      ['deploy: { replicas: 0 }', 'compose_replicas_invalid'],
      ['scale: 1.5', 'compose_replicas_invalid'],
    ]
    for (const [field, code] of deployCases) {
      const yaml = `services:\n  api:\n    image: example/api:1\n    ports: ["8080"]\n    ${field}\n`
      expect(errorsOf(yaml).map((issue) => issue.code)).toContain(code)
    }
    expect(
      errorsOf(`
services:
  api:
    image: example/api:1
    ports: ["8080"]
    scale: 2
    volumes: ["data:/data"]
`).map((issue) => issue.code)
    ).toContain('compose_replicas_with_volumes')
  })

  it('validates security and namespace fields without silently dropping them', () => {
    const cases: Array<[string, string, 'error' | 'warning']> = [
      ['read_only: yes', 'compose_read_only_invalid', 'error'],
      ['privileged: yes', 'compose_privileged_invalid', 'error'],
      ['cap_add: CHOWN', 'compose_cap_add_invalid', 'error'],
      ['cap_add: [42]', 'compose_cap_add_invalid', 'error'],
      ['ipc: "service:db"', 'compose_ipc_approximated', 'warning'],
      ['ipc: private', 'compose_ipc_ignored', 'warning'],
      ['ipc: strange', 'compose_ipc_unsupported', 'error'],
      ['userns_mode: strange', 'compose_userns_unsupported', 'error'],
      ['userns_mode: none', 'compose_userns_none', 'warning'],
      ['configs: [{ source: app }]', 'compose_configs_unsupported', 'error'],
      ['hostname: internal', 'compose_key_ignored', 'warning'],
      ['user: root', 'compose_key_unsupported', 'error'],
    ]
    for (const [field, code, severity] of cases) {
      const folded = foldCompose(
        `services:\n  api:\n    image: example/api:1\n    ports: ["8080"]\n    ${field}\n  db:\n    image: example/db:1\n    ports: ["5432"]\n`
      )
      const issues = folded.issues.filter((issue) => issue.service === 'api')
      expect(
        issues.some((issue) => issue.code === code && issue.severity === severity),
        `${code} ${severity}: ${JSON.stringify(issues)}`
      ).toBe(true)
    }

    for (const field of ['devices: []', 'secrets: []', 'configs: []']) {
      const yaml = `services:\n  api:\n    image: example/api:1\n    ports: ["8080"]\n    ${field}\n`
      expect(errorsOf(yaml), field).toHaveLength(0)
    }
  })

  it('validates top-level compose structure and volume definitions', () => {
    expect(errorsOf('services: [').map((issue) => issue.code)).toContain('compose_yaml_invalid')
    expect(errorsOf('just a scalar').map((issue) => issue.code)).toContain(
      'compose_document_invalid'
    )
    expect(errorsOf('services: {}').map((issue) => issue.code)).toContain(
      'compose_services_missing'
    )

    const folded = foldCompose(`
name: "***"
version:
  nested: true
include: other.yml
mystery: true
services:
  api:
    image: example/api:1
    ports: ["8080"]
volumes:
  data:
    labels: { owner: team }
    external: true
    driver: local
    driver_opts: { type: none }
    name: outside
    unknown: true
  broken: true
networks: {}
secrets: {}
configs: {}
`)
    expect(folded.name).toBeNull()
    expect(folded.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining([
        'compose_name_invalid',
        'compose_version_ignored',
        'compose_include_unsupported',
        'compose_top_level_unknown',
        'compose_volume_labels_ignored',
        'compose_volume_external',
        'compose_volume_driver_ignored',
        'compose_volume_name_ignored',
        'compose_key_unknown',
        'compose_volume_definition_invalid',
        'compose_networks_ignored',
        'compose_secrets_defined',
        'compose_configs_defined',
      ])
    )
    expect(
      errorsOf('volumes: []\nservices: { api: { image: "example/api:1", ports: ["8080"] } }').map(
        (issue) => issue.code
      )
    ).toContain('compose_volumes_invalid')
  })

  it('rejects duplicate normalized service names', () => {
    expect(
      errorsOf(`
services:
  my service:
    image: example/api:1
    ports: ["8080"]
  my_service:
    image: example/api:2
    ports: ["8081"]
`).map((issue) => issue.code)
    ).toContain('compose_service_name_duplicate')
    expect(
      errorsOf('services: { "!!!": { image: "example/api:1", ports: ["8080"] } }').map(
        (issue) => issue.code
      )
    ).toContain('compose_service_name_invalid')
    expect(errorsOf('services: { api: "not a mapping" }').map((issue) => issue.code)).toContain(
      'compose_service_invalid'
    )
  })

  it('keeps bind root checks lexical and blocks traversal escapes', () => {
    expect(bindInsideAllowedRoot(COMPOSE_ALLOWED_BIND_ROOT)).toBe(true)
    expect(bindInsideAllowedRoot(`${COMPOSE_ALLOWED_BIND_ROOT}/uploads/../data`)).toBe(true)
    expect(bindInsideAllowedRoot(`${COMPOSE_ALLOWED_BIND_ROOT}/../outside`)).toBe(false)
    expect(bindInsideAllowedRoot('relative/path')).toBe(false)
    expect(bindInsideAllowedRoot('/../srv/openflare/compose')).toBe(false)
  })

  it('diffs a folded service against the deployed shape field by field', () => {
    const [service] = servicesOf(`
services:
  api:
    image: example/api:1
    command: node server.js
    environment:
      API_TOKEN: secret
      MODE: production
    ports: ["8080"]
    volumes: ["data:/data"]
    healthcheck:
      test: "true"
    scale: 1
    restart: on-failure
    read_only: true
`)
    expect(diffComposeService(service!, { spec: null, secretKeys: [] })).toEqual([
      { field: 'service', from: null, to: 'create' },
    ])

    const matching = {
      spec: {
        image: 'example/api:1',
        command: undefined,
        args: ['node', 'server.js'],
        env: [{ name: 'MODE', value: 'production' }],
        ports: [{ name: 'tcp-8080', containerPort: 8080, protocol: 'tcp' }],
        volumes: [{ name: 'data', mountPath: '/data', readOnly: false, sizeGb: 1 }],
        replicas: 1,
        restartPolicy: 'onFailure',
        readonlyRootfs: true,
        healthCheck: {
          kind: 'tcp',
          portName: 'tcp-8080',
          intervalSecs: 10,
          timeoutSecs: 5,
          retries: 3,
          startPeriodSecs: 10,
        },
      },
      secretKeys: ['API_TOKEN'],
    }
    expect(diffComposeService(service!, matching)).toEqual([])

    const changed = diffComposeService(service!, {
      spec: {
        ...matching.spec,
        imageRef: 'example/api@sha256:old',
        args: ['node', 'worker.js'],
        env: [],
        ports: [],
        volumes: [],
        replicas: 2,
        restartPolicy: 'always',
        readonlyRootfs: false,
        healthCheck: undefined,
      },
      secretKeys: [],
    })
    expect(changed.map((change) => change.field)).toEqual(
      expect.arrayContaining([
        'image',
        'args',
        'env',
        'secrets',
        'ports',
        'volumes',
        'healthCheck',
        'replicas',
        'restartPolicy',
        'readonlyRootfs',
      ])
    )
  })
})
