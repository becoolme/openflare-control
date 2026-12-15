// The pinned facade evaluates exclusions before inclusions on URL.pathname.
// Split around '*' so user-supplied wildcards cannot backtrack exponentially.
function matches(pattern: string, path: string) {
  const parts = pattern.split('*')
  if (parts.length === 1) return pattern === path
  const first = parts.shift()!
  const last = parts.pop()!
  if (!path.startsWith(first) || !path.endsWith(last)) return false
  const end = path.length - last.length
  let offset = first.length
  for (const part of parts) {
    const position = path.indexOf(part, offset)
    if (position < 0) return false
    offset = position + part.length
    if (offset > end) return false
  }
  return offset <= end
}

export type AssetRoutePreview =
  | { kind: 'enterPath' }
  | { kind: 'worker' }
  | { kind: 'assetsRule'; rule: string }
  | { kind: 'workerRule'; rule: string }
  | { kind: 'checkManifest' }

export function previewAssetRoute(
  routing: string,
  rules: string[],
  method: string,
  input: string,
  basePath = '/'
): AssetRoutePreview {
  if (!input.startsWith('/')) return { kind: 'enterPath' }
  // Keep even leading double slashes within the path, as at ingress.
  const path = new URL('https://preview.invalid' + input).pathname
  if (routing !== 'ASSETS_FIRST') return { kind: 'worker' }
  const exclusion = rules.find((rule) => rule.startsWith('!') && matches(rule.slice(1), path))
  if (exclusion) return { kind: 'assetsRule', rule: exclusion }
  const inclusion = rules.find((rule) => !rule.startsWith('!') && matches(rule, path))
  if (inclusion) return { kind: 'workerRule', rule: inclusion }
  if (method !== 'GET' && method !== 'HEAD') return { kind: 'worker' }
  const parts = path.split('/').map((segment) => {
    try {
      return decodeURIComponent(segment)
    } catch {
      return segment
    }
  })
  if (parts.some((s) => s === '.' || s === '..' || s.includes('\\') || s.includes('\0')))
    return { kind: 'worker' }
  const decoded = parts.join('/').replace(/\/{2,}/g, '/')
  return decoded === basePath.slice(0, -1) || decoded.startsWith(basePath)
    ? { kind: 'checkManifest' }
    : { kind: 'worker' }
}
