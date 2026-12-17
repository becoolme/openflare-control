import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DOCKER_SOCKET_GID_ENV,
  detectDockerSocketGid,
  resolveDockerSocketGid,
} from '../lib/dockerSocket.mjs'

function fakeStat({ gid = 4242, socket = true } = {}) {
  return async () => ({ gid, isSocket: () => socket })
}

test('detectDockerSocketGid reads the gid of a real unix socket', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-docker-sock-'))
  const socketPath = join(dir, 'docker.sock')
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, resolve)
  })
  try {
    const info = await stat(socketPath)
    assert.ok(info.isSocket())
    assert.equal(await detectDockerSocketGid(socketPath), info.gid)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('detectDockerSocketGid fails closed for a missing path or a non-socket', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-docker-sock-'))
  await assert.rejects(
    detectDockerSocketGid(join(dir, 'missing.sock')),
    /cannot determine the Docker socket group: .*missing\.sock is not accessible/
  )
  const file = join(dir, 'regular')
  await writeFile(file, '')
  await assert.rejects(detectDockerSocketGid(file), /is not a socket/)
  await assert.rejects(
    detectDockerSocketGid('/x', { statImpl: fakeStat({ gid: -1 }) }),
    /reports gid -1/
  )
})

test('resolveDockerSocketGid detects an absent or empty entry and keeps a recorded one', async () => {
  assert.deepEqual(await resolveDockerSocketGid('A=1\n', { statImpl: fakeStat({ gid: 991 }) }), {
    gid: 991,
    persisted: false,
    socketGid: 991,
  })
  assert.deepEqual(
    await resolveDockerSocketGid(`${DOCKER_SOCKET_GID_ENV}=\n`, { statImpl: fakeStat({ gid: 0 }) }),
    { gid: 0, persisted: false, socketGid: 0 }
  )
  assert.deepEqual(
    await resolveDockerSocketGid(`${DOCKER_SOCKET_GID_ENV}=998\n`, {
      statImpl: fakeStat({ gid: 4242 }),
    }),
    { gid: 998, persisted: true, socketGid: 4242 }
  )
  // A recorded value stays authoritative even when the socket is unavailable.
  assert.deepEqual(
    await resolveDockerSocketGid(`${DOCKER_SOCKET_GID_ENV}=998\n`, {
      statImpl: async () => {
        throw new Error('ENOENT')
      },
    }),
    { gid: 998, persisted: true, socketGid: null }
  )
})

test('resolveDockerSocketGid refuses malformed recorded values and missing sockets', async () => {
  for (const value of ['docker', '-1', '1e3', '0999', '99999999999']) {
    await assert.rejects(
      resolveDockerSocketGid(`${DOCKER_SOCKET_GID_ENV}=${value}\n`, { statImpl: fakeStat() }),
      /is not a numeric group id/,
      value
    )
  }
  await assert.rejects(
    resolveDockerSocketGid('A=1\n', {
      statImpl: async () => {
        throw new Error('ENOENT')
      },
    }),
    /cannot determine the Docker socket group/
  )
})
