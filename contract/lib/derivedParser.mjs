/** Generates parser-layer cases from the approved derived Zod surface. The
 * expectations are data in the approved snapshot, not the schema being parsed
 * during the test run, so an unreviewed schema drift cannot approve itself.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'

export function validString(field) {
  const c = field.constraints ?? {}
  const pattern = String(c.pattern ?? '')
  if (field.type === 'literal') return field.values?.[0]
  if (field.type === 'enum') return field.values?.[0]
  if (c.stringFormat === 'email') return 'user@example.test'
  if (c.stringFormat === 'url') return 'https://example.test/'
  if (pattern === '^gen-[0-9a-f]{16}-[0-9a-f]{16}\\.sqlite$')
    return `gen-${'a'.repeat(16)}-${'a'.repeat(16)}.sqlite`
  if (pattern === '^[0-9a-z]{26}$' || pattern === '^[a-z0-9]{26}$') return 'a'.repeat(26)
  if (pattern === '^age1[02-9ac-hj-np-z]{58}$') return `age1${'q'.repeat(58)}`
  if (
    pattern ===
    '^v(0|[1-9]\\d{0,9})\\.(0|[1-9]\\d{0,9})\\.(0|[1-9]\\d{0,9})(?:-rc\\.(0|[1-9]\\d{0,9}))?$'
  )
    return 'v1.0.0'
  if (pattern === '^[0-9a-f]{64}$') return 'a'.repeat(64)
  if (pattern === '^[0-9a-f]{32}$') return 'a'.repeat(32)
  if (pattern === '^[A-Za-z0-9_-]{43}$') return 'a'.repeat(43)
  if (pattern === '^[A-Za-z0-9._~-]{43,128}$') return 'a'.repeat(43)
  if (pattern === '^ofi_[0-9a-f]{64}$') return `ofi_${'a'.repeat(64)}`
  if (pattern === '^ofr_[0-9a-f]{64}$') return `ofr_${'a'.repeat(64)}`
  if (pattern === '^ofpp_[0-9a-f]{64}$') return `ofpp_${'a'.repeat(64)}`
  if (pattern.startsWith('^ofpg:')) return 'ofpg:resource'
  if (pattern.includes('[a-z0-9-]{0,62}:')) return 'team-a:worker-a'
  if (pattern === '^[a-z0-9_.]{1,120}(\\.\\*)?$') return 'console.contract_probe'
  if (pattern === '^(console|update)\\.[a-z0-9_.]{1,100}$') return 'console.contract_probe'
  if (pattern === '^[1-9][0-9]{0,18}$') return '1'
  if (pattern === '^[1-9][0-9]*$') return '1'
  if (pattern === '^[1-9][0-9]{0,17}$') return '1'
  if (pattern === '^([1-9]|[1-9][0-9]|[1-4][0-9]{2}|500)$') return '20'
  if (pattern === '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$') return '2025-01'
  if (pattern === '^\\d+$') return '1000'
  if (pattern === '^[0-9]{1,3}$') return '10'
  if (pattern === '^([1-5]xx|\\d{3})$') return '200'
  if (pattern === '^[a-z][a-z0-9_]{0,31}$') return 'team_id'
  if (pattern === '^[a-z][a-z0-9_]{0,63}$') return 'memory_bytes'
  if (pattern === '^[0-9]{1,3}(\\.[0-9]{1,3})?$') return '8.4'
  if (pattern === '^\\d{4}-\\d{2}-\\d{2}$') return '2025-01-01'
  if (pattern.includes('T(?:') || pattern.includes('T(?:')) return '2025-01-01T00:00:00Z'
  if (pattern === '^[!-~]{10,512}$') return 'a'.repeat(32)
  if (pattern === '^[!-~]{16,256}$') return 'a'.repeat(32)
  if (pattern === '^[0-9]{1,39}$') return '1'
  if (pattern === '^[0-9a-f]{40}$' || pattern === '^(?!0{40}$)[0-9a-f]{40}$') return 'a'.repeat(40)
  if (pattern === '^[a-fA-F0-9]{4,40}$') return 'aaaa'
  if (pattern === '^([1-9][0-9]?|100)$') return '20'
  if (pattern === '^([1-9][0-9]?|[1-4][0-9]{2}|500)$') return '20'
  if (pattern === '^gc[a-z0-9]{24}$') return `gc${'a'.repeat(24)}`
  if (pattern === '^[0-9a-f]{64}$') return 'a'.repeat(64)
  if (pattern === '^\\/[\\x21-\\x7e]*$') return '/valid'
  if (pattern === '^[a-z]{2}(?:-[a-z0-9]+)+-\\d+$') return 'ab-c-1'
  if (pattern.includes('00000000-0000-0000-0000-000000000000'))
    return '00000000-0000-0000-0000-000000000000'
  if (pattern === '^[A-Za-z0-9_.:@-]{1,100}$') return 'actor@example.test'
  if (pattern === '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$') return 'valid-name'
  if (pattern === '^[a-z0-9][a-z0-9-]{0,62}$') return 'valid-name'
  if (pattern === '^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$') return 'valid.name'
  if (pattern === '^vol_[0-9a-z]{1,64}$') return 'vol_contract'
  if (pattern === '^vbk_[0-9a-z]{1,64}$') return 'vbk_contract'
  if (pattern === STEP_UP_ACTION_PATTERN) return 'workers.delete'
  if (pattern === '^\\/[\\x21\\x22\\x24-\\x3e\\x40-\\x7e]*$')
    return '/api/v1/cells/c1/teams/t1/workers/app'
  if (pattern.startsWith('^\\/')) return '/valid'
  if (c.minLength && c.minLength > 1) return 'a'.repeat(c.minLength)
  return 'valid'
}

export function validValue(field) {
  const c = field.constraints ?? {}
  if (field.type === 'string') return validString(field)
  if (field.type === 'boolean') return true
  if (field.type === 'number') return typeof c.minimum === 'number' ? c.minimum : 1
  if (field.type === 'literal' || field.type === 'enum') return field.values?.[0]
  if (field.type === 'union' || field.type === 'unknown') return undefined
  return 'valid'
}

function semanticValidValue(field) {
  if ((field.path === 'since' || field.path === 'until') && field.type === 'pipe') return 1
  // Watch query cursors carry decimal seq values as strings.
  if (
    field.path === 'since' &&
    field.type === 'string' &&
    String(field.constraints?.pattern ?? '') === '^(0|[1-9][0-9]{0,15})$'
  )
    return '0'
  if (
    field.path === 'wait' &&
    field.type === 'string' &&
    String(field.constraints?.pattern ?? '') === '^(0|[1-9][0-9]{0,2})(\\.[0-9]{1,3})?$'
  )
    return '0'
  // Boolean query flags arrive as enum strings behind a transform.
  if (field.path === 'includeInternal' && field.type === 'pipe') return 'true'
  if (field.path === 'template.tag') return '18.7'
  if (field.path === 'allowCidrs') return ['198.51.100.0/24']
  if (field.path === 'assetsBasePath') return '/assets/'
  if (field.path === 'assetsRunWorkerFirst[]') return '/'
  if (field.path === 'volumes[].mountPath') return '/data'
  if (field.path === 'vars.*') return 'record-value'
  if (field.path === 'details.*') return 'record-value'
  if (field.path === 'jsonVars') return {}
  if (field.path === 'privateKeyPem')
    return `-----BEGIN PRIVATE KEY-----\n${'a'.repeat(24)}\n-----END PRIVATE KEY-----`
  if (field.path === 'privateKeySecretRef' || field.path === 'webhookSecretRef')
    return 'env-file:CONTRACT_SECRET_REF'
  if (field.path === 'input.url') return 'https://example.test/'
  if (field.path === 'writerAddr') return 'https://example.test'
  if (field.path === 'repositoryPrefix') return 'valid/'
  if (field.path === 'templateInput.autoDomain') return false
  if (field.path === 'templateInput.services.*') return {}
  if (field.path === 'instance') return 'lite'
  if (
    field.path === 'before' &&
    field.constraints?.['check:custom'] === true &&
    field.constraints?.maxLength === 48
  )
    return '1:1'
  if (
    field.path === 'afterId' &&
    field.constraints?.['check:custom'] === true &&
    field.constraints?.maxLength === 38
  )
    return '1'
  if (field.path === 'params[]') return 'contract-param'
  if (field.path === 'backend')
    return {
      type: 's3',
      bucket: 'contract-bucket',
      region: 'us-east-1',
      credentials: { accessKeyId: 'contract-key', secretAccessKey: 'contract-secret' },
    }
  if (field.path === 'bindings[]') return { name: 'Q', type: 'QUEUE', resourceId: 'a'.repeat(26) }
  if (field.path === 'modules[]')
    return { name: 'main.js', type: 'esModule', text: 'export default {}' }
  return validValue(field)
}

/** Step-up action ids: dotted lowercase segments (`workers.delete`). */
const STEP_UP_ACTION_PATTERN = '^[a-z0-9_]+(\\.[a-z0-9_]+)+$'

