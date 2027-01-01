/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * Standalone-app preview settings (issue #527): the schema round-trip, the
 * explicit-cost bounds, target-specific validation and the invariant that
 * preview variables are sealed and never returned.
 */
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { resolvePlaneSigningKey } from './signing.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'app-preview-admin-token-0123456789abcdef'
const PREVIEW_DOMAIN = 'preview.test'
const CIPHER = createSecretsCipher('app-preview-cipher-key-000000001')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

interface Fixture {
  cell: string
  team: string
  projectId: string
  environmentId: string
  container: string
  containerId: string
  bindingId: string
  installationId: string
  repo: string
  scope: string
}

maybe('standalone app preview settings', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let fixture: Fixture
  const json = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      signing: resolvePlaneSigningKey('app-preview-signing-secret-00000001'),
      secrets: CIPHER,
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
      previewDomain: PREVIEW_DOMAIN,
    })
    const suffix = randomBytes(8).toString('hex')
    const cell = `ap${suffix}`
    const team = `ap${suffix}`
    const container = `web-${suffix}`
    const containerId = `ctr_${suffix}`
    const bindingId = `gb${suffix.padEnd(24, '0')}`.slice(0, 26)
    const projectId = `prj_${suffix}`
    const environmentId = `env_${suffix}`
    const installationId = String(7_000_000_000 + randomBytes(2).readUInt16BE(0))
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [cell])
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [
      team,
      'App previews',
    ])
    await pool.query(
      `insert into plane_projects (project_id, team_id, name) values ($1,$2,'applications')`,
      [projectId, team]
    )
    await pool.query(
      `insert into plane_project_environments (environment_id, project_id, name)
       values ($1,$2,'production')`,
      [environmentId, projectId]
    )
    await pool.query(
      `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name)
       values ($1,$2,$3,$4,$5)`,
      [containerId, team, cell, environmentId, container]
    )
    // Production secrets that must never appear in preview settings.
    await pool.query(
      `insert into plane_container_secrets (container_id, key, value)
       values ($1,'PROD_SECRET',$2)`,
      [
        containerId,
        CIPHER.encrypt(
          'prod-secret-value',
          secretContexts.containerSecret(containerId, 'PROD_SECRET')
        ),
      ]
    )
    await pool.query(
      `insert into plane_github_installations
         (installation_id, app_id, account_login, account_type, private_key_secret_ref, webhook_secret_ref)
       values ($1,'123456','openflare-test','Organization',
               'env-file:GITHUB_APP_PRIVATE_KEY_FILE','env-file:GITHUB_WEBHOOK_SECRET_FILE')`,
      [installationId]
    )
    fixture = {
      cell,
      team,
      projectId,
      environmentId,
      container,
      containerId,
      bindingId,
      installationId,
      repo: `app-repo-${suffix}`,
      scope: `/api/v1/cells/${cell}/teams/${team}/containers/${container}/git-deploy`,
    }
    await pool.query(
      `insert into plane_git_repositories
         (binding_id, installation_id, team_id, cell_id, target_type,
          container_id, container_name, repo_owner, repo_name, branch)
       values ($1,$2,$3,$4,'app',$5,$6,'OpenFlare-Test',$7,'main')`,
      [bindingId, installationId, team, cell, containerId, container, `app-repo-${suffix}`]
    )
  })

  afterAll(async () => {
    if (!fixture) {
      await pool.end()
      return
    }
    await pool.query('delete from plane_git_previews where team_id=$1', [fixture.team])
    await pool.query('delete from plane_git_preview_settings where binding_id=$1', [
      fixture.bindingId,
    ])
    await pool.query('delete from plane_git_repositories where binding_id=$1', [fixture.bindingId])
    await pool.query('delete from plane_github_installations where installation_id=$1', [
      fixture.installationId,
    ])
    await pool.query('delete from plane_container_secrets where container_id=$1', [
      fixture.containerId,
    ])
    await pool.query('delete from plane_containers where container_id=$1', [fixture.containerId])
    await pool.query('delete from plane_project_environments where environment_id=$1', [
      fixture.environmentId,
    ])
    await pool.query('delete from plane_projects where project_id=$1', [fixture.projectId])
    await pool.query('delete from plane_teams where team_id=$1', [fixture.team])
    await pool.query('delete from plane_cells where cell_id=$1', [fixture.cell])
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('delete from plane_git_previews where binding_id=$1', [fixture.bindingId])
    await pool.query('delete from plane_git_preview_settings where binding_id=$1', [
      fixture.bindingId,
    ])
  })

  async function api(method: string, path: string, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null } as {
      status: number
      body: any
    }
  }

  const getSettings = () => api('GET', `${fixture.scope}/preview-settings`)
  const putSettings = (body: unknown) => api('PUT', `${fixture.scope}/preview-settings`, body)

  async function storedEnvironment(): Promise<
    Array<{ name: string; secret: boolean; value: string }>
  > {
    const { rows } = await pool.query(
      'select environment from plane_git_preview_settings where binding_id=$1',
      [fixture.bindingId]
    )
    const environment = String(rows[0].environment)
    expect(environment).toMatch(/^enc:v2:/)
    return JSON.parse(
      CIPHER.decrypt(environment, secretContexts.gitPreviewSettingsEnvironment(fixture.bindingId))
    )
  }

  it('reports documented defaults before any settings row exists', async () => {
    const res = await getSettings()
    expect(res.status).toBe(200)
    expect(res.body.data.settings).toEqual({
      enabled: false,
      ttlSeconds: 604800,
      idleStopAfterSeconds: 86400,
      approvalLabel: null,
      accessMode: 'TOKEN',
      instancePreset: 'lite',
      portName: null,
      volumeMode: 'NONE',
      ephemeralVolumeSizeGb: 1,
      environment: [],
      previewDomain: PREVIEW_DOMAIN,
    })
    const { rows } = await pool.query(
      'select count(*)::int as n from plane_git_preview_settings where binding_id=$1',
      [fixture.bindingId]
    )
    expect(rows[0].n).toBe(0)
  })

  it('round-trips every setting and seals preview variables', async () => {
    const res = await putSettings({
      enabled: true,
      ttlSeconds: 86_400,
      idleStopAfterSeconds: null,
      approvalLabel: 'safe-to-preview',
      accessMode: 'PUBLIC',
      instancePreset: 'basic',
      portName: 'http',
      volumeMode: 'EPHEMERAL',
      ephemeralVolumeSizeGb: 2,
      environment: [
        { name: 'API_URL', secret: false, value: 'https://api-preview.test' },
        { name: 'API_TOKEN', secret: true, value: 'preview-secret-value' },
      ],
    })
    expect(res.status).toBe(200)
    expect(res.body.data.tornDown).toBe(0)
    expect(res.body.data.settings).toEqual({
      enabled: true,
      ttlSeconds: 86_400,
      idleStopAfterSeconds: null,
      approvalLabel: 'safe-to-preview',
      accessMode: 'PUBLIC',
      instancePreset: 'basic',
      portName: 'http',
      volumeMode: 'EPHEMERAL',
      ephemeralVolumeSizeGb: 2,
      environment: [
        { name: 'API_TOKEN', secret: true },
        { name: 'API_URL', secret: false, value: 'https://api-preview.test' },
      ],
      previewDomain: PREVIEW_DOMAIN,
    })
    expect(JSON.stringify(res.body)).not.toContain('preview-secret-value')
    expect(JSON.stringify(res.body)).not.toContain('prod-secret-value')

    // The sealed column contains the preview secret but no production value.
    const stored = await pool.query(
      'select environment from plane_git_preview_settings where binding_id=$1',
      [fixture.bindingId]
    )
    const ciphertext = String(stored.rows[0].environment)
    expect(ciphertext).toMatch(/^enc:v2:/)
    expect(ciphertext).not.toContain('preview-secret-value')
    expect(ciphertext).not.toContain('prod-secret-value')

    // The read route returns exactly the same masked shape.
    const read = await getSettings()
    expect(read.status).toBe(200)
    expect(read.body.data.settings).toEqual(res.body.data.settings)
  })

  it('keeps an omitted secret value and updates plain values', async () => {
    await putSettings({
      environment: [{ name: 'API_TOKEN', secret: true, value: 'preview-secret-value' }],
    })
    const update = await putSettings({
      environment: [
        { name: 'API_TOKEN', secret: true },
        { name: 'API_URL', secret: false, value: 'https://api-preview.test' },
      ],
    })
    expect(update.status).toBe(200)
    const stored = await storedEnvironment()
    expect(stored).toEqual([
      { name: 'API_TOKEN', secret: true, value: 'preview-secret-value' },
      { name: 'API_URL', secret: false, value: 'https://api-preview.test' },
    ])
    expect(update.body.data.settings.environment).toEqual([
      { name: 'API_TOKEN', secret: true },
      { name: 'API_URL', secret: false, value: 'https://api-preview.test' },
    ])
  })

  it('rejects Worker-only keys and values outside the cost bounds', async () => {
    for (const body of [
      { allowResourceBindings: true },
      { idleStopAfterSeconds: 899 },
      { idleStopAfterSeconds: 604_801 },
      { ephemeralVolumeSizeGb: 0 },
      { ephemeralVolumeSizeGb: 6 },
      { volumeMode: 'PERSISTENT' },
      { portName: 'HTTP' },
      { portName: 'a'.repeat(16) },
      { ttlSeconds: 3599 },
      { unknownKey: true },
    ]) {
      const res = await putSettings(body)
      expect(res.status, JSON.stringify(body)).toBe(400)
    }
    const tooLarge = await putSettings({ instancePreset: 'large' })
    expect(tooLarge.status).toBe(400)
    expect(tooLarge.body.error.code).toBe('OF_APP_PREVIEW_INSTANCE_TOO_LARGE')
    const { rows } = await pool.query(
      'select count(*)::int as n from plane_git_preview_settings where binding_id=$1',
      [fixture.bindingId]
    )
    expect(rows[0].n).toBe(0)
  })

  it('only resolves the container own app binding', async () => {
    const missing = await api(
      'GET',
      `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/containers/not-bound/git-deploy/preview-settings`
    )
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('OF_GIT_BINDING_NOT_FOUND')
    const otherTeam = await api(
      'GET',
      `/api/v1/cells/${fixture.cell}/teams/some-other-team/containers/${fixture.container}/git-deploy/preview-settings`
    )
    expect(otherTeam.status).toBe(404)
  })

  it('exposes the app preview quota through the team API', async () => {
    const teamId = `aq${randomBytes(4).toString('hex')}`
    try {
      const created = await api('POST', '/api/v1/teams', { teamId, name: 'App quota' })
      expect(created.status).toBe(201)
      expect(created.body.data.team.quotas.appPreviewsMax).toBe(3)

      const patched = await api('PATCH', `/api/v1/teams/${teamId}`, {
        quotas: { appPreviewsMax: 2 },
      })
      expect(patched.status).toBe(200)
      expect(patched.body.data.team.quotas.appPreviewsMax).toBe(2)

      const read = await api('GET', `/api/v1/teams/${teamId}`)
      expect(read.status).toBe(200)
      expect(read.body.data.team.quotas.appPreviewsMax).toBe(2)

      const list = await api('GET', '/api/v1/teams')
      expect(list.status).toBe(200)
      expect(
        list.body.data.teams.find((row: any) => row.teamId === teamId).quotas.appPreviewsMax
      ).toBe(2)
    } finally {
      await pool.query('delete from plane_team_quotas where team_id=$1', [teamId])
      await pool.query('delete from plane_teams where team_id=$1', [teamId])
    }
  })

  it('marks live previews for teardown when previews are disabled', async () => {
    await putSettings({ enabled: true })
    const previewId = `pv${randomBytes(12).toString('hex')}`
    await pool.query(
      `insert into plane_git_previews
         (preview_id, binding_id, base_container_id, base_container_name, team_id, cell_id,
          provider, pr_number, is_fork, head_sha, target_type, preview_container_id,
          preview_container_name, hostname, access_mode, status, expires_at)
       values ($1,$2,$3,$4,$5,$6,'github',12,false,$7,'app',$8,$9,$10,'PUBLIC','ACTIVE',
               now() + interval '1 day')`,
      [
        previewId,
        fixture.bindingId,
        fixture.containerId,
        fixture.container,
        fixture.team,
        fixture.cell,
        'a'.repeat(40),
        `ctr_preview_${previewId.slice(2, 12)}`,
        `pr-12--${fixture.container}`,
        `pr-12--${fixture.container}.${PREVIEW_DOMAIN}`,
      ]
    )
    const res = await putSettings({ enabled: false })
    expect(res.status).toBe(200)
    expect(res.body.data.tornDown).toBe(1)
    const { rows } = await pool.query('select status from plane_git_previews where preview_id=$1', [
      previewId,
    ])
    expect(rows[0].status).toBe('DELETED')
  })
})
