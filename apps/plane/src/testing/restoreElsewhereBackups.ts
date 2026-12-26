/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in restore-elsewhere e2e helpers */
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { expect } from 'vitest'

export class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

export const sha256 = (value: Uint8Array | string) =>
  createHash('sha256').update(value).digest('hex')

export const encodeArchive = (files: ReadonlyMap<string, string> | Record<string, string>) => {
  const object = files instanceof Map ? Object.fromEntries(files) : files
  return Buffer.from(
    JSON.stringify({ format: 'openflare-e2e-volume-archive-v1', files: object }),
    'utf8'
  )
}

export function decodeArchive(bytes: Buffer): Map<string, string> {
  const parsed = JSON.parse(bytes.toString('utf8')) as {
    format?: string
    files?: Record<string, string>
  }
  if (parsed.format !== 'openflare-e2e-volume-archive-v1' || !parsed.files)
    throw new Error('archive format is not the fake volume archive')
  return new Map(Object.entries(parsed.files))
}

export interface CaptureEvidenceInput {
  startedAtMs: number
  finishedAtMs: number
  consistency: 'offline' | 'crash-consistent'
}

export interface RestoreBackupKitDeps {
  pool: Pool
  call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>
  source: string
  target: string
  team: string
  suffix: string
  exactBackupIds: Set<string>
}

export class RestoreBackupKit {
  private sequence = 0

  constructor(private readonly deps: RestoreBackupKitDeps) {}