function boundedLengthValue(field, length) {
  if (field.constraints?.stringFormat === 'email') {
    const domain = '@example.test'
    // The shortest address has a one-character local part.
    if (length <= domain.length) return length === 0 ? '' : null
    return `${'a'.repeat(length - domain.length)}${domain}`
  }
  if (String(field.constraints?.pattern ?? '') === STEP_UP_ACTION_PATTERN) {
    if (length === 0) return ''
    // The shortest id is `a.a`.
    if (length < 3) return null
    return `${'a'.repeat(length - 2)}.a`
  }
  const bucketPattern = '^[a-z]{2}(?:-[a-z0-9]+)+-\\d+$'
  if (String(field.constraints?.pattern ?? '') === bucketPattern) {
    if (length < 6) return null
    // ab + repeated '-a' groups + '-1'; adjust the final group length to hit length exactly.
    const base = `ab${'-a'.repeat(Math.max(1, Math.floor((length - 5) / 2)))}-1`
    if (base.length === length) return base
    if (base.length < length) return `${base.slice(0, -1)}${'1'.repeat(length - base.length + 1)}`
    return null
  }
  if (field.path === 'template.tag') return '18.7'
  if (field.path === 'privateKeyPem')
    return length < 'PRIVATE KEY'.length
      ? 'a'.repeat(length)
      : 'PRIVATE KEY' + 'a'.repeat(length - 'PRIVATE KEY'.length)
  if (field.path === 'input.url') {
    if (length === 0) return ''
    if (length < 'https://a'.length) return null
    return 'https://' + 'a'.repeat(length - 'https://'.length)
  }
  if (field.path === 'writerAddr') {
    // The refinement requires an http(s) URL with no trailing slash, so the
    // shortest valid value is `https://a`; shorter lengths have no valid case.
    if (length === 0) return ''
    if (length < 'https://a'.length) return null
    return 'https://' + 'a'.repeat(length - 'https://'.length)
  }
  if (field.constraints?.stringFormat === 'url') {
    if (length === 0) return ''
    if (length < 'https://a'.length) return null
    return 'https://' + 'a'.repeat(length - 'https://'.length)
  }
  if (field.path === 'repositoryPrefix') {
    // A lowercase repository path ending in `/`: the shortest valid value is
    // `a/`, so length 1 has no valid case.
    if (length === 0) return ''
    if (length < 2) return null
    return 'a'.repeat(length - 1) + '/'
  }
  if (field.path === 'allowCidrs') return ['198.51.100.0/24']
  if (field.path === 'assetsBasePath') {
    if (length <= 2) return '/'
    return `/${'a'.repeat(length - 2)}/`
  }
  const pattern = String(field.constraints?.pattern ?? '')
  if (pattern.startsWith('^\\/')) return length === 0 ? '' : `/${'a'.repeat(length - 1)}`
  if (
    (field.path === 'before' || field.path === 'afterId') &&
    field.constraints?.['check:custom'] === true
  )
    return length < 11 ? null : `2025-01-01:${'1'.repeat(length - 11)}`
  return 'a'.repeat(length)
}

