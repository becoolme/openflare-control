import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Pool, type PoolConfig } from 'pg'
import { sqlFragment } from '../sqlFragment.js'

const LABEL_PATTERN = /^[a-z][a-z0-9_]{0,40}$/

export interface IsolatedTestSchema {
  schema: string
  pool: Pool
  /** Connection settings for extra pools that must share this schema. */
  poolConfig: PoolConfig
  /** End the main pool and remove the isolated schema. */
  cleanup: () => Promise<void>
}

/**
 * Initialize a suite in a dedicated PostgreSQL schema. Installation-wide
 * rows such as backup destinations live in that schema, so an interrupted
 * fixture cannot leave records behind for another test file that uses a
 * different secrets cipher, and suites do not depend on a preceding file's
 * cleanup.
 */
export async function createIsolatedTestSchema(
  databaseUrl: string,
  label: string
): Promise<IsolatedTestSchema> {
  if (!LABEL_PATTERN.test(label)) {
    throw new Error(`invalid isolated test schema label: ${label}`)
  }
  const schema = `${label}_${randomBytes(6).toString('hex')}`
  const admin = new Pool({ connectionString: databaseUrl, max: 1 })
  const poolConfig: PoolConfig = {
    connectionString: databaseUrl,
    options: `-c search_path=${schema}`,
  }
  let pool: Pool | undefined
  try {
    await admin.query(`create schema ${sqlFragment(schema)}`)
    pool = new Pool(poolConfig)
    await pool.query(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'))
  } catch (error) {
    await pool?.end().catch(() => undefined)
    await admin.query(`drop schema if exists ${sqlFragment(schema)} cascade`).catch(() => undefined)
    await admin.end().catch(() => undefined)
    throw error
  }
  const suitePool = pool
  let cleaned = false
  const cleanup = async () => {
    if (cleaned) return
    cleaned = true
    await suitePool.end().catch(() => undefined)
    await admin.query(`drop schema if exists ${sqlFragment(schema)} cascade`).catch(() => undefined)
    await admin.end().catch(() => undefined)
  }
  return { schema, pool: suitePool, poolConfig, cleanup }
}
