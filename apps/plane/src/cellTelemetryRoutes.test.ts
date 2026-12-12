import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it, vi } from 'vitest'
import { registerCellTelemetryRoutes } from './internal/cellTelemetryRoutes.js'
import type { AppDeps } from './routes.js'
import { testMetricsStore } from './metrics/testing.js'

const CELL = 'cell-a'

function baseReport() {
  return {
    schemaVersion: 1 as const,
    cellId: CELL,
    sampledAtMs: 1_000,
    windowMs: 30_000,
    pods: [],
    host: {
      node: 'node-a',
      sampledAtMs: 1_000,
      disks: [{ mount: '/', totalBytes: 1_000, freeBytes: 100 }],
    },
    containers: [
      {
        containerId: 'ctr-a',
        teamId: 'tenant-a',
        instance: 'i-0',
        sampledAtMs: 1_000,
      },
    ],
  }
}

function harness() {
  const app = new Hono()
  const connect = vi.fn()
  const metrics = testMetricsStore()
  const deps = { pool: { connect }, metrics } as unknown as AppDeps
  registerCellTelemetryRoutes(
    app,
    deps,
    async () => CELL,
    (c, error) => {
      const status = error instanceof OfControlError ? error.status : 500
      return c.json(
        {
          data: null,
          error: { message: error instanceof Error ? error.message : 'internal error' },
        },
        status as 400
      )
    }
  )
  return { app, connect, metrics }
}

async function post(report: ReturnType<typeof baseReport>) {
  const h = harness()
  const res = await h.app.request(`/api/internal/clusters/${CELL}/of/metrics`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(report),
  })
  return { status: res.status, body: await res.json(), ...h }
}

describe('cell telemetry metrics report validation', () => {
  it.each([
    [
      'host.node',
      (raw: ReturnType<typeof baseReport>) => {
        raw.host.node = 'bad\u0000node'
      },
    ],
    [
      'host.disks.0.mount',
      (raw: ReturnType<typeof baseReport>) => {
        raw.host.disks[0]!.mount = '/bad\u0000mount'
      },
    ],
    [
      'containers.0.containerId',
      (raw: ReturnType<typeof baseReport>) => {
        raw.containers[0]!.containerId = 'ctr\u0000a'
      },
    ],
    [
      'containers.0.teamId',
      (raw: ReturnType<typeof baseReport>) => {
        raw.containers[0]!.teamId = 'tenant\u0000a'
      },
    ],
    [
      'containers.0.instance',
      (raw: ReturnType<typeof baseReport>) => {
        raw.containers[0]!.instance = 'i\u00000'
      },
    ],
  ])('refuses a report with NUL in %s before storage', async (path, mutate) => {
    const raw = baseReport()
    mutate(raw)
    const res = await post(raw)
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ error: { message: `Invalid cell report: ${path}` } })
    expect(res.connect).not.toHaveBeenCalled()
    expect(res.metrics.latestTs('host', { cell: CELL })).toBeNull()
    expect(res.metrics.latestTs('container', { cell: CELL })).toBeNull()
  })

  it.each(['containerId', 'teamId', 'instance'] as const)(
    'refuses an overlong container %s before storage',
    async (field) => {
      const raw = baseReport()
      raw.containers[0]![field] = 'x'.repeat(257)
      const res = await post(raw)
      expect(res.status).toBe(400)
      expect(res.body).toMatchObject({
        error: { message: `Invalid cell report: containers.0.${field}` },
      })
      expect(res.connect).not.toHaveBeenCalled()
      expect(res.metrics.latestTs('container', { cell: CELL })).toBeNull()
    }
  )
})
