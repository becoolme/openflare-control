import { describe, it, expect } from 'vitest'
import {
  AUDIT_ID_SAMPLE_LIMIT,
  AUDIT_MOVED_RULES_MAX,
  edgeInput,
  edgePolicyAuditChanges,
  edgePolicyAuditDetails,
} from './admin/edgeSecurity.js'
import { sanitizeDetails } from './audit.js'
import { projectEdgePolicy } from './edgeProjection.js'

const match = { field: 'list', name: '', value: 'office', op: 'not' }
const rule = {
  id: 'r',
  name: 'office',
  enabled: true,
  action: 'block',
  simulate: false,
  resource: 'a',
  host: '',
  port: '',
  rate: 4,
  period: 60,
  burst: 1,
  groups: [[match]],
}
const list = { id: 'office', name: 'Office', entries: ['192.0.2.1', '2001:db8::/32'] }
const body = { revision: 0, rules: [rule], lists: [list] }
describe('edge policy validation', () => {
  it.each(['::', '::/0', '::1/128', '192.0.2.0/32', '0.0.0.0/0', '192.0.2.0/24', '2001:db8::/32'])(
    'accepts %s',
    (ip) => {
      expect(edgeInput.safeParse({ ...body, lists: [{ ...list, entries: [ip] }] }).success).toBe(
        true
      )
    }
  )
  it.each([
    '::1/129',
    '10.0.0.1/33',
    'fe80::1%en0',
    '10.0.0.0//2',
    'invalid',
    '192.0.2.1/-1',
    '192.0.2.5/24',
    '2001:db8::1/64',
    '::ffff:192.0.2.0/120',
    '::ffff:192.0.2.1',
  ])('rejects %s in lists and inline conditions', (ip) => {
    const listResult = edgeInput.safeParse({ ...body, lists: [{ ...list, entries: [ip] }] })
    expect(listResult.success).toBe(false)
    expect(listResult.error?.issues[0]?.message).toContain('Invalid IP network')
    const mixedList = edgeInput.safeParse({
      ...body,
      lists: [{ ...list, entries: ['192.0.2.0/24', ip] }],
    })
    expect(mixedList.success).toBe(false)
    const inlineResult = edgeInput.safeParse({
      ...body,
      rules: [
        {
          ...rule,
          groups: [[{ field: 'ip', op: 'is', name: '', value: ip }]],
        },
      ],
    })
    expect(inlineResult.success).toBe(false)
    expect(inlineResult.error?.issues[0]?.message).toContain('Invalid IP network')
  })
  it('accepts canonical IPv4 and IPv6 networks in inline conditions', () => {
    for (const ip of ['192.0.2.0/24', '2001:db8::/32', '192.0.2.1'])
      expect(
        edgeInput.safeParse({
          ...body,
          rules: [
            {
              ...rule,
              groups: [[{ field: 'ip', op: 'is', name: '', value: ip }]],
            },
          ],
        }).success
      ).toBe(true)
  })
  it.each([
    '::1/129',
    '10.0.0.1/33',
    'fe80::1%en0',
    '10.0.0.0//2',
    'invalid',
    '192.0.2.1/-1',
    '192.0.2.5/24',
    '2001:db8::1/64',
    '::ffff:192.0.2.1',
    '::ffff:192.0.2.0/120',
    '::ffff:c000:201',
    '010.0.0.1',
  ])('rejects %s', (ip) => {
    expect(edgeInput.safeParse({ ...body, lists: [{ ...list, entries: [ip] }] }).success).toBe(
      false
    )
  })
  it.each([
    { rules: [rule, rule] },
    { lists: [list, list] },
    { lists: [] },
    { rules: [{ ...rule, id: list.id }] },
    { rules: [{ ...rule, period: 0 }] },
    { rules: [{ ...rule, burst: 0 }] },
    { rules: [{ ...rule, groups: [[]] }] },
    { rules: [{ ...rule, groups: Array(9).fill([match]) }] },
    { rules: [{ ...rule, groups: [Array(9).fill(match)] }] },
    { revision: -1 },
    { extra: true },
  ])('rejects invalid references or bounds %#', (invalid) => {
    expect(edgeInput.safeParse({ ...body, ...invalid }).success).toBe(false)
  })
  it.each([
    ['asn', '4294967296', 'is'],
    ['country', 'USA', 'is'],
    ['header', 'foo', 'is'],
    ['list', 'office', 'contains'],
    ['ip', '127.0.0.1', 'prefix'],
    ['path', '', 'missing'],
  ])('rejects invalid %s conditions', (field, value, op) => {
    expect(
      edgeInput.safeParse({
        ...body,
        rules: [{ ...rule, groups: [[{ ...match, field, value, op }]] }],
      }).success
    ).toBe(false)
  })
  it('projects only enabled rules and used lists and preserves team defaults', () => {
    const p = edgeInput.parse({
      ...body,
      rules: [
        rule,
        { ...rule, id: 'off', enabled: false },
        { ...rule, id: 'team', resource: '', groups: [] },
      ],
    })
    expect(projectEdgePolicy(p, new Set(['a']))?.rules.map((r) => r.id)).toEqual(['r', 'team'])
    expect(projectEdgePolicy(p, new Set(['b']))).toMatchObject({
      rules: [{ id: 'team' }],
      lists: {},
    })
    expect(projectEdgePolicy(edgeInput.parse(body), new Set(['b']))).toBeUndefined()
    expect(projectEdgePolicy(undefined, new Set(['a']))).toBeUndefined()
  })
})

