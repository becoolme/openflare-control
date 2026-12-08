import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import * as control from '../src/index.js'
import {
  OF_CELL_CAPABILITY_KEYS,
  OF_CONTROL_ONLY_LIMITS,
  OF_NON_BOOLEAN_RUNTIME_CAPABILITIES,
  OF_PENDING_RUNTIME_CAPABILITIES,
  OF_RUNTIME_LIMIT_MIRRORS,
} from '../src/index.js'

interface RuntimeLimit {
  readonly name: string
  readonly value: number
  readonly unit: string
}

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))

const controlConstants = control as unknown as Record<string, unknown>

describe('runtime limits', () => {
  const limits = fixture('limits.json') as RuntimeLimit[]
  const byName = new Map(limits.map((limit) => [limit.name, limit]))

  it('keeps every mirrored control constant equal to the vendored runtime value', () => {
    for (const mirror of OF_RUNTIME_LIMIT_MIRRORS) {
      const entry = byName.get(mirror.runtime)
      expect(entry, `${mirror.runtime} is missing from fixtures/limits.json`).toBeDefined()
      if (!entry) continue
      const value = controlConstants[mirror.control]
      expect(typeof value, `${mirror.control} is not an exported number`).toBe('number')
      expect(value, `${mirror.control} does not match runtime ${mirror.runtime}`).toBe(entry.value)
      expect(entry.unit, `${mirror.runtime} unit changed`).toBe(mirror.unit)
    }
  })

  it('classifies every vendored runtime limit on the control side', () => {
    const mirrored = new Set(OF_RUNTIME_LIMIT_MIRRORS.map((mirror) => mirror.runtime))
    for (const limit of limits) {
      expect(
        mirrored.has(limit.name),
        `${limit.name} is vendored but has no OF_RUNTIME_LIMIT_MIRRORS entry`
      ).toBe(true)
    }
  })

  it('classifies every control OF_MAX_* constant', () => {
    const mirrored = new Set(OF_RUNTIME_LIMIT_MIRRORS.map((mirror) => mirror.control))
    const controlOnly = new Set(OF_CONTROL_ONLY_LIMITS.map((limit) => limit.control))
    for (const key of Object.keys(controlConstants).filter((name) => name.startsWith('OF_MAX_'))) {
      expect(
        mirrored.has(key) || controlOnly.has(key),
        `${key} must either mirror a runtime limit or be listed in OF_CONTROL_ONLY_LIMITS`
      ).toBe(true)
    }
    for (const limit of OF_CONTROL_ONLY_LIMITS) {
      expect(limit.reason.length, `${limit.control} needs a reason`).toBeGreaterThan(0)
      expect(typeof controlConstants[limit.control], `${limit.control} is not exported`).toBe(
        'number'
      )
    }
    for (const mirror of OF_RUNTIME_LIMIT_MIRRORS) {
      expect(typeof controlConstants[mirror.control], `${mirror.control} is not exported`).toBe(
        'number'
      )
    }
  })
})

describe('runtime capabilities', () => {
  const runtime = new Set(fixture('capabilities.json') as string[])
  const pending = new Map(OF_PENDING_RUNTIME_CAPABILITIES.map((entry) => [entry.name, entry]))
  const nonBoolean = new Set(OF_NON_BOOLEAN_RUNTIME_CAPABILITIES)

  it('requires every gated capability to be a runtime capability', () => {
    for (const key of OF_CELL_CAPABILITY_KEYS) {
      if (pending.has(key)) continue
      expect(
        runtime.has(key),
        `capability ${key} is gated here but absent from the runtime ACK`
      ).toBe(true)
    }
  })

  it('classifies every runtime capability', () => {
    const gated = new Set<string>(OF_CELL_CAPABILITY_KEYS)
    for (const name of runtime) {
      expect(
        gated.has(name) || nonBoolean.has(name),
        `runtime capability ${name} is neither gated here nor listed as non-boolean`
      ).toBe(true)
    }
  })

  it('fails when a pending runtime capability starts being reported', () => {
    for (const entry of OF_PENDING_RUNTIME_CAPABILITIES) {
      expect(entry.issue, `pending capability ${entry.name} needs an issue`).toMatch(
        /^becoolme\/openflare#\d+$/
      )
      expect(
        runtime.has(entry.name),
        `runtime now reports ${entry.name}; remove it from OF_PENDING_RUNTIME_CAPABILITIES`
      ).toBe(false)
      expect(
        (OF_CELL_CAPABILITY_KEYS as readonly string[]).includes(entry.name),
        `pending capability ${entry.name} is not a control key`
      ).toBe(true)
    }
  })

  it('keeps non-boolean runtime capabilities out of the boolean key list', () => {
    for (const name of OF_NON_BOOLEAN_RUNTIME_CAPABILITIES) {
      expect(runtime.has(name), `${name} is not a runtime capability`).toBe(true)
      expect(
        (OF_CELL_CAPABILITY_KEYS as readonly string[]).includes(name),
        `${name} is non-boolean and must not be in OF_CELL_CAPABILITY_KEYS`
      ).toBe(false)
    }
  })
})