export function wrongTypeValue(field) {
  if (field.type === 'pipe') return {}
  if (field.type === 'number') return field.constraints?.coerce ? 'not-a-number' : '1'
  if (field.type === 'boolean') return 1
  return 1
}

export function regexNegative(field) {
  const pattern = String(field.constraints?.pattern ?? '')
  if (!pattern) return null
  if (pattern.startsWith('^ofpg:')) return 'wrong-prefix:resource'
  if (pattern.includes('[a-z0-9-]{0,62}:')) return 'missing-colon'
  // A negated control-character class accepts any printable text.
  if (pattern.includes('\\p{Cc}')) return 'bell\u0007char'
  return 'not valid!'
}

export function expectationForDerived(field, input) {
  if (input.expectReject) return { outcome: 'reject', reason: input.reason }
  if (input.kind === 'omit') {
    if (!field.optional && !field.defaulted)
      return { outcome: 'reject', reason: 'required-omitted' }
    return field.defaulted
      ? { outcome: 'accept', presence: 'default', value: field.defaultValue }
      : { outcome: 'accept', presence: 'absent' }
  }
  if (input.kind === 'null') {
    // Record values whose surface extraction punts to union/unknown cannot
    // prove nullability either way, so they keep the historical accept
    // expectation (vars/details genuinely accept null as an unset marker).
    // A cleanly extracted concrete type is trusted — a non-nullable string
    // record value must reject null.
    return field.nullable ||
      (field.path.includes('*') && (field.type === 'union' || field.type === 'unknown'))
      ? { outcome: 'accept', presence: 'keep-null' }
      : { outcome: 'reject', reason: 'null-not-nullable' }
  }
  return { outcome: 'accept', presence: 'value', value: input.value }
}

function addCase(cases, binding, field, base, input) {
  const suffix = input.label
  cases.push({
    id: `derived.binding.${binding.type}.${field.path}.${suffix}`,
    kind: 'derived-parser-input',
    layer: 'structure',
    adapter: 'derivedBindingParser',
    surface: 'zod-binding',
    bindingType: binding.type,
    path: field.path,
    derivedField: field,
    base,
    input,
    expect: expectationForDerived(field, input),
    basis: {
      kind: 'approved-derived-snapshot',
      ref: 'contract/derived/control-zod-surface-approved.v1.json',
    },
    owner: 'derived-zod-surface',
    status: 'supported',
  })
}

