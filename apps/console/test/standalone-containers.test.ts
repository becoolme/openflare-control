import { describe, expect, it } from 'vitest'
import {
  IMAGE_BUILD_SETTINGS_PATH,
  appUploadCommand,
  canonicalStandaloneHostname,
  cidrError,
  composeDiffValue,
  composeImportApiPath,
  deploymentImage,
  normalizeStandaloneContainer,
  normalizeStandaloneRow,
  catalogDraftErrorDetails,
  catalogDraftErrors,
  catalogDraftFor,
  catalogPayload,
  createErrorDetails,
  createErrors,
  createPayload,
  opensToInternet,
  publicEndpoint,
  splitCatalogSettings,
  splitCidrs,
  templateErrorDetails,
  templateErrors,
  templatePayload,
  emptyCreateDraft,
  isInternal,
  mountPathError,
  mountPathErrorDetail,
  presetFor,
  volumeSizeError,
  specDraftFrom,
  specErrors,
  specPayload,
  standaloneApiPath,
  standalonePath,
  type CatalogTemplateDetail,
  type StandaloneContainer,
} from '~/utils/standaloneContainers'
import { readSecretList } from '~/composables/useStandaloneContainer'

describe('image build upload helpers', () => {
  it('targets the selected cell and team in the CLI command', () => {
    expect(appUploadCommand('cell-1', 'team-1')).toBe(
      'of apps deploy --cell cell-1 --team team-1 .'
    )
    expect(appUploadCommand('cell-1', 'team-1', './api')).toBe(
      'of apps deploy --cell cell-1 --team team-1 ./api'
    )
    expect(appUploadCommand('', '')).toBe('of apps deploy .')
  })

  it('reads the plane-wide build settings endpoint', () => {
    expect(IMAGE_BUILD_SETTINGS_PATH).toBe('/api/v1/image-builds/settings')
  })
})

describe('compose import helpers', () => {
  it('builds import and deploy paths under the team', () => {
    expect(composeImportApiPath('cell 1', 'team/1', 'import')).toBe(
      '/api/v1/cells/cell%201/teams/team%2F1/compose/import'
    )
    expect(composeImportApiPath('cell-1', 'team-1', 'deploy')).toBe(
      '/api/v1/cells/cell-1/teams/team-1/compose/deploy'
    )
  })

  it('renders diff values without losing structure', () => {
    expect(composeDiffValue(null)).toBe('—')
    expect(composeDiffValue('nginx:1')).toBe('nginx:1')
    expect(composeDiffValue(3)).toBe('3')
    expect(composeDiffValue([{ name: 'APP_ENV', value: 'prod' }])).toBe(
      '[{"name":"APP_ENV","value":"prod"}]'
    )
  })
})

