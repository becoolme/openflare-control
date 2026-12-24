import { formatDate } from '../utils/format'
import { computed, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue'
import { consoleApi } from '~/composables/useConsoleApi'

/** One `plane_logs` row. Pages add source-specific fields (`outcome`,
 *  `status`, `bootId`, `truncated`, …) on top of this shape. */
export interface LogRow {
  id: string
  tsMs: number
  level: string
  kind: string
  message: string | null
}

export interface LogPage<Row extends LogRow = LogRow> {
  logs: Row[]
  nextCursor: string | null
  hasMore: boolean
}

export type LogLoadMode = 'latest' | 'older' | 'tail'

export interface LogTailOptions {
  /** Query keys shared by the URL and the filter form, in bar order. The
   *  `since`/`until` keys hold epoch milliseconds in the URL and
   *  `datetime-local` strings in the form. */
  filterKeys: readonly string[]
  /** Builds the newest-page URL from the encoded filters. Return an empty
   *  string while the source is not resolved; polling then stays idle. */
  url: (filters: string) => string
  /** Newest rows kept while live-tailing (default 200). */
  limit?: number
  /** Delay between tail polls (default 5000 ms). */
  intervalMs?: number
  /** Fast retry while the server reports more rows (default 250 ms). */
  moreIntervalMs?: number
}

/**
 * Cursor-based log polling shared by the worker and app/container log pages.
 *
 * `latest` replaces the list with the newest page and enables live tailing,
 * `tail` fetches only rows after the newest id and merges them, and `older`
 * walks the `before` cursor and suspends tailing until `latest` runs again.
 * Every request is sequence-guarded so a slow response cannot overwrite a
 * newer one, and unmounting cancels both the pending request and the timer.
 */
export function useLogTail<Row extends LogRow = LogRow>(options: LogTailOptions) {
  const route = useRoute()
  const router = useRouter()
  const { filterKeys } = options
  const limit = options.limit ?? 200
  const intervalMs = options.intervalMs ?? 5000
  const moreIntervalMs = options.moreIntervalMs ?? 250
  const timeKeys = new Set(['since', 'until'])

  const logs = shallowRef<Row[]>([])
  const loading = ref(false)
  const fetchError = ref('')
  const nextCursor = ref<string | null>(null)
  const live = ref(true)
  const historical = ref(false)
  const form = reactive<Record<string, string>>({})
  for (const key of filterKeys) form[key] = ''

  const filters = computed(() => {
    const params = new URLSearchParams()
    for (const key of filterKeys) {
      const value = route.query[key]
      if (typeof value === 'string' && value) params.set(key, value)
    }
    return params.toString()
  })
  const hasEndTime = computed(() => filterKeys.includes('until') && Boolean(route.query.until))
  const url = computed(() => options.url(filters.value))

  watch(
    filters,
    (encoded) => {
      const params = new URLSearchParams(encoded)
      for (const key of filterKeys) {
        const value = params.get(key)
        if (!value) {
          form[key] = ''
        } else if (timeKeys.has(key)) {
          const date = new Date(Number(value))
          form[key] = Number.isFinite(date.getTime()) ? date.toISOString().slice(0, -1) : ''
        } else {
          form[key] = value
        }
      }
    },
    { immediate: true }
  )

  let seq = 0
  let newestId: string | null = null
  let timer: ReturnType<typeof setTimeout> | undefined

  const isHidden = () => typeof document !== 'undefined' && document.hidden

  function schedule(delay: number) {
    clearTimeout(timer)
    if (live.value && !hasEndTime.value && !historical.value && url.value && !isHidden())
      timer = setTimeout(() => void load(newestId === null ? 'latest' : 'tail'), delay)
  }

  // Pause tailing while the tab is hidden; on becoming visible again refresh
  // once immediately instead of waiting for the next interval.
  function onVisibilityChange() {
    if (isHidden()) {
      clearTimeout(timer)
      return
    }
    if (live.value && !hasEndTime.value && !historical.value && url.value)
      void load(newestId === null ? 'latest' : 'tail')
  }
  if (typeof document !== 'undefined')
    document.addEventListener('visibilitychange', onVisibilityChange)

  async function load(mode: LogLoadMode) {
    if (!url.value || (mode === 'older' && !nextCursor.value)) return
    const id = ++seq
    clearTimeout(timer)
    if (mode === 'older') historical.value = true
    if (mode === 'latest') historical.value = false
    const suffix =
      mode === 'older'
        ? '&before=' + encodeURIComponent(nextCursor.value!)
        : mode === 'tail'
          ? '&afterId=' + newestId
          : ''
    loading.value = true
    let delay = intervalMs
    try {
      const data = await consoleApi<LogPage<Row>>(url.value + suffix)
      if (seq !== id) return
      fetchError.value = ''
      if (mode === 'tail') {
        if (data.logs.length) {
          newestId = data.logs[data.logs.length - 1]!.id
          const merged = new Map([...logs.value, ...data.logs].map((row) => [row.id, row]))
          const ordered = [...merged.values()].sort(
            (a, b) => b.tsMs - a.tsMs || compareId(b.id, a.id)
          )
          logs.value = ordered.slice(0, limit)
          const end = logs.value.at(-1)
          if (end && (nextCursor.value || ordered.length > limit))
            nextCursor.value = `${end.tsMs}:${end.id}`
        }
        if (data.hasMore) delay = moreIntervalMs
      } else {
        logs.value = data.logs
        nextCursor.value = data.nextCursor
        newestId = data.logs.reduce((max, row) => (compareId(row.id, max) > 0 ? row.id : max), '0')
      }
    } catch (e) {
      if (seq === id) fetchError.value = e instanceof Error ? e.message : String(e)
    } finally {
      if (seq === id) {
        loading.value = false
        schedule(delay)
      }
    }
  }

  async function applyFilters() {
    const query = { ...route.query }
    for (const key of filterKeys) {
      const value = form[key]
      if (!value) delete query[key]
      else if (timeKeys.has(key)) query[key] = String(Date.parse(value + 'Z'))
      else query[key] = value
    }
    if (router.resolve({ path: route.path, query }).fullPath === route.fullPath)
      await load('latest')
    else await router.push({ path: route.path, query })
  }

  watch(
    url,
    () => {
      ++seq
      clearTimeout(timer)
      logs.value = []
      fetchError.value = ''
      nextCursor.value = null
      newestId = null
      void load('latest')
    },
    { immediate: true }
  )
  watch(live, () => schedule(0))
  onBeforeUnmount(() => {
    ++seq
    clearTimeout(timer)
    if (typeof document !== 'undefined')
      document.removeEventListener('visibilitychange', onVisibilityChange)
  })

  return {
    logs,
    loading,
    fetchError,
    nextCursor,
    live,
    historical,
    hasEndTime,
    form,
    filters,
    load,
    applyFilters,
  }
}

/** Orders opaque cursor ids by length then lexically, matching the server. */
export function compareId(a: string, b: string) {
  return a.length - b.length || a.localeCompare(b)
}

/** Formats a log timestamp for the table in the browser's locale. */
export function formatLogTime(ms: number) {
  return formatDate(ms)
}

/** Badge tone for a log level; undefined means the neutral style. */
export function logLevelTone(level: string): 'err' | 'neu' | undefined {
  return level === 'error' ? 'err' : level === 'warn' ? 'neu' : undefined
}
