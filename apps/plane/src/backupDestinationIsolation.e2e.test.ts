/**
 * Regression for issue #2552: a fixture interrupted after inserting a backup
 * destination must not contaminate a restore or migration suite that runs
 * later with a different secrets cipher.
 */
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { checkMigrationVolumeReadiness } from './containerMigrationVolumeReadiness.js'
import { createSecretsCipher, SecretDecryptionError } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'
import { createIsolatedTestSchema, type IsolatedTestSchema } from './testing/isolatedTestSchema.js'
import { resolveTargetDestination } from './volumeBackups.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const RECIPIENT = 'age1' + 'q'.repeat(58)
const INTERRUPTED_SECRETS = createSecretsCipher('interrupted-fixture-secrets-key-0001')
const SUITE_SECRETS = createSecretsCipher('restore-migration-suite-secret-key-01')

maybe('backup destination fixture isolation', () => {
  const suffix = randomBytes(4).toString('hex')
  const leftoverId = `dest1-${suffix}`
  const suiteDestinationId = `backup-destination-${suffix}`
  let sharedPool: Pool | undefined
  let isolated: IsolatedTestSchema | undefined
  let createdSharedTable = false

  afterEach(async () => {
    await isolated?.cleanup()
    isolated = undefined
    if (sharedPool) {
      if (createdSharedTable) {
        await sharedPool
          .query('drop table if exists public.plane_backup_destinations cascade')
          .catch(() => undefined)
      } else {
        await sharedPool
          .query('delete from public.plane_backup_destinations where id=$1', [leftoverId])
          .catch(() => undefined)
      }
      await sharedPool.end().catch(() => undefined)
      sharedPool = undefined
    }
    createdSharedTable = false
  })

  it('ignores a destination from an interrupted fixture when the migration suite uses another cipher', async () => {
    // The restore/migration suite initializes its own isolated schema.
    isolated = await createIsolatedTestSchema(url!, 'restore_migration')

    // Reproduce the old shared schema where a timeout left this row behind.
    // Clone only the destination table instead of reapplying the full schema
    // so the regression stays inside the default test timeout.
    sharedPool = new Pool({ connectionString: url })
    const existingTable = await sharedPool.query<{ present: string | null }>(
      "select to_regclass('public.plane_backup_destinations') as present"
    )
    if (!existingTable.rows[0]?.present) {
      await sharedPool.query(
        `create table public.plane_backup_destinations
           (like ${isolated.schema}.plane_backup_destinations including all)`
      )
      createdSharedTable = true
    }

    // Simulate volumeBackups.beforeEach timing out right after inserting its
    // destination, so its cleanup and afterAll never run.
    const interruptedFixture = async () => {
      await sharedPool!.query(
        `insert into public.plane_backup_destinations
           (id, name, endpoint, bucket, access_key, secret_key, region, prefix)
         values ($1,'interrupted','https://interrupted.example.test','bk','AKID',$2,'auto','ofb')`,
        [
          leftoverId,
          INTERRUPTED_SECRETS.encrypt(
            'interrupted-secret',
            secretContexts.backupDestinationSecretKey(leftoverId)
          ),
        ]
      )
      throw new Error('fixture initialization timed out after destination insert')
    }
    await expect(interruptedFixture()).rejects.toThrow('timed out after destination insert')

    // The isolated suite seeds its own destination with a different cipher.
    await isolated.pool.query(
      `insert into plane_backup_destinations
         (id, name, endpoint, bucket, access_key, secret_key, region, prefix)
       values ($1,'primary','https://restore.example.test','restore-e2e','AKID',$2,'auto','ofb')`,
      [
        suiteDestinationId,
        SUITE_SECRETS.encrypt(
          'suite-secret',
          secretContexts.backupDestinationSecretKey(suiteDestinationId)
        ),
      ]
    )

    // Migration volume readiness resolves the enabled destination without an
    // explicit id, reproducing the restore/migration resolver path.
    const readiness = await checkMigrationVolumeReadiness({
      pool: isolated.pool,
      secrets: SUITE_SECRETS,
      volumes: [{ volumeId: 'vol_isolated', volumeName: 'data' }],
      sourceCapabilities: {
        cron: false,
        assets: false,
        containerVolumeBackup: true,
        containerStoppedVolumeArchive: true,
      },
      targetCapabilities: {
        cron: false,
        assets: false,
        containerVolumeRestore: true,
      },
      backupAgeRecipients: [RECIPIENT],
    })
    expect(readiness).toEqual({ ok: true })

    const resolved = await resolveTargetDestination(isolated.pool, SUITE_SECRETS, null)
    expect(resolved).toMatchObject({ id: suiteDestinationId, name: 'primary' })
    expect(resolved?.dest.secretKey).toBe('suite-secret')

    // The leftover row is still present in the shared schema, and its cipher
    // cannot be opened by the suite, which is the contamination this fix
    // prevents the suite from observing.
    const leftover = await sharedPool.query<{ secret_key: string }>(
      'select secret_key from public.plane_backup_destinations where id=$1',
      [leftoverId]
    )
    expect(leftover.rows).toHaveLength(1)
    expect(() =>
      SUITE_SECRETS.decrypt(
        leftover.rows[0]!.secret_key,
        secretContexts.backupDestinationSecretKey(leftoverId)
      )
    ).toThrow(SecretDecryptionError)
  })
})