describe('standalone container validation', () => {
  it('flags an empty draft', () => {
    const errs = createErrors(emptyCreateDraft())
    expect(errs.some((e) => e.startsWith('Name must be'))).toBe(true)
    expect(errs).toContain('Image is required.')
  })

  it('accepts a minimal draft', () => {
    const d = emptyCreateDraft()
    d.name = 'api'
    d.image = 'ghcr.io/acme/api:1'
    expect(createErrors(d)).toEqual([])
  })

  it('exposes validation codes and interpolation params while preserving legacy messages', () => {
    const d = emptyCreateDraft()
    d.name = 'api'
    d.image = 'ghcr.io/acme/api:1'
    d.volumes.push({ name: 'data', mountPath: 'data', sizeGb: 0, readOnly: false })
    const details = createErrorDetails(d)
    expect(createErrors(d)).toEqual(details.map((error) => error.message))
    expect(details.find((error) => error.code === 'volumeMountPath')).toMatchObject({
      params: { name: 'data' },
      cause: { code: 'mountPathAbsolute' },
    })
    expect(details.find((error) => error.code === 'volumeSizeNamed')).toMatchObject({
      params: { name: 'data' },
      cause: { code: 'volumeSize' },
    })
    expect(mountPathErrorDetail('/proc/x')).toMatchObject({
      code: 'mountPathForbiddenRoot',
      params: { root: '/proc' },
    })

    expect(
      templateErrorDetails({
        name: 'db',
        project: '',
        environment: '',
        templateId: 'postgres',
        major: '',
        database: 'app',
        volumeGb: 10,
        persistence: true,
      }).map((error) => error.code)
    ).toEqual(['majorRequired'])

    const detail = {
      id: 'acme-notes',
      name: 'Acme Notes',
      description: '',
      tags: [],
      status: 'compatible-current',
      verification: 'not-run',
      serviceCount: 1,
      multiService: false,
      available: true,
      reasons: [],
      recipe: {
        image: 'example/app:1',
        ports: [],
        volumes: [],
        autoDomain: false,
        domainRequests: [],
        settings: [
          {
            key: 'EXTERNAL_URL',
            kind: 'env',
            sensitive: false,
            required: true,
            inputPlaceholder: true,
            generated: false,
            editable: true,
            defaultValue: null,
          },
        ],
      },
    } as CatalogTemplateDetail
    const catalogDraft = catalogDraftFor(detail)
    expect(catalogDraftErrorDetails(catalogDraft, detail)[0]).toMatchObject({
      code: 'catalogSettingRequired',
      params: { key: 'EXTERNAL_URL' },
    })
    expect(catalogDraftErrors(catalogDraft, detail)).toEqual(['Setting EXTERNAL_URL is required.'])
  })

  it('forces one replica when volumes are attached', () => {
    const d = emptyCreateDraft()
    d.image = 'x'
    d.replicas = 2
    expect(specErrors(d, 1)).toContain('A container with volumes runs exactly one replica.')
    expect(specErrors(d, 0)).toEqual([])
  })

  it('rejects duplicate port names and out-of-range ports', () => {
    const d = emptyCreateDraft()
    d.image = 'x'
    d.ports = [
      { name: 'http', containerPort: 8080 },
      { name: 'http', containerPort: 70000 },
    ]
    const errs = specErrors(d, 0)
    expect(errs).toContain('Port name "http" is used twice.')
    expect(errs).toContain('Port "http" needs a container port between 1 and 65535.')
  })

  it('validates custom domains, env and secrets', () => {
    const d = emptyCreateDraft()
    d.name = 'api'
    d.image = 'x'
    d.domainMode = 'custom'
    d.domains = [{ hostname: 'not a host', portName: 'nope' }]
    d.env = [
      { name: '1BAD', value: 'v', secret: false, asFile: false },
      { name: 'TOKEN', value: '', secret: true, asFile: false },
    ]
    const errs = createErrors(d)
    expect(errs).toContain('"not a host" is not a valid hostname.')
    expect(errs.some((e) => e.includes('must route to an exposed port'))).toBe(true)
    expect(errs.some((e) => e.startsWith('Variable "1BAD"'))).toBe(true)
    expect(errs).toContain('Secret TOKEN has no value.')
  })

  it('checks mount paths', () => {
    expect(mountPathError('/data')).toBeNull()
    expect(mountPathError('data')).toBe('Mount path must be absolute.')
    expect(mountPathError('/')).toBe('Mount path cannot be the root directory.')
    expect(mountPathError('/data/')).toMatch(/normalized/)
    expect(mountPathError('/a/../b')).toMatch(/normalized/)
    expect(mountPathError('/proc/x')).toBe('Mount path cannot be under /proc.')
    // /run is forbidden wholesale: a volume mounted there shadows the secret
    // files the runtime places under /run/secrets.
    expect(mountPathError('/run')).toBe('Mount path cannot be under /run.')
    expect(mountPathError('/run/secrets')).toBe('Mount path cannot be under /run.')
    expect(mountPathError('/run/data')).toBe('Mount path cannot be under /run.')
    // The server charset is ASCII letters/digits and `._-/` only: spaces and
    // non-ASCII must fail here instead of at submission.
    expect(mountPathError('/data/my data')).not.toBeNull()
    expect(mountPathError('/data/café')).not.toBeNull()
    expect(mountPathError('/data/back\\slash')).not.toBeNull()
    // 256 characters is the server bound; 257 fails, 256 passes.
    expect(mountPathError('/' + 'a'.repeat(255))).toBeNull()
    expect(mountPathError('/' + 'a'.repeat(256))).toBe('Mount path must be at most 256 characters.')
  })

  it('validates volume sizes against the server maximum of 100 GB', () => {
    expect(volumeSizeError(1)).toBeNull()
    expect(volumeSizeError(100)).toBeNull()
    expect(volumeSizeError(101)).not.toBeNull()
    expect(volumeSizeError(0)).not.toBeNull()
    expect(volumeSizeError(1.5)).not.toBeNull()

    const d = emptyCreateDraft()
    d.name = 'api'
    d.image = 'x'
    d.volumes = [{ name: 'data', mountPath: '/data', sizeGb: 101, readOnly: false }]
    expect(createErrors(d).some((e) => e.includes('100 GB'))).toBe(true)
    d.volumes[0]!.sizeGb = 100
    expect(createErrors(d)).toEqual([])
  })
})

