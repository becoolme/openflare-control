import { createHash } from 'node:crypto'
import { BuildCachePolicyError, type JsonValue } from './types.js'

/**
 * Canonical JSON: object keys are sorted, arrays keep their order and output is
 * deterministic across engines. Numbers must be finite because `NaN` and
 * `Infinity` have no JSON representation.
 */
export function canonicalJson(value: JsonValue): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value)
    case 'boolean':
      return value ? 'true' : 'false'
    case 'number':
      if (!Number.isFinite(value))
        throw new BuildCachePolicyError(
          'INVALID_CANONICAL_VALUE',
          'Canonical JSON does not accept non-finite numbers'
        )
      return JSON.stringify(value)
    case 'object':
      break
    default:
      throw new BuildCachePolicyError(
        'INVALID_CANONICAL_VALUE',
        `Canonical JSON does not accept ${typeof value}`
      )
  }

  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`

  const record = value as { readonly [key: string]: JsonValue }
  const keys = Object.keys(record).sort()
  const fields: string[] = []
  for (const key of keys) {
    const item = record[key]
    if (item === undefined)
      throw new BuildCachePolicyError(
        'INVALID_CANONICAL_VALUE',
        `Canonical JSON field ${JSON.stringify(key)} is undefined`
      )
    fields.push(`${JSON.stringify(key)}:${canonicalJson(item)}`)
  }
  return `{${fields.join(',')}}`
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex')
}
