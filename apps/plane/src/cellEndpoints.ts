/**
 * Validation for the cell endpoint registry. An endpoint is the address the
 * edge router uses to reach one cell's vrt-host ingress — always plaintext
 * HTTP inside the operator's private network or overlay, so the wire form is
 * a bare `host:port` with no scheme, credentials, or path. Anything richer
 * would imply a trust or routing decision the data plane does not make.
 */

export interface ParsedCellEndpoint {
  host: string
  port: number
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

function isValidIpv4(host: string): boolean {
  const m = IPV4.exec(host)
  if (!m) return false
  return m.slice(1).every((octet) => Number(octet) <= 255)
}

function isValidDnsName(host: string): boolean {
  if (host.length > 253) return false
  return host.split('.').every((label) => {
    return (
      label.length >= 1 &&
      label.length <= 63 &&
      /^[a-z0-9-]+$/.test(label) &&
      !label.startsWith('-') &&
      !label.endsWith('-')
    )
  })
}

function isValidIpv6(host: string): boolean {
  // Shape-only validation: hex digits, colons and at most one `::`
  // compression. The router passes the bracketed literal through to the
  // socket layer unchanged; rejecting malformed input here is about operator
  // typos, not parsing correctness.
  if (host.length < 2 || host.length > 45) return false
  if (!/^[0-9a-fA-F:]+$/.test(host)) return false
  if ((host.match(/::/g) ?? []).length > 1) return false
  if (!host.includes(':')) return false
  // Without compression, leading/trailing single colons are invalid.
  if (!host.includes('::') && (host.startsWith(':') || host.endsWith(':'))) return false
  return true
}

/**
 * Parse one endpoint of the form `host:port` or `[v6literal]:port`.
 * Throws nothing — returns null on any invalid input so callers can map
 * validation to a single 400.
 */
export function parseCellEndpoint(value: unknown): ParsedCellEndpoint | null {
  if (typeof value !== 'string') return null
  if (value.length === 0 || value.length > 300) return null
  // No whitespace, credentials, scheme, path, query or fragment — ever.
  if (/\s/.test(value) || /[@/\\?#]/.test(value)) return null

  let host: string
  let portText: string
  if (value.startsWith('[')) {
    const close = value.indexOf(']')
    if (close < 0 || value[close + 1] !== ':') return null
    host = value.slice(1, close)
    portText = value.slice(close + 2)
    if (!isValidIpv6(host)) return null
    host = host.toLowerCase()
  } else {
    const split = value.lastIndexOf(':')
    if (split < 0) return null
    host = value.slice(0, split)
    portText = value.slice(split + 1)
    if (host.includes(':')) return null // unbracketed v6
    host = host.toLowerCase().replace(/\.$/, '')
    if (!isValidIpv4(host) && !isValidDnsName(host)) return null
  }

  if (!/^[0-9]+$/.test(portText)) return null
  const port = Number(portText)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

/** Canonical wire form: bracketed v6, lowercase host, no root dot. */
export function formatCellEndpoint(parsed: ParsedCellEndpoint): string {
  const host = parsed.host.includes(':') ? `[${parsed.host}]` : parsed.host
  return `${host}:${parsed.port}`
}

/**
 * Validate a full endpoints array for the registry: 1-8 distinct canonical
 * entries. Returns the canonical list or null on any invalid input — the
 * registry is small enough that partial acceptance would only confuse
 * operators debugging why one entry silently dropped.
 */
export function validateCellEndpoints(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) return null
  const out: string[] = []
  for (const entry of value) {
    const parsed = parseCellEndpoint(entry)
    if (!parsed) return null
    const canonical = formatCellEndpoint(parsed)
    if (out.includes(canonical)) return null
    out.push(canonical)
  }
  return out
}
