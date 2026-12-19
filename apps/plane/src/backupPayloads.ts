/**
 * Backup payload facts (issue #363).
 *
 * A backup archive is not self-describing enough for a safe restore: the
 * payload kind decides whether the component may be backed up while it is
 * running, whether restoring it requires writing through a live process and
 * restarting it afterwards, and how a staged restore proves the copy is
 * usable before the swap.
 *
 * `PAYLOAD_FACTS` is a `Record` keyed by the `PayloadKind` union on purpose:
 * adding a member to `PAYLOAD_KINDS` without adding its facts is a type
 * error, so a new payload cannot silently inherit the wrong restore rules.
 */

export const PAYLOAD_KINDS = [
  'volume-tar',
  'postgres-dump',
  'mysql-dump',
  'redis-rdb',
  'mongodb-archive',
] as const

export type PayloadKind = (typeof PAYLOAD_KINDS)[number]

/** How the source is quiesced while the archive is produced. */
export const CONSISTENCY_MODES = ['offline', 'crash-consistent', 'transactional'] as const
export type ConsistencyMode = (typeof CONSISTENCY_MODES)[number]

/** How a staged restore proves the payload is usable before the swap. */
export const RESTORE_VALIDATIONS = [
  'volume-shape',
  'postgres-query',
  'mysql-query',
  'redis-ping',
  'mongodb-query',
] as const
export type RestoreValidation = (typeof RESTORE_VALIDATIONS)[number]

export interface PayloadFacts {
  /** Human-readable description used by the API and the console. */
  readonly description: string
  /**
   * The source process must be running to produce or validate this payload
   * (for example, `pg_dump` connects to a live database). A raw volume tar
   * does not: the volume exists whether or not the container runs.
   */
  readonly needsLiveContainer: boolean
  /** The workload must be started again after the restore writes the payload. */
  readonly restartAfterWrite: boolean
  readonly consistencyMode: ConsistencyMode
  readonly restore: {
    /** How the prepared copy replaces the target. */
    readonly strategy: 'volume-swap' | 'logical-import'
    /** The prepare phase's proof that the payload is usable. */
    readonly validation: RestoreValidation
    /** Where prepare stages the copy before apply. */
    readonly stage: 'docker-volume' | 'database'
  }
}

export const PAYLOAD_FACTS: Record<PayloadKind, PayloadFacts> = {
  'volume-tar': {
    description: 'Raw archive of a container volume mount path (tar + zstd + age).',
    // The archive is read from the volume; a stopped container is the
    // operator's consistency choice, not a requirement of the format.
    needsLiveContainer: false,
    restartAfterWrite: true,
    consistencyMode: 'crash-consistent',
    restore: { strategy: 'volume-swap', validation: 'volume-shape', stage: 'docker-volume' },
  },
  'postgres-dump': {
    description: 'Logical PostgreSQL dump produced by pg_dump.',
    needsLiveContainer: true,
    restartAfterWrite: true,
    consistencyMode: 'transactional',
    restore: { strategy: 'logical-import', validation: 'postgres-query', stage: 'database' },
  },
  'mysql-dump': {
    description: 'Logical MySQL/MariaDB dump produced by mysqldump.',
    needsLiveContainer: true,
    restartAfterWrite: true,
    consistencyMode: 'transactional',
    restore: { strategy: 'logical-import', validation: 'mysql-query', stage: 'database' },
  },
  'redis-rdb': {
    description: 'Redis RDB snapshot, loaded when the server starts.',
    // BGSAVE needs a live server even though the resulting file is a
    // point-in-time snapshot.
    needsLiveContainer: true,
    restartAfterWrite: true,
    consistencyMode: 'crash-consistent',
    restore: { strategy: 'logical-import', validation: 'redis-ping', stage: 'database' },
  },
  'mongodb-archive': {
    description: 'MongoDB archive produced by mongodump.',
    needsLiveContainer: true,
    restartAfterWrite: true,
    consistencyMode: 'transactional',
    restore: { strategy: 'logical-import', validation: 'mongodb-query', stage: 'database' },
  },
}

/** Payload kind of a container volume archive. Cell volume backups are always
 * raw volume tars today; the other kinds are reserved for native logical
 * backups and are already described so their restore rules cannot be guessed. */
export function payloadKindForVolumeBackup(): PayloadKind {
  return 'volume-tar'
}

export function payloadFactsFor(kind: PayloadKind): PayloadFacts {
  return PAYLOAD_FACTS[kind]
}

/** Facts attached to a volume backup row in the management API. */
export function volumeBackupPayload() {
  const kind = payloadKindForVolumeBackup()
  return { payloadKind: kind, payloadFacts: PAYLOAD_FACTS[kind] }
}
