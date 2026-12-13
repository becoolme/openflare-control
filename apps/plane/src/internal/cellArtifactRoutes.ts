import { Hono, type Context } from 'hono'
import { OfControlError } from 'openflare-control'
import { readBody, withAdvisoryLocks } from '../admin/context.js'
import {
  BROWSER_RUN_ARTIFACT_BYTES_HEADER,
  BROWSER_RUN_ARTIFACT_CONTENT_TYPE_HEADER,
  BROWSER_RUN_ARTIFACT_SHA256_HEADER,
  DEFAULT_BROWSER_RUN_ARTIFACT_MAX_BYTES,
  browserArtifactSha256,
  contentTypeMatchesAction,
} from '../browserRunArtifacts.js'
import {
  D1_TRANSFER_ARTIFACT_ID_SHAPE,
  D1_TRANSFER_BYTES_HEADER,
  D1_TRANSFER_MAX_UPLOAD_ATTEMPTS,
  D1_TRANSFER_SHA256_HEADER,
  DEFAULT_D1_TRANSFER_MAX_BYTES,
  mintD1TransferArtifactId,
} from '../d1TransferArtifacts.js'

import type { AppDeps } from '../routes.js'

type ErrorResponder = (c: Context, error: unknown) => Response
type CellAuthenticator = (c: Context, deps: AppDeps) => Promise<string>

const digestShape64 = /^[0-9a-f]{64}$/

