#!/usr/bin/env node
/** Entrypoint of the detached updater self-refresh helper container.
 *
 *  This module ships inside the updater image and is executed with
 *  `docker run --entrypoint node <self-image> /app/lib/selfRefreshHelper.mjs`
 *  — outside the compose project, so the updater can survive its own
 *  recreation. It performs exactly one fixed operation: the compose recreate
 *  of the updater service described by OPENFLARE_SELF_REFRESH_COMPOSE_ARGS
 *  (a JSON argv array), then writes a completion marker JSON into the shared
 *  updater-state volume so the next updater process can honestly report
 *  whether the handoff worked. The marker is written on success AND failure;
 *  only a helper that never runs at all leaves no evidence, which the
 *  evaluating updater surfaces as 'missing' after a generous window. */
import { spawnSync } from 'node:child_process'
import { renameSync, writeFileSync } from 'node:fs'
import { SELF_REFRESH_COMPOSE_TIMEOUT_MS } from './selfRefresh.mjs'

const markerPath = process.env.OPENFLARE_SELF_REFRESH_MARKER ?? null
const jobId = process.env.OPENFLARE_SELF_REFRESH_JOB_ID ?? null
const startedAt = new Date().toISOString()

let composeArgs = null
try {
  const parsed = JSON.parse(process.env.OPENFLARE_SELF_REFRESH_COMPOSE_ARGS ?? '')
  if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((a) => typeof a === 'string')) {
    composeArgs = parsed
  }
} catch {
  // handled below
}

let marker
if (!composeArgs) {
  marker = {
    jobId,
    ok: false,
    exitCode: null,
    signal: null,
    error: 'OPENFLARE_SELF_REFRESH_COMPOSE_ARGS is missing or invalid; the recreate never ran',
    output: '',
    startedAt,
    finishedAt: new Date().toISOString(),
  }
} else {
  const result = spawnSync('docker', composeArgs, {
    encoding: 'utf8',
    timeout: SELF_REFRESH_COMPOSE_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  })
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.slice(-4000)
  marker = {
    jobId,
    ok: !result.error && result.status === 0,
    exitCode: typeof result.status === 'number' ? result.status : null,
    signal: result.signal ?? null,
    error: result.error ? String(result.error.message ?? result.error) : null,
    output,
    startedAt,
    finishedAt: new Date().toISOString(),
  }
}

if (markerPath) {
  try {
    const tmp = `${markerPath}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, markerPath)
  } catch (error) {
    // A marker that cannot be written is indistinguishable from a helper that
    // never ran; the evaluating updater surfaces it as 'missing'. Tell the
    // container log at least.
    process.stderr.write(
      `self-refresh completion marker could not be written: ${error instanceof Error ? error.message : String(error)}\n`
    )
  }
}

process.exit(marker.ok ? 0 : 1)
