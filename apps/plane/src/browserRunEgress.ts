import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { OfControlError } from 'openflare-control'
import {
  blockedEgressHost,
  globallyRoutableIp,
  normalizeHostname,
  resolvesGloballyRoutable,
  unbracketIpLiteral,
  type OutboundDnsLookup,
} from './outboundUrl.js'

/**
 * Browser Run pages are renderers controlled by operator input. They use the
 * strict public egress policy, plus two local-name shapes the generic policy
 * deliberately leaves to callers: unqualified names (which a resolver search
 * list can turn into cell-internal names) and cluster/service suffixes.
 */
export function browserRunEgressHostBlocked(hostname: string): boolean {
  if (blockedEgressHost(hostname, 'public')) return true
  const host = normalizeHostname(hostname)
  if (!host || isIP(unbracketIpLiteral(host))) return false
  return (
    !host.includes('.') ||
    host.endsWith('.svc') ||
    host.endsWith('.svc.cluster.local') ||
    host.endsWith('.cluster.local')
  )
}

/**
 * Admission-time validation for a quick-action URL. The runner repeats the
 * synchronous host check and intercepts redirects/subrequests; this DNS check
 * is an additional fail-closed admission layer, not a pin substitute. The
 * cell browser engine's public-only egress validates the resolved address at
 * connect time, closing the resolve-then-dial window for the actual fetch.
 */
export async function assertBrowserRunQuickActionUrl(
  raw: string,
  resolve?: OutboundDnsLookup
): Promise<URL> {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new OfControlError(400, 'Browser Run url must be an absolute URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new OfControlError(400, 'Browser Run url must use http or https')
  }
  if (browserRunEgressHostBlocked(url.hostname)) {
    throw new OfControlError(400, 'Browser Run url host is blocked by the egress policy')
  }
  const allowed = await resolvesGloballyRoutable(
    unbracketIpLiteral(url.hostname),
    resolve ?? (dnsLookup as unknown as OutboundDnsLookup),
    globallyRoutableIp
  )
  if (!allowed) {
    throw new OfControlError(
      400,
      'Browser Run url must resolve only to public addresses (private, loopback, link-local and metadata ranges are blocked)'
    )
  }
  return url
}
