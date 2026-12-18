/* eslint-disable @typescript-eslint/no-explicit-any -- database rows are intentionally dynamic */
/**
 * Boot-time sealed-secret format migration. Uses isolated databases because
 * the migration completion row is deliberately global to one control-plane
 * database. Requires DATABASE_URL; skipped otherwise.
 */
import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createSecretsCipher, secretRowKey, type SecretsCipher } from './secretsCipher.js'
import { migrateSecretsCipherToV2 } from './secretCipherMigration.js'
import { secretContexts } from './secretContexts.js'

const databaseUrl = process.env.DATABASE_URL
const maybe = databaseUrl ? describe : describe.skip
const SECRETS_KEY = 'secret-cipher-migration-test-key-0001'

function connectionFor(database: string) {
  const url = new URL(databaseUrl ?? 'postgresql://skipped/')
  url.pathname = `/${database}`
  return url.toString()
}

function encryptLegacyV1(plaintext: string): string {
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(SECRETS_KEY),
      Buffer.from('openflare-secrets-v1'),
      Buffer.from('aes-256-gcm'),
      32
    )
  )
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return `enc:v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${body.toString('base64')}`
}

async function dropDatabaseWhenQuiet(admin: Pool, database: string) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      await admin.query(`drop database if exists ${database}`)
      return
    } catch {
      // ignore: the migrated plane's pool may still hold a connection for a moment; retry the drop
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
}

