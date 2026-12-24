// @vitest-environment node
/** Console integration proof for the in-browser packer: the exact gzip bytes
 * it produces are streamed through the real console proxy and accepted by the
 * real plane upload route, then parsed once more by the detection-preview
 * route. Requires DATABASE_URL; skipped in unit-only environments. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { packBuildContextEntries } from '../app/utils/buildContext'
import { adminCookie, bootHarness, type Harness } from './harness'

const maybe = process.env.DATABASE_URL ? describe : describe.skip
const encoder = new TextEncoder()

function file(path: string, content: string) {
  return { path, kind: 'file' as const, data: encoder.encode(content), mode: null }
}

maybe('build-context upload integration', () => {
  let harness: Harness
  const suffix = Math.random().toString(16).slice(2, 10)
  const cell = `bcp-${suffix}`
  const team = `bcp-team-${suffix}`
  const container = 'packed-app'

  beforeAll(async () => {
    harness = await bootHarness(undefined, { imageBuilds: true })
  }, 30_000)

  afterAll(async () => {
    await harness?.close()
  }, 30_000)

  async function consoleApi(
    method: string,
    path: string,
    body?: BodyInit | object,
    contentType: string | null = 'application/json'
  ) {
    const mutation = !['GET', 'HEAD'].includes(method)
    const res = await fetch(`http://127.0.0.1:${harness.consolePort}${path}`, {
      method,
      headers: {
        cookie: await adminCookie(harness.consolePort),
        ...(mutation ? { 'x-openflare-console-request': '1' } : {}),
        ...(contentType ? { 'content-type': contentType } : {}),
      },
      body:
        contentType === 'application/json' && body !== undefined
          ? JSON.stringify(body)
          : (body as BodyInit | undefined),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  it('is accepted by the upload endpoint through the console proxy', async () => {
    expect((await consoleApi('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect(
      (await consoleApi('POST', '/api/v1/teams', { teamId: team, name: 'packer' })).status
    ).toBe(201)

    // Image builds depend on the apps feature, which needs a cell that reports
    // standalone containers. Report it, then let the feature read refresh.
    await harness.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2",
      [JSON.stringify({ standaloneContainers: true }), cell]
    )
    expect((await consoleApi('GET', '/api/v1/features')).status).toBe(200)

    const settings = await consoleApi('GET', '/api/v1/image-builds/settings')
    expect(settings.status).toBe(200)
    expect(settings.body.data.enabled).toBe(true)
    const maxUploadBytes = settings.body.data.maxUploadBytes as number

    const packed = packBuildContextEntries(
      [
        file('.dockerignore', 'ignored.txt\n'),
        file('Dockerfile', 'FROM scratch\nCOPY src/index.js /index.js\n'),
        file('ignored.txt', 'not in the context'),
        file('src/index.js', 'console.log("packed")\n'),
      ],
      { maxUploadBytes }
    )
    expect(packed.packedBytes).toBeLessThanOrEqual(maxUploadBytes)

    const uploadPath =
      `/api/v1/cells/${encodeURIComponent(cell)}/teams/${encodeURIComponent(team)}` +
      `/containers/${encodeURIComponent(container)}/uploads`
    const upload = await consoleApi(
      'POST',
      uploadPath,
      packed.archive as unknown as BodyInit,
      'application/gzip'
    )
    expect(upload.status).toBe(201)
    expect(upload.body.data.bytes).toBe(packed.packedBytes)
    expect(upload.body.data.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(upload.body.data.uploadId).toMatch(/^upl_[0-9a-f]{24}$/)

    const preview = await consoleApi(
      'GET',
      `${uploadPath}/${upload.body.data.uploadId}/detection-preview`
    )
    expect(preview.status).toBe(200)
    expect(preview.body.data.dockerfilePresent).toBe(true)
    expect(preview.body.data.plan.ok).toBe(true)
  }, 30_000)
})
