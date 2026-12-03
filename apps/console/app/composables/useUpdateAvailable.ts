import { apiUpdateCheck, apiUpdateStatus } from './useConsoleApi'

const POLL_MS = 30 * 60 * 1000

/**
 * Shared "a platform update is available" state. The shell starts polling once
 * (registry check via the updater sidecar every 30 min); a missing/unsupported
 * updater just means no hint is shown.
 */
export function useUpdateAvailable() {
  const latest = useState<string | null>('update-available', () => null)
  return { latest }
}

export function useUpdatePolling() {
  const { latest } = useUpdateAvailable()
  let timer: ReturnType<typeof setInterval> | null = null

  async function tick() {
    try {
      const status = await apiUpdateStatus()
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

  onMounted(() => {
    void tick()
    timer = setInterval(tick, POLL_MS)
  })
  onBeforeUnmount(() => {
    if (timer) clearInterval(timer)
  })
}
