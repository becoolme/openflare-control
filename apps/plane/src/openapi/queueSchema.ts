/**
 * Queue document schema, split out of schemas.ts under the shrink-only
 * file-size budget. It is re-exported there so registry imports keep working
 * unchanged.
 */
import { named } from './schemaSupport.js'
import { z } from 'zod'

export const Queue = named(
  'Queue',
  z.looseObject({
    queue_id: z.string(),
    team_id: z.string(),
    cluster_id: z.string(),
    name: z.string(),
    delivery_delay_seconds: z.number().int().nullable(),
    message_retention_period_seconds: z.number().int().nullable(),
    http_pull: z.boolean(),
    http_max_retries: z.number().int(),
    http_dead_letter_queue: z.string().nullable(),
    http_dead_letter_queue_id: z.string().nullable(),
    created_at: z.string(),
  })
)
