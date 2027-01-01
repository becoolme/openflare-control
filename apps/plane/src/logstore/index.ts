import { logStoreConfigFromEnv } from './config.js'
import { LogStore } from './store.js'

export { DEFAULT_LOGS_DIR, logStoreConfigFromEnv } from './config.js'
export {
  LogStore,
  dayForTs,
  LOG_CURSOR_PATTERN,
  LOG_READER_QUEUE_MAX,
  LogWhereError,
  MAX_AGGREGATION_WINDOW_MS,
  MAX_LOG_DAYS_PER_BATCH,
  MAX_OPEN_LOG_DB_HANDLES,
  MAX_STATS_BUCKETS,
  MAX_STATS_GROUPS,
  MAX_STATS_ROWS,
} from './store.js'
export {
  INTERNAL_LOG_KIND,
  INTERNAL_POLL_HOSTS,
  INTERNAL_POLL_PATHS,
  INTERNAL_PROBE_ENTRYPOINT,
  isInternalPollRecord,
  isInternalPollUrl,
} from './internal.js'
export { TailHub, tailMatches } from './tail.js'
export { applyClientIpMode } from './clientIp.js'
export { observabilityLogRecord, logRecordLine } from './exportRecord.js'
export { testLogStore } from './testing.js'
export type * from './types.js'

export function openLogStore(
  env: NodeJS.ProcessEnv = process.env,
  opts: { now?: () => number } = {}
): LogStore {
  const config = logStoreConfigFromEnv(env)
  return new LogStore(config.dir, { ...config, ...opts })
}
