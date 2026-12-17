import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { RunnerError } from 'openflare-runner-core'
import { listContextFiles, resolveAppBuild, writeGeneratedBuildFiles } from '../lib/appBuild.mjs'

const NUXT = {
  'package.json': JSON.stringify({
    name: 'fixture',
    packageManager: 'pnpm@9.15.3',
    dependencies: { nuxt: '^3.14.0' },
  }),
  'nuxt.config.ts': 'export default {}\n',
  'pnpm-lock.yaml': 'lockfileVersion: 9\n',
}

/**
 * @param {Record<string, string>} files
 * @returns {Promise<{ rootDir: string, cleanup: () => Promise<void> }>}
 */
async function fixture(files) {
  const rootDir = await mkdtemp(join(tmpdir(), 'ofbr-app-build-'))
  for (const [path, content] of Object.entries(files)) {
    const target = join(rootDir, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content)
  }
  return {
    rootDir,
    cleanup: () => rm(rootDir, { recursive: true, force: true }),
  }
}

/** @param {unknown} error @param {string} code @returns {error is RunnerError} */
function isRunnerError(error, code) {
  return error instanceof RunnerError && error.code === code
}

test('the context file list skips dependency trees and keeps root manifests', async () => {
  const { rootDir, cleanup } = await fixture({
    ...NUXT,
    'src/pages/index.vue': '<template><div /></template>\n',
    'node_modules/nuxt/package.json': '{}\n',
    'dist/index.html': '<html></html>\n',
  })
  try {
    const files = await listContextFiles(rootDir)
    assert.ok(files.includes('package.json'))
    assert.ok(files.includes('nuxt.config.ts'))
    assert.ok(files.includes('src/pages/index.vue'))
    assert.equal(files.includes('node_modules/nuxt/package.json'), false)
    assert.equal(files.includes('dist/index.html'), false)
  } finally {
    await cleanup()
  }
})

test('auto resolves a repository Dockerfile before any framework detection', async () => {
  const { rootDir, cleanup } = await fixture({ ...NUXT, Dockerfile: 'FROM scratch\n' })
  try {
    const plan = await resolveAppBuild({
      repoDir: rootDir,
      strategyPreference: 'auto',
      dockerfilePath: 'Dockerfile',
    })
    assert.equal(plan.strategy, 'dockerfile')
    assert.equal(plan.strategyVersion, 'dockerfile-v1')
    assert.equal(plan.dockerfilePath, 'Dockerfile')
    assert.equal(plan.dockerfile, null)
    assert.equal(plan.detection, null)
    assert.equal(plan.effectiveDockerfile, 'FROM scratch\n')
  } finally {
    await cleanup()
  }
})

test('a pinned generated strategy renders a template even when a Dockerfile exists', async () => {
  const { rootDir, cleanup } = await fixture({ ...NUXT, Dockerfile: 'FROM scratch\n' })
  try {
    const plan = await resolveAppBuild({
      repoDir: rootDir,
      strategyPreference: 'generated',
      dockerfilePath: 'Dockerfile',
    })
    assert.equal(plan.strategy, 'generated')
    assert.equal(plan.strategyVersion, 'generated-v1')
    assert.equal(plan.templateId, 'nuxt@1')
    assert.equal(plan.detection?.framework, 'nuxt')
    assert.ok(plan.evidence.includes('package.json depends on nuxt@^3.14.0'))
    assert.match(plan.dockerfile ?? '', /FROM node:22-bookworm-slim@sha256:[0-9a-f]{64} AS deps/)
    assert.equal(plan.baseImages.length, 1)
    assert.equal(plan.baseImages[0].image, 'node:22-bookworm-slim')
    assert.match(plan.baseImages[0].digest, /^sha256:[0-9a-f]{64}$/)
    assert.equal(plan.effectiveDockerfile, plan.dockerfile)
  } finally {
    await cleanup()
  }
})

test('a pinned dockerfile fails with the package message and checked inputs', async () => {
  const { rootDir, cleanup } = await fixture(NUXT)
  try {
    await assert.rejects(
      () =>
        resolveAppBuild({
          repoDir: rootDir,
          strategyPreference: 'dockerfile',
          dockerfilePath: 'Dockerfile',
        }),
      (error) => {
        assert.ok(isRunnerError(error, 'DOCKERFILE_MISSING'))
        assert.match(error.message, /\.\/Dockerfile does not exist/)
        assert.match(error.message, /Checked: Dockerfile at \.\/Dockerfile/)
        assert.deepEqual(error.metadata?.checked, [
          'Dockerfile at ./Dockerfile',
          'app build strategy setting (pinned to dockerfile)',
        ])
        return true
      }
    )
  } finally {
    await cleanup()
  }
})

test('no-match auto detection fails with the package message before any build', async () => {
  const { rootDir, cleanup } = await fixture({ 'README.md': '# empty\n' })
  try {
    await assert.rejects(
      () =>
        resolveAppBuild({
          repoDir: rootDir,
          strategyPreference: 'auto',
          dockerfilePath: 'Dockerfile',
        }),
      (error) => {
        assert.ok(isRunnerError(error, 'NO_FRAMEWORK_DETECTED'))
        assert.match(
          error.message,
          /No Dockerfile exists at \.\/Dockerfile and no supported framework was detected/
        )
        assert.match(error.message, /Checked: Dockerfile at the configured path/)
        const checked = /** @type {string[]} */ (error.metadata?.checked)
        assert.ok(Array.isArray(checked) && checked.includes('go.mod'))
        return true
      }
    )
  } finally {
    await cleanup()
  }
})

test('generated files land in the private directory with the BuildKit ignore name', async () => {
  const { rootDir, cleanup } = await fixture(NUXT)
  try {
    const plan = await resolveAppBuild({
      repoDir: rootDir,
      strategyPreference: 'generated',
      dockerfilePath: 'Dockerfile',
    })
    const privateDir = await mkdtemp(join(tmpdir(), 'ofbr-private-'))
    try {
      const written = await writeGeneratedBuildFiles(privateDir, plan)
      assert.equal(written.dockerfilePath, join(privateDir, 'Dockerfile'))
      assert.equal(written.dockerignorePath, join(privateDir, 'Dockerfile.dockerignore'))
      assert.ok(plan.dockerfile !== null && written.dockerignorePath !== null)
      assert.equal(await readFile(written.dockerfilePath, 'utf8'), plan.dockerfile)
      assert.match(await readFile(written.dockerignorePath, 'utf8'), /node_modules/)
      assert.equal((await stat(written.dockerfilePath)).mode & 0o777, 0o600)
      // The untrusted context never receives the generated artifacts.
      await assert.rejects(() => stat(join(rootDir, 'Dockerfile')))
      await assert.rejects(() => stat(join(rootDir, '.dockerignore')))
    } finally {
      await rm(privateDir, { recursive: true, force: true })
    }
  } finally {
    await cleanup()
  }
})

test('generated builds keep a repository dockerignore instead of writing a default', async () => {
  const { rootDir, cleanup } = await fixture({ ...NUXT, '.dockerignore': 'node_modules\n' })
  try {
    const plan = await resolveAppBuild({
      repoDir: rootDir,
      strategyPreference: 'generated',
      dockerfilePath: 'Dockerfile',
    })
    assert.equal(plan.dockerignore, null)
    const privateDir = await mkdtemp(join(tmpdir(), 'ofbr-private-'))
    try {
      const written = await writeGeneratedBuildFiles(privateDir, plan)
      assert.equal(written.dockerignorePath, null)
    } finally {
      await rm(privateDir, { recursive: true, force: true })
    }
  } finally {
    await cleanup()
  }
})
