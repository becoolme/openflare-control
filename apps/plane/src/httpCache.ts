export function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false
  for (const raw of header.split(',')) {
    const candidate = raw.trim()
    if (candidate === '*' || candidate === etag) return true
    if (candidate.startsWith('W/') && candidate.slice(2) === etag) return true
  }
  return false
}
