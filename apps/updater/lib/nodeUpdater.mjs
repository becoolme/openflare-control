/**
 * Outbound-only node updater loop.
 *
 * Runs as the opt-in `update` profile container on a remote worker node. It
 * never listens on a port; it authenticates to the plane with the node's
 * existing cell token, reports the node's train version + nodeUpdater
 * capability, polls for `NODE_UPGRADE` cell ops, runs the rollback-safe
 * release upgrade through `performNodeUpgrade`, and acknowledges the op.
 */
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  detectNodeVersion,
  NodeUpgradeFailed,
  nodeUpgradeFailureResult,
  parseNodeControllerConfig,
  performNodeUpgrade,
} from './nodeUpgrade.mjs'

const HTTP_TIMEOUT_MS = 20_000
const DEFAULT_POLL_MS = 10_000

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

export async function loadNodeUpdaterSettings({ env = process.env, readFileImpl = readFile } = {}) {
  const nodeRoot = env.NODE_ROOT_DIR || '/node'
  const configText = await readFileImpl(join(nodeRoot, 'config', 'cell-controller.toml'), 'utf8')
  const { cellId, planeUrl } = parseNodeControllerConfig(configText)
  const tokenFile = env.NODE_CELL_TOKEN_FILE || join(nodeRoot, 'run', 'secrets', 'cell-token')
  const token = (await readFileImpl(tokenFile, 'utf8')).trim()
  if (!/^[0-9a-fA-F]{64}$/.test(token)) {
    throw new Error('node cell token is missing or malformed')
  }
  const rawPoll = env.NODE_UPDATER_POLL_MS
  const pollMs = rawPoll === undefined || rawPoll === '' ? DEFAULT_POLL_MS : Number(rawPoll)
  if (!Number.isSafeInteger(pollMs) || pollMs < 100 || pollMs > 3_600_000) {
    throw new Error('NODE_UPDATER_POLL_MS must be an integer between 100 and 3600000')
  }
  return {
    nodeRoot,
    stateDir: env.NODE_UPDATER_STATE_DIR || '/state',
    cellId,
    planeUrl,
    token,
    pollMs,
  }
}

function authHeaders(settings, withJson = false) {
  return {
    authorization: `Bearer ${settings.token}`,
    ...(withJson ? { 'content-type': 'application/json' } : {}),
  }
}

function cellPath(settings, suffix) {
  return `${settings.planeUrl}/api/internal/clusters/${encodeURIComponent(settings.cellId)}${suffix}`
}

export async function reportNodeUpdaterCapability({ settings, version, fetchImpl = fetch }) {
  const response = await fetchImpl(cellPath(settings, '/of/node-updater/capabilities'), {
    method: 'POST',
    headers: authHeaders(settings, true),
    body: JSON.stringify(
      version === null ? { trainVersionVerified: false } : { trainVersion: version }
    ),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })
  if (!response.ok) {
    throw new Error(`plane rejected node updater capability report (HTTP ${response.status})`)
  }
}

export async function pullNodeUpgradeOps({ settings, fetchImpl = fetch }) {
  const response = await fetchImpl(cellPath(settings, '/of/cell-ops?kind=NODE_UPGRADE&limit=10'), {
    headers: authHeaders(settings),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })
  if (!response.ok) {
    throw new Error(`plane rejected node updater op pull (HTTP ${response.status})`)
  }
  let body
  try {
    body = await response.json()
  } catch {
    throw new Error('plane returned unreadable node updater op pull JSON')
  }
  const ops = body?.data?.ops
  if (!Array.isArray(ops)) throw new Error('plane returned no node updater ops array')
  return ops.filter((op) => op && typeof op === 'object' && op.kind === 'NODE_UPGRADE')
}

export async function ackNodeUpgradeOp({ settings, op, status, result, error, fetchImpl = fetch }) {
  const ack = {
    seq: op.seq,
    status,
    result: result ?? null,
    ...(typeof error === 'string' ? { error: error.slice(0, 2048) } : {}),
  }
  const response = await fetchImpl(cellPath(settings, '/of/cell-ops/ack'), {
    method: 'POST',
    headers: authHeaders(settings, true),
    body: JSON.stringify({ acks: [ack] }),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })
  if (!response.ok) {
    throw new Error(`plane rejected node upgrade ack (HTTP ${response.status})`)
  }
  let body = null
  try {
    body = await response.json()
  } catch {
    // A 2xx without a readable body still means the ack endpoint accepted it;
    // retries are harmless because the op row is already terminal.
  }
  const acked = Number(body?.data?.acked ?? 1)
  if (acked < 1) throw new Error('plane did not accept the node upgrade ack')
}

async function readState(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

async function writeState(file, state) {
  await mkdir(join(file, '..'), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 })
  await rename(tmp, file)
}

