import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { GIT_STAGE_LOG_BYTES } from 'openflare-runner-core'
import { type AdminDeps, parse, readJson, resourceId, rows } from './context.js'
import { lockGitDeploymentForArtifactAccess, type GitDeploymentStatus } from '../gitDeployments.js'
import { gitWorkerScope } from './gitBuildEnvironment.js'

const stages = z.enum([
  'git-init',
  'git-remote',
  'git-fetch',
  'git-checkout',
  'git-revision',
  'pack',
  'build',
  'artifact',
  'upload',
  'deploy',
  'verify',
])
const states: Record<z.infer<typeof stages>, GitDeploymentStatus[]> = {
  'git-init': ['CLONING'],
  'git-remote': ['CLONING'],
  'git-fetch': ['CLONING'],
  'git-checkout': ['CLONING'],
  'git-revision': ['CLONING'],
  pack: ['PACKING'],
  build: ['BUILDING'],
  artifact: ['UPLOADING'],
  upload: ['UPLOADING'],
  deploy: ['DEPLOYING', 'VERIFYING'],
  verify: ['VERIFYING'],
}
const captureBytes = GIT_STAGE_LOG_BYTES
const attemptSchema = z.number().int().positive().max(2147483647)
const bodySchema = z
  .object({
    runnerId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
    attempt: attemptSchema,
    stdout: z.string(),
    stderr: z.string(),
    truncated: z.boolean(),
  })
  .strict()
const columns =
  'attempt,stage,truncated,created_at as "createdAt",octet_length(stdout)+octet_length(stderr) as bytes'

export function registerGitStageLogs(app: Hono, deps: AdminDeps) {
  const path = gitWorkerScope + '/jobs/:jobId/logs'
  const scopedJob = async (params: Record<string, string>) => {
    const id = parse(resourceId, params.jobId)
    const [job] = await rows(
      deps,
      `select 1 from plane_git_deployments where deployment_id=$1 and cell_id=$2 and team_id=$3 and worker_name=$4`,
      [id, params.cellId, params.teamId, params.name]
    )
    if (!job) throw new OfControlError(404, 'Git deployment not found')
    return id
  }
  app.get(path, async (c) => {
    const id = await scopedJob(c.req.param())
    const logs = await rows(
      deps,
      `select ${columns} from plane_git_stage_logs where deployment_id=$1 order by attempt desc,created_at,stage`,
      [id]
    )
    return c.json({ data: { logs } })
  })
  app.get(path + '/:attempt/:stage', async (c) => {
    const id = await scopedJob(c.req.param())
    const [log] = await rows(
      deps,
      `select ${columns},stdout,stderr from plane_git_stage_logs where deployment_id=$1 and attempt=$2 and stage=$3`,
      [
        id,
        parse(attemptSchema, Number(c.req.param('attempt'))),
        parse(stages, c.req.param('stage')),
      ]
    )
    if (!log) throw new OfControlError(404, 'Stage log not available')
    return c.json({ data: { log } })
  })
  app.put('/api/internal/git-deploy/jobs/:jobId/logs/:stage', async (c) => {
    const id = parse(resourceId, c.req.param('jobId'))
    const stage = parse(stages, c.req.param('stage'))
    const data = parse(bodySchema, await readJson(c, 2 * captureBytes + 16384))
    if (Buffer.byteLength(data.stdout) + Buffer.byteLength(data.stderr) > captureBytes)
      throw new OfControlError(413, 'Stage log exceeds 4 MiB')
    if (data.stdout.includes('\0') || data.stderr.includes('\0'))
      throw new OfControlError(400, 'Invalid log text')
    const client = await deps.pool.connect()
    let broken: Error | undefined
    try {
      await client.query('begin')
      const job = await lockGitDeploymentForArtifactAccess(client, id, data.runnerId, {
        statuses: states[stage],
        action: 'record logs for',
      })
      if (Number(job.attempt_count) !== data.attempt)
        throw new OfControlError(409, 'Stale runner attempt')
      const written = await client.query(
        `insert into plane_git_stage_logs(deployment_id,attempt,stage,stdout,stderr,truncated)
        values ($1,$2,$3,$4,$5,$6) on conflict(deployment_id,attempt,stage) do nothing returning stage`,
        [id, data.attempt, stage, data.stdout, data.stderr, data.truncated]
      )
      if (!written.rowCount) {
        const same = await client.query(
          'select 1 from plane_git_stage_logs where deployment_id=$1 and attempt=$2 and stage=$3 and stdout=$4 and stderr=$5 and truncated=$6',
          [id, data.attempt, stage, data.stdout, data.stderr, data.truncated]
        )
        if (!same.rowCount) throw new OfControlError(409, 'Stage output already recorded')
      }
      await client.query('commit')
      return c.json({ data: { stage, attempt: data.attempt } })
    } catch (e) {
      // A dropped connection can fail the rollback too; keep the original
      // error and destroy the client instead of returning it to the pool.
      await client.query('rollback').catch((error: unknown) => {
        broken = error as Error
      })
      throw e
    } finally {
      client.release(broken)
    }
  })
}
