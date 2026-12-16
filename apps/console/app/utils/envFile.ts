export interface EnvEntry {
  key: string
  value: string
}

export interface EnvFileError {
  line: number
  kind: 'invalidAssignment' | 'invalidQuotedValue' | 'duplicateKey'
  key?: string
}

export function parseEnvFile(text: string): { entries: EnvEntry[]; errors: EnvFileError[] } {
  const entries: EnvEntry[] = []
  const errors: EnvFileError[] = []
  const seen = new Set<string>()
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trimStart()
    if (!line || line.startsWith('#')) continue
    const start = i + 1
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]{0,127})\s*=\s*(.*)$/.exec(line)
    if (!match) {
      errors.push({ line: start, kind: 'invalidAssignment' })
      continue
    }
    const key = match[1]!
    let value = match[2]!
    const quote = value[0]
    if (quote === '"' || quote === "'") {
      let decoded = ''
      let closed = false
      let position = 1
      for (;;) {
        while (position < value.length) {
          const ch = value[position++]!
          if (ch === quote) {
            closed = true
            break
          }
          if (ch === '\\' && quote === '"' && position < value.length) {
            const next = value[position++]!
            const escapes: Record<string, string> = {
              n: '\n',
              r: '\r',
              t: '\t',
              '"': '"',
              '\\': '\\',
            }
            decoded += escapes[next] ?? '\\' + next
          } else decoded += ch
        }
        if (closed || i + 1 === lines.length) break
        decoded += '\n'
        value = lines[++i]!
        position = 0
      }
      if (!closed || !/^\s*(?:#.*)?$/.test(value.slice(position))) {
        errors.push({ line: start, kind: 'invalidQuotedValue', key })
        continue
      }
      value = decoded
    } else value = value.replace(/\s*#.*$/, '').trimEnd()
    if (seen.has(key)) errors.push({ line: start, kind: 'duplicateKey', key })
    else entries.push({ key, value })
    seen.add(key)
  }
  return { entries, errors }
}

export function formatEnvFile(entries: readonly EnvEntry[]): string {
  return entries
    .map(({ key, value }) => {
      const escaped = value
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
      return `${key}="${escaped}"`
    })
    .join('\n')
}
