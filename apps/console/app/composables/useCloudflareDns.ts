import { onScopeDispose, shallowReactive, watch } from 'vue'
import { ConsoleApiError, verifyDnsInBackground } from './useConsoleApi'
import { useI18n } from './useI18n'

export interface DnsAttachment {
  hostname: string
  cloudflareDns?: 'configured' | 'no_match' | 'unavailable' | 'conflict' | 'no_target'
  verification?: { name: string; value: string; expiresAt: string }
}
export interface DnsProgress extends DnsAttachment {
  phase: 'waiting' | 'checking' | 'manual' | 'verified'
}
const delays = [5000, 10000, 15000, 30000, 30000, 30000]

/** Only follow a successful DNS setup in the current domain list. Never
 * retry a rejected permission check or a superseded TXT challenge. */
export function useCloudflareDns(
  base: () => string,
  verified: (revision: number | null) => Promise<unknown>
) {
  const states = shallowReactive(new Map<string, DnsProgress>())
  const jobs = new Map<string, AbortController>()
  const { t } = useI18n()
  const toast = useToasts()
  let disposed = false
  function clear(host: string) {
    jobs.get(host)?.abort()
    jobs.delete(host)
    states.delete(host)
  }
  function pause(host: string) {
    const current = states.get(host)
    if (!current || !jobs.has(host)) return
    clear(host)
    states.set(host, { ...current, phase: 'manual' })
  }
  function reset() {
    for (const host of states.keys()) clear(host)
  }
  watch(base, reset, { flush: 'sync' })
  onScopeDispose(() => {
    disposed = true
    reset()
  })
  function track(path: string, result: DnsAttachment) {
    if (disposed || path !== base()) return
    const { hostname: host, cloudflareDns } = result
    clear(host)
    if (!cloudflareDns) return
    if (cloudflareDns !== 'configured') {
      states.set(host, { ...result, phase: 'manual' })
      return
    }
    const job = new AbortController()
    jobs.set(host, job)
    const pathToVerify = path + '/' + encodeURIComponent(host) + '/verify'
    let timer: ReturnType<typeof setTimeout>
    job.signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
    function schedule(index: number) {
      const delay = delays[index]
      if (!delay) {
        jobs.delete(host)
        states.set(host, { ...result, phase: 'manual' })
        return
      }
      states.set(host, { ...result, phase: 'waiting' })
      timer = setTimeout(() => void poll(index), delay)
    }
    async function poll(index: number) {
      if (job.signal.aborted) return
      states.set(host, { ...result, phase: 'checking' })
      let response
      try {
        response = await verifyDnsInBackground(pathToVerify, job.signal)
      } catch (error) {
        if (job.signal.aborted) return
        const pending =
          error instanceof ConsoleApiError &&
          error.status === 409 &&
          ['TXT record unavailable. Check DNS and retry.', 'TXT record does not match'].includes(
            error.serverMessage
          )
        schedule(pending ? index + 1 : delays.length)
        return
      }
      if (job.signal.aborted) return
      if (response.status !== 'VERIFIED') {
        schedule(delays.length)
        return
      }
      jobs.delete(host)
      states.set(host, { ...result, phase: 'verified' })
      toast.ok(t('cf.verifiedToast', { hostname: host }))
      try {
        await verified(response.revision)
      } catch {
        if (!disposed && base() === path) toast.err(t('cf.refreshFailed'))
      }
    }
    schedule(0)
  }
  function message(result: DnsAttachment, fallback: string) {
    return result.cloudflareDns === 'configured'
      ? t('cf.readyToast', { hostname: result.hostname })
      : fallback
  }
  return { states, track, clear, pause, message, reset }
}
