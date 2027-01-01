import type {
  BuildCacheSizeInput,
  BuildCacheSizeMeasurement,
  BuildCacheStatEntry,
} from './types.js'

function stableIdentity(entry: BuildCacheStatEntry): string | null {
  const device = entry.device
  const inode = entry.inode
  if (
    !(
      (typeof device === 'string' && device.length > 0) ||
      (typeof device === 'number' && Number.isSafeInteger(device) && device >= 0)
    ) ||
    !(
      (typeof inode === 'string' && inode.length > 0) ||
      (typeof inode === 'number' && Number.isSafeInteger(inode) && inode >= 0)
    )
  )
    return null
  return JSON.stringify([device, inode])
}

/**
 * Account allocated bytes for one owner state.
 *
 * Hardlinks are deduplicated by `(device, inode)` so a state is not counted
 * once per link. Directory entries are ignored. A failed, truncated or
 * malformed traversal is marked unmeasurable: eviction must never assume an
 * unmeasured state is small.
 */
export function accountBuildCacheSize(input: BuildCacheSizeInput): BuildCacheSizeMeasurement {
  let sizeBytes = 0
  let uniqueCount = 0
  let hardlinkSavingsBytes = 0
  let measurable = !input.error && input.truncated !== true
  const seen = new Set<string>()

  for (const entry of input.entries) {
    if (entry.kind === 'directory') continue
    if (!Number.isSafeInteger(entry.allocatedBytes) || entry.allocatedBytes < 0) {
      measurable = false
      continue
    }
    const identity = stableIdentity(entry)
    if (identity === null) {
      measurable = false
      continue
    }
    if (seen.has(identity)) {
      hardlinkSavingsBytes += entry.allocatedBytes
      continue
    }
    seen.add(identity)
    uniqueCount += 1
    sizeBytes += entry.allocatedBytes
  }

  return {
    sizeBytes,
    entryCount: input.entries.length,
    uniqueCount,
    hardlinkSavingsBytes,
    measurable,
  }
}