describe('edge policy audit details', () => {
  const longId = (prefix: string, index: number) => {
    const serial = String(index).padStart(3, '0')
    return `${prefix}${serial}${'_'.repeat(64 - prefix.length - serial.length)}`
  }

  it('keeps every ID for small mixed changes', () => {
    const details = edgePolicyAuditDetails(
      3,
      {
        rules: [
          { id: 'keep', value: 1 },
          { id: 'remove', value: 1 },
        ],
        lists: [
          { id: 'list-keep', entries: ['192.0.2.0/24'] },
          { id: 'list-remove', entries: ['192.0.2.0/24'] },
        ],
      },
      {
        rules: [
          { id: 'keep', value: 2 },
          { id: 'add', value: 1 },
        ],
        lists: [
          { id: 'list-keep', entries: ['2001:db8::/32'] },
          { id: 'list-add', entries: ['192.0.2.0/24'] },
        ],
      }
    )
    expect(details).toEqual({
      revision: 3,
      rules: {
        added: { count: 1, sampleIds: ['add'], omittedCount: 0 },
        removed: { count: 1, sampleIds: ['remove'], omittedCount: 0 },
        updated: { count: 1, sampleIds: ['keep'], omittedCount: 0 },
        orderChanged: false,
        moved: [],
        movedTotal: 0,
      },
      lists: {
        added: { count: 1, sampleIds: ['list-add'], omittedCount: 0 },
        removed: { count: 1, sampleIds: ['list-remove'], omittedCount: 0 },
        updated: { count: 1, sampleIds: ['list-keep'], omittedCount: 0 },
      },
    })
  })

  it('preserves the revision and exact counts at maximum size without raw match data', () => {
    const network = '192.0.2.0/24'
    const path = '/sensitive-path'
    const beforeRules = Array.from({ length: 100 }, (_, i) => ({
      id: longId('rule_', i),
      marker: i,
      groups:
        i === 0
          ? [
              [
                { field: 'ip', op: 'is', name: '', value: network },
                { field: 'path', op: 'is', name: '', value: path },
              ],
            ]
          : [],
    }))
    const afterRules = [
      ...beforeRules.slice(0, 8).map((r) => ({ ...r, marker: `changed-${r.marker}` })),
      ...Array.from({ length: 92 }, (_, i) => ({ id: longId('newr_', i + 8), marker: i + 8 })),
    ]
    const beforeLists = Array.from({ length: 32 }, (_, i) => ({
      id: longId('list_', i),
      entries: [network],
    }))
    const afterLists = [
      ...beforeLists.slice(0, 8).map((l) => ({ ...l, entries: ['2001:db8::/32'] })),
      ...Array.from({ length: 24 }, (_, i) => ({
        id: longId('newl_', i + 8),
        entries: [network],
      })),
    ]

    const details = edgePolicyAuditDetails(
      2,
      { rules: beforeRules, lists: beforeLists },
      { rules: afterRules, lists: afterLists }
    )
    expect(details).toMatchObject({
      revision: 2,
      rules: {
        added: { count: 92, omittedCount: 86 },
        removed: { count: 92, omittedCount: 86 },
        updated: { count: 8, omittedCount: 2 },
      },
      lists: {
        added: { count: 24, omittedCount: 18 },
        removed: { count: 24, omittedCount: 18 },
        updated: { count: 8, omittedCount: 2 },
      },
    })
    type Summary = { count: number; sampleIds: string[]; omittedCount: number }
    const typed = details as {
      rules: Record<'added' | 'removed' | 'updated', Summary>
      lists: Record<'added' | 'removed' | 'updated', Summary>
    }
    expect(typed.rules.added.sampleIds).toHaveLength(AUDIT_ID_SAMPLE_LIMIT)
    expect(typed.rules.removed.sampleIds).toHaveLength(AUDIT_ID_SAMPLE_LIMIT)
    expect(typed.rules.updated.sampleIds).toHaveLength(AUDIT_ID_SAMPLE_LIMIT)
    expect(typed.lists.added.sampleIds).toHaveLength(AUDIT_ID_SAMPLE_LIMIT)
    expect(typed.rules.added.sampleIds[0]).toBe(longId('newr_', 8))

    const sanitized = sanitizeDetails(details)
    expect(sanitized).not.toEqual({ truncated: true })
    expect(sanitized).toMatchObject({
      revision: 2,
      rules: {
        added: { count: 92, omittedCount: 86 },
        removed: { count: 92, omittedCount: 86 },
        updated: { count: 8, omittedCount: 2 },
      },
      lists: {
        added: { count: 24, omittedCount: 18 },
        removed: { count: 24, omittedCount: 18 },
        updated: { count: 8, omittedCount: 2 },
      },
    })
    const serialized = JSON.stringify(sanitized)
    expect(serialized.length).toBeLessThanOrEqual(4096)
    expect(serialized).not.toContain(network)
    expect(serialized).not.toContain('2001:db8')
    expect(serialized).not.toContain(path)
  })

  it('fits the details cap with full samples and moved rules at maximum size', () => {
    const rules = Array.from({ length: 100 }, (_, i) => ({ id: longId('rule_', i), marker: i }))
    const lists = Array.from({ length: 32 }, (_, i) => ({ id: longId('list_', i), marker: i }))
    // Keep 90 rules (10 of them updated) in reverse order, drop 10 and add 10;
    // replace a third of the lists the same way.
    const kept = rules
      .slice(0, 90)
      .map((r, i) => (i < 10 ? { ...r, marker: `changed-${i}` } : r))
      .reverse()
    const afterRules = [
      ...kept,
      ...Array.from({ length: 10 }, (_, i) => ({ id: longId('newr_', i) })),
    ]
    const afterLists = [
      ...lists.slice(0, 22).map((l, i) => (i < 10 ? { ...l, marker: `changed-${i}` } : l)),
      ...Array.from({ length: 10 }, (_, i) => ({ id: longId('newl_', i) })),
    ]
    const details = edgePolicyAuditDetails(
      7,
      { rules, lists },
      { rules: afterRules, lists: afterLists }
    ) as {
      rules: { moved: unknown[]; movedTotal: number; orderChanged: boolean }
    }
    expect(details.rules.orderChanged).toBe(true)
    expect(details.rules.moved).toHaveLength(AUDIT_MOVED_RULES_MAX)
    expect(details.rules.movedTotal).toBeGreaterThan(AUDIT_MOVED_RULES_MAX)
    const sanitized = sanitizeDetails(details)
    expect(sanitized).toEqual(details)
    expect(JSON.stringify(sanitized).length).toBeLessThanOrEqual(4096)
  })
})

