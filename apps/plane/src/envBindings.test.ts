/**
 * Vars/secrets written through the config API are worker-level hot state:
 * every row must become a binding declaration in the next publication, or
 * the console settings page writes values no worker can ever read.
 */
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'e2e-admin-token'

class MemoryBundles {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    this.objects.set(key, body)
    return { key, sha256: 'x' }
  }
  async get() {
    return null
  }
}

maybe('env keys become bindings in desired state', () => {
  const suffix = Math.random().toString(16).slice(2, 10)
  const cell = `eb-cell-${suffix}`
  const team = `eb-team-${suffix}`
  const worker = `eb-worker-${suffix}`
  const base = `/api/v1/cells/${cell}`
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  let pool: Pool
  let app: ReturnType<typeof createApp>

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles() as never,
      adminToken: TOKEN,
      secrets: createSecretsCipher('test-secrets-cipher-key-0001'),
      signing: resolvePlaneSigningKey('e2e-signing-secret-0123456789abcdef'),
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'EB' })).status).toBe(201)
    expect((await call('POST', `${base}/workers`, { teamId: team, name: worker })).status).toBe(201)
    const deploy = await call('POST', `${base}/teams/${team}/workers/${worker}/deploy-source`, {
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: 'export default { fetch() { return new Response("x") } }\n',
        },
      ],
    })
    expect(deploy.status).toBe(201)
  })
  afterAll(async () => {
    await pool.end()
  })

  async function call(method: string, path: string, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  interface EnvBinding {
    type: string
    name: string
    varRef?: string
    secretRef?: string
  }

  async function workerBindings(): Promise<EnvBinding[]> {
    const [row] = (
      await pool.query(
        'select envelope from plane_publications where cell_id=$1 order by revision desc limit 1',
        [cell]
      )
    ).rows as {
      envelope: {
        payload: { tenants: { workers: { workerId: string; bindings: EnvBinding[] }[] }[] }
      }
    }[]
    const tenants = row?.envelope.payload.tenants ?? []
    for (const tenant of tenants) {
      for (const w of tenant.workers) {
        if (w.workerId === `${team}:${worker}`) return w.bindings
      }
    }
    return []
  }

  it('synthesizes VAR and SECRET bindings for every env key', async () => {
    expect(
      (await call('PUT', `${base}/teams/${team}/workers/${worker}/vars/MY_VAR`, { value: 'v1' }))
        .status
    ).toBe(200)
    expect(
      (
        await call('PUT', `${base}/teams/${team}/workers/${worker}/secrets/MY_SECRET`, {
          value: 's1',
        })
      ).status
    ).toBe(200)
    const bindings = await workerBindings()
    const varBinding = bindings.find((b) => b.name === 'MY_VAR')
    const secretBinding = bindings.find((b) => b.name === 'MY_SECRET')
    const inputs = (await call('GET', base + '/render-inputs')).body.data.tenants[team]
    expect(varBinding?.type).toBe('var')
    expect(secretBinding?.type).toBe('secret')
    expect(inputs.vars[varBinding!.varRef!]).toBe('v1')
    expect(inputs.secrets[secretBinding!.secretRef!]).toBe('s1')
  })

  it('drops the binding when the key is deleted', async () => {
    expect(
      (await call('DELETE', `${base}/teams/${team}/workers/${worker}/vars/MY_VAR`)).status
    ).toBe(200)
    const bindings = await workerBindings()
    expect(bindings.some((b) => b.name === 'MY_VAR')).toBe(false)
    expect(bindings.some((b) => b.name === 'MY_SECRET')).toBe(true)
  })

  it('keeps console-written vars across redeploys', async () => {
    // Activation reasserts the version's varValues over plane_vars — a deploy
    // that never heard of the settings-page keys must inherit them, or every
    // redeploy would silently wipe the worker's vars.
    expect(
      (
        await call('PUT', `${base}/teams/${team}/workers/${worker}/vars/PERSIST_ME`, {
          value: 'kept',
        })
      ).status
    ).toBe(200)
    const deploy = await call('POST', `${base}/teams/${team}/workers/${worker}/deploy-source`, {
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: 'export default { fetch() { return new Response("z") } }\n',
        },
      ],
    })
    expect(deploy.status).toBe(201)
    const vars = await call('GET', `${base}/teams/${team}/workers/${worker}/vars`)
    const keys = (vars.body.data.vars as { key: string }[]).map((v) => v.key)
    expect(keys).toContain('PERSIST_ME')
  })

  it('an explicit empty vars object still wipes, as version-scoped vars demand', async () => {
    const deploy = await call('POST', `${base}/teams/${team}/workers/${worker}/deploy-source`, {
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: 'export default { fetch() { return new Response("z") } }\n',
        },
      ],
      vars: {},
    })
    expect(deploy.status).toBe(201)
    const vars = await call('GET', `${base}/teams/${team}/workers/${worker}/vars`)
    const keys = (vars.body.data.vars as { key: string }[]).map((v) => v.key)
    expect(keys).not.toContain('PERSIST_ME')
  })

  it('does not leak keys across workers', async () => {
    const other = `eb-other-${suffix}`
    expect((await call('POST', `${base}/workers`, { teamId: team, name: other })).status).toBe(201)
    const deploy = await call('POST', `${base}/teams/${team}/workers/${other}/deploy-source`, {
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: 'export default { fetch() { return new Response("y") } }\n',
        },
      ],
    })
    expect(deploy.status).toBe(201)
    const [row] = (
      await pool.query(
        'select envelope from plane_publications where cell_id=$1 order by revision desc limit 1',
        [cell]
      )
    ).rows as {
      envelope: {
        payload: { tenants: { workers: { workerId: string; bindings: EnvBinding[] }[] }[] }
      }
    }[]
    const tenants = row?.envelope.payload.tenants ?? []
    for (const tenant of tenants) {
      for (const w of tenant.workers) {
        if (w.workerId === `${team}:${other}`) {
          expect(w.bindings.some((b) => b.name === 'MY_SECRET')).toBe(false)
        }
      }
    }
  })
  it('preserves unambiguous legacy inputs until the scoped publication is applied', async () => {
    const target = 'legacy-env-' + suffix
    const remote = '/api/v1/cells/' + target
    const names = ['first-' + suffix, 'second-' + suffix]
    const modules = [{ name: 'main.js', type: 'esModule', text: 'export default {}' }]
    const expected = new Map<string, string>()
    for (const name of names) {
      const wid = team + ':' + name
      expected.set(wid, name)
      expect((await call('POST', remote + '/workers', { teamId: team, name })).status).toBe(201)
      const path = remote + '/teams/' + team + '/workers/' + name
      expect(
        (await call('PUT', path + '/secrets/LOCAL_KEY', { value: 'fixture-' + name })).status
      ).toBe(200)
      const vars: Record<string, string> = { LABEL: name }
      if (name === names[0]) vars.UNIQUE = 'preserved'
      expect((await call('POST', path + '/deploy-source', { modules, vars })).status).toBe(201)
    }
    const inputs = async () =>
      (await call('GET', remote + '/render-inputs')).body.data.tenants[team]
    const latest = async () =>
      (
        await pool.query(
          'select revision,envelope from plane_publications where cell_id=$1 order by revision desc limit 1',
          [target]
        )
      ).rows[0]!
    const before = await latest()
    const scoped = await inputs()
    for (const w of before.envelope.payload.tenants[0].workers) {
      const local = expected.get(w.workerId)
      expect(local).toBeDefined()
      for (const b of w.bindings as EnvBinding[]) {
        if (b.type === 'var') {
          expect(scoped.vars[b.varRef!]).toBe(b.name === 'UNIQUE' ? 'preserved' : local)
          b.varRef = b.name
        } else if (b.type === 'secret') {
          expect(scoped.secrets[b.secretRef!]).toBe('fixture-' + local)
          b.secretRef = b.name
        }
      }
    }
    // Represent a publication from the previous schema/serializer. The
    // compatibility reader consumes only its persisted ownership coordinates.
    await pool.query(
      "update plane_publications set envelope=$3,scoped_worker_env=false,ack_status='APPLIED' where cell_id=$1 and revision=$2",
      [target, before.revision, before.envelope]
    )
    const bridged = await inputs()
    expect(bridged.vars.UNIQUE).toBe('preserved')
    expect(bridged.vars.LABEL).toBeUndefined()
    expect(bridged.secrets.LOCAL_KEY).toBeUndefined()
    expect((await call('POST', remote + '/publish', { cause: 'CONFIG' })).status).toBe(201)
    expect((await inputs()).vars.UNIQUE).toBe('preserved')
    const next = await latest()
    await pool.query(
      "update plane_publications set ack_status='APPLIED' where cell_id=$1 and revision=$2",
      [target, next.revision]
    )
    const current = await inputs()
    expect(current.vars.UNIQUE).toBeUndefined()
    expect(current.vars).toEqual(scoped.vars)
    expect(current.secrets).toEqual(scoped.secrets)
  })
})