export function generateDerivedZodCases(root, definitions = []) {
  const approved = JSON.parse(
    readFileSync(path.join(root, 'contract/derived/control-zod-surface-approved.v1.json'), 'utf8')
  )
  const cases = []
  const deferred = []
  for (const binding of approved.bindings ?? []) {
    const base = {}
    for (const field of dedupeFieldPaths(binding.fields)) {
      if (field.path.includes('.') || field.path.includes('*')) continue
      const value = semanticValidValue(field)
      if (value !== undefined) setDeepValue(base, field.path, value)
    }
    const seen = new Set()
    for (const field of dedupeFieldPaths(binding.fields)) {
      if (seen.has(field.path)) continue
      seen.add(field.path)
      if (field.path.includes('.') || field.path.includes('*')) {
        deferred.push({
          surface: 'zod-binding',
          bindingType: binding.type,
          path: field.path,
          reason: 'nested/record-keyed parser cases require container-shape fixtures',
        })
        continue
      }
      addCase(cases, binding, field, base, { kind: 'omit', label: 'omit' })
      addCase(cases, binding, field, base, { kind: 'null', label: 'null' })
      addCase(cases, binding, field, base, {
        kind: 'invalid',
        label: 'wrong-type',
        value: wrongTypeValue(field),
        expectReject: true,
        reason: 'wrong-type',
      })
      if (field.type === 'number' && field.constraints?.integer) {
        const min = field.constraints.minimum
        const max = field.constraints.maximum
        if (typeof min === 'number') {
          addCase(cases, binding, field, base, { kind: 'valid', label: 'min', value: min })
          addCase(cases, binding, field, base, {
            kind: 'invalid',
            label: 'below-min',
            value: min - 1,
            expectReject: true,
            reason: 'below-min',
          })
          addCase(cases, binding, field, base, {
            kind: 'invalid',
            label: 'fraction',
            value: min + 0.5,
            expectReject: true,
            reason: 'non-integer',
          })
        }
        if (typeof max === 'number') {
          addCase(cases, binding, field, base, { kind: 'valid', label: 'max', value: max })
          addCase(cases, binding, field, base, {
            kind: 'invalid',
            label: 'above-max',
            value: max + 1,
            expectReject: true,
            reason: 'above-max',
          })
        }
      }
      if (field.type === 'string') {
        const c = field.constraints ?? {}
        if (typeof c.minLength === 'number' && c.minLength > 0) {
          addCase(cases, binding, field, base, {
            kind: 'valid',
            label: 'min-length',
            value: boundedLengthValue(field, c.minLength),
          })
          addCase(cases, binding, field, base, {
            kind: 'invalid',
            label: 'below-min-length',
            value: boundedLengthValue(field, c.minLength - 1),
            expectReject: true,
            reason: 'too-short',
          })
        }
        if (typeof c.maxLength === 'number') {
          addCase(cases, binding, field, base, {
            kind: 'valid',
            label: 'max-length',
            value: boundedLengthValue(field, c.maxLength),
          })
          addCase(cases, binding, field, base, {
            kind: 'invalid',
            label: 'above-max-length',
            value: boundedLengthValue(field, c.maxLength + 1),
            expectReject: true,
            reason: 'too-long',
          })
        }
        const bad = regexNegative(field)
        if (bad)
          addCase(cases, binding, field, base, {
            kind: 'invalid',
            label: 'pattern-negative',
            value: bad,
            expectReject: true,
            reason: 'pattern',
          })
      }
      if (field.type === 'enum' || field.type === 'literal') {
        addCase(cases, binding, field, base, {
          kind: 'invalid',
          label: 'invalid-choice',
          value: '__invalid__',
          expectReject: true,
          reason: 'invalid-choice',
        })
      }
    }
  }
  generateDerivedZodOperationCases(
    approved,
    cases,
    deferred,
    definitions.flatMap((d) => d.rootUnionFixtures ?? [])
  )
  return { cases, deferred }
}

function operationIdPart(key) {
  return key.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
}

/** Cross-field refinements the approved per-field surface cannot express:
 * exactly one member of each group must be non-null. Members are field paths
 * (top-level or nested). The generated base keeps the first member; cases
 * that set another member drop the rest, and cases that omit or null the
 * kept member expect the refinement's rejection. An operation with several
 * independent groups lists them as nested arrays. */
