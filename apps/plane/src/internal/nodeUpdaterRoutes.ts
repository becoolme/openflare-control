import type { Context } from 'hono'
import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError, OF_CELL_TRAIN_VERSION_PATTERN } from 'openflare-control'
import { mergeNodeUpdaterCapability } from '../nodeUpdaterCapability.js'
import { readJson } from '../requestJson.js'
import type { AppDeps } from '../routes.js'

type ErrorResponder = (c: Context, error: unknown) => Response
type CellAuthenticator = (c: Context, deps: AppDeps) => Promise<string>

const nodeUpdaterReportInput = z
  .object({
    trainVersion: z.string().max(64).regex(OF_CELL_TRAIN_VERSION_PATTERN),
  })
  .strict()
  .or(z.object({ trainVersionVerified: z.literal(false) }).strict())

export function registerNodeUpdaterRoutes(
  app: Hono,
  deps: AppDeps,
  auth: CellAuthenticator,
  respondError: ErrorResponder
): void {
  // The opt-in node updater reports its own availability and current train
  // version on startup and after each upgrade. It shares the cell's existing
  // pull credential; unsupported cells simply never call this route.
  app.post('/api/internal/clusters/:clusterId/of/node-updater/capabilities', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const parsed = nodeUpdaterReportInput.safeParse(await readJson(c, 8 * 1024))
      if (!parsed.success) {
        throw new OfControlError(400, 'Invalid node updater capability report')
      }
      const client = await deps.pool.connect()
      try {
        await client.query('begin')
        const capabilities = await mergeNodeUpdaterCapability(
          client,
          cellId,
          'trainVersion' in parsed.data ? parsed.data.trainVersion : null
        )
        if (!capabilities) {
          await client.query('rollback')
          throw new OfControlError(404, 'Cell not found', 'OF_CELL_NOT_FOUND')
        }
        await client.query('commit')
        c.header('Cache-Control', 'no-store')
        return c.json({
          data: {
            cellId,
            trainVersion: capabilities.trainVersion ?? null,
            nodeUpdater: true,
          },
        })
      } catch (error) {
        await client.query('rollback').catch(() => undefined)
        throw error
      } finally {
        client.release()
      }
    } catch (error) {
      return respondError(c, error)
    }
  })
}
