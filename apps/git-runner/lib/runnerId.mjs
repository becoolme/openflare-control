/**
 * @param {unknown} value
 * @returns {value is string}
 */
export function validRunnerId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)
}
