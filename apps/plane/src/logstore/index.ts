import { logStoreConfigFromEnv } from './config.js'
import { LogStore } from './store.js'

export { DEFAULT_LOGS_DIR, logStoreConfigFromEnv } from './config.js'
export {
  LogStore,
  dayForTs,
  LOG_CURSOR_PATTERN,
  LogWhereError,
  MAX_LOG_DAYS_PER_BATCH,
  MAX_OPEN_LOG_DB_HANDLES,
} from './store.js'
export { TailHub, tailMatches } from './tail.js'
export { applyClientIpMode } from './clientIp.js'
export { testLogStore } from './testing.js'
export type * from './types.js'

export function openLogStore(
  env: NodeJS.ProcessEnv = process.env,
  opts: { now?: () => number } = {}
): LogStore {
  const config = logStoreConfigFromEnv(env)
  return new LogStore(config.dir, { ...config, ...opts })
}
