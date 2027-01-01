import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** A job staging file untouched this long is an orphan, not an in-flight save. */
const STAGING_FILE_STALE_MS = 10 * 60 * 1000

const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'INTERRUPTED'])

async function fsyncDirectory(path) {
  let handle
  try {
    handle = await open(path, 'r')
    await handle.sync()
  } catch {
    // Some virtualized Docker filesystems do not support directory fsync.
    // Rename atomicity is still provided by the filesystem namespace.
  } finally {
    await handle?.close().catch(() => {})
  }
}

export function jobSummary(job) {
  if (!job) return null
  return {
    id: job.id,
    targetVersion: job.targetVersion,
    status: job.status,
    step: job.step,
    createdAt: job.createdAt,
    startedAt: job.startedAt ?? null,
    finishedAt: job.finishedAt ?? null,
    error: job.error ?? null,
    kind: job.kind ?? 'update',
    fromVersion: job.fromVersion ?? null,
    sourceUpdateJobId: job.sourceUpdateJobId ?? null,
    edgeModeTarget: job.edgeModeTarget ?? null,
    scaleZeroTarget: job.scaleZeroTarget ?? null,
    extension: job.extension ?? null,
    interruptionAcknowledgedAt: job.interruptionAcknowledgedAt ?? null,
  }
}

export class JobStore {
  constructor(root) {
    this.root = root
    this.jobsDir = join(root, 'jobs')
    this.backupsDir = join(root, 'backups')
    this.imageDigestsDir = join(root, 'image-digests')
  }

  async init() {
    await mkdir(this.jobsDir, { recursive: true, mode: 0o700 })
    await mkdir(this.backupsDir, { recursive: true, mode: 0o700 })
    await mkdir(this.imageDigestsDir, { recursive: true, mode: 0o700 })
    // If the updater itself was restarted, a job marked running may or may not
    // have completed its compose command. Do not silently resume a partially
    // applied release train; expose it as interrupted and let the operator
    // inspect the deployment before starting another job.
    for (const job of await this.list()) {
      if (!TERMINAL.has(job.status)) {
        job.status = 'INTERRUPTED'
        job.finishedAt = new Date().toISOString()
        job.error = 'updater restarted while the job was active'
        await this.save(job)
      }
    }
  }

  /**
   * Bounded retention: every update writes a full Postgres dump and a job
   * record; without pruning the updater volume fills the host disk over time.
   * Keep the newest `keepBackups` dumps and `keepJobs` terminal job files.
   * Never prune the active job or its backup — retention only applies to
   * terminal artifacts. Best-effort: pruning failure must not fail updates.
   */
  async pruneArtifacts({ keepBackups = 5, keepJobs = 50 } = {}) {
    const prune = async (dir, match, keep) => {
      const names = (await readdir(dir)).filter((name) => match.test(name)).sort()
      // Names are prefixed with creation order (job ids embed timestamps),
      // so lexicographic order is oldest-first. Remove the oldest excess.
      const excess = names.length - keep
      if (excess <= 0) return 0
      let removed = 0
      for (const name of names.slice(0, excess)) {
        await rm(join(dir, name), { force: true })
        removed += 1
      }
      return removed
    }
    try {
      const active = await this.active()
      // Plaintext (`.sql`, recipients not configured) and age-sealed
      // (`.sql.age`) dumps share one retention budget. Abandoned `.partial`
      // files from a killed encryption pipeline are not dumps and are left
      // to the cleanup below.
      await prune(this.backupsDir, /-postgres\.sql(?:\.age)?$/, keepBackups)
      for (const name of await readdir(this.backupsDir)) {
        if (!name.endsWith('.partial')) continue
        if (active && name.startsWith(`${active.id}-`)) continue
        await rm(join(this.backupsDir, name), { force: true })
      }
      // Job files for terminal jobs only: active jobs must never be pruned.
      const names = (await readdir(this.jobsDir)).filter((name) => name.endsWith('.json')).sort()
      const excess = names.length - keepJobs
      if (excess > 0) {
        let removed = 0
        for (const name of names) {
          if (removed >= excess) break
          if (active && name === `${active.id}.json`) continue
          let job = null
          try {
            job = JSON.parse(await readFile(join(this.jobsDir, name), 'utf8'))
          } catch {
            continue
          }
          if (!TERMINAL.has(job.status)) continue
          await rm(join(this.jobsDir, name), { force: true })
          removed += 1
        }
      }
      // Orphaned staging files from saves killed mid-write (SIGKILL, OOM,
      // container kill) never reached their rename and are invisible to the
      // .json sweep above; without this they accumulate on every crash-loop
      // restart. A staging file belonging to the active job, or a recent one,
      // may still be an in-flight save, so it is kept. Age rather than pid
      // decides "recent": in a container the updater is usually pid 1 on every
      // restart, so a pid match would keep every orphan forever.
      const staleBefore = Date.now() - STAGING_FILE_STALE_MS
      for (const name of await readdir(this.jobsDir)) {
        if (!name.endsWith('.tmp')) continue
        if (active && name.startsWith(`${active.id}.json.`)) continue
        const file = join(this.jobsDir, name)
        const info = await stat(file).catch(() => null)
        if (!info || info.mtimeMs > staleBefore) continue
        await rm(file, { force: true })
      }
    } catch (error) {
      console.error('[openflare-updater] artifact pruning failed (non-fatal):', error)
    }
  }

