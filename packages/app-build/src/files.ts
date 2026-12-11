/**
 * File-list normalization shared by every detector caller.
 *
 * GitHub trees, packed uploads and checkout scans all produce slightly
 * different shapes. Detection only ever asks about root-level manifests, so
 * the normalizer drops unsafe paths, keeps `/` separators and ignores
 * dependency or build-output directories.
 */

/**
 * Directory names that never carry app-build inputs. Callers that walk a real
 * checkout use this list to skip dependency, VCS and build-output trees before
 * reading entries, so a large `node_modules` cannot exhaust the file cap.
 */
export const APP_BUILD_IGNORED_SEGMENTS = [
  '.git',
  'node_modules',
  '.pnpm-store',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.astro',
  '.turbo',
  '.cache',
  'coverage',
  'dist',
  'build',
  'out',
] as const

const IGNORED_SEGMENTS = new Set<string>(APP_BUILD_IGNORED_SEGMENTS)

export const APP_BUILD_MAX_FILES = 20_000
export const APP_BUILD_MAX_PATH_BYTES = 512
export const APP_BUILD_MAX_DEPTH = 12

/** Normalize, filter and sort a file list. Deterministic and side-effect free. */
export function normalizeAppFiles(files: readonly string[]): string[] {
  const normalized = new Set<string>()
  for (const value of files) {
    if (typeof value !== 'string') continue
    if (normalized.size >= APP_BUILD_MAX_FILES) break
    if (new TextEncoder().encode(value).length > APP_BUILD_MAX_PATH_BYTES) continue
    if (value.includes('\0') || value.includes('\n') || value.includes('\r')) continue

    const unified = value.replace(/\\/g, '/')
    if (unified.startsWith('/') || /^[A-Za-z]:\//.test(unified)) continue
    const parts = unified.split('/').filter((part) => part.length > 0 && part !== '.')
    if (!parts.length) continue
    if (parts.length > APP_BUILD_MAX_DEPTH) continue
    if (parts.some((part) => part === '..')) continue
    if (parts.some((part) => IGNORED_SEGMENTS.has(part))) continue
    normalized.add(parts.join('/'))
  }
  return [...normalized].sort()
}

export function hasRootFile(files: readonly string[], name: string): boolean {
  return files.includes(name)
}

export function findRootFile(files: readonly string[], names: readonly string[]): string | null {
  for (const name of names) {
    if (files.includes(name)) return name
  }
  return null
}

/** Root-level files under a directory prefix. */
export function hasDirectory(files: readonly string[], directory: string): boolean {
  const prefix = `${directory}/`
  return files.some((file) => file.startsWith(prefix))
}
