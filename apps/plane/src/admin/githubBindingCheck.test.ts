import { OfControlError } from 'openflare-control'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AdminDeps } from './context.js'
import { verifyGitHubBindingRepository } from './githubBindingCheck.js'

const input = {
  installationId: '4242',
  appId: '7',
  owner: 'acme',
  name: 'api',
  branch: 'main',
}

function deps(query: () => Promise<never>): AdminDeps {
  return { pool: { query } } as unknown as AdminDeps
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('verifyGitHubBindingRepository credential failures', () => {
  it('keeps the stable 503 but logs the failure class and attaches the cause', async () => {
    const cause = Object.assign(new Error('connection terminated unexpectedly'), {
      code: '57P01',
    })
    cause.name = 'DatabaseError'
    const lines: string[] = []
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
      lines.push(String(line))
    })

    const failure = await verifyGitHubBindingRepository(
      deps(async () => {
        throw cause
      }),
      input
    ).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(OfControlError)
    expect(failure).toMatchObject({
      status: 503,
      errorCode: 'OF_GITHUB_APP_CREDENTIALS_UNAVAILABLE',
    })
    expect((failure as Error).cause).toBe(cause)

    expect(lines).toHaveLength(1)
    const logged = JSON.parse(lines[0]!) as {
      message: string
      details: Record<string, unknown>
    }
    expect(logged.message).toBe('GitHub App credential resolution failed')
    expect(logged.details).toMatchObject({
      errorName: 'DatabaseError',
      errorCode: '57P01',
      installationId: '4242',
      appId: '7',
    })
    // Only the failure class is logged, never the underlying message.
    expect(lines[0]).not.toContain('connection terminated unexpectedly')
  })
})
