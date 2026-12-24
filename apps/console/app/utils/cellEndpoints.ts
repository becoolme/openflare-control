/**
 * Browser-side pre-validation for the cell endpoint registry. The plane remains
 * the authority; this mirrors its wire grammar so the dialog can reject a bad
 * line before spending a request.
 */

export type CellEndpointValidationError =
  | { kind: 'tooMany'; count: number }
  | { kind: 'invalid'; line: number }
  | { kind: 'duplicate'; line: number }

interface ParsedCellEndpoint {
  host: string
  port: number
}

function validIpv4(host: string): boolean {
  const parts = host.split('.')
  if (parts.length !== 4) return false
  return parts.every((part) => {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return false
    return Number(part) <= 255
  })
}

function numericDottedQuad(host: string): boolean {
  return /^[0-9]+(\.[0-9]+){3}$/.test(host)
}

function validDnsName(host: string): boolean {
  if (host.length > 253) return false
  return host
    .split('.')
    .every(
      (label) =>
        label.length >= 1 &&
        label.length <= 63 &&
        /^[a-z0-9-]+$/.test(label) &&
        !label.startsWith('-') &&
        !label.endsWith('-')
    )
}

/** Strict IPv6 grammar: hex groups, one `::` compression, optional trailing
 * embedded IPv4, no zone identifier. */
function validIpv6(host: string): boolean {
  if (host.length === 0 || host.includes('%')) return false
  let text = host
  const lastColon = text.lastIndexOf(':')
  if (lastColon >= 0 && text.slice(lastColon + 1).includes('.')) {
    if (!validIpv4(text.slice(lastColon + 1))) return false
    text = `${text.slice(0, lastColon + 1)}0:0`
  }
  const compressed = text.split('::')
  if (compressed.length > 2) return false
  const groups = (value: string | undefined) => (value ? value.split(':') : [])
  let all: string[]
  if (compressed.length === 2) {
    const left = groups(compressed[0])
    const right = groups(compressed[1])
    const fill = 8 - left.length - right.length
    if (fill < 1) return false
    all = [...left, ...Array<string>(fill).fill('0'), ...right]
  } else {
    all = text.split(':')
    if (all.length !== 8) return false
  }
  return all.length === 8 && all.every((group) => /^[0-9a-fA-F]{1,4}$/.test(group))
}

function parseCellEndpoint(value: string): ParsedCellEndpoint | null {
  if (value.length === 0 || value.length > 300) return null
  if (/\s/.test(value) || /[@/\\?#]/.test(value)) return null

  let host: string
  let portText: string
  if (value.startsWith('[')) {
    const close = value.indexOf(']')
    if (close < 0 || value[close + 1] !== ':') return null
    host = value.slice(1, close)
    portText = value.slice(close + 2)
    if (!validIpv6(host)) return null
    host = host.toLowerCase()
  } else {
    const split = value.lastIndexOf(':')
    if (split < 0) return null
    host = value.slice(0, split)
    portText = value.slice(split + 1)
    if (host.includes(':')) return null
    host = host.toLowerCase().replace(/\.$/, '')
    if (!validIpv4(host) && (numericDottedQuad(host) || !validDnsName(host))) return null
  }

  if (!/^[0-9]+$/.test(portText)) return null
  const port = Number(portText)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

function formatCellEndpoint(parsed: ParsedCellEndpoint): string {
  const host = parsed.host.includes(':') ? `[${parsed.host}]` : parsed.host
  return `${host}:${parsed.port}`
}

/** Validate textarea lines. Blank lines are ignored without renumbering the
 * non-blank lines the operator still sees. An empty list is valid here because
 * the dialog uses it for the explicitly confirmed edge-registry clear. */
export function validateCellEndpointLines(lines: string[]): CellEndpointValidationError | null {
  const entries = lines
    .map((line, index) => ({ value: line.trim(), line: index + 1 }))
    .filter((entry) => entry.value.length > 0)
  if (entries.length > 8) return { kind: 'tooMany', count: entries.length }
  const seen: string[] = []
  for (const entry of entries) {
    const parsed = parseCellEndpoint(entry.value)
    if (!parsed) return { kind: 'invalid', line: entry.line }
    const canonical = formatCellEndpoint(parsed)
    if (seen.includes(canonical)) return { kind: 'duplicate', line: entry.line }
    seen.push(canonical)
  }
  return null
}
