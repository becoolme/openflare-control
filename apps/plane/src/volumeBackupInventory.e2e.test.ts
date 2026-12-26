/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Backup inventory cap regression: orphan archives are decided against the
 * complete volume relation, and exact lookups remain available for live
 * volumes displaced from the capped inventory page.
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
const ADMIN = 'vbackup-inventory-admin-token-0123456789'
const CELL = 'vbi-cell'
const OTHER_CELL = 'vbi-other'
// The capped inventory is global and ordered by team first. Earlier e2e files
// in the same database leave live volumes behind, so this team must sort
// before any of theirs or those rows take slots the cap arithmetic expects.
const TEAM = '0000-vbiteam'
const SHA = createHash('sha256').update(Buffer.alloc(10, 0x61)).digest('hex')
const FILLER_COUNT = 1998

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('volume backup inventory cap e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const json = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: ADMIN,
      secrets: createSecretsCipher('test-secrets-cipher-key-2483'),
      signing: resolvePlaneSigningKey('vbackup-inventory-signing-0123456789'),
      backupAgeRecipients: ['age1' + 'q'.repeat(58)],
    })
    await pool.query(`insert into plane_teams (team_id, name) values ($1,'vbi')`, [TEAM])
    await pool.query(
      `insert into plane_projects (project_id, team_id, name) values ('vbi-proj',$1,'vbi')`,
      [TEAM]
    )
    await pool.query(
      `insert into plane_project_environments (environment_id, project_id, name)
       values ('vbi-env','vbi-proj','production'), ('vbi-env-cap','vbi-proj','cap')`
    )
    for (const cell of [CELL, OTHER_CELL]) {
      await pool.query(
        `insert into plane_cells (cell_id, cluster_id, capabilities) values ($1,$1,$2)`,
        [cell, { containerVolumeBackup: true }]
      )
    }
  })

  afterAll(async () => {
    await pool?.query(`delete from plane_volume_backups where team_id=$1`, [TEAM])
    await pool?.query(`delete from plane_containers where team_id=$1`, [TEAM])
    await pool?.query(`delete from plane_project_environments where project_id='vbi-proj'`)
    await pool?.query(`delete from plane_projects where project_id='vbi-proj'`)
    await pool?.query(`delete from plane_teams where team_id=$1`, [TEAM])
    await pool?.query(`delete from plane_cells where cell_id in ($1,$2)`, [CELL, OTHER_CELL])
    await pool?.end()
  })

  async function call(method: string, path: string): Promise<any> {
    const res = await app.request(path, { method, headers: json })
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  async function seedVolume(opts: {
    containerId: string
    volumeId: string
    containerName: string
    cell?: string
    environmentId?: string
  }) {
    const cell = opts.cell ?? CELL
    const dep = 'dep_' + opts.containerId
    await pool.query(
      `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name, active_deployment_id)
       values ($1,$2,$3,$4,$5,$6)`,
      [opts.containerId, TEAM, cell, opts.environmentId ?? 'vbi-env', opts.containerName, dep]
    )
    await pool.query(
      `insert into plane_container_deployments (deployment_id, container_id, spec, cause)
       values ($1,$2,$3,'create')`,
      [
        dep,
        opts.containerId,
        {
          image: 'postgres:16@sha256:' + 'd'.repeat(64),
          imageRef: 'postgres:16',
          env: [],
          ports: [],
          instance: { vcpuMicros: 250_000, memoryMib: 1_024, diskMb: 4_000 },
          replicas: 1,
          restartPolicy: 'always',
          volumes: [{ name: 'data', mountPath: '/var/lib/data', readOnly: false }],
        },
      ]
    )
    await pool.query(
      `insert into plane_container_volumes (volume_id, container_id, team_id, cluster_id, name, size_gb)
       values ($1,$2,$3,$4,'data',1)`,
      [opts.volumeId, opts.containerId, TEAM, cell]
    )
  }

  it('keeps live volumes beyond the cap out of orphan archives and looks them up exactly', async () => {
    const fillerSpec = JSON.stringify({
      image: 'postgres:16@sha256:' + 'd'.repeat(64),
      imageRef: 'postgres:16',
      env: [],
      ports: [],
      instance: { vcpuMicros: 250_000, memoryMib: 1_024, diskMb: 4_000 },
      replicas: 1,
      restartPolicy: 'always',
      volumes: [{ name: 'data', mountPath: '/var/lib/data', readOnly: false }],
    })
    // The fillers sort before both base containers. With 1,998 of them, a
    // volume sharing vol_vbipg's full sort key can be placed on either side of
    // the 2,000-row cap.
    await pool.query(
      `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name, active_deployment_id)
       select 'vbicap' || n, $1, $2, 'vbi-env', 'cap-' || lpad(n::text, 6, '0'), 'vbidep' || n
         from generate_series(1, $3) n`,
      [TEAM, CELL, FILLER_COUNT]
    )
    await pool.query(
      `insert into plane_container_deployments (deployment_id, container_id, spec, cause)
       select 'vbidep' || n, 'vbicap' || n, $1::jsonb, 'create'
         from generate_series(1, $2) n`,
      [fillerSpec, FILLER_COUNT]
    )
    await pool.query(
      `insert into plane_container_volumes (volume_id, container_id, team_id, cluster_id, name, size_gb)
       select 'vol_vbic' || lpad(n::text, 6, '0'), 'vbicap' || n, $1, $2, 'data', 1
         from generate_series(1, $3) n`,
      [TEAM, CELL, FILLER_COUNT]
    )
    await seedVolume({
      containerId: 'vbi_ctr_app',
      volumeId: 'vol_vbiapp',
      containerName: 'ctr-app',
    })
    await seedVolume({ containerId: 'vbi_ctr_pg', volumeId: 'vol_vbipg', containerName: 'ctr-pg' })
    await seedVolume({
      containerId: 'vbi_ctr_gone',
      volumeId: 'vol_vbigone',
      containerName: 'ctr-gone',
    })
    await pool.query(
      `insert into plane_volume_backups
         (id, volume_id, team_id, cluster_id, container_id, volume_name, container_name,
          kind, status, destination_id, object_key, sha256, bytes, finished_at)
       values
         ('vbk_vbicappg','vol_vbipg',$1,$2,'vbi_ctr_pg','data','ctr-pg','manual','DONE','dest1','volumes/vbk_vbicappg.tar.zst.age',$3,1,now()),
         ('vbk_vbigone','vol_vbigone',$1,$2,'vbi_ctr_gone','data','ctr-gone','manual','DONE','dest1','volumes/vbk_vbigone.tar.zst.age',$3,1,now())`,
      [TEAM, CELL, SHA]
    )
    // Hard-delete the container row after its backup exists; the cascade
    // removes the volume row while the denormalised archive stays behind.
    await pool.query(`delete from plane_containers where container_id='vbi_ctr_gone'`)
    try {
      // Same sort key as vol_vbipg, but a greater volume id: vol_vbipg is the last
      // row inside the cap and this live tie is the first row outside it.
      await seedVolume({
        containerId: 'vbi_ctr_tie_after',
        volumeId: 'vol_vbizz',
        containerName: 'ctr-pg',
        cell: OTHER_CELL,
        environmentId: 'vbi-env-cap',
      })
      const inside = await call('GET', '/api/v1/backups/volumes')
      expect(inside.status).toBe(200)
      expect(inside.body.data.truncated).toBe(true)
      expect(inside.body.data.volumes.find((v: any) => v.volumeId === 'vol_vbipg')).toMatchObject({
        deleted: false,
        purged: false,
        capability: true,
      })
      expect(inside.body.data.volumes.some((v: any) => v.volumeId === 'vol_vbizz')).toBe(false)
      const insideLookup = await call('GET', '/api/v1/backups/volumes?volumeIds=vol_vbizz')
      expect(insideLookup.status).toBe(200)
      expect(insideLookup.body.data.volumes).toHaveLength(1)
      expect(insideLookup.body.data.volumes[0]).toMatchObject({
        volumeId: 'vol_vbizz',
        deleted: false,
        purged: false,
        sizeGb: 1,
      })

      // Same sort key, but a smaller volume id: the tie now takes the last
      // in-cap slot and vol_vbipg itself falls outside it. It must be absent
      // from the capped inventory rather than reclassified as a dead archive.
      await pool.query(`delete from plane_containers where container_id='vbi_ctr_tie_after'`)
      await seedVolume({
        containerId: 'vbi_ctr_tie_before',
        volumeId: 'vol_vbiaa',
        containerName: 'ctr-pg',
        cell: OTHER_CELL,
        environmentId: 'vbi-env-cap',
      })
      const outside = await call('GET', '/api/v1/backups/volumes')
      expect(outside.status).toBe(200)
      expect(outside.body.data.truncated).toBe(true)
      expect(outside.body.data.volumes.some((v: any) => v.volumeId === 'vol_vbipg')).toBe(false)
      expect(outside.body.data.volumes.find((v: any) => v.volumeId === 'vol_vbiaa')).toMatchObject({
        deleted: false,
        purged: false,
      })

      const lookup = await call(
        'GET',
        '/api/v1/backups/volumes?volumeIds=vol_vbipg,vol_vbigone,vol_vbimissing'
      )
      expect(lookup.status).toBe(200)
      expect(lookup.body.data.truncated).toBe(false)
      const byId = new Map<string, any>(
        lookup.body.data.volumes.map((v: any) => [String(v.volumeId), v] as const)
      )
      expect(byId.get('vol_vbipg')).toMatchObject({
        deleted: false,
        purged: false,
        capability: true,
        sizeGb: 1,
      })
      expect(byId.get('vol_vbipg').lastSuccessAt).toBeTruthy()
      // A genuinely hard-deleted volume remains an orphan archive, including
      // in an exact lookup; a volume that never existed is simply absent.
      expect(byId.get('vol_vbigone')).toMatchObject({
        deleted: true,
        purged: true,
        capability: false,
        sizeGb: 0,
      })
      expect(byId.has('vol_vbimissing')).toBe(false)

      expect((await call('GET', '/api/v1/backups/volumes?volumeIds=vol_vbipg,bad_id')).status).toBe(
        400
      )
      expect((await call('GET', '/api/v1/backups/volumes?volumeIds=')).status).toBe(400)
      expect((await call('GET', '/api/v1/backups/volumes?unknown=1')).status).toBe(400)
      const lookupIdList = Array.from({ length: 201 }, (_, i) => `vol_${i.toString(16)}`)
      expect(
        (
          await call(
            'GET',
            `/api/v1/backups/volumes?volumeIds=${lookupIdList.slice(0, 200).join(',')}`
          )
        ).status
      ).toBe(200)
      expect(
        (await call('GET', `/api/v1/backups/volumes?volumeIds=${lookupIdList.join(',')}`)).status
      ).toBe(400)
    } finally {
      await pool.query(
        `delete from plane_volume_backups where id in ('vbk_vbicappg','vbk_vbigone')`
      )
      await pool.query(`delete from plane_containers where team_id=$1`, [TEAM])
    }
  })
})
