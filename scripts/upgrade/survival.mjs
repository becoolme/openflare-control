// Snapshot comparison for the previous-release upgrade e2e.
//
// The runner captures a deliberately small, stable shape before the upgrade
// and captures it again afterwards. This module is intentionally pure so the
// "known-bad" detector test can prove that dropped rows, changed secret
// values, missing resources, lost worker responses and a reset audit log are
// reported instead of passing silently.

const DEFAULT_IGNORED = new Set(['capturedAt', 'version', 'jobId'])

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function render(value) {
  const text = JSON.stringify(value)
  return text.length > 240 ? `${text.slice(0, 237)}...` : text
}

function walk(before, after, path, differences, options) {
  if (options.ignored.has(path)) return
  if (options.growth.has(path)) {
    const left = typeof before === 'number' ? before : Number.NaN
    const right = typeof after === 'number' ? after : Number.NaN
    if (!Number.isFinite(left) || !Number.isFinite(right) || right < left) {
      differences.push({ path, kind: 'growth', before, after })
    }
    return
  }
  if (Array.isArray(before) || Array.isArray(after)) {
    if (!Array.isArray(before) || !Array.isArray(after)) {
      differences.push({ path, kind: 'type', before, after })
      return
    }
    if (before.length !== after.length) {
      differences.push({ path, kind: 'length', before: before.length, after: after.length })
    }
    const length = Math.min(before.length, after.length)
    for (let index = 0; index < length; index += 1) {
      walk(before[index], after[index], `${path}[${index}]`, differences, options)
    }
    return
  }
  if (isObject(before) || isObject(after)) {
    if (!isObject(before) || !isObject(after)) {
      differences.push({ path, kind: 'type', before, after })
      return
    }
    const keys = new Set([...Object.keys(before), ...Object.keys(after)])
    for (const key of [...keys].sort()) {
      const child = path ? `${path}.${key}` : key
      if (!Object.prototype.hasOwnProperty.call(after, key)) {
        differences.push({ path: child, kind: 'removed', before: before[key], after: undefined })
        continue
      }
      if (!Object.prototype.hasOwnProperty.call(before, key)) {
        differences.push({ path: child, kind: 'added', before: undefined, after: after[key] })
        continue
      }
      walk(before[key], after[key], child, differences, options)
    }
    return
  }
  if (before !== after) differences.push({ path, kind: 'changed', before, after })
}

/**
 * @param {unknown} before the pre-upgrade snapshot
 * @param {unknown} after the post-upgrade snapshot
 * @param {{ignored?: Iterable<string>, growth?: Iterable<string>}} options
 *   `growth` paths are counter-shaped: the value may increase but never
 *   decrease (for example the append-only audit event count).
 */
export function diffSnapshots(before, after, options = {}) {
  const differences = []
  walk(before, after, '', differences, {
    ignored: new Set([...DEFAULT_IGNORED, ...(options.ignored ?? [])]),
    growth: new Set(options.growth ?? []),
  })
  return { ok: differences.length === 0, differences }
}

export function formatDifferences(differences) {
  return differences
    .map(({ path, kind, before, after }) => {
      const left = kind === 'removed' ? '<missing>' : render(before)
      const right = kind === 'added' ? '<missing>' : render(after)
      return `${path || '<root>'} (${kind}): before=${left} after=${right}`
    })
    .join('\n')
}

export function assertSurvived(before, after, options = {}) {
  const result = diffSnapshots(before, after, options)
  if (!result.ok) {
    throw new Error(`upgrade survival diff:\n${formatDifferences(result.differences)}`)
  }
  return result
}

/** Sort a collection of records by one identity field so the snapshot is
 *  stable across capture runs even when the database returns a different
 *  physical order after a migration. */
export function sortByIdentity(records, key) {
  return [...records].sort((left, right) =>
    String(left?.[key] ?? '').localeCompare(String(right?.[key] ?? ''))
  )
}
