/**
 * Build-time app detection for the runner (image build pipeline §10).
 *
 * The runner is the authoritative caller of `openflare-app-build`: it lists the
 * extracted context, runs the same detector the plane uses for previews and
 * renders a generated Dockerfile when the app has none. Generated artifacts are
 * written to a runner-private directory, never into the untrusted context, so a
 * build cannot copy its own generated Dockerfile or default ignore file.
 */
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import {
  APP_BUILD_IGNORED_SEGMENTS,
  APP_BUILD_MAX_DEPTH,
  APP_BUILD_MAX_FILES,
  isAppBuildReadableFile,
  normalizeAppFiles,
  planAppBuild,
} from 'openflare-app-build'
import { RunnerError } from 'openflare-runner-core'
import { readEffectiveDockerfile } from './buildkit.mjs'

/** Directory under the private workspace root for generated build files. */
export const APP_BUILD_PRIVATE_DIR_NAME = 'app-build'

/** Same read bound as the detector (`MAX_READ_CHARS` in openflare-app-build). */
const MAX_READ_BYTES = 256 * 1024

/** @type {Set<string>} */
const IGNORED_DIRECTORIES = new Set(APP_BUILD_IGNORED_SEGMENTS)

/**
 * @typedef {import('openflare-app-build').AppBuildPlan & { effectiveDockerfile: string }} ResolvedAppBuildPlan
 */

/**
 * Relative file list for the detector. Root-level entries are collected before
 * descending so a large subtree can never hide `package.json` or a Dockerfile.
 * Ignored dependency, VCS and build-output directories are skipped entirely.
 *
 * @param {string} repoDir
 * @returns {Promise<string[]>}
 */
export async function listContextFiles(repoDir) {
  /** @type {string[]} */
  const files = []
  /** @type {{ visited: number }} */
  const state = { visited: 0 }

  /**
   * @param {string} directory
   * @param {string} prefix
   * @param {number} depth
   */
  const walk = async (directory, prefix, depth) => {
    if (
      depth > APP_BUILD_MAX_DEPTH ||
      files.length >= APP_BUILD_MAX_FILES ||
      state.visited > APP_BUILD_MAX_FILES * 2
    ) {
      return
    }
    /** @type {{ name: string, isDirectory(): boolean }[]} */
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      state.visited += 1
      if (state.visited > APP_BUILD_MAX_FILES * 2) return
      if (entry.isDirectory()) continue
      const relativePath = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name
      files.push(relativePath)
      if (files.length >= APP_BUILD_MAX_FILES) return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || IGNORED_DIRECTORIES.has(entry.name)) continue
      const relativePath = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name
      await walk(join(directory, entry.name), relativePath, depth + 1)
      if (files.length >= APP_BUILD_MAX_FILES) return
    }
  }

  await walk(repoDir, '', 1)
  return normalizeAppFiles(files)
}

/**
 * Bounded reader for the detector. Only the package's allowlisted root files
 * are read, and a file larger than the detector's read cap is treated as
 * absent instead of streaming an unbounded context file into memory.
 *
 * @param {string} repoDir
 * @returns {(path: string) => Promise<string | null>}
 */
export function createContextReader(repoDir) {
  const root = resolve(repoDir)
  return async (path) => {
    if (!isAppBuildReadableFile(path)) return null
    const target = resolve(root, path)
    if (target !== join(root, path)) return null
    try {
      const info = await stat(target)
      if (!info.isFile() || info.size > MAX_READ_BYTES) return null
      return await readFile(target, 'utf8')
    } catch {
      return null
    }
  }
}

/**
 * Map an app-build plan failure to a typed runner failure. The package message
 * and the exact inputs it checked travel to the plane so an operator sees why
 * the build could not start.
 *
 * @param {import('openflare-app-build').AppBuildError} error
 * @returns {RunnerError}
 */
function planFailure(error) {
  const checked = [...error.checked]
  const summary = `Checked: ${checked.join('; ')}.`
  return new RunnerError(error.code, `${error.message} ${summary}`, {
    step: 'prepare',
    metadata: { checked },
  })
}

/**
 * Resolve the one build strategy for the extracted context. `auto` uses a
 * repository Dockerfile when present; a pinned strategy never falls back.
 *
 * @param {{
 *   repoDir: string,
 *   strategyPreference: 'auto' | 'dockerfile' | 'generated',
 *   dockerfilePath: string,
 *   overrides?: import('openflare-app-build').AppBuildOverrides | null,
 *   buildArgs?: Record<string, string> | null,
 * }} input
 * @returns {Promise<ResolvedAppBuildPlan>}
 */
export async function resolveAppBuild(input) {
  const files = await listContextFiles(input.repoDir)
  const result = await planAppBuild(
    { files, read: createContextReader(input.repoDir) },
    {
      strategy: input.strategyPreference,
      dockerfilePath: input.dockerfilePath,
      overrides: input.overrides ?? null,
      buildArgs: input.buildArgs ?? {},
    }
  )
  if (!result.ok) throw planFailure(result.error)

  const plan = result.plan
  if (plan.strategy === 'generated') {
    if (plan.dockerfile === null) {
      throw new RunnerError(
        'BUILD_STRATEGY_INVALID',
        'generated build has no rendered Dockerfile',
        {
          step: 'prepare',
        }
      )
    }
    return { ...plan, effectiveDockerfile: plan.dockerfile }
  }
  return {
    ...plan,
    effectiveDockerfile: await readEffectiveDockerfile(input.repoDir, plan.dockerfilePath),
  }
}

/**
 * Write a generated Dockerfile and its default ignore file into a private
 * work directory. BuildKit reads `<filename>.dockerignore` next to the
 * Dockerfile local, which is the generated equivalent of the repository's
 * `.dockerignore` and never lands in the build context.
 *
 * @param {string} directory absolute private directory
 * @param {ResolvedAppBuildPlan} plan
 * @returns {Promise<{ dockerfilePath: string, dockerignorePath: string | null }>}
 */
export async function writeGeneratedBuildFiles(directory, plan) {
  if (!isAbsolute(directory) || directory.includes('\0') || directory.includes(',')) {
    throw new RunnerError(
      'BUILD_INPUT_INVALID',
      'app-build directory is not a safe absolute path',
      {
        step: 'prepare',
      }
    )
  }
  const parts = plan.dockerfilePath.split('/')
  if (
    parts.length === 0 ||
    parts.some((part) => part === '' || part === '.' || part === '..' || part.includes('\\'))
  ) {
    throw new RunnerError('BUILD_INPUT_INVALID', 'generated Dockerfile path is invalid', {
      step: 'prepare',
    })
  }
  if (plan.strategy !== 'generated' || plan.dockerfile === null) {
    throw new RunnerError('BUILD_STRATEGY_INVALID', 'only a generated build can be materialized', {
      step: 'prepare',
    })
  }

  await rm(directory, { recursive: true, force: true })
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const dockerfilePath = join(directory, ...parts)
  await mkdir(dirname(dockerfilePath), { recursive: true, mode: 0o700 })
  await writeFile(dockerfilePath, plan.dockerfile, { mode: 0o600 })

  /** @type {string | null} */
  let dockerignorePath = null
  if (plan.dockerignore !== null) {
    dockerignorePath = `${dockerfilePath}.dockerignore`
    await writeFile(dockerignorePath, plan.dockerignore, { mode: 0o600 })
  }
  return { dockerfilePath, dockerignorePath }
}
