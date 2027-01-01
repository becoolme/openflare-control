import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { uploadPlaneBundle } from './admin/bundles.js'

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

class RecordingBundles implements BundleStore {
  readonly calls: string[] = []
  present = false
  failFirstPut = false
  loseBytesAfterFirstPut = false
  private puts = 0

  constructor(private readonly events?: string[]) {}

  private record(call: string): void {
    this.calls.push(call)
    this.events?.push(call)
  }

  async put(key: string, body: Uint8Array) {
    this.puts += 1
    this.record(`put${this.puts}`)
    if (this.failFirstPut && this.puts === 1) throw new Error('object store unavailable')
    this.present = !(this.loseBytesAfterFirstPut && this.puts === 1)
    return { key, sha256: sha256(body) }
  }
  async get() {
    return null
  }
  async has() {
    this.record('has')
    return this.present
  }
  async delete() {
    this.record('delete')
    this.present = false
  }
}

function deps(
  bundleStore: RecordingBundles,
  events: string[],
  options: { failRegister?: boolean } = {}
) {
  let connections = 0
  return {
    pool: {
      connect: async () => {
        const id = ++connections
        events.push(`connect${id}`)
        return {
          query: async (text: string) => {
            events.push(
              text.includes('pg_advisory_xact_lock') ? 'db:lock' : `db:${text.split(/\s+/)[0]}`
            )
            if (text.includes('as referenced')) {
              return { rows: [{ referenced: false }], rowCount: 1 }
            }
            return { rows: [], rowCount: 0 }
          },
          release: () => events.push(`release${id}`),
        }
      },
    },
    store: {
      registerBundleObject: async () => {
        events.push('register')
        if (options.failRegister) throw new Error('registry unavailable')
      },
    },
    bundleStore,
  } as unknown as Parameters<typeof uploadPlaneBundle>[0]
}

describe('uploadPlaneBundle durability', () => {
  it('does not register the digest when the byte write fails', async () => {
    const bytes = new TextEncoder().encode('bundle bytes')
    const digest = sha256(bytes)
    const bundles = new RecordingBundles()
    bundles.failFirstPut = true
    const events: string[] = []

    await expect(uploadPlaneBundle(deps(bundles, events), digest, bytes)).rejects.toThrow(
      'object store unavailable'
    )
    expect(events).not.toContain('register')
  })

  it('removes unreferenced bytes when registration fails after they were stored', async () => {
    const bytes = new TextEncoder().encode('bundle bytes')
    const digest = sha256(bytes)
    const events: string[] = []
    const bundles = new RecordingBundles(events)

    await expect(
      uploadPlaneBundle(deps(bundles, events, { failRegister: true }), digest, bytes)
    ).rejects.toThrow('registry unavailable')
    expect(bundles.calls).toEqual(['put1', 'has', 'delete'])
    // The cleanup recheck uses a second pooled connection. The registration
    // client must be released first, or a size-one pool cannot make progress.
    expect(events.indexOf('release1')).toBeLessThan(events.indexOf('connect2'))
    expect(events.indexOf('release1')).toBeLessThan(events.indexOf('delete'))
  })

  it('repairs bytes under the mutation lock before committing registration', async () => {
    const bytes = new TextEncoder().encode('bundle bytes')
    const digest = sha256(bytes)
    const events: string[] = []
    const bundles = new RecordingBundles(events)
    bundles.loseBytesAfterFirstPut = true

    await uploadPlaneBundle(deps(bundles, events), digest, bytes)
    expect(bundles.calls).toEqual(['put1', 'has', 'put2'])
    expect(events).toEqual([
      'put1',
      'connect1',
      'db:begin',
      'db:lock',
      'has',
      'put2',
      'register',
      'db:commit',
      'release1',
    ])
    expect(bundleKeyFor(digest)).toContain(digest)
  })
})
