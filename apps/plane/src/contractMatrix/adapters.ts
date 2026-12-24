import { bindingRecordSchema } from '../admin/bindingSchema.js'
import { parseGitQueueBindingTarget } from '../admin/gitDeploymentResources.js'
import { sendQueueMessagesInput } from '../admin/services/queues.js'
import { createTeamInput } from '../admin/teams.js'
import { contracts } from '../openapi/registry.js'

type SafeParseResult = { success: true; data: unknown } | { success: false; error: unknown }
interface SafeParseSchema {
  safeParse: (value: unknown) => SafeParseResult
}

export interface MatrixCase {
  id: string
  kind: string
  layer?: string
  adapter: string
  entryId?: string
  path?: string
  input?: { kind: string; value?: unknown }
  base?: Record<string, unknown>
  operationKey?: string
  operationPart?: string
  values?: Record<string, string>
  expect: { outcome: string; presence?: string; value?: unknown }
}

export interface StructuralResult {
  status: 'passed' | 'failed'
  detail: string
}

type PathSegment = { key: string; arrayItem: boolean }

function parseFieldPath(path: string): PathSegment[] {
  return path.split('.').map((part) => ({
    key: part === '*' ? 'contractkey' : part.replace(/\[\]$/, ''),
    arrayItem: part.endsWith('[]'),
  }))
}

function cloneValue<T>(value: T): T {
  if (value === undefined) return value
  return JSON.parse(JSON.stringify(value)) as T
}

function containerFor(base: Record<string, unknown>, segments: PathSegment[]) {
  let node: Record<string, unknown> | unknown[] = base
  for (const segment of segments) {
    if (Array.isArray(node)) {
      if (!node[0] || typeof node[0] !== 'object') node[0] = {}
      node = node[0] as Record<string, unknown>
    }
    if (segment.arrayItem) {
      const current = (node as Record<string, unknown>)[segment.key]
      if (!Array.isArray(current)) (node as Record<string, unknown>)[segment.key] = []
      node = current as unknown[]
    } else {
      const current = (node as Record<string, unknown>)[segment.key]
      if (!current || typeof current !== 'object' || Array.isArray(current)) {
        ;(node as Record<string, unknown>)[segment.key] = {}
      }
      node = (node as Record<string, unknown>)[segment.key] as Record<string, unknown>
    }
  }
  return node
}

function withField(base: Record<string, unknown>, path: string, input: MatrixCase['input']) {
  const out = cloneValue(base) ?? {}
  // Each [] selects the first fixture element, including nested arrays.
  if (path.includes('[][]') || (path.includes('[].') && path.endsWith('[]'))) {
    const keys = path.replaceAll('[]', '.0').split('.')
    const lastKey = keys.pop()!
    let parent = out
    for (const key of keys) parent = parent[key] as Record<string, unknown>
    if (input?.kind === 'omit') delete parent[lastKey]
    else parent[lastKey] = input?.kind === 'null' ? null : input?.value
    return out
  }
  const segments = parseFieldPath(path)
  const last = segments[segments.length - 1]
  if (!last) return out
  const recordWildcard = path.endsWith('.*')
  const parent = containerFor(
    out,
    recordWildcard && input?.kind === 'omit' ? segments.slice(0, -2) : segments.slice(0, -1)
  )
  if (input?.kind === 'omit') {
    if (recordWildcard) {
      delete (parent as Record<string, unknown>)[segments[segments.length - 2]!.key]
      return out
    }
    if (Array.isArray(parent)) {
      if (!parent[0] || typeof parent[0] !== 'object') parent[0] = {}
      delete (parent[0] as Record<string, unknown>)[last.key]
    } else delete (parent as Record<string, unknown>)[last.key]
    return out
  }
  const raw = input?.kind === 'null' ? null : input?.value
  const value = last.arrayItem && !path.includes('[].') && input?.kind !== 'null' ? [raw] : raw
  if (Array.isArray(parent)) {
    if (!parent[0] || typeof parent[0] !== 'object') parent[0] = {}
    ;(parent[0] as Record<string, unknown>)[last.key] = value
  } else (parent as Record<string, unknown>)[last.key] = value
  return out
}

