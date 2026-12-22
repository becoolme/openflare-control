import { copyFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const CHAIN_RUNNER_SOURCE = fileURLToPath(new URL('./chain-update-runner.mjs', import.meta.url))

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

async function waitFor(fn, label, timeoutMs = 180_000, intervalMs = 1_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await sleep(intervalMs)
  }
  throw new Error(`${label} timed out${last ? `: ${last.message}` : ''}`)
}

async function waitForUpdaterApi(deployment, targetVersion) {
  await waitFor(
    () => deployment.updaterApi('GET', '/v1/status').status === 200,
    `updater api before update to ${targetVersion}`,
    120_000,
    1_000
  )
}

async function waitForUpdaterSelfRefresh(deployment, job, targetVersion) {
  const refresh = await waitFor(
    async () => {
      const result = deployment.updaterApi('GET', '/v1/status')
      if (result.status !== 200) throw new Error(`status poll ${result.status}: ${result.text}`)
      const current = result.json?.data?.updaterSelfRefresh
      if (!current || current.jobId !== job.id || current.state === 'pending') return null
      return current
    },
    `updater self-refresh for ${targetVersion}`,
    7 * 60_000,
    2_000
  )
  if (refresh.state !== 'verified') {
    throw new Error(
      `updater self-refresh after ${targetVersion} ended ${refresh.state}: ${refresh.error ?? refresh.summary ?? 'no detail'}`
    )
  }
  process.stdout.write(`upgrade e2e: updater self-refresh to ${targetVersion} verified\n`)
}

async function waitForUpdateJob(
  deployment,
  jobId,
  targetVersion,
  { composeWaitSeconds, planePort }
) {
  const job = await waitFor(
    async () => {
      const result = deployment.updaterApi('GET', `/v1/jobs/${jobId}`)
      if (result.status !== 200) throw new Error(`job poll ${result.status}: ${result.text}`)
      const current = result.json?.data?.job
      if (!current) throw new Error('job poll returned no job')
      if (current.status === 'QUEUED' || current.status === 'RUNNING') return null
      return current
    },
    `updater job for ${targetVersion} terminal`,
    20 * 60_000,
    5_000
  )
  process.stdout.write(
    `upgrade e2e: updater job ${job.id} ${job.status} step=${job.step}${job.error ? ` error=${job.error}` : ''}\n`
  )

  const updateSucceeded = job.status === 'SUCCEEDED'
  if (updateSucceeded) await waitForUpdaterSelfRefresh(deployment, job, targetVersion)
  try {
    await deployment.waitHealthy(updateSucceeded ? composeWaitSeconds * 1000 : 120_000, {
      afterDeploy: true,
    })
  } catch (error) {
    if (!updateSucceeded) {
      throw new Error(
        `updater job to ${targetVersion} ended ${job.status} and rollback health did not converge: ${error.message}\n\n${deployment.logsTail(120)}`,
        { cause: error }
      )
    }
    throw error
  }
  await waitFor(
    async () => (await fetch(`http://127.0.0.1:${planePort}/healthz`)).ok,
    `plane health after update to ${targetVersion}`,
    180_000
  )
  return job
}

export async function runUpdaterUpdate(deployment, targetVersion, options) {
  await waitForUpdaterApi(deployment, targetVersion)
  process.stdout.write(`upgrade e2e: requesting updater upgrade to ${targetVersion}\n`)
  const started = deployment.updaterApi('POST', '/v1/update', {
    targetVersion,
    confirmTarget: targetVersion,
  })
  if (started.status !== 202) {
    throw new Error(`update request to ${targetVersion} failed: ${started.status} ${started.text}`)
  }
  const jobId = started.json?.data?.job?.id
  if (!jobId) throw new Error(`update response to ${targetVersion} has no job id: ${started.text}`)
  process.stdout.write(`upgrade e2e: updater job ${jobId}\n`)
  return waitForUpdateJob(deployment, jobId, targetVersion, options)
}

async function waitForChainRunnerJobId(jobIdFile, errorFile, targetVersion) {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (existsSync(errorFile)) {
      throw new Error(
        `upgrade chain runner for ${targetVersion} failed before starting the job:\n${readFileSync(errorFile, 'utf8')}`
      )
    }
    if (existsSync(jobIdFile)) {
      const jobId = readFileSync(jobIdFile, 'utf8').trim()
      if (jobId) return jobId
    }
    await sleep(250)
  }
  throw new Error(`upgrade chain runner for ${targetVersion} did not create an updater job`)
}

/** Run one historical intermediate hop through the updater's real job engine.
 *
 * POST /v1/update deliberately admits only the newest complete release train.
 * That is correct in the present, but it makes a historical chain impossible
 * to replay after the final candidate has been published: the intermediate
 * target was newest when the long-lived install originally passed through it.
 * The harness therefore bypasses only that time-dependent admission decision,
 * inside the test container, while keeping the same JobStore/performUpdate
 * state machine, durable job record, backup, checkout, reconcile, rollout and
 * self-refresh path. The final hop still starts through the real HTTP API. */
export async function runHistoricalUpdaterUpdate(deployment, targetVersion, options) {
  await waitForUpdaterApi(deployment, targetVersion)
  const gitDir = join(deployment.checkoutDir, '.git')
  const runnerPath = join(gitDir, 'upgrade-e2e-chain-update-runner.mjs')
  const jobIdFile = join(gitDir, 'upgrade-e2e-chain-job-id')
  const errorFile = join(gitDir, 'upgrade-e2e-chain-runner-error')
  copyFileSync(CHAIN_RUNNER_SOURCE, runnerPath)
  rmSync(jobIdFile, { force: true })
  rmSync(errorFile, { force: true })
  process.stdout.write(
    `upgrade e2e: replaying historical updater upgrade to ${targetVersion} through the updater job engine\n`
  )
  deployment.compose(
    ['exec', '-d', '-T', 'updater', 'node', runnerPath, targetVersion, jobIdFile, errorFile],
    { timeout: 30_000 }
  )
  const jobId = await waitForChainRunnerJobId(jobIdFile, errorFile, targetVersion)
  process.stdout.write(`upgrade e2e: updater job ${jobId}\n`)
  return waitForUpdateJob(deployment, jobId, targetVersion, options)
}
