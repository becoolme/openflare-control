// Builds a fresh-install reference of the candidate beside an upgraded
// upgrade-e2e deployment and diffs the two (#2283). See state-diff.mjs for
// the compared surfaces.
//
// The reference is what the harness would have produced had it installed
// the candidate directly: the candidate fixture's env rendered by the same
// materializer, the candidate's reconcile hook rendering generated config,
// and the candidate's storage-init normalizing config-root and volume
// ownership in its own compose project. No reference service other than the
// one-shot storage-init ever starts, so the reference cannot collide with
// the upgraded stack's ports or network.

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertStateConverged, diffInstallSnapshots, formatFindings } from './state-diff.mjs'

const COMPOSE_FILE = 'docker-compose.all-in-one.yml'
const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url))

export function freshReferenceLayout(root) {
  const freshRoot = join(root, 'fresh')
  const configRoot = join(freshRoot, 'config')
  return { root: freshRoot, configRoot, envFile: join(configRoot, '.env') }
}

export function composeArgs({ project, directory, envFile }) {
  return [
    'compose',
    '--project-name',
    project,
    '--project-directory',
    directory,
    '--env-file',
    envFile,
    '-f',
    join(directory, COMPOSE_FILE),
  ]
}

/** Named volumes of a compose project as { name, composeName }.
 * @param {(command: string, args: string[]) => string} run
 * @param {string} project
 */
export function listProjectVolumes(run, project) {
  const names = run('docker', [
    'volume',
    'ls',
    '-q',
    '--filter',
    `label=com.docker.compose.project=${project}`,
  ])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  return names
    .map((name) => ({
      name,
      composeName: run('docker', [
        'volume',
        'inspect',
        '--format',
        '{{index .Labels "com.docker.compose.volume"}}',
        name,
      ]).trim(),
    }))
    .filter((volume) => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(volume.composeName))
    .sort((a, b) => a.composeName.localeCompare(b.composeName))
}

/** `docker run` arguments for the in-container snapshot: both config roots
 *  and every volume mounted read-only, no network, this checkout's
 *  scripts/upgrade directory as the program. */
export function snapshotRunArgs({
  image,
  scriptsDir = SCRIPTS_DIR,
  upgradedConfigRoot,
  freshConfigRoot,
  upgradedVolumes,
  freshVolumes,
}) {
  const args = [
    'run',
    '--rm',
    '--network',
    'none',
    '--user',
    '0:0',
    '--entrypoint',
    'node',
    '-v',
    `${scriptsDir}:/harness:ro`,
    '-v',
    `${upgradedConfigRoot}:/snapshot/upgraded/config:ro`,
    '-v',
    `${freshConfigRoot}:/snapshot/fresh/config:ro`,
  ]
  for (const [side, volumes] of [
    ['upgraded', upgradedVolumes],
    ['fresh', freshVolumes],
  ]) {
    for (const volume of volumes) {
      args.push('-v', `${volume.name}:/snapshot/${side}/volumes/${volume.composeName}:ro`)
    }
  }
  args.push(image, '/harness/state-diff.mjs', 'snapshot', '/snapshot/upgraded', '/snapshot/fresh')
  return args
}

export function readEnvSources(candidateDir) {
  const path = join(candidateDir, 'scripts', 'upgrade', 'env-sources.json')
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
}

/**
 * Render the fresh reference, snapshot both installs and assert parity.
 * Dependencies are injected so the orchestration is unit-testable:
 *   run(cmd, args, options) -> stdout (throws on failure)
 *   materializeEnv({ configRoot, envFile }) renders the candidate env
 *   upgraded: { project, composeArgs, configRoot }
 * `profiles` are passed to both `docker compose config` calls so the
 * compared models include the optional services the deployment runs.
 * @param {{
 *   run: (command: string, args: string[], options?: object) => string,
 *   log?: (message: string) => void,
 *   materializeEnv: (paths: { configRoot: string, envFile: string }) => unknown,
 *   root: string,
 *   candidateDir: string,
 *   candidateVersion: string,
 *   upgraded: { project: string, composeArgs: string[], configRoot: string },
 *   referenceProject?: string,
 *   profiles?: string[],
 * }} options
 */
export function checkFreshInstallParity({
  run,
  log = () => {},
  materializeEnv,
  root,
  candidateDir,
  candidateVersion,
  upgraded,
  referenceProject = `${upgraded.project}-fresh`,
  profiles = [],
}) {
  const fresh = freshReferenceLayout(root)
  mkdirSync(fresh.root, { recursive: true, mode: 0o700 })
  materializeEnv({ configRoot: fresh.configRoot, envFile: fresh.envFile })
  log(`rendering the fresh ${candidateVersion} reference config`)
  run(
    'node',
    [
      join(candidateDir, 'scripts', 'all-in-one-reconcile.mjs'),
      '--env-file',
      fresh.envFile,
      '--config-root',
      fresh.configRoot,
      '--target-version',
      candidateVersion,
    ],
    {
      timeout: 180_000,
      env: {
        ...process.env,
        OPENFLARE_ENV_FILE: fresh.envFile,
        OPENFLARE_CONFIG_ROOT: fresh.configRoot,
        OPENFLARE_TARGET_VERSION: candidateVersion,
      },
    }
  )
  const freshCompose = composeArgs({
    project: referenceProject,
    directory: candidateDir,
    envFile: fresh.envFile,
  })
  try {
    log('normalizing fresh reference storage with the candidate storage-init')
    run(
      'docker',
      [
        ...freshCompose,
        'run',
        '--rm',
        '--no-deps',
        '-e',
        'OPENFLARE_STORAGE_INIT_JOURNALD=',
        'storage-init',
      ],
      { timeout: 300_000 }
    )
    const profileArgs = profiles.flatMap((profile) => ['--profile', profile])
    const modelOf = (args) =>
      JSON.parse(run('docker', [...args, ...profileArgs, 'config', '--format', 'json']))
    const upgradedModel = modelOf(upgraded.composeArgs)
    const freshModel = modelOf(freshCompose)
    const image = freshModel.services?.['storage-init']?.image
    if (!image) throw new Error('candidate compose model has no storage-init image')
    const snapshots = JSON.parse(
      run(
        'docker',
        snapshotRunArgs({
          image,
          upgradedConfigRoot: upgraded.configRoot,
          freshConfigRoot: fresh.configRoot,
          upgradedVolumes: listProjectVolumes(run, upgraded.project),
          freshVolumes: listProjectVolumes(run, referenceProject),
        }),
        { timeout: 300_000 }
      )
    )
    const findings = diffInstallSnapshots({
      upgraded: snapshots.upgraded,
      fresh: snapshots.fresh,
      sources: readEnvSources(candidateDir),
      upgradedModel,
      freshModel,
    })
    const info = findings.filter((finding) => finding.severity === 'info')
    if (info.length > 0) {
      log(`${info.length} legitimate difference(s) from a fresh install:\n${formatFindings(info)}`)
    }
    return { findings, ...assertStateConverged(findings) }
  } finally {
    run('docker', [...freshCompose, 'down', '-v', '--remove-orphans'], { timeout: 120_000 })
  }
}