function getDeepValue(value: Record<string, unknown>, path: string) {
  if (path.includes('[][]') || (path.includes('[].') && path.endsWith('[]'))) {
    let current: unknown = value
    for (const key of path.replaceAll('[]', '.0').split('.')) {
      if (!current || typeof current !== 'object' || !Object.hasOwn(current, key))
        return { existed: false }
      current = (current as Record<string, unknown>)[key]
    }
    return { existed: true, value: current }
  }
  const segments = parseFieldPath(path)
  let node: unknown = value
  let existed = true
  for (const segment of segments) {
    if (segment.arrayItem) {
      if (!node || typeof node !== 'object' || Array.isArray(node)) return { existed: false }
      const record = node as Record<string, unknown>
      if (!Object.prototype.hasOwnProperty.call(record, segment.key)) return { existed: false }
      node = record[segment.key]
      if (segment.key === segments[segments.length - 1]?.key && path.endsWith('[]')) {
        return { existed: true, value: node }
      }
      if (!Array.isArray(node) || node.length === 0) return { existed: false }
      node = node[0]
      continue
    }
    if (!node || typeof node !== 'object' || Array.isArray(node)) return { existed: false }
    const record = node as Record<string, unknown>
    if (!Object.prototype.hasOwnProperty.call(record, segment.key)) {
      existed = false
      node = undefined
      break
    }
    node = record[segment.key]
  }
  return { existed, value: node }
}

function parseResult(parse: () => unknown): { ok: boolean; value?: unknown; error?: unknown } {
  try {
    return { ok: true, value: parse() }
  } catch (error) {
    return { ok: false, error }
  }
}

function checkPresence(
  value: Record<string, unknown>,
  path: string,
  input: MatrixCase['input'],
  expected: MatrixCase['expect']
): string | null {
  const actual = getDeepValue(
    value,
    expected.presence === 'default' && path.endsWith('.*') ? path.slice(0, -2) : path
  )
  const expectedValue = path.endsWith('[]') && !path.includes('[].') ? [input?.value] : input?.value
  const actualValue = actual.value
  if (expected.presence === 'absent' && actual.existed) return `expected ${path} to be absent`
  if (expected.presence === 'keep-null' && (!actual.existed || actualValue !== null)) {
    return `expected ${path} to be explicit null, got ${String(actualValue)}`
  }
  if (expected.presence === 'store-null' && (!actual.existed || actualValue !== null)) {
    return `expected ${path} to store null, got ${String(actualValue)}`
  }
  if (
    expected.presence === 'default' &&
    (!actual.existed || JSON.stringify(actualValue) !== JSON.stringify(expected.value))
  ) {
    return `expected ${path} to default to ${String(expected.value)}, got ${String(actualValue)}`
  }
  if (
    expected.presence === 'value' &&
    JSON.stringify(actualValue) !== JSON.stringify(expectedValue)
  ) {
    return `expected ${path}=${String(input?.value)}, got ${String(actualValue)}`
  }
  return null
}

function bindingBase(entryId: string): Record<string, unknown> {
  if (entryId.startsWith('binding.queue.')) {
    return { name: 'Q', type: 'QUEUE', resourceId: 'a'.repeat(26) }
  }
  if (entryId.startsWith('binding.vectorize.')) {
    return {
      name: 'V',
      type: 'VECTORIZE',
      resourceId: 'a'.repeat(26),
      indexName: 'index',
      dimensions: 768,
      metric: 'cosine',
    }
  }
  if (entryId.startsWith('binding.service.')) {
    return { name: 'S', type: 'SERVICE', resourceId: 'team-a:worker-a' }
  }
  if (entryId.startsWith('binding.mtlsCertificate.')) {
    return { name: 'M', type: 'MTLS_CERTIFICATE', resourceId: 'a'.repeat(26) }
  }
  throw new Error(`no binding base fixture for ${entryId}`)
}

