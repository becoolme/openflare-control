import { describe, expect, it } from 'vitest'
import { proxyTarget } from '../server/proxyPath.mjs'

describe('proxyTarget', () => {
  it('accepts management API paths and keeps the query', () => {
    expect(proxyTarget('/api/v1/cells')).toBe('/api/v1/cells')
    expect(proxyTarget('/api/v1/cells?x=1')).toBe('/api/v1/cells?x=1')
    expect(proxyTarget('/api/v1/cells/abc/logs?limit=2')).toBe('/api/v1/cells/abc/logs?limit=2')
  })

  it('forwards signed d1 transfer downloads but nothing adjacent', () => {
    // The signed artifact path is deliberately outside /api/v1: the expiring
    // HMAC signature is the whole credential and the plane endpoint ignores
    // the bearer token the proxy injects.
    expect(proxyTarget('/api/d1-transfer-download/abc?exp=1&sig=2')).toBe(
      '/api/d1-transfer-download/abc?exp=1&sig=2'
    )
    // The prefix must not widen to unrelated /api surfaces.
    expect(proxyTarget('/api/d1-transfer-download')).toBeNull()
    expect(proxyTarget('/api/d1-transfer')).toBeNull()
    expect(proxyTarget('/api/internal/clusters/c/of/d1-transfer-artifacts/x')).toBeNull()
  })

  it('never exposes the cell channel or traversal escapes', () => {
    expect(proxyTarget('/api/internal/clusters/c/of/desired')).toBeNull()
    expect(proxyTarget('/api/v1/../internal/clusters/c/of/desired')).toBeNull()
    expect(proxyTarget('/api/v1/%2e%2e/internal/clusters/c/of/desired')).toBeNull()
    expect(proxyTarget('/api/v1/..%2finternal/clusters/c/of/desired')).toBeNull()
    expect(proxyTarget('/api/v2/cells')).toBeNull()
    expect(proxyTarget('/api/v1/%E0%A4%A')).toBeNull()
  })
})
