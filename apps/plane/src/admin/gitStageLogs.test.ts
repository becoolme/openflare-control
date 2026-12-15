import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import type { AdminDeps } from './context.js'
import { registerGitStageLogs } from './gitStageLogs.js'

const JOB = 'd' + 'a'.repeat(25)

interface FakeClient {
  query(sql: string): Promise<{ rows: unknown[]; rowCount: number }>
  release(error?: Error): void
}

/**
 * The stage-log PUT runs one transaction. These tests drive its error path
 * with a fake client so a dropped connection can be reproduced exactly.
 */
function appWith(client: FakeClient): {
  app: Hono
  releases: (Error | undefined)[]
  thrown: unknown[]
} {
  const releases: (Error | undefined)[] = []
  const thrown: unknown[] = []
  const fake: FakeClient = {
    query: client.query,
    release(error?: Error) {
      releases.push(error)
    },
  }
  const deps = {
    pool: { connect: async () => fake },
  } as unknown as AdminDeps
  const app = new Hono()
  registerGitStageLogs(app, deps)
  app.onError((error, c) => {
    thrown.push(error)
    return c.json({ error: 'failed' }, 500)
  })
  return { app, releases, thrown }
}

async function request(app: Hono): Promise<Response> {
  return await app.request(`/api/internal/git-deploy/jobs/${JOB}/logs/build`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      runnerId: 'runner-1',
      attempt: 1,
      stdout: 'out',
      stderr: '',
      truncated: false,
    }),
  })
}

describe('git stage log rollback', () => {
  it('keeps the original error and discards the client when the rollback also fails', async () => {
    const original = new Error('connection terminated while inserting stage log')
    const rollback = new Error('connection terminated while rolling back')
    const { app, releases, thrown } = appWith({
      async query(sql: string) {
        if (sql === 'begin' || sql === 'commit') return { rows: [], rowCount: 0 }
        if (sql.startsWith('select *') && sql.includes('plane_git_deployments')) {
          return {
            rows: [
              {
                deployment_id: JOB,
                status: 'BUILDING',
                runner_id: 'runner-1',
                attempt_count: 1,
                lease_expired: false,
                cancel_requested_at: null,
                supersede_requested_at: null,
                cell_id: 'cell',
                team_id: 'team',
                worker_id: 'team:worker',
              },
            ],
            rowCount: 1,
          }
        }
        if (sql.startsWith('insert into plane_git_stage_logs')) throw original
        if (sql === 'rollback') throw rollback
        throw new Error(`unexpected query: ${sql}`)
      },
      release() {},
    })
    const response = await request(app)
    expect(response.status).toBe(500)
    // The meaningful error is not replaced by the rollback failure.
    expect(thrown).toEqual([original])
    // The pool is told to destroy the connection instead of reusing it.
    expect(releases).toEqual([rollback])
  })

  it('returns a healthy client to the pool after a normal rollback', async () => {
    const { app, releases, thrown } = appWith({
      async query(sql: string) {
        if (sql === 'begin' || sql === 'commit') return { rows: [], rowCount: 0 }
        if (sql.startsWith('select *') && sql.includes('plane_git_deployments')) {
          return {
            rows: [
              {
                deployment_id: JOB,
                status: 'BUILDING',
                runner_id: 'runner-1',
                attempt_count: 2,
                lease_expired: false,
                cancel_requested_at: null,
                supersede_requested_at: null,
                cell_id: 'cell',
                team_id: 'team',
                worker_id: 'team:worker',
              },
            ],
            rowCount: 1,
          }
        }
        if (sql === 'rollback') return { rows: [], rowCount: 0 }
        throw new Error(`unexpected query: ${sql}`)
      },
      release() {},
    })
    const response = await request(app)
    expect(response.status).toBe(500)
    expect((thrown[0] as { errorCode?: string }).errorCode).toBeUndefined()
    expect((thrown[0] as Error).message).toBe('Stale runner attempt')
    expect(releases).toEqual([undefined])
  })
})
