import type { PoolClient } from 'pg'
import { OfControlError, type OfStoreHostname } from 'openflare-control'
import { claimHostname, normalizeHostname } from './hostnames.js'
import type { Row } from './storeRows.js'

async function queryRows(client: PoolClient, sql: string, params: unknown[] = []): Promise<Row[]> {
  const res = await client.query(sql, params)
  return res.rows as Row[]
}

export async function planeCellInsertHostname(
  client: PoolClient,
  input: {
    hostname: string
    workerId: string
    status?: OfStoreHostname['status']
    kind?: OfStoreHostname['kind']
  }
): Promise<OfStoreHostname> {
  const claim = await claimHostname(client, input)
  return {
    id: claim.id,
    hostname: claim.hostname,
    status: claim.status,
    kind: claim.kind,
  }
}

export async function planeCellPromoteHostnameToManaged(
  client: PoolClient,
  hostnameOrInput: string | { workerId: string; hostname: string },
  positionalWorkerId?: string
): Promise<OfStoreHostname | null> {
  const input =
    typeof hostnameOrInput === 'string'
      ? { hostname: hostnameOrInput, workerId: positionalWorkerId }
      : hostnameOrInput
  if (!input.workerId) throw new OfControlError(500, 'workerId is required')
  const normalized = normalizeHostname(input.hostname)
  const [existing] = await queryRows(
    client,
    'select 1 from plane_hostnames where hostname=$1 and worker_id=$2',
    [normalized, input.workerId]
  )
  if (!existing) return null
  const claim = await claimHostname(client, {
    workerId: input.workerId,
    hostname: normalized,
    status: 'VERIFIED',
    kind: 'MANAGED',
  })
  return {
    id: claim.id,
    hostname: claim.hostname,
    status: claim.status,
    kind: claim.kind,
  }
}

export async function planeCellDeleteHostname(
  client: PoolClient,
  hostname: string,
  workerId: string
): Promise<boolean> {
  const res = await client.query('delete from plane_hostnames where hostname=$1 and worker_id=$2', [
    normalizeHostname(hostname),
    workerId,
  ])
  return (res.rowCount ?? 0) > 0
}