export const EXACTLY_ONE_OF = {
  'PUT /api/v1/backups/volumes/policies body': ['intervalHours', 'dailyAtUtc'],
  'POST /api/v1/cells/{cellId}/teams/{teamId}/browser-run/quick-actions/{action} body': [
    'input.url',
    'input.html',
  ],
  // The binding superRefine requires exactly one credential scope and one
  // repository shape. connectionId and the owner/name pair are deferred
  // (see OPERATION_DEFERRED_FIELDS), so only installationId/repository
  // generate cases; the groups exist so omitting either expects the
  // superRefine rejection instead of the optional-field acceptance.
  'PUT /api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/git-deploy/binding body': [
    ['installationId', 'connectionId'],
    ['repository', 'repositoryOwner', 'repositoryName'],
  ],
}

/** Mutually exclusive optional members: at most one may be set, but unlike
 * EXACTLY_ONE_OF neither is required. The base fixture keeps the first member
 * so every other field exercises a valid object; setting one member drops the
 * others; omitting one never forces a rejection. */
export const AT_MOST_ONE_OF = {
  'GET /api/v1/cells/{cellId}/logs query': ['before', 'afterId'],
  'GET /api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/logs query': ['before', 'afterId'],
  'GET /api/v1/cells/{cellId}/teams/{teamId}/containers/{name}/logs query': ['before', 'afterId'],
  'GET /api/v1/cells/{cellId}/git-deploy/bindings query': ['installationId', 'connectionId'],
}

/** Fields whose valid values depend on sibling fields (or on the current
 * time) in ways the per-field generator cannot construct: a base holding the
 * generated value for such a field fails the cross-field refinement before
 * any per-field case runs, and no drop-the-siblings adjustment makes the
 * setting case valid (the field needs a specific sibling, or forbids the
 * base's provider). These fields stay covered by the contract definitions
 * and by handler tests, but generate no derived parser cases. Keys are
 * `<operation key> <body|query>` as in EXACTLY_ONE_OF, with the approved
 * snapshot's `{parameter}` spelling. */
export const OPERATION_DEFERRED_FIELDS = {
  'PUT /api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/git-deploy/binding body': {
    connectionId:
      'valid only for connection providers (gitlab/gitea), where installationId is forbidden; the base fixture is a github binding',
    repositoryOwner:
      'valid only together with repositoryName and without repository; the base fixture uses the repository shape',
    repositoryName:
      'valid only together with repositoryOwner and without repository; the base fixture uses the repository shape',
  },
  'PUT /api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/git-deploy/build-environment body': {
    '[].name': 'root-array body: the generated base cannot be an array root',
    '[].secret': 'root-array body: the generated base cannot be an array root',
    '[].value': 'root-array body: the generated base cannot be an array root',
  },
  'POST /api/v1/cells/{cellId}/d1/databases/{databaseId}/time-travel body': {
    atMs: 'the future-skew refinement rejects the static maximum case value at any replay time',
  },
}

function exactlyOneGroups(operation, source) {
  const key = `${operation.key} ${source}`
  const groups = []
  for (const [table, required] of [
    [EXACTLY_ONE_OF, true],
    [AT_MOST_ONE_OF, false],
  ]) {
    const value = table[key]
    if (!value) continue
    const lists = Array.isArray(value[0]) ? value : [value]
    for (const members of lists) groups.push({ members, required })
  }
  return groups
}

function getDeepValue(target, fieldPath) {
  let node = target
  for (const segment of parseFieldPath(fieldPath)) {
    if (!node || typeof node !== 'object') return undefined
    node = node[segment.key]
  }
  return node
}

function deleteDeepValue(target, fieldPath) {
  const segments = parseFieldPath(fieldPath)
  let node = target
  for (let i = 0; i < segments.length - 1; i++) {
    if (!node || typeof node !== 'object') return
    node = node[segments[i].key]
  }
  if (node && typeof node === 'object') delete node[segments.at(-1).key]
}

function applyExactlyOneOfBase(operation, source, base) {
  const groups = exactlyOneGroups(operation, source)
  if (!groups.length) return base
  const kept = structuredClone(base)
  for (const group of groups) {
    for (const member of group.members.slice(1)) deleteDeepValue(kept, member)
  }
  return kept
}

