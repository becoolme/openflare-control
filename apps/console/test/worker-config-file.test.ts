import { describe, expect, it } from 'vitest'
import {
  EFFECTIVE_WORKER_CONFIG_FILE,
  effectiveWorkerConfig,
  effectiveWorkerConfigText,
} from '~/utils/workerConfigFile'

describe('effective worker config file', () => {
  it('projects immutable version configuration, including container resources', () => {
    const config = effectiveWorkerConfig('nginx-worker', {
      mainModule: 'main.js',
      compatibilityDate: '2026-01-01',
      compatibilityFlags: ['containers_pid_namespace'],
      jsonVars: { FEATURE_FLAGS: { containers: true } },
      varValues: { PUBLIC_ORIGIN: 'https://example.test' },
      quotas: { cpuMs: 50, memoryMb: 128, subrequests: 1000, outboundConnections: 16 },
      bindings: [{ name: 'SANDBOX', type: 'DO', resourceId: 'team-1:nginx-worker:Sandbox' }],
      containers: [
        {
          className: 'Sandbox',
          schedulingPolicy: 'default',
          imageName: 'nginx@sha256:abc',
          maxInstances: 1,
          instance: { vcpuMicros: 250000, memoryMib: 1024, diskMb: 4000 },
        },
      ],
      bundleSha256: 'not-configuration',
      status: 'ACTIVE',
    })

    expect(config).toMatchObject({
      name: 'nginx-worker',
      mainModule: 'main.js',
      compatibilityDate: '2026-01-01',
      compatibilityFlags: ['containers_pid_namespace'],
      jsonVars: { FEATURE_FLAGS: { containers: true } },
      containers: [
        {
          className: 'Sandbox',
          instance: { vcpuMicros: 250000, memoryMib: 1024, diskMb: 4000 },
        },
      ],
    })
    expect(config).not.toHaveProperty('bundleSha256')
    expect(config).not.toHaveProperty('status')
    expect(config).not.toHaveProperty('vars')
  })

  it('omits empty and absent optional sections and emits readable JSON', () => {
    const text = effectiveWorkerConfigText('worker', {
      mainModule: 'index.js',
      compatibilityDate: '2026-01-01',
      compatibilityFlags: [],
      bindings: [],
      containers: null,
      versionMetadata: null,
    })

    expect(EFFECTIVE_WORKER_CONFIG_FILE).toBe('openflare.config.json')
    expect(JSON.parse(text)).toEqual({
      name: 'worker',
      mainModule: 'index.js',
      compatibilityDate: '2026-01-01',
      compatibilityFlags: [],
    })
    expect(text.endsWith('\n')).toBe(true)
  })
})
