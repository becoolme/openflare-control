import { describe, it, expect } from 'vitest'
import { edgeInput, edgePolicyAuditDetails } from './admin/edgeSecurity.js'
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
        added: { count: 92, omittedCount: 84 },
        removed: { count: 92, omittedCount: 84 },
        updated: { count: 8, omittedCount: 0 },
      },
      lists: {
        added: { count: 24, omittedCount: 16 },
        removed: { count: 24, omittedCount: 16 },
        updated: { count: 8, omittedCount: 0 },
      },
    })
    type Summary = { count: number; sampleIds: string[]; omittedCount: number }
    const typed = details as {
      rules: Record<'added' | 'removed' | 'updated', Summary>
      lists: Record<'added' | 'removed' | 'updated', Summary>
    }
    expect(typed.rules.added.sampleIds).toHaveLength(8)
    expect(typed.rules.removed.sampleIds).toHaveLength(8)
    expect(typed.rules.updated.sampleIds).toHaveLength(8)
    expect(typed.lists.added.sampleIds).toHaveLength(8)
    expect(typed.rules.added.sampleIds[0]).toBe(longId('newr_', 8))

    const sanitized = sanitizeDetails(details)
    expect(sanitized).not.toEqual({ truncated: true })
    expect(sanitized).toMatchObject({
      revision: 2,
      rules: {
        added: { count: 92, omittedCount: 84 },
        removed: { count: 92, omittedCount: 84 },
        updated: { count: 8, omittedCount: 0 },
      },
      lists: {
        added: { count: 24, omittedCount: 16 },
        removed: { count: 24, omittedCount: 16 },
        updated: { count: 8, omittedCount: 0 },
      },
    })
    const serialized = JSON.stringify(sanitized)
    expect(serialized.length).toBeLessThanOrEqual(4096)
    expect(serialized).not.toContain(network)
    expect(serialized).not.toContain('2001:db8')
    expect(serialized).not.toContain(path)
  })
})

it('publishes log-only events without the enforcement simulation flag', () => {
  const policy = edgeInput.parse({ ...body, rules: [{ ...rule, action: 'log', simulate: true }] })
  expect(projectEdgePolicy(policy, new Set(['a']))?.rules[0]).toMatchObject({
    action: 'log',
    simulate: false,
  })
})
