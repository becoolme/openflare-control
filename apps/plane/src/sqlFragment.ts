/**
 * Explicit audit boundary for SQL syntax that cannot be represented as bind
 * parameters (schema identifiers, generated placeholder lists and fixed
 * statement fragments). This helper is not escaping or validation: the input
 * must already be compile-time-constant schema metadata, a strictly validated
 * identifier, or another audited internal fragment. The release security gate
 * accepts interpolation in SQL query templates only when each interpolated
 * value crosses this boundary.
 */
export function sqlFragment(fragment: string | number): string {
  return String(fragment)
}
