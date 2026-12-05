import { describe, expect, it } from 'vitest'
import { validRuntimeModuleName } from './gitDeploymentArtifacts'

// Mirrors vrt-config valid_module_name (openflare shared/vrt-bundle-boundary-vectors.json).
describe('validRuntimeModuleName', () => {
  it('accepts dots inside a segment (Nuxt catch-all route chunks)', () => {
    for (const ok of [
      'chunks/routes/api/_...path_.mjs',
      'a..b.js',
      '..hidden',
      '.hidden',
      'lib/util.js',
    ]) {
      expect(validRuntimeModuleName(ok), ok).toBe(true)
    }
  })

  it('rejects traversal and aliasing segments', () => {
    for (const bad of [
      '..',
      '.',
      '../evil.js',
      'a/../b.js',
      'a/..',
      'a/./b.js',
      './a.js',
      'a//b.js',
      '/abs.js',
      'dir/',
      'C:x.js',
      'a\\b.js',
      '',
    ]) {
      expect(validRuntimeModuleName(bad), bad).toBe(false)
    }
  })
})
