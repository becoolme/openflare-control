import type { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { auditHint } from '../audit.js'
import { settingsInput } from '../runtimeSettings.js'
import { type AdminDeps, requireMasterToken, parse, readJson } from './context.js'

export function registerRuntimeSettings(app: Hono, deps: AdminDeps) {
  function service() {
    if (!deps.runtimeSettings)
      throw new OfControlError(503, 'Settings unavailable', 'OF_SETTINGS_UNAVAILABLE')
    return deps.runtimeSettings
  }
  app.get('/api/v1/system/settings', async (c) => {
    requireMasterToken(c, deps)
    return c.json({ data: await service().refresh() })
  })
  app.put('/api/v1/system/settings', async (c) => {
    requireMasterToken(c, deps)
    const body = parse(settingsInput, await readJson(c, 16384))
    const data = await service().update(body)
    auditHint(c, {
      resourceKind: 'system_settings',
      resourceId: body.group,
      details: { fields: Object.keys(body.changes), revision: body.revision + 1 },
    })
    return c.json({ data })
  })
}
