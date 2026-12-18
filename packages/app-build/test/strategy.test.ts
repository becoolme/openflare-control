import { describe, expect, it } from 'vitest'
import {
  APP_BASE_IMAGE_DIGESTS,
  DEFAULT_APP_DOCKERIGNORE,
  normalizeAppFiles,
  planAppBuild,
} from '../src/index.js'
import { SCENARIOS, readContext } from './scenarios.js'

const nuxt = () => {
  const item = SCENARIOS.find((scenario) => scenario.name === 'nuxt')!
  const { context } = readContext(item.contents)
  return { files: item.files, read: context.read }
}

const nodeServer = () => {
  const item = SCENARIOS.find((scenario) => scenario.name === 'node-server')!
  const { context } = readContext(item.contents)
  return { files: item.files, read: context.read }
}

describe('build strategy resolution', () => {
  it('uses a repository Dockerfile under auto and never detects over it', async () => {
    const input = nuxt()
    const result = await planAppBuild(
      { files: [...input.files, 'Dockerfile'], read: input.read },
      { strategy: 'auto' }
    )
    if (!result.ok) throw new Error('plan failed')
    expect(result.plan.strategy).toBe('dockerfile')
    expect(result.plan.strategyVersion).toBe('dockerfile-v1')
    expect(result.plan.dockerfilePath).toBe('Dockerfile')
    expect(result.plan.dockerfile).toBeNull()
    expect(result.plan.detection).toBeNull()
    expect(result.plan.dockerignore).toBeNull()
    expect(result.plan.baseImages).toEqual([])
    expect(result.plan.evidence).toEqual(['Dockerfile found at ./Dockerfile'])
  })

  it('honours a configured Dockerfile path', async () => {
    const result = await planAppBuild(
      { files: ['deploy/Dockerfile', 'package.json'], read: async () => null },
      { dockerfilePath: 'deploy/Dockerfile' }
    )
    if (!result.ok) throw new Error('plan failed')
    expect(result.plan.strategy).toBe('dockerfile')
    expect(result.plan.dockerfilePath).toBe('deploy/Dockerfile')
  })

  it('fails a pinned dockerfile strategy instead of falling back', async () => {
    const input = nuxt()
    const result = await planAppBuild(input, { strategy: 'dockerfile' })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('DOCKERFILE_MISSING')
    expect(result.error.message).toContain('./Dockerfile does not exist')
    expect(result.error.checked).toContain('Dockerfile at ./Dockerfile')
  })

  it('fails when a pinned dockerfile path is missing', async () => {
    const input = nuxt()
    const result = await planAppBuild(input, {
      strategy: 'dockerfile',
      dockerfilePath: 'docker/Prod.Dockerfile',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.message).toContain('./docker/Prod.Dockerfile')
  })

  it('fails a pinned dockerfile strategy with an invalid path', async () => {
    for (const dockerfilePath of ['../Dockerfile', '/etc/Dockerfile', 'C:\\Dockerfile', 'a//b']) {
      const result = await planAppBuild(nuxt(), { strategy: 'dockerfile', dockerfilePath })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('DOCKERFILE_PATH_INVALID')
    }
  })

  it('pinned generated ignores a Dockerfile that exists', async () => {
    const input = nuxt()
    const result = await planAppBuild(
      { files: [...input.files, 'Dockerfile'], read: input.read },
      { strategy: 'generated' }
    )
    if (!result.ok) throw new Error('plan failed')
    expect(result.plan.strategy).toBe('generated')
    expect(result.plan.templateId).toBe('nuxt@1')
    expect(result.plan.dockerfile).toContain(
      `FROM node:20-bookworm-slim@${APP_BASE_IMAGE_DIGESTS['node:20-bookworm-slim']} AS deps`
    )
    expect(result.plan.baseImages).toEqual([
      {
        image: 'node:20-bookworm-slim',
        digest: APP_BASE_IMAGE_DIGESTS['node:20-bookworm-slim'],
      },
    ])
    expect(result.plan.dockerfilePath).toBe('Dockerfile')
  })

  it('pinned generated fails cleanly when nothing is detected', async () => {
    const result = await planAppBuild(
      { files: ['README.md'], read: async () => null },
      { strategy: 'generated' }
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('NO_FRAMEWORK_DETECTED')
    expect(result.error.message).toContain('No Dockerfile exists at ./Dockerfile')
    expect(result.error.checked).toContain('requirements.txt / pyproject.toml')
    expect(result.error.checked).toContain('go.mod')
  })

  it('auto fails with the checked inputs when there is neither Dockerfile nor framework', async () => {
    const result = await planAppBuild({
      files: ['README.md', 'src/index.ts'],
      read: async () => null,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('NO_FRAMEWORK_DETECTED')
    expect(result.error.checked).toEqual(
      expect.arrayContaining([
        'Dockerfile at the configured path',
        'package.json framework dependencies',
        'index.html at the app root',
      ])
    )
  })

  it('supplies the default dockerignore only when the repository has none', async () => {
    const input = nuxt()
    const generated = await planAppBuild({ files: input.files, read: input.read })
    if (!generated.ok) throw new Error('plan failed')
    expect(generated.plan.dockerignore).toBe(DEFAULT_APP_DOCKERIGNORE)
    expect(generated.plan.dockerignore).toContain('.env')
    expect(generated.plan.dockerignore).toContain('node_modules')
    expect(generated.plan.dockerignore).toContain('Dockerfile')

    const withOwn = await planAppBuild(
      { files: [...input.files, '.dockerignore'], read: input.read },
      { strategy: 'generated' }
    )
    if (!withOwn.ok) throw new Error('plan failed')
    expect(withOwn.plan.dockerignore).toBeNull()
  })

  it('reports evidence and the rendered Dockerfile for the build record', async () => {
    const input = nuxt()
    const result = await planAppBuild({ files: input.files, read: input.read })
    if (!result.ok) throw new Error('plan failed')
    expect(result.plan.evidence).toContain('package.json depends on nuxt@^3.14.0')
    expect(result.plan.evidence).toContain('pnpm-lock.yaml present')
    expect(result.plan.dockerfile).toContain('# syntax=docker/dockerfile:1')
    expect(result.plan.port).toBe(3000)
    expect(result.plan.strategyVersion).toBe('generated-v1')
  })

  it('selects Node from a NODE_VERSION build argument', async () => {
    const result = await planAppBuild(nodeServer(), { buildArgs: { NODE_VERSION: '24' } })
    if (!result.ok) throw new Error('plan failed')
    expect(result.plan.detection?.runtimeVersion).toBe('24')
    expect(result.plan.evidence).toContain('NODE_VERSION build argument selects Node 24')
    expect(result.plan.dockerfile).toContain('FROM node:24-bookworm-slim@sha256:')
    expect(result.plan.dockerfile).not.toContain('node:26-bookworm-slim')
  })

  it('lets an explicit runtimeVersion override win over NODE_VERSION', async () => {
    const result = await planAppBuild(nodeServer(), {
      buildArgs: { NODE_VERSION: '24' },
      overrides: { runtimeVersion: '20' },
    })
    if (!result.ok) throw new Error('plan failed')
    expect(result.plan.dockerfile).toContain('FROM node:20-bookworm-slim@sha256:')
    expect(result.plan.dockerfile).not.toContain('node:24-bookworm-slim')
  })

  it('fails on a NODE_VERSION build argument that names no supported Node', async () => {
    for (const value of ['lts/*', '27', 'latest']) {
      const result = await planAppBuild(nodeServer(), { buildArgs: { NODE_VERSION: value } })
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.error.code).toBe('OVERRIDES_INVALID')
      expect(result.error.message).toContain('NODE_VERSION build argument')
      expect(result.error.message).toContain('16, 18, 20, 22, 24, 26')
    }
  })

  it('rejects an unknown strategy value at runtime', async () => {
    const result = await planAppBuild(nuxt(), { strategy: 'buildpacks' as never })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('OVERRIDES_INVALID')
  })
})

describe('file normalization', () => {
  it('drops ignored directories, traversal and absolute paths', () => {
    const files = normalizeAppFiles([
      './package.json',
      'node_modules/nuxt/package.json',
      '../outside.txt',
      '/etc/passwd',
      'dist/index.html',
      'src\\main.ts',
      'apps/web/package.json',
      'a/../../b',
    ])
    expect(files).toEqual(['apps/web/package.json', 'package.json', 'src/main.ts'])
  })
})
