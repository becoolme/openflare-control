import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Pool } from 'pg'
import { createPlaneStore } from './store.js'
import { mergeNodeUpdaterCapability } from './nodeUpdaterCapability.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip

// The feature resolver caches cell capabilities; the store tells the plane
// when a report changed them so capability-gated features follow at once.
maybe('cell capability change notification (real Postgres)', () => {
  let pool: Pool
  const base = { cron: true, assets: true }
  const cell = `caps-notify-${randomUUID().slice(0, 8)}`

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
  })
  afterAll(async () => {
    await pool.query('delete from plane_cells where cell_id=$1', [cell])
    await pool.end()
  })

  it('notifies on a new or changed capability set and stays quiet on a repeat report', async () => {
    const onCellCapabilitiesChanged = vi.fn()
    const store = createPlaneStore(pool, { onCellCapabilitiesChanged })

    await store.recordCellCapabilities(cell, {
      ...base,
      containers: true,
      standaloneContainers: true,
    })
    expect(onCellCapabilitiesChanged).toHaveBeenCalledTimes(1)

    // Same set, different key order: jsonb equality, no reload.
    await store.recordCellCapabilities(cell, {
      standaloneContainers: true,
      containers: true,
      ...base,
    })
    expect(onCellCapabilitiesChanged).toHaveBeenCalledTimes(1)

    await store.recordCellCapabilities(cell, { ...base, containers: true })
    expect(onCellCapabilitiesChanged).toHaveBeenCalledTimes(2)
    expect(await store.cellCapabilities(cell)).toEqual({ ...base, containers: true })
  })

  it('a cell-controller ACK keeps the node updater keys and emits no spurious change', async () => {
    const onCellCapabilitiesChanged = vi.fn()
    const store = createPlaneStore(pool, { onCellCapabilitiesChanged })
    const ack = { ...base, kv: true }
    await store.recordCellCapabilities(cell, ack)

    // The node updater self-reports through its own path.
    const client = await pool.connect()
    try {
      await client.query('begin')
      await mergeNodeUpdaterCapability(client, cell, 'v2.1.0')
      await client.query('commit')
    } finally {
      client.release()
    }
    expect(await store.cellCapabilities(cell)).toEqual({
      ...ack,
      nodeUpdater: true,
      trainVersion: 'v2.1.0',
    })

    const changeEvents = async () =>
      Number(
        (
          await pool.query(
            `select count(*)::int as n from plane_events
              where kind='cell.capabilities.changed' and resource_id=$1`,
            [cell]
          )
        ).rows[0].n
      )
    const eventsBefore = await changeEvents()
    onCellCapabilitiesChanged.mockClear()

    // The Rust controller's next desired-state ACK knows nothing of either key.
    await store.recordCellCapabilities(cell, ack)
    await store.recordCellCapabilities(cell, { kv: true, ...base })
    expect(await store.cellCapabilities(cell)).toEqual({
      ...ack,
      nodeUpdater: true,
      trainVersion: 'v2.1.0',
    })
    expect(await changeEvents()).toBe(eventsBefore)
    expect(onCellCapabilitiesChanged).not.toHaveBeenCalled()

    // A real controller-side change still replaces its own bits, still keeps
    // the updater keys, and is reported exactly once.
    await store.recordCellCapabilities(cell, base)
    expect(await store.cellCapabilities(cell)).toEqual({
      ...base,
      nodeUpdater: true,
      trainVersion: 'v2.1.0',
    })
    expect(await changeEvents()).toBe(eventsBefore + 1)
    expect(onCellCapabilitiesChanged).toHaveBeenCalledTimes(1)
  })

  it('works without a listener', async () => {
    const store = createPlaneStore(pool)
    await store.recordCellCapabilities(cell, { ...base, kv: true })
    expect(await store.cellCapabilities(cell)).toMatchObject({ ...base, kv: true })
  })
})
