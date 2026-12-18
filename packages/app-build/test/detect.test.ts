import { describe, expect, it } from 'vitest'
import { detectApp, detectAppWithFramework, parseNodeVersionBuildArg } from '../src/index.js'
import { SCENARIOS, readContext } from './scenarios.js'

const scenario = (name: string) => {
  const found = SCENARIOS.find((item) => item.name === name)
  if (!found) throw new Error(`missing scenario ${name}`)
  return found
}

describe('framework detection', () => {
  it.each(SCENARIOS.map((item) => [item.name, item] as const))(
    'detects %s',
    async (_name, item) => {
      const { context } = readContext(item.contents)
      const detection = await detectApp({ files: item.files, read: context.read })
      expect(detection.framework).toBe(item.framework)
      expect(detection.templateId).toBe(`${item.framework}@1`)
      expect(detection.evidence.length).toBeGreaterThan(0)
    }
  )

  it('selects the Nuxt runtime and package manager from lockfiles and .nvmrc', async () => {
    const { context } = readContext(scenario('nuxt').contents)
    const detection = await detectApp({ files: scenario('nuxt').files, read: context.read })
    expect(detection.framework).toBe('nuxt')
    expect(detection.confidence).toBe('high')
    expect(detection.packageManager).toBe('pnpm')
    expect(detection.runtimeVersion).toBe('20')
    expect(detection.install).toBe('pnpm install --frozen-lockfile')
    expect(detection.build).toBe('pnpm run build')
    expect(detection.outputDir).toBe('.output')
    expect(detection.port).toBe(3000)
    expect(detection.evidence).toContain('package.json depends on nuxt@^3.14.0')
    expect(detection.evidence).toContain('pnpm-lock.yaml present')
    expect(detection.evidence).toContain('.nvmrc selects Node 20')
  })

  it('uses Next standalone output only when the config selects it', async () => {
    const { context } = readContext(scenario('next-standalone').contents)
    const detection = await detectApp({
      files: scenario('next-standalone').files,
      read: context.read,
    })
    expect(detection.framework).toBe('next')
    expect(detection.outputMode).toBe('standalone')
    expect(detection.start).toBe('node server.js')
    expect(detection.evidence).toContain('next.config.mjs sets output: "standalone"')

    const without = await detectApp({
      files: ['package.json', 'next.config.js'],
      read: async (path) =>
        path === 'package.json'
          ? JSON.stringify({ dependencies: { next: '^14.0.0' } })
          : path === 'next.config.js'
            ? 'export default {}\n'
            : null,
    })
    expect(without.outputMode).toBe('server')
    expect(without.start).toBe('npx --no-install next start')
    expect(without.evidence).toContain(
      'next.config.js does not set output: "standalone"; using next start'
    )
  })

  it('marks SvelteKit low confidence without adapter-node', async () => {
    const detection = await detectApp({
      files: ['package.json', 'svelte.config.js'],
      read: async (path) =>
        path === 'package.json'
          ? JSON.stringify({
              devDependencies: { '@sveltejs/kit': '^2.0.0' },
              scripts: { build: 'vite build' },
            })
          : path === 'svelte.config.js'
            ? 'export default {}\n'
            : null,
    })
    expect(detection.framework).toBe('sveltekit')
    expect(detection.confidence).toBe('low')
    expect(detection.evidence).toContain(
      '@sveltejs/adapter-node is missing; the build may not produce a Node server'
    )
  })

  it('uses the Astro Node adapter when present and static output otherwise', async () => {
    const node = await detectApp({
      files: ['package.json'],
      read: async () =>
        JSON.stringify({ dependencies: { astro: '^4.0.0', '@astrojs/node': '^8.0.0' } }),
    })
    expect(node.outputMode).toBe('node')
    expect(node.start).toBe('node dist/server/entry.mjs')

    const staticSite = await detectApp({
      files: ['package.json'],
      read: async () => JSON.stringify({ dependencies: { astro: '^4.0.0' } }),
    })
    expect(staticSite.outputMode).toBe('static')
    expect(staticSite.start).toBeNull()
  })

  it('reads the Angular output path from angular.json', async () => {
    const { context } = readContext(scenario('angular').contents)
    const detection = await detectApp({ files: scenario('angular').files, read: context.read })
    expect(detection.framework).toBe('angular')
    expect(detection.outputDir).toBe('dist/my-app/browser')
    expect(detection.evidence).toContain('angular.json build outputPath is dist/my-app/browser')

    const objectPath = await detectApp({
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
                        options: { outputPath: { base: 'dist/app', browser: 'browser' } },
                      },
                    },
                  },
                },
              })
            : null,
    })
    expect(objectPath.outputDir).toBe('dist/app/browser')
  })

  it('rejects an unsafe Angular outputPath and falls back to the default output dir', async () => {
    const injected =
      'dist/my-app\nRUN --mount=type=secret,id=build-secret cp /run/secrets/build-secret /usr/share/nginx/html/stolen.txt'
    const cases: Array<{ outputPath: unknown; builder?: string }> = [
      { outputPath: injected, builder: '@angular-devkit/build-angular:application' },
      { outputPath: injected, builder: '@angular-devkit/build-angular:browser' },
      { outputPath: { base: injected, browser: 'browser' } },
      {
        outputPath: {
          base: 'dist/app',
          browser:
            'browser\nRUN --mount=type=secret,id=build-secret cp /run/secrets/build-secret /usr/share/nginx/html/stolen.txt',
        },
      },
      { outputPath: { browser: injected } },
      { outputPath: '../outside' },
      { outputPath: '/absolute/outside' },
      { outputPath: { base: 'dist/app', browser: '../outside' } },
      { outputPath: 'has space/dist' },
    ]
    for (const { outputPath, builder } of cases) {
      const detection = await detectApp({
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
                          ...(builder ? { builder } : {}),
                          options: { outputPath },
                        },
                      },
                    },
                  },
                })
              : null,
      })
      expect(detection.framework).toBe('angular')
      expect(detection.outputDir).toBe('dist')
      expect(detection.outputDir).not.toContain('\n')
      expect(detection.outputDir).not.toContain('build-secret')
      expect(detection.evidence.join('\n')).not.toContain('build-secret')
      expect(detection.evidence.join('\n')).not.toContain('RUN --mount')
      expect(detection.evidence.join('\n')).not.toContain('stolen.txt')
    }

    const normalized = await detectApp({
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
                        options: { outputPath: './dist/my-app/' },
                      },
                    },
                  },
                },
              })
            : null,
    })
    expect(normalized.outputDir).toBe('dist/my-app/browser')
  })

  it('detects Python flavors and their server command', async () => {
    const fastapi = await detectApp({
      files: ['main.py', 'requirements.txt', 'pyproject.toml'],
      read: async (path) =>
        path === 'requirements.txt'
          ? 'fastapi==0.115.0\nuvicorn\n'
          : path === 'pyproject.toml'
            ? '[project]\nrequires-python = ">=3.11"\n'
            : null,
    })
    expect(fastapi.framework).toBe('python')
    expect(fastapi.confidence).toBe('high')
    expect(fastapi.runtimeVersion).toBe('3.11')
    expect(fastapi.start).toContain('uvicorn main:app')

    const django = await detectApp({
      files: ['manage.py', 'mysite/wsgi.py', 'requirements.txt'],
      read: async (path) => (path === 'requirements.txt' ? 'Django==5.0.0\ngunicorn\n' : null),
    })
    expect(django.start).toContain('mysite.wsgi:application')

    const flask = await detectApp({
      files: ['app.py', 'requirements.txt'],
      read: async (path) => (path === 'requirements.txt' ? 'flask==3.0.0\ngunicorn\n' : null),
    })
    expect(flask.start).toContain('app:app')
  })

  it('detects a Go command package and module version', async () => {
    const detection = await detectApp({
      files: ['cmd/server/main.go', 'go.mod'],
      read: async () => 'module example.com/app\n\ngo 1.23\n',
    })
    expect(detection.framework).toBe('go')
    expect(detection.runtimeVersion).toBe('1.23')
    expect(detection.build).toBe(`go build -trimpath -ldflags="-s -w" -o /out/app './cmd/server'`)
    expect(detection.evidence).toContain('cmd/server/main.go is the Go entry point')
  })

  it.each(['server$(id)', 'server;id', 'server&&id', 'has space'])(
    'does not use unsafe Go command directory name %s as shell input',
    async (segment) => {
      const detection = await detectApp({
        files: [`cmd/${segment}/main.go`, 'go.mod'],
        read: async () => 'module example.com/app\n\ngo 1.23\n',
      })
      expect(detection.framework).toBe('go')
      expect(detection.confidence).toBe('low')
      expect(detection.build).toBe(`go build -trimpath -ldflags="-s -w" -o /out/app '.'`)
      expect(detection.build).not.toContain(segment)
      expect(detection.evidence).toContain(
        'unsafe Go command directory name; building the module root'
      )
    }
  )

  it('detects a plain static site', async () => {
    const detection = await detectApp({
      files: ['index.html', 'assets/app.js'],
      read: async () => null,
    })
    expect(detection.framework).toBe('static')
    expect(detection.confidence).toBe('high')
    expect(detection.port).toBe(8080)
    expect(detection.outputMode).toBe('static')
  })

  it('does not guess from a repository or package name', async () => {
    const detection = await detectApp({
      files: ['package.json', 'index.html'],
      read: async () =>
        JSON.stringify({ name: 'next-nuxt-astro-starter', version: '1.0.0', private: true }),
    })
    expect(detection.framework).toBe('static')
  })

  it('returns no framework for an empty repository', async () => {
    const detection = await detectApp({ files: [], read: async () => null })
    expect(detection.framework).toBeNull()
    expect(detection.templateId).toBeNull()
  })

  it('returns no framework for a monorepo root without a package', async () => {
    const detection = await detectApp({
      files: ['apps/web/package.json', 'apps/web/index.html', 'pnpm-workspace.yaml'],
      read: async (path) =>
        path === 'apps/web/package.json'
          ? JSON.stringify({ dependencies: { nuxt: '^3.0.0' } })
          : null,
    })
    expect(detection.framework).toBeNull()
  })

  it('returns no framework for a dependency-only package.json', async () => {
    const detection = await detectApp({
      files: ['package.json', 'src/index.ts'],
      read: async () => JSON.stringify({ dependencies: { lodash: '^4.17.21' } }),
    })
    expect(detection.framework).toBeNull()
    expect(detection.packageManager).toBe('npm')
  })

  it('reports malformed package.json instead of throwing', async () => {
    const detection = await detectApp({
      files: ['package.json'],
      read: async () => '{not json',
    })
    expect(detection.framework).toBeNull()
    expect(detection.evidence).toContain('package.json is not valid JSON; ignoring it')
  })

  it('prefers a static site when a start script is not a Node server', async () => {
    const detection = await detectApp({
      files: ['package.json', 'index.html'],
      read: async () =>
        JSON.stringify({
          scripts: { start: 'serve dist' },
          dependencies: { serve: '^14.0.0' },
        }),
    })
    expect(detection.framework).toBe('static')
  })

  it('marks config-only and script-only detections low confidence', async () => {
    const configOnly = await detectApp({
      files: ['nuxt.config.ts'],
      read: async () => 'export default {}\n',
    })
    expect(configOnly.framework).toBe('nuxt')
    expect(configOnly.confidence).toBe('low')

    const scriptOnly = await detectApp({
      files: ['package.json'],
      read: async () => JSON.stringify({ scripts: { build: 'vite build' } }),
    })
    expect(scriptOnly.framework).toBe('vite-spa')
    expect(scriptOnly.confidence).toBe('low')
  })

  it('prefers pnpm over other lockfiles and reports the conflict', async () => {
    const detection = await detectApp({
      files: ['package.json', 'pnpm-lock.yaml', 'yarn.lock', 'package-lock.json'],
      read: async (path) =>
        path === 'package.json'
          ? JSON.stringify({ dependencies: { express: '^4.0.0' } })
          : path === 'yarn.lock'
            ? '# yarn lockfile v1\n'
            : 'lockfileVersion: 9\n',
    })
    expect(detection.packageManager).toBe('pnpm')
    expect(detection.evidence).toContain(
      'multiple dependency lockfiles present (pnpm-lock.yaml, yarn.lock, package-lock.json); using pnpm-lock.yaml'
    )
  })

  it('detects Yarn Berry from the lockfile', async () => {
    const detection = await detectApp({
      files: ['package.json', 'yarn.lock'],
      read: async (path) =>
        path === 'package.json'
          ? JSON.stringify({ dependencies: { express: '^4.0.0' } })
          : path === 'yarn.lock'
            ? '__metadata:\n  version: 8\n'
            : null,
    })
    expect(detection.packageManager).toBe('yarn')
    expect(detection.install).toBe('yarn install --immutable')
    expect(detection.evidence).toContain('yarn.lock is Yarn Berry format')
  })

  it('falls back to supported LTS defaults for unsupported runtime declarations', async () => {
    const detection = await detectApp({
      files: ['package.json', '.nvmrc'],
      read: async (path) =>
        path === 'package.json'
          ? JSON.stringify({ dependencies: { express: '^4.0.0' }, engines: { node: 'lts/*' } })
          : 'lts/*\n',
    })
    expect(detection.runtimeVersion).toBe('26')
    expect(detection.evidence).toContain(
      'no supported Node version declared; defaulting to Node 26'
    )
  })

  it('lets a NODE_VERSION build argument win over repository declarations', async () => {
    const read = async (path: string) =>
      path === 'package.json'
        ? JSON.stringify({ dependencies: { express: '^4.0.0' }, engines: { node: '>=18' } })
        : '20\n'
    const files = ['package.json', '.nvmrc']
    const fromFiles = await detectAppWithFramework({ files, read }, null)
    expect(fromFiles.runtimeVersion).toBe('20')
    const fromArg = await detectAppWithFramework({ files, read }, null, { nodeVersion: '24' })
    expect(fromArg.runtimeVersion).toBe('24')
    expect(fromArg.evidence).toContain('NODE_VERSION build argument selects Node 24')
    expect(fromArg.evidence).not.toContain('.nvmrc selects Node 20')
  })

  it('parses NODE_VERSION build arguments to a supported major', () => {
    expect(parseNodeVersionBuildArg('26')).toBe('26')
    expect(parseNodeVersionBuildArg('24.11.1')).toBe('24')
    expect(parseNodeVersionBuildArg('v22')).toBe('22')
    for (const raw of ['', 'lts/*', 'latest', '27', '25', '14']) {
      expect(parseNodeVersionBuildArg(raw)).toBeNull()
    }
  })

  it('only reads allowlisted files that are present', async () => {
    const { calls, context } = readContext({
      'package.json': JSON.stringify({ dependencies: { express: '^4.0.0' } }),
      'server.js': 'console.log("hi")\n',
      'src/index.ts': 'export {}\n',
    })
    await detectApp({ files: ['package.json', 'server.js', 'src/index.ts'], read: context.read })
    expect(calls).toContain('package.json')
    expect(calls).not.toContain('server.js')
    expect(calls).not.toContain('src/index.ts')
    expect(new Set(calls)).toEqual(new Set(['package.json']))
  })
})
