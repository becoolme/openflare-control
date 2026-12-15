import { describe, expect, it } from 'vitest'
import { orderByDependencies } from './dependencyOrder.js'

interface Item {
  key: string
  deps: string[]
}
const item = (key: string, ...deps: string[]): Item => ({ key, deps })
const order = (items: Item[]) =>
  orderByDependencies(
    items,
    (x) => x.key,
    (x) => x.deps
  ).map((x) => x.key)

describe('orderByDependencies', () => {
  it('orderByDependencies orders and stays stable', () => {
    // Dependencies come first; otherwise input order is kept.
    expect(order([item('web', 'api'), item('api', 'db'), item('db'), item('cache')])).toEqual([
      'db',
      'api',
      'web',
      'cache',
    ])
    // No dependencies: input order unchanged.
    expect(order([item('c'), item('a'), item('b')])).toEqual(['c', 'a', 'b'])
    // Ties between dependencies follow the order depsOf returns them in.
    expect(order([item('web', 'db', 'cache'), item('cache'), item('db')])).toEqual([
      'db',
      'cache',
      'web',
    ])
    // A shared dependency appears once, at its first use.
    expect(order([item('a', 'z'), item('b', 'z'), item('z')])).toEqual(['z', 'a', 'b'])
  })

  it('ignores unknown dependencies and tolerates cycles', () => {
    expect(order([item('a', 'missing'), item('b')])).toEqual(['a', 'b'])
    expect(order([item('a', 'b'), item('b', 'a')])).toEqual(['b', 'a'])
  })

  it('does not mutate its input', () => {
    const items = [item('web', 'db'), item('db')]
    order(items)
    expect(items.map((x) => x.key)).toEqual(['web', 'db'])
  })
})
