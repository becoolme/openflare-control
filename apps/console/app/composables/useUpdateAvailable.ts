import { apiUpdateCheck, apiUpdateStatus } from './useConsoleApi'
import { useVisiblePolling } from './useVisiblePolling'
import {
  UPDATE_CHECK_FAILURE_THRESHOLD,
  updateCheckFailureKind,
  updateStatusFailureKind,
  type UpdateCheckFailureKind,
} from '~/utils/updateCheckFailure'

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
  const failureKind = useState<UpdateCheckFailureKind | null>(
    'update-check-failure-kind',
    () => null
  )
  const failureCount = useState<number>('update-check-failure-count', () => 0)
  const lastCheckFailed = computed(() => failureCount.value >= UPDATE_CHECK_FAILURE_THRESHOLD)

  function noteSuccess() {
    failureCount.value = 0
    failureKind.value = null
  }

  function noteFailure(kind: UpdateCheckFailureKind) {
    failureCount.value += 1
    failureKind.value = kind
  }

  return { latest, failureKind, failureCount, lastCheckFailed, noteSuccess, noteFailure }
}

export function useUpdatePolling() {
  const { latest, noteSuccess, noteFailure } = useUpdateAvailable()
  const { updaterConfigured, refresh: refreshAuth } = useConsoleAuth()
  const pollingActive = computed(() => updaterConfigured.value !== false)
  const isHidden = () => typeof document !== 'undefined' && document.hidden

  async function tick() {
    // The first tick races the shell's own auth load; settle the flag first
    // so a not-configured install makes no `/api/update/*` request at all.
    if (updaterConfigured.value === null) await refreshAuth()
    if (updaterConfigured.value === false) {
      latest.value = null
      noteSuccess()
      return
    }
    if (isHidden()) return
    let status
    try {
      status = await apiUpdateStatus()
    } catch (error) {
      if (!isHidden()) noteFailure(updateStatusFailureKind(error))
      return
    }
    if (isHidden()) return
    if (!status.support.supported) {
      latest.value = null
      noteSuccess()
      return
    }
    try {
      const check = await apiUpdateCheck()
      if (isHidden()) return
      latest.value = check.updateAvailable ? check.latestVersion : null
      noteSuccess()
    } catch (error) {
      // Updater unavailable or registry unreachable: keep the last known
      // offer, but count the failure so repeated failures are surfaced.
      if (!isHidden()) noteFailure(updateCheckFailureKind(error))
    }
  }

  useVisiblePolling(tick, POLL_MS, pollingActive)
  onMounted(() => {
    if (!isHidden()) void tick()
  })
}
