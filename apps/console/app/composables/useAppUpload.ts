/**
 * Progress-reporting build-context upload.
 *
 * `consoleApi`/`$fetch` cannot report request-body progress, so the upload
 * uses XMLHttpRequest directly. The request still goes to the same origin (the
 * console proxy) with the session cookie, and carries the console's CSRF
 * header like every other mutation. A 403 step-up challenge is answered once,
 * exactly as `consoleApi` does for JSON calls.
 */
import { ConsoleApiError } from './useConsoleApi'
import {
  STEP_UP_CANCELLED_CODE,
  STEP_UP_HEADER,
  parseStepUpChallenge,
  requestStepUp,
  type StepUpChallenge,
} from './useStepUp'
import type { ContainerUpload } from '~/types/generated/plane-openapi.v1'

/** Fraction in `[0, 1]` of the request body handed to the browser network
 *  stack. The console proxy streams to the plane after that, so 100% means
 *  "sent", not "stored". */
export type UploadProgress = (fraction: number) => void

interface UploadEnvelope {
  data?: ContainerUpload
  error?: { code?: string; message?: string; [key: string]: unknown }
}

function parseEnvelope(text: string): UploadEnvelope | null {
  try {
    return JSON.parse(text) as UploadEnvelope
  } catch {
    return null
  }
}

/** The plane's 403 step-up envelope is not part of `ConsoleApiError`, so the
 *  raw challenge travels with the rejection until a retry is possible. */
class UploadError extends ConsoleApiError {
  constructor(
    status: number,
    message: string,
    code: string | undefined,
    readonly challenge: StepUpChallenge | null
  ) {
    super(status, message, code)
  }
}

function send(
  path: string,
  archive: Uint8Array,
  onProgress: UploadProgress | undefined,
  stepUpToken: string | undefined
): Promise<ContainerUpload> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest()
    request.open('POST', path)
    request.setRequestHeader('content-type', 'application/gzip')
    request.setRequestHeader('x-openflare-console-request', '1')
    if (stepUpToken) request.setRequestHeader(STEP_UP_HEADER, stepUpToken)
    request.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress?.(event.loaded / event.total)
    }
    request.onerror = () =>
      reject(new ConsoleApiError(0, 'upload failed: the network request failed'))
    request.onabort = () => reject(new ConsoleApiError(0, 'upload canceled'))
    request.onload = () => {
      const body = parseEnvelope(request.responseText)
      if (request.status >= 200 && request.status < 300 && body?.data) {
        onProgress?.(1)
        resolve(body.data)
        return
      }
      const message = body?.error?.message ?? `upload failed: HTTP ${request.status}`
      reject(
        new UploadError(
          request.status,
          message,
          typeof body?.error?.code === 'string' ? body.error.code : undefined,
          parseStepUpChallenge(body?.error)
        )
      )
    }
    request.send(new Blob([archive as unknown as BlobPart], { type: 'application/gzip' }))
  })
}

/** Upload one gzip tar to `path`, reporting browser-to-console progress. */
export async function uploadAppBuildContext(
  path: string,
  archive: Uint8Array,
  onProgress?: UploadProgress
): Promise<ContainerUpload> {
  try {
    return await send(path, archive, onProgress, undefined)
  } catch (error) {
    const challenge = error instanceof UploadError ? error.challenge : null
    if (!challenge || !challenge.methods.length) throw error
    const confirmation = await requestStepUp(challenge)
    if (!confirmation) {
      throw new ConsoleApiError(
        403,
        `Not confirmed: ${challenge.label} was cancelled.`,
        STEP_UP_CANCELLED_CODE
      )
    }
    return send(path, archive, onProgress, confirmation.stepUpToken)
  }
}