maybe('secrets cipher v2 boot migration', () => {
  const admin = new Pool({ connectionString: connectionFor('postgres') })

  afterAll(async () => {
    await admin.end()
  })

  async function withDatabase(run: (pool: Pool, cipher: SecretsCipher) => Promise<void>) {
    const database = `ofsecmig${Math.random().toString(16).slice(2, 12)}`
    await admin.query(`create database ${database}`)
    const pool = new Pool({ connectionString: connectionFor(database) })
    try {
      await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
      await run(pool, createSecretsCipher(SECRETS_KEY))
    } finally {
      await pool.end().catch(() => {})
      await dropDatabaseWhenQuiet(admin, database)
    }
  }

  async function seedWorker(pool: Pool, workerId: string) {
    await pool.query(
      'insert into plane_teams (team_id, name) values ($1,$1) on conflict do nothing',
      ['secmig-team']
    )
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [workerId, 'secmig-team', 'secmig-cell', workerId.split(':').at(-1)]
    )
  }

  it('reseals plaintext and v1 values, binds them to their coordinates, and validates constraints', async () => {
    await withDatabase(async (pool, cipher) => {
      const workerId = 'secmig-team:worker'
      await seedWorker(pool, workerId)
      await pool.query('insert into plane_secrets (worker_id, key, value) values ($1,$2,$3)', [
        workerId,
        'PLAIN_TOKEN',
        'plain-worker-secret',
      ])
      await pool.query(
        `insert into plane_backup_destinations (id, name, endpoint, bucket, access_key, secret_key)
         values ('secmig-backup','secmig-backup','https://s3.example.test','bucket','access',$1)`,
        [encryptLegacyV1('legacy-backup-secret')]
      )
      await pool.query(
        `insert into plane_cell_ops (id, cell_id, kind, payload)
         values ('secmig-op','secmig-cell','BROWSER_RUN',$1::jsonb)`,
        [JSON.stringify({ host: 'browser.example.test', token: 'plain-browser-token' })]
      )

      // Existing installations can contain v1 rows that predate the v2 prefix
      // constraints. Drop the upgrade guard only long enough to seed that
      // state, then restore it NOT VALID exactly as the schema migration does.
      await pool.query(
        'alter table plane_git_connections drop constraint if exists plane_git_connections_access_token_sealed_v2'
      )
      await pool.query(
        'alter table plane_git_connections drop constraint if exists plane_git_connections_webhook_secret_sealed_v2'
      )
      await pool.query(
        `insert into plane_git_connections
           (connection_id, provider, display_name, base_url, access_token, webhook_secret)
         values ('gcsecmig000000000000000001','gitlab','migration','https://git.example.test',$1,$2)`,
        [encryptLegacyV1('legacy-access-token'), encryptLegacyV1('legacy-webhook-secret')]
      )
      await pool.query(
        `alter table plane_git_connections
           add constraint plane_git_connections_access_token_sealed_v2
           check (access_token like 'enc:v2:%') not valid`
      )
      await pool.query(
        `alter table plane_git_connections
           add constraint plane_git_connections_webhook_secret_sealed_v2
           check (webhook_secret like 'enc:v2:%') not valid`
      )

      const report = await migrateSecretsCipherToV2(pool, cipher)
      expect(report).toEqual({ alreadyCompleted: false, resealed: 5, validated: 0 })

      const [workerSecret] = (
        await pool.query('select value from plane_secrets where worker_id=$1 and key=$2', [
          workerId,
          'PLAIN_TOKEN',
        ])
      ).rows as any[]
      expect(workerSecret.value).toMatch(/^enc:v2:/)
      expect(workerSecret.value).not.toContain('plain-worker-secret')
      expect(
        cipher.decrypt(workerSecret.value, secretContexts.workerSecret(workerId, 'PLAIN_TOKEN'))
      ).toBe('plain-worker-secret')
      expect(() =>
        cipher.decrypt(workerSecret.value, secretContexts.workerSecret(workerId, 'OTHER_TOKEN'))
      ).toThrow()

      const [backup] = (
        await pool.query('select secret_key from plane_backup_destinations where id=$1', [
          'secmig-backup',
        ])
      ).rows as any[]
      expect(
        cipher.decrypt(
          backup.secret_key,
          secretContexts.backupDestinationSecretKey('secmig-backup')
        )
      ).toBe('legacy-backup-secret')

      const [op] = (
        await pool.query('select payload from plane_cell_ops where id=$1', ['secmig-op'])
      ).rows as any[]
      expect(op.payload.token).toMatch(/^enc:v2:/)
      expect(JSON.stringify(op.payload)).not.toContain('plain-browser-token')
      expect(cipher.decrypt(op.payload.token, secretContexts.browserRunToken('secmig-op'))).toBe(
        'plain-browser-token'
      )

      const [connection] = (
        await pool.query(
          'select access_token, webhook_secret from plane_git_connections where connection_id=$1',
          ['gcsecmig000000000000000001']
        )
      ).rows as any[]
      const connectionId = 'gcsecmig000000000000000001'
      expect(
        cipher.decrypt(
          connection.access_token,
          secretContexts.gitConnectionAccessToken(connectionId)
        )
      ).toBe('legacy-access-token')
      expect(
        cipher.decrypt(
          connection.webhook_secret,
          secretContexts.gitConnectionWebhookSecret(connectionId)
        )
      ).toBe('legacy-webhook-secret')

      await expect(
        pool.query(
          `insert into plane_git_connections
             (connection_id, provider, display_name, base_url, access_token, webhook_secret)
           values ('gcsecmig000000000000000002','gitlab','plaintext','https://git.example.test','plain','plain')`
        )
      ).rejects.toThrow()

      await expect(migrateSecretsCipherToV2(pool, cipher)).resolves.toEqual({
        alreadyCompleted: true,
        resealed: 0,
        validated: 0,
      })

      await pool.query('insert into plane_secrets (worker_id, key, value) values ($1,$2,$3)', [
        workerId,
        'POST_MIGRATION_PLAIN',
        'must-not-be-trusted',
      ])
      const [late] = (
        await pool.query('select value from plane_secrets where worker_id=$1 and key=$2', [
          workerId,
          'POST_MIGRATION_PLAIN',
        ])
      ).rows as any[]
      expect(() =>
        cipher.decrypt(late.value, secretContexts.workerSecret(workerId, 'POST_MIGRATION_PLAIN'))
      ).toThrow(/unsealed/)
    })
  }, 60_000)

  it('keeps committed progress after an interrupted sweep and validates it on the retry', async () => {
    await withDatabase(async (pool, cipher) => {
      const workerId = 'secmig-team:worker'
      await seedWorker(pool, workerId)
      await pool.query('insert into plane_secrets (worker_id, key, value) values ($1,$2,$3)', [
        workerId,
        'RESUMABLE_TOKEN',
        'resumable-worker-secret',
      ])
      const foreignOpToken = cipher.encrypt(
        'browser-token-for-another-op',
        secretContexts.browserRunToken('secmig-other-op')
      )
      await pool.query(
        `insert into plane_cell_ops (id, cell_id, kind, payload)
         values ('secmig-bad-op','secmig-cell','BROWSER_RUN',$1::jsonb)`,
        [JSON.stringify({ host: 'browser.example.test', token: foreignOpToken })]
      )

      await expect(migrateSecretsCipherToV2(pool, cipher)).rejects.toThrow(/invalid bound secret/)
      expect(
        (await pool.query('select count(*)::int as n from plane_secret_cipher_migrations')).rows[0]
          .n
      ).toBe(0)

      // The worker table is committed before cell ops. The interrupted retry
      // must validate that already-bound value instead of resealing or losing it.
      const [afterInterrupt] = (
        await pool.query('select value from plane_secrets where worker_id=$1 and key=$2', [
          workerId,
          'RESUMABLE_TOKEN',
        ])
      ).rows as any[]
      expect(afterInterrupt.value).toMatch(/^enc:v2:/)
      expect(
        cipher.decrypt(
          afterInterrupt.value,
          secretContexts.workerSecret(workerId, 'RESUMABLE_TOKEN')
        )
      ).toBe('resumable-worker-secret')

      await pool.query('delete from plane_cell_ops where id=$1', ['secmig-bad-op'])
      await expect(migrateSecretsCipherToV2(pool, cipher)).resolves.toEqual({
        alreadyCompleted: false,
        resealed: 0,
        validated: 1,
      })
      const [afterRetry] = (
        await pool.query('select value from plane_secrets where worker_id=$1 and key=$2', [
          workerId,
          'RESUMABLE_TOKEN',
        ])
      ).rows as any[]
      expect(afterRetry.value).toBe(afterInterrupt.value)
      expect(secretRowKey({ key: 'RESUMABLE_TOKEN', worker_id: workerId })).toBe(
        secretRowKey({ worker_id: workerId, key: 'RESUMABLE_TOKEN' })
      )
    })
  }, 60_000)
})
