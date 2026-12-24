import { computed } from 'vue'
import { consoleApi, useTeamSelection } from './useConsoleApi'
import type { ConsoleFeatureStatus } from '~/utils/features'
import { OF_FEATURE_DEFINITIONS, type OfFeatureId } from 'openflare-control/features'

type FeatureWire =
  | { id: string; status: ConsoleFeatureStatus; on?: never }
  | { id: string; on: boolean; status?: never }

interface FeatureResponse {
  features: FeatureWire[]
}

const STATUS_VALUES: readonly ConsoleFeatureStatus[] = ['on', 'off', 'unavailable']
const TEAM_SCOPED_FEATURES = new Set<string>(
  OF_FEATURE_DEFINITIONS.filter((definition) =>
    (definition.scopes as readonly string[]).includes('team')
  ).map((definition) => definition.id)
)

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

function normalizeTeamFeatures(payload: FeatureResponse): Record<string, ConsoleFeatureStatus> {
  const states = normalizeFeatures(payload)
  for (const id of TEAM_SCOPED_FEATURES) {
    if (!states[id]) throw new Error('feature state response is malformed')
  }
  return states
}

let instanceLoading: Promise<void> | null = null
const teamLoading = new Map<string, Promise<void>>()

/** Resolved feature state shared by navigation, routes, the command palette
 *  and feature-specific controls. Instance state is the ceiling; when the
 *  active team is known, team-scoped entries resolve through that team's
 *  override state. `resolving` means only "the first answer has not arrived";
 *  it is never a feature status. */
export function useFeatures() {
  const states = useState<Record<string, ConsoleFeatureStatus>>(
    'console-feature-states',
    () => ({})
  )
  const teamStates = useState<Record<string, Record<string, ConsoleFeatureStatus>>>(
    'console-team-feature-states',
    () => ({})
  )
  const teamLoaded = useState<Record<string, boolean>>('console-team-features-loaded', () => ({}))
  const loaded = useState('console-features-loaded', () => false)
  const error = useState<string | null>('console-features-error', () => null)
  const teamSelection = useTeamSelection()

  function errorText(e: unknown): string {
    return e instanceof Error ? e.message : String(e)
  }

  async function loadInstance() {
    instanceLoading ??= (async () => {
      try {
        const payload = await consoleApi<FeatureResponse>('/api/v1/features', {
          timeout: 10000,
          retry: 0,
        })
        states.value = normalizeFeatures(payload)
        loaded.value = true
      } catch (e) {
        error.value = errorText(e)
      } finally {
        instanceLoading = null
      }
    })()
    return instanceLoading
  }

  async function loadTeam(team: string) {
    let pending = teamLoading.get(team)
    pending ??= (async () => {
      try {
        const payload = await consoleApi<FeatureResponse>(
          `/api/v1/teams/${encodeURIComponent(team)}/features`,
          { timeout: 10000, retry: 0 }
        )
        teamStates.value = { ...teamStates.value, [team]: normalizeTeamFeatures(payload) }
        teamLoaded.value = { ...teamLoaded.value, [team]: true }
      } catch (e) {
        error.value = errorText(e)
      } finally {
        teamLoading.delete(team)
      }
    })()
    teamLoading.set(team, pending)
    return pending
  }

  async function ensureTeamSelection() {
    if (!teamSelection.loaded.value && !teamSelection.error.value) await teamSelection.refresh()
  }

  async function load() {
    error.value = null
    const instanceTask = loadInstance()
    await ensureTeamSelection()
    const tasks = [instanceTask]
    if (teamSelection.activeTeam.value) tasks.push(loadTeam(teamSelection.activeTeam.value))
    await Promise.all(tasks)
  }

  function refresh() {
    return load()
  }

  /** Ensure the first answer exists without forcing a re-read on every
   *  consumer that mounts. Team selection resolves first: a feature-owned
   *  route must not open with the instance state merely because the first
   *  team answer has not arrived yet. A failed answer may be retried by the
   *  next mount; `refresh()` remains the explicit force-reload. */
  async function resolve() {
    await ensureTeamSelection()
    const team = teamSelection.activeTeam.value
    if (loaded.value && (!team || teamLoaded.value[team])) return
    await load()
  }

  const teamResolving = computed(() => {
    const team = teamSelection.activeTeam.value
    return !!team && !teamLoaded.value[team] && !error.value
  })
  const resolving = computed(() => (!loaded.value || teamResolving.value) && !error.value)
  /** True only when every state needed for a feature decision has answered at
   *  least once: the instance ceiling plus the active team's overrides. */
  const ready = computed(() => {
    const team = teamSelection.activeTeam.value
    return loaded.value && (!team || teamLoaded.value[team] === true)
  })
  const status = (id: OfFeatureId): ConsoleFeatureStatus | null => {
    const team = teamSelection.activeTeam.value
    if (team && TEAM_SCOPED_FEATURES.has(id) && teamLoaded.value[team]) {
      return teamStates.value[team]?.[id] ?? null
    }
    return states.value[id] ?? null
  }
  const on = (id: OfFeatureId) => status(id) === 'on'

  return { on, status, resolving, error, loaded, ready, resolve, refresh }
}
