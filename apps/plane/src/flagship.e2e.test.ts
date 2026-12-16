/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * Flagship app capacity and reference locking e2e: concurrent creates cannot
 * exceed the per-team caps, and version admission/activation and app delete
 * serialize on the same team flagship advisory lock.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'flagship-lock-token'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

const CONFIG = {
  flags: {
    on: {
      type: 'boolean',
      enabled: true,
      variants: { on: true, off: false },
      defaultVariant: 'off',
    },
  },
}

maybe('Flagship app capacity and reference locking', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `fs-${suffix}`
  const team = `fs-team-${suffix}`
  const capTeam = `fs-cap-${suffix}`
  const worker = 'w'
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  const base = `/api/v1/cells/${cell}/teams/${team}/flagship/apps`
  const capBase = `/api/v1/cells/${cell}/teams/${capTeam}/flagship/apps`
  const lockKey = `flagship:${team}`
  const digest = createHash('sha256').update(`flagship-${suffix}`).digest('hex')

  beforeAll(async () => {
    pool = new Pool({ connectionString: url, max: 20 })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('flagship-lock-secrets-key-0001'),
      signing: resolvePlaneSigningKey('flagship-lock-signing-secret-0123456789abcdef'),
    })
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    await pool.query(
      `update plane_cells set capabilities='{"flagship":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'Flagship' })).status).toBe(
      201
    )
    expect(
      (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: worker })).status
    ).toBe(201)
    expect(
      (await call('POST', '/api/v1/teams', { teamId: capTeam, name: 'Flagship cap' })).status
    ).toBe(201)
    expect(
      (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: capTeam, name: worker }))
        .status
    ).toBe(201)
  })

  afterAll(async () => {
    await pool.query('delete from plane_bundle_objects where digest=$1', [digest])
    await pool.end()
  })

  async function call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function withFlagshipLock<T>(fn: () => Promise<T>): Promise<T> {
    const holder = await pool.connect()
    await holder.query('select pg_advisory_lock(hashtextextended($1, 0))', [lockKey])
    try {
      return await fn()
    } finally {
      await holder.query('select pg_advisory_unlock(hashtextextended($1, 0))', [lockKey])
      holder.release()
    }
  }

  async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
    return Promise.race([
      promise.then(
        () => true,
        () => true
      ),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
    ])
  }

  it('serializes concurrent app creates so the 64-app cap is never exceeded', async () => {
    for (let index = 0; index < 63; index++) {
      await pool.query(
        `insert into plane_flagship_apps (team_id, app_id, config, updated_at)
         values ($1,$2,$3,now())`,
        [capTeam, `pre-${index}`, JSON.stringify({ flags: {} })]
      )
    }
    // Hold every insert in a trigger until all ten requests have passed the
    // capacity check. Without the team lock they all read the same 63-row
    // snapshot and then all insert; with it, one insert commits before the
    // next request reads the count.
    const blockKey = `flagship-test-insert-block:${suffix}`
    const holder = await pool.connect()
    await holder.query('select pg_advisory_lock(hashtextextended($1, 0))', [blockKey])
    await pool.query(
      'drop trigger if exists plane_test_block_flagship_insert on plane_flagship_apps'
    )
    await pool.query(
      `create or replace function plane_test_block_flagship_insert() returns trigger
       language plpgsql as $$
       begin
         perform pg_advisory_xact_lock(hashtextextended('${blockKey}', 0));
         return new;
       end $$`
    )
    try {
      await pool.query(
        `create trigger plane_test_block_flagship_insert before insert on plane_flagship_apps
         for each row execute function plane_test_block_flagship_insert()`
      )
      const pending = Array.from({ length: 10 }, (_, index) =>
        call('PUT', `${capBase}/race-${index}`, { config: CONFIG })
      )
      await new Promise((resolve) => setTimeout(resolve, 400))
      await holder.query('select pg_advisory_unlock(hashtextextended($1, 0))', [blockKey])
      const responses = await Promise.all(pending)
      expect(responses.filter((res) => res.status === 201)).toHaveLength(1)
      expect(responses.filter((res) => res.status === 409)).toHaveLength(9)
    } finally {
      await pool.query(
        'drop trigger if exists plane_test_block_flagship_insert on plane_flagship_apps'
      )
      await pool.query('drop function if exists plane_test_block_flagship_insert()')
      holder.release()
    }
    const rows = await pool.query(
      'select count(*)::int as n from plane_flagship_apps where team_id=$1',
      [capTeam]
    )
    expect(rows.rows[0].n).toBe(64)
  })

  it('makes version admission and activation wait for the team flagship lock', async () => {
    await pool.query(
      'insert into plane_bundle_objects (digest, bytes) values ($1,$2) on conflict do nothing',
      [digest, 1]
    )
    expect((await call('PUT', `${base}/checkout`, { config: CONFIG })).status).toBe(201)
    let creating: Promise<any> | undefined
    await withFlagshipLock(async () => {
      creating = call('POST', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions`, {
        versionId: `flagship-${suffix}`,
        bundleSha256: digest,
        bundleBytes: 1,
        bindings: [
          {
            name: 'FLAGS',
            type: 'FLAGSHIP',
            resourceId: 'checkout',
            permissionRead: true,
            permissionWrite: false,
          },
        ],
      })
      // Admission holds the flagship lock before the version row is written.
      expect(await settlesWithin(creating, 250)).toBe(false)
    })
    const created = await creating!
    expect(created.status).toBe(201)

    let removing: Promise<any> | undefined
    await withFlagshipLock(async () => {
      removing = call('DELETE', `${base}/checkout`)
      // The delete check+write holds the same lock.
      expect(await settlesWithin(removing, 250)).toBe(false)
    })
    const deleted = await removing!
    expect(deleted.status).toBe(409)
    expect(deleted.body.error.message).toContain('referenced by a version')
  })

  it('deletes an app that no version references', async () => {
    expect((await call('PUT', `${base}/unused`, { config: CONFIG })).status).toBe(201)
    expect((await call('DELETE', `${base}/unused`)).status).toBe(200)
    expect((await call('DELETE', `${base}/unused`)).status).toBe(404)
  })
})
