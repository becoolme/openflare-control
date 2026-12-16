import { describe, expect, it } from 'vitest'
import { compareD1MigrationPaths, orderD1MigrationRows } from './admin/services/d1MigrationOrder.js'

describe('compareD1MigrationPaths', () => {
  it('orders unpadded numeric prefixes numerically', () => {
    expect(compareD1MigrationPaths('9_before.sql', '10_later.sql')).toBeLessThan(0)
    expect(
      compareD1MigrationPaths('9_nested/migration.sql', '10_nested/migration.sql')
    ).toBeLessThan(0)
  })

  it('compares zero-padded and unpadded numbers as equal magnitudes before lexical fallback', () => {
    expect(compareD1MigrationPaths('0001_init.sql', '1_init.sql')).toBeLessThan(0)
    expect(compareD1MigrationPaths('0001_init.sql', '00001_init.sql')).toBeGreaterThan(0)
  })

  it('compares magnitudes exactly beyond floating-point precision', () => {
    const smaller = `1${'0'.repeat(41)}_smaller.sql`
    const larger = `1${'0'.repeat(40)}1_larger.sql`
    expect(Number(smaller.slice(0, 42))).toBe(Number(larger.slice(0, 42)))
    expect(compareD1MigrationPaths(smaller, larger)).toBeLessThan(0)
    expect(compareD1MigrationPaths(larger, smaller)).toBeGreaterThan(0)
  })

  it('falls back lexicographically for non-numeric prefixes and sorts numbered paths first', () => {
    expect(compareD1MigrationPaths('alpha.sql', 'beta.sql')).toBeLessThan(0)
    expect(compareD1MigrationPaths('2_numeric.sql', 'alpha.sql')).toBeLessThan(0)
    expect(compareD1MigrationPaths('alpha.sql', '2_numeric.sql')).toBeGreaterThan(0)
  })

  it('applies the comparison segment by segment and keeps parents before children', () => {
    expect(compareD1MigrationPaths('deep/11_a.sql', 'deep/12_b.sql')).toBeLessThan(0)
    expect(compareD1MigrationPaths('deep/9_a.sql', 'deep/10_b.sql')).toBeLessThan(0)
    expect(compareD1MigrationPaths('deep', 'deep/1_child.sql')).toBeLessThan(0)
  })

  it('preserves signed-prefix semantics', () => {
    expect(compareD1MigrationPaths('-2_x.sql', '1_y.sql')).toBeLessThan(0)
    expect(compareD1MigrationPaths('-10_x.sql', '-2_y.sql')).toBeLessThan(0)
    expect(compareD1MigrationPaths('+2_x.sql', '10_y.sql')).toBeLessThan(0)
  })

  it('matches Rust whitespace and UTF-8 ordering edge semantics', () => {
    // U+0085 is Rust whitespace, so the string below has numeric prefix 2.
    expect(compareD1MigrationPaths('\u00852_x.sql', '10_y.sql')).toBeLessThan(0)
    // U+FEFF is JavaScript whitespace but not Unicode White_Space; it must not
    // turn the following digits into a numeric prefix.
    expect(compareD1MigrationPaths('\ufeff2_x.sql', 'alpha.sql')).toBeGreaterThan(0)
    // UTF-8 byte order follows code-point order here; JavaScript UTF-16 ordering
    // would invert this pair because U+10000 is represented by surrogate code units.
    expect(compareD1MigrationPaths('\ue000.sql', '\u{10000}.sql')).toBeLessThan(0)
  })
})

describe('orderD1MigrationRows', () => {
  it('sorts ledger rows by migration path order without mutating the input', () => {
    const input = [
      { name: '10_nested/migration.sql', marker: 1 },
      { name: 'deep/12_later/migration.sql', marker: 2 },
      { name: '9_nested/migration.sql', marker: 3 },
      { name: 'deep/11_deepest/migration.sql', marker: 4 },
    ]
    const ordered = orderD1MigrationRows(input)
    expect(ordered.map((row) => row.name)).toEqual([
      '9_nested/migration.sql',
      '10_nested/migration.sql',
      'deep/11_deepest/migration.sql',
      'deep/12_later/migration.sql',
    ])
    expect(input.map((row) => row.marker)).toEqual([1, 2, 3, 4])
  })
})
