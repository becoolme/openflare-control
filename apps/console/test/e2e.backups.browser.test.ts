// @vitest-environment node
/**
 * Browser e2e for the container-volume backup/restore mutation surface: real
 * plane + real console server + real Chromium, with a fake cell executing the
 * CONTAINER_VOLUME_BACKUP and CONTAINER_VOLUME_RESTORE ops over the same
 * internal pull/ack channels a real cell uses. The test clicks through the
 * console lifecycle — run a backup, see it finish, restore it and verify the
 * post-restore effect: the validated archive content replaces the live
 * volume, while the overwritten content is retained in the pre-restore
 * volume. A loopback S3 stub stores the real multipart-upload bytes the plane
 * independently verifies and the cell later downloads.
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { api, bootHarness, type Harness, SECRETS_KEY, signedInContext } from './harness.js'
import { startFakeCell, type FakeCell, type OpHandler, type OpReply } from './fakeCell.js'
// @ts-expect-error -- plane has no exported types entrypoint for its src
import { createSecretsCipher } from '../../plane/src/secretsCipher.js'
// @ts-expect-error -- same workspace source import as the plane factory
import { secretContexts } from '../../plane/src/secretContexts.js'

const run =
  Boolean(process.env.DATABASE_URL) && existsSync(join(process.cwd(), '.output/public/index.html'))

const RECIPIENT = 'age1' + 'q'.repeat(58)
const STAGE_ID = 'ofrestore-stage-01'
const PRE_RESTORE_VOLUME = 'of-prerestore-vol-01-01'
const BACKUP_FILES: Record<string, string> = {
  PG_VERSION: '16\n',
  'base/16384/2608': 'backup row one\n',
  'base/16384/2609': 'backup row two ✓\n',
}
const POST_BACKUP_FILES: Record<string, string> = {
  PG_VERSION: '16\n',
  'base/16384/2608': 'live row written after the backup\n',
  'base/16384/stale': 'live-only file removed by the restore\n',
}
const RESTORE_FILES = Object.keys(BACKUP_FILES).length
const RESTORE_BYTES = Object.values(BACKUP_FILES).reduce(
  (total, content) => total + Buffer.byteLength(content),
  0
)

/* The object store holds the transport archive, not the extracted file tree.
 * Its byte count and digest therefore differ from the cell's post-extraction
 * validation evidence. JSON is simply the fake cell's deterministic archive
 * encoding for this test. */
const encodeArchive = (files: Record<string, string>) =>
  Buffer.from(JSON.stringify({ format: 'openflare-e2e-volume-archive-v1', files }), 'utf8')
const expectedArchiveObject = encodeArchive(BACKUP_FILES)
const ARCHIVE_OBJECT_BYTES = expectedArchiveObject.byteLength
const ARCHIVE_SHA256 = createHash('sha256').update(expectedArchiveObject).digest('hex')

