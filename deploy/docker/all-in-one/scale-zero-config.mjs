// Scale-to-zero rendering for the all-in-one cell. The installer and the
// updater persist operator intent in OPENFLARE_SCALE_TO_ZERO*; cell-init is
// the single writer of the vrt-host TOML contract and must fail closed before
// rendering a value the runtime would reject or silently misinterpret.

function fail(message) {
  throw new Error(message)
}

export const SCALE_TO_ZERO_DEFAULT_ENABLED = true
export const SCALE_TO_ZERO_DEFAULT_IDLE_MS = 600000
export const SCALE_TO_ZERO_MIN_IDLE_MS = 1000
export const SCALE_TO_ZERO_MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000

export function scaleZeroTemplateValues({ enabled, idleMs }) {
  const enabledInput = enabled ?? ''
  const enabledText = String(enabledInput)
  let effectiveEnabled = SCALE_TO_ZERO_DEFAULT_ENABLED
  if (enabledText !== '') {
    if (!['0', '1'].includes(enabledText)) {
      fail(`OPENFLARE_SCALE_TO_ZERO must be 1 or 0 (got ${enabledInput})`)
    }
    effectiveEnabled = enabledText === '1'
  }

  const idleInput = idleMs ?? ''
  let effectiveIdleMs = SCALE_TO_ZERO_DEFAULT_IDLE_MS
  if (idleInput !== '') {
    if (!/^[0-9]+$/.test(String(idleInput))) {
      fail(
        `OPENFLARE_SCALE_TO_ZERO_IDLE_MS must be an integer number of milliseconds (got ${idleInput})`
      )
    }
    effectiveIdleMs = Number(idleInput)
    if (
      effectiveIdleMs < SCALE_TO_ZERO_MIN_IDLE_MS ||
      effectiveIdleMs > SCALE_TO_ZERO_MAX_IDLE_MS
    ) {
      fail(
        `OPENFLARE_SCALE_TO_ZERO_IDLE_MS must be ${SCALE_TO_ZERO_MIN_IDLE_MS}..${SCALE_TO_ZERO_MAX_IDLE_MS} (got ${idleInput})`
      )
    }
  }

  return { enabled: effectiveEnabled, idleMs: effectiveIdleMs }
}

export function renderScaleZeroTemplate(template, values) {
  const resolved = scaleZeroTemplateValues(values)
  return template
    .replaceAll('__SCALE_TO_ZERO_ENABLED__', resolved.enabled ? 'true' : 'false')
    .replaceAll('__SCALE_TO_ZERO_IDLE_MS__', String(resolved.idleMs))
}