export function executeStructuralCase(testCase: MatrixCase): StructuralResult {
  let outcome: { ok: boolean; value?: unknown; error?: unknown }
  let path = testCase.path ?? ''
  if (testCase.adapter === 'derivedBindingParser') {
    const input = withField({ ...(testCase.base ?? {}) }, path, testCase.input)
    const parsed = bindingRecordSchema.safeParse(input)
    outcome = parsed.success
      ? { ok: true, value: parsed.data as Record<string, unknown> }
      : { ok: false, error: parsed.error }
  } else if (testCase.adapter === 'derivedOperationParser') {
    const contractEntry = Object.entries(contracts).find(
      ([key]) => key.replace(/:([A-Za-z0-9_]+)/g, '{$1}') === testCase.operationKey
    )
    if (!contractEntry)
      return { status: 'failed', detail: `unknown operation contract ${testCase.operationKey}` }
    const contract = contractEntry[1] as {
      body?: SafeParseSchema
      query?: SafeParseSchema
    }
    const schema = testCase.operationPart === 'query' ? contract.query : contract.body
    if (!schema)
      return {
        status: 'failed',
        detail: `operation contract lacks ${testCase.operationPart} schema`,
      }
    const input =
      testCase.input?.kind === 'root-fixture'
        ? testCase.input.value
        : withField({ ...(testCase.base ?? {}) }, path, testCase.input)
    const parsed = schema.safeParse(input)
    outcome = parsed.success
      ? { ok: true, value: parsed.data as Record<string, unknown> }
      : { ok: false, error: parsed.error }
  } else if (testCase.adapter === 'bindingRecord') {
    const input = withField(bindingBase(testCase.entryId ?? ''), path, testCase.input)
    const parsed = bindingRecordSchema.safeParse(input)
    outcome = parsed.success
      ? { ok: true, value: parsed.data as Record<string, unknown> }
      : { ok: false, error: parsed.error }
  } else if (testCase.adapter === 'gitQueueDelay') {
    const target = withField({ queue: 'queue-a' }, path, testCase.input)
    outcome = parseResult(() => parseGitQueueBindingTarget('Q', target))
  } else if (testCase.adapter === 'teamCreateInput') {
    const input = withField({ name: 'Team' }, path, testCase.input)
    const parsed = createTeamInput.safeParse(input)
    outcome = parsed.success
      ? { ok: true, value: parsed.data as Record<string, unknown> }
      : { ok: false, error: parsed.error }
  } else if (testCase.adapter === 'queueMessageInput') {
    return executeQueueMessageCase(testCase)
  } else {
    return { status: 'failed', detail: `unsupported structural adapter ${testCase.adapter}` }
  }

  const expectReject = testCase.expect.outcome === 'reject'
  if (expectReject && outcome.ok)
    return { status: 'failed', detail: 'expected rejection but input parsed' }
  if (!expectReject && !outcome.ok) {
    return {
      status: 'failed',
      detail: `expected acceptance but input rejected: ${String(outcome.error)}`,
    }
  }
  if (!expectReject && outcome.ok && path) {
    const mismatch = checkPresence(
      outcome.value as Record<string, unknown>,
      path,
      testCase.input,
      testCase.expect
    )
    if (mismatch) return { status: 'failed', detail: mismatch }
  }
  return {
    status: 'passed',
    detail: expectReject ? 'rejected as declared' : 'accepted as declared',
  }
}

function bodyFor(kind: string): string {
  if (kind === 'jsonText') return '{"x":1}'
  if (kind === 'base64Valid') return 'aGk='
  if (kind === 'base64Invalid') return '%%%'
  return 'hello'
}

function executeQueueMessageCase(testCase: MatrixCase): StructuralResult {
  const values = testCase.values ?? {}
  const message: Record<string, unknown> = { body: bodyFor(values.bodyKind ?? 'plain') }
  if (values.contentType !== 'omit') message.contentType = values.contentType
  if (values.encoding !== 'omit') message.encoding = values.encoding
  const parsed = sendQueueMessagesInput.safeParse({ messages: [message] })
  const expectReject = testCase.expect.outcome === 'reject'
  if (expectReject && parsed.success) {
    return { status: 'failed', detail: `expected rejection for ${JSON.stringify(values)}` }
  }
  if (!expectReject && !parsed.success) {
    return {
      status: 'failed',
      detail: `expected acceptance for ${JSON.stringify(values)}: ${parsed.error.message}`,
    }
  }
  return {
    status: 'passed',
    detail: expectReject ? 'rejected as declared' : 'accepted as declared',
  }
}
