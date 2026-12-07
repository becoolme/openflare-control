/**
 * H/pilot type contract: the generated Plane response types must remain
 * assignable to the narrower interfaces the Console consumes. This file is
 * typechecked by the Console typecheck gate; the runtime assertions only make
 * the contract visible in the normal test inventory.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Queue as PlaneQueue, Worker as PlaneWorker } from '~/types/generated/plane-openapi.v1'
import type { QueueInfo, WorkerInfo } from '~/composables/useConsoleApi'

const queueIsConsoleCompatible = (plane: PlaneQueue): QueueInfo => plane
const workerIsConsoleCompatible = (plane: PlaneWorker): WorkerInfo => plane

describe('generated Console/OpenAPI contract types', () => {
  it('keeps generated plane responses assignable to console consumer types', () => {
    expect(typeof queueIsConsoleCompatible).toBe('function')
    expect(typeof workerIsConsoleCompatible).toBe('function')
  })

  it('contains the reviewed queue response fields including nullable delay', () => {
    const generated = readFileSync(
      join(process.cwd(), 'app/types/generated/plane-openapi.v1.ts'),
      'utf8'
    )
    for (const field of [
      'delivery_delay_seconds: number | null',
      'http_pull: boolean',
      'http_max_retries: number',
      'http_dead_letter_queue: string | null',
    ]) {
      expect(generated).toContain(field)
    }
  })
})
