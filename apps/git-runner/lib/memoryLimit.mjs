/**
 * Docker byte-limit parsing shared by the runner configuration and the build
 * container boundary. Values use the Docker suffix grammar (`b`, `k`, `m`,
 * `g`; 1024-based), and every accepted value must stay under the hard
 * ceiling so one build can never claim effectively unbounded host memory.
 */

/** Hard ceiling for one build container: 16 GiB in bytes. */
export const MAX_BUILDER_MEMORY_BYTES = 16 * 1024 ** 3

/** Docker byte-limit shape shared with the installer validation. */
const MEMORY_PATTERN = /^([1-9][0-9]*)([bkmg])$/i

const SUFFIX_BYTES = /** @type {Record<string, number>} */ ({
  b: 1,
  k: 1024,
  m: 1024 ** 2,
  g: 1024 ** 3,
})

/**
 * Convert a Docker byte limit such as `512m` to bytes, or return null when
 * the value is malformed or exceeds the ceiling. The magnitude stays exact
 * for every value near the ceiling because doubles represent integers up to
 * 2^53 exactly, and absurdly large inputs only ever compare greater.
 *
 * @param {unknown} value
 * @returns {number | null}
 */
export function dockerMemoryBytesWithinCeiling(value) {
  if (typeof value !== 'string') return null
  const match = MEMORY_PATTERN.exec(value)
  if (!match) return null
  const multiplier = SUFFIX_BYTES[match[2].toLowerCase()]
  if (multiplier === undefined) return null
  const bytes = Number(match[1]) * multiplier
  return bytes <= MAX_BUILDER_MEMORY_BYTES ? bytes : null
}