  async pendingBackupOp(volumeId: string, backupId: string) {
    const deadline = Date.now() + 5_000
    for (;;) {
      const { rows } = await this.deps.pool.query(
        `select id, seq, payload from plane_cell_ops
          where cell_id=$1 and resource_key=$2 and kind='CONTAINER_VOLUME_BACKUP'
            and payload->>'backupId'=$3
          order by seq desc limit 1`,
        [this.deps.source, volumeId, backupId]
      )
      if (rows[0]) return rows[0] as any
      if (Date.now() > deadline) throw new Error('backup cell op was not minted')
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }

  async finishRealBackup(
    op: any,
    archive: Buffer,
    opts: {
      capture?: CaptureEvidenceInput
      uploadDelayMs?: number
      afterCapture?: () => void | Promise<void>
      afterStart?: (op: any) => Promise<void>
      stoppedContainer?: boolean
      captureInAck?: boolean
    } = {}
  ) {
    const { call, source } = this.deps
    const bytes = archive.byteLength
    const sha = sha256(archive)
    // The archive is already fixed here; a resumed workload may write before
    // the controller even opens the upload.
    if (opts.afterCapture) await opts.afterCapture()
    const start = await call(
      'POST',
      `/api/internal/clusters/${source}/of/volume-backups/${op.id}/start`,
      {
        bytes,
        sha256: sha,
        parts: 1,
        ...(opts.capture ? { capture: opts.capture } : {}),
      }
    )
    expect(start.status, JSON.stringify(start.body)).toBe(200)
    if (opts.afterStart) await opts.afterStart(op)
    if (opts.uploadDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, opts.uploadDelayMs))
    }
    const part = await call(
      'POST',
      `/api/internal/clusters/${source}/of/volume-backups/${op.id}/parts/1`,
      {}
    )
    expect(part.status, JSON.stringify(part.body)).toBe(200)
    expect(part.body.data.method).toBe('PUT')
    const uploaded = await fetch(part.body.data.url, {
      method: 'PUT',
      body: new Uint8Array(archive),
    })
    expect(uploaded.status).toBe(200)
    const etag = uploaded.headers.get('etag')
    expect(etag).toBeTruthy()
    const complete = await call(
      'POST',
      `/api/internal/clusters/${source}/of/volume-backups/${op.id}/complete`,
      { parts: [{ n: 1, etag }], bytes, sha256: sha }
    )
    expect(complete.status, JSON.stringify(complete.body)).toBe(200)
    const done = await call('POST', `/api/internal/clusters/${source}/of/cell-ops/ack`, {
      acks: [
        {
          seq: Number(op.seq),
          status: 'DONE',
          result: {
            bytes,
            sha256: sha,
            stoppedContainer: opts.stoppedContainer ?? false,
            durationMs: 5,
            ...(opts.captureInAck && opts.capture ? { capture: opts.capture } : {}),
          },
        },
      ],
    })
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(done.body.data).toEqual({ acked: 1, malformed: 0 })
  }

  async createRealBackup(
    fixture: any,
    volume: any,
    files: Record<string, string>,
    opts: Parameters<RestoreBackupKit['finishRealBackup']>[2] & {
      beforeRun?: () => void
    } = {}
  ) {
    const { call } = this.deps
    opts.beforeRun?.()
    const started = await call('POST', `/api/v1/backups/volumes/${volume.volume_id}/run`, {
      stopContainer: opts.stoppedContainer ?? false,
    })
    expect(started.status, JSON.stringify(started.body)).toBe(202)
    const backupId = started.body.data.backup.id as string
    await this.finishRealBackup(
      await this.pendingBackupOp(volume.volume_id, backupId),
      encodeArchive(files),
      opts
    )
    const history = await call('GET', `/api/v1/backups/volumes/${volume.volume_id}/history`)
    expect(history.status).toBe(200)
    const backup = history.body.data.backups.find((row: any) => row.id === backupId)
    expect(backup).toMatchObject({ id: backupId, status: 'DONE' })
    this.deps.exactBackupIds.add(backupId)
    return {
      id: backupId,
      finishedAt: backup.finishedAt as string,
      recoveryPoint: backup.recoveryPoint as string,
      sha256: backup.sha256 as string,
      volumeId: volume.volume_id as string,
      recoveryPointBasis: backup.recoveryPointBasis as string,
      recoveryPointUncertain: backup.recoveryPointUncertain as boolean,
    }
  }

  async insertCompletedBackup(
    fixture: any,
    volume: any,
    finishedAt: string,
    opts: {
      createdAt?: string
      startedAt?: string
      stoppedContainer?: boolean | null
      capture?: CaptureEvidenceInput
      captureReported?: boolean
    } = {}
  ) {
    const { pool, source, team, suffix } = this.deps
    this.sequence += 1
    const id = `vbk_${suffix}${this.sequence.toString(36)}`
    const digest = sha256(`${fixture.containerId}:${volume.volume_id}:${id}`)
    await pool.query(
      `insert into plane_volume_backups
         (id, volume_id, team_id, cluster_id, container_id, volume_name, container_name,
          kind, status, destination_id, object_key, upload_completed_at, bytes, sha256,
          stopped_container, finished_at, created_at, started_at,
          capture_started_at, capture_finished_at, capture_consistency, capture_reported)
       values ($1,$2,$3,$4,$5,$6,$7,'scheduled','DONE','backup-destination',
               $8,$9,$10,$11,$12,$13,coalesce($14::timestamptz, now()),$15,
               $16,$17,$18,$19)`,
      [
        id,
        volume.volume_id,
        team,
        source,
        fixture.containerId,
        volume.name,
        fixture.name,
        `volume-backups/${volume.volume_id}/${id}.tar.zst.age`,
        finishedAt,
        4096 + this.sequence,
        digest,
        opts.stoppedContainer ?? false,
        finishedAt,
        opts.createdAt ?? null,
        opts.startedAt ?? null,
        opts.capture ? new Date(opts.capture.startedAtMs) : null,
        opts.capture ? new Date(opts.capture.finishedAtMs) : null,
        opts.capture?.consistency ?? null,
        opts.captureReported === true,
      ]
    )
    return {
      id,
      finishedAt,
      sha256: digest,
      volumeId: volume.volume_id as string,
    }
  }

  confirmedRestore(
    fixture: any,
    recoveryPoint: string,
    backups: { id: string; volumeId: string; sha256: string }[],
    extra: Record<string, unknown> = {}
  ) {
    return {
      targetCellId: this.deps.target,
      deploymentId: fixture.deploymentId,
      confirmDataLossSince: recoveryPoint,
      backups: backups.map((backup) => ({
        volumeId: backup.volumeId,
        backupId: backup.id,
        sha256: backup.sha256,
      })),
      ...extra,
    }
  }
}
