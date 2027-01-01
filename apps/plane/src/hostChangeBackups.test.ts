import { describe, expect, it } from 'vitest'
import {
  HOST_CHANGE_BACKUP_REASON,
  listLiveStandaloneVolumes,
  takeHostChangeBackups,
} from './hostChangeBackups.js'
import { createSecretsCipher } from './secretsCipher.js'

const SECRETS = createSecretsCipher('host-change-test-secrets-key-0001')

describe('listLiveStandaloneVolumes', () => {
  it('selects live volumes and applies the optional cell filter', async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = []
    const db = {
      async query(sql: string, values: unknown[] = []) {
        calls.push({ sql, values })
        return { rows: [{ volume_id: 'vol_a' }, { volume_id: 'vol_b' }] }
      },
    }
    await expect(listLiveStandaloneVolumes(db, 'cell-a')).resolves.toEqual(['vol_a', 'vol_b'])
    expect(calls[0]!.values).toEqual(['cell-a'])
    expect(calls[0]!.sql).toContain('v.deleted_at is null')
    expect(calls[0]!.sql).toContain('c.deleted_at is null')
    await listLiveStandaloneVolumes(db)
    expect(calls[1]!.values).toEqual([null])
  })
})

describe('takeHostChangeBackups preconditions', () => {
  it('refuses before querying when no age recipient is configured', async () => {
    let queried = false
    const pool = {
      async query() {
        queried = true
        return { rows: [] }
      },
    } as unknown as Parameters<typeof takeHostChangeBackups>[0]['deps']['pool']
    await expect(
      takeHostChangeBackups({
        deps: { pool, secrets: SECRETS, backupAgeRecipients: [] },
        change: 'runtime: runsc -> runc',
      })
    ).rejects.toMatchObject({ errorCode: 'OF_HOST_CHANGE_BACKUP_NO_ENCRYPTION' })
    expect(queried).toBe(false)
  })

  it('keeps the host-change reason stable for audit and the CLI summary', () => {
    expect(HOST_CHANGE_BACKUP_REASON).toBe('host-change')
  })
})
