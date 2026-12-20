import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { OfControlError } from 'openflare-control'
import { validateCustomHostname } from './hostnames.js'
import {
  VERSION_PREVIEW_LABEL,
  isAnyPreviewWorkerName,
  isVersionPreviewWorkerName,
  versionPreviewWorkerName,
} from './previewNaming.js'
import {
  DEFAULT_VERSION_PREVIEW_TTL_SECONDS,
  MAX_VERSION_PREVIEW_TTL_SECONDS,
  MIN_VERSION_PREVIEW_TTL_SECONDS,
  createVersionPreview,
  mapVersionPreview,
  versionPreviewHostname,
} from './versionPreviews.js'

describe('saved-version preview naming', () => {
  it('derives a reserved deterministic DNS-safe label per version and worker', () => {
    const name = versionPreviewWorkerName('team-a', 'v-candidate-2', 'edge-api')
    expect(name).toBe(versionPreviewWorkerName('team-a', 'v-candidate-2', 'edge-api'))
    expect(name.length).toBeLessThanOrEqual(63)
    expect(name).toMatch(/^vp-v-candidate-2-[0-9a-f]{8}-edge-api$/)
    expect(isVersionPreviewWorkerName(name)).toBe(true)
    expect(isAnyPreviewWorkerName(name)).toBe(true)
    // Same version on another worker differs; same version id and long names
    // still fit one DNS label and never collide.
    expect(versionPreviewWorkerName('team-a', 'v-candidate-2', 'other')).not.toBe(name)
    const long = versionPreviewWorkerName('team-a', 'v-' + 'x'.repeat(120), 'w'.repeat(63))
    expect(long.length).toBeLessThanOrEqual(63)
    expect(long).toMatch(/^vp-(?:[a-z0-9]+-)*[0-9a-f]{8}-[a-z0-9]+(?:-[a-z0-9]+)*$/)
    expect(versionPreviewWorkerName('team-a', 'v-' + 'x'.repeat(120), 'w'.repeat(63))).not.toBe(
      versionPreviewWorkerName('team-a', 'v-' + 'x'.repeat(120), 'w'.repeat(62) + 'v')
    )
  })

  it('scopes the label to the team so equal worker and version ids never share a host', () => {
    const a = versionPreviewWorkerName('team-a', 'v-candidate-2', 'edge-api')
    const b = versionPreviewWorkerName('team-b', 'v-candidate-2', 'edge-api')
    expect(a).not.toBe(b)
    expect(versionPreviewHostname('preview.test', 'team-a', 'v-candidate-2', 'edge-api')).not.toBe(
      versionPreviewHostname('preview.test', 'team-b', 'v-candidate-2', 'edge-api')
    )
  })

  it('keeps labels inside the reserved shape when the version id has no safe characters', () => {
    // The cell router keeps its own copy of the preview-host shape; read it
    // from source so the two stay consistent.
    const routerSource = readFileSync(
      new URL('../../cell-router/lib/routeIndex.mjs', import.meta.url),
      'utf8'
    )
    const routerMatch = /export const PREVIEW_HOST = \/(.+)\/\n/.exec(routerSource)
    expect(routerMatch).not.toBeNull()
    const routerPreviewHost = new RegExp(routerMatch![1]!)
    for (const versionId of ['_', '...', '', '---', '__init__', '\u00e9\u00e8', 'V_1'.repeat(40)]) {
      for (const worker of ['edge', 'abcd1234', 'w'.repeat(63), 'a-b-c']) {
        const label = versionPreviewWorkerName('team-a', versionId, worker)
        expect(label.length).toBeLessThanOrEqual(63)
        expect(label).toMatch(VERSION_PREVIEW_LABEL)
        expect(isAnyPreviewWorkerName(label)).toBe(true)
        expect(`${label}.preview.test`).toMatch(routerPreviewHost)
        expect(() =>
          validateCustomHostname(`${label}.preview.test`, { previewDomain: 'preview.test' })
        ).toThrow(/reserved for version previews/)
      }
    }
    expect(versionPreviewWorkerName('team-a', '_', 'edge')).toMatch(/^vp-v-[0-9a-f]{8}-edge$/)
  })

  it('validates the preview hostname under the preview zone', () => {
    const host = versionPreviewHostname('preview.test', 'team-a', 'v-candidate-2', 'edge-api')
    expect(host).toMatch(/^vp-.*-edge-api\.preview\.test$/)
    expect(() =>
      validateCustomHostname('vp-v2-abcd1234-edge.preview.test', { previewDomain: 'preview.test' })
    ).toThrow(/reserved for version previews/)
    expect(validateCustomHostname('vp-edge.preview.test', { previewDomain: 'preview.test' })).toBe(
      'vp-edge.preview.test'
    )
  })

  it('maps a preview DTO without exposing the access token', () => {
    const dto = mapVersionPreview({
      preview_id: 'pv0123456789abcdefghijklmn',
      team_id: 'team',
      cell_id: 'cell',
      base_worker_id: 'team:edge',
      base_worker_name: 'edge',
      version_id: 'v2',
      preview_worker_id: 'team:vp-v2-12345678--edge',
      preview_worker_name: 'vp-v2-12345678--edge',
      preview_version_id: 'pv-abc',
      hostname: 'vp-v2-12345678--edge.preview.test',
      access_mode: 'TOKEN',
      access_token: 'sealed-token',
      access_token_sha256: 'a'.repeat(64),
      status: 'ACTIVE',
      expires_at: '2999-01-01T00:00:00Z',
    })
    expect(dto).toMatchObject({
      versionId: 'v2',
      previewVersionId: 'pv-abc',
      url: 'https://vp-v2-12345678--edge.preview.test/',
      accessMode: 'TOKEN',
      status: 'ACTIVE',
    })
    expect(JSON.stringify(dto)).not.toContain('sealed-token')
    expect(JSON.stringify(dto)).not.toContain('a'.repeat(64))
  })
})

