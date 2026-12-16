import { OfControlError } from 'openflare-control'
import { isAnyPreviewWorkerName } from '../previewNaming.js'

/** Platform-managed Workers (`sys-*`) and preview Workers cannot be changed
 * through the general Worker routes. */
export function assertNotSystemWorker(name: string): void {
  if (name.startsWith('sys-'))
    throw new OfControlError(403, 'This Worker is managed by the platform')
  assertNotPreviewWorker(name)
}

/** Preview Workers (`pr-<n>--<worker>` and `vp-<slug>-<digest>-<worker>`) are owned by
 * the previews lifecycle: their bindings are gated at deploy time, so direct
 * uploads, activation, edits and deletes through the general Worker routes
 * are refused. Use the previews API to delete one. */
export function assertNotPreviewWorker(name: string): void {
  if (isAnyPreviewWorkerName(name))
    throw new OfControlError(
      403,
      'This Worker is a preview; manage it through the previews API',
      'OF_PREVIEW_MANAGED'
    )
}