it('publishes log-only events without the enforcement simulation flag', () => {
  const policy = edgeInput.parse({ ...body, rules: [{ ...rule, action: 'log', simulate: true }] })
  expect(projectEdgePolicy(policy, new Set(['a']))?.rules[0]).toMatchObject({
    action: 'log',
    simulate: false,
  })
})

describe('edge policy audit changes', () => {
  const row = (id: string) => ({ id })
  it('distinguishes a real reorder from insertions, removals and identical writes', () => {
    expect(edgePolicyAuditChanges([row('a'), row('b')], [row('a'), row('b')])).toEqual({
      added: [],
      removed: [],
      updated: [],
      orderChanged: false,
      moved: [],
      movedTotal: 0,
    })
    expect(edgePolicyAuditChanges([row('a'), row('b')], [row('b'), row('a')])).toEqual({
      added: [],
      removed: [],
      updated: [],
      orderChanged: true,
      moved: [
        { id: 'b', from: 1, to: 0 },
        { id: 'a', from: 0, to: 1 },
      ],
      movedTotal: 2,
    })
    expect(edgePolicyAuditChanges([row('a'), row('b')], [row('x'), row('a'), row('b')])).toEqual({
      added: ['x'],
      removed: [],
      updated: [],
      orderChanged: false,
      moved: [],
      movedTotal: 0,
    })
    expect(edgePolicyAuditChanges([row('x'), row('a'), row('b')], [row('a'), row('b')])).toEqual({
      added: [],
      removed: ['x'],
      updated: [],
      orderChanged: false,
      moved: [],
      movedTotal: 0,
    })
    expect(edgePolicyAuditChanges([row('a'), row('b')], [row('x'), row('b'), row('a')])).toEqual({
      added: ['x'],
      removed: [],
      updated: [],
      orderChanged: true,
      moved: [{ id: 'a', from: 0, to: 2 }],
      movedTotal: 1,
    })
  })
  it('bounds moved rule entries while reporting the total', () => {
    const before = Array.from({ length: AUDIT_MOVED_RULES_MAX + 5 }, (_, index) => row(`r${index}`))
    const after = [...before.slice(1), before[0]!]
    const changes = edgePolicyAuditChanges(before, after)
    expect(changes.orderChanged).toBe(true)
    expect(changes.moved).toHaveLength(AUDIT_MOVED_RULES_MAX)
    expect(changes.movedTotal).toBe(before.length)
    expect(Object.keys(changes.moved[0]!)).toEqual(['id', 'from', 'to'])
  })
})

