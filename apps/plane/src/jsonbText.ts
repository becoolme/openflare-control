/**
 * Byte length of a JSON value as PostgreSQL renders it in `jsonb::text`.
 *
 * Two columns checked by the plane measure `octet_length(metadata::text)`,
 * not the compact JSON the app produced: `jsonb` writes a space after every
 * `:` and `,`, so compact JSON is always the smaller encoding. A limit
 * checked on compact JSON therefore lets a value through that the column
 * constraint rejects, which surfaces as a 500 after the work has run.
 *
 * Key order does not change the rendered length, so this only has to match
 * the scalar encodings. Strings use the same escapes as `jsonb` output.
 * Numbers are stored as `numeric`, whose text form is the plain decimal
 * expansion of the JSON number (for example `1e+21` becomes 21 zeros), which
 * can be much longer than `JSON.stringify`'s exponential form.
 */
export function jsonbTextByteLength(value: unknown): number {
  return Buffer.byteLength(jsonbText(value), 'utf8')
}

function jsonbText(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false'
    case 'number':
      return jsonbNumber(value)
    case 'string':
      // `jsonb` escapes quotes, backslashes and control characters the same
      // way JSON.stringify does, and leaves other UTF-8 bytes as they are.
      return JSON.stringify(value)
    case 'bigint':
      return JSON.stringify(value.toString())
    case 'object': {
      if (value instanceof Date) return JSON.stringify(value.toISOString())
      if (Array.isArray(value)) {
        return `[${value.map((entry) => jsonbText(entry)).join(', ')}]`
      }
      const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .map(([key, entry]) => `${JSON.stringify(key)}: ${jsonbText(entry)}`)
      return `{${entries.join(', ')}}`
    }
    default:
      // Not JSON-serializable: JSON.stringify omits it, so render null.
      return 'null'
  }
}

/** `numeric_out` never uses scientific notation in the double range. */
function jsonbNumber(value: number): string {
  if (!Number.isFinite(value)) return 'null'
  const json = JSON.stringify(value)
  if (!/[eE]/.test(json)) return json
  const match = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(json)
  if (!match) return json
  const sign = match[1] ?? ''
  const fraction = match[3] ?? ''
  const digits = `${match[2]}${fraction}`
  const exponent = Number(match[4]) - fraction.length
  if (exponent >= 0) return `${sign}${digits}${'0'.repeat(exponent)}`
  const point = digits.length + exponent
  if (point > 0) return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`
  return `${sign}0.${'0'.repeat(-point)}${digits}`
}
