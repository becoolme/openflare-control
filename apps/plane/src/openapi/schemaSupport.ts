import { z } from 'zod'

/** Named schemas, emitted under `components.schemas`. */
export const components = z.registry<{ id: string; description?: string }>()

export const named = <T extends z.ZodType>(id: string, schema: T, description?: string): T => {
  components.add(schema, description ? { id, description } : { id })
  return schema
}

/** ISO-8601 timestamp; `null` where the column is unset. */
export const timestamp = z.string().nullable()
export const revision = z.number().int().nullable()
