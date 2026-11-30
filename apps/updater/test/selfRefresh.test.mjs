import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  evaluateSelfRefresh,
  selfRefreshMarkerName,
  SELF_REFRESH_GRACE_MS,
} from '../lib/selfRefresh.mjs'

const helperPath = fileURLToPath(new URL('../lib/selfRefreshHelper.mjs', import.meta.url))

async function withMarker(dir, content) {
  const file = join(dir, selfRefreshMarkerName('jobabc'))
  if (content !== null) await writeFile(file, content, { mode: 0o600 })
  return file
}

test('evaluateSelfRefresh reports verified when the helper marker says ok', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-selfrefresh-'))
  try {
    const markerFile = await withMarker(
      dir,
      `${JSON.stringify({ jobId: 'jobabc', ok: true, exitCode: 0, finishedAt: '2025-01-01T00:01:00.000Z' })}\n`
    )
    const result = await evaluateSelfRefresh({
      state: 'pending',
      markerFile,
      startedAt: '2025-01-01T00:00:00.000Z',
    })
    assert.equal(result.state, 'verified')
    assert.equal(result.finishedAt, '2025-01-01T00:01:00.000Z')
    assert.match(result.summary, /verified/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('evaluateSelfRefresh reports failed with evidence when the helper marker is not ok', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-selfrefresh-'))
  try {
    const markerFile = await withMarker(
      dir,
      JSON.stringify({
        jobId: 'jobabc',
        ok: false,
        exitCode: 1,
        output: 'container create failed: conflict',
        finishedAt: '2025-01-01T00:01:00.000Z',
      })
    )
    const result = await evaluateSelfRefresh({
      state: 'pending',
      markerFile,
      startedAt: '2025-01-01T00:00:00.000Z',
    })
    assert.equal(result.state, 'failed')
    assert.equal(result.exitCode, 1)
    assert.match(result.output, /conflict/)
    assert.match(result.summary, /recreate the updater service manually/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('evaluateSelfRefresh treats a corrupt marker as failed verification, honestly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-selfrefresh-'))
  try {
    const markerFile = await withMarker(dir, '{not json')
    const result = await evaluateSelfRefresh({
      state: 'pending',
      markerFile,
      startedAt: '2025-01-01T00:00:00.000Z',
    })
    assert.equal(result.state, 'failed')
    assert.match(result.error, /corrupt/)
    assert.match(result.error, /unknown/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('evaluateSelfRefresh is pending inside the grace window and missing after it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-selfrefresh-'))
  try {
    const markerFile = await withMarker(dir, null)
    const startedAt = '2025-01-01T00:00:00.000Z'
    const within = await evaluateSelfRefresh(
      { state: 'pending', markerFile, startedAt },
      { now: Date.parse(startedAt) + SELF_REFRESH_GRACE_MS - 1000 }
    )
    assert.equal(within.state, 'pending')
    const after = await evaluateSelfRefresh(
      { state: 'pending', markerFile, startedAt },
      { now: Date.parse(startedAt) + SELF_REFRESH_GRACE_MS + 1000 }
    )
    assert.equal(after.state, 'missing')
    assert.match(after.summary, /unverified/)
    assert.match(after.summary, /manually/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('evaluateSelfRefresh passes start-failed through and ignores empty input', async () => {
  assert.equal(await evaluateSelfRefresh(null), null)
  const result = await evaluateSelfRefresh({
    state: 'start-failed',
    error: 'daemon gone',
    startedAt: '2025-01-01T00:00:00.000Z',
  })
  assert.equal(result.state, 'start-failed')
  assert.equal(result.error, 'daemon gone')
  assert.match(result.summary, /never started/)
})

/** Run the real helper module with a fake `docker` binary on PATH, the same
 *  way the detached container would. This is the honest end of the contract:
 *  whatever compose answers, the marker must tell it. */
async function runHelper({ dockerScript, env = {} }) {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-selfrefresh-helper-'))
  const binDir = join(dir, 'bin')
  await mkdir(binDir)
  const dockerPath = join(binDir, 'docker')
  await writeFile(dockerPath, dockerScript, { mode: 0o755 })
  await chmod(dockerPath, 0o755)
  const markerFile = join(dir, 'marker.json')
  const result = spawnSync(process.execPath, [helperPath], {
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      OPENFLARE_SELF_REFRESH_MARKER: markerFile,
      OPENFLARE_SELF_REFRESH_JOB_ID: 'jobabc',
      OPENFLARE_SELF_REFRESH_COMPOSE_ARGS: JSON.stringify(['compose', 'up', '-d', 'updater']),
      ...env,
    },
    encoding: 'utf8',
  })
  let marker = null
  try {
    marker = JSON.parse(await readFile(markerFile, 'utf8'))
  } catch {
    marker = null
  }
  return { result, marker, dir }
}

test('the helper writes a success marker when the recreate succeeds', async () => {
  const { result, marker, dir } = await runHelper({
    dockerScript: '#!/bin/sh\necho "container updater started"\nexit 0\n',
  })
  try {
    assert.equal(result.status, 0, `helper exits zero: ${result.stderr}`)
    assert.ok(marker, 'marker file exists')
    assert.equal(marker.ok, true)
    assert.equal(marker.exitCode, 0)
    assert.equal(marker.jobId, 'jobabc')
    assert.match(marker.output, /updater started/)
    assert.ok(marker.startedAt && marker.finishedAt)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the helper writes a failure marker — with output — when the recreate fails', async () => {
  const { result, marker, dir } = await runHelper({
    dockerScript: '#!/bin/sh\necho "no such service: updater" >&2\nexit 1\n',
  })
  try {
    assert.equal(result.status, 1)
    assert.ok(marker, 'failure is evidenced too, not just success')
    assert.equal(marker.ok, false)
    assert.equal(marker.exitCode, 1)
    assert.match(marker.output, /no such service/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the helper evidence is honest even when its configuration is broken', async () => {
  const { result, marker, dir } = await runHelper({
    dockerScript: '#!/bin/sh\nexit 0\n',
    env: { OPENFLARE_SELF_REFRESH_COMPOSE_ARGS: 'not json' },
  })
  try {
    assert.equal(result.status, 1)
    assert.ok(marker)
    assert.equal(marker.ok, false)
    assert.match(marker.error, /COMPOSE_ARGS/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