export function createNodeUpdater({
  settings,
  env = process.env,
  readFileImpl = readFile,
  writeEnvImpl = undefined,
  execTextImpl = undefined,
  fetchImpl = fetch,
  performUpgradeImpl = performNodeUpgrade,
  log = async () => {},
}) {
  const stateFile = join(settings.stateDir, 'last-node-upgrade.json')
  const envFile = join(settings.nodeRoot, '.env')
  const composeFile = join(settings.nodeRoot, 'docker-compose.yml')

  const snapshotFile = join(settings.stateDir, 'node-upgrade-rollback.json')

  async function currentVersion() {
    // Until image verification and controller convergence clear the snapshot,
    // both the env tag and the compose file can describe a partial rollout.
    try {
      await stat(snapshotFile)
      return null
    } catch (error) {
      if (error?.code !== 'ENOENT') return null
    }
    const [envText, composeText] = await Promise.all([
      readFileImpl(envFile, 'utf8'),
      readFileImpl(composeFile, 'utf8'),
    ])
    return detectNodeVersion(envText, composeText)
  }

  async function acknowledge(op, status, result, error) {
    await ackNodeUpgradeOp({ settings, op, status, result, error, fetchImpl })
  }

  async function handleOp(op) {
    const saved = await readState(stateFile)
    if (saved && saved.id === op.id && saved.seq === op.seq) {
      // Previous attempt completed and persisted its result but the ack POST
      // failed or the process died before it landed; replay only the ack.
      await acknowledge(op, saved.status, saved.result, saved.error)
      await log(`op ${op.id}: replayed ${saved.status} ack from durable state`)
      return { opId: op.id, status: saved.status, replayed: true }
    }
    const version = typeof op.payload?.version === 'string' ? op.payload.version : null
    let outcome
    try {
      if (!version) {
        throw new NodeUpgradeFailed('preflight', 'NODE_UPGRADE payload is missing version')
      }
      await log(`op ${op.id}: node upgrade to ${version} started`)
      const result = await performUpgradeImpl({
        version,
        nodeRoot: settings.nodeRoot,
        snapshotFile,
        beforeMutation: () => reportNodeUpdaterCapability({ settings, version: null, fetchImpl }),
        env,
        readFileImpl,
        ...(writeEnvImpl ? { writeEnvImpl } : {}),
        ...(execTextImpl ? { execTextImpl } : {}),
        fetchImpl,
        log,
      })
      const ackResult = { version: result.version, trainVersion: result.trainVersion }
      outcome = { status: 'DONE', result: ackResult, error: undefined }
      await log(`op ${op.id}: node upgrade to ${version} succeeded`)
    } catch (error) {
      const failed =
        error instanceof NodeUpgradeFailed
          ? error
          : new NodeUpgradeFailed('preflight', messageOf(error), { cause: error })
      const failure = nodeUpgradeFailureResult(failed)
      outcome = {
        status: 'FAILED',
        result: failure,
        error: `${failed.step}: ${failed.message}`.slice(0, 2048),
      }
      await log(`op ${op.id}: node upgrade failed at ${failed.step}: ${failed.message}`)
    }
    await writeState(stateFile, {
      id: op.id,
      seq: op.seq,
      status: outcome.status,
      result: outcome.result,
      error: outcome.error ?? null,
    })
    await acknowledge(op, outcome.status, outcome.result, outcome.error)
    return { opId: op.id, status: outcome.status, replayed: false }
  }

  async function cycle() {
    let version = null
    try {
      version = await currentVersion()
      await reportNodeUpdaterCapability({ settings, version, fetchImpl })
    } catch (error) {
      await log(`capability report failed: ${messageOf(error)}`)
    }
    const ops = await pullNodeUpgradeOps({ settings, fetchImpl })
    if (ops.length === 0) return null
    const outcome = await handleOp(ops[0])
    // Refresh the reported train version after an upgrade or rollback; keep
    // failures non-fatal so the next poll retries.
    try {
      const after = await currentVersion()
      if (after !== version || outcome.status === 'FAILED') {
        await reportNodeUpdaterCapability({ settings, version: after, fetchImpl })
      }
    } catch (error) {
      await log(`post-upgrade capability report failed: ${messageOf(error)}`)
    }
    return outcome
  }

  return { cycle, handleOp, settings }
}

/** Run the poll loop until the abort signal fires. A tick failure is logged
 * and retried after the poll interval; no failure kills the service. */
export async function runNodeUpdaterLoop({
  updater,
  signal,
  pollMs,
  sleepImpl = (ms, signal) =>
    new Promise((resolve) => {
      if (signal?.aborted) return resolve()
      const timer = setTimeout(resolve, ms)
      timer.unref?.()
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer)
          resolve()
        },
        { once: true }
      )
    }),
  log = async () => {},
}) {
  while (!signal?.aborted) {
    try {
      await updater.cycle()
    } catch (error) {
      await log(`node updater cycle failed: ${messageOf(error)}`)
    }
    await sleepImpl(pollMs, signal)
  }
}
