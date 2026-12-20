import { describe, expect, it } from 'vitest'
import { purgeQueuedWorkerLogs, purgeWorkerLogs } from './purge.js'

describe('purgeWorkerLogs', () => {
  it('attempts both stores and rethrows the first failure', async () => {
    const calls: string[] = []
    await expect(
      purgeWorkerLogs(
        {
          pool: {
            query: async () => {
              calls.push('plane_logs')
              throw new Error('postgres unavailable')
            },
          } as never,
          logstore: {
            deleteWorkerRows: async (cellId, workerId) => {
              calls.push(`logstore:${cellId}:${workerId}`)
              throw new Error('sqlite locked')
            },
          },
        },
        'cell-1',
        'dead:api'
      )
    ).rejects.toThrow('postgres unavailable')
    expect(calls).toEqual(['plane_logs', 'logstore:cell-1:dead:api'])
  })

  it('runs the logstore purge when no legacy table pool failure occurs', async () => {
    const calls: string[] = []
    await purgeWorkerLogs(
      {
        pool: {
          query: async (sql: string, params: unknown[]) => {
            calls.push(`${sql}:${params.join(',')}`)
            return {}
          },
        } as never,
        logstore: {
          deleteWorkerRows: async (cellId, workerId) => {
            calls.push(`logstore:${cellId}:${workerId}`)
            return 2
          },
        },
      },
      'cell-1',
      'dead:api'
    )
    expect(calls).toEqual([
      'delete from plane_logs where cell_id=$1 and worker_id=$2:cell-1,dead:api',
      'logstore:cell-1:dead:api',
    ])
  })

  it('keeps the queue row when either store fails and clears it after both succeed', async () => {
    const calls: string[] = []
    await expect(
      purgeQueuedWorkerLogs(
        {
          pool: {
            query: async (sql: string) => {
              calls.push(sql)
              return {}
            },
          } as never,
          logstore: {
            deleteWorkerRows: async () => {
              throw new Error('sqlite locked')
            },
          },
        },
        'cell-1',
        'dead:api'
      )
    ).rejects.toThrow('sqlite locked')
    expect(calls).toEqual(['delete from plane_logs where cell_id=$1 and worker_id=$2'])

    calls.length = 0
    await purgeQueuedWorkerLogs(
      {
        pool: {
          query: async (sql: string) => {
            calls.push(sql)
            return {}
          },
        } as never,
        logstore: {
          deleteWorkerRows: async () => 2,
        },
      },
      'cell-1',
      'dead:api'
    )
    expect(calls).toEqual([
      'delete from plane_logs where cell_id=$1 and worker_id=$2',
      'delete from plane_worker_log_deletions where cell_id=$1 and worker_id=$2',
    ])
  })
})
