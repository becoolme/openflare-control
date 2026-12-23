import type { SystemAdvisories } from './useConsoleApi'
import { ConsoleApiError, apiDismissAdvisory, apiSystemAdvisories } from './useConsoleApi'

/**
 * The plane answers 503 with this message when it runs without an advisory
 * service. That is a deliberate configuration, not a feed failure, so it is
 * not surfaced as an error banner; any other failure (including a 503 from an
 * unreachable plane) still is.
 */
// i18n-ignore: compared against the plane's wire message, never displayed
const FEED_NOT_CONFIGURED = 'Advisory feed is not configured'

function feedNotConfigured(e: unknown): boolean {
  return e instanceof ConsoleApiError && e.status === 503 && e.serverMessage === FEED_NOT_CONFIGURED
}

/**
 * Shared release-advisory state. The plane owns evaluation and per-actor
 * dismissal; the console only renders the result and never infers an
 * advisory's applicability from a version string itself.
 */
export function useAdvisories() {
  const data = useState<SystemAdvisories | null>('system-advisories', () => null)
  const pending = useState('system-advisories-pending', () => false)
  const error = useState<string | null>('system-advisories-error', () => null)

  async function refresh() {
    pending.value = true
    try {
      data.value = await apiSystemAdvisories()
      error.value = null
    } catch (e) {
      if (feedNotConfigured(e)) {
        data.value = null
        error.value = null
        return
      }
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      pending.value = false
    }
  }

  async function dismiss(advisoryId: string) {
    await apiDismissAdvisory(advisoryId)
    if (data.value) {
      data.value = {
        ...data.value,
        advisories: data.value.advisories.map((advisory) =>
          advisory.id === advisoryId ? { ...advisory, dismissed: true } : advisory
        ),
      }
    }
  }

  const active = computed(
    () => data.value?.advisories.filter((advisory) => !advisory.dismissed) ?? []
  )

  return { data, pending, error, active, refresh, dismiss }
}
