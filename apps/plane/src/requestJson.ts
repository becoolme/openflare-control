import type { Context } from 'hono'
import { OfControlError } from 'openflare-control'
import { readBody } from './admin/context.js'

export const MAX_BODY = 16 * 1024

export async function readJson(c: Context, maxBytes: number): Promise<unknown> {
  const raw = await readBody(c, maxBytes)
  try {
    return JSON.parse(raw.toString('utf8'))
  } catch {
    throw new OfControlError(400, 'Invalid JSON')
  }
}