describe('standalone container payloads', () => {
  it('builds the create body', () => {
    const d = emptyCreateDraft()
    d.name = 'api'
    d.image = ' ghcr.io/acme/api:1 '
    d.command = 'node  server.js'
    d.env = [
      { name: 'MODE', value: 'prod', secret: false, asFile: false },
      { name: 'KEY', value: 's3cret', secret: true, asFile: true },
    ]
    d.volumes = [{ name: 'data', mountPath: '/data', sizeGb: 2, readOnly: false }]
    expect(createPayload(d)).toEqual({
      name: 'api',
      image: 'ghcr.io/acme/api:1',
      command: ['node', 'server.js'],
      ports: [{ name: 'http', containerPort: 8080, protocol: 'http' }],
      instance: { vcpuMicros: 1_000_000, memoryMib: 1024, diskMb: 4000 },
      replicas: 1,
      restartPolicy: 'always',
      stopTimeoutSecs: null,
      readonlyRootfs: true,
      env: [{ name: 'MODE', value: 'prod' }],
      secrets: [{ name: 'KEY', value: 's3cret', asFile: true }],
      autoDomain: true,
      volumes: [{ name: 'data', mountPath: '/data', sizeGb: 2 }],
    })
  })

  it('sends custom domains lowercased and omits autoDomain', () => {
    const d = emptyCreateDraft()
    d.name = 'api'
    d.image = 'x'
    d.project = 'shop'
    d.environment = 'staging'
    d.domainMode = 'custom'
    d.domains = [{ hostname: ' API.Example.com ', portName: 'http' }]
    const body = createPayload(d)
    expect(body).toMatchObject({
      project: 'shop',
      environment: 'staging',
      domains: [{ hostname: 'api.example.com', portName: 'http' }],
    })
    expect(body).not.toHaveProperty('autoDomain')
  })

  it('round-trips an existing container through the settings draft', () => {
    const c = {
      name: 'api',
      teamId: 't',
      image: 'img@sha256:abc',
      ports: [{ name: 'http', containerPort: 3000 }],
      instance: { vcpuMicros: 300_000, memoryMib: 300, diskMb: 1000 },
      replicas: 2,
      restartPolicy: 'onFailure',
      stopTimeoutSecs: 120,
      readonlyRootfs: false,
      healthCheck: {
        kind: 'tcp',
        portName: 'http',
        intervalSecs: 5,
        timeoutSecs: 2,
        retries: 2,
        startPeriodSecs: 0,
      },
    } as unknown as StandaloneContainer
    const draft = specDraftFrom(c)
    expect(draft.instancePreset).toBe('custom')
    const body = specPayload(draft, c.instance)
    expect(body.instance).toEqual(c.instance)
    expect(body.healthCheck).toEqual({
      kind: 'tcp',
      portName: 'http',
      intervalSecs: 5,
      timeoutSecs: 2,
      retries: 2,
      startPeriodSecs: 0,
    })
    expect(body.restartPolicy).toBe('onFailure')
    expect(body.stopTimeoutSecs).toBe(120)
    expect(body.readonlyRootfs).toBe(false)
  })

  it('validates the stop timeout override', () => {
    const d = emptyCreateDraft()
    d.name = 'api'
    d.image = 'x'
    for (const bad of [0, -1, 3601, 1.5]) {
      d.stopTimeoutSecs = bad
      expect(createErrors(d)).toContain(
        'Stop timeout must be between 1 and 3600 seconds, or blank for the cell default.'
      )
    }
    d.stopTimeoutSecs = 60
    expect(createErrors(d)).not.toContain(
      'Stop timeout must be between 1 and 3600 seconds, or blank for the cell default.'
    )
    d.stopTimeoutSecs = null
    expect(createErrors(d)).not.toContain(
      'Stop timeout must be between 1 and 3600 seconds, or blank for the cell default.'
    )
  })

  it('maps instances to presets', () => {
    expect(presetFor({ vcpuMicros: 250_000, memoryMib: 256, diskMb: 2000 })).toBe('xs')
    expect(presetFor({ vcpuMicros: 1, memoryMib: 1, diskMb: 1 })).toBeNull()
    expect(presetFor(null)).toBeNull()
  })
})

