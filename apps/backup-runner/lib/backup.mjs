import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { chmod, chown, mkdir, open, readdir, rename, stat, writeFile, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  BACKUP_ARCHIVE_TIMEOUT_DEFAULT_MS,
  BACKUP_JOB_TIMEOUT_DEFAULT_MS,
  BACKUP_PG_CONNECT_TIMEOUT_DEFAULT_MS,
  BACKUP_PG_DUMP_TIMEOUT_DEFAULT_MS,
  BACKUP_PG_LOCK_TIMEOUT_DEFAULT_MS,
  backupEncryptionRefusal,
} from './config.mjs'
import {
  CHILD_STDERR_TAIL_BYTES,
  ProcessTimeoutError,
  appendStderrTail,
  cancellationError,
  drainPipes,
  runProcess,
  spawnProcess,
  terminateProcesses,
} from './proc.mjs'

// The stderr capture primitive lives in proc.mjs so every supervised child
// shares it; re-exported here because this module's pipeline diagnostics
// contract (and its tests) predate the shared machinery.
export { CHILD_STDERR_TAIL_BYTES, appendStderrTail }

const validChildTimeout = (timeoutMs, name = 'child timeout') => {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error(`${name} must be a positive integer number of milliseconds`)
  }
  return timeoutMs
}

/**
 * Process settings pg_dump legitimately needs for locale, certificates and
 * client paths. Everything else in the runner environment stays out of the
 * child: unrelated settings and stray `PG*` variables must not change how the
 * dump behaves.
 */
export const PG_DUMP_ENV_PASSTHROUGH = Object.freeze([
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'PGSSLMODE',
  'PGSSLROOTCERT',
  'PGSSLCERT',
  'PGSSLKEY',
  'PGSSLCRL',
])

/** Build the exact allowlisted environment for one pg_dump child. */
export function pgDumpEnv(config, connectTimeoutSeconds, sourceEnv = process.env) {
  const env = {}
  for (const name of PG_DUMP_ENV_PASSTHROUGH) {
    const value = sourceEnv[name]
    if (typeof value === 'string') env[name] = value
  }
  env.PGPASSWORD = config.pg.password
  env.PGCONNECT_TIMEOUT = String(connectTimeoutSeconds)
  return env
}

/**
 * Backup execution. The artifact is one gzipped tar:
 *   plane.pgdump   — pg_dump custom format of the control-plane database
 *   bundles/       — content-addressed worker bundle store (restore must
 *                    serve existing worker code without re-upload)
 *   assets/        — content-addressed asset store, same reasoning
 *   state/         — installer state: env file, secrets, rendered configs;
 *                    the irreplaceable cryptographic identity of the install
 *   manifest.json  — what/when/how, so a restore knows what it is holding
 * The whole tar.gz is sealed with age (`…tar.gz.age`) unless the operator
 * explicitly accepts plaintext: the archive carries PLANE_SECRETS_KEY beside
 * the ciphertexts it opens, so only whole-artifact encryption protects it.
 * The pg dump and manifest are staged in a 0700 `.work-<job>` dir on the
 * backup volume while the job runs; the data trees stream from their
 * read-only mounts. The work dir is removed when
 * the job ends and swept at startup if the runner died mid-job.
 * External binaries do the heavy lifting (pg_dump, tar): they are pinned in
 * the image, and orchestrating them beats reimplementing their formats.
 */

const sha256File = (path, onProgress, signal) =>
  new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    const onAbort = () => {
      const reason = signal?.reason
      stream.destroy(reason instanceof Error ? reason : new Error('backup job cancelled'))
    }
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    stream
      .on('data', (c) => {
        hash.update(c)
        onProgress?.(c.length)
      })
      .on('end', () => {
        cleanup()
        resolve(hash.digest('hex'))
      })
      .on('error', (error) => {
        cleanup()
        reject(error)
      })
  })

/** Throw the typed abort reason at a phase boundary. Subprocesses normally
 *  surface it first; this keeps non-process filesystem steps from starting
 *  after a lease-loss cancellation decision. */
