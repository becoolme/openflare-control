// @vitest-environment node
/**
 * The upload transport is the one console mutation that cannot use `$fetch`:
 * it needs request-body progress. These tests pin the wire details (gzip
 * content type, console CSRF header, progress fraction) and the typed error
 * envelope the panel shows to the user.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConsoleApiError } from '~/composables/useConsoleApi'
import { uploadAppBuildContext } from '~/composables/useAppUpload'

class FakeXhr {
  static instances: FakeXhr[] = []
  method = ''
  url = ''
  headers: Record<string, string> = {}
  status = 0
  responseText = ''
  body: unknown = null
  upload = { onprogress: null as ((event: ProgressEvent) => void) | null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null

  constructor() {
    FakeXhr.instances.push(this)
  }

  open(method: string, url: string) {
    this.method = method
    this.url = url
  }

  setRequestHeader(name: string, value: string) {
    this.headers[name] = value
  }

  send(body: unknown) {
    this.body = body
  }

  respond(status: number, body: unknown, progress?: { loaded: number; total: number }) {
    if (progress)
      this.upload.onprogress?.({
        lengthComputable: true,
        loaded: progress.loaded,
        total: progress.total,
      } as ProgressEvent)
    this.status = status
    this.responseText = JSON.stringify(body)
    this.onload?.()
  }
}

const archive = new Uint8Array([0x1f, 0x8b, 0x08, 0x00])

afterEach(() => {
  FakeXhr.instances = []
  vi.unstubAllGlobals()
})

describe('uploadAppBuildContext', () => {
  it('posts the gzip archive with console headers and reports progress', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
    const progress = vi.fn()
    const pending = uploadAppBuildContext(
      '/api/v1/cells/c/teams/t/containers/api/uploads',
      archive,
      progress
    )
    const request = FakeXhr.instances[0]!
    expect(request.method).toBe('POST')
    expect(request.url).toBe('/api/v1/cells/c/teams/t/containers/api/uploads')
    expect(request.headers['content-type']).toBe('application/gzip')
    expect(request.headers['x-openflare-console-request']).toBe('1')
    expect((request.body as Blob).size).toBe(archive.byteLength)

    request.respond(
      201,
      {
        data: {
          uploadId: 'upl_0123456789abcdef01234567',
          sha256: 'a'.repeat(64),
          bytes: archive.byteLength,
          expiresAt: '2026-12-11T00:00:00Z',
        },
      },
      { loaded: 2, total: 4 }
    )
    await expect(pending).resolves.toMatchObject({
      uploadId: 'upl_0123456789abcdef01234567',
      bytes: archive.byteLength,
    })
    expect(progress).toHaveBeenCalledWith(0.5)
    expect(progress).toHaveBeenCalledWith(1)
  })

  it('rejects with the plane error code and message', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
    const pending = uploadAppBuildContext('/uploads', archive)
    const request = FakeXhr.instances[0]!
    request.respond(413, {
      data: null,
      error: { code: 'OF_BUILD_CONTEXT_TOO_LARGE', message: 'Build context exceeds the limit' },
    })
    const error = await pending.catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ConsoleApiError)
    expect((error as ConsoleApiError).status).toBe(413)
    expect((error as ConsoleApiError).code).toBe('OF_BUILD_CONTEXT_TOO_LARGE')
    expect((error as ConsoleApiError).message).toBe('Build context exceeds the limit')
  })
})