describe('standalone container helpers', () => {
  it('labels containers without routes as internal', () => {
    expect(isInternal([])).toBe(true)
    expect(isInternal(null)).toBe(true)
    expect(isInternal(['a.example.com'])).toBe(false)
  })

  it('builds console and API paths', () => {
    expect(standalonePath({ name: 'api', teamId: 't 1' }, '/settings')).toBe(
      '/apps/api/settings?team=t%201'
    )
    expect(standaloneApiPath('c', 't', 'api')).toBe('/api/v1/cells/c/teams/t/containers/api')
    expect(standaloneApiPath('c', 't')).toBe('/api/v1/cells/c/teams/t/containers')
  })

  it('reads both secret list shapes', () => {
    expect(readSecretList({ keys: ['A'] })).toEqual({ keys: ['A'], fileKeys: [] })
    expect(readSecretList({ secrets: [{ key: 'A' }, { key: 'B', asFile: true }] })).toEqual({
      keys: ['A', 'B'],
      fileKeys: ['B'],
    })
  })
})

describe('tcp ports, templates and public TCP helpers', () => {
  it('keeps the port protocol and validates tcp ports', () => {
    const d = emptyCreateDraft()
    d.name = 'db'
    d.image = 'postgres:18'
    d.domainMode = 'none'
    d.ports = [{ name: 'pg', containerPort: 5432, protocol: 'tcp' }]
    expect(createErrors(d)).toEqual([])
    expect(specPayload(d).ports).toEqual([{ name: 'pg', containerPort: 5432, protocol: 'tcp' }])
    d.healthCheck = { ...d.healthCheck, enabled: true, kind: 'http', portName: 'pg' }
    expect(createErrors(d)).toContain('An HTTP health check cannot target a TCP port.')
    d.healthCheck.enabled = false
    d.domainMode = 'custom'
    d.domains = [{ hostname: 'db.example.com', portName: 'pg' }]
    expect(createErrors(d)).toContain('Domain db.example.com must route to an HTTP port.')
    d.domainMode = 'none'
    d.ports = [1, 2, 3, 4, 5].map((i) => ({
      name: `p${i}`,
      containerPort: 5000 + i,
      protocol: 'tcp' as const,
    }))
    expect(createErrors(d)).toContain('At most 4 TCP ports.')
  })

  it('builds template bodies and validates them', () => {
    const pg = {
      name: 'db',
      project: '',
      environment: '',
      templateId: 'postgres',
      major: '18',
      database: 'app',
      volumeGb: 10,
      persistence: true,
    }
    expect(templateErrors(pg)).toEqual([])
    expect(templatePayload(pg)).toEqual({
      name: 'db',
      template: { id: 'postgres', major: '18' },
      templateInput: { database: 'app', volumeGb: 10 },
    })
    expect(templateErrors({ ...pg, database: 'Bad-Name' })[0]).toMatch(/Database name/)
    expect(templateErrors({ ...pg, volumeGb: 101 })).toContain(
      'Volume size must be between 1 and 100 GB.'
    )
    const redis = {
      ...pg,
      templateId: 'redis',
      major: '8',
      database: '',
      persistence: false,
      volumeGb: 0,
    }
    expect(templateErrors(redis)).toEqual([])
    expect(templatePayload(redis).templateInput).toEqual({ persistence: false })

    // MySQL/MariaDB/MongoDB validate a database name like PostgreSQL and
    // send it in the payload; dotted majors pass through verbatim.
    const mysql = { ...pg, templateId: 'mysql', major: '8.4' }
    expect(templateErrors(mysql)).toEqual([])
    expect(templatePayload(mysql).templateInput).toEqual({ database: 'app', volumeGb: 10 })
    expect(templateErrors({ ...mysql, database: 'Bad-Name' })[0]).toMatch(/Database name/)
    expect(templateErrors({ ...pg, templateId: 'mongodb', major: '8' })).toEqual([])
  })

  it('builds catalog drafts and preserves blank/default/generation semantics', () => {
    const detail = {
      id: 'acme-notes',
      name: 'Acme Notes',
      description: 'note taking',
      tags: ['productivity'],
      status: 'compatible-current',
      verification: 'not-run',
      serviceCount: 1,
      multiService: false,
      available: true,
      reasons: [],
      recipe: {
        image: 'docker.io/acme/notes:1.0',
        ports: [{ name: 'p8080', containerPort: 8080, protocol: 'http' }],
        volumes: [{ name: 'notes-data', mountPath: '/data', readOnly: false, sizeGb: 1 }],
        autoDomain: true,
        domainRequests: [{ requestedHost: '<automatic hostname>', portName: 'p8080' }],
        settings: [
          {
            key: 'TIMEZONE',
            kind: 'env',
            sensitive: false,
            required: false,
            inputPlaceholder: false,
            generated: false,
            editable: true,
            defaultValue: 'UTC',
          },
          {
            key: 'NOTES_HOST',
            kind: 'env',
            sensitive: false,
            required: false,
            inputPlaceholder: false,
            generated: true,
            editable: false,
            defaultValue: '<automatic hostname>',
          },
          {
            key: 'NOTES_SECRET_KEY',
            kind: 'secret',
            sensitive: true,
            required: false,
            inputPlaceholder: false,
            generated: true,
            editable: true,
            defaultValue: null,
          },
          {
            key: 'OPTIONAL_KEY',
            kind: 'secret',
            sensitive: true,
            required: false,
            inputPlaceholder: true,
            generated: false,
            editable: true,
            defaultValue: null,
          },
        ],
      },
    } as CatalogTemplateDetail
    const draft = catalogDraftFor(detail)
    expect(draft.settings).toEqual({
      TIMEZONE: 'UTC',
      NOTES_HOST: '',
      NOTES_SECRET_KEY: '',
      OPTIONAL_KEY: '',
    })
    expect(catalogDraftErrors(draft, detail)).toEqual([])
    expect(catalogPayload(draft, detail)).toEqual({
      name: 'acme-notes',
      template: { source: 'catalog', id: 'acme-notes' },
      templateInput: {
        volumes: { 'notes-data': 1 },
        autoDomain: true,
      },
    })

    draft.name = 'notes'
    draft.settings.TIMEZONE = ''
    draft.settings.NOTES_HOST = 'notes.example.com'
    draft.settings.NOTES_SECRET_KEY = 'chosen-secret'
    draft.volumes['notes-data'] = 4
    draft.domainMode = 'custom'
    draft.domains.p8080 = 'notes.example.com'
    draft.instancePreset = 'm'
    const body = catalogPayload(draft, detail)
    expect(body.templateInput.values).toEqual({
      TIMEZONE: '',
      NOTES_SECRET_KEY: 'chosen-secret',
    })
    expect(body.templateInput.volumes).toEqual({ 'notes-data': 4 })
    expect(body.templateInput.autoDomain).toBe(false)
    expect(body.templateInput.domains).toEqual([
      { hostname: 'notes.example.com', portName: 'p8080' },
    ])
    expect(body.instance).toEqual({ vcpuMicros: 1_000_000, memoryMib: 1024, diskMb: 4000 })
  })

  it('prioritizes required and placeholder catalog settings before advanced settings', () => {
    const setting = (key: string, extra: Record<string, unknown> = {}) => ({
      key,
      kind: 'env' as const,
      sensitive: false,
      required: false,
      inputPlaceholder: false,
      generated: false,
      editable: true,
      defaultValue: key,
      ...extra,
    })
    const settings = [
      ...Array.from({ length: 10 }, (_, index) => setting(`SETTING_${index}`)),
      setting('EXTERNAL_URL', { inputPlaceholder: true, defaultValue: null }),
    ]
    const split = splitCatalogSettings(settings)
    expect(split.primary.map((entry) => entry.key)).toEqual([
      'EXTERNAL_URL',
      'SETTING_0',
      'SETTING_1',
      'SETTING_2',
      'SETTING_3',
      'SETTING_4',
      'SETTING_5',
      'SETTING_6',
    ])
    expect(split.advanced.map((entry) => entry.key)).toEqual([
      'SETTING_7',
      'SETTING_8',
      'SETTING_9',
    ])
  })

  it('requires non-generated catalog settings marked required by the public schema', () => {
    const detail = {
      id: 'app',
      name: 'app',
      description: '',
      tags: [],
      status: 'compatible-current',
      verification: 'not-run',
      serviceCount: 1,
      multiService: false,
      available: true,
      reasons: [],
      recipe: {
        image: 'example/app:1',
        ports: [{ name: 'http', containerPort: 8080, protocol: 'http' }],
        volumes: [],
        autoDomain: false,
        domainRequests: [],
        settings: [
          {
            key: 'EXTERNAL_URL',
            kind: 'env',
            sensitive: false,
            required: true,
            inputPlaceholder: true,
            generated: false,
            editable: true,
            defaultValue: null,
          },
        ],
      },
    } as CatalogTemplateDetail
    const draft = catalogDraftFor(detail)
    expect(catalogDraftErrors(draft, detail)).toContain('Setting EXTERNAL_URL is required.')
    draft.settings.EXTERNAL_URL = 'https://service.example.com'
    expect(catalogDraftErrors(draft, detail)).toEqual([])
    expect(catalogPayload(draft, detail).templateInput.values).toEqual({
      EXTERNAL_URL: 'https://service.example.com',
    })
  })

  it('validates catalog custom domains and volume sizes', () => {
    const detail = {
      id: 'acme-notes',
      name: 'Acme Notes',
      description: '',
      tags: [],
      status: 'compatible-current',
      verification: 'not-run',
      serviceCount: 1,
      multiService: false,
      available: true,
      reasons: [],
      recipe: {
        image: 'docker.io/acme/notes:1.0',
        ports: [{ name: 'p8080', containerPort: 8080, protocol: 'http' }],
        volumes: [{ name: 'notes-data', mountPath: '/data', readOnly: false, sizeGb: 1 }],
        autoDomain: true,
        domainRequests: [{ requestedHost: '<automatic hostname>', portName: 'p8080' }],
        settings: [],
      },
    } as CatalogTemplateDetail
    const draft = catalogDraftFor(detail)
    draft.domainMode = 'custom'
    expect(catalogDraftErrors(draft, detail)).toContain(
      'Domain for port p8080 must be a valid hostname.'
    )
    draft.domains.p8080 = 'notes.example.com'
    draft.volumes['notes-data'] = 0
    expect(catalogDraftErrors(draft, detail)).toContain(
      'Volume notes-data size must be between 1 and 100 GB.'
    )
  })

  it('parses allow-lists', () => {
    expect(splitCidrs(' 10.0.0.0/8, 10.0.0.0/8\n::1 ')).toEqual(['10.0.0.0/8', '::1'])
    expect(cidrError('203.0.113.7')).toBeNull()
    expect(cidrError('2001:db8::/32')).toBeNull()
    expect(cidrError('300.1.1.1/32')).toMatch(/not an IP/)
    expect(cidrError('10.0.0.0/33')).toMatch(/prefix length/)
    expect(opensToInternet(['10.0.0.0/8'])).toBe(false)
    expect(opensToInternet(['0.0.0.0/0'])).toBe(true)
    expect(opensToInternet(['::/0'])).toBe(true)
    expect(publicEndpoint({ address: '2001:db8::1', hostPort: 20000 })).toBe('[2001:db8::1]:20000')
    expect(publicEndpoint({ address: null, hostPort: 20000 })).toBeNull()
  })
})