function throwIfAborted(signal) {
  if (!signal?.aborted) return
  const reason = signal.reason
  if (reason instanceof Error) throw reason
  throw new Error('backup job cancelled')
}

/** The master deadline failure, typed so the plane-visible reason says the
 *  whole job — not one child — ran out of time. The stall clock is part of
 *  the message because the deadline itself carries no hint about which phase
 *  stopped moving. */
function backupJobTimeoutError(timeoutMs, lastProgressAt) {
  const stalledMs = Math.max(0, Date.now() - lastProgressAt)
  const error = new Error(
    `backup job timed out after ${timeoutMs} ms; last pipeline progress ${stalledMs} ms before the deadline`
  )
  error.name = 'BackupJobTimeoutError'
  error.code = 'BACKUP_JOB_TIMEOUT'
  error.timeoutMs = timeoutMs
  error.lastProgressAt = lastProgressAt
  return error
}

/** Reject with the typed abort reason if the signal fires before the promise
 *  settles. Used for filesystem phases userspace cannot truly interrupt — an
 *  fsync or rename stuck in kernel I/O never answers a cancellation — so the
 *  job can still fail at its deadline and release the runner. The abandoned
 *  operation finishes or fails in the background; every writer here is
 *  crash-safe (tmp + rename) or harmless when its target is already gone. */
