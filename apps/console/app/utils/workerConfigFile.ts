/** Read-only effective configuration shown in the Files tab.
 *
 * The original `wrangler.toml` / `vrt.toml` is intentionally not part of the
 * immutable runtime bundle. This view is therefore generated from the serving
 * version's control-plane record instead of pretending to be the source file.
 */
export const EFFECTIVE_WORKER_CONFIG_FILE = 'openflare.config.json'

type VersionRecord = Record<string, unknown>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function copyWhenPresent(
  target: Record<string, unknown>,
  source: VersionRecord,
  sourceKey: string,
  targetKey = sourceKey
) {
  const value = source[sourceKey]
  if (value == null) return
  if (Array.isArray(value) && value.length === 0) return
  if (isRecord(value) && Object.keys(value).length === 0) return
  target[targetKey] = value
}

/**
 * Project the immutable deployment configuration into a stable,
 * operator-readable JSON document. Text variables and secrets are mutable
 * worker-level state managed in the Variables tab, so they are deliberately
 * not presented as immutable version configuration here.
 */
export function effectiveWorkerConfig(
  workerName: string,
  version: VersionRecord
): Record<string, unknown> {
  const out: Record<string, unknown> = { name: workerName }

  copyWhenPresent(out, version, 'mainModule')
  copyWhenPresent(out, version, 'compatibilityDate')
  if (Array.isArray(version.compatibilityFlags)) {
    out.compatibilityFlags = version.compatibilityFlags
  }

  copyWhenPresent(out, version, 'jsonVars')
  copyWhenPresent(out, version, 'bindings')
  copyWhenPresent(out, version, 'crons')
  copyWhenPresent(out, version, 'quotas')
  copyWhenPresent(out, version, 'queueConsumers')
  copyWhenPresent(out, version, 'tailConsumers')
  copyWhenPresent(out, version, 'streamingTailConsumers')
  copyWhenPresent(out, version, 'tag')
  copyWhenPresent(out, version, 'versionMetadata')
  copyWhenPresent(out, version, 'observability')
  copyWhenPresent(out, version, 'cache')
  copyWhenPresent(out, version, 'assetsRouting')
  copyWhenPresent(out, version, 'assetsRunWorkerFirst')
  copyWhenPresent(out, version, 'assetsBasePath')
  copyWhenPresent(out, version, 'exportedClassNames')
  copyWhenPresent(out, version, 'containers')

  return out
}

export function effectiveWorkerConfigText(workerName: string, version: VersionRecord): string {
  return `${JSON.stringify(effectiveWorkerConfig(workerName, version), null, 2)}\n`
}
