import { describe, expect, it } from 'vitest'
import { mapBackupJob } from './backups.js'

describe('mapBackupJob', () => {
  it('masks userinfo in recorded upload endpoints and keeps the rest', () => {
    const job = mapBackupJob({
      id: 'b1',
      kind: 'full',
      status: 'done',
      requested_at: new Date('2026-12-01T00:00:00Z'),
      uploads: [
        { destinationId: 'd1', key: 'k1', endpoint: 'https://user:secret@s3.example', bucket: 'b' },
        { destinationId: 'd2', key: 'k2', endpoint: 'https://s3.example' },
        { destinationId: 'd3', error: 'upload failed' },
      ],
    })
    expect(job.uploads).toEqual([
      { destinationId: 'd1', key: 'k1', endpoint: 'https://***@s3.example', bucket: 'b' },
      { destinationId: 'd2', key: 'k2', endpoint: 'https://s3.example' },
      { destinationId: 'd3', error: 'upload failed' },
    ])
    expect(JSON.stringify(job)).not.toContain('secret')
  })
})
