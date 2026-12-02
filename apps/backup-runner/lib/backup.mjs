import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readdir, stat, writeFile, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/**
 * Backup execution. The artifact is one gzipped tar:
 *   plane.pgdump   — pg_dump custom format of the control-plane database
 *   bundles/       — content-addressed worker bundle store (restore must
 *                    serve existing worker code without re-upload)
 *   assets/        — content-addressed asset store, same reasoning
 *   state/         — installer state: env file, secrets, rendered configs;
 *                    the irreplaceable cryptographic identity of the install
 *   manifest.json  — what/when/how, so a restore knows what it is holding
 * External binaries do the heavy lifting (pg_dump, tar): they are pinned in
 * the image, and orchestrating them beats reimplementing their formats.
 */

const sha256File = (path) =>
  new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(path)
      .on('data', (c) => hash.update(c))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject)
  })

/** Artifact filename: sortable timestamp + kind + job id, flat in the dir. */
export function artifactName(kind, jobId, now = new Date()) {
  const ts = now.toISOString().replace(/[:.]/g, '-')
  return `openflare-backup-${ts}-${kind}-${jobId}.tar.gz`
}

/**
 * @param {object} opts
 * @param {import('./config.mjs').config} opts.config — hmm jsdoc-free zone; see config.mjs
 */
export async function executeBackup({ config, kind, jobId, logger = console }) {
  const work = join(config.backupDir, `.work-${jobId}`)
  await rm(work, { recursive: true, force: true })
  await mkdir(work, { recursive: true })
  const started = new Date()
  try {
    // 1. database dump — custom format, the restore-flexible one. pg_dump
    //    connects over TCP with the same credentials the plane uses; the
    //    dump is one consistent snapshot because pg_dump runs in a single
    //    repeatable-read transaction by construction.
    logger.log(`[backup-runner] job ${jobId}: pg_dump ${config.pg.database}`)
    await run(
      'pg_dump',
      [
        '--format=custom',
        '--no-owner',
        '--no-privileges',
        `--file=${join(work, 'plane.pgdump')}`,
        `--host=${config.pg.host}`,
        `--port=${config.pg.port}`,
        `--username=${config.pg.user}`,
        `--dbname=${config.pg.database}`,
      ],
      {
        env: { ...process.env, PGPASSWORD: config.pg.password },
        maxBuffer: 8 * 1024 * 1024,
      }
    )

    // 2. copy the data inputs into the staging tree. cp -a preserves the
    //    content-addressed layout exactly; the sources are read-only mounts
    //    so a copy (not a move) is the only option anyway.
    for (const [src, dest] of [
      ['/bundles-ro', 'bundles'],
      ['/assets-ro', 'assets'],
      [config.stateDir, 'state'],
    ]) {
      try {
        await run('cp', ['-a', `${src}/.`, join(work, dest)], { maxBuffer: 1024 * 1024 })
      } catch (error) {
        // An empty or missing source dir is not a failure: fresh installs
        // have no bundles yet, and older layouts lack the asset volume.
        await mkdir(join(work, dest), { recursive: true })
        logger.log(
          `[backup-runner] job ${jobId}: ${src} empty or absent (${error.message.split('\n')[0]})`
        )
      }
    }

    // 3. manifest before packing so the archive carries its own description
    const manifest = {
      format: 1,
      jobId,
      kind,
      startedAt: started.toISOString(),
      database: config.pg.database,
      entries: ['plane.pgdump', 'bundles', 'assets', 'state'],
    }
    await writeFile(join(work, 'manifest.json'), JSON.stringify(manifest, null, 2))

    // 4. pack. tar+gzip through the system binaries; the output lands at a
    //    tmp name first and renames into place so a crash never leaves a
    //    half-written artifact at the final path.
    const file = artifactName(kind, jobId, started)
    const finalPath = join(config.backupDir, file)
    const tmpPath = `${finalPath}.tmp`
    await run('tar', ['-czf', tmpPath, '-C', work, '.'], { maxBuffer: 1024 * 1024 })
    const bytes = (await stat(tmpPath)).size
    const sha256 = await sha256File(tmpPath)
    await run('mv', [tmpPath, finalPath])
    await rm(work, { recursive: true, force: true })
    logger.log(`[backup-runner] job ${jobId}: artifact ${file} (${bytes} bytes)`)
    return { file, bytes, sha256 }
  } catch (error) {
    await rm(work, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

/**
 * Retention sweep: keep the newest `retentionCount` artifact files, unlink
 * the rest. Returns the pruned filenames. Failure rows without artifacts
 * are the plane's business — this sweep is file-oriented because files are
 * what cost storage; the runner reports the prune so rows drop with them.
 */
export async function sweepRetention({ backupDir, retentionCount, logger = console }) {
  const entries = await readdir(backupDir)
  const artifacts = []
  for (const name of entries) {
    if (!/^openflare-backup-.*\.tar\.gz$/.test(name)) continue
    const s = await stat(join(backupDir, name)).catch(() => null)
    if (s?.isFile()) artifacts.push({ name, mtimeMs: s.mtimeMs })
  }
  // Filename timestamps sort lexicographically already, but mtime is the
  // honest ordering when files were restored/copied around.
  artifacts.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const pruned = []
  for (const victim of artifacts.slice(retentionCount)) {
    await unlink(join(backupDir, victim.name))
    pruned.push(victim.name)
    logger.log(`[backup-runner] retention pruned ${victim.name}`)
  }
  // Stale tmp/work dirs from interrupted runs clean up here too — they can
  // never be valid artifacts.
  for (const name of entries) {
    if (name.endsWith('.tmp') || name.startsWith('.work-')) {
      await rm(join(backupDir, name), { recursive: true, force: true }).catch(() => {})
    }
  }
  return pruned
}
