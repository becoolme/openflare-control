import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Pool } from 'pg'
import { createPlaneStore } from './store.js'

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

  it('works without a listener', async () => {
    const store = createPlaneStore(pool)
    await store.recordCellCapabilities(cell, { ...base, kv: true })
    expect(await store.cellCapabilities(cell)).toEqual({ ...base, kv: true })
  })
})
