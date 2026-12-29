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
  D1_TRANSFER_SHA256_HEADER,
  DEFAULT_D1_TRANSFER_MAX_BYTES,
  D1TransferArtifactTooLargeError,
  D1TransferQuota,
  mintD1TransferArtifactId,
} from '../d1TransferArtifacts.js'

import type { AppDeps } from '../routes.js'
import { DO_EXPORT_MAX_BYTES, DO_EXPORT_OP_KIND } from '../doExport.js'

type ErrorResponder = (c: Context, error: unknown) => Response
type CellAuthenticator = (c: Context, deps: AppDeps) => Promise<string>

const digestShape64 = /^[0-9a-f]{64}$/

export function registerCellArtifactRoutes(
  app: Hono,
  deps: AppDeps,
  auth: CellAuthenticator,
  respondError: ErrorResponder
): void {
  // Export ingest shares one quota ledger with the operator-facing import
  // upload routers. createApp injects that ledger; the fallback keeps direct
  // router construction usable in tests.
  const transferQuota =
    deps.d1TransferQuota ??
    new D1TransferQuota(deps.d1TransferTeamQuotaBytes, deps.d1TransferTeamMaxArtifacts)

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
      const digest = c.req.header(D1_TRANSFER_SHA256_HEADER) ?? ''
      const declaredBytesHeader = c.req.header(D1_TRANSFER_BYTES_HEADER) ?? ''
      const declaredBytes = Number(declaredBytesHeader)
      if (
        !digestShape64.test(digest) ||
        !/^[0-9]+$/.test(declaredBytesHeader) ||
        !Number.isSafeInteger(declaredBytes) ||
        declaredBytes <= 0
      ) {
        throw new OfControlError(400, 'Invalid transfer artifact metadata')
      }
      // D1 EXPORT ops are bound to a live database row; Durable Object
      // exports are bound to the op's own team (the class may be dropped
      // later, which the download path re-checks). Both share the artifact
      // store and the per-team transfer quota.
      const [op] = (
        await deps.pool.query(
          `select o.id, o.kind, o.status, o.expires_at, o.resource_key,
                  coalesce(d.team_id, o.team_id) as team_id
               from plane_cell_ops o
               left join plane_d1_databases d
                 on o.kind='EXPORT' and d.database_id = o.resource_key and d.cluster_id = o.cell_id
               where o.cell_id=$1 and o.id=$2
                 and ((o.kind='EXPORT' and d.database_id is not null)
                   or (o.kind=$3 and o.team_id is not null))`,
          [cellId, opId, DO_EXPORT_OP_KIND]
        )
      ).rows as {
        id: string
        kind: string
        status: string
        expires_at: unknown
        resource_key: string
        team_id: string
      }[]
      if (!op) {
        throw new OfControlError(404, 'Export op not found', 'OF_OP_NOT_FOUND')
      }
      const maxBytes =
        op.kind === DO_EXPORT_OP_KIND
          ? DO_EXPORT_MAX_BYTES
          : (deps.d1TransferArtifactMaxBytes ?? DEFAULT_D1_TRANSFER_MAX_BYTES)
      if (declaredBytes > maxBytes) {
        throw new OfControlError(400, 'Invalid transfer artifact metadata')
      }
      const declaredLength = Number(c.req.header('content-length') ?? '0')
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        throw new OfControlError(413, 'Payload too large')
      }
      if (op.status !== 'PENDING') {
        throw new OfControlError(409, 'Export op is already terminal')
      }
      if (op.expires_at && new Date(String(op.expires_at)).getTime() <= Date.now()) {
        throw new OfControlError(410, 'Export op has expired')
      }
      if (!c.req.raw.body) {
        throw new OfControlError(400, 'Transfer artifact body is empty')
      }

      // Serialize retries of the same op while bytes stream in: concurrent
      // replicas cannot interleave a new object with older metadata.
      const uploaded = await withAdvisoryLocks(
        deps,
        [`d1-transfer-artifact:${opId}`],
        async (client) => {
          // Decide replay or conflict BEFORE a single byte lands. Objects are
          // keyed by a random per-attempt artifact id, so bytes from an
          // earlier attempt can never serve a later one — the committed row
          // is the only durable fact, and a replay needs no new object at
          // all. Checking only after the store write (the previous order)
          // let a cell mint unreferenced 256 MiB objects per request.
          const existing = await client.query(
            `select artifact_id, sha256, bytes from plane_d1_transfer_artifacts where op_id=$1`,
            [opId]
          )
          const prior = existing.rows[0] as
            { artifact_id: string; sha256: string; bytes: number } | undefined
          if (prior) {
            if (prior.sha256 !== digest) {
              throw new OfControlError(409, 'Export op already has a different artifact')
            }
            // Consume and discard the replayed bytes before answering: a
            // response sent with the body unread races the client's write
            // against the socket teardown, and a well-behaved retry must not
            // see its idempotent success mangled into a connection error.
            // Nothing is stored or hashed — the byte cap is the only
            // accounting that still matters.
            const { Readable } = await import('node:stream')
            const replayed = Readable.fromWeb(c.req.raw.body as never)
            let drained = 0
            for await (const chunk of replayed) {
              drained += (chunk as Uint8Array).byteLength
              if (drained > maxBytes) {
                throw new OfControlError(
                  413,
                  'Transfer artifact stream failed or exceeds the byte cap'
                )
              }
            }
            return { artifactId: prior.artifact_id, bytes: Number(prior.bytes), replay: true }
          }

          // Reserve before the first byte reaches the store. The attested
          // byte count is also the stream cap below, so the reservation
          // honestly covers both the durable object and the transient file
          // written before digest verification finishes.
          const releaseQuota = await transferQuota.reserve(
            client,
            String(op.team_id),
            declaredBytes
          )
          if (!releaseQuota) {
            throw new OfControlError(
              429,
              'D1 transfer artifact team quota exceeded',
              'OF_D1_TRANSFER_QUOTA'
            )
          }
          try {
            const { Readable } = await import('node:stream')
            const source = Readable.fromWeb(c.req.raw.body as never)
            // Mint the artifact id up front: export rows are keyed by their op,
            // and the id is what every later consumer (signed download URL)
            // addresses.
            const artifactId = mintD1TransferArtifactId()
            let stored: { sha256: string; bytes: number }
            try {
              stored = await store.putStream(cellId, artifactId, source, declaredBytes)
            } catch (error) {
              // Only the byte cap is a client error. A disk-full or backend
              // outage must stay a retryable server error: reporting it as 413
              // would tell the cell to stop retrying a transient failure.
              if (error instanceof D1TransferArtifactTooLargeError)
                throw new OfControlError(
                  413,
                  'Transfer artifact stream failed or exceeds the byte cap'
                )
              console.error(
                `[openflare-plane] D1 transfer artifact upload failed for cell ${cellId} op ${opId}:`,
                error instanceof Error ? error.message : String(error)
              )
              throw new OfControlError(
                503,
                'Transfer artifact storage is unavailable; retry shortly',
                'OF_D1_TRANSFER_STORAGE_UNAVAILABLE'
              )
            }
            // The object exists from here on, and because its id is random per
            // attempt no retry can ever reuse it: every failure exit deletes
            // it. Orphans should come from process crashes only — the prune
            // scan's job — never from a request the plane finished handling.
            try {
              if (stored.bytes !== declaredBytes) {
                throw new OfControlError(400, 'Transfer artifact byte count mismatch')
              }
              if (stored.sha256 !== digest) {
                throw new OfControlError(400, 'Transfer artifact digest mismatch')
              }
              await client.query('begin')
              const current = await client.query(
                `select status, expires_at from plane_cell_ops
                   where cell_id=$1 and id=$2 and kind=$3 for update`,
                [cellId, opId, op.kind]
              )
              const row = current.rows[0] as { status: string; expires_at: unknown } | undefined
              if (!row || row.status !== 'PENDING') {
                throw new OfControlError(409, 'Export op is already terminal')
              }
              if (row.expires_at && new Date(String(row.expires_at)).getTime() <= Date.now()) {
                throw new OfControlError(410, 'Export op has expired')
              }
              await client.query(
                `insert into plane_d1_transfer_artifacts
                   (artifact_id, cell_id, team_id, database_id, direction, op_id, sha256, bytes)
                 values ($1,$2,$3,$4,'export',$5,$6,$7)`,
                // `database_id` carries the op's resource key: the D1 database
                // id, or the Durable Object class storage key for DO_EXPORT.
                [artifactId, cellId, op.team_id, op.resource_key, opId, digest, stored.bytes]
              )
              await client.query('commit')
              return { artifactId, bytes: stored.bytes, replay: false }
            } catch (error) {
              await client.query('rollback').catch(() => undefined)
              await store.delete(cellId, artifactId)
              throw error
            }
          } finally {
            // The metadata row is committed before this runs, so durable bytes
            // hand off from the reservation ledger to the database ledger
            // with no uncovered window.
            releaseQuota()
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
      // Validate before opening: a stream (file descriptor or object-store
      // connection) opened for a request that is about to fail 410 would leak.
      const stat = await store.stat(cellId, artifactId)
      if (!stat || stat.bytes !== Number(artifact.bytes)) {
        throw new OfControlError(410, 'Transfer artifact bytes are no longer available')
      }
      const stream = await store.createReadStream(cellId, artifactId)
      if (!stream) {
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
