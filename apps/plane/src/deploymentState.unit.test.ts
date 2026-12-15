import { describe, expect, it } from 'vitest'
import { ackFailureTargetsWorker, workerDeploymentInEnvelope } from './deploymentState.js'

const envelope = {
  payload: {
    tenants: [
      {
        tenantId: 'team-a',
        workers: [
          {
            workerId: 'team-a:one',
            activeVersion: { versionId: 'v-one' },
            routes: [{ hostname: 'one.example.com' }],
          },
          { workerId: 'team-a:two', activeVersion: { versionId: 'v-two' }, routes: [] },
        ],
      },
    ],
  },
}

describe('deployment state publication projection', () => {
  it('reads the worker version and routes from the signed compute.desired payload', () => {
    expect(workerDeploymentInEnvelope(envelope, 'team-a:one')).toEqual({
      versionId: 'v-one',
      routeCount: 1,
    })
    expect(workerDeploymentInEnvelope(envelope, 'team-a:two')).toEqual({
      versionId: 'v-two',
      routeCount: 0,
    })
    expect(workerDeploymentInEnvelope(envelope, 'team-a:missing')).toBeNull()
    expect(workerDeploymentInEnvelope({}, 'team-a:one')).toBeNull()
  })

  it('finds a worker past the first thousand tenants of a large cell', () => {
    const tenants = Array.from({ length: 1500 }, (_, i) => ({
      tenantId: `team-${i}`,
      workers: [
        {
          workerId: `team-${i}:w`,
          activeVersion: { versionId: `v-${i}` },
          routes: [{ hostname: `w-${i}.example.com` }],
        },
      ],
    }))
    expect(workerDeploymentInEnvelope({ payload: { tenants } }, 'team-1499:w')).toEqual({
      versionId: 'v-1499',
      routeCount: 1,
    })
  })

  it('treats tenant-wide and explicitly named ack failures as targeting the worker', () => {
    expect(
      ackFailureTargetsWorker([{ tenant: 'team-a', code: 'config-load' }], 'team-a', 'team-a:one')
    ).toBe(true)
    expect(
      ackFailureTargetsWorker(
        [{ tenant: 'team-a', workerIds: ['team-a:one'], code: 'config-load' }],
        'team-a',
        'team-a:one'
      )
    ).toBe(true)
    expect(
      ackFailureTargetsWorker(
        [{ tenant: 'team-a', workerIds: ['team-a:two'], code: 'config-load' }],
        'team-a',
        'team-a:one'
      )
    ).toBe(false)
    expect(
      ackFailureTargetsWorker([{ tenant: 'team-b', code: 'config-load' }], 'team-a', 'team-a:one')
    ).toBe(false)
  })
})
