/**
 * Small Dockerfile reader used by the detection preview.
 *
 * The preview cannot start a builder, so the only way to prefill a port for a
 * repository that already ships a Dockerfile is to read its final-stage
 * `EXPOSE` instruction. The parser is deliberately conservative: it ignores
 * variable ports and invalid values, and only trusts the last build stage.
 */

const EXPOSE = /^\s*EXPOSE\s+(.+)$/i
const FROM = /^\s*FROM\s+/i

function logicalLines(text: string): string[] {
  const result: string[] = []
  let pending = ''
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim()
    if (!pending && (!line || line.startsWith('#'))) continue
    const continued = line.endsWith('\\')
    pending = `${pending} ${continued ? line.slice(0, -1) : line}`.trim()
    if (!continued) {
      result.push(pending)
      pending = ''
    }
  }
  if (pending) result.push(pending)
  return result
}

function validPort(value: string): number | null {
  const port = Number(value)
  return /^\d{1,5}$/.test(value) && port >= 1 && port <= 65535 ? port : null
}

/**
 * The first valid port in the final stage's `EXPOSE` instruction, or `null`
 * when the Dockerfile exposes no literal port.
 */
export function dockerfileExposePort(text: string): number | null {
  let current: number[] = []
  let sawFrom = false
  for (const line of logicalLines(text)) {
    if (FROM.test(line)) {
      if (sawFrom) current = []
      sawFrom = true
      continue
    }
    const match = EXPOSE.exec(line)
    if (!match) continue
    for (const token of match[1]!.split(/\s+/)) {
      const [portValue] = token.split('/')
      const port = portValue ? validPort(portValue) : null
      if (port !== null && !current.includes(port)) current.push(port)
    }
  }
  return current[0] ?? null
}
