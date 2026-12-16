import { describe, expect, it } from 'vitest'
import { previewAssetRoute } from '../app/utils/assetRoute'

describe('asset routing decision', () => {
  const preview = (rules: string[], path: string, method = 'GET') =>
    previewAssetRoute('ASSETS_FIRST', rules, method, path)

  it('evaluates negative globs first and matches the raw path without query parameters', () => {
    const rules = ['/api/*', '!/api/*/public/*']
    expect(preview(rules, '/api/v2/public/a/b?x=3#x', 'POST')).toEqual({
      kind: 'assetsRule',
      rule: '!/api/*/public/*',
    })
    expect(preview(rules, '/api/private%2Fpublic/img')).toEqual({
      kind: 'workerRule',
      rule: '/api/*',
    })
    expect(preview(['/foo/bar'], '/foo%2Fbar')).toEqual({ kind: 'checkManifest' })
  })

  it('anchors globs and treats every other character literally', () => {
    expect(preview(['/a.*.ts'], '/a.x.ts')).toEqual({ kind: 'workerRule', rule: '/a.*.ts' })
    expect(preview(['/a.*.ts'], '/abx.ts')).toEqual({ kind: 'checkManifest' })
    expect(preview(['/aaa*aaa'], '/aaaa')).toEqual({ kind: 'checkManifest' })
    expect(preview(['/*ab*cd*ef'], '/zzcdabef')).toEqual({ kind: 'checkManifest' })
    expect(preview(['/a**b'], '/ab')).toEqual({ kind: 'workerRule', rule: '/a**b' })
  })

  it('checks the mounted directory after matching explicit path rules', () => {
    const route = (path: string) =>
      previewAssetRoute('ASSETS_FIRST', ['!/outside'], 'GET', path, '/docs/')
    expect(route('/docs')).toEqual({ kind: 'checkManifest' })
    expect(route('/%64ocs/style.css')).toEqual({ kind: 'checkManifest' })
    expect(route('/docs-old/file')).toEqual({ kind: 'worker' })
    expect(route('/outside')).toEqual({ kind: 'assetsRule', rule: '!/outside' })
  })

  it('preserves method fallback and binding-only handling', () => {
    expect(preview([], '/about', 'HEAD')).toEqual({ kind: 'checkManifest' })
    expect(preview([], '/about', 'POST')).toEqual({ kind: 'worker' })
    expect(previewAssetRoute('WORKER_FIRST', [], 'GET', '/about')).toEqual({ kind: 'worker' })
    expect(previewAssetRoute('BINDING_ONLY', [], 'GET', '/about')).toEqual({ kind: 'worker' })
  })

  it('reports an invalid preview path structurally', () => {
    expect(preview([], 'about')).toEqual({ kind: 'enterPath' })
  })
})
