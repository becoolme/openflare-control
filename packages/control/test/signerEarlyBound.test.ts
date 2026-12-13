import { createHash, generateKeyPairSync } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

const counter = vi.hoisted(() => vi.fn())
vi.mock('../src/canonicalSnapshot.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/canonicalSnapshot.js')>()
  return {
    ...mod,
    canonicalControlPlaneSnapshotV2: (value: unknown) => {
      counter()
      return mod.canonicalControlPlaneSnapshotV2(value)
    },
  }
})

import { signSnapshotProtocolEnvelope, SNAPSHOT_MAX_BYTES } from '../src/index.js'
import type { SnapshotSigningContext } from '../src/index.js'

function signing(): SnapshotSigningContext {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  return {
    privateKey,
    publicKey: spki,
    keyId: createHash('sha256').update(spki).digest('hex').slice(0, 24),
  }
}

describe('snapshot signer early size bound (#876)', () => {
  it('rejects an oversized payload after the payload canonicalization alone', () => {
    // The envelope embeds the payload verbatim, so once the canonical
    // payload is beyond the bound the rejection is certain — paying for the
    // parse plus the unsigned and full envelope canonicalizations is pure
    // amplification, and signing retries multiply it further.
    const payload = {
      schemaVersion: 1,
      cellId: 'c1',
      revision: 7,
      tenants: [],
      blob: 'x'.repeat(SNAPSHOT_MAX_BYTES),
    }
    counter.mockClear()
    expect(() =>
      signSnapshotProtocolEnvelope({
        kind: 'compute.desired',
        scope: 'cell:c1',
        revision: 7,
        payload,
        signing: signing(),
      })
    ).toThrow('Snapshot envelope exceeds the protocol size bound')
    expect(counter).toHaveBeenCalledTimes(1)
  })

  it('still rejects envelopes that only cross the bound through envelope metadata', () => {
    // A payload inside the bound can still overflow once the envelope
    // metadata wraps it; the final check remains the authority for that.
    const blob = 'x'.repeat(SNAPSHOT_MAX_BYTES - 200)
    counter.mockClear()
    expect(() =>
      signSnapshotProtocolEnvelope({
        kind: 'compute.desired',
        scope: 'cell:c1',
        revision: 7,
        payload: { schemaVersion: 1, cellId: 'c1', revision: 7, tenants: [], blob },
        signing: signing(),
      })
    ).toThrow('Snapshot envelope exceeds the protocol size bound')
    expect(counter.mock.calls.length).toBeGreaterThan(1)
  })
})
