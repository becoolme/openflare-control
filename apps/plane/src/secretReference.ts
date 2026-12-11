/** Resolve the plane's two external secret-reference shapes. */
import { readFileSync } from 'node:fs'

/**
 * Resolve `file:/...` or `env-file:NAME`, where NAME holds a file path. The
 * caller never logs the returned value.
 */
export function readSecretReference(reference: string): string {
  if (reference.startsWith('file:/')) {
    return readFileSync(reference.slice('file:'.length), 'utf8').trim()
  }
  if (reference.startsWith('env-file:')) {
    const path = process.env[reference.slice('env-file:'.length)]
    if (!path) throw new Error('secret reference names an unset environment variable')
    return readFileSync(path, 'utf8').trim()
  }
  throw new Error('unsupported secret reference')
}
