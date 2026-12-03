import { describe, expect, it } from 'vitest'
import { previewAssetRoute } from '../app/utils/assetRoute'

describe('asset routing decision', () => {
  const preview = (rules: string[], path: string, method = 'GET') =>
    previewAssetRoute('ASSETS_FIRST', rules, method, path)

  it('evaluates negative globs first and matches the raw path without query parameters', () => {
    const rules = ['/api/*', '!/api/*/public/*']
    expect(preview(rules, '/api/v2/public/a/b?x=3#x', 'POST')).toBe('Assets · !/api/*/public/*')
    expect(preview(rules, '/api/private%2Fpublic/img')).toBe('Worker · /api/*')
    expect(preview(['/foo/bar'], '/foo%2Fbar')).toBe('Check asset manifest')
  })

  it('anchors globs and treats every other character literally', () => {
    expect(preview(['/a.*.ts'], '/a.x.ts')).toBe('Worker · /a.*.ts')
    expect(preview(['/a.*.ts'], '/abx.ts')).toBe('Check asset manifest')
    expect(preview(['/aaa*aaa'], '/aaaa')).toBe('Check asset manifest')
    expect(preview(['/*ab*cd*ef'], '/zzcdabef')).toBe('Check asset manifest')
    expect(preview(['/a**b'], '/ab')).toBe('Worker · /a**b')
  })

  it('checks the mounted directory after matching explicit path rules', () => {
    const route = (path: string) =>
      previewAssetRoute('ASSETS_FIRST', ['!/outside'], 'GET', path, '/docs/')
    expect(route('/docs')).toBe('Check asset manifest')
    expect(route('/%64ocs/style.css')).toBe('Check asset manifest')
    expect(route('/docs-old/file')).toBe('Worker')
    expect(route('/outside')).toBe('Assets · !/outside')
  })

  it('preserves method fallback and binding-only handling', () => {
    expect(preview([], '/about', 'HEAD')).toBe('Check asset manifest')
    expect(preview([], '/about', 'POST')).toBe('Worker')
    expect(previewAssetRoute('WORKER_FIRST', [], 'GET', '/about')).toBe('Worker')
    expect(previewAssetRoute('BINDING_ONLY', [], 'GET', '/about')).toBe('Worker')
  })
})
