// Composition-level regression coverage: a backup bearer token equal to the
// git/build runner token must be refused even when the composition bypassed
// the startup validation (becoolme/openflare-control#1008).
import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { registerInternalBackupRoutes } from './backupRoutes.js'

const RUNNER = 'git-runner-token-0123456789abcdef0123'
const BUILDER = 'build-runner-token-0123456789abcdef0'
const BACKUP = 'backup-token-0123456789abcdef0123456'

function deps(overrides: Record<string, string | undefined>) {
  // The assert runs at registration, before any pool or cipher use.
  return { pool: null, secrets: null, ...overrides } as never
}

describe('backup token scope separation', () => {
  it('refuses a backup token equal to the git-runner token at composition', () => {
    expect(() =>
      registerInternalBackupRoutes(
        new Hono(),
        deps({ backupToken: RUNNER, gitRunnerToken: RUNNER, buildRunnerToken: BUILDER })
      )
    ).toThrow('PLANE_BACKUP_TOKEN must be distinct from PLANE_GIT_RUNNER_TOKEN')
  })

  it('refuses a backup token equal to the build-runner token at composition', () => {
    expect(() =>
      registerInternalBackupRoutes(
        new Hono(),
        deps({ backupToken: BUILDER, gitRunnerToken: RUNNER, buildRunnerToken: BUILDER })
      )
    ).toThrow('PLANE_BACKUP_TOKEN must be distinct from PLANE_BUILD_RUNNER_TOKEN')
  })

  it('accepts distinct tokens and absent runner tokens', () => {
    expect(() =>
      registerInternalBackupRoutes(
        new Hono(),
        deps({ backupToken: BACKUP, gitRunnerToken: RUNNER, buildRunnerToken: BUILDER })
      )
    ).not.toThrow()
    expect(() =>
      registerInternalBackupRoutes(new Hono(), deps({ backupToken: BACKUP }))
    ).not.toThrow()
    expect(() => registerInternalBackupRoutes(new Hono(), deps({}))).not.toThrow()
  })
})
