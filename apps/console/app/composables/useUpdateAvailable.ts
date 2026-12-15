import { apiUpdateCheck, apiUpdateStatus } from './useConsoleApi'
import { useVisiblePolling } from './useVisiblePolling'

const POLL_MS = 30 * 60 * 1000

/**
 * Shared "a platform update is available" state. The shell starts polling once
 * (registry check via the updater sidecar every 30 min); a missing/unsupported
 * updater just means no hint is shown. Installs without the updater profile
 * never start: the auth state says so up front, so no failed request lands
 * in the browser console on every page load.
 */
export function useUpdateAvailable() {
  const latest = useState<string | null>('update-available', () => null)
  return { latest }
}

export function useUpdatePolling() {
  const { latest } = useUpdateAvailable()
  const { updaterConfigured, refresh: refreshAuth } = useConsoleAuth()
  const pollingActive = computed(() => updaterConfigured.value !== false)
  const isHidden = () => typeof document !== 'undefined' && document.hidden

  async function tick() {
    // The first tick races the shell's own auth load; settle the flag first
    // so a not-configured install makes no `/api/update/*` request at all.
    if (updaterConfigured.value === null) await refreshAuth()
    if (updaterConfigured.value === false) {
      latest.value = null
      return
    }
    if (isHidden()) return
    try {
      const status = await apiUpdateStatus()
      if (isHidden()) return
      if (!status.support.supported) {
        latest.value = null
        return
      }
      const check = await apiUpdateCheck()
      latest.value = check.updateAvailable ? check.latestVersion : null
    } catch {
      // Updater unavailable or registry unreachable: keep the last known state.
    }
  }

  useVisiblePolling(tick, POLL_MS, pollingActive)
  onMounted(() => {
    if (!isHidden()) void tick()
  })
}
