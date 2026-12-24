#!/usr/bin/env node
/**
 * Entrypoint for the opt-in remote-node updater container (`update` profile
 * of deploy/docker/node/docker-compose.yml). Outbound HTTPS only; no listener.
 */
import { loadNodeUpdaterSettings } from './lib/nodeUpdater.mjs'
import { createNodeUpdater, runNodeUpdaterLoop } from './lib/nodeUpdater.mjs'

const log = async (line) => console.log(`[openflare-node-updater] ${line}`)

const settings = await loadNodeUpdaterSettings()
const updater = createNodeUpdater({ settings, log })
const controller = new AbortController()
const stop = () => controller.abort()
process.once('SIGTERM', stop)
process.once('SIGINT', stop)

await log(`node updater starting for cell ${settings.cellId} at ${settings.planeUrl}`)
await runNodeUpdaterLoop({
  updater,
  signal: controller.signal,
  pollMs: settings.pollMs,
  log,
})
