import { createHash } from 'node:crypto'

/** A render-input map belongs to a tenant. Ordinary env values belong to one Worker. */
export function workerEnvRef(workerId: string, key: string): string {
  return (
    'worker-env:' +
    createHash('sha256').update(workerId).update('\0').update(key).digest('base64url')
  )
}