describe.skipIf(!run)(
  'volume backup restore console browser e2e (fake cell)',
  { timeout: 120_000 },
  () => {
    let h: Harness
    let browser: Browser
    let cell: FakeCell
    let s3Server: Server
    const contexts: BrowserContext[] = []
    const suffix = Math.random().toString(16).slice(2, 8)
    const cellId = `br-${suffix}`
    const teamId = `brt-${suffix}`
    const projectId = `brp-${suffix}`
    const environmentId = `bre-${suffix}`
    const containerId = `ctr${suffix}`
    const volumeId = `vol_${suffix}`
    const containerName = `restore-${suffix}`
    const deploymentId = `dep_${suffix}`
    const destinationId = `dest-${suffix}`

    /* The fake cell keeps the volume semantics the plane cannot see: which
     * files are live, which files were validated into the stage and which
     * files were preserved before the destructive swap. */
    const liveVolumes = new Map<string, Map<string, string>>()
    const stagedVolumes = new Map<string, Map<string, string>>()
    const preRestoreVolumes = new Map<string, Map<string, string>>()
    const backupExecutions: {
      bytes: number
      sha256: string
      objectKey: string | null
      startStatus: number
      uploadStatus: number
      completeStatus: number
      partMethod: string | null
      partUrlSigned: boolean
    }[] = []
    const prepareDownloads: {
      status: number
      url: string
      method: string
      bytes: number
      sha256: string
    }[] = []
    let s3PresignedObjectGets = 0
    let s3VerificationObjectGets = 0
    let cellRequest: FakeCell['request'] | null = null
    const clone = (files: Map<string, string>) => new Map(files)
    const filesObject = (files: Map<string, string>) => Object.fromEntries(files)

    function decodeArchive(bytes: Buffer): Map<string, string> {
      const parsed = JSON.parse(bytes.toString('utf8')) as {
        format?: string
        files?: Record<string, string>
      }
      if (parsed.format !== 'openflare-e2e-volume-archive-v1' || !parsed.files)
        throw new Error('archive format is not the fake volume archive')
      return new Map(Object.entries(parsed.files))
    }

    async function runBackupOp(op: Parameters<OpHandler>[0]): Promise<OpReply> {
      const files = liveVolumes.get(String(op.payload.volumeId))
      if (!files) return { status: 'FAILED', error: 'missing live volume' }
      if (!cellRequest) return { status: 'FAILED', error: 'fake cell is not initialized' }
      const archive = encodeArchive(filesObject(files))
      const bytes = archive.byteLength
      const sha256 = createHash('sha256').update(archive).digest('hex')
      const execution = {
        bytes,
        sha256,
        objectKey: null as string | null,
        startStatus: 0,
        uploadStatus: 0,
        completeStatus: 0,
        partMethod: null,
        partUrlSigned: false,
      }
      backupExecutions.push(execution)

      const start = await cellRequest('POST', `volume-backups/${op.id}/start`, {
        bytes,
        sha256,
        parts: 1,
      })
      execution.startStatus = start.status
      const startBody = (await start.json()) as { data?: { objectKey: string } }
      if (!startBody.data) return { status: 'FAILED', error: `upload start ${start.status}` }
      execution.objectKey = startBody.data.objectKey

      const part = await cellRequest('POST', `volume-backups/${op.id}/parts/1`, {})
      const partBody = (await part.json()) as { data?: { url: string; method: string } }
      if (!partBody.data) return { status: 'FAILED', error: `part url ${part.status}` }
      execution.partMethod = partBody.data.method
      execution.partUrlSigned = partBody.data.url.includes('X-Amz-Signature=')
      if (partBody.data.method !== 'PUT')
        return { status: 'FAILED', error: 'part method is not PUT' }
      const uploaded = await fetch(partBody.data.url, { method: 'PUT', body: archive })
      execution.uploadStatus = uploaded.status
      const etag = uploaded.headers.get('etag')
      if (uploaded.status !== 200 || !etag)
        return { status: 'FAILED', error: `part upload ${uploaded.status}` }

      const complete = await cellRequest('POST', `volume-backups/${op.id}/complete`, {
        parts: [{ n: 1, etag }],
        bytes,
        sha256,
      })
      execution.completeStatus = complete.status
      const completeBody = (await complete.json()) as { data?: { objectKey: string } }
      if (!completeBody.data)
        return { status: 'FAILED', error: `upload complete ${complete.status}` }
      return {
        status: 'DONE',
        result: {
          bytes,
          sha256,
          stoppedContainer: op.payload.stopContainer === true,
          durationMs: 731,
        },
      }
    }

    async function runRestoreOp(op: Parameters<OpHandler>[0]): Promise<OpReply> {
      const p = op.payload
      if (p.phase === 'prepare') {
        if (!cellRequest) return { status: 'FAILED', error: 'fake cell is not initialized' }
        const download = await cellRequest('POST', `volume-restores/${op.id}/download-url`, {})
        const downloadBody = (await download.json()) as {
          data?: { url: string; method: string; bytes: number; sha256: string }
        }
        if (!downloadBody.data)
          return { status: 'FAILED', error: `download-url ${download.status}` }
        prepareDownloads.push({ status: download.status, ...downloadBody.data })
        const objectResponse = await fetch(downloadBody.data.url)
        const objectBytes = Buffer.from(await objectResponse.arrayBuffer())
        if (
          objectResponse.status !== 200 ||
          objectBytes.byteLength !== downloadBody.data.bytes ||
          createHash('sha256').update(objectBytes).digest('hex') !== downloadBody.data.sha256
        ) {
          return { status: 'FAILED', error: 'archive object failed byte or digest validation' }
        }
        let extracted: Map<string, string>
        try {
          extracted = decodeArchive(objectBytes)
        } catch (error) {
          return { status: 'FAILED', error: error instanceof Error ? error.message : String(error) }
        }
        stagedVolumes.set(STAGE_ID, extracted)
        const extractedBytes = [...extracted.values()].reduce(
          (total, content) => total + Buffer.byteLength(content),
          0
        )
        return {
          status: 'DONE',
          result: {
            bytes: extractedBytes,
            durationMs: 48_211,
            fileCount: extracted.size,
            phase: 'prepare',
            restoreId: String(p.restoreId),
            stageId: STAGE_ID,
            validation: 'volume-shape',
          },
        }
      }
      if (p.phase === 'apply') {
        const stageId = String(p.stageId)
        const staged = stagedVolumes.get(stageId)
        if (!staged) return { status: 'FAILED', error: `missing staged volume ${stageId}` }
        const targetVolumeId = String(p.volumeId)
        const live = liveVolumes.get(targetVolumeId)
        if (!live) return { status: 'FAILED', error: `unknown target volume ${targetVolumeId}` }
        preRestoreVolumes.set(PRE_RESTORE_VOLUME, clone(live))
        liveVolumes.set(targetVolumeId, clone(staged))
        stagedVolumes.delete(stageId)
        return {
          status: 'DONE',
          result: {
            bytes: [...staged.values()].reduce(
              (total, content) => total + Buffer.byteLength(content),
              0
            ),
            durationMs: 12_204,
            fileCount: staged.size,
            phase: 'apply',
            preRestoreVolume: PRE_RESTORE_VOLUME,
            restoreId: String(p.restoreId),
            stageId,
            validation: 'volume-shape',
          },
        }
      }
      return { status: 'FAILED', error: `unknown restore phase ${String(p.phase)}` }
    }

    const cellHandlers: Record<string, OpHandler> = {
      CONTAINER_VOLUME_BACKUP: (op) => runBackupOp(op),
      CONTAINER_VOLUME_RESTORE: (op) => runRestoreOp(op),
    }

    async function create(path: string, body: unknown) {
      const res = await api(h.consolePort, 'POST', path, body)
      expect(res.status, `${path}: ${res.body?.error?.message}`).toBeLessThan(300)
      return res.body.data as unknown as Record<string, Record<string, string>>
    }

    async function openPage(path: string): Promise<Page> {
      const ctx = await signedInContext(browser, h.consolePort)
      contexts.push(ctx)
      const page = await ctx.newPage()
      page.on('pageerror', (err) => console.error('[pageerror]', String(err).slice(0, 200)))
      await page.goto(`http://127.0.0.1:${h.consolePort}${path}`, {
        waitUntil: 'domcontentloaded',
        timeout: 20_000,
      })
      await page.getByRole('main').first().waitFor()
      return page
    }

    async function q<T = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      return (await h.pool.query(sql, params)).rows as T[]
    }

    beforeAll(async () => {
      liveVolumes.set(volumeId, new Map(Object.entries(BACKUP_FILES)))
      h = await bootHarness(undefined, {
        backupAgeRecipients: [RECIPIENT],
        backupS3Transport: { addressGuard: () => true },
      })
      browser = await chromium.launch()

      /* Realistic small S3 subset: multipart uploads retain the exact part
       * bytes, completion validates their ETags and assembles the object, and
       * HEAD/GET serve those bytes back. The plane signs its control-plane
       * requests; cell part PUTs and restore GETs use the presigned query. */
      const s3Objects = new Map<string, { bytes: Buffer; etag: string }>()
      const s3Uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>()
      s3Server = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://s3.invalid')
        const key = decodeURIComponent(url.pathname.replace(/^\/[^/]+/, ''))
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          const body = Buffer.concat(chunks)
          if (req.method === 'POST' && url.searchParams.has('uploads')) {
            const uploadId = `up-${randomBytes(8).toString('hex')}`
            s3Uploads.set(uploadId, { key, parts: new Map() })
            res.writeHead(200, { 'content-type': 'application/xml', connection: 'close' })
            res.end(
              `<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`
            )
            return
          }
          if (req.method === 'PUT' && url.searchParams.has('partNumber')) {
            const upload = s3Uploads.get(url.searchParams.get('uploadId') ?? '')
            if (!upload || upload.key !== key) {
              res.writeHead(404, { connection: 'close' })
              res.end('<Error><Code>NoSuchUpload</Code></Error>')
              return
            }
            upload.parts.set(Number(url.searchParams.get('partNumber')), body)
            res.writeHead(200, {
              etag: `"${createHash('md5').update(body).digest('hex')}"`,
              connection: 'close',
            })
            res.end()
            return
          }
          if (req.method === 'POST' && url.searchParams.has('uploadId')) {
            const upload = s3Uploads.get(url.searchParams.get('uploadId') ?? '')
            if (!upload || upload.key !== key) {
              res.writeHead(404, { connection: 'close' })
              res.end('<Error><Code>NoSuchUpload</Code></Error>')
              return
            }
            const requested = [
              ...body
                .toString('utf8')
                .matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>"?([0-9a-f]+)"?<\/ETag>/g),
            ]
            const parts: Buffer[] = []
            let valid = requested.length > 0
            for (const [, n, etag] of requested) {
              const part = upload.parts.get(Number(n))
              if (!part || createHash('md5').update(part).digest('hex') !== etag) valid = false
              else parts.push(part)
            }
            if (!valid) {
              res.writeHead(400, { connection: 'close' })
              res.end('<Error><Code>InvalidPart</Code></Error>')
              return
            }
            const assembled = Buffer.concat(parts)
            const etag = `"${createHash('md5')
              .update(Buffer.concat(parts.map((part) => createHash('md5').update(part).digest())))
              .digest('hex')}-${parts.length}"`
            s3Objects.set(key, { bytes: assembled, etag })
            s3Uploads.delete(url.searchParams.get('uploadId') ?? '')
            res.writeHead(200, { 'content-type': 'application/xml', connection: 'close' })
            res.end(
              `<CompleteMultipartUploadResult><ETag>${etag}</ETag></CompleteMultipartUploadResult>`
            )
            return
          }
          if (req.method === 'HEAD') {
            const object = s3Objects.get(key)
            if (!object) {
              res.writeHead(404, { connection: 'close' })
              res.end()
              return
            }
            res.writeHead(200, {
              'content-length': String(object.bytes.byteLength),
              etag: object.etag,
              connection: 'close',
            })
            res.end()
            return
          }
          if (req.method === 'GET' && !url.searchParams.has('uploadId')) {
            const object = s3Objects.get(key)
            if (!object) {
              res.writeHead(404, { connection: 'close' })
              res.end()
              return
            }
            if (url.searchParams.has('X-Amz-Signature')) s3PresignedObjectGets++
            else s3VerificationObjectGets++
            res.writeHead(200, {
              'content-length': String(object.bytes.byteLength),
              'content-type': 'application/octet-stream',
              connection: 'close',
            })
            res.end(object.bytes)
            return
          }
          if (req.method === 'DELETE') {
            s3Objects.delete(key)
            res.writeHead(204, { connection: 'close' })
            res.end()
            return
          }
          res.writeHead(404, { connection: 'close' })
          res.end()
        })
      })
      await new Promise<void>((resolve) => s3Server.listen(0, '127.0.0.1', resolve))
      const s3Port = (s3Server.address() as { port: number }).port
      const endpoint = `http://127.0.0.1:${s3Port}`

      await create('/api/v1/cells', { cellId })
      await create('/api/v1/teams', { teamId, name: 'Backup restore e2e' })
      await h.pool.query(
        `update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb
          where cell_id=$2`,
        [
          JSON.stringify({
            containerVolumeBackup: true,
            containerStoppedVolumeArchive: true,
            containerVolumeRestore: true,
          }),
          cellId,
        ]
      )
      await h.pool.query(
        `insert into plane_projects (project_id, team_id, name) values ($1,$2,'backup restore')
          on conflict do nothing`,
        [projectId, teamId]
      )
      await h.pool.query(
        `insert into plane_project_environments (environment_id, project_id, name)
          values ($1,$2,'production') on conflict do nothing`,
        [environmentId, projectId]
      )
      await h.pool.query(
        `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name, active_deployment_id, template_id)
          values ($1,$2,$3,$4,$5,$6,'postgres')`,
        [containerId, teamId, cellId, environmentId, containerName, deploymentId]
      )
      await h.pool.query(
        `insert into plane_container_deployments (deployment_id, container_id, spec, cause)
          values ($1,$2,$3,'create')`,
        [
          deploymentId,
          containerId,
          {
            image: 'postgres:16@sha256:' + 'd'.repeat(64),
            imageRef: 'postgres:16',
            env: [],
            ports: [{ name: 'http', containerPort: 8080, protocol: 'http' }],
            instance: { vcpuMicros: 250_000, memoryMib: 1_024, diskMb: 4_000 },
            replicas: 1,
            restartPolicy: 'always',
            volumes: [{ name: 'data', mountPath: '/var/lib/postgresql/data', readOnly: false }],
          },
        ]
      )
      await h.pool.query(
        `insert into plane_container_volumes (volume_id, container_id, team_id, cluster_id, name, size_gb)
          values ($1,$2,$3,$4,'data',10)`,
        [volumeId, containerId, teamId, cellId]
      )

      const cipher = createSecretsCipher(SECRETS_KEY)
      await h.pool.query(
        `insert into plane_backup_destinations (id, name, endpoint, bucket, access_key, secret_key, region, prefix)
          values ($1,'primary',$2,'e2e-backups','AKID',$3,'auto','ofb')`,
        [
          destinationId,
          endpoint,
          cipher.encrypt('secret', secretContexts.backupDestinationSecretKey(destinationId)),
        ]
      )

      cell = await startFakeCell(h, cellId, cellHandlers, { intervalMs: 100 })
      cellRequest = cell.request
    }, 60_000)

    afterAll(async () => {
      for (const ctx of contexts) await ctx.close().catch(() => undefined)
      await browser?.close()
      await cell?.stop()
      if (s3Server) {
        await new Promise<void>((resolve) => {
          s3Server.close(() => resolve())
          s3Server.closeAllConnections()
        })
      }
      await h?.close()
    })

    it('backs up, verifies, restores and proves the volume content end to end', async () => {
      const page = await openPage('/backups?tab=apps')
      const row = page.locator(`tr[data-volume="${volumeId}"]`)
      await row.waitFor({ state: 'visible', timeout: 15_000 })

      // Create the backup through the console. The fake cell archives the live
      // volume, opens the multipart upload through the plane, uploads the real
      // bytes to S3 with the presigned part URL, and the plane independently
      // verifies size, ETag and SHA-256 before accepting the DONE ack.
      await row.getByRole('button', { name: 'Run now' }).click()
      const backupOp = await cell.waitFor((op) => op.kind === 'CONTAINER_VOLUME_BACKUP')
      const backupId = String(backupOp.payload.backupId)
      expect(backupOp.payload).toMatchObject({
        backupId,
        tenant: teamId,
        containerId,
        volumeId,
        mountPath: '/var/lib/postgresql/data',
        stopContainer: true,
        recipients: [RECIPIENT],
        compression: 'zstd',
      })
      expect(JSON.stringify(backupOp.payload)).not.toMatch(
        /http|accessKey|access_key|secret|AKID|X-Amz|objectKey/
      )
      await expect.poll(() => backupExecutions[0]?.completeStatus, { timeout: 10_000 }).toBe(200)
      const backupExecution = backupExecutions[0]!
      expect(backupExecution).toMatchObject({
        bytes: ARCHIVE_OBJECT_BYTES,
        sha256: ARCHIVE_SHA256,
        startStatus: 200,
        uploadStatus: 200,
        completeStatus: 200,
        partMethod: 'PUT',
        partUrlSigned: true,
      })
      expect(backupExecution.objectKey).toBeTruthy()
      await expect
        .poll(() => row.locator('[data-last]').textContent(), { timeout: 15_000 })
        .toContain('done')

      // Writes after the backup are what the restore must overwrite. They also
      // become the exact content the apply phase must preserve pre-restore.
      liveVolumes.set(volumeId, new Map(Object.entries(POST_BACKUP_FILES)))

      await row.getByRole('button', { name: 'History' }).click()
      await page.locator(`[data-restore-open="${backupId}"]`).click()

      const dialog = page.locator('[data-restore-dialog]')
      await dialog.waitFor({ state: 'visible', timeout: 10_000 })
      await page.locator('[data-restore-recipient]').fill(RECIPIENT)
      await page.locator('[data-restore-prepare-submit]').click()

      const prepareOp = await cell.waitFor(
        (op) => op.kind === 'CONTAINER_VOLUME_RESTORE' && op.payload.phase === 'prepare'
      )
      const restoreId = String(prepareOp.payload.restoreId)
      expect(prepareOp.payload).toEqual({
        phase: 'prepare',
        restoreId,
        backupId,
        tenant: teamId,
        containerId,
        volumeId,
        bytes: ARCHIVE_OBJECT_BYTES,
        sha256: ARCHIVE_SHA256,
        payloadKind: 'volume-tar',
        validation: 'volume-shape',
        recipientPublicKey: RECIPIENT,
        applyMode: 'swap-existing',
        preRestoreGraceDays: 7,
      })
      // The cell must fetch object location material through its authenticated
      // internal channel; bearer credentials and URLs never ride in the op.
      expect(JSON.stringify(prepareOp.payload)).not.toMatch(
        /http|accessKey|access_key|secret|AKID|X-Amz|objectKey/
      )

      await expect.poll(() => prepareDownloads.length, { timeout: 10_000 }).toBe(1)
      expect(prepareDownloads[0]).toMatchObject({
        status: 200,
        method: 'GET',
        bytes: ARCHIVE_OBJECT_BYTES,
        sha256: ARCHIVE_SHA256,
      })
      expect(prepareDownloads[0]!.url).toContain('X-Amz-Signature=')
      await expect.poll(() => s3PresignedObjectGets, { timeout: 10_000 }).toBe(1)
      expect(s3VerificationObjectGets).toBe(1)

      await expect
        .poll(() => page.locator('[data-restore-status]').getAttribute('data-restore-status'), {
          timeout: 15_000,
        })
        .toBe('READY')
      expect(await page.locator('[data-restore-stage-id]').textContent()).toBe(STAGE_ID)
      expect(await page.locator('[data-restore-prepare-file-count]').textContent()).toBe(
        String(RESTORE_FILES)
      )
      expect(stagedVolumes.has(STAGE_ID)).toBe(true)
      expect(Object.fromEntries(stagedVolumes.get(STAGE_ID)!)).toEqual(BACKUP_FILES)

      const applyInput = page.locator('[data-restore-stage-input]')
      const applyButton = page.locator('[data-restore-apply-submit]')
      await applyInput.fill('wrong-stage')
      await expect.poll(() => applyButton.isDisabled()).toBe(true)
      await applyInput.fill(STAGE_ID)
      await expect.poll(() => applyButton.isDisabled()).toBe(false)

      // A running target refuses the destructive apply before any cell op is
      // minted; the dialog keeps the exact-stage confirmation and shows the
      // plane's reason. Once the operator stops the container, the same
      // confirmation can be submitted again.
      await h.pool.query(
        `insert into plane_container_instances
           (container_id, instance_id, cluster_id, deployment_id, state, observed_at)
         values ($1,'inst-restore-e2e',$2,$3,'running',now())`,
        [containerId, cellId, deploymentId]
      )
      await applyButton.click()
      await expect
        .poll(() => page.locator('[data-restore-error]').textContent(), { timeout: 10_000 })
        .toMatch(/running instance/)
      expect(cell.seen.some((op) => op.payload.phase === 'apply')).toBe(false)
      expect(
        await q(
          `select id from plane_cell_ops
            where kind='CONTAINER_VOLUME_RESTORE' and payload->>'phase'='apply'`
        )
      ).toEqual([])
      await h.pool.query(
        `update plane_container_instances set state='exited', observed_at=now()
          where container_id=$1 and instance_id='inst-restore-e2e'`,
        [containerId]
      )
      await applyButton.click()

      const applyOp = await cell.waitFor(
        (op) => op.kind === 'CONTAINER_VOLUME_RESTORE' && op.payload.phase === 'apply'
      )
      expect(applyOp.payload).toEqual({
        ...prepareOp.payload,
        phase: 'apply',
        stageId: STAGE_ID,
      })
      expect(JSON.stringify(applyOp.payload)).not.toMatch(
        /http|accessKey|access_key|secret|AKID|X-Amz|objectKey/
      )

      await expect
        .poll(() => page.locator('[data-restore-status]').getAttribute('data-restore-status'), {
          timeout: 15_000,
        })
        .toBe('DONE')
      expect(await page.locator('[data-restore-file-count]').textContent()).toBe(
        String(RESTORE_FILES)
      )
      expect(await page.locator('[data-restore-prerestore-volume]').textContent()).toBe(
        PRE_RESTORE_VOLUME
      )
      await expect.poll(() => page.locator('[data-restore-done]').count()).toBe(1)

      // Closing the dialog does not discard the durable outcome: reopening the
      // same backup resumes the finished restore and its verification evidence.
      await dialog.getByRole('button', { name: 'Close' }).click()
      await expect.poll(() => dialog.count(), { timeout: 10_000 }).toBe(0)
      await page.locator(`[data-restore-open="${backupId}"]`).click()
      await expect
        .poll(() => page.locator('[data-restore-status]').getAttribute('data-restore-status'), {
          timeout: 10_000,
        })
        .toBe('DONE')
      expect(await page.locator('[data-restore-file-count]').textContent()).toBe(
        String(RESTORE_FILES)
      )

      // The destructive effect the confirmation authorized: the live volume is
      // exactly the validated backup content, while the pre-restore volume is
      // exactly the overwritten post-backup content (including its live-only file).
      expect(Object.fromEntries(liveVolumes.get(volumeId)!)).toEqual(BACKUP_FILES)
      expect(Object.fromEntries(preRestoreVolumes.get(PRE_RESTORE_VOLUME)!)).toEqual(
        POST_BACKUP_FILES
      )
      expect(stagedVolumes.has(STAGE_ID)).toBe(false)

      const persisted = await api(
        h.consolePort,
        'GET',
        `/api/v1/backups/volumes/${volumeId}/restores/${restoreId}`
      )
      expect(persisted.status).toBe(200)
      const restore = (persisted.body.data as unknown as { restore: Record<string, unknown> })
        .restore
      expect(restore).toMatchObject({
        id: restoreId,
        backupId,
        volumeId,
        status: 'DONE',
        stageId: STAGE_ID,
        prepareResult: {
          bytes: RESTORE_BYTES,
          fileCount: RESTORE_FILES,
          phase: 'prepare',
          validation: 'volume-shape',
        },
        applyResult: {
          bytes: RESTORE_BYTES,
          fileCount: RESTORE_FILES,
          phase: 'apply',
          preRestoreVolume: PRE_RESTORE_VOLUME,
          validation: 'volume-shape',
        },
      })
      expect(restore.confirmedBy).toBeTruthy()

      const audit = await q<{ action: string; details: unknown }>(
        'select action, details from plane_audit_events where resource_id=$1 order by id',
        [restoreId]
      )
      expect(audit.map((r) => r.action)).toEqual(
        expect.arrayContaining([
          'backup.volume_restore.prepare',
          'backup.volume_restore.download_url',
          'backup.volume_restore.prepare_done',
          'backup.volume_restore.apply',
          'backup.volume_restore.apply_done',
        ])
      )
      expect(JSON.stringify(audit.map((r) => r.details))).not.toMatch(/AKID|X-Amz-Signature/)
    })
  }
)
