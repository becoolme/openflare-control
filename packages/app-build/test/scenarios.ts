import type { AppFramework } from '../src/index.js'

export interface Scenario {
  readonly name: string
  readonly framework: AppFramework
  readonly files: readonly string[]
  readonly contents: Readonly<Record<string, string>>
}

const pkg = (value: Record<string, unknown>) => JSON.stringify(value)

export const SCENARIOS: readonly Scenario[] = [
  {
    name: 'nuxt',
    framework: 'nuxt',
    files: ['package.json', 'pnpm-lock.yaml', 'nuxt.config.ts', '.nvmrc', 'app.vue'],
    contents: {
      'package.json': pkg({
        scripts: { build: 'nuxt build', start: 'node .output/server/index.mjs' },
        dependencies: { nuxt: '^3.14.0' },
      }),
      '.nvmrc': '20\n',
      'nuxt.config.ts': 'export default defineNuxtConfig({})\n',
      'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    },
  },
  {
    name: 'next-standalone',
    framework: 'next',
    files: ['package.json', 'next.config.mjs', 'package-lock.json', 'app/page.tsx'],
    contents: {
      'package.json': pkg({
        scripts: { build: 'next build', start: 'next start' },
        dependencies: { next: '^14.2.0', react: '^18.3.0' },
      }),
      'next.config.mjs': "export default { output: 'standalone' }\n",
      'package-lock.json': '{}\n',
    },
  },
  {
    name: 'sveltekit',
    framework: 'sveltekit',
    files: ['package.json', 'svelte.config.js', 'pnpm-lock.yaml', 'src/routes/+page.svelte'],
    contents: {
      'package.json': pkg({
        scripts: { build: 'vite build', start: 'node build' },
        devDependencies: {
          '@sveltejs/kit': '^2.0.0',
          '@sveltejs/adapter-node': '^5.0.0',
          vite: '^5.0.0',
        },
      }),
      'svelte.config.js': "import adapter from '@sveltejs/adapter-node'\n",
      'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    },
  },
  {
    name: 'astro-node',
    framework: 'astro',
    files: ['package.json', 'astro.config.mjs', 'package-lock.json', 'src/pages/index.astro'],
    contents: {
      'package.json': pkg({
        scripts: { build: 'astro build', start: 'node ./dist/server/entry.mjs' },
        dependencies: { astro: '^4.0.0', '@astrojs/node': '^8.0.0' },
      }),
      'astro.config.mjs': "import node from '@astrojs/node'\nexport default { adapter: node() }\n",
      'package-lock.json': '{}\n',
    },
  },
  {
    name: 'vite-spa',
    framework: 'vite-spa',
    files: ['package.json', 'vite.config.ts', 'index.html', 'src/main.ts'],
    contents: {
      'package.json': pkg({
        scripts: { build: 'vite build' },
        devDependencies: { vite: '^5.0.0' },
      }),
      'vite.config.ts': 'export default {}\n',
    },
  },
  {
    name: 'cra',
    framework: 'cra',
    files: ['package.json', 'index.html', 'src/App.js'],
    contents: {
      'package.json': pkg({
        scripts: { build: 'react-scripts build', start: 'react-scripts start' },
        dependencies: { 'react-scripts': '^5.0.1', react: '^18.3.0' },
      }),
    },
  },
  {
    name: 'angular',
    framework: 'angular',
    files: ['package.json', 'angular.json', 'src/main.ts'],
    contents: {
      'package.json': pkg({
        scripts: { build: 'ng build' },
        dependencies: { '@angular/core': '^18.0.0' },
      }),
      'angular.json': JSON.stringify({
        projects: {
          web: {
            architect: {
              build: {
                builder: '@angular-devkit/build-angular:application',
                options: { outputPath: 'dist/my-app' },
              },
            },
          },
        },
      }),
    },
  },
  {
    name: 'node-server',
    framework: 'node',
    files: ['package.json', 'server.js'],
    contents: {
      'package.json': pkg({
        scripts: { start: 'node server.js' },
        dependencies: { express: '^4.19.0' },
      }),
    },
  },
  {
    name: 'python',
    framework: 'python',
    files: ['main.py', 'requirements.txt', 'pyproject.toml'],
    contents: {
      'requirements.txt': 'fastapi==0.115.0\nuvicorn==0.30.0\n',
      'pyproject.toml': '[project]\nrequires-python = ">=3.11"\n',
    },
  },
  {
    name: 'go',
    framework: 'go',
    files: ['main.go', 'go.mod', 'go.sum'],
    contents: {
      'go.mod': 'module example.com/app\n\ngo 1.22\n',
      'go.sum': '',
    },
  },
  {
    name: 'static',
    framework: 'static',
    files: ['index.html', 'assets/site.css'],
    contents: {},
  },
]

export function readContext(contents: Readonly<Record<string, string>>) {
  const calls: string[] = []
  return {
    calls,
    context: {
      read: async (path: string) => {
        calls.push(path)
        return Object.prototype.hasOwnProperty.call(contents, path) ? contents[path]! : null
      },
    },
  }
}
