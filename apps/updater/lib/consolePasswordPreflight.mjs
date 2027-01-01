import { randomUUID } from 'node:crypto'
import { readEnvValue } from './envFile.mjs'
import { assertPullableImageReference, imageReferenceRepository } from './imageDigests.mjs'

export const CONSOLE_PASSWORD_PROBE_TIMEOUT_MS = 30_000

const BOOT_VALIDATOR_PATH = '/app/dist/auth/consolePasswordBoot.js'
const LEGACY_VALIDATOR_PATH = '/app/dist/auth/password.js'

/* The probe deliberately receives the password only on stdin. It imports the
 * target image's own compiled boot validator when that stable contract is
 * present; for v0.18.x images that predate the contract it falls back to the
 * validator those images do export, plus the same 16-character boot minimum.
 * The answer is only a status and a fixed rejection reason, never the input. */
export const CONSOLE_PASSWORD_PROBE_SCRIPT = String.raw`
import { existsSync } from 'node:fs'

const report = (value) => {
  process.stdout.write(JSON.stringify(value) + '\n')
}

const chunks = []
let inputBytes = 0
for await (const chunk of process.stdin) {
  inputBytes += chunk.length
  if (inputBytes <= 16384) chunks.push(chunk)
}

const bootPath = '${BOOT_VALIDATOR_PATH}'
const legacyPath = '${LEGACY_VALIDATOR_PATH}'
let check = null
try {
  if (existsSync(bootPath)) {
    const module = await import('file://' + bootPath)
    if (typeof module.consolePasswordBootProblem !== 'function') {
      throw new Error('consolePasswordBootProblem export is missing')
    }
    check = module.consolePasswordBootProblem
  } else if (existsSync(legacyPath)) {
    const module = await import('file://' + legacyPath)
    if (typeof module.consolePasswordProblem !== 'function') {
      throw new Error('consolePasswordProblem export is missing')
    }
    check = (password) => {
      if (password.length < 16) return 'must be at least 16 characters'
      const problem = module.consolePasswordProblem(password)
      return problem ? 'is too weak: ' + problem : null
    }
  }
} catch {
  check = null
}

if (!check) {
  report({ status: 'unavailable' })
} else if (inputBytes > 16384) {
  report({ status: 'problem', problem: 'is too weak: Password is too long' })
} else {
  const problem = check(Buffer.concat(chunks).toString('utf8'))
  report(problem ? { status: 'problem', problem } : { status: 'ok' })
}
`

/** The digest in signed release evidence proves the target plane content. The
 * repository is taken from the current compose model so mirrored deployments
 * pull the same digest from the registry they already use. */
export function targetPlaneValidationReference(composeModel, releaseDigestEvidence) {
  const image = composeModel?.services?.plane?.image
  if (!image) throw new Error('the current compose model does not define the plane image')
  const repository = imageReferenceRepository(image)
  const digest = releaseDigestEvidence?.entries?.get('openflare-plane')
  if (!digest) {
    throw new Error('the signed release image evidence does not include openflare-plane')
  }
  const reference = `${repository}@${digest}`
  assertPullableImageReference(reference)
  return reference
}

export function parseConsolePasswordProbeOutput(stdout) {
  const lines = stdout
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
  if (lines.length !== 1) {
    throw new Error('the target plane console-password probe returned malformed output')
  }
  let parsed
  try {
    parsed = JSON.parse(lines[0])
  } catch {
    throw new Error('the target plane console-password probe returned malformed output')
  }
  if (parsed?.status === 'ok') return { status: 'ok' }
  if (parsed?.status === 'problem' && typeof parsed.problem === 'string' && parsed.problem) {
    return { status: 'problem', problem: parsed.problem }
  }
  if (parsed?.status === 'unavailable') return { status: 'unavailable' }
  throw new Error('the target plane console-password probe returned malformed output')
}

/** Evaluate the configured console password against the target plane image
 * before an upgrade mutates the deployment. The probe container has no
 * network, no capabilities, a read-only root and no mounted host state. */
export async function preflightConsolePasswordAgainstTarget({
  envText,
  composeModel,
  releaseDigestEvidence,
  execTextImpl,
  composeEnv,
  pullTimeoutMs,
  timeoutMs = CONSOLE_PASSWORD_PROBE_TIMEOUT_MS,
  log = null,
}) {
  const envPassword = readEnvValue(envText, 'CONSOLE_AUTH_PASSWORD')
  if (!envPassword) return { status: 'skipped' }
  // The all-in-one plane reads this secret through CONSOLE_AUTH_PASSWORD_FILE
  // and envSecret trims file content, so boot validation applies to the
  // trimmed value. A quoted dotenv assignment can carry leading/trailing
  // whitespace into the secret; validating the untrimmed form would check a
  // different password than the one the plane actually boots with.
  const password = envPassword.trim()
  const adminToken = readEnvValue(envText, 'PLANE_ADMIN_TOKEN')
  if (adminToken && password === adminToken) {
    return { status: 'problem', problem: 'must be distinct from PLANE_ADMIN_TOKEN' }
  }

  const image = targetPlaneValidationReference(composeModel, releaseDigestEvidence)
  await log?.(
    'preflight: validating CONSOLE_AUTH_PASSWORD with the target plane boot validator (pulling only the signed target plane digest; the value is never logged)'
  )
  await execTextImpl('docker', ['pull', image], {
    env: composeEnv,
    timeoutMs: pullTimeoutMs,
  })
  const probeName = `openflare-console-password-probe-${randomUUID()}`
  let probe
  try {
    probe = await execTextImpl(
      'docker',
      [
        'run',
        '--rm',
        '--name',
        probeName,
        '-i',
        '--network',
        'none',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--entrypoint',
        'node',
        image,
        '--input-type=module',
        '-e',
        CONSOLE_PASSWORD_PROBE_SCRIPT,
      ],
      { env: composeEnv, input: password, timeoutMs }
    )
  } catch (error) {
    // execText timeouts kill the docker CLI process group, but the daemon-owned
    // probe container can otherwise keep running when target-side validation
    // wedges. `--rm` usually makes this a no-op race; force-remove the rest.
    await execTextImpl('docker', ['rm', '-f', probeName], {
      env: composeEnv,
      timeoutMs: 10_000,
    }).catch(() => {})
    throw error
  }
  const result = parseConsolePasswordProbeOutput(probe.stdout)
  // The validator contract returns a fixed reason, but this output crosses a
  // process boundary into durable job state. Scrub the exact input even if a
  // future or malformed target-side validator ever echoes it.
  if (result.status === 'problem') {
    // split('') would explode the message into characters, and an empty
    // password cannot echo inside the reason anyway.
    const problem = password ? result.problem.split(password).join('[redacted]') : result.problem
    return { ...result, problem }
  }
  return result
}

export function consolePasswordPreflightFailure({ target, envFile, problem }) {
  return [
    `preflight: CONSOLE_AUTH_PASSWORD is not accepted by the target plane ${target}`,
    `- target plane boot check: ${problem}`,
    `Change CONSOLE_AUTH_PASSWORD in ${envFile} to a unique random password at least 16 characters long and different from PLANE_ADMIN_TOKEN (for example with openssl rand -hex 16), then retry the upgrade. The upgrade will recreate plane and console with the new value; if it must take effect before then, recreate those services after editing. Secret values are intentionally not printed.`,
  ].join('\n')
}