function addOperationCase(cases, operation, source, field, base, input) {
  let expect = expectationForDerived(field, input)
  if (operation.key === 'PUT /api/v1/teams/{teamId}/edge-security' && source === 'body') {
    // Omission deletes an array slot. A sparse target ID is invalid even when the array is optional.
    if (field.path === 'rules[].skipRules[]' && input.kind === 'omit')
      expect = { outcome: 'reject', reason: 'missing-target-id' }
    if (
      field.path.startsWith('rules[].skipRules') ||
      (field.path === 'rules[].action' && input.value === 'skip')
    ) {
      base = structuredClone(base)
      const rule = base.rules[0]
      const target =
        field.path === 'rules[].skipRules[]' && typeof input.value === 'string'
          ? input.value
          : 'target'
      base.rules.push({ ...structuredClone(rule), id: target })
      rule.action = 'skip'
      rule.skipRules = [target]
      if (field.path === 'rules[].skipRules' && input.kind === 'omit') rule.action = 'block'
    }
    if (['rules[].countBy', 'rules[].mitigationSeconds'].includes(field.path)) {
      base = structuredClone(base)
      base.rules[0].action = 'limit'
    }
  }
  // A full IPv6 address with an embedded IPv4 suffix and a /128 prefix.
  if (
    operation.key === 'PUT /api/v1/teams/{teamId}/edge-security' &&
    field.path === 'lists[].entries[]' &&
    input.label === 'max-length'
  ) {
    input = { ...input, value: 'ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255/128' }
  }
  for (const group of exactlyOneGroups(operation, source)) {
    if (!group.members.includes(field.path)) continue
    const setsValue = input.kind !== 'omit' && input.kind !== 'null'
    if (setsValue) {
      base = structuredClone(base)
      for (const member of group.members) if (member !== field.path) deleteDeepValue(base, member)
    } else if (
      group.required &&
      getDeepValue(base, field.path) != null &&
      !group.members.some((m) => m !== field.path && getDeepValue(base, m) != null)
    ) {
      expect = { outcome: 'reject', reason: 'exactly-one-of' }
    }
  }
  cases.push({
    id: `derived.operation.${operationIdPart(operation.key)}.${source}.${field.path}.${input.label}`,
    kind: 'derived-parser-input',
    layer: 'structure',
    adapter: 'derivedOperationParser',
    surface: `zod-operation-${source}`,
    operationKey: operation.key,
    operationPart: source,
    path: field.path,
    derivedField: field,
    base,
    input,
    expect,
    basis: {
      kind: 'approved-derived-snapshot',
      ref: 'contract/derived/control-zod-surface-approved.v1.json',
    },
    owner: 'derived-zod-surface',
    status: 'supported',
  })
}

function parseFieldPath(fieldPath) {
  return fieldPath.split('.').map((part) => ({
    key: part === '*' ? 'contractkey' : part.replace(/\[\]$/, ''),
    arrayItem: part.endsWith('[]'),
  }))
}

function setDeepValue(target, fieldPath, value) {
  const segments = parseFieldPath(fieldPath)
  let node = target
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]
    const last = i === segments.length - 1
    if (last) {
      if (segment.arrayItem) {
        if (!(fieldPath.includes('[].') || fieldPath.includes('.*'))) {
          node[segment.key] = Array.isArray(value) ? value : [value]
        } else {
          if (!Array.isArray(node[segment.key])) node[segment.key] = [{}]
          if (!node[segment.key][0] || typeof node[segment.key][0] !== 'object')
            node[segment.key][0] = {}
          node[segment.key][0] = value
        }
      } else node[segment.key] = value
      return
    }
    if (segment.arrayItem) {
      if (!Array.isArray(node[segment.key])) node[segment.key] = [{}]
      if (!node[segment.key][0] || typeof node[segment.key][0] !== 'object')
        node[segment.key][0] = {}
      node = node[segment.key][0]
    } else {
      if (!node[segment.key] || typeof node[segment.key] !== 'object') node[segment.key] = {}
      node = node[segment.key]
    }
  }
}

function dedupeFieldPaths(fields) {
  const byPath = new Map()
  for (const field of fields) {
    const existing = byPath.get(field.path)
    if (!existing) byPath.set(field.path, field)
    else {
      // Array extraction intentionally records container and element wrapper
      // facts. For generated input obligations use the stricter container
      // interpretation; element-nullability remains a separate deferred concern.
      const merged = {
        ...existing,
        optional: existing.optional || field.optional,
        nullable: existing.nullable || field.nullable,
        defaulted: existing.defaulted || field.defaulted,
      }
      const defaultValue = existing.defaultValue ?? field.defaultValue
      if (defaultValue !== undefined) merged.defaultValue = defaultValue
      byPath.set(field.path, merged)
    }
  }
  return [...byPath.values()]
}

function constructDeepBase(fields) {
  const base = {}
  const testable = []
  const deferred = []
  let constructible = true
  for (const field of dedupeFieldPaths(fields)) {
    const recordLike = field.path.includes('*')
    const unsupportedType = field.type === 'union' || field.type === 'unknown'
    const value = semanticValidValue(field)
    if ((recordLike || unsupportedType) && value === undefined) {
      if (!field.optional) constructible = false
      deferred.push({
        path: field.path,
        reason: recordLike
          ? 'record-keyed field requires key-shape fixtures'
          : `${field.type} requires a semantic union fixture`,
      })
      continue
    }
    if (value === undefined) {
      if (!field.optional && !field.defaulted) constructible = false
      deferred.push({ path: field.path, reason: `${field.type} has no generated valid value` })
      continue
    }
    if (field.defaulted && field.defaultValue === undefined) {
      deferred.push({
        path: field.path,
        reason: 'default value is not represented in approved surface',
      })
      continue
    }
    setDeepValue(base, field.path, value)
    testable.push(field)
  }
  return { base, testable, deferred, constructible }
}

