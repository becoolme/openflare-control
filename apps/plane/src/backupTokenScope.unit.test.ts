import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { registerInternalBackupRoutes } from './internal/backupRoutes.js'

// #1008: the backup queue hands out plaintext offsite-destination credentials
// and full-plane artifacts, so its bearer must never coincide with a runner
// scope that executes untrusted tenant builds. Startup rejects the collapse;
// the composition guard reproduced here is the second fence for embedded or
// test compositions that build the router directly.
describe('backup token scope distinctness', () => {
  const deps = {
    pool: {} as never,
    secrets: {} as never,
    backupToken: 'shared-token-value-padding-32chars',
  }

  it('refuses composition when the backup token equals the git runner token', () => {
    expect(() =>
      registerInternalBackupRoutes(new Hono(), {
        ...deps,
        gitRunnerToken: deps.backupToken,
      })
    ).toThrow(/distinct from the git runner token/)
  })

  it('refuses composition when the backup token equals the build runner token', () => {
    expect(() =>
      registerInternalBackupRoutes(new Hono(), {
        ...deps,
        buildRunnerToken: deps.backupToken,
      })
    ).toThrow(/distinct from the build runner token/)
  })

  it('composes when all three scopes are distinct', () => {
    expect(() =>
      registerInternalBackupRoutes(new Hono(), {
        ...deps,
        gitRunnerToken: 'git-runner-token-padding-32chars-x',
        buildRunnerToken: 'build-runner-token-padding-32chars',
      })
    ).not.toThrow()
  })
})
