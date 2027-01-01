/**
 * Queue document and statistics types, split out of useConsoleApi.ts under
 * the shrink-only file-size budget. Consumers pick them up through the Nuxt
 * composables auto-import scan or import them from this module directly.
 */
export interface QueueInfo {
  http_pull: boolean
  http_max_retries: number
  http_dead_letter_queue: string | null
  queue_id: string
  team_id: string
  cluster_id: string
  name: string
  delivery_delay_seconds: number | null
  message_retention_period_seconds: number | null
  created_at: string
}

export interface QueueStatsInfo {
  queueId: string
  consumers: number
  producers: number
  backlog: number | null
  backlogBytes: number | null
  visible: number | null
  inFlight: number | null
  delayed: number | null
  oldestMessageAgeMs: number | null
  deadLetterDepth: number | null
  delivered: number | null
  messageRetentionMs: number | null
  sampledAt: string | null
  sampleIntervalMs: number | null
  nextExpectedSampleAt: string | null
  /** Stable id of `note`; the console translates by it (utils/serverCopy.ts). */
  noteCode?: 'queue_data_plane' | 'not_reported'
  note: string
}
