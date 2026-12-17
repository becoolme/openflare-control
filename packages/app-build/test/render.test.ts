import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  APP_BASE_IMAGE_DIGESTS,
  APP_BUILD_COREPACK_VERSION,
  GO_BASE_IMAGE_VERSIONS,
  NODE_BASE_IMAGE_VERSIONS,
  PYTHON_BASE_IMAGE_VERSIONS,
  planAppBuild,
  renderAppDockerfile,
  type AppBuildDetection,
} from '../src/index.js'
import { SCENARIOS, readContext } from './scenarios.js'

async function planFor(name: string) {
  const item = SCENARIOS.find((entry) => entry.name === name)!
  const { context } = readContext(item.contents)
  const result = await planAppBuild({ files: item.files, read: context.read })
  if (!result.ok) throw new Error(`${name}: ${JSON.stringify(result.error)}`)
  return result.plan
}

function finalStage(dockerfile: string): string {
  const parts = dockerfile.split(/\nFROM /)
  return parts[parts.length - 1]!
}

describe('generated Dockerfile golden files', () => {
  it.each(SCENARIOS.map((scenario) => scenario.name))(
    'renders %s deterministically',
    async (name) => {
      const plan = await planFor(name)
      const golden = readFileSync(
        join(__dirname, 'fixtures', 'golden', `${name}.Dockerfile`),
        'utf8'
      )
      expect(plan.strategy).toBe('generated')
      expect(plan.dockerfile).toBe(golden)
      expect(plan.templateId).toBe(`${SCENARIOS.find((item) => item.name === name)!.framework}@1`)
    }
  )
})