function operationInputCases(operation, source, fields, cases, deferred, rootFixtures) {
  const rootUnion = fields.length === 1 && fields[0].path === '<root>' && fields[0].type === 'union'
  if (rootUnion) {
    const validRoot = {
      kind: 'webhook',
      name: 'contract-webhook',
      url: 'https://example.invalid/hook',
      events: ['worker.deploy.failed'],
    }
    const fixture = rootFixtures.find((f) => f.operationKey === operation.key && f.part === source)
    if (!fixture && !/\/notifications\/channels$/.test(operation.key))
      throw new Error(`root union fixture missing: ${operation.key} ${source}`)
    if (fixture?.deriveBranchFields) {
      if (!fields[0].branches?.length)
        throw new Error(`root union branch schema missing: ${operation.key}`)
      for (const [index, branch] of fields[0].branches.entries()) {
        const branchCases = []
        operationInputCases(operation, source, branch, branchCases, deferred, rootFixtures)
        for (const row of branchCases) {
          row.id = row.id.replace(`.${source}.`, `.${source}.union-branch-${index}.`)
          row.unionBranch = index
          cases.push(row)
        }
      }
    }
    const rows = fixture
      ? fixture.cases.map((row) => [row.label, row.value, row.outcome])
      : [
          ['valid-webhook-branch', validRoot, 'accept'],
          ['invalid-discriminant', { ...validRoot, kind: 'invalid-kind' }, 'reject'],
          [
            'missing-discriminant',
            Object.fromEntries(Object.entries(validRoot).filter(([key]) => key !== 'kind')),
            'reject',
          ],
        ]
    for (const [label, value, outcome] of rows) {
      cases.push({
        id: `derived.operation.${operationIdPart(operation.key)}.${source}.root-union.${label}`,
        kind: 'derived-parser-input',
        layer: 'structure',
        adapter: 'derivedOperationParser',
        surface: `zod-operation-${source}`,
        operationKey: operation.key,
        operationPart: source,
        path: '',
        derivedField: fields[0],
        base: {},
        input: { kind: 'root-fixture', label, value },
        expect: { outcome },
        basis: {
          kind: 'approved-derived-snapshot',
          ref: 'contract/derived/control-zod-surface-approved.v1.json',
        },
        owner: 'derived-zod-surface',
        status: 'supported',
      })
    }
    return
  }
  const deferredFields = OPERATION_DEFERRED_FIELDS[`${operation.key} ${source}`] ?? {}
  const activeFields = fields.filter((field) => {
    const reason = deferredFields[field.path]
    if (reason === undefined) return true
    deferred.push({
      surface: `zod-operation-${source}`,
      operation: operation.key,
      path: field.path,
      reason,
    })
    return false
  })
  const flat = constructDeepBase(activeFields)
  flat.base = applyExactlyOneOfBase(operation, source, flat.base)
  if (source === 'body' && operation.key === 'PUT /api/v1/teams/{teamId}/edge-security') {
    // Nested OR/AND conditions and a real network are required for a valid seed.
    const rule = flat.base.rules[0]
    delete rule.skipRules
    delete rule.countBy
    delete rule.mitigationSeconds
    rule.id = 'login-rule'
    rule.groups = [[{ field: 'path', name: '', op: 'is', value: '/login' }]]
    delete rule['groups[]']
    flat.base.lists[0].entries = ['192.0.2.0/24']
  }
  for (const item of flat.deferred)
    deferred.push({ surface: `zod-operation-${source}`, operation: operation.key, ...item })
  if (!flat.constructible) {
    deferred.push({
      surface: `zod-operation-${source}`,
      operation: operation.key,
      path: '<root>',
      reason: 'required complex field prevents generated valid fixture',
    })
    return
  }
  const seen = new Set()
  for (const field of flat.testable) {
    if (seen.has(field.path)) continue
    seen.add(field.path)
    addOperationCase(cases, operation, source, field, flat.base, { kind: 'omit', label: 'omit' })
    addOperationCase(cases, operation, source, field, flat.base, { kind: 'null', label: 'null' })
    if (field.type !== 'unknown' && field.path !== 'vars.*')
      addOperationCase(cases, operation, source, field, flat.base, {
        kind: 'invalid',
        label: 'wrong-type',
        value: wrongTypeValue(field),
        expectReject: true,
        reason: 'wrong-type',
      })
    if (field.type === 'number' && field.constraints?.integer) {
      const min = field.constraints.minimum
      const max = field.constraints.maximum
      if (typeof min === 'number') {
        addOperationCase(cases, operation, source, field, flat.base, {
          kind: 'valid',
          label: 'min',
          value: min,
        })
        addOperationCase(cases, operation, source, field, flat.base, {
          kind: 'invalid',
          label: 'below-min',
          value: min - 1,
          expectReject: true,
          reason: 'below-min',
        })
      }
      if (typeof max === 'number') {
        addOperationCase(cases, operation, source, field, flat.base, {
          kind: 'valid',
          label: 'max',
          value: max,
        })
        addOperationCase(cases, operation, source, field, flat.base, {
          kind: 'invalid',
          label: 'above-max',
          value: max + 1,
          expectReject: true,
          reason: 'above-max',
        })
      }
    }
    if (field.type === 'string') {
      const c = field.constraints ?? {}
      if (typeof c.minLength === 'number' && c.minLength > 0) {
        if (boundedLengthValue(field, c.minLength) !== null)
          addOperationCase(cases, operation, source, field, flat.base, {
            kind: 'valid',
            label: 'min-length',
            value: boundedLengthValue(field, c.minLength),
          })
        addOperationCase(cases, operation, source, field, flat.base, {
          kind: 'invalid',
          label: 'below-min-length',
          value: boundedLengthValue(field, c.minLength - 1),
          expectReject: true,
          reason: 'too-short',
        })
      }
      if (typeof c.maxLength === 'number') {
        if (boundedLengthValue(field, c.maxLength) !== null)
          addOperationCase(cases, operation, source, field, flat.base, {
            kind: 'valid',
            label: 'max-length',
            value: boundedLengthValue(field, c.maxLength),
          })
        addOperationCase(cases, operation, source, field, flat.base, {
          kind: 'invalid',
          label: 'above-max-length',
          value: boundedLengthValue(field, c.maxLength + 1),
          expectReject: true,
          reason: 'too-long',
        })
      }
      const bad = regexNegative(field)
      if (bad)
        addOperationCase(cases, operation, source, field, flat.base, {
          kind: 'invalid',
          label: 'pattern-negative',
          value: bad,
          expectReject: true,
          reason: 'pattern',
        })
    }
    if (field.type === 'enum' || field.type === 'literal') {
      addOperationCase(cases, operation, source, field, flat.base, {
        kind: 'invalid',
        label: 'invalid-choice',
        value: '__invalid__',
        expectReject: true,
        reason: 'invalid-choice',
      })
    }
  }
}

