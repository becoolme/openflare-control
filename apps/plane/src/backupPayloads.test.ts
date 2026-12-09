import { describe, expect, it } from 'vitest'
import {
  CONSISTENCY_MODES,
  PAYLOAD_FACTS,
  PAYLOAD_KINDS,
  RESTORE_VALIDATIONS,
  payloadFactsFor,
  payloadKindForVolumeBackup,
  volumeBackupPayload,
} from './backupPayloads.js'

describe('backup payload facts', () => {
  it('describes every payload kind with no extras', () => {
    // The `Record<PayloadKind, PayloadFacts>` annotation is the compile-time
    // exhaustiveness check; this catches a stale runtime map if the union is
    // ever built dynamically.
    expect(Object.keys(PAYLOAD_FACTS).sort()).toEqual([...PAYLOAD_KINDS].sort())
  })

  it('gives every kind a coherent restore contract', () => {
    for (const kind of PAYLOAD_KINDS) {
      const facts = PAYLOAD_FACTS[kind]
      expect(facts.description.length).toBeGreaterThan(10)
      expect(CONSISTENCY_MODES).toContain(facts.consistencyMode)
      expect(RESTORE_VALIDATIONS).toContain(facts.restore.validation)
      expect(['volume-swap', 'logical-import']).toContain(facts.restore.strategy)
      expect(['docker-volume', 'database']).toContain(facts.restore.stage)
      // A staged restore always needs an explicit write phase, and every
      // current payload type requires the workload to come back afterwards.
      expect(facts.restartAfterWrite).toBe(true)
    }
  })

  it('keeps raw volume archives distinct from logical database dumps', () => {
    const volume = PAYLOAD_FACTS['volume-tar']
    // A volume exists while its container is stopped, so archiving it must
    // not require a live process. Logical dumps do.
    expect(volume.needsLiveContainer).toBe(false)
    expect(volume.restore).toEqual({
      strategy: 'volume-swap',
      validation: 'volume-shape',
      stage: 'docker-volume',
    })
    for (const kind of ['postgres-dump', 'mysql-dump', 'redis-rdb', 'mongodb-archive'] as const) {
      expect(PAYLOAD_FACTS[kind].needsLiveContainer).toBe(true)
      expect(PAYLOAD_FACTS[kind].restore.strategy).toBe('logical-import')
    }
  })

  it('maps a cell volume backup to volume-tar facts', () => {
    expect(payloadKindForVolumeBackup()).toBe('volume-tar')
    expect(payloadFactsFor('volume-tar')).toBe(PAYLOAD_FACTS['volume-tar'])
    expect(volumeBackupPayload()).toEqual({
      payloadKind: 'volume-tar',
      payloadFacts: PAYLOAD_FACTS['volume-tar'],
    })
  })
})
