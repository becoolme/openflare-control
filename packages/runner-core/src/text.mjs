/**
 * Control-character helpers written as iteration rather than control regexes
 * so lint preserves the same invariant explicitly.
 *
 * @param {string} value
 * @returns {boolean}
 */
export function hasControlCharacters(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 127) return true
  }
  return false
}

/**
 * @param {string} value
 * @param {string} replacement
 * @returns {string}
 */
export function replaceControlCharacters(value, replacement = ' ') {
  let output = ''
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    output += code < 32 || code === 127 ? replacement : value[index]
  }
  return output
}
