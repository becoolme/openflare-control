import type { Ref } from 'vue'
import { ConsoleApiError } from './useConsoleApi'
import { useI18n } from './useI18n'
import {
  normalizeStandaloneContainer,
  standaloneApiPath,
  type StandaloneContainer,
  type StandaloneContainerRow,
  type StandaloneDeployment,
} from '~/utils/standaloneContainers'

export interface StandaloneDetail {
  container: StandaloneContainer
  deployment?: StandaloneDeployment | null
  vars?: { key: string; value: string }[]
  secretKeys?: string[]
  /** Secret keys mounted as /run/secrets/<NAME> files. */
  fileSecretKeys?: string[]
}

interface DetailState {
  seq: number
  detail: StandaloneDetail | null
  pending: boolean
  error: string | null
  notFound: boolean
  unsupported: boolean
}

const empty = (): DetailState => ({
  seq: 0,
  detail: null,
  pending: false,
  error: null,
  notFound: false,
  unsupported: false,
})

export const CELL_CAPABILITY_MISSING_CODE = 'OF_CELL_CAPABILITY_MISSING'

/** The unified 409 carries the machine-readable capability keys. Console
 *  decisions must inspect `missing`; matching the code alone would confuse
 *  "standalone containers are absent" with any other capability gate. */
export function isMissingCellCapability(
  e: { code?: string; status?: number; missing?: readonly string[] } | null | undefined,
  capability: string
): boolean {
  return (
    e?.status === 409 &&
    e.code === CELL_CAPABILITY_MISSING_CODE &&
    Array.isArray(e.missing) &&
    e.missing.includes(capability)
  )
}

export function isUnsupported(e: unknown): boolean {
  if (!(e instanceof ConsoleApiError)) return false
  return isMissingCellCapability(e, 'standaloneContainers')
}

/** Normalizes GET …/secrets, which may answer `{keys}` (worker shape) or
 *  `{secrets:[{key,asFile}]}` once file mounts are reported. */
export function readSecretList(res: {
  keys?: string[]
  secrets?: { key: string; asFile?: boolean }[]
}) {
  if (res.secrets) {
    return {
      keys: res.secrets.map((s) => s.key),
      fileKeys: res.secrets.filter((s) => s.asFile).map((s) => s.key),
    }
  }
  return { keys: res.keys ?? [], fileKeys: [] as string[] }
}

/**
 * Shared state for the standalone container detail shell and its tabs, keyed
 * by (cell, team, name) like useWorkerDetail. A route without `?team=`
 * resolves the team from the cell's standalone list when the name is unique.
 */
export function useStandaloneContainer(name: Ref<string>) {
  const { activeCell } = useCellSelection()
  const route = useRoute()
  const team = computed(() => route.query.team)
  const states = useState<Record<string, DetailState>>('console-standalone-detail', () => ({}))
  const scopeKey = computed(() =>
    activeCell.value && name.value
      ? JSON.stringify([activeCell.value, team.value ?? null, name.value])
      : ''
  )
  const current = computed(
    () => (scopeKey.value ? states.value[scopeKey.value] : undefined) ?? empty()
  )

  const teamId = computed(
    () =>
      current.value.detail?.container.teamId ?? (typeof team.value === 'string' ? team.value : '')
  )
  const apiPath = computed(() =>
    activeCell.value && teamId.value && name.value
      ? standaloneApiPath(activeCell.value, teamId.value, name.value)
      : ''
  )

  async function refresh() {
    const cell = activeCell.value
    const containerName = name.value
    if (!cell || !containerName) return
    const key = scopeKey.value
    const requestedTeam = team.value
    const prior = states.value[key] ?? empty()
    const seq = prior.seq + 1
    states.value[key] = {
      ...prior,
      seq,
      pending: true,
      error: null,
      notFound: false,
      unsupported: false,
    }
    const commit = (patch: Partial<Omit<DetailState, 'seq'>>) => {
      const latest = states.value[key]
      if (!latest || latest.seq !== seq) return false
      states.value[key] = { ...latest, ...patch }
      return true
    }
    try {
      let resolvedTeam: string
      if (requestedTeam === undefined) {
        const list = await consoleApi<{ containers: StandaloneContainerRow[] }>(
          `/api/v1/cells/${encodeURIComponent(cell)}/containers?kind=standalone`
        )
        const matches = (list.containers ?? []).filter(
          (c) => c.kind === 'standalone' && c.name === containerName
        )
        if (matches.length > 1) throw new Error(useI18n().t('consoleApi.containerAmbiguousTeam'))
        if (!matches[0]) {
          commit({ detail: null, notFound: true, pending: false })
          return
        }
        resolvedTeam = matches[0].teamId
      } else {
        if (typeof requestedTeam !== 'string' || !requestedTeam)
          throw new Error(useI18n().t('consoleApi.containerInvalidTeam'))
        resolvedTeam = requestedTeam
      }
      const base = standaloneApiPath(cell, resolvedTeam, containerName)
      const [detail, vars, secrets] = await Promise.all([
        consoleApi<StandaloneDetail>(base),
        consoleApi<{ vars: { key: string; value: string }[] }>(`${base}/vars`).catch(() => ({
          vars: [],
        })),
        consoleApi<{ keys?: string[]; secrets?: { key: string; asFile?: boolean }[] }>(
          `${base}/secrets`
        ).catch(() => ({ keys: [] })),
      ])
      const secretList = readSecretList(secrets)
      commit({
        detail: {
          ...detail,
          container: normalizeStandaloneContainer(
            detail.container as unknown as Record<string, unknown>
          ),
          vars: detail.vars ?? vars.vars ?? [],
          secretKeys: detail.secretKeys ?? secretList.keys,
          fileSecretKeys: detail.fileSecretKeys ?? secretList.fileKeys,
        },
        notFound: false,
        pending: false,
      })
    } catch (e) {
      commit({
        detail: null,
        notFound: e instanceof ConsoleApiError && e.status === 404,
        unsupported: isUnsupported(e),
        error: e instanceof Error ? e.message : String(e),
        pending: false,
      })
    }
  }

  return {
    detail: computed(() => current.value.detail),
    pending: computed(() => current.value.pending),
    error: computed(() => current.value.error),
    notFound: computed(() => current.value.notFound),
    unsupported: computed(() => current.value.unsupported),
    teamId,
    apiPath,
    refresh,
  }
}
