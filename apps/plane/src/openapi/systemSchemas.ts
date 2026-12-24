import { named, timestamp } from './schemaSupport.js'
import { z } from 'zod'

export const InstallationIdentity = named(
  'InstallationIdentity',
  z.looseObject({
    installationId: z.string().uuid(),
    createdAt: z.string(),
  }),
  'Stable identity of this control-plane installation. The id is generated once when the ' +
    'database is initialized or upgraded and is immutable across restarts and backup restores.'
)

export const BackupSettings = named(
  'BackupSettings',
  z.looseObject({
    scheduleHours: z.number().int().nullable(),
    retentionCount: z.number().int().nullable(),
    retentionDays: z.number().int().nullable(),
    updatedAt: timestamp,
  }),
  'System (control-plane) backup settings. `null` falls back to the backup-runner env defaults; ' +
    '`scheduleHours: 0` and `retentionDays: 0` turn the schedule / age rule off.'
)