describe('edge v2', () => {
  const skip = { ...rule, id: 'exception', priority: 10, action: 'skip', skipRules: ['r'] }
  const limit = {
    ...rule,
    action: 'limit',
    countBy: 'ipHostPath',
    mitigationSeconds: 86400,
    priority: 0,
  }
  it('projects only enabled targets, preserving order and phase', () => {
    const policy = edgeInput.parse({ ...body, rules: [limit, skip] })
    expect(projectEdgePolicy(policy, new Set(['a']))?.rules).toMatchObject([
      { countBy: 'ipHostPath', priority: 0, mitigationSeconds: 86400 },
      { skipRules: ['r'] },
    ])
    policy.rules[0]!.enabled = false
    expect(projectEdgePolicy(policy, new Set(['a']))).toBeUndefined()
    expect(edgeInput.safeParse({ ...body, rules: [skip, rule] }).success).toBe(true)
  })
  it.each(
    [
      [skip, { ...rule, priority: 9 }],
      [rule, { ...skip, priority: 1000 }],
      [skip, { ...rule, resource: '' }],
      [{ ...skip, groups: [] }, rule],
      [{ ...skip, skipRules: ['exception'] }, rule],
      [{ ...skip, skipRules: ['r', 'r'] }, rule],
      [{ ...skip, skipRules: ['missing'] }, rule],
      [{ ...limit, mitigationSeconds: 86401 }],
      [{ ...limit, priority: -1 }],
      [{ ...limit, priority: 10001 }],
      [{ ...rule, countBy: 'identity' }],
      [{ ...rule, skipRules: ['r'] }],
    ].map((rules) => ({ rules }))
  )('rejects invalid rule options %#', ({ rules }) => {
    expect(edgeInput.safeParse({ ...body, rules }).success).toBe(false)
  })
})
