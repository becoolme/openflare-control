/** Fail-closed retention policy resolution.
 *
 * The sweep deletes restore points — the one operation in the runner that
 * must never proceed on a guess. Env defaults are a licence only when the
 * plane confirms it predates the settings endpoint (404); any other failure
 * means the authoritative retention is unknown, and the honest answer is to
 * delete nothing this round. */

import { effectiveSettings } from './config.mjs'

/**
 * @param {() => Promise<object>} fetchSettings GET /api/internal/backup/settings
 * @param {object} config runner config carrying the env retention defaults
 * @param {(message: string) => void} errorLog
 * @returns the policy to sweep with, or null when the sweep must be skipped
 */
export async function resolveRetentionPolicy(fetchSettings, config, errorLog) {
  try {
    const data = await fetchSettings()
    const settings = effectiveSettings(config, data?.settings)
    return { ...settings, source: 'plane' }
  } catch (error) {
    if (error && error.status === 404) {
      // A plane that predates the endpoint confirms env is the only
      // configuration there is — the destructive sweep may proceed with it.
      return { ...effectiveSettings(config, null), source: 'env' }
    }
    errorLog(
      '[backup-runner] retention sweep skipped: plane settings could not be confirmed ' +
        `(${error instanceof Error ? error.message : String(error)}) — failing closed, ` +
        'nothing is deleted this round'
    )
    return null
  }
}

/** Lenient settings resolution for the scheduling cadence. Scheduling an
 * extra backup is harmless — retention bounds storage — so unlike the sweep
 * this path may fall back to env whenever the plane cannot be read. */
export async function resolveScheduleSettings(fetchSettings, config) {
  try {
    const data = await fetchSettings()
    return effectiveSettings(config, data?.settings)
  } catch {
    return effectiveSettings(config, null)
  }
}