  path(id) {
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error('invalid job id')
    return join(this.jobsDir, `${id}.json`)
  }

  async create(targetVersion, { keepImages = false } = {}) {
    const now = new Date().toISOString()
    const job = {
      id: `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`,
      targetVersion,
      status: 'QUEUED',
      step: 'queued',
      createdAt: now,
      log: [],
    }
    if (keepImages === true) job.keepImages = true
    await this.save(job)
    return job
  }

  async save(job) {
    const file = this.path(job.id)
    // Unique per call: concurrent saves of the same job must not share a
    // staging path, or one rename can move the other writer's file away.
    const tmp = `${file}.${process.pid}-${randomUUID()}.tmp`
    let handle
    try {
      // Crash-durable like writeEnvAtomic: a job record renamed into place
      // without syncing the file data and the directory entry can vanish or
      // revert on host power loss, silently erasing the interrupted-job
      // safety gate (or resurrecting a terminal verdict as RUNNING).
      handle = await open(tmp, 'wx', 0o600)
      await handle.writeFile(`${JSON.stringify(job, null, 2)}\n`, 'utf8')
      await handle.sync()
      await handle.close()
      handle = undefined
      await rename(tmp, file)
      await fsyncDirectory(dirname(file))
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    } finally {
      await handle?.close().catch(() => {})
    }
  }

  async appendLog(job, line) {
    job.log = job.log ?? []
    job.log.push(`${new Date().toISOString()} ${line}`)
    if (job.log.length > 500) job.log = job.log.slice(-500)
    await this.save(job)
  }

  async transition(job, status, step, extra = {}) {
    job.status = status
    job.step = step
    Object.assign(job, extra)
    if (TERMINAL.has(status) && !job.finishedAt) job.finishedAt = new Date().toISOString()
    await this.save(job)
  }

  async get(id) {
    try {
      return JSON.parse(await readFile(this.path(id), 'utf8'))
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
  }

  async list() {
    let files
    try {
      files = await readdir(this.jobsDir)
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const jobs = []
    for (const file of files) {
      if (!file.endsWith('.json')) continue
      try {
        jobs.push(JSON.parse(await readFile(join(this.jobsDir, file), 'utf8')))
      } catch {
        // A corrupt job file must not take the update API down.
      }
    }
    return jobs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  }

  async latest() {
    return (await this.list())[0] ?? null
  }

  async active() {
    return (await this.list()).find((job) => !TERMINAL.has(job.status)) ?? null
  }

  /** An interrupted job records a deployment that may be half-applied. It
   *  blocks further updates until the operator explicitly acknowledges it —
   *  the acknowledgment is the operator's assertion that they inspected and
   *  repaired the deployment manually. History stays truthful: the job keeps
   *  its INTERRUPTED status forever; only the blocking effect is lifted. */
  interruptedBlocking(job) {
    return Boolean(job && job.status === 'INTERRUPTED' && !job.interruptionAcknowledgedAt)
  }

  /** The mutating-update gate: only the newest job matters. Older interrupted
   *  jobs are superseded history once a newer job exists — a newer job could
   *  only have started after the newest interruption was acknowledged. */
  async interruptedBlockingJob() {
    const latest = await this.latest()
    return this.interruptedBlocking(latest) ? latest : null
  }

  async acknowledgeInterruption(job) {
    if (job.status !== 'INTERRUPTED') {
      throw new Error(`job ${job.id} is not interrupted`)
    }
    if (!job.interruptionAcknowledgedAt) {
      job.interruptionAcknowledgedAt = new Date().toISOString()
      await this.save(job)
    }
    return job
  }
}

export function serializeJob(job, { logTail = 200 } = {}) {
  return {
    ...jobSummary(job),
    kind: job?.kind ?? 'update',
    edgeModeTarget: job?.edgeModeTarget ?? null,
    scaleZeroTarget: job?.scaleZeroTarget ?? null,
    extension: job?.extension ?? null,
    result: job?.result ?? null,
    imageDigests: job?.imageDigests ?? null,
    rollback: job?.rollback ?? null,
    updaterRefresh: job?.updaterRefresh ?? null,
    log: (job?.log ?? []).slice(-logTail),
  }
}