describe('plane detail normalization', () => {
  const planeDetail = {
    name: 'pg',
    teamId: 'acme',
    status: 'ACTIVE',
    activeDeploymentId: 'dep_2',
    template: { id: 'postgres', major: '18' },
    spec: {
      image: 'postgres:18',
      imageDigest: 'postgres@sha256:abc',
      ports: [{ name: 'pg', containerPort: 5432, protocol: 'tcp' }],
      instance: 'standard-1',
      instanceSize: { vcpuMicros: 250_000, memoryMib: 1024, diskMb: 4000 },
      replicas: 1,
      restartPolicy: 'on-failure',
      readonlyRootfs: false,
      volumes: [{ name: 'data', mountPath: '/var/lib/postgresql', sizeGb: 10 }],
    },
    hostnames: [
      {
        hostname: 'db.example.com',
        portName: 'pg',
        status: 'PENDING',
        verification: { name: '_openflare.db.example.com', value: 'tok' },
      },
    ],
    runtime: {
      deploymentId: 'dep_2',
      desiredReplicas: 1,
      readyReplicas: 1,
      error: null,
      observedAt: '2026-12-07T00:00:00Z',
      instances: [{ id: 'pg-0', state: 'running', restarts: 0 }],
    },
  }

  it('flattens the nested plane spec', () => {
    const c = normalizeStandaloneContainer(planeDetail)
    expect(c.image).toBe('postgres:18')
    expect(c.imageDigest).toBe('postgres@sha256:abc')
    expect(c.ports).toHaveLength(1)
    expect(c.instance).toEqual({ vcpuMicros: 250_000, memoryMib: 1024, diskMb: 4000 })
    expect(c.restartPolicy).toBe('on-failure')
    expect(c.readonlyRootfs).toBe(false)
    expect(c.readyReplicas).toBe(1)
    expect(c.volumes).toHaveLength(1)
  })

  it('prefers a routed custom app domain over the platform-managed one', () => {
    expect(
      canonicalStandaloneHostname({
        hostnames: ['api.apps.example.com', 'www.customer.test'],
        domains: [
          { hostname: 'api.apps.example.com', portName: '', status: 'VERIFIED', kind: 'MANAGED' },
          { hostname: 'www.customer.test', portName: '', status: 'VERIFIED', kind: 'CUSTOM' },
        ],
      })
    ).toBe('www.customer.test')
    expect(
      canonicalStandaloneHostname({
        hostnames: ['api.apps.example.com', 'pending.customer.test'],
        domains: [
          { hostname: 'api.apps.example.com', portName: '', status: 'VERIFIED', kind: 'MANAGED' },
          { hostname: 'pending.customer.test', portName: '', status: 'PENDING', kind: 'CUSTOM' },
        ],
      })
    ).toBe('api.apps.example.com')
    expect(canonicalStandaloneHostname({ hostnames: ['only.example.com'] })).toBe(
      'only.example.com'
    )
    expect(canonicalStandaloneHostname(null)).toBeNull()
  })

  it('keeps hostname strings and the domain objects apart', () => {
    const c = normalizeStandaloneContainer(planeDetail)
    expect(c.hostnames).toEqual(['db.example.com'])
    expect(c.domains?.[0]).toMatchObject({ status: 'PENDING', verification: { value: 'tok' } })
  })

  it('passes an already-flat container through and fills defaults', () => {
    const c = normalizeStandaloneContainer({
      name: 'x',
      teamId: 't',
      image: 'a:1',
      hostnames: ['a.example.com'],
    })
    expect(c.image).toBe('a:1')
    expect(c.ports).toEqual([])
    expect(c.replicas).toBe(1)
    expect(c.restartPolicy).toBe('always')
    expect(c.publicPorts).toEqual([])
    expect(c.hostnames).toEqual(['a.example.com'])
    expect(c.runtime).toBeNull()
  })

  it('turns standalone list-row hostnames into strings only', () => {
    expect(
      normalizeStandaloneRow({
        kind: 'standalone',
        hostnames: [{ hostname: 'a.example.com', portName: 'http' }],
      }).hostnames
    ).toEqual(['a.example.com'])
    const worker = { kind: 'worker', hostnames: [{ x: 1 }] }
    expect(normalizeStandaloneRow(worker)).toBe(worker)
  })

  it('prefers the deployment digest for its image', () => {
    expect(
      deploymentImage({
        deploymentId: 'd',
        createdAt: '',
        spec: { image: 'a:1', imageDigest: 'a@sha256:1' },
      })
    ).toBe('a@sha256:1')
    expect(deploymentImage({ deploymentId: 'd', createdAt: '', spec: { image: 'a:1' } })).toBe(
      'a:1'
    )
    expect(deploymentImage({ deploymentId: 'd', createdAt: '' })).toBeNull()
  })
})
