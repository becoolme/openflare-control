import { parseIpv4, parseIpv6 } from 'openflare-control'

/**
 * Console-side mirror of the plane's cell endpoint grammar. The plane remains
 * the enforcement point; validating here lets the dialog explain the problem
 * before a network round trip. Only the IP literal parsers are shared through
 * openflare-control because the endpoint registry grammar itself is plane API
 * validation, not part of the portable control package.
 */
export interface ParsedCellEndpoint {
  host: string
  port: number
}

export type CellEndpointValidationError =
  { kind: 'count' } | { kind: 'invalid' | 'duplicate'; line: number }

export interface CellEndpointEntriesValidation {
  endpoints: string[]
  error: CellEndpointValidationError | null
}

function isNumericDottedQuad(host: string): boolean {
  return /^[0-9]+(\.[0-9]+){3}$/.test(host)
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

/** Parse one endpoint of the form `host:port` or `[v6literal]:port`. */
export function parseCellEndpoint(value: unknown): ParsedCellEndpoint | null {
  if (typeof value !== 'string') return null
  if (value.length === 0 || value.length > 300) return null
  if (/\s/.test(value) || /[@/\\?#]/.test(value)) return null

  let host: string
  let portText: string
  if (value.startsWith('[')) {
    const close = value.indexOf(']')
    if (close < 0 || value[close + 1] !== ':') return null
    host = value.slice(1, close)
    portText = value.slice(close + 2)
    if (parseIpv6(host) === null) return null
    host = host.toLowerCase()
  } else {
    const split = value.lastIndexOf(':')
    if (split < 0) return null
    host = value.slice(0, split)
    portText = value.slice(split + 1)
    if (host.includes(':')) return null
    host = host.toLowerCase().replace(/\.$/, '')
    if (parseIpv4(host) === null && (isNumericDottedQuad(host) || !isValidDnsName(host)))
      return null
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

/** Validate non-empty registry lines. An empty list is valid here because
 *  the dialog uses it for the deliberate clear flow. */
export function validateCellEndpointEntries(entries: string[]): CellEndpointEntriesValidation {
  if (entries.length > 8) return { endpoints: [], error: { kind: 'count' } }
  const out: string[] = []
  for (const [index, entry] of entries.entries()) {
    const parsed = parseCellEndpoint(entry)
    if (!parsed) return { endpoints: [], error: { kind: 'invalid', line: index + 1 } }
    const canonical = formatCellEndpoint(parsed)
    if (out.includes(canonical))
      return { endpoints: [], error: { kind: 'duplicate', line: index + 1 } }
    out.push(canonical)
  }
  return { endpoints: out, error: null }
}
