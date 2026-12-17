import { describe, it, expect } from 'vitest'
import { AUDIT_MOVED_RULES_MAX, edgeInput, edgePolicyAuditChanges } from './admin/edgeSecurity.js'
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
