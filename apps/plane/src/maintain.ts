/**
 * Retention maintenance. Deletes rows outside the deployment retention policy:
 * logs (the request/error stats source), terminal D1/cell ops (op stats source)
 * and resolved publications beyond N per cell (the latest and latest APPLIED
 * publication always stay). Pending ops are never deleted.
 *
 * Run from cron (daily is plenty) or let the plane's background sweep do it.
 *
 * It also runs one sqlite metrics maintenance round (PLANE_METRICS_DIR).
 *
 *   DATABASE_URL=... tsx src/maintain.ts [--keep 20] [--log-days 7] [--ops-days 30] [--metrics-days 14 (deprecated, ignored)]
 */
import { Pool } from 'pg'
import { createPlaneStore } from './store.js'
import { pruneRetention, retentionFromEnv } from './retention.js'
import { openMetrics } from './metrics/index.js'
import { maintainStore } from './metrics/maintain.js'

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const url = process.env.DATABASE_URL
if (!url) throw new Error('DATABASE_URL is required')
const env = retentionFromEnv()
const keepPerCell = Number(arg('keep') ?? env.keepPerCell)
const logRetentionDays = Number(arg('log-days') ?? env.logRetentionDays)
const opsRetentionDays = Number(arg('ops-days') ?? env.opsRetentionDays)
// Deprecated and ignored: accepted for old cron lines, never validated.
const metricsRetentionDays = Math.min(
  Number(arg('metrics-days') ?? env.metricsRetentionDays) || 0,
  365
)
for (const [name, value, max] of [
  ['keep', keepPerCell, 10_000],
  ['log-days', logRetentionDays, 365],
  ['ops-days', opsRetentionDays, 3650],
] as const) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new Error(`--${name} must be an integer in [0, ${max}]`)
  }
}

const pool = new Pool({ connectionString: url })
const metrics = openMetrics(process.env)
try {
  const store = createPlaneStore(pool)
  const report = await pruneRetention(
    pool,
    store,
    {
      ...env,
      keepPerCell,
      logRetentionDays,
      opsRetentionDays,
      metricsRetentionDays,
    },
    undefined,
    undefined,
    undefined,
    undefined,
    { metrics }
  )
  console.log(
    'openflare-plane retention: ' +
      `logs=${report.logsDeleted} d1Ops=${report.d1OpsDeleted} cellOps=${report.cellOpsDeleted} ` +
      `expiredD1=${report.expiredD1OpsDeleted} expiredCell=${report.expiredCellOpsDeleted} ` +
      `browserRunTokens=${report.browserRunTokensScrubbed} ` +
      `publications=${report.publicationsDeleted} audit=${report.auditEventsDeleted}` +
      ` events=${report.eventsDeleted}` +
      ` versions=${report.versionsDeleted} bundles=${report.bundleObjectsDeleted}` +
      ` gitDeployments=${report.gitDeploymentsDeleted}` +
      ` gitWebhooks=${report.gitWebhookDeliveriesDeleted}` +
      ` trafficMinute=${report.trafficMinuteDeleted} trafficDay=${report.trafficDayDeleted}` +
      (report.publicationsTruncated ? ' (publication budget reached, run again)' : '') +
      (report.truncated
        ? ` (retention backlog in: ${report.truncatedTables.join(', ')}; run again to continue)`
        : '')
  )
  // One sqlite metrics round (rollup + retention + series cleanup). It may
  // overlap a running plane: WAL plus busy_timeout serialise the writers.
  const reports = await maintainStore(metrics, { seriesCleanup: true })
  console.log(
    'openflare-plane metrics: ' +
      reports
        .map(
          (r) =>
            `${r.bucket}[rolled5m=${r.rolled5m} rolled1h=${r.rolled1h} deleted=${r.deleted} ` +
            `series=${r.seriesDeleted} bytes=${r.bytes}]`
        )
        .join(' ')
  )
} finally {
  metrics.close()
  await pool.end()
}