export function generateDerivedZodOperationCases(approved, cases, deferred, rootFixtures = []) {
  const seen = new Set()
  for (const fixture of rootFixtures) {
    const key = `${fixture.operationKey} ${fixture.part}`
    if (seen.has(key)) throw new Error(`duplicate root union fixture: ${key}`)
    seen.add(key)
    const operation = approved.operations?.find((o) => o.key === fixture.operationKey)
    if (
      !operation?.[`${fixture.part}Fields`]?.some((f) => f.path === '<root>' && f.type === 'union')
    )
      throw new Error(`dangling root union fixture: ${key}`)
  }
  for (const [key, deferredFields] of Object.entries(OPERATION_DEFERRED_FIELDS)) {
    const part = key.slice(key.lastIndexOf(' ') + 1)
    const operation = approved.operations?.find((o) => `${o.key} ${part}` === key)
    if (!operation) continue
    const paths = new Set((operation[`${part}Fields`] ?? []).map((f) => f.path))
    for (const path of Object.keys(deferredFields)) {
      if (!paths.has(path)) throw new Error(`dangling deferred field: ${key} ${path}`)
    }
  }
  for (const [table, label] of [
    [EXACTLY_ONE_OF, 'exactly-one-of'],
    [AT_MOST_ONE_OF, 'at-most-one-of'],
  ])
    for (const [key, value] of Object.entries(table)) {
      const part = key.slice(key.lastIndexOf(' ') + 1)
      const operation = approved.operations?.find((o) => `${o.key} ${part}` === key)
      if (!operation) continue
      const paths = new Set((operation[`${part}Fields`] ?? []).map((f) => f.path))
      const groups = Array.isArray(value[0]) ? value : [value]
      for (const group of groups) {
        if (!group.every((member) => paths.has(member)))
          throw new Error(`dangling ${label} group: ${key}`)
      }
    }
  for (const operation of approved.operations ?? []) {
    operationInputCases(
      operation,
      'body',
      operation.bodyFields ?? [],
      cases,
      deferred,
      rootFixtures
    )
    operationInputCases(
      operation,
      'query',
      operation.queryFields ?? [],
      cases,
      deferred,
      rootFixtures
    )
  }
}