export function registerCellArtifactRoutes(
  app: Hono,
  deps: AppDeps,
  auth: CellAuthenticator,
  respondError: ErrorResponder
): void {
  // Browser Run artifact side channel: the cell uploads decoded output bytes
  // before its op ack may carry a reference. Keeping these bytes out of op
  // JSON preserves the journal/ledger contract without truncating truthful
  // screenshots, PDFs, or rendered HTML.
  app.put('/api/internal/clusters/:clusterId/of/browser-run-artifacts/:opId', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const store = deps.browserRunArtifactStore
      if (!store) {
        throw new OfControlError(501, 'Browser Run artifact store is not configured')
      }
      const opId = c.req.param('opId')
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(opId)) {
        throw new OfControlError(400, 'Invalid browser artifact op id')
      }
      const maxBytes = deps.browserRunArtifactMaxBytes ?? DEFAULT_BROWSER_RUN_ARTIFACT_MAX_BYTES
      const digest = c.req.header(BROWSER_RUN_ARTIFACT_SHA256_HEADER) ?? ''
      const contentType = c.req.header(BROWSER_RUN_ARTIFACT_CONTENT_TYPE_HEADER) ?? ''
      const declaredBytesHeader = c.req.header(BROWSER_RUN_ARTIFACT_BYTES_HEADER) ?? ''
      const declaredBytes = Number(declaredBytesHeader)
      if (
        !/^[0-9a-f]{64}$/.test(digest) ||
        !/^[0-9]+$/.test(declaredBytesHeader) ||
        !Number.isSafeInteger(declaredBytes) ||
        declaredBytes < 0 ||
        declaredBytes > maxBytes ||
        !/^[\x20-\x7e]{1,128}$/.test(contentType)
      ) {
        throw new OfControlError(400, 'Invalid browser artifact metadata')
      }
      const [op] = (
        await deps.pool.query(
          `select id, worker_id, kind, status, payload, expires_at
               from plane_cell_ops where cell_id=$1 and id=$2`,
          [cellId, opId]
        )
      ).rows as {
        id: string
        worker_id: string | null
        kind: string
        status: string
        payload: { action?: unknown }
        expires_at: unknown
      }[]
      if (!op || op.kind !== 'BROWSER_RUN' || !op.worker_id) {
        throw new OfControlError(404, 'Browser Run op not found', 'OF_OP_NOT_FOUND')
      }
      if (op.status !== 'PENDING') {
        throw new OfControlError(409, 'Browser Run op is already terminal')
      }
      if (op.expires_at && new Date(String(op.expires_at)).getTime() <= Date.now()) {
        throw new OfControlError(410, 'Browser Run op has expired')
      }
      if (!contentTypeMatchesAction(String(op.payload?.action ?? ''), contentType)) {
        throw new OfControlError(400, 'Browser artifact content type does not match the op action')
      }

      // Serialize retries of the same op while the bounded bytes are read,
      // written content-addressed, and registered. Concurrent replicas thus
      // cannot interleave a new file with older metadata.
      const uploaded = await withAdvisoryLocks(
        deps,
        [`browser-run-artifact:${opId}`],
        async (client) => {
          const bytes = new Uint8Array(await readBody(c, maxBytes))
          if (bytes.byteLength !== declaredBytes) {
            throw new OfControlError(400, 'Browser artifact byte count mismatch')
          }
          if (browserArtifactSha256(bytes) !== digest) {
            throw new OfControlError(400, 'Browser artifact digest mismatch')
          }
          await store.put(cellId, opId, digest, bytes)
          try {
            await client.query('begin')
            const current = await client.query(
              `select status, expires_at from plane_cell_ops
                   where cell_id=$1 and id=$2 and kind='BROWSER_RUN' for update`,
              [cellId, opId]
            )
            const row = current.rows[0] as { status: string; expires_at: unknown } | undefined
            if (!row || row.status !== 'PENDING') {
              throw new OfControlError(409, 'Browser Run op is already terminal')
            }
            if (row.expires_at && new Date(String(row.expires_at)).getTime() <= Date.now()) {
              throw new OfControlError(410, 'Browser Run op has expired')
            }
            await client.query(
              `insert into plane_browser_run_artifacts
                   (op_id, cell_id, worker_id, sha256, bytes, content_type)
                 values ($1,$2,$3,$4,$5,$6)
                 on conflict (op_id) do update set
                   sha256=excluded.sha256,
                   bytes=excluded.bytes,
                   content_type=excluded.content_type,
                   created_at=now()`,
              [opId, cellId, op.worker_id, digest, bytes.byteLength, contentType]
            )
            await client.query('commit')
            return { bytes: bytes.byteLength }
          } catch (error) {
            await client.query('rollback').catch(() => undefined)
            throw error
          }
        }
      )
      return c.json({ data: { opId, sha256: digest, bytes: uploaded.bytes } })
    } catch (error) {
      return respondError(c, error)
    }
  })

  // D1 transfer EXPORT artifact upload. Same contract shape as the
  // browser-run channel, but bytes STREAM: artifacts are bounded by the 256
  // MiB transfer cap and must never be buffered wholesale in the plane.
  // The digest is verified as the stream lands; a mismatch deletes the
  // object and fails the upload, so the op can never ack torn bytes.
  app.put('/api/internal/clusters/:clusterId/of/d1-transfer-artifacts/:opId', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const store = deps.d1TransferArtifactStore
      if (!store) {
        throw new OfControlError(501, 'D1 transfer artifact store is not configured')
      }
      const opId = c.req.param('opId')
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(opId)) {
        throw new OfControlError(400, 'Invalid transfer artifact op id')
      }
      const maxBytes = deps.d1TransferArtifactMaxBytes ?? DEFAULT_D1_TRANSFER_MAX_BYTES
      const digest = c.req.header(D1_TRANSFER_SHA256_HEADER) ?? ''
      const declaredBytesHeader = c.req.header(D1_TRANSFER_BYTES_HEADER) ?? ''
      const declaredBytes = Number(declaredBytesHeader)
      if (
        !digestShape64.test(digest) ||
        !/^[0-9]+$/.test(declaredBytesHeader) ||
        !Number.isSafeInteger(declaredBytes) ||
        declaredBytes <= 0 ||
        declaredBytes > maxBytes
      ) {
        throw new OfControlError(400, 'Invalid transfer artifact metadata')
      }
      const declaredLength = Number(c.req.header('content-length') ?? '0')
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        throw new OfControlError(413, 'Payload too large')
      }
      const [op] = (
        await deps.pool.query(
          `select o.id, o.kind, o.status, o.expires_at, o.resource_key, d.team_id, d.database_id
               from plane_cell_ops o
               join plane_d1_databases d on d.database_id = o.resource_key and d.cluster_id = o.cell_id
               where o.cell_id=$1 and o.id=$2`,
          [cellId, opId]
        )
      ).rows as {
        id: string
        kind: string
        status: string
        expires_at: unknown
        resource_key: string
        team_id: string
        database_id: string
      }[]
      if (!op || op.kind !== 'EXPORT') {
        throw new OfControlError(404, 'D1 export op not found', 'OF_OP_NOT_FOUND')
      }
      if (op.status !== 'PENDING') {
        throw new OfControlError(409, 'D1 export op is already terminal')
      }
      if (op.expires_at && new Date(String(op.expires_at)).getTime() <= Date.now()) {
        throw new OfControlError(410, 'D1 export op has expired')
      }
      if (!c.req.raw.body) {
        throw new OfControlError(400, 'Transfer artifact body is empty')
      }

      // Serialize retries of the same op: concurrent replicas cannot
      // interleave a new object with older metadata, and the existence check
      // below stays race-free for the lock's duration.
      const uploaded = await withAdvisoryLocks(
        deps,
        [`d1-transfer-artifact:${opId}`],
        async (client) => {
          // Decide before a single byte is stored. Every request used to mint
          // a fresh artifact id and stream a complete copy before looking at
          // the metadata row, so a replay left a duplicate orphan and a
          // conflict leaked the fresh object entirely — unbounded writes at
          // up to 256 MiB each on the plane's shared artifact volume (#1001).
          await client.query('begin')
          try {
            const current = await client.query(
              `select status, expires_at from plane_cell_ops
                 where cell_id=$1 and id=$2 and kind='EXPORT' for update`,
              [cellId, opId]
            )
            const row = current.rows[0] as { status: string; expires_at: unknown } | undefined
            if (!row || row.status !== 'PENDING') {
              throw new OfControlError(409, 'D1 export op is already terminal')
            }
            if (row.expires_at && new Date(String(row.expires_at)).getTime() <= Date.now()) {
              throw new OfControlError(410, 'D1 export op has expired')
            }
            const existing = await client.query(
              `select artifact_id, sha256, bytes from plane_d1_transfer_artifacts where op_id=$1`,
              [opId]
            )
            const prior = existing.rows[0] as
              { artifact_id: string; sha256: string; bytes: number | string } | undefined
            if (prior) {
              if (prior.sha256 !== digest) {
                throw new OfControlError(409, 'D1 export op already has a different artifact')
              }
              await client.query('commit')
              // Idempotent replay: the bytes are already stored, so the body
              // streams nowhere and no duplicate object is written.
              return { artifactId: prior.artifact_id, bytes: Number(prior.bytes), replay: true }
            }
            // Bound genuine attempts on the op row itself. A client that keeps
            // streaming fresh bodies for one export is not retrying; replays
            // above never reach this counter.
            const attempts = await client.query(
              `update plane_cell_ops set upload_attempts = upload_attempts + 1
                 where cell_id=$1 and id=$2 returning upload_attempts`,
              [cellId, opId]
            )
            const attempt = Number(
              (attempts.rows[0] as { upload_attempts: number } | undefined)?.upload_attempts
            )
            if (!Number.isSafeInteger(attempt) || attempt > D1_TRANSFER_MAX_UPLOAD_ATTEMPTS) {
              throw new OfControlError(
                409,
                'D1 export op exceeded the upload attempt budget',
                'OF_OP_UPLOAD_ATTEMPTS_EXCEEDED'
              )
            }
            await client.query('commit')
          } catch (error) {
            await client.query('rollback').catch(() => undefined)
            throw error
          }

          const { Readable } = await import('node:stream')
          const source = Readable.fromWeb(c.req.raw.body as never)
          // Mint the artifact id up front: export rows are keyed by their op,
          // and the id is what every later consumer (signed download URL)
          // addresses.
          const artifactId = mintD1TransferArtifactId()
          let stored: { sha256: string; bytes: number }
          try {
            stored = await store.putStream(cellId, artifactId, source, maxBytes)
          } catch {
            throw new OfControlError(413, 'Transfer artifact stream failed or exceeds the byte cap')
          }
          if (stored.bytes !== declaredBytes) {
            await store.delete(cellId, artifactId)
            throw new OfControlError(400, 'Transfer artifact byte count mismatch')
          }
          if (stored.sha256 !== digest) {
            await store.delete(cellId, artifactId)
            throw new OfControlError(400, 'Transfer artifact digest mismatch')
          }
          // Once `commit` is sent the outcome can be ambiguous (the server may
          // have committed before a connection failure), so the fresh object
          // is only deleted while the transaction is provably uncommitted.
          let commitStarted = false
          try {
            await client.query('begin')
            // Re-check under the lock: a crash between the pre-check and this
            // insert must never overwrite a committed row, and a fresh object
            // written next to an existing row is an orphan.
            const current = await client.query(
              `select status, expires_at from plane_cell_ops
                 where cell_id=$1 and id=$2 and kind='EXPORT' for update`,
              [cellId, opId]
            )
            const row = current.rows[0] as { status: string; expires_at: unknown } | undefined
            if (!row || row.status !== 'PENDING') {
              throw new OfControlError(409, 'D1 export op is already terminal')
            }
            if (row.expires_at && new Date(String(row.expires_at)).getTime() <= Date.now()) {
              throw new OfControlError(410, 'D1 export op has expired')
            }
            const existing = await client.query(
              `select artifact_id, sha256 from plane_d1_transfer_artifacts where op_id=$1`,
              [opId]
            )
            const prior = existing.rows[0] as { artifact_id: string; sha256: string } | undefined
            if (prior) {
              if (prior.sha256 !== digest) {
                throw new OfControlError(409, 'D1 export op already has a different artifact')
              }
              await client.query('commit')
              await store.delete(cellId, artifactId).catch(() => undefined)
              return { artifactId: prior.artifact_id, bytes: stored.bytes, replay: true }
            }
            await client.query(
              `insert into plane_d1_transfer_artifacts
                 (artifact_id, cell_id, team_id, database_id, direction, op_id, sha256, bytes)
               values ($1,$2,$3,$4,'export',$5,$6,$7)`,
              [artifactId, cellId, op.team_id, op.database_id, opId, digest, stored.bytes]
            )
            commitStarted = true
            await client.query('commit')
            return { artifactId, bytes: stored.bytes, replay: false }
          } catch (error) {
            await client.query('rollback').catch(() => undefined)
            if (!commitStarted) {
              // The row was never committed, so this object is unreferenced:
              // deleting it now keeps the volume bounded instead of waiting
              // for the periodic prune scan.
              await store.delete(cellId, artifactId).catch(() => undefined)
            }
            throw error
          }
        }
      )
      return c.json({
        data: { opId, artifactId: uploaded.artifactId, sha256: digest, bytes: uploaded.bytes },
      })
    } catch (error) {
      return respondError(c, error)
    }
  })

  // D1 transfer IMPORT asset download: the cell fetches the user-uploaded
  // script bytes to stream them into of-sql. Cell-scoped — an artifact minted
  // for one cell's database is never readable by another cell, and the row's
  // digest attestation is echoed in headers so the cell verifies before use.
  app.get('/api/internal/clusters/:clusterId/of/d1-transfer-artifacts/:artifactId', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const store = deps.d1TransferArtifactStore
      if (!store) {
        throw new OfControlError(501, 'D1 transfer artifact store is not configured')
      }
      const artifactId = c.req.param('artifactId')
      if (!D1_TRANSFER_ARTIFACT_ID_SHAPE.test(artifactId)) {
        throw new OfControlError(400, 'Invalid transfer artifact id')
      }
      const [artifact] = (
        await deps.pool.query(
          `select sha256, bytes from plane_d1_transfer_artifacts
               where cell_id=$1 and artifact_id=$2 and direction='import'`,
          [cellId, artifactId]
        )
      ).rows as { sha256: string; bytes: number | string }[]
      if (!artifact) {
        throw new OfControlError(404, 'Transfer artifact not found', 'OF_ARTIFACT_NOT_FOUND')
      }
      const stat = await store.stat(cellId, artifactId)
      const stream = store.createReadStream(cellId, artifactId)
      if (!stat || !stream || stat.bytes !== Number(artifact.bytes)) {
        throw new OfControlError(410, 'Transfer artifact bytes are no longer available')
      }
      const { Readable } = await import('node:stream')
      const nodeStream = stream as InstanceType<typeof Readable>
      return new Response(Readable.toWeb(nodeStream) as never, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'cache-control': 'no-store',
          [D1_TRANSFER_SHA256_HEADER]: artifact.sha256,
          [D1_TRANSFER_BYTES_HEADER]: String(artifact.bytes),
        },
      })
    } catch (error) {
      return respondError(c, error)
    }
  })
}
