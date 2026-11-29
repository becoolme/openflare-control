import { randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'INTERRUPTED'])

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

  path(id) {
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error('invalid job id')
    return join(this.jobsDir, `${id}.json`)
  }

  async create(targetVersion) {
    const now = new Date().toISOString()
    const job = {
      id: `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`,
      targetVersion,
      status: 'QUEUED',
      step: 'queued',
      createdAt: now,
      log: [],
    }
    await this.save(job)
    return job
  }

  async save(job) {
    const file = this.path(job.id)
    const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, `${JSON.stringify(job, null, 2)}\n`, { mode: 0o600 })
    await rename(tmp, file)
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
    let files = []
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
}

export function serializeJob(job, { logTail = 200 } = {}) {
  return {
    ...jobSummary(job),
    result: job?.result ?? null,
    imageDigests: job?.imageDigests ?? null,
    rollback: job?.rollback ?? null,
    log: (job?.log ?? []).slice(-logTail),
  }
}
