// Docker socket group discovery for the unprivileged runtime services.
//
// The updater, git-runner and build-runner run as non-root users and reach
// the host Docker API through the socket's group, which compose grants with
// `group_add: ['${OF_DOCKER_SOCKET_GID:-999}']`. The installer records the
// detected group id in the authoritative env file; installs that predate the
// non-root services only ever reach the new release through this updater, so
// it must record the same value before compose recreates anything. The
// compose default (999) is only a last resort for ad-hoc compose runs; the
// updater never relies on it because a host whose docker group differs would
// lose Docker access for every socket consumer, the updater included.

import { stat } from 'node:fs/promises'
import { readEnvValue } from './envFile.mjs'

export const DOCKER_SOCKET_GID_ENV = 'OF_DOCKER_SOCKET_GID'
export const DEFAULT_DOCKER_SOCKET_PATH = '/var/run/docker.sock'

const GID_PATTERN = /^(?:0|[1-9][0-9]{0,9})$/
const MAX_GID = 0xffffffff - 1

function validGid(value) {
  if (!GID_PATTERN.test(value)) return null
  const gid = Number(value)
  return Number.isSafeInteger(gid) && gid <= MAX_GID ? gid : null
}

/** Read the group id of the mounted Docker socket. On Linux the bind-mounted
 *  socket inside the updater container carries the host's numeric gid. A
 *  missing or non-socket path fails closed instead of guessing a default. */
export async function detectDockerSocketGid(
  socketPath = DEFAULT_DOCKER_SOCKET_PATH,
  { statImpl = stat } = {}
) {
  let info
  try {
    info = await statImpl(socketPath)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(
      `cannot determine the Docker socket group: ${socketPath} is not accessible (${reason}); mount the host Docker socket into the updater or set ${DOCKER_SOCKET_GID_ENV} in the env file`,
      { cause: error }
    )
  }
  if (typeof info?.isSocket !== 'function' || !info.isSocket()) {
    throw new Error(
      `cannot determine the Docker socket group: ${socketPath} is not a socket; set ${DOCKER_SOCKET_GID_ENV} in the env file`
    )
  }
  const gid = validGid(String(info.gid))
  if (gid === null) {
    throw new Error(
      `cannot determine the Docker socket group: ${socketPath} reports gid ${String(info.gid)}`
    )
  }
  return gid
}

/** Decide the Docker socket group for this upgrade. A valid recorded value is
 *  kept (operators may pin it deliberately); an absent or empty value is
 *  detected from the mounted socket and must be persisted by the caller. An
 *  unparsable recorded value fails closed, since compose would hand it to
 *  group_add verbatim. */
export async function resolveDockerSocketGid(
  envText,
  { socketPath = DEFAULT_DOCKER_SOCKET_PATH, statImpl = stat } = {}
) {
  const recorded = (readEnvValue(envText, DOCKER_SOCKET_GID_ENV) ?? '').trim()
  if (recorded) {
    const gid = validGid(recorded)
    if (gid === null) {
      throw new Error(
        `${DOCKER_SOCKET_GID_ENV}=${recorded} in the env file is not a numeric group id; set it to the group id of the host Docker socket`
      )
    }
    let socketGid = null
    try {
      socketGid = await detectDockerSocketGid(socketPath, { statImpl })
    } catch {
      // The recorded value is authoritative; detection is advisory here.
    }
    return { gid, persisted: true, socketGid }
  }
  const gid = await detectDockerSocketGid(socketPath, { statImpl })
  return { gid, persisted: false, socketGid: gid }
}
