import { computed } from 'vue'
import { consoleApi } from './useConsoleApi'
import type { ConsoleFeatureStatus } from '~/utils/features'
import type { OfFeatureId } from 'openflare-control/features'

type FeatureWire =
  | { id: string; status: ConsoleFeatureStatus; on?: never }
  | { id: string; on: boolean; status?: never }

interface FeatureResponse {
  features: FeatureWire[]
}

const STATUS_VALUES: readonly ConsoleFeatureStatus[] = ['on', 'off', 'unavailable']

function normalizeFeatures(payload: FeatureResponse): Record<string, ConsoleFeatureStatus> {
  if (!payload || !Array.isArray(payload.features)) {
    throw new Error('feature state response is malformed')
  }
  const states: Record<string, ConsoleFeatureStatus> = {}
  for (const feature of payload.features) {
    if (!feature || typeof feature.id !== 'string')
      throw new Error('feature state response is malformed')
    if (typeof feature.status === 'string' && STATUS_VALUES.includes(feature.status)) {
      states[feature.id] = feature.status
    } else if (typeof feature.on === 'boolean') {
      // Members receive only the accessibility bit. The reason remains
      // administrator-only, but off and unavailable are equivalent here.
      states[feature.id] = feature.on ? 'on' : 'off'
    } else {
      throw new Error('feature state response is malformed')
    }
  }
  return states
}

let loading: Promise<void> | null = null

/** Resolved installation feature state shared by navigation, routes, the
 *  command palette and feature-specific controls. `resolving` means only
 *  "the first answer has not arrived"; it is never a feature status. */
export function useFeatures() {
  const states = useState<Record<string, ConsoleFeatureStatus>>(
    'console-feature-states',
    () => ({})
  )
  const loaded = useState('console-features-loaded', () => false)
  const error = useState<string | null>('console-features-error', () => null)

  async function load() {
    error.value = null
    try {
      const payload = await consoleApi<FeatureResponse>('/api/v1/features', {
        timeout: 10000,
        retry: 0,
      })
      states.value = normalizeFeatures(payload)
      loaded.value = true
      error.value = null
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
    }
  }

  function refresh() {
    loading ??= load().finally(() => {
      loading = null
    })
    return loading
  }

  /** Ensure the first answer exists without forcing a re-read on every
   *  consumer that mounts. A failed answer may be retried by the next mount;
   *  `refresh()` remains the explicit force-reload for the settings page. */
  function resolve() {
    return loaded.value ? Promise.resolve() : refresh()
  }

  const resolving = computed(() => !loaded.value && !error.value)
  const status = (id: OfFeatureId): ConsoleFeatureStatus | null => states.value[id] ?? null
  const on = (id: OfFeatureId) => status(id) === 'on'

  return { on, status, resolving, error, loaded, resolve, refresh }
}
