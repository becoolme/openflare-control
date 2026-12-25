// @vitest-environment node
import { describe, expect, it } from 'vitest'
// @ts-expect-error — plain .mjs module, no types
import { updateTarget } from '../server/updatePath.mjs'

describe('updateTarget', () => {
  it('maps only the fixed update API surface', () => {
    expect(updateTarget('/api/update/status', 'GET')).toEqual({
      upstream: '/v1/status',
      mutation: false,
    })
    expect(updateTarget('/api/update/check', 'POST')).toEqual({
      upstream: '/v1/check',
      mutation: true,
    })
    expect(updateTarget('/api/update/start', 'POST')).toEqual({
      upstream: '/v1/update',
      mutation: true,
    })
    expect(updateTarget('/api/update/edge-mode', 'POST')).toEqual({
      upstream: '/v1/edge-mode',
      mutation: true,
    })
    expect(updateTarget('/api/update/scale-zero', 'POST')).toEqual({
      upstream: '/v1/scale-zero',
      mutation: true,
    })
    expect(updateTarget('/api/update/channel', 'POST')).toEqual({
      upstream: '/v1/update-channel',
      mutation: true,
    })
    expect(updateTarget('/api/update/extensions', 'GET')).toEqual({
      upstream: '/v1/extensions',
      mutation: false,
    })
    expect(updateTarget('/api/update/extensions/install', 'POST')).toEqual({
      upstream: '/v1/extensions/install',
      mutation: true,
    })
    expect(updateTarget('/api/update/extensions/upgrade', 'POST')).toEqual({
      upstream: '/v1/extensions/upgrade',
      mutation: true,
    })
    expect(updateTarget('/api/update/extensions/remove', 'POST')).toEqual({
      upstream: '/v1/extensions/remove',
      mutation: true,
    })
    expect(updateTarget('/api/update/jobs/abc-123', 'GET')).toEqual({
      upstream: '/v1/jobs/abc-123',
      mutation: false,
    })
  })

  it('rejects methods, traversal and non-update paths', () => {
    expect(updateTarget('/api/update/status', 'POST')).toBeNull()
    expect(updateTarget('/api/update/start', 'GET')).toBeNull()
    expect(updateTarget('/api/update/edge-mode', 'GET')).toBeNull()
    expect(updateTarget('/api/update/scale-zero', 'GET')).toBeNull()
    expect(updateTarget('/api/update/channel', 'GET')).toBeNull()
    expect(updateTarget('/api/update/extensions', 'POST')).toBeNull()
    expect(updateTarget('/api/update/extensions/install', 'GET')).toBeNull()
    expect(updateTarget('/api/update/extensions/upgrade', 'GET')).toBeNull()
    expect(updateTarget('/api/update/extensions/remove', 'GET')).toBeNull()
    expect(updateTarget('/api/update/jobs/../status', 'GET')).toBeNull()
    expect(updateTarget('/api/v1/cells', 'GET')).toBeNull()
    expect(updateTarget('/api/update/jobs/not_valid!', 'GET')).toBeNull()
  })
})