function raceAbort(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

/** Track output-file growth without tying liveness to plane heartbeats. A
 *  heartbeat only proves lease ownership; progress means bytes actually moved
 *  through the dump/archive pipeline. The check is serialized so a dead mount
 *  cannot accumulate unlimited pending stat calls. */
function watchFileProgress(path, onProgress, intervalMs = 1_000) {
  let checking = false
  let signature = null
  const timer = setInterval(() => {
    if (checking) return
    checking = true
    stat(path)
      .then((info) => {
        if (!info.isFile()) return
        const next = `${info.size}:${info.mtimeMs}`
        if (next !== signature) {
          signature = next
          onProgress()
        }
      })
      .catch(() => {})
      .finally(() => {
        checking = false
      })
  }, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

/** Wedge diagnostics need the time bytes last moved, not the lease-renewal
 *  time the heartbeat already reports: a hung pipeline heartbeats perfectly
 *  right up to its deadline. Annotate only process timeout/cancellation
 *  failures; instant configuration failures have no stall to explain. */
function annotateProgress(error, lastProgressAt) {
  if (!(error instanceof Error)) return error
  const codes = new Set(['BACKUP_PROCESS_TIMEOUT', 'BACKUP_PROCESS_CANCELLED', 'BACKUP_LEASE_LOST'])
  if (!codes.has(error.code ?? '')) return error
  const stalledMs = Math.max(0, Date.now() - lastProgressAt)
  error.message += `; last pipeline progress ${stalledMs} ms before failure`
  return error
}

/** Artifact filename: sortable timestamp + kind + job id, flat in the dir. */
export function artifactName(kind, jobId, now = new Date(), { encrypted = false } = {}) {
  const ts = now.toISOString().replace(/[:.]/g, '-')
  return `openflare-backup-${ts}-${kind}-${jobId}.tar.gz${encrypted ? '.age' : ''}`
}

/**
 * Corruption-detection sidecar written next to every artifact:
 * `<artifact>.sha256` in `sha256sum` format, so `sha256sum -c` works from the
 * backup dir. It is stored and uploaded alongside the artifact, so it shares
 * the artifact's trust domain; restore authorization is the independently
 * recorded console/API artifactSha256 instead.
 */
export const checksumSidecarName = (file) => `${file}.sha256`
export const checksumSidecarContent = (file, sha256) => `${sha256}  ${file}\n`

/**
 * `sh -c` argv that execs `command` under a 077 umask. The artifact carries
 * every instance secret — PLANE_SECRETS_KEY beside the ciphertexts it opens
 * — and encryption of the copy at rest is opt-in, so the file must be mode
 * 0600 from its first byte: a process-umask creation followed by a chmod
 * leaves the whole write window world-readable on a shared host or volume.
 * tar preserves the mode of an existing output file but age refuses to
 * overwrite one, so neither can be pointed at a pre-created 0600 file; the
 * child umask is the only creation-time control both honor.
 */
export const privateCreateArgs = (command, args) => [
  '-c',
  'umask 077 && exec "$@"',
  'sh',
  command,
  ...args,
]

/**
 * Let the plane, and only the plane, read a finished artifact. The plane
 * streams GET /api/v1/backups/:id/download from a read-only mount of the
 * backup volume but runs as a different, unprivileged user, so a 0600
 * artifact owned by the runner is unreadable there and every download fails.
 * The file is still created 0600 (privateCreateArgs): the group is handed
 * over first and only then is group read added, so at no point can anyone
 * outside the runner and that one group read it, and other users never can.
 * A null gid keeps the artifact private to the runner.
 */
export async function shareArtifactWithReader(path, gid) {
  if (gid === null || gid === undefined) return
  await chown(path, -1, gid)
  await chmod(path, 0o640)
}

/** Flush one file's data and metadata before publishing it atomically. */
export async function fsyncFile(path) {
  const handle = await open(path, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** Flush a directory's entries after the artifact and sidecar renames. */
export async function fsyncDirectory(path) {
  const handle = await open(path, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * Publish a finished tmp artifact and its checksum sidecar. Both file bodies
 * are flushed before their renames and the backup directory is flushed after
 * them, so the plane must never acknowledge a completed sha256 that a power
 * loss can roll back to a missing or torn artifact. A failure anywhere in
 * the sequence removes the partial visible pair: an unacknowledged artifact
 * must not remain behind as an orphaned restore point.
 */
export async function publishArtifact({
  backupDir,
  file,
  tmpPath,
  sha256,
  syncFile = fsyncFile,
  syncDirectory = fsyncDirectory,
}) {
  const finalPath = join(backupDir, file)
  const sidecarPath = join(backupDir, checksumSidecarName(file))
  const sidecarTmp = `${sidecarPath}.tmp`
  let sidecarRenamed = false
  let artifactRenamed = false
  try {
    await writeFile(sidecarTmp, checksumSidecarContent(file, sha256), { mode: 0o600 })
    await syncFile(tmpPath)
    await syncFile(sidecarTmp)
    // Sidecar lands before the artifact (tmp + rename, like the artifact):
    // a visible artifact always has its checksum next to it.
    await rename(sidecarTmp, sidecarPath)
    sidecarRenamed = true
    await rename(tmpPath, finalPath)
    artifactRenamed = true
    await syncDirectory(backupDir)
  } catch (error) {
    await rm(sidecarTmp, { force: true }).catch(() => {})
    if (sidecarRenamed) await rm(sidecarPath, { force: true }).catch(() => {})
    if (artifactRenamed) await rm(finalPath, { force: true }).catch(() => {})
    throw error
  }
  return { path: finalPath, sidecarPath }
}

/** Every artifact the runner may have written, encrypted or not. */
export const ARTIFACT_FILE = /^openflare-backup-.*\.tar\.gz(?:\.age)?$/
/** Job kinds the plane may enqueue and the runner may execute. */
export const JOB_KINDS = ['manual', 'scheduled', 'pre-upgrade']
/** Job id carried in an artifact filename (retention → row deletion). */
export const ARTIFACT_JOB_ID =
  /-(?:manual|scheduled|pre-upgrade)-([0-9a-f]{26})\.tar\.gz(?:\.age)?$/
/**
 * The plane generates backup job ids as 26 lowercase hex characters
 * (`randomBytes(13).toString('hex')`). The runner turns the claimed id into
 * path components, so anything outside that shape is a hostile or broken
 * peer, never a job to execute.
 */
export const JOB_ID = /^[0-9a-f]{26}$/

const JOB_KIND_SET = new Set(JOB_KINDS)

/**
 * Whether a claimed job is safe to execute. Both fields are peer-supplied
 * and reach filesystem paths and plane URLs, so the runner accepts only the
 * exact shape the plane itself produces.
 */
export function isExecutableJob(job) {
  return (
    typeof job?.id === 'string' &&
    JOB_ID.test(job.id) &&
    typeof job.kind === 'string' &&
    JOB_KIND_SET.has(job.kind)
  )
}

/**
 * Refuse a job whose id or kind is outside the plane's contract. Throwing
 * before any filesystem call keeps a compromised plane from choosing what
 * the runner removes, creates or overwrites. The message names the rule, not
 * the rejected value, so a hostile id cannot inject into the runner log.
 */
export function assertExecutableJob({ id, kind }) {
  if (typeof id !== 'string' || !JOB_ID.test(id)) {
    throw new Error('refusing backup job: id is not 26 lowercase hex characters')
  }
  if (typeof kind !== 'string' || !JOB_KIND_SET.has(kind)) {
    throw new Error('refusing backup job: kind is not manual, scheduled or pre-upgrade')
  }
}

const ageArgs = (recipients, output) => [
  '--encrypt',
  ...recipients.flatMap((r) => ['--recipient', r]),
  '--output',
  output,
]

/** Escape a literal directory name for GNU tar's `--transform` regex. */
const tarRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Sources streamed directly from their read-only mounts into the archive.
 * The staging directory used to `cp -a` all three trees, which required about
 * 2x the data size in free scratch space and delayed the backup while copying
 * content-addressed bundles that rarely change.
 *
 * The archive names stay `bundles/`, `assets/`, `state/` for restore
 * compatibility. GNU tar's `--transform` renames each source in place; the
 * read-only mounts are never copied or mutated.
 */
export const backupSources = (config) => {
  const stateParent = dirname(config.stateDir)
  return [
    { parent: '/', base: 'bundles-ro', name: 'bundles' },
    { parent: '/', base: 'assets-ro', name: 'assets' },
    { parent: stateParent, base: basename(config.stateDir), name: 'state' },
  ]
}

/** `tar -czf <output> -C <parent> <base>` per existing source, with exact
 * path-prefix transforms when the archive name differs. Missing sources are
 * skipped, matching the old copy loop's "empty or absent is not a failure"
 * behaviour. */
export function tarSourceArgs(sources, output = '-') {
  const args = ['-czf', output]
  for (const source of sources) {
    if (!existsSync(join(source.parent, source.base))) continue
    args.push('-C', source.parent)
    // GNU tar applies every --transform to every member, so each rule is
    // anchored to the whole first path component: a state dir called
    // `plane` must not rename `plane.pgdump`.
    if (source.name !== source.base) {
      const base = tarRegex(source.base)
      args.push('--transform', `s,^${base}$,${source.name},`)
      args.push('--transform', `s,^${base}/,${source.name}/,`)
    }
    args.push(source.base)
  }
  return args
}

/** Everything the archive carries: the pg dump and manifest written to the
 * job's work dir, then the streamed data trees. */
export const archiveSources = (work, config) => [
  { parent: work, base: 'plane.pgdump', name: 'plane.pgdump' },
  { parent: work, base: 'manifest.json', name: 'manifest.json' },
  ...backupSources(config),
]

/** tar|gzip the sources straight into `output` — created 0600 from its
 * first byte, see privateCreateArgs. Cancellation and the deadline share
 * the pipeline termination sequence: SIGTERM, SIGKILL after a grace, then a
 * bounded wait for the corpse before staging files are removed. */
export function packPlaintext({
  sources,
  output,
  timeoutMs = BACKUP_ARCHIVE_TIMEOUT_DEFAULT_MS,
  signal,
}) {
  const timeout = validChildTimeout(timeoutMs, 'archive timeout')
  return runProcess('sh', privateCreateArgs('tar', tarSourceArgs(sources, output)), {
    label: 'tar',
    timeoutMs: timeout,
    signal,
  })
}

/**
 * Run `tar -czf - …` into `age -r … -o out` without a shell pipeline: the
 * plaintext archive exists only as a pipe, never as a file on the backup
 * volume. Both exit codes must be zero — a tar failure that still let age
 * seal a truncated stream would otherwise pass as a good backup.
 */
export function packEncrypted({
  dir,
  sources,
  output,
  recipients,
  ageBin = 'age',
  timeoutMs = BACKUP_ARCHIVE_TIMEOUT_DEFAULT_MS,
  signal,
}) {
  const timeout = validChildTimeout(timeoutMs, 'archive timeout')
  const label = 'backup archive'
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancellationError(label, signal))
      return
    }
    const tarArgs = sources ? tarSourceArgs(sources) : ['-czf', '-', '-C', dir, '.']
    const tar = spawnProcess('tar', tarArgs)
    // age creates the output itself; the wrapper is what makes the first
    // bytes land under a restrictive umask (see privateCreateArgs).
    const age = spawnProcess('sh', privateCreateArgs(ageBin, ageArgs(recipients, output)), {
      stdio: ['pipe', 'ignore', 'pipe'],
    })
    tar.child.stdout.pipe(age.child.stdin)
    // age dying first makes the pipe write fail; the exit code reports why.
    age.child.stdin.on('error', () => {})

    const states = [tar, age]
    let failure = null
    let settled = false
    let terminating = null
    let removeAbortListener = () => {}

    // Timeout and cancellation errors otherwise say nothing about where the
    // pipeline stopped; the tails are capped at capture time, so attaching
    // them costs nothing. A tar tail full of per-file warnings is exactly
    // what identifies the mount or object the run wedged on.
    const stderrTails = () => {
      const parts = []
      for (const [name, state] of [
        ['tar', tar],
        ['age', age],
      ]) {
        const tail = state.stderr.trim().slice(0, 250)
        if (tail) parts.push(`${name}: ${tail}`)
      }
      return parts.join('; ')
    }

    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      removeAbortListener()
      error ? reject(error) : resolve()
    }

    // First failure, the deadline and external cancellation all end the same
    // way: the pipeline is terminated as one unit — SIGTERM, SIGKILL after a
    // grace, then a bounded wait for the corpses — so a survivor cannot hold
    // the backup volume open while staging files are removed. The reported
    // reason stays the original failure where there is one.
    const terminate = () => {
      if (!terminating) {
        terminating = terminateProcesses(states).then((result) =>
          drainPipes(states).then(() => result)
        )
      }
      return terminating
    }

    // Neither child nor a read-only mount may hold the single-flight runner
    // forever. Settlement keys on process exit rather than stream close: a
    // descendant holding the inherited pipes (or a child stuck in an
    // uninterruptible read) can delay close even after SIGKILL reaches the
    // direct child, so close is only a bounded diagnostic drain afterwards.
    const timer = setTimeout(() => {
      void terminate().then((result) => {
        finish(
          failure ??
            new ProcessTimeoutError(label, timeout, {
              stderr: stderrTails(),
              reaped: result.reaped,
            })
        )
      })
    }, timeout)
    timer.unref?.()

    if (signal) {
      const onAbort = () => {
        void terminate().then((result) => {
          finish(cancellationError(label, signal, { reaped: result.reaped, stderr: stderrTails() }))
        })
      }
      removeAbortListener = () => signal.removeEventListener('abort', onAbort)
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    let cleanExits = 0
    for (const [name, state] of [
      ['tar', tar],
      ['age', age],
    ]) {
      state.done.then((done) => {
        // Once termination starts, further exits are its consequence, not
        // new information: the timeout/cancellation/first-failure chain that
        // started it owns the final error.
        if (settled || terminating) return
        let childError = null
        if (done.type === 'error') {
          childError = new Error(`${name === 'age' ? ageBin : 'tar'}: ${done.error.message}`)
        } else if (done.code !== 0) {
          childError = new Error(
            `${name} exited ${done.code ?? done.signal}: ${
              state.stderr.trim().slice(0, 500) || 'no output'
            }`
          )
        }
        if (childError) {
          failure ??= childError
          void terminate().then(() => finish(failure))
          return
        }
        cleanExits += 1
        if (cleanExits === 2) finish(null)
      })
    }
  })
}

/**
 * Prove at startup that age exists and accepts every configured recipient,
 * so a typo surfaces in the service log immediately instead of as a failed
 * backup a day later. Encrypts an empty input to /dev/null.
 */
export function checkAgeRecipients({ recipients, ageBin = 'age' }) {
  return new Promise((resolve, reject) => {
    const age = spawn(ageBin, ageArgs(recipients, '/dev/null'), {
      stdio: ['pipe', 'ignore', 'pipe'],
    })
    let err = ''
    age.stderr.on('data', (c) => (err = appendStderrTail(err, c)))
    // ending the pipe of an age that never started (or died at once) errors;
    // the 'error'/'close' handlers below carry the real reason.
    age.stdin.on('error', () => {})
    age.on('error', (error) => reject(new Error(`${ageBin}: ${error.message}`)))
    age.on('close', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`age rejected the recipients: ${err.trim().slice(0, 500)}`))
    )
    age.stdin.end()
  })
}

/**
 * @param {object} opts
 * @param {import('./config.mjs').config} opts.config — hmm jsdoc-free zone; see config.mjs
 */
export async function executeBackup({ config, kind, jobId, logger = console, signal }) {
  // Defense in depth: poll.mjs refuses a malformed claim before execution, and
  // this function refuses it again so no other caller can reach the paths
  // below with a peer-chosen string. Both values become path components.
  assertExecutableJob({ id: jobId, kind })
  throwIfAborted(signal)
  // Fail before pg_dump, staging or tar: the startup check already refuses a
  // runner without an encryption policy, but a job must never write a
  // plaintext artifact even if it is handed a stale or hand-built config.
  const refusal = backupEncryptionRefusal(config)
  if (refusal) throw new Error(`refusing to write a plaintext backup: ${refusal}`)

  // The staging dir name is a local random value, never the plane job id, so
  // the id selects nothing on disk even when it passes validation.
  const work = join(config.backupDir, `.work-${randomUUID()}`)
  await rm(work, { recursive: true, force: true })
  await mkdir(work, { recursive: true, mode: 0o700 })
  const started = new Date()
  // lastProgressAt records only observed dump/archive bytes or completed
  // pipeline steps — never heartbeat liveness. A wedged job heartbeats
  // perfectly; this clock is what actually says the work stopped moving.
  let lastProgressAt = started.getTime()
  const markProgress = () => {
    lastProgressAt = Date.now()
  }
  // The master deadline covers every phase of the local pipeline, including
  // the ones no child timeout can reach (checksum, publish). It fires into
  // the same abort channel as external cancellation — confirmed lease loss —
  // so both end the job through the one terminate/kill/reap/cleanup path.
  // jobAbort rather than the caller's signal owns the fan-out because the
  // deadline is this job's own cancellation source.
  const jobTimeoutMs = validChildTimeout(
    config.jobTimeoutMs ?? BACKUP_JOB_TIMEOUT_DEFAULT_MS,
    'backup job timeout'
  )
  const jobAbort = new AbortController()
  const forwardAbort = () => jobAbort.abort(signal.reason)
  if (signal) {
    if (signal.aborted) jobAbort.abort(signal.reason)
    else signal.addEventListener('abort', forwardAbort, { once: true })
  }
  const jobTimer = setTimeout(() => {
    jobAbort.abort(backupJobTimeoutError(jobTimeoutMs, lastProgressAt))
  }, jobTimeoutMs)
  jobTimer.unref?.()
  let tmpPath = null
  try {
    // 1. database dump — custom format, the restore-flexible one. pg_dump
    //    connects over TCP with the same credentials the plane uses; the
    //    dump is one consistent snapshot because pg_dump runs in a single
    //    repeatable-read transaction by construction. Connect and lock
    //    acquisition carry their own fast-fail budgets inside the overall
    //    dump deadline: a connect is a network operation measured in seconds
    //    and a lock wait means another transaction holds the schema, so
    //    neither may burn the whole dump budget doing nothing.
    logger.log(`[backup-runner] job ${jobId}: pg_dump ${config.pg.database}`)
    const dumpPath = join(work, 'plane.pgdump')
    const connectTimeoutSeconds = Math.ceil(
      validChildTimeout(
        config.pgConnectTimeoutMs ?? BACKUP_PG_CONNECT_TIMEOUT_DEFAULT_MS,
        'pg_dump connect timeout'
      ) / 1000
    )
    const lockTimeoutMs = validChildTimeout(
      config.pgLockTimeoutMs ?? BACKUP_PG_LOCK_TIMEOUT_DEFAULT_MS,
      'pg_dump lock wait timeout'
    )
    const stopDumpWatch = watchFileProgress(dumpPath, markProgress)
    try {
      await runProcess(
        'pg_dump',
        [
          '--format=custom',
          '--no-owner',
          '--no-privileges',
          `--file=${dumpPath}`,
          `--host=${config.pg.host}`,
          `--port=${config.pg.port}`,
          `--username=${config.pg.user}`,
          `--dbname=${config.pg.database}`,
          `--lock-wait-timeout=${lockTimeoutMs}`,
        ],
        {
          env: pgDumpEnv(config, connectTimeoutSeconds),
          label: 'pg_dump',
          timeoutMs: validChildTimeout(
            config.pgDumpTimeoutMs ?? BACKUP_PG_DUMP_TIMEOUT_DEFAULT_MS,
            'pg_dump timeout'
          ),
          signal: jobAbort.signal,
        }
      )
    } finally {
      stopDumpWatch()
    }
    markProgress()
    throwIfAborted(jobAbort.signal)

    // 2. The data trees are streamed from their read-only mounts at pack
    //    time, not copied into staging. The only files that need scratch are
    //    the pg dump and the manifest, so a backup no longer needs roughly
    //    2x the installation size in free space.
    const sources = archiveSources(work, config)
    for (const source of backupSources(config)) {
      if (existsSync(join(source.parent, source.base))) continue
      logger.log(
        `[backup-runner] job ${jobId}: ${join(source.parent, source.base)} empty or absent`
      )
      // Keep the restore contract stable: a fresh install still gets an
      // empty `bundles/`, `assets/` or `state/` directory in the archive.
      const empty = join(work, source.name)
      await mkdir(empty, { recursive: true })
      const at = sources.findIndex((s) => s.name === source.name)
      sources[at] = { parent: work, base: source.name, name: source.name }
    }

    // 3. manifest before packing so the archive carries its own description
    const manifest = {
      format: 1,
      jobId,
      kind,
      startedAt: started.toISOString(),
      database: config.pg.database,
      entries: ['plane.pgdump', 'manifest.json', 'bundles', 'assets', 'state'],
    }
    await writeFile(join(work, 'manifest.json'), JSON.stringify(manifest, null, 2))

    // 4. pack. tar+gzip through the system binaries; the output lands at a
    //    tmp name first and renames into place so a crash never leaves a
    //    half-written artifact at the final path.
    //    Encrypted, tar streams straight into age — the plaintext archive
    //    never touches the backup volume.
    const recipients = config.ageRecipients ?? []
    const encrypted = recipients.length > 0
    const file = artifactName(kind, jobId, started, { encrypted })
    const finalPath = join(config.backupDir, file)
    tmpPath = `${finalPath}.tmp`
    throwIfAborted(jobAbort.signal)
    const stopArtifactWatch = watchFileProgress(tmpPath, markProgress)
    try {
      if (encrypted) {
        await packEncrypted({
          sources,
          output: tmpPath,
          recipients,
          ageBin: config.ageBin,
          timeoutMs: config.archiveTimeoutMs ?? BACKUP_ARCHIVE_TIMEOUT_DEFAULT_MS,
          signal: jobAbort.signal,
        })
      } else {
        await packPlaintext({
          sources,
          output: tmpPath,
          timeoutMs: config.archiveTimeoutMs ?? BACKUP_ARCHIVE_TIMEOUT_DEFAULT_MS,
          signal: jobAbort.signal,
        })
      }
    } finally {
      stopArtifactWatch()
    }
    markProgress()
    throwIfAborted(jobAbort.signal)
    await raceAbort(shareArtifactWithReader(tmpPath, config.artifactGid ?? null), jobAbort.signal)
    const bytes = (await raceAbort(stat(tmpPath), jobAbort.signal)).size
    const sha256 = await sha256File(tmpPath, markProgress, jobAbort.signal)
    throwIfAborted(jobAbort.signal)
    await raceAbort(
      publishArtifact({ backupDir: config.backupDir, file, tmpPath, sha256 }),
      jobAbort.signal
    )
    await rm(work, { recursive: true, force: true })
    logger.log(
      `[backup-runner] job ${jobId}: artifact ${file} (${bytes} bytes${encrypted ? ', age-encrypted' : ', NOT encrypted'})`
    )
    return { file, bytes, sha256 }
  } catch (error) {
    await rm(work, { recursive: true, force: true }).catch(() => {})
    // A half-written <artifact>.tmp is invisible to retention (ARTIFACT_FILE
    // never matches it) and, unencrypted, holds every secret: drop it.
    if (tmpPath) await rm(tmpPath, { force: true }).catch(() => {})
    throw annotateProgress(error, lastProgressAt)
  } finally {
    clearTimeout(jobTimer)
    if (signal) signal.removeEventListener('abort', forwardAbort)
  }
}

/**
 * Read-only retention selection over local artifact files. An artifact is a
 * victim when it falls outside the newest `retentionCount` OR is older than
 * `retentionDays` (0 = no age rule) — either rule is enough — but the newest
 * artifact is never selected: whatever the settings, one restore point always
 * survives. Only successful jobs write artifacts, so "newest file" is
 * "newest successful backup".
 */
export async function retentionVictims({
  backupDir,
  retentionCount,
  retentionDays = 0,
  now = Date.now(),
}) {
  const entries = await readdir(backupDir)
  const artifacts = []
  for (const name of entries) {
    if (!ARTIFACT_FILE.test(name)) continue
    const s = await stat(join(backupDir, name)).catch(() => null)
    if (s?.isFile()) artifacts.push({ name, mtimeMs: s.mtimeMs })
  }
  // Filename timestamps sort lexicographically already, but mtime is the
  // honest ordering when files were restored/copied around.
  artifacts.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const cutoff = retentionDays > 0 ? now - retentionDays * 86_400_000 : -Infinity
  const victims = []
  for (const [index, victim] of artifacts.entries()) {
    if (index === 0) continue
    if (index < retentionCount && victim.mtimeMs >= cutoff) continue
    victims.push(victim.name)
  }
  return victims
}

/** Idempotently remove one artifact and its checksum sidecar from the local dir. */
export async function removeLocalArtifact({ backupDir, name }) {
  await rm(join(backupDir, name), { force: true })
  await rm(join(backupDir, checksumSidecarName(name)), { force: true })
}

/**
 * Retention sweep over local artifact files. Returns the pruned filenames;
 * the caller drops their plane rows and offsite copies. New orchestration
 * should use retentionVictims plus removeLocalArtifact so the destructive
 * local step can be ordered after confirmed offsite deletion.
 */
export async function sweepRetention({
  backupDir,
  retentionCount,
  retentionDays = 0,
  now = Date.now(),
  logger = console,
}) {
  const entries = await readdir(backupDir)
  const pruned = await retentionVictims({ backupDir, retentionCount, retentionDays, now })
  for (const victim of pruned) {
    await removeLocalArtifact({ backupDir, name: victim })
    logger.log(`[backup-runner] retention pruned ${victim}`)
  }
  await sweepStale({ backupDir, entries })
  return pruned
}

/**
 * Remove `.tmp` artifacts and `.work-*` staging dirs left by an interrupted
 * run. They are never valid artifacts and the staging dir holds plaintext
 * state (secrets), so this runs at startup as well as after every job —
 * a runner that keeps failing must not keep a plaintext copy around.
 * Checksum sidecars whose artifact is gone (crash between the two renames)
 * are dropped too.
 * Only safe while no job runs (the runner executes one job at a time).
 */
export async function sweepStale({ backupDir, entries }) {
  for (const name of entries ?? (await readdir(backupDir))) {
    if (name.endsWith('.tmp') || name.startsWith('.work-')) {
      await rm(join(backupDir, name), { recursive: true, force: true }).catch(() => {})
    } else if (name.endsWith('.sha256') && ARTIFACT_FILE.test(name.slice(0, -'.sha256'.length))) {
      const artifact = await stat(join(backupDir, name.slice(0, -'.sha256'.length))).catch(
        () => null
      )
      if (!artifact) await rm(join(backupDir, name), { force: true }).catch(() => {})
    }
  }
}