describe('generated Dockerfile invariants', () => {
  it.each(SCENARIOS.map((scenario) => scenario.name))(
    '%s is a production image, not a development server',
    async (name) => {
      const plan = await planFor(name)
      const dockerfile = plan.dockerfile!
      expect(dockerfile.startsWith('# syntax=docker/dockerfile:1\n')).toBe(true)
      expect(dockerfile).not.toMatch(/HEALTHCHECK/i)
      expect(dockerfile).not.toMatch(/(?:npm|pnpm|yarn) run dev\b/)
      expect(dockerfile).not.toMatch(/\bvite preview\b/)
      expect(dockerfile).not.toMatch(/\bnext dev\b/)
      expect(dockerfile).toContain('0.0.0.0')
      expect(dockerfile).toContain('PORT')
      expect(finalStage(dockerfile)).toMatch(/^USER \S+/m)
      expect(finalStage(dockerfile)).toMatch(/^EXPOSE \d+$/m)
    }
  )

  it.each(SCENARIOS.map((scenario) => scenario.name))(
    '%s pins every external base image to a digest',
    async (name) => {
      const plan = await planFor(name)
      const dockerfile = plan.dockerfile!
      expect(plan.baseImages.length).toBeGreaterThan(0)
      for (const pin of plan.baseImages) {
        expect(pin.image).not.toContain('@')
        expect(pin.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
        expect(dockerfile).toContain(`FROM ${pin.image}@${pin.digest} `)
      }
      const externalFrom = dockerfile
        .split('\n')
        .filter((line) => line.startsWith('FROM '))
        .filter((line) => !/^FROM (?:deps|build) AS /.test(line))
      expect(externalFrom.length).toBeGreaterThan(0)
      for (const line of externalFrom) {
        expect(line).toMatch(/^FROM [^\s@]+:[^\s@]+@sha256:[0-9a-f]{64}(?: AS \S+)?$/)
      }
    }
  )

  it('has a pinned digest for every supported runtime version', () => {
    for (const version of NODE_BASE_IMAGE_VERSIONS)
      expect(APP_BASE_IMAGE_DIGESTS[`node:${version}-bookworm-slim`]).toMatch(
        /^sha256:[0-9a-f]{64}$/
      )
    for (const version of PYTHON_BASE_IMAGE_VERSIONS)
      expect(APP_BASE_IMAGE_DIGESTS[`python:${version}-slim`]).toMatch(/^sha256:[0-9a-f]{64}$/)
    for (const version of GO_BASE_IMAGE_VERSIONS)
      expect(APP_BASE_IMAGE_DIGESTS[`golang:${version}-bookworm`]).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(APP_BASE_IMAGE_DIGESTS['nginxinc/nginx-unprivileged:1.27-alpine']).toMatch(
      /^sha256:[0-9a-f]{64}$/
    )
    expect(APP_BASE_IMAGE_DIGESTS['debian:bookworm-slim']).toMatch(/^sha256:[0-9a-f]{64}$/)
  })

  it('declares build arguments in builder stages only', async () => {
    const item = SCENARIOS.find((scenario) => scenario.name === 'nuxt')!
    const { context } = readContext(item.contents)
    const detection = await planAppBuild(
      { files: item.files, read: context.read },
      { buildArgs: { NPM_TOKEN: 'do-not-bake-me', PUBLIC_API: 'https://example.test' } }
    )
    if (!detection.ok) throw new Error('plan failed')
    const dockerfile = detection.plan.dockerfile!
    expect((dockerfile.match(/^ARG NPM_TOKEN$/gm) ?? []).length).toBe(2)
    expect((dockerfile.match(/^ARG PUBLIC_API$/gm) ?? []).length).toBe(2)
    expect(dockerfile).not.toContain('do-not-bake-me')
    expect(finalStage(dockerfile)).not.toMatch(/^ARG /m)
    expect(finalStage(dockerfile)).not.toContain('NPM_TOKEN')
    expect(finalStage(dockerfile)).not.toContain('PUBLIC_API')
  })

  it('never puts build variables in the generated image environment', async () => {
    const item = SCENARIOS.find((scenario) => scenario.name === 'vite-spa')!
    const { context } = readContext(item.contents)
    const detection = await planAppBuild(
      { files: item.files, read: context.read },
      { buildArgs: { VITE_API_URL: 'https://secret.example.test' } }
    )
    if (!detection.ok) throw new Error('plan failed')
    expect(detection.plan.dockerfile).not.toContain('secret.example.test')
  })

  it('does not interpolate an unsafe Go command directory into RUN shell syntax', async () => {
    const segment = 'server$(id)'
    const result = await planAppBuild({
      files: [`cmd/${segment}/main.go`, 'go.mod'],
      read: async () => 'module example.com/app\n\ngo 1.23\n',
    })
    if (!result.ok) throw new Error('plan failed')
    expect(result.plan.dockerfile).toContain(
      `RUN go build -trimpath -ldflags="-s -w" -o /out/app '.'`
    )
    expect(result.plan.dockerfile).not.toContain(segment)
    expect(result.plan.detection?.confidence).toBe('low')
  })
})

describe('overrides', () => {
  it('changes the rendered output deterministically', async () => {
    const item = SCENARIOS.find((scenario) => scenario.name === 'nuxt')!
    const { context } = readContext(item.contents)
    const detection = await planAppBuild({ files: item.files, read: context.read })
    if (!detection.ok || !detection.plan.detection) throw new Error('plan failed')

    const input = detection.plan.detection
    const overrides = {
      port: 4000,
      runtimeVersion: '18',
      install: 'pnpm install --no-frozen-lockfile',
      build: 'pnpm run generate',
      start: 'node custom/server.mjs',
      outputDir: '.server',
    }
    const first = renderAppDockerfile(input, overrides)
    const second = renderAppDockerfile(input, overrides)
    expect(first).toEqual(second)
    expect(first.dockerfile).toContain(
      `FROM node:18-bookworm-slim@${APP_BASE_IMAGE_DIGESTS['node:18-bookworm-slim']} AS deps`
    )
    expect(first.baseImages).toEqual([
      {
        image: 'node:18-bookworm-slim',
        digest: APP_BASE_IMAGE_DIGESTS['node:18-bookworm-slim'],
      },
    ])
    expect(first.dockerfile).toContain('RUN pnpm install --no-frozen-lockfile')
    expect(first.dockerfile).toContain('RUN pnpm run generate')
    expect(first.dockerfile).toContain('ENV PORT=4000')
    expect(first.dockerfile).toContain('COPY --chown=node:node --from=build /app/.server ./.server')
    expect(first.dockerfile).toContain('exec node custom/server.mjs')
    expect(first.port).toBe(4000)
  })

  it('builds an unpinned runtime override from its tag without recording a digest', async () => {
    const item = SCENARIOS.find((scenario) => scenario.name === 'nuxt')!
    const { context } = readContext(item.contents)
    const result = await planAppBuild(
      { files: item.files, read: context.read },
      { overrides: { runtimeVersion: '23' } }
    )
    if (!result.ok) throw new Error(`plan failed: ${result.error.message}`)
    expect(result.plan.dockerfile).toMatch(/^FROM node:23-bookworm-slim AS /m)
    expect(result.plan.dockerfile).not.toContain('node:23-bookworm-slim@')
    expect(result.plan.baseImages.map((entry) => entry.image)).not.toContain(
      'node:23-bookworm-slim'
    )
  })

  it('applies a framework override to a repository with no manifest', async () => {
    const result = await planAppBuild(
      { files: ['index.html'], read: async () => null },
      { overrides: { framework: 'vite-spa' } }
    )
    if (!result.ok) throw new Error('plan failed')
    expect(result.plan.detection!.framework).toBe('vite-spa')
    expect(result.plan.detection!.confidence).toBe('low')
    expect(result.plan.detection!.evidence).toContain('app settings select framework vite-spa')
  })

  it('rejects framework, command, port and output overrides that would inject Dockerfile lines', async () => {
    const files = ['package.json']
    const read = async () =>
      JSON.stringify({ dependencies: { nuxt: '^3.0.0' }, scripts: { build: 'nuxt build' } })
    const cases = [
      { framework: 'svelte' as never },
      { start: 'node server.js\nUSER root' },
      { start: 'node server.js \\' },
      { build: 'echo x\r\nRUN evil' },
      { install: '' },
      { port: 70000 },
      { port: 3.5 as never },
      { outputDir: '../outside' },
      { outputDir: '/absolute' },
      { outputDir: 'has space' },
      { runtimeVersion: '22; RUN evil' },
    ]
    for (const overrides of cases) {
      const result = await planAppBuild({ files, read }, { overrides })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('OVERRIDES_INVALID')
    }
  })

  it('rejects invalid build argument names and multi-line values', async () => {
    const result = await planAppBuild(
      {
        files: ['package.json'],
        read: async () => JSON.stringify({ dependencies: { nuxt: '^3.0.0' } }),
      },
      { buildArgs: { 'BAD NAME': 'x' } }
    )
    expect(result.ok).toBe(false)

    const multiline = await planAppBuild(
      {
        files: ['package.json'],
        read: async () => JSON.stringify({ dependencies: { nuxt: '^3.0.0' } }),
      },
      { buildArgs: { OK: 'line1\nline2' } }
    )
    expect(multiline.ok).toBe(false)
  })
})

describe('render input contract', () => {
  it('rejects a detection without a framework', () => {
    const empty = {
      framework: null,
      confidence: 'low',
      evidence: [],
      packageManager: null,
      packageManagerVersion: null,
      runtimeVersion: null,
      install: null,
      build: null,
      start: null,
      outputDir: null,
      port: null,
      templateId: null,
      outputMode: null,
      lockfile: null,
      manifestFiles: [],
      hasPublicDir: false,
    } satisfies AppBuildDetection
    expect(() => renderAppDockerfile(empty)).toThrow(/without a detected framework/)
  })

  it('installs corepack itself only on Node releases that no longer bundle it', () => {
    const pnpmServer = {
      framework: 'node',
      confidence: 'high',
      evidence: [],
      packageManager: 'pnpm',
      packageManagerVersion: '9.15.3',
      runtimeVersion: '26',
      install: 'pnpm install --frozen-lockfile',
      build: null,
      start: 'node server.js',
      outputDir: null,
      port: 3000,
      templateId: 'node@1',
      outputMode: 'node',
      lockfile: 'pnpm-lock.yaml',
      manifestFiles: ['package.json', 'pnpm-lock.yaml'],
      hasPublicDir: false,
    } satisfies AppBuildDetection
    const install = `RUN npm install --global --no-audit --no-fund corepack@${APP_BUILD_COREPACK_VERSION}`
    const on26 = renderAppDockerfile(pnpmServer).dockerfile
    expect(on26).toContain(`${install}\nRUN corepack enable\n`)
    const on24 = renderAppDockerfile({ ...pnpmServer, runtimeVersion: '24' }).dockerfile
    expect(on24).not.toContain('npm install --global')
    expect(on24).toContain('RUN corepack enable')
    const yarnOn26 = renderAppDockerfile({
      ...pnpmServer,
      packageManager: 'yarn',
      packageManagerVersion: '1.22.22',
      install: 'yarn install --frozen-lockfile',
      lockfile: 'yarn.lock',
      manifestFiles: ['package.json', 'yarn.lock'],
    }).dockerfile
    expect(yarnOn26).toContain(`${install}\nRUN corepack enable\n`)
    const npmOn26 = renderAppDockerfile({
      ...pnpmServer,
      packageManager: 'npm',
      packageManagerVersion: '10',
      install: 'npm ci',
      lockfile: 'package-lock.json',
      manifestFiles: ['package.json', 'package-lock.json'],
    }).dockerfile
    expect(npmOn26).not.toContain('corepack')
  })

  it('rejects a detection or override whose outputDir would inject Dockerfile lines', () => {
    const angular = {
      framework: 'angular',
      confidence: 'high',
      evidence: [],
      packageManager: 'npm',
      packageManagerVersion: '10',
      runtimeVersion: '22',
      install: 'npm ci',
      build: 'npm run build',
      start: null,
      outputDir: 'dist/my-app/browser',
      port: 8080,
      templateId: 'angular@1',
      outputMode: 'static',
      lockfile: 'package-lock.json',
      manifestFiles: ['package.json'],
      hasPublicDir: false,
    } satisfies AppBuildDetection

    const injected =
      'dist/my-app\nRUN --mount=type=secret,id=build-secret cp /run/secrets/build-secret /usr/share/nginx/html/stolen.txt'
    for (const outputDir of [injected, '../outside', '/absolute/outside', 'has space', '']) {
      expect(() => renderAppDockerfile({ ...angular, outputDir })).toThrow(/outputDir/)
    }
    expect(() => renderAppDockerfile(angular, { outputDir: injected })).toThrow(/outputDir/)
    expect(renderAppDockerfile(angular).dockerfile).toContain(
      'COPY --from=build /app/dist/my-app/browser /usr/share/nginx/html/'
    )
  })

  it('bounds a malicious Angular outputPath before rendering a generated build', async () => {
    const injected =
      'dist/my-app\nRUN --mount=type=secret,id=build-secret cp /run/secrets/build-secret /usr/share/nginx/html/stolen.txt'
    const result = await planAppBuild({
      files: ['package.json', 'angular.json'],
      read: async (path) =>
        path === 'package.json'
          ? JSON.stringify({ dependencies: { '@angular/core': '^18.0.0' } })
          : path === 'angular.json'
            ? JSON.stringify({
                projects: {
                  app: {
                    architect: {
                      build: {
                        builder: '@angular-devkit/build-angular:application',
                        options: { outputPath: injected },
                      },
                    },
                  },
                },
              })
            : null,
    })
    if (!result.ok) throw new Error(`plan failed: ${JSON.stringify(result.error)}`)
    expect(result.plan.detection?.outputDir).toBe('dist')
    expect(result.plan.dockerfile).toContain('COPY --from=build /app/dist /usr/share/nginx/html/')
    expect(result.plan.dockerfile).not.toContain('RUN --mount')
    expect(result.plan.dockerfile).not.toContain('build-secret')
    expect(result.plan.dockerfile).not.toContain('stolen.txt')
  })
})