describe('saved-version preview public access acknowledgement', () => {
  it('requires confirmProductionExposure before any PUBLIC preview work starts', async () => {
    const input = {
      cellId: 'cell',
      teamId: 'team',
      workerName: 'edge',
      versionIdentifier: 'v1',
      ttlSeconds: MIN_VERSION_PREVIEW_TTL_SECONDS,
      accessMode: 'PUBLIC' as const,
      previewDomain: undefined,
      actorId: 'test',
    }
    for (const confirmProductionExposure of [undefined, false]) {
      await expect(
        createVersionPreview({} as never, { ...input, confirmProductionExposure })
      ).rejects.toMatchObject({ status: 400, errorCode: 'OF_CONFIRMATION_REQUIRED' })
    }
    await expect(
      createVersionPreview({} as never, { ...input, confirmProductionExposure: true })
    ).rejects.toMatchObject({ status: 409, errorCode: 'OF_PREVIEW_DOMAIN_MISSING' })
  })
})

describe('saved-version preview lifetime bounds', () => {
  it('keeps a bounded default and maximum lifetime', () => {
    expect(MIN_VERSION_PREVIEW_TTL_SECONDS).toBe(300)
    expect(DEFAULT_VERSION_PREVIEW_TTL_SECONDS).toBe(86_400)
    expect(MAX_VERSION_PREVIEW_TTL_SECONDS).toBe(30 * 24 * 60 * 60)
    expect(DEFAULT_VERSION_PREVIEW_TTL_SECONDS).toBeGreaterThanOrEqual(
      MIN_VERSION_PREVIEW_TTL_SECONDS
    )
    expect(DEFAULT_VERSION_PREVIEW_TTL_SECONDS).toBeLessThanOrEqual(MAX_VERSION_PREVIEW_TTL_SECONDS)
  })

  it('maps quota errors as typed control errors', () => {
    const error = new OfControlError(409, 'quota', 'OF_PREVIEW_QUOTA')
    expect(error.status).toBe(409)
    expect(error.errorCode).toBe('OF_PREVIEW_QUOTA')
  })
})
