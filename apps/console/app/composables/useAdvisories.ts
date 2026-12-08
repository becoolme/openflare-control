import type { SystemAdvisories } from './useConsoleApi'
import { apiDismissAdvisory, apiSystemAdvisories } from './useConsoleApi'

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
